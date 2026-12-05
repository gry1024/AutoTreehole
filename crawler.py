#!/usr/bin/env python3
"""增量采集树洞帖子，分批同步评论和近期帖子元数据。"""

import base64
import json
import math
import os
import random
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

import requests

SHANGHAI = timezone(timedelta(hours=8))
ENV_PATH = Path(os.environ.get("TREEHOLE_ENV_PATH", Path(__file__).with_name(".env")))


def read_setting_file(path):
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        return {}
    values = {}
    for line in lines:
        key, sep, value = line.strip().partition("=")
        if not sep or key.startswith("#"):
            continue
        value = value.strip()
        if len(value) > 1 and value[0] in ('"', "'") and value[-1] == value[0]:
            value = value[1:-1]
        values[key.strip()] = value
    return values


def read_settings(path=ENV_PATH):
    return {**read_setting_file(path), **os.environ}


DB_PATH = read_settings().get("TREEHOLE_DB_PATH", str(Path(__file__).with_name("treehole.db")))
HEALTH_PATH = Path(DB_PATH).resolve().with_name(".crawler-health.json")
BASE = "https://treehole.pku.edu.cn/api/"
PAGE_SIZE = 25
COMMENT_PAGE_SIZE = 15
COMMENT_PAGES_PER_ROUND = 3
ROUND_SLEEP = 60
REFRESH_PAGES = 10
REFRESH_SLEEP = 2.5
REQUESTS_PER_MINUTE = 5
DAILY_REQUESTS_PER_MINUTE = 3
FOLLOW_LIKES = 20
HOT_LIKES = 50
DAY = 86400
DAILY_REFRESH_TARGET = 5000
DAILY_REFRESH_MAX_SEC = 90 * 60
HARD_TIMEOUT = 30
AUTH_CODES = {40001, 40002}
LIST_CONFIRMATION_TTL = 3600
CREDENTIAL_RETRY = {"auth": 900, "expired": 900, "verification": 1800}
_session = requests.Session()
_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="api")


def token_expiry(token):
    try:
        payload = token.split(".")[1]
        return int(json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["exp"])
    except (IndexError, KeyError, TypeError, ValueError):
        return None


def atomic_json(path, data):
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
        json.dump(data, file, ensure_ascii=False)
    os.replace(temp, path)


def read_health():
    try:
        snapshot = json.loads(HEALTH_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {}
    return snapshot if isinstance(snapshot, dict) else {}


class CrawlError(Exception):
    def __init__(self, status, detail, retry_after=0):
        super().__init__(detail)
        self.status = status
        self.retry_after = retry_after
        self.request_attempted = False


def retry_after_seconds(value):
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        try:
            return max(0, math.ceil(parsedate_to_datetime(value).timestamp() - time.time()))
        except (ValueError, TypeError, OverflowError):
            return 0


def check_credentials(credentials):
    token, uuid = credentials
    if not token or not uuid:
        raise CrawlError("auth", "缺少 PKU_TOKEN / PKU_UUID")
    expiry = token_expiry(token)
    if expiry is not None and expiry <= time.time():
        raise CrawlError("expired", "PKU Token 已到期")


def refusal_detail(payload):
    # 记录固定错误词，不把上游自由文本、凭证或帖子正文写进日志。
    hints = ("删除", "不存在", "权限", "登录", "认证", "授权", "过期", "验证", "频繁",
             "forbidden", "unauthorized", "not found", "deleted", "expired", "token")
    fields = [payload.get(k) for k in ("msg", "message", "error", "data")]
    if isinstance(payload.get("data"), dict):
        fields.extend(payload["data"].get(k) for k in ("msg", "message", "error"))
    message = " ".join(value.lower() for value in fields if isinstance(value, str))
    return "、".join(hint for hint in hints if hint in message) or "未提供可识别原因"


def _do_request(path, params, credentials):
    token, uuid = credentials
    headers = {
        "authorization": "Bearer " + token,
        "uuid": uuid,
        "referer": "https://treehole.pku.edu.cn/web/",
        "accept": "application/json",
        "user-agent": "AutoTreehole/1.0",
    }
    try:
        response = _session.get(BASE + path, params=params, headers=headers,
                                timeout=(5, 12), allow_redirects=False)
    except requests.RequestException as exc:
        raise CrawlError("upstream", f"{path.split('/')[0]} {type(exc).__name__}") from None
    endpoint = path.split("/")[0]
    status = response.status_code
    delay = retry_after_seconds(response.headers.get("Retry-After", ""))
    if status == 429:
        raise CrawlError("rate_limited", f"{endpoint} HTTP 429", delay)
    if status in (401, 403):
        raise CrawlError("auth", f"{endpoint} HTTP {status}", delay)
    if status != 200:
        kind = "missing" if endpoint == "pku" and status in (404, 410) else "upstream"
        raise CrawlError(kind, f"{endpoint} HTTP {status}", delay)
    try:
        payload = response.json()
    except ValueError:
        raise CrawlError("upstream", f"{endpoint} 返回非 JSON 响应") from None
    if not isinstance(payload, dict):
        raise CrawlError("upstream", f"{endpoint} 响应结构异常")
    if payload.get("success", payload.get("code") == 20000) is not True:
        code = payload.get("code")
        code = code if isinstance(code, int) else None
        if code == 40008:
            raise CrawlError("verification", f"{endpoint} code=40008，等待上游令牌验证状态恢复", delay)
        if endpoint == "pku_comment_v3" and code == 40001 and not delay:
            raise CrawlError("comments_auth", f"评论接口拒绝读取，暂停评论同步（{refusal_detail(payload)}）")
        kind = "auth" if code in AUTH_CODES else "upstream"
        raise CrawlError(kind, f"{endpoint} code={code}（{refusal_detail(payload)}）", delay)
    data = payload.get("data")
    if not isinstance(data, dict):
        raise CrawlError("upstream", f"{endpoint} 数据结构异常")
    return data


def reserve_request(conn, background, is_comment):
    """主任务和每日任务共用滑动窗口。网络等待期间不持有数据库写锁。"""
    while True:
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            now = time.time()
            ready, paused, reason, comment_resume = conn.execute(
                "SELECT ready_at, paused_until, reason, comment_resume FROM crawler_request_gate WHERE id=1"
            ).fetchone()
            if paused > now:
                raise CrawlError(reason, "等待上游冷却", math.ceil(paused - now))
            if is_comment and comment_resume > now:
                raise CrawlError("comments_auth", "等待评论接口冷却")
            count, oldest, daily_count, daily_oldest = conn.execute(
                """SELECT COUNT(*), MIN(started), SUM(background), MIN(CASE WHEN background THEN started END)
                   FROM crawler_request_window WHERE started > ?""",
                (now - 60,),
            ).fetchone()
            window_at = oldest + 60 if count >= REQUESTS_PER_MINUTE else now
            if background and (daily_count or 0) >= DAILY_REQUESTS_PER_MINUTE:
                window_at = max(window_at, daily_oldest + 60)
            if max(ready, window_at) <= now:
                conn.execute("DELETE FROM crawler_request_window WHERE started <= ?", (now - 60,))
                conn.execute("INSERT INTO crawler_request_window(started,background) VALUES (?,?)", (now, background))
                # 进程意外退出时，租约在请求硬超时后自动释放。
                lease_until = now + HARD_TIMEOUT + REFRESH_SLEEP
                conn.execute("UPDATE crawler_request_gate SET ready_at=? WHERE id=1", (lease_until,))
                return lease_until
        time.sleep(max(window_at - now, min(ready - now, REFRESH_SLEEP)))


def api_get(conn, path, params, credentials, *, background=False):
    check_credentials(credentials)
    lease_until = reserve_request(conn, background, path.startswith("pku_comment_v3/"))
    cooldown = 0
    reason = ""
    try:
        return _executor.submit(_do_request, path, params, credentials).result(timeout=HARD_TIMEOUT)
    except CrawlError as exc:
        exc.request_attempted = True
        reason = exc.status
        cooldown = max(exc.retry_after, CREDENTIAL_RETRY.get(reason, 0),
                       ROUND_SLEEP if reason == "rate_limited" else 0)
        raise
    except FuturesTimeoutError:
        # 线程无法强制中止。退出整个进程，由 systemd 重建网络连接和执行线程。
        print(f"[net] 请求超过 {HARD_TIMEOUT}s，退出等待服务管理器恢复", flush=True)
        os._exit(75)
    finally:
        now = time.time()
        with conn:
            until = now + cooldown if cooldown else 0
            conn.execute("""
                UPDATE crawler_request_gate SET
                    ready_at=CASE WHEN ready_at=? THEN ? ELSE ready_at END,
                    reason=CASE WHEN ? > paused_until THEN ? ELSE reason END,
                    paused_until=MAX(paused_until, ?), comment_resume=MAX(comment_resume, ?) WHERE id=1
            """, (lease_until, now + REFRESH_SLEEP, until, reason, until,
                  now + CREDENTIAL_RETRY["auth"] if reason == "comments_auth" else 0))


def revisit_time(likes, published, observed):
    if likes < FOLLOW_LIKES:
        return None
    recent = observed - published < 7 * DAY
    if likes >= HOT_LIKES:
        interval = 6 * 3600 if recent else 3 * DAY
    else:
        interval = DAY if recent else 7 * DAY
    return observed + interval


def db_connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS holes (
            pid         INTEGER PRIMARY KEY,
            text        TEXT,
            type        TEXT,
            timestamp   INTEGER,
            reply       INTEGER,
            likenum     INTEGER,
            extra       INTEGER,
            anonymous   INTEGER,
            tag         TEXT,
            image_size  TEXT,
            raw         TEXT,
            crawled_at  INTEGER,
            updated_at  INTEGER,
            deleted     INTEGER DEFAULT 0
        )
        """
    )
    conn.execute("BEGIN IMMEDIATE")
    columns = {row[1] for row in conn.execute("PRAGMA table_info(holes)")}
    if "updated_at" not in columns:
        conn.execute("ALTER TABLE holes ADD COLUMN updated_at INTEGER")
    if "deleted" not in columns:
        conn.execute("ALTER TABLE holes ADD COLUMN deleted INTEGER DEFAULT 0")
    if "revisit_at" not in columns:
        conn.execute("ALTER TABLE holes ADD COLUMN revisit_at INTEGER")
        now = int(time.time())
        rows = conn.execute("""
            SELECT pid, likenum, COALESCE(timestamp,0), COALESCE(updated_at,crawled_at,0)
            FROM holes WHERE likenum >= ? AND COALESCE(deleted,0)=0
        """, (FOLLOW_LIKES,)).fetchall()
        conn.executemany("UPDATE holes SET revisit_at=? WHERE pid=?", (
            (max(now, revisit_time(likes, published, seen)), pid)
            for pid, likes, published, seen in rows
        ))
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS comments (
            cid         INTEGER PRIMARY KEY,
            pid         INTEGER,
            text        TEXT,
            timestamp   INTEGER,
            name        TEXT,
            comment_id  INTEGER,
            quote       TEXT,
            mention     TEXT,
            tag         TEXT,
            raw         TEXT,
            crawled_at  INTEGER
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_comments_pid ON comments(pid)")
    conn.executescript("""
        CREATE INDEX IF NOT EXISTS idx_holes_revisit
            ON holes(revisit_at, likenum DESC, pid DESC) WHERE revisit_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS crawler_comment_sync (
            pid INTEGER PRIMARY KEY,
            expected_reply INTEGER NOT NULL,
            next_page INTEGER NOT NULL,
            retry_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_crawler_comment_due
            ON crawler_comment_sync(retry_at, pid) WHERE next_page > 0;
        CREATE TABLE IF NOT EXISTS crawler_request_gate (
            id INTEGER PRIMARY KEY, ready_at REAL NOT NULL DEFAULT 0,
            paused_until REAL NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '',
            comment_resume REAL NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO crawler_request_gate(id) VALUES (1);
        CREATE TABLE IF NOT EXISTS crawler_request_window (started REAL NOT NULL, background INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS crawler_refresh_progress (
            id INTEGER PRIMARY KEY, daily_page INTEGER NOT NULL DEFAULT 1,
            recent_page INTEGER NOT NULL DEFAULT 2, try_revisit INTEGER NOT NULL DEFAULT 1
        );
        INSERT OR IGNORE INTO crawler_refresh_progress(id) VALUES (1);
    """)
    conn.execute("BEGIN IMMEDIATE")
    sync_columns = {row[1] for row in conn.execute("PRAGMA table_info(crawler_comment_sync)")}
    if "last_synced_page" not in sync_columns:
        conn.execute("ALTER TABLE crawler_comment_sync ADD COLUMN last_synced_page INTEGER NOT NULL DEFAULT 0")
        # 只为已有完成标记、且本地数量吻合的旧任务恢复末页位置。
        conn.execute("""
            UPDATE crawler_comment_sync SET last_synced_page=(expected_reply + ? - 1) / ?
            WHERE next_page=0 AND expected_reply>0
              AND expected_reply=(SELECT COUNT(*) FROM comments WHERE comments.pid=crawler_comment_sync.pid)
        """, (COMMENT_PAGE_SIZE, COMMENT_PAGE_SIZE))
    if "requested_at" not in sync_columns:
        conn.execute("ALTER TABLE crawler_comment_sync ADD COLUMN requested_at INTEGER NOT NULL DEFAULT 0")
        conn.execute("ALTER TABLE crawler_comment_sync ADD COLUMN visible_total INTEGER")
        conn.execute("""CREATE INDEX idx_crawler_comment_requested ON crawler_comment_sync(requested_at,pid)
                        WHERE requested_at>0 AND next_page>0""")
        # 旧档案可能从未建立评论任务，也可能把缺页标为完成。正在处理的任务保留原进度和退避。
        conn.execute("""
            INSERT INTO crawler_comment_sync(pid,expected_reply,next_page,retry_at)
            SELECT h.pid,h.reply,1,? FROM holes h LEFT JOIN crawler_comment_sync s ON s.pid=h.pid
            WHERE h.reply>0 AND COALESCE(h.deleted,0)=0 AND (s.pid IS NULL OR s.next_page=0)
              AND (SELECT COUNT(*) FROM comments c WHERE c.pid=h.pid)<h.reply
            ON CONFLICT(pid) DO UPDATE SET expected_reply=excluded.expected_reply, next_page=1,
                last_synced_page=0, retry_at=MAX(crawler_comment_sync.retry_at,excluded.retry_at)
        """, (int(time.time()),))
    if "last_error" not in sync_columns:
        conn.execute("ALTER TABLE crawler_comment_sync ADD COLUMN last_error TEXT")
        confirmed = conn.execute("""
            SELECT s.pid,h.reply,s.visible_total,s.retry_at
            FROM crawler_comment_sync s JOIN holes h ON h.pid=s.pid
            WHERE s.next_page=0 AND s.expected_reply=h.reply AND s.visible_total>h.reply
              AND (SELECT COUNT(*) FROM comments c WHERE c.pid=s.pid)>=s.visible_total
        """).fetchall()
        for pid, previous, total, checked_at in confirmed:
            raise_confirmed_reply(conn, pid, previous, total, checked_at)
    progress_columns = {row[1] for row in conn.execute("PRAGMA table_info(crawler_refresh_progress)")}
    if "coverage_round" not in progress_columns:
        conn.execute("ALTER TABLE crawler_refresh_progress ADD COLUMN coverage_round INTEGER NOT NULL DEFAULT 0")
        conn.execute("ALTER TABLE crawler_refresh_progress ADD COLUMN detail_resume INTEGER NOT NULL DEFAULT 0")
        conn.execute("""UPDATE crawler_refresh_progress SET detail_resume=COALESCE((
            SELECT CAST(paused_until AS INTEGER)+? FROM crawler_request_gate WHERE id=1
            AND reason IN ('auth','expired','verification') AND paused_until>?
        ),0) WHERE id=1""", (DAY, int(time.time()) - DAY))
        # 旧版本拒绝后在一小时重试。按原失败时刻延长，保留已经过去的等待时间。
        conn.execute("""UPDATE crawler_comment_sync SET retry_at=retry_at-3600+?
                        WHERE next_page>0 AND last_error IN ('comments_auth','auth')""", (7 * DAY,))
    if "coverage_cursor" not in progress_columns:
        conn.execute("ALTER TABLE crawler_refresh_progress ADD COLUMN coverage_cursor INTEGER NOT NULL DEFAULT 1")
    conn.commit()
    return conn


def db_max_pid(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT MAX(pid) FROM holes").fetchone()
    return row[0] or 0


def recent_comment_coverage(conn, now):
    total, empty, partial = conn.execute("""
        SELECT COUNT(*),COUNT(CASE WHEN stored=0 THEN 1 END),
               COUNT(CASE WHEN stored>0 AND stored<reply THEN 1 END)
        FROM (SELECT h.reply,(SELECT COUNT(*) FROM comments c WHERE c.pid=h.pid) AS stored
              FROM holes h WHERE h.timestamp BETWEEN ? AND ? AND h.reply>0 AND COALESCE(h.deleted,0)=0)
    """, (now - DAY, now)).fetchone()
    return {"measured_at": now, "posts_with_replies": total, "empty": empty,
            "partial": partial, "complete": total - empty - partial}


def raise_confirmed_reply(conn, pid, previous, total, checked_at):
    # 评论端返回的完整集合可能比此前读到的列表计数更新。
    changed = conn.execute("""
        UPDATE holes SET reply=?,updated_at=? WHERE pid=? AND reply=?
          AND COALESCE(updated_at,crawled_at,0)<=?
    """, (total, checked_at, pid, previous, checked_at))
    if changed.rowcount:
        conn.execute("UPDATE crawler_comment_sync SET expected_reply=? WHERE pid=? AND expected_reply=?",
                     (total, pid, previous))


def save_comment(conn, c):
    conn.execute(
        """
        INSERT INTO comments
        (cid, pid, text, timestamp, name, comment_id, quote, mention, tag, raw, crawled_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cid) DO UPDATE SET
            text=excluded.text, timestamp=excluded.timestamp, name=excluded.name,
            comment_id=excluded.comment_id, quote=excluded.quote, mention=excluded.mention,
            tag=excluded.tag, raw=excluded.raw
        WHERE comments.pid=excluded.pid AND comments.raw IS NOT excluded.raw
        """,
        (
            c.get("cid"), c.get("pid"), c.get("text"), c.get("timestamp"),
            c.get("name"), c.get("comment_id"),
            json.dumps(c.get("quote"), ensure_ascii=False) if c.get("quote") is not None else None,
            c.get("mention"),
            json.dumps(c.get("tag"), ensure_ascii=False) if c.get("tag") is not None else None,
            json.dumps(c, ensure_ascii=False),
            int(time.time()),
        ),
    )


def validate_post(post):
    if not isinstance(post, dict) or type(post.get("pid")) is not int or post["pid"] <= 0:
        raise CrawlError("upstream", "帖子编号无效")
    for key, minimum in (("timestamp", 1), ("reply", 0), ("likenum", 0)):
        if type(post.get(key)) is not int or post[key] < minimum:
            raise CrawlError("upstream", f"pid={post['pid']} 的 {key} 无效")
    image_only = post.get("type") == "image" and "text" in post and post["text"] is None
    if not isinstance(post.get("text"), str) and not image_only:
        raise CrawlError("upstream", f"pid={post['pid']} 的正文无效")


def page_items(data, page):
    items = data.get("data")
    last_page = data.get("last_page")
    total = data.get("total")
    if not isinstance(items, list) or data.get("current_page", page) != page:
        raise CrawlError("upstream", "分页结构异常")
    if any(n is not None and (type(n) is not int or n < 0) for n in (last_page, total)):
        raise CrawlError("upstream", "分页总数无效")
    if items:
        if (total is not None and len(items) > total) or (last_page is not None and page > last_page):
            raise CrawlError("upstream", "分页范围与内容不符")
    elif (last_page is not None and page < last_page) or (total and page <= (last_page or 1)):
        raise CrawlError("upstream", "分页中断")
    return items


def valid_posts(data, page):
    posts = page_items(data, page)
    for post in posts:
        validate_post(post)
    return posts


def sync_post(conn, post, *, revisit=False, observed_at=None):
    """保存本次观察值，并在同一事务内安排下次回访和评论页。"""
    now = int(time.time()) if observed_at is None else observed_at
    pid, reply, likes = post["pid"], post["reply"], post["likenum"]
    updated = conn.execute("""
        INSERT INTO holes
            (pid,text,type,timestamp,reply,likenum,extra,anonymous,tag,image_size,raw,crawled_at,updated_at,revisit_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(pid) DO UPDATE SET
            text=excluded.text, type=COALESCE(excluded.type,holes.type), timestamp=excluded.timestamp,
            reply=excluded.reply, likenum=excluded.likenum, extra=COALESCE(excluded.extra,holes.extra),
            anonymous=COALESCE(excluded.anonymous,holes.anonymous),
            tag=CASE WHEN ? THEN excluded.tag ELSE holes.tag END,
            image_size=CASE WHEN ? THEN excluded.image_size ELSE holes.image_size END,
            raw=excluded.raw, updated_at=excluded.updated_at, deleted=0, revisit_at=excluded.revisit_at
        WHERE COALESCE(holes.updated_at,holes.crawled_at,0) <= excluded.updated_at
    """, (pid, post["text"], post.get("type"), post["timestamp"], reply, likes, post.get("extra"),
          post.get("anonymous"), json.dumps(post["tag"], ensure_ascii=False) if post.get("tag") is not None else None,
          json.dumps(post["image_size"]) if post.get("image_size") else None, json.dumps(post, ensure_ascii=False),
          now, now, revisit_time(likes, post["timestamp"], now), "tag" in post, "image_size" in post))
    if updated.rowcount == 0:
        return
    conn.execute("""
        INSERT INTO crawler_comment_sync(pid, expected_reply, next_page, retry_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(pid) DO UPDATE SET
            expected_reply=excluded.expected_reply,
            next_page=CASE
                WHEN excluded.expected_reply=0 THEN 0
                WHEN expected_reply>excluded.expected_reply THEN 1
                WHEN next_page>0 THEN next_page
                ELSE MAX(1,last_synced_page) END,
            retry_at=CASE WHEN next_page>0 THEN retry_at ELSE excluded.retry_at END,
            visible_total=CASE WHEN expected_reply=excluded.expected_reply THEN visible_total END,
            requested_at=CASE WHEN excluded.expected_reply=0 THEN 0 ELSE requested_at END,
            last_synced_page=CASE WHEN expected_reply>excluded.expected_reply THEN 0 ELSE last_synced_page END
        WHERE expected_reply<>excluded.expected_reply
           OR (? AND next_page=0 AND expected_reply>0 AND retry_at<=excluded.retry_at)
    """, (pid, reply, int(reply > 0), now, revisit))


def discover(conn, credentials, progress, *, service_comments=False):
    """从首页翻到数据库水位。只有完整覆盖后才提交新帖，失败时下轮重试。"""
    latest = conn.execute("SELECT pid,timestamp FROM holes ORDER BY pid DESC LIMIT 1").fetchone()
    watermark = latest[0] if latest else 0
    limit = 100 if latest and latest[1] and time.time() - latest[1] > 3600 else PAGE_SIZE
    observed = {}
    newest = None
    oldest = None
    page = 1
    if service_comments:
        sync_comment_page(conn, credentials, prefer_requested=True)
    while True:
        data = api_get(conn, "pku_hole", {"page": page, "limit": limit}, credentials)
        posts = valid_posts(data, page)
        if watermark and not posts and (page == 1 or data.get("last_page") is None):
            raise CrawlError("upstream", "帖子列表意外为空，保留原水位")
        if page == 1:
            newest = max((post["pid"] for post in posts), default=None)
        elif posts and all(post["pid"] in observed for post in posts):
            raise CrawlError("upstream", "帖子分页重复")
        chronological = [p["pid"] for p in posts if not p.get("is_top")]
        if chronological:
            oldest_on_page = min(chronological)
            if oldest is not None and oldest_on_page >= oldest:
                raise CrawlError("upstream", "帖子分页没有向历史推进")
            oldest = oldest_on_page
        observed_at = int(time.time())
        for post in posts:
            observed[post["pid"]] = (post, observed_at)
        if not watermark or not posts or (oldest is not None and oldest <= watermark):
            break
        last_page = data.get("last_page")
        if type(last_page) is int and page >= last_page:
            break
        progress("syncing", f"追赶新帖，第 {page} 页", upstream_pid=newest)
        if service_comments and page % (REQUESTS_PER_MINUTE - 1) == 0:
            sync_comment_page(conn, credentials, prefer_requested=True)
        page += 1

    with conn:
        for post, observed_at in observed.values():
            sync_post(conn, post, observed_at=observed_at)
    new_count = sum(pid > watermark for pid in observed)
    if new_count:
        print(f"[discover] 入库 {new_count} 条新帖，最新 pid={newest}", flush=True)
    return newest


def refresh_page(conn, credentials, page, *, background=False):
    data = api_get(conn, "pku_hole", {"page": page, "limit": PAGE_SIZE}, credentials, background=background)
    posts = valid_posts(data, page)
    observed_at = int(time.time())
    lower, upper = conn.execute("SELECT (SELECT MIN(pid) FROM holes), (SELECT MAX(pid) FROM holes)").fetchone()
    if lower is None:
        return bool(posts)
    with conn:
        for post in posts:
            if lower <= post["pid"] <= upper:
                sync_post(conn, post, observed_at=observed_at)
    return bool(posts)


def refresh_due_post(conn, credentials):
    now = int(time.time())
    if conn.execute("SELECT detail_resume FROM crawler_refresh_progress WHERE id=1").fetchone()[0] > now:
        return False
    job = conn.execute("""
        SELECT pid, revisit_at FROM holes
        WHERE revisit_at <= ? AND COALESCE(deleted,0)=0
        ORDER BY revisit_at, likenum DESC, pid DESC LIMIT 1
    """, (int(time.time()),)).fetchone()
    if job is None:
        return False
    pid, due = job
    try:
        post = api_get(conn, f"pku/{pid}", {}, credentials)
        validate_post(post)
        if post["pid"] != pid:
            raise CrawlError("upstream", "详情返回的洞号与请求不符")
    except CrawlError as exc:
        if exc.status not in ("auth", "missing", "upstream") or (exc.status == "auth" and not exc.request_attempted):
            raise
        wait = max(exc.retry_after, 7 * DAY if exc.status in ("missing", "auth") else 3600)
        with conn:
            conn.execute("UPDATE holes SET revisit_at=? WHERE pid=? AND revisit_at=?",
                         (int(time.time()) + wait, pid, due))
            if exc.status == "auth":
                conn.execute("UPDATE crawler_refresh_progress SET detail_resume=MAX(detail_resume,?) WHERE id=1",
                             (int(time.time()) + max(DAY, exc.retry_after),))
        print(f"[revisit] pid={pid} 延后重试，{exc}", flush=True)
        if exc.status == "auth" or exc.retry_after:
            raise
        return True  # 本轮已用掉一次维护请求
    with conn:
        sync_post(conn, post, revisit=True)
    return True


def comment_page_data(data, pid, page):
    comments = page_items(data, page)
    seen = set()
    for c in comments:
        if (not isinstance(c, dict) or type(c.get("cid")) is not int or c["cid"] <= 0
                or c["cid"] in seen or c.get("pid", pid) != pid or not isinstance(c.get("text"), str)
                or type(c.get("timestamp")) is not int or c["timestamp"] <= 0):
            raise CrawlError("upstream", "评论洞号、编号、正文或时间异常")
        seen.add(c["cid"])
    total = data.get("total")
    last_page = data.get("last_page")
    if last_page is None:
        size = data.get("per_page", COMMENT_PAGE_SIZE)
        if type(size) is not int or size <= 0:
            raise CrawlError("upstream", "评论分页大小无效")
        if total is None:
            last_page = page + int(len(comments) == size)
        else:
            last_page = max(1, (total + size - 1) // size)
    if not comments and page < last_page:
        raise CrawlError("upstream", "评论分页中断")
    return comments, last_page, total


def sync_comment_page(conn, credentials, *, prefer_followed=False, prefer_requested=False, recent_days=0,
                      confirmed_only=False):
    due = int(time.time())
    if conn.execute("SELECT comment_resume FROM crawler_request_gate WHERE id=1").fetchone()[0] > due:
        return False
    sql = """
        SELECT pid, expected_reply, next_page FROM crawler_comment_sync
        WHERE next_page > 0 AND retry_at <= ?
          AND EXISTS (SELECT 1 FROM holes h WHERE h.pid=crawler_comment_sync.pid AND COALESCE(h.deleted,0)=0)
    """
    order = " ORDER BY retry_at, pid DESC LIMIT 1"
    job = None
    if prefer_requested:
        job = conn.execute(sql + " AND requested_at>0 ORDER BY requested_at,pid LIMIT 1", (due,)).fetchone()
        if job is None:
            job = conn.execute(sql + """
                AND pid IN (SELECT pid FROM holes WHERE timestamp>=? AND updated_at>=? AND COALESCE(deleted,0)=0)
                AND NOT EXISTS (SELECT 1 FROM comments WHERE comments.pid=crawler_comment_sync.pid)
                ORDER BY pid DESC LIMIT 1
            """, (due, due - 2 * DAY, due - LIST_CONFIRMATION_TTL)).fetchone()
        if job is None:
            return False
    elif recent_days:
        # 在时间段内先处理等待最久的页，允许部分收录的长帖继续翻页。
        job = conn.execute("""
            SELECT s.pid,s.expected_reply,s.next_page FROM holes h
            CROSS JOIN crawler_comment_sync s ON s.pid=h.pid
            WHERE h.timestamp>=? AND h.updated_at>=? AND COALESCE(h.deleted,0)=0 AND s.next_page>0 AND s.retry_at<=?
            ORDER BY s.retry_at,h.pid LIMIT 1
        """, (due - recent_days * DAY, due - LIST_CONFIRMATION_TTL, due)).fetchone()
        if job is None:
            return False
    elif prefer_followed:
        job = conn.execute(sql + " AND pid IN (SELECT pid FROM holes WHERE revisit_at IS NOT NULL AND updated_at>=?)" + order,
                           (due, due - LIST_CONFIRMATION_TTL if confirmed_only else 0)).fetchone()
    if job is None and confirmed_only:
        return False
    if job is None:
        job = conn.execute(sql + order, (due,)).fetchone()
    if job is None:
        return False
    pid, reply, page = job
    try:
        data = api_get(conn, f"pku_comment_v3/{pid}",
                       {"page": page, "limit": COMMENT_PAGE_SIZE, "sort": "asc"}, credentials)
        comments, last_page, total = comment_page_data(data, pid, page)
    except CrawlError as exc:
        denied = exc.status in ("auth", "comments_auth")
        if exc.status not in ("auth", "comments_auth", "upstream") or (exc.retry_after and not denied):
            raise
        if denied and not exc.request_attempted:
            if exc.status == "comments_auth":
                return False
            raise
        with conn:
            conn.execute("""
                UPDATE crawler_comment_sync SET retry_at=?, last_error=?
                WHERE pid=? AND expected_reply=? AND next_page=?
            """, (int(time.time()) + max(exc.retry_after, 7 * DAY if denied else 900),
                  exc.status, pid, reply, page))
        print(f"[comments] pid={pid} 延后重试，{exc}", flush=True)
        if exc.status == "auth":
            raise
        return exc.status == "upstream"  # 单帖错误已延后，其他帖仍可使用剩余名额。

    next_page = page + 1 if comments and page < last_page else 0
    with conn:
        for comment in comments:
            save_comment(conn, {**comment, "pid": pid})
        retry_at = int(time.time())
        if not next_page:
            stored = conn.execute("SELECT COUNT(*) FROM comments WHERE pid=?", (pid,)).fetchone()[0]
            if stored < (total if total is not None else reply):
                next_page = 1
                retry_at += 3600
            elif stored < reply:
                retry_at += DAY
        checkpoint = conn.execute("""
            UPDATE crawler_comment_sync SET next_page=?, retry_at=?, last_synced_page=?, visible_total=?, last_error=NULL,
                requested_at=CASE WHEN ?=0 THEN 0 WHEN requested_at>0 THEN ? ELSE 0 END
            WHERE pid=? AND expected_reply=? AND next_page=?
        """, (next_page, retry_at, max(1, min(page, last_page)), total,
              next_page, int(time.time()), pid, reply, page))
        if checkpoint.rowcount and not next_page and total is not None and total > reply:
            raise_confirmed_reply(conn, pid, reply, total, retry_at)
    return True


def credentials(settings):
    return settings.get("PKU_TOKEN", ""), settings.get("PKU_UUID", "")


def daily_refresh(conn):
    current = credentials(read_settings())
    deadline = time.monotonic() + DAILY_REFRESH_MAX_SEC
    first = conn.execute("SELECT daily_page FROM crawler_refresh_progress WHERE id=1").fetchone()[0]
    last = (DAILY_REFRESH_TARGET + PAGE_SIZE - 1) // PAGE_SIZE
    for page in range(first, last + 1):
        health = read_health()
        if health.get("status") != "ok" or time.time() - health.get("heartbeat", 0) >= 600:
            print("[daily] 暂停回刷，等待主爬虫恢复", flush=True)
            return
        if time.monotonic() >= deadline:
            return
        has_posts = refresh_page(conn, current, page, background=True)
        with conn:
            conn.execute("UPDATE crawler_refresh_progress SET daily_page=? WHERE id=1",
                         (page + 1 if has_posts and page < last else 1,))
        if not has_posts:
            break
        time.sleep(3)
    print(f"[daily] 回刷结束，最后处理页 {page}", flush=True)


def refresh_metadata(conn, current):
    page, try_revisit = conn.execute("SELECT recent_page, try_revisit FROM crawler_refresh_progress WHERE id=1").fetchone()
    if not (try_revisit and refresh_due_post(conn, current)):
        has_posts = refresh_page(conn, current, page)
        page = page + 1 if has_posts and page < REFRESH_PAGES else 2
    with conn:
        conn.execute("UPDATE crawler_refresh_progress SET recent_page=?, try_revisit=? WHERE id=1",
                     (page, not try_revisit))


def maintain(conn, current):
    now = int(time.time())
    # 过去 72 小时内至少有 25 个到期且完全缺评的帖子时，转移既有请求名额。
    backlog = conn.execute("""
        SELECT 1 FROM holes h CROSS JOIN crawler_comment_sync s ON s.pid=h.pid
        WHERE h.timestamp>=? AND h.reply>0 AND COALESCE(h.deleted,0)=0 AND s.next_page>0 AND s.retry_at<=?
          AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.pid=h.pid)
        LIMIT 1 OFFSET 24
    """, (now - 3 * DAY, now)).fetchone()
    if backlog:
        step, cursor = conn.execute("SELECT coverage_round,coverage_cursor FROM crawler_refresh_progress WHERE id=1").fetchone()
        with conn:
            conn.execute("UPDATE crawler_refresh_progress SET coverage_round=? WHERE id=1", ((step + 1) % 12,))
        # 首页与读者各占一个请求。其余三个名额在评论、回访之间分配。
        if step % 4 == 0:
            # 复用普通列表的一次请求，同时确认一页帖子。四个深度交错扫描最近 200 页。
            page = 1 + (cursor % 4) * 50 + cursor // 4
            refresh_page(conn, current, page)
            with conn:
                conn.execute("UPDATE crawler_refresh_progress SET coverage_cursor=? WHERE id=1", ((cursor + 1) % 200,))
        else:
            sync_comment_page(conn, current, recent_days=1)
        sync_comment_page(conn, current, recent_days=1)
        if step == 11:
            if not refresh_due_post(conn, current):
                sync_comment_page(conn, current, prefer_followed=True, confirmed_only=True)
        else:
            sync_comment_page(conn, current, recent_days=7)
        return
    refresh_metadata(conn, current)
    for slot in range(COMMENT_PAGES_PER_ROUND - 1):
        if not sync_comment_page(conn, current, prefer_followed=slot == 0):
            break


def main():
    health = {"pid": os.getpid(), "last_success": 0, "upstream_pid": None, "db_pid": None}
    failures = 0
    conn = None
    last_credentials = None
    not_before = 0

    def progress(status, detail, **updates):
        changed = (health.get("status"), health.get("detail")) != (status, detail)
        health.update(updates, status=status, detail=detail, heartbeat=int(time.time()))
        atomic_json(HEALTH_PATH, health)
        if changed and status != "syncing":
            print(f"[crawler] {status}: {detail}", flush=True)

    while True:
        settings = read_settings()
        current = credentials(settings)
        if current != last_credentials:
            last_credentials = current
            failures = 0
            if health.get("status") != "rate_limited":
                not_before = 0
            health.update(token_expiry=token_expiry(current[0]))
        expiry = health.get("token_expiry")
        if expiry is not None and expiry <= time.time() and health.get("status") != "expired":
            not_before = 0
        remaining = not_before - time.monotonic()
        if remaining > 0:
            progress(health["status"], health["detail"])
            time.sleep(min(60, remaining))
            continue

        delay = ROUND_SLEEP
        try:
            if conn is None:
                conn = db_connect()
                health["db_pid"] = db_max_pid(conn)
            now = int(time.time())
            if now - health.get("comment_coverage_24h", {}).get("measured_at", 0) >= 900:
                health["comment_coverage_24h"] = recent_comment_coverage(conn, now)
            newest = discover(conn, current, progress, service_comments=True)
            progress("ok", "新帖同步成功", last_success=int(time.time()),
                     db_pid=db_max_pid(conn), upstream_pid=newest)
        except sqlite3.Error as exc:
            if conn is not None:
                conn.close()
                conn = None
            failures += 1
            delay = min(900, 60 * 2 ** min(failures - 1, 4))
            progress("database", type(exc).__name__)
        except CrawlError as exc:
            failures += 1
            delay = max(exc.retry_after, CREDENTIAL_RETRY.get(
                exc.status, min(900, 60 * 2 ** min(failures - 1, 4))))
            progress(exc.status, str(exc))
        else:
            failures = 0
            # 近期列表和历史热帖轮流使用同一个维护请求。
            try:
                maintain(conn, current)
            except CrawlError as exc:
                print(f"[maintenance] {exc.status}: {exc}", flush=True)
                if exc.status in CREDENTIAL_RETRY or exc.status == "rate_limited" or exc.retry_after:
                    delay = max(ROUND_SLEEP, exc.retry_after, CREDENTIAL_RETRY.get(exc.status, 0))
                    progress(exc.status, str(exc))
            except sqlite3.Error as exc:
                print(f"[maintenance] DB {type(exc).__name__}", flush=True)
        not_before = time.monotonic() + delay
        # 小幅打散瞬时故障后的重试，避免多个作业同时恢复请求。
        time.sleep(min(15, delay) + random.uniform(0, 2))


if __name__ == "__main__":
    main()
