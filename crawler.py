#!/usr/bin/env python3
"""增量采集树洞帖子，分批同步评论和近期帖子元数据。"""

import base64
import json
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
# 每轮维护阶段最多同步的评论页数（积压期提升吞吐，静默机制兜底风控）
COMMENT_PAGES_PER_ROUND = 3
ROUND_SLEEP = 60
REFRESH_PAGES = 10
REFRESH_SLEEP = 2.5
DAILY_REFRESH_TARGET = 5000
DAILY_REFRESH_MAX_SEC = 90 * 60
HARD_TIMEOUT = 30
AUTH_CODES = {40001, 40002}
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


def retry_after_seconds(value):
    try:
        return max(0, int(value))
    except ValueError:
        try:
            return max(0, int(parsedate_to_datetime(value).timestamp() - time.time()))
        except (ValueError, TypeError, OverflowError):
            return 0


def _do_request(path, params, credentials):
    token, uuid = credentials
    if not token or not uuid:
        raise CrawlError("auth", "缺少 PKU_TOKEN / PKU_UUID")
    expiry = token_expiry(token)
    if expiry is not None and expiry <= time.time():
        raise CrawlError("expired", "PKU Token 已到期")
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
    if status == 429:
        delay = retry_after_seconds(response.headers.get("Retry-After", ""))
        raise CrawlError("rate_limited", f"{endpoint} HTTP 429", delay)
    if status in (401, 403):
        raise CrawlError("auth", f"{endpoint} HTTP {status}")
    if status != 200:
        raise CrawlError("upstream", f"{endpoint} HTTP {status}")
    try:
        payload = response.json()
    except ValueError:
        raise CrawlError("upstream", f"{endpoint} 返回非 JSON 响应") from None
    if not isinstance(payload, dict):
        raise CrawlError("upstream", f"{endpoint} 响应结构异常")
    if payload.get("success") is not True:
        code = payload.get("code")
        code = code if isinstance(code, int) else None
        if code == 40008:
            raise CrawlError("verification", f"{endpoint} code=40008，等待上游令牌验证状态恢复")
        kind = "auth" if code in AUTH_CODES else "upstream"
        raise CrawlError(kind, f"{endpoint} code={code}")
    data = payload.get("data")
    if not isinstance(data, dict) or not isinstance(data.get("data"), list):
        raise CrawlError("upstream", f"{endpoint} 分页结构异常")
    return data


def api_get(path, params, credentials):
    try:
        return _executor.submit(_do_request, path, params, credentials).result(timeout=HARD_TIMEOUT)
    except FuturesTimeoutError:
        # 线程无法强制中止。退出整个进程，由 systemd 重建网络连接和执行线程。
        print(f"[net] 请求超过 {HARD_TIMEOUT}s，退出等待服务管理器恢复", flush=True)
        os._exit(75)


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
    columns = {row[1] for row in conn.execute("PRAGMA table_info(holes)")}
    if "updated_at" not in columns:
        conn.execute("ALTER TABLE holes ADD COLUMN updated_at INTEGER")
    if "deleted" not in columns:
        conn.execute("ALTER TABLE holes ADD COLUMN deleted INTEGER DEFAULT 0")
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
        CREATE TABLE IF NOT EXISTS crawler_comment_sync (
            pid INTEGER PRIMARY KEY,
            expected_reply INTEGER NOT NULL,
            next_page INTEGER NOT NULL,
            retry_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_crawler_comment_due
            ON crawler_comment_sync(retry_at, pid) WHERE next_page > 0;
    """)
    conn.commit()
    return conn


def db_max_pid(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT MAX(pid) FROM holes").fetchone()
    return row[0] or 0


def db_insert(conn: sqlite3.Connection, h: dict) -> bool:
    """插入一条树洞；pid 重复则忽略。返回是否为新插入。"""
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO holes
        (pid, text, type, timestamp, reply, likenum, extra, anonymous, tag, image_size, raw, crawled_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        (
            h.get("pid"), h.get("text"), h.get("type"), h.get("timestamp"),
            h.get("reply"), h.get("likenum"), h.get("extra"), h.get("anonymous"),
            json.dumps(h.get("tag"), ensure_ascii=False) if h.get("tag") is not None else None,
            json.dumps(h.get("image_size"), ensure_ascii=False) if h.get("image_size") else None,
            json.dumps(h, ensure_ascii=False),
            int(time.time()),
        ),
    )
    is_new = cur.rowcount > 0
    return is_new


def db_insert_comment(conn: sqlite3.Connection, c: dict) -> bool:
    """插入一条评论；cid 重复则忽略。返回是否为新插入。"""
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO comments
        (cid, pid, text, timestamp, name, comment_id, quote, mention, tag, raw, crawled_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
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
    return cur.rowcount > 0


def valid_posts(data):
    posts = data["data"]
    if any(not isinstance(h, dict) or type(h.get("pid")) is not int or h["pid"] <= 0
           for h in posts):
        raise CrawlError("upstream", "帖子列表包含无效 pid")
    return posts


def sync_post(conn, post):
    """更新帖子和待同步评论，提交由调用方按页或按批控制。"""
    pid = post["pid"]
    db_insert(conn, post)
    reply = post.get("reply")
    conn.execute("""
        UPDATE holes SET likenum=?, reply=COALESCE(?, reply), updated_at=?, deleted=0
        WHERE pid=?
    """, (post.get("likenum"), reply, int(time.time()), pid))
    if type(reply) is not int or reply < 0:
        return
    conn.execute("""
        INSERT INTO crawler_comment_sync(pid, expected_reply, next_page)
        VALUES (?, ?, ?)
        ON CONFLICT(pid) DO UPDATE SET
            expected_reply=excluded.expected_reply, next_page=excluded.next_page, retry_at=0
        WHERE expected_reply <> excluded.expected_reply
    """, (pid, reply, int(reply > 0)))


def discover(conn, credentials, progress):
    """从首页翻到数据库水位。只有完整覆盖后才提交新帖，失败时下轮重试。"""
    watermark = db_max_pid(conn)
    unseen = {}
    newest = None
    oldest = None
    page = 1
    while True:
        data = api_get("pku_hole", {"page": page, "limit": PAGE_SIZE}, credentials)
        posts = valid_posts(data)
        if page == 1:
            newest = max((post["pid"] for post in posts), default=None)
        if posts:
            oldest_on_page = min(post["pid"] for post in posts)
            if oldest is not None and oldest_on_page >= oldest:
                raise CrawlError("upstream", "帖子分页没有向历史推进")
            oldest = oldest_on_page
        unseen.update((post["pid"], post) for post in posts if post["pid"] > watermark)
        if not watermark or not posts or oldest <= watermark:
            break
        last_page = data.get("last_page")
        if type(last_page) is int and page >= last_page:
            break
        progress("syncing", f"追赶新帖，第 {page} 页", upstream_pid=newest)
        page += 1
        time.sleep(REFRESH_SLEEP)

    with conn:
        for post in unseen.values():
            sync_post(conn, post)
    if unseen:
        print(f"[discover] 入库 {len(unseen)} 条新帖，最新 pid={newest}", flush=True)
    return newest


def refresh_page(conn, credentials, page):
    posts = valid_posts(api_get("pku_hole", {"page": page, "limit": PAGE_SIZE}, credentials))
    lower, upper = conn.execute("SELECT MIN(pid), MAX(pid) FROM holes").fetchone()
    if lower is None:
        return bool(posts)
    with conn:
        for post in posts:
            if lower <= post["pid"] <= upper:
                sync_post(conn, post)
    return bool(posts)


def sync_comment_page(conn, credentials):
    """同步一页待处理的评论。
    返回 True=本页成功；False=无到期任务或任务级失败已延后；
    "defer"=评论接口被上游凭证类错误拒绝（风控窗口），任务已延后，由主循环评估静默。
    """
    job = conn.execute("""
        SELECT pid, expected_reply, next_page FROM crawler_comment_sync
        WHERE next_page > 0 AND retry_at <= ?
        ORDER BY retry_at, pid DESC LIMIT 1
    """, (int(time.time()),)).fetchone()
    if job is None:
        return False
    pid, reply, page = job
    try:
        data = api_get(f"pku_comment_v3/{pid}",
                       {"page": page, "limit": COMMENT_PAGE_SIZE, "sort": "asc"}, credentials)
        comments = data["data"]
        last_page = data.get("last_page", page)
        if type(last_page) is not int or any(
            not isinstance(comment, dict) or type(comment.get("cid")) is not int
            or comment["cid"] <= 0 or comment.get("pid", pid) != pid for comment in comments
        ):
            raise CrawlError("upstream", "评论分页结构异常")
    except CrawlError as exc:
        if exc.status == "rate_limited" or exc.status == "expired":
            raise  # 全局限流 / Token 过期：仍交给主循环统一退避
        # auth/verification/upstream：只延后当前任务，不暂停整个流水线，
        # 新帖发现与其他评论任务继续推进（修复 40001 风控窗口拖垮全局的问题）。
        with conn:
            conn.execute("""
                UPDATE crawler_comment_sync SET retry_at=?
                WHERE pid=? AND expected_reply=? AND next_page=?
            """, (int(time.time()) + 900, pid, reply, page))
        print(f"[comments] pid={pid} 延后重试，{exc}", flush=True)
        return "defer" if exc.status in ("auth", "verification") else False

    next_page = page + 1 if comments and page < last_page else 0
    with conn:
        for comment in comments:
            db_insert_comment(conn, {**comment, "pid": pid})
        conn.execute("""
            UPDATE crawler_comment_sync SET next_page=?, retry_at=?
            WHERE pid=? AND expected_reply=? AND next_page=?
        """, (next_page, int(time.time()), pid, reply, page))
    return True


def credentials(settings):
    return settings.get("PKU_TOKEN", ""), settings.get("PKU_UUID", "")


def daily_refresh(conn):
    current = credentials(read_settings())
    deadline = time.monotonic() + DAILY_REFRESH_MAX_SEC
    for page in range(1, (DAILY_REFRESH_TARGET + PAGE_SIZE - 1) // PAGE_SIZE + 1):
        health = read_health()
        if health.get("status") != "ok" or time.time() - health.get("heartbeat", 0) >= 600:
            print("[daily] 暂停回刷，等待主爬虫恢复", flush=True)
            return
        if time.monotonic() >= deadline or not refresh_page(conn, current, page):
            break
        time.sleep(3)
    print(f"[daily] 回刷结束，最后处理页 {page}", flush=True)


def main():
    health = {"pid": os.getpid(), "last_success": 0, "upstream_pid": None, "db_pid": None}
    failures = 0
    refresh_page_number = 1
    conn = None
    last_credentials = None
    not_before = 0
    comment_defers = 0        # 评论接口连续凭证拒绝的轮数
    comment_quiet_until = 0.0  # 评论接口静默截止时刻（monotonic），静默期新帖发现照常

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
            newest = discover(conn, current, progress)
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
            delay = CREDENTIAL_RETRY.get(
                exc.status, max(exc.retry_after, min(900, 60 * 2 ** min(failures - 1, 4)))
            )
            progress(exc.status, str(exc))
        else:
            failures = 0
            # 发现和提交新帖优先。每轮最多一页回刷、数页评论。
            try:
                time.sleep(REFRESH_SLEEP)
                has_posts = refresh_page(conn, current, refresh_page_number)
                refresh_page_number = refresh_page_number % REFRESH_PAGES + 1 if has_posts else 1
                for _ in range(COMMENT_PAGES_PER_ROUND):
                    if time.monotonic() < comment_quiet_until:
                        break  # 评论静默期：跳过评论请求，给上游风控窗口留恢复时间
                    time.sleep(REFRESH_SLEEP)
                    result = sync_comment_page(conn, current)
                    if result is True:
                        comment_defers = 0
                        continue
                    if result == "defer":
                        # 评论接口被上游间歇拒绝（40001 风控窗口）：
                        # 连续 3 轮失败则静默 15 分钟，避免对被拒窗口空耗请求。
                        comment_defers += 1
                        if comment_defers >= 3:
                            comment_quiet_until = time.monotonic() + 900
                            comment_defers = 0
                            progress("comments_auth",
                                     "评论接口被上游拒绝，静默等待（新帖同步不受影响）")
                            print("[comments] 连续凭证拒绝，评论同步静默 15 分钟", flush=True)
                    break
            except CrawlError as exc:
                print(f"[maintenance] {exc.status}: {exc}", flush=True)
                if exc.status == "rate_limited":
                    delay = max(60, exc.retry_after)
                    progress("rate_limited", str(exc))
                elif exc.status in CREDENTIAL_RETRY:
                    delay = CREDENTIAL_RETRY[exc.status]
                    progress(exc.status, str(exc))
            except sqlite3.Error as exc:
                print(f"[maintenance] DB {type(exc).__name__}", flush=True)
        not_before = time.monotonic() + delay
        # 小幅打散瞬时故障后的重试，避免多个作业同时恢复请求。
        time.sleep(min(15, delay) + random.uniform(0, 2))


if __name__ == "__main__":
    main()
