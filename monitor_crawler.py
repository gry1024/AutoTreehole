#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AutoTreehole 爬虫外部监控脚本
============================
每 N 分钟被 cron 调用一次，做以下事情：
1. 检查 holes 表的 MAX(updated_at)，判断距当前时间是否超过阈值
2. 若超时：
   a. 重启 treehole-crawler 服务
   b. 发送邮件通知 SITE_OWNER_EMAIL
   c. 记录报警状态到本地文件，避免连续报警（同一故障只发一次）
3. 若恢复正常：清除报警状态，补发"恢复通知"邮件

配置文件：同目录 .env（读取 MAIL_USER / MAIL_PASS / MAIL_HOST / MAIL_PORT / SITE_OWNER_EMAIL）
运行：python3 monitor_crawler.py
cron 示例（每 5 分钟执行一次）：
    */5 * * * * /usr/bin/python3 /opt/treehole/monitor_crawler.py >> /var/log/treehole/monitor.log 2>&1
"""

import json
import os
import smtplib
import sqlite3
import ssl
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
from email.header import Header
from pathlib import Path

# ========== 可调参数 ==========
# 距最后一次 DB 更新多少秒视为"爬虫真卡死"（默认 6 小时 = 21600s；可通过 MONITOR_STALE_SEC 覆盖）
# 注意：不能设为 30 分钟——深夜没人发帖时爬虫不会写库，会被误判为卡死（历史上因此一天发了 799 封邮件）
STALE_THRESHOLD_SEC = int(os.environ.get("MONITOR_STALE_SEC", "21600"))
# 距最后一条新帖多少秒视为"无新帖"（默认 12 小时 = 43200s；可通过 MONITOR_NO_NEW_POST_SEC 覆盖）
# 注意：此分支仅通知，不重启爬虫——半夜没人发树洞是正常的
NO_NEW_POST_THRESHOLD_SEC = int(os.environ.get("MONITOR_NO_NEW_POST_SEC", "43200"))
# 同类告警的重复发送冷却（默认 6 小时）
ALERT_COOLDOWN_SEC = int(os.environ.get("MONITOR_ALERT_COOLDOWN_SEC", "21600"))
# Token 失效告警冷却（默认 12 小时）
TOKEN_ALERT_COOLDOWN_SEC = int(os.environ.get("MONITOR_TOKEN_ALERT_COOLDOWN_SEC", "43200"))
# 自动重启冷却（默认 1 小时，避免每轮检测都重启爬虫）
RESTART_COOLDOWN_SEC = int(os.environ.get("MONITOR_RESTART_COOLDOWN_SEC", "3600"))
# 每日邮件硬上限（超过则只写日志不发信，兜底防止任何逻辑失控导致刷屏）
MAX_MAILS_PER_DAY = int(os.environ.get("MONITOR_MAX_MAILS_PER_DAY", "6"))
# 异常告警邮件推送开关：false=停止邮件推送（仍会检测异常、自动重启、写日志）
# 注意：必须用函数读取，否则 main() 之前 .env 还没加载，模块级变量就锁死了。
# 之前模块级常量的写法在 systemd 启动时 ALERT_MAIL_ENABLED 被锁成 false，邮件永远发不出去。
def _alert_mail_enabled() -> bool:
    return os.environ.get("ALERT_MAIL_ENABLED", "false").lower() not in ("false", "0", "no", "off", "")
# 报警文件（记录同一故障是否已发过邮件，避免重复刷屏）
STATE_FILE = Path("/var/log/treehole/monitor_state.json")
# 监控日志目录
LOG_DIR = Path("/var/log/treehole")
LOG_DIR.mkdir(parents=True, exist_ok=True)
# .env 路径（优先读环境变量指定的路径，默认 /opt/treehole/.env）
ENV_PATH = Path(os.environ.get("MONITOR_ENV_PATH", "/opt/treehole/.env"))
# DB 路径
DB_PATH = os.environ.get("TREEHOLE_DB_PATH", "/opt/treehole/treehole.db")


def log(msg: str) -> None:
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


def load_env() -> None:
    """从 .env 加载环境变量（已存在的环境变量不覆盖）。"""
    if not ENV_PATH.exists():
        return
    for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, _, v = line.partition("=")
        k, v = k.strip(), v.strip()
        # 去掉首尾引号
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
            v = v[1:-1]
        os.environ.setdefault(k, v)


def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {}
    return {}


def save_state(s: dict) -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(s, ensure_ascii=False, indent=2), encoding="utf-8")


def get_db_last_update() -> int:
    """返回 holes 表 MAX(updated_at) 的 unix 秒时间戳。
    DB 不可达时返回 0（当作异常处理）。"""
    try:
        conn = sqlite3.connect(DB_PATH, timeout=5)
        row = conn.execute("SELECT MAX(updated_at) FROM holes").fetchone()
        conn.close()
        if row and row[0]:
            return int(row[0])
        return 0
    except Exception as e:
        log(f"[error] 读取DB失败: {e}")
        return 0


def get_db_latest_post_ts() -> int:
    """返回 holes 表 MAX(timestamp) 的 unix 秒时间戳。
    与 get_db_last_update 的区别：本函数看的是"服务端帖子时间"，
    用于判断"是否长期无新帖"。DB 不可达或表为空时返回 0。"""
    try:
        conn = sqlite3.connect(DB_PATH, timeout=5)
        row = conn.execute("SELECT MAX(timestamp) FROM holes").fetchone()
        conn.close()
        if row and row[0]:
            return int(row[0])
        return 0
    except Exception as e:
        log(f"[error] 读取DB最新帖子时间戳失败: {e}")
        return 0


def check_pku_token() -> tuple[bool, str]:
    """探测树洞 API 是否能正常访问。
    关键：PKU 树洞 API 接受 Authorization: Bearer <token> 而非 Cookie。
    之前用 Cookie 一直误报 401，这次改用 Bearer + 真实 UA。

    ⚠️ 服务端的"软拒绝"陷阱：HTTP 状态码 200，但响应 body 的 JSON 里有
    {"code":40008,"message":"请输入北京大学App手机令牌","success":false}
    —— 表示 token 已失效但服务端不愿明确返回 4xx。如果只看 HTTP 200 就会误报 OK。
    必须解析 JSON 并检查 code==20000 + success==true 才算真正可用。
    """
    pku_token = os.environ.get("PKU_TOKEN", "")
    pku_uuid = os.environ.get("PKU_UUID", "")
    if not pku_token or not pku_uuid:
        return False, "PKU_TOKEN / PKU_UUID 未配置"
    try:
        import json
        import urllib.request
        req = urllib.request.Request(
            "https://treehole.pku.edu.cn/api/pku_hole?page=1&limit=5",
            headers={
                "authorization": "Bearer " + pku_token,
                "uuid": pku_uuid,
                "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
                "referer": "https://treehole.pku.edu.cn/web/?from=hot",
                "accept": "application/json, text/plain, */*",
                "accept-language": "zh-CN,zh;q=0.9",
            }
        )
        with urllib.request.urlopen(req, timeout=10) as r:
            status = r.getcode()
            # 树洞 API 单页 5 条帖子 body ≈ 2KB，必须读到完整 body 才能解析 JSON
            # 之前只读 500 字节导致 JSON 被截断、解析失败 → 误判为 token 失效
            body = r.read(8192).decode("utf-8", errors="ignore").strip()
            # 解析 JSON 看真实 code（不能只看 HTTP 200）
            try:
                j = json.loads(body)
                code = j.get("code")
                success = j.get("success", True)
                msg = j.get("message", "")
                if code == 20000 and success:
                    return True, "OK"
                return False, f"API 拒绝: code={code} msg={msg[:120]}"
            except (json.JSONDecodeError, ValueError):
                # 非 JSON 响应（HTML/空 body），按 HTTP 状态判断
                if 200 <= status < 300:
                    return False, f"非 JSON 响应: HTTP {status}, body[:120]={body[:120]}"
                return False, f"HTTP {status}: {body[:120]}"
    except urllib.error.HTTPError as e:
        try:
            err_body = e.read(200).decode("utf-8", errors="ignore")
        except Exception:
            err_body = ""
        return False, f"HTTP {e.code}: {err_body[:120]}"
    except Exception as e:
        return False, f"网络异常: {type(e).__name__}: {e}"


def restart_crawler() -> bool:
    """重启 treehole-crawler systemd 服务。返回是否成功。"""
    try:
        # 先尝试温和重启，失败再强杀
        subprocess.run(["systemctl", "restart", "treehole-crawler"],
                       check=True, capture_output=True, text=True, timeout=30)
        log("[action] systemctl restart treehole-crawler 执行成功")
        return True
    except subprocess.CalledProcessError as e:
        log(f"[action] restart 失败，尝试 kill+start: {e.stderr.strip()}")
    except Exception as e:
        log(f"[action] restart 异常: {e}")

    # 兜底：强杀进程 + start
    try:
        subprocess.run(["pkill", "-f", "crawler.py"], capture_output=True, timeout=10)
        time.sleep(3)
        subprocess.run(["systemctl", "start", "treehole-crawler"],
                       check=True, capture_output=True, text=True, timeout=30)
        log("[action] 强杀后重新启动爬虫服务成功")
        return True
    except Exception as e:
        log(f"[action] 兜底重启也失败: {e}")
        return False


def send_email(subject: str, body_html: str) -> bool:
    """使用阿里云 DirectMail 发送 HTML 邮件给 SITE_OWNER_EMAIL。
    当 ALERT_MAIL_ENABLED=False（当前默认）时直接跳过，不发送任何邮件。"""
    if not _alert_mail_enabled():
        log(f"[mail] 邮件推送已关闭，跳过: {subject}")
        return False
    mail_user = os.environ.get("MAIL_USER", "")
    mail_pass = os.environ.get("MAIL_PASS", "")
    mail_host = os.environ.get("MAIL_HOST", "smtpdm.aliyun.com")
    mail_port = int(os.environ.get("MAIL_PORT", "465"))
    to_addr = os.environ.get("SITE_OWNER_EMAIL", "")

    if not mail_user or not mail_pass or not to_addr:
        log(f"[mail] 缺少邮件配置: MAIL_USER={'有' if mail_user else '无'} "
            f"MAIL_PASS={'有' if mail_pass else '无'} SITE_OWNER={'有' if to_addr else '无'}")
        return False

    msg = MIMEMultipart("alternative")
    msg["From"] = f"AutoTreehole Monitor <{mail_user}>"
    msg["To"] = to_addr
    msg["Subject"] = Header(subject, "utf-8")
    msg.attach(MIMEText(body_html, "html", "utf-8"))

    try:
        context = ssl.create_default_context()
        with smtplib.SMTP_SSL(mail_host, mail_port, context=context, timeout=30) as smtp:
            smtp.login(mail_user, mail_pass)
            smtp.sendmail(mail_user, [to_addr], msg.as_string())
        log(f"[mail] 邮件发送成功 -> {to_addr}")
        return True
    except Exception as e:
        log(f"[mail] 发送失败: {e}")
        return False


def crawler_is_active() -> bool:
    """爬虫进程是否在运行。这是判定"卡死"的第一依据——
    进程活着时 DB 暂时没写入是正常的（深夜无新帖就不会写库）。"""
    try:
        r = subprocess.run(["systemctl", "is-active", "treehole-crawler"],
                           capture_output=True, text=True, timeout=10)
        return r.stdout.strip() == "active"
    except Exception as e:
        log(f"[error] 查询爬虫服务状态失败: {e}")
        return False


def send_mail_limited(state: dict, subject: str, body_html: str) -> bool:
    """带每日上限的邮件发送，防止任何逻辑失控造成刷屏。"""
    today = datetime.now().strftime("%Y-%m-%d")
    if state.get("mail_date") != today:
        state["mail_date"] = today
        state["mail_count"] = 0
    if state.get("mail_count", 0) >= MAX_MAILS_PER_DAY:
        log(f"[mail] 已达每日上限 {MAX_MAILS_PER_DAY} 封，跳过: {subject}")
        save_state(state)
        return False
    ok = send_email(subject, body_html)
    if ok:
        state["mail_count"] = state.get("mail_count", 0) + 1
    save_state(state)
    return ok


def build_alert_mail_body(stale_min: int, last_update: str, restart_result: bool,
                          now_str: str) -> str:
    return f"""
<html><body style="font-family:-apple-system,Segoe UI,Roboto,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.7;color:#212529;max-width:640px;margin:24px auto;padding:0 16px;">
<h2 style="color:#dc2626;margin:0 0 16px;">⚠️ AutoTreehole 爬虫异常报警</h2>
<p>检测到树洞数据库超过 <b>{stale_min}</b> 分钟没有新数据写入，爬虫可能已经卡死。</p>
<table style="border-collapse:collapse;width:100%;margin:16px 0;font-size:14px;">
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;width:160px;">最后一次 DB 更新</td><td style="padding:8px 12px;border:1px solid #e5e7eb;">{last_update}</td></tr>
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;">报警触发时间</td><td style="padding:8px 12px;border:1px solid #e5e7eb;">{now_str}</td></tr>
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;">自动重启结果</td><td style="padding:8px 12px;border:1px solid #e5e7eb;"><span style="color:{'#059669' if restart_result else '#dc2626'};">{'✅ 已执行重启' if restart_result else '❌ 重启失败，请手动处理'}</span></td></tr>
</table>
<p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:10px 14px;border-radius:4px;">
<b>处理建议：</b>如果短时间内多次收到此邮件，请登录服务器查看 /var/log/treehole/crawler.log，排查网络或 token 问题。
</p>
<p style="color:#86868b;font-size:12px;margin-top:24px;">AutoTreehole Monitor · {now_str}</p>
</body></html>
"""


def build_no_new_post_mail_body(no_new_post_min: int, latest_post_ts: str, now_str: str) -> str:
    return f"""
<html><body style="font-family:-apple-system,Segoe UI,Roboto,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.7;color:#212529;max-width:640px;margin:24px auto;padding:0 16px;">
<h2 style="color:#d97706;margin:0 0 16px;">⏸️ AutoTreehole 已有 {no_new_post_min} 分钟无新帖</h2>
<p>数据库中最近一条帖子的服务端发布时间已经超过 <b>{no_new_post_min}</b> 分钟。</p>
<table style="border-collapse:collapse;width:100%;margin:16px 0;font-size:14px;">
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;width:160px;">最后一条帖子时间</td><td style="padding:8px 12px;border:1px solid #e5e7eb;">{latest_post_ts}</td></tr>
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;">检测时间</td><td style="padding:8px 12px;border:1px solid #e5e7eb;">{now_str}</td></tr>
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;">爬虫进程</td><td style="padding:8px 12px;border:1px solid #e5e7eb;">本邮件仅做通知，<b>未自动重启</b>爬虫（树洞半夜可能本身就没新帖）</td></tr>
</table>
<p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:10px 14px;border-radius:4px;">
<b>可能的正常情况：</b>深夜 / 假期 / 树洞本身冷清<br>
<b>可能需要处理：</b>爬虫被服务端风控（表现为 token 触发 40008）→ 用浏览器登录取新 token 更新 .env 后 <code>systemctl restart treehole-crawler</code>
</p>
<p style="color:#86868b;font-size:12px;margin-top:24px;">AutoTreehole Monitor · {now_str}</p>
</body></html>
"""


def build_recover_mail_body(stale_min_at_peak: int, recovered_after_min: int,
                            recover_time: str) -> str:
    return f"""
<html><body style="font-family:-apple-system,Segoe UI,Roboto,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.7;color:#212529;max-width:640px;margin:24px auto;padding:0 16px;">
<h2 style="color:#059669;margin:0 0 16px;">✅ AutoTreehole 爬虫已恢复</h2>
<p>之前的报警问题已自动恢复，数据库现在有新数据持续写入。</p>
<table style="border-collapse:collapse;width:100%;margin:16px 0;font-size:14px;">
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;width:160px;">故障时最长无更新</td><td style="padding:8px 12px;border:1px solid #e5e7eb;">{stale_min_at_peak} 分钟</td></tr>
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;">从报警到恢复用时</td><td style="padding:8px 12px;border:1px solid #e5e7eb;">{recovered_after_min} 分钟</td></tr>
  <tr><td style="padding:8px 12px;border:1px solid #e5e7eb;background:#f3f4f6;">恢复确认时间</td><td style="padding:8px 12px;border:1px solid #e5e7eb;">{recover_time}</td></tr>
</table>
<p style="color:#86868b;font-size:12px;margin-top:24px;">AutoTreehole Monitor · {recover_time}</p>
</body></html>
"""


def main() -> int:
    load_env()
    state = load_state()
    now_ts = int(time.time())
    now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    # ========== PKU Token 健康检查（独立分支）==========
    # Token 401 表现为：DB 长时间无更新（爬虫拿到 401 不会写库）。
    # 仅靠 DB 阈值告警无法区分"爬虫卡死" vs "Token 失效"，需主动探测 API。
    token_ok, token_detail = check_pku_token()
    log(f"[token] PKU API 探测: {'OK' if token_ok else 'FAIL'} ({token_detail})")
    if not token_ok:
        # 不重启（重启无效），但立即告警
        subject = f"🔑 AutoTreehole PKU Token 失效：{token_detail[:60]}"
        body = f"""
<html><body style="font-family:-apple-system,Segoe UI,Roboto,'PingFang SC','Microsoft YaHei',sans-serif;line-height:1.7;color:#212529;max-width:640px;margin:24px auto;padding:0 16px;">
<h2 style="color:#dc2626;margin:0 0 16px;">🔑 PKU Token 已失效</h2>
<p>树洞 API 返回非 200 响应：<b>{token_detail}</b></p>
<p>爬虫仍在运行但无法写入新数据。<b>请尽快用浏览器登录 https://treehole.pku.edu.cn 获取新的 pku_token 和 uuid，更新服务器 <code>/opt/treehole/.env</code> 后重启爬虫：</b></p>
<pre style="background:#1f2937;color:#f9fafb;padding:14px;border-radius:6px;overflow-x:auto;font-size:13px;">
ssh treehole
sed -i 's|^PKU_TOKEN=.*|PKU_TOKEN=&lt;新token&gt;|' /opt/treehole/.env
sed -i 's|^PKU_UUID=.*|PKU_UUID=&lt;新uuid&gt;|' /opt/treehole/.env
systemctl restart treehole-crawler
pm2 restart treehole-api --update-env</pre>
<p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:10px 14px;border-radius:4px;">
<b>如何获取新 token：</b>浏览器登录树洞 → F12 → Application → Cookies → 复制 <code>pku_token</code>；F12 → Network → 任一请求 → 复制请求头 <code>uuid</code>。
</p>
<p style="color:#86868b;font-size:12px;margin-top:24px;">AutoTreehole Monitor · {now_str}</p>
</body></html>
"""
        # 去重：同一故障 12 小时只发一次（避免邮件刷屏）
        last_token_alert = state.get("last_token_alert", 0)
        if now_ts - last_token_alert >= TOKEN_ALERT_COOLDOWN_SEC:
            send_mail_limited(state, subject, body)
            state["last_token_alert"] = now_ts
            state["token_alert_detail"] = token_detail
            save_state(state)
        else:
            log(f"[token] 告警冷却中（距上次 {int((now_ts - last_token_alert) / 60)} 分钟），不重复发信")
        # 不 return，继续跑 DB 检查（让 DB 阈值告警也能发出去，互补）
    else:
        # Token 正常 → 清除 token 告警状态
        if state.get("last_token_alert"):
            log("[token] PKU API 已恢复，清除告警状态")
            state.pop("last_token_alert", None)
            state.pop("token_alert_detail", None)

    last_upd = get_db_last_update()
    if last_upd == 0:
        stale_min = STALE_THRESHOLD_SEC // 60 + 9999
        log(f"[check] DB不可读，视为异常（stale={stale_min}min）")
    else:
        stale_min = (now_ts - last_upd) // 60
        last_upd_str = datetime.fromtimestamp(last_upd).strftime("%Y-%m-%d %H:%M:%S")
        log(f"[check] DB最后更新: {last_upd_str}（{stale_min} 分钟前），阈值 {STALE_THRESHOLD_SEC // 60} 分钟")

    process_ok = crawler_is_active()
    is_stale = stale_min * 60 >= STALE_THRESHOLD_SEC
    # 判定异常：进程没在跑（真挂了），或进程在跑但 DB 超过 STALE_THRESHOLD_SEC 没任何写入（真卡死）
    # 不能只看 DB 时间——深夜没有新帖时爬虫本就不会写库
    is_abnormal = (not process_ok) or is_stale
    log(f"[check] 爬虫进程: {'active' if process_ok else '未运行'}")

    # ========== 异常分支 ==========
    if is_abnormal:
        reason = "爬虫进程未运行" if not process_ok else f"无更新超过 {STALE_THRESHOLD_SEC // 60} 分钟"
        log(f"[status] 异常：{reason}")
        last_upd_str = datetime.fromtimestamp(last_upd).strftime("%Y-%m-%d %H:%M:%S") if last_upd else "N/A"

        # 峰值记录（记录看到的最大 stale_min，恢复邮件时用）
        state["peak_stale_min"] = max(state.get("peak_stale_min", 0), stale_min)

        # 执行重启（带冷却，避免每轮检测都重启爬虫）
        last_restart = state.get("last_restart", 0)
        if now_ts - last_restart >= RESTART_COOLDOWN_SEC:
            restart_ok = restart_crawler()
            if restart_ok:
                state["last_restart"] = now_ts
        else:
            restart_ok = False
            log(f"[action] 重启冷却中（距上次 {int((now_ts - last_restart) / 60)} 分钟），本轮不重启")

        # 报警邮件：同类告警 ALERT_COOLDOWN_SEC 内只发一封
        last_alert = state.get("alert_time", 0)
        if now_ts - last_alert >= ALERT_COOLDOWN_SEC:
            mail_ok = send_mail_limited(
                state,
                subject=f"⚠️ AutoTreehole 爬虫异常：{reason}",
                body_html=build_alert_mail_body(stale_min, last_upd_str, restart_ok, now_str),
            )
            state["alert_sent"] = True
            state["alert_time"] = now_ts
            state["alert_stale_min"] = stale_min
            log(f"[mail] 报警邮件 {'已发送' if mail_ok else '发送失败/已跳过'}")
        else:
            log(f"[mail] 报警冷却中（距上次 {int((now_ts - last_alert) / 60)} 分钟），不重复发信")

        save_state(state)
        # 不 return，继续执行下面的"无新帖"独立检查

    # ========== 正常分支 ==========
    else:
        log("[status] 正常：爬虫存活且数据在更新")
        if state.get("alert_sent", False):
            # 之前处于报警状态，现在恢复了 → 发一次恢复邮件
            peak = state.get("peak_stale_min", 0)
            alert_time = state.get("alert_time", now_ts)
            recover_min = (now_ts - alert_time) // 60
            mail_ok = send_mail_limited(
                state,
                subject="✅ AutoTreehole 爬虫已恢复正常",
                body_html=build_recover_mail_body(peak, recover_min, now_str),
            )
            log(f"[recover] 发送恢复邮件: {'OK' if mail_ok else 'FAIL/已跳过'}")
            # 只清报警标记，保留 no_new_post 标记、重启冷却与当日发信计数
            # （旧代码把整个 state 重置成 {last_check,last_normal}，导致去重标记被清空 →
            #   5 分钟后又重新报警，一天刷出 267 轮报警+恢复，共 799 封邮件）
            for k in ("alert_sent", "alert_time", "alert_stale_min", "peak_stale_min"):
                state.pop(k, None)
        state["last_check"] = now_ts
        state["last_normal"] = now_ts

    save_state(state)

    # ========== 独立分支：无新帖通知（仅看服务端帖子时间，不重启爬虫）==========
    # 与上面的"无更新+自动重启"是两条独立逻辑：
    #   - 上面的"无更新"= 爬虫的元数据回刷都没在做（真卡死了）
    #   - 这里的"无新帖"= 服务端就没有新帖子进来（正常深夜/假期）
    # 区别用 MAX(timestamp) 而不是 MAX(updated_at)
    latest_post_ts = get_db_latest_post_ts()
    if latest_post_ts > 0:
        no_new_post_sec = now_ts - latest_post_ts
        no_new_post_min = no_new_post_sec // 60
        latest_post_str = datetime.fromtimestamp(latest_post_ts).strftime("%Y-%m-%d %H:%M:%S")
        log(f"[no-new] 最近一条帖子: {latest_post_str}（{no_new_post_min} 分钟前），阈值 {NO_NEW_POST_THRESHOLD_SEC // 60} 分钟")

        if no_new_post_sec >= NO_NEW_POST_THRESHOLD_SEC:
            # 去重：同一故障只发一次，直到又抓到新帖才重置
            if not state.get("no_new_post_alert_sent", False):
                mail_ok = send_mail_limited(
                    state,
                    subject=f"⏸️ AutoTreehole 已有 {no_new_post_min} 分钟无新帖",
                    body_html=build_no_new_post_mail_body(no_new_post_min, latest_post_str, now_str),
                )
                state["no_new_post_alert_sent"] = True
                state["no_new_post_alert_time"] = now_ts
                state["no_new_post_alert_min"] = no_new_post_min
                log(f"[no-new] 无新帖通知邮件 {'已发送' if mail_ok else '发送失败'}（{no_new_post_min} 分钟）")
            else:
                log(f"[no-new] 无新帖通知已发过，暂不重复（持续 {no_new_post_min} 分钟）")
            save_state(state)
        else:
            # 在阈值内：若之前发过告警，表示已恢复（抓到新帖），清除状态
            if state.get("no_new_post_alert_sent", False):
                log("[no-new] 已恢复有新帖，清除无新帖告警状态")
                state.pop("no_new_post_alert_sent", None)
                state.pop("no_new_post_alert_time", None)
                state.pop("no_new_post_alert_min", None)
                save_state(state)
    else:
        log("[no-new] DB 最新帖子时间戳不可读，跳过检查")

    # 退出码恒为 0：异常状态通过日志和邮件体现。
    # 旧代码返回 1 会让 systemd 把每 5 分钟一次的检测标记为 failed，属无意义噪音。
    return 0


if __name__ == "__main__":
    sys.exit(main())
