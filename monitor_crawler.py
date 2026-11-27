#!/usr/bin/env python3
"""从爬虫心跳判断故障，按事件发送有限的站长通知。"""

import argparse
import fcntl
import json
import os
import smtplib
import ssl
import subprocess
import time
from email.message import EmailMessage
from pathlib import Path

import crawler

STATE_FILE = Path("/var/log/treehole/monitor_state.json")
UNIT = "treehole-crawler.service"
HEARTBEAT_TIMEOUT = 600
CONFIRM_SECONDS = 300
HEALTHY_SECONDS = 600
MAIL_WINDOW = 86400
MAIL_LIMIT = 2
RESTART_COOLDOWN = 3600


def log(message):
    print(message, flush=True)


def read_json(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    if not isinstance(value, dict):
        raise ValueError(f"{path.name} 不是 JSON 对象")
    return value


def unit_status():
    result = subprocess.run(
        ["systemctl", "show", UNIT, "--property=ActiveState,MainPID"],
        check=True, capture_output=True, text=True, timeout=10,
    )
    fields = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
    return fields["ActiveState"], int(fields["MainPID"])


def condition(service, pid, health, now):
    if service in {"activating", "deactivating", "reloading"}:
        return "transition", service
    if service != "active":
        return "process", f"systemd 状态为 {service}"
    if not pid or health.get("pid") != pid:
        return "heartbeat", "当前进程尚未发布心跳"
    if now - health.get("heartbeat", 0) >= HEARTBEAT_TIMEOUT:
        return "heartbeat", "爬虫心跳超时"
    status = health["status"]
    if status == "ok" and (health.get("upstream_pid") or 0) > (health.get("db_pid") or 0):
        return "lag", "上游有尚未入库的新洞"
    return status, health.get("detail", status)


def send_email(settings, subject, body):
    sender = settings["MAIL_USER"]
    receiver = settings["SITE_OWNER_EMAIL"]
    port = int(settings.get("MAIL_PORT", "465"))
    message = EmailMessage()
    message["From"] = f"AutoTreehole Monitor <{sender}>"
    message["To"] = receiver
    message["Subject"] = subject
    message.set_content(body)
    smtp_class = smtplib.SMTP_SSL if port == 465 else smtplib.SMTP
    context = ssl.create_default_context()
    options = {"context": context} if port == 465 else {}
    try:
        with smtp_class(settings.get("MAIL_HOST", "smtpdm.aliyun.com"),
                        port, timeout=15, **options) as smtp:
            if port != 465:
                smtp.starttls(context=context)
            smtp.login(sender, settings["MAIL_PASS"])
            smtp.send_message(message)
    except (OSError, smtplib.SMTPException) as exc:
        log(f"[mail] 投递失败：{type(exc).__name__}")
        return False
    log("[mail] 已发送")
    return True


def notify(state, settings, key, subject, body, now):
    if settings.get("ALERT_MAIL_ENABLED", "false").strip().lower() in {"false", "no", "off", "0", ""}:
        return
    if not all(settings.get(name) for name in ("MAIL_USER", "MAIL_PASS", "SITE_OWNER_EMAIL")):
        log("[mail] 缺少站长邮件配置")
        return
    attempts = state["mail_attempts"]
    if len(attempts) >= MAIL_LIMIT or (attempts and now - attempts[-1] < 3600):
        log("[mail] 发送频率已达上限")
        return
    # 先登记尝试次数。进程中断或 SMTP 响应丢失也不会重发同一批邮件。
    attempts.append(now)
    crawler.atomic_json(STATE_FILE, state)
    if send_email(settings, subject, body):
        state[key] = True


def run(state, settings, service, pid, health, now):
    status, detail = condition(service, pid, health, now)
    log(f"[monitor] {status}: {detail}，库内 pid={health.get('db_pid')}，上游 pid={health.get('upstream_pid')}")
    if "mail_attempts" not in state:
        # 迁移上一版的冷却记录，保留最近已经尝试过的告警。
        state["mail_attempts"] = sorted(
            state[key] for key in ("alert_time", "last_token_alert", "no_new_post_alert_time")
            if type(state.get(key)) is int
        )
    state["mail_attempts"] = [at for at in state["mail_attempts"] if now - at < MAIL_WINDOW]

    if status == "transition":
        return
    if status == "ok":
        state.setdefault("healthy_since", now)
        if now - state["healthy_since"] >= HEALTHY_SECONDS:
            state.pop("incident", None)
            state.pop("incident_notified", None)
        expiry = health.get("token_expiry")
        if type(expiry) is int and 0 < expiry - now <= 5 * 86400 and "incident" not in state:
            key = f"expiry_{expiry}"
            for old_key in list(state):
                if old_key.startswith("expiry_") and old_key != key:
                    del state[old_key]
            if not state.get(key):
                deadline = crawler.datetime.fromtimestamp(expiry, crawler.SHANGHAI)
                notify(state, settings, key, "[AutoTreehole] 树洞凭证即将到期",
                       f"有效期至北京时间 {deadline:%Y-%m-%d %H:%M}。请通过北大树洞正常登录续期后更新服务端凭证。",
                       now)
        return
    state.pop("healthy_since", None)
    # 40008 可能反复出现并由上游自行解除，保留日志供排查。
    # comments_auth：评论接口被风控窗口间歇拒绝，爬虫已自动延后/静默，不构成凭证失效事件。
    if status in {"syncing", "verification", "comments_auth"}:
        return

    incident = state.get("incident")
    if not incident or incident["status"] != status:
        if status == "expired":
            state.pop("incident_notified", None)
        incident = state["incident"] = {"status": status, "since": now}
    elapsed = now - incident["since"]
    if status in {"heartbeat", "process"} and elapsed >= HEARTBEAT_TIMEOUT:
        if now - state.get("last_restart", 0) >= RESTART_COOLDOWN:
            state["last_restart"] = now
            crawler.atomic_json(STATE_FILE, state)
            try:
                subprocess.run(["systemctl", "--no-block", "restart", UNIT],
                               check=True, capture_output=True, timeout=10)
                log("[monitor] 已安排重启爬虫")
            except (OSError, subprocess.SubprocessError) as exc:
                log(f"[monitor] 无法安排重启：{type(exc).__name__}")

    min_age = {"expired": 0, "auth": CONFIRM_SECONDS}.get(status, HEARTBEAT_TIMEOUT)
    if elapsed < min_age or state.get("incident_notified"):
        return
    # 给可自动恢复的服务一个监控周期验证结果，再发邮件。
    if status in {"heartbeat", "process"} and now - state.get("last_restart", 0) < CONFIRM_SECONDS:
        return
    message = f"{detail}\n本地最新洞号：{health.get('db_pid') or '未知'}"
    if status == "expired":
        subject = "[AutoTreehole] 树洞 Token 已到期"
        message += ("\n请通过北大树洞正常登录，更新服务端 PKU_TOKEN 和 PKU_UUID。"
                    "\n爬虫会读取新配置并补采。")
    elif status == "auth":
        subject = "[AutoTreehole] 树洞凭证不可用"
        message += ("\n请通过北大树洞正常登录并完成校验，再更新服务端 PKU_TOKEN 和 PKU_UUID。"
                    "\n爬虫会读取更新后的配置并重试。")
    else:
        subject = f"[AutoTreehole] 爬虫同步异常（{status}）"
    notify(state, settings, "incident_notified", subject, message, now)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="只输出当前状态")
    args = parser.parse_args()
    path = Path(os.environ.get("MONITOR_ENV_PATH", crawler.ENV_PATH))
    settings = crawler.read_settings(path)
    health_path = Path(settings.get("TREEHOLE_DB_PATH", crawler.DB_PATH)).resolve().with_name(
        crawler.HEALTH_PATH.name
    )
    now = int(time.time())
    service, pid = unit_status()
    try:
        health = read_json(health_path)
    except ValueError:
        log("[monitor] 心跳文件无法解析")
        health = {}
    if args.check:
        log(str(condition(service, pid, health, now)))
        return
    with STATE_FILE.with_suffix(".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        state = read_json(STATE_FILE)
        run(state, settings, service, pid, health, now)
        crawler.atomic_json(STATE_FILE, state)


if __name__ == "__main__":
    main()
