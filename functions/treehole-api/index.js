/**
 * AutoTreehole 分析 API — HTTP 服务
 *
 * 功能：直接读取本地 treehole.db，提供帖子查询、搜索、详情、统计、AI报告接口。
 * 安全：CORS、请求频率限制、输入校验、SQL 参数化、Markdown XSS 防护。
 * 数据库：better-sqlite3（原生模块，直读本地 SQLite 文件）。
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../.env") });

const http = require("http");
const https = require("https");
const url = require("url");
const fs = require("fs");
const crypto = require("crypto");
const nodemailer = require("nodemailer");

// ==================== 配置 ====================
const DB_PATH = process.env.TREEHOLE_DB_PATH || "./treehole.db";
const PORT = process.env.PORT || 9000;
// 树洞 API Token（用于图片代理）
const PKU_TOKEN = process.env.PKU_TOKEN || "";
const PKU_UUID = process.env.PKU_UUID || "";
const PKU_API_BASE = "https://treehole.pku.edu.cn/api/";

// 邮箱验证配置（全部从环境变量读取，详见 .env.example）
const MAIL_USER = process.env.MAIL_USER || "";
const MAIL_PASS = process.env.MAIL_PASS || "";
const MAIL_HOST = process.env.MAIL_HOST || "smtpdm.aliyun.com";
const MAIL_PORT = parseInt(process.env.MAIL_PORT || "465", 10);
// 邮箱注册总开关：true=暂停(默认),false=启用；可通过环境变量 EMAIL_REGISTRATION_DISABLED=false 恢复
const EMAIL_REGISTRATION_DISABLED =
  (process.env.EMAIL_REGISTRATION_DISABLED || "true").toLowerCase() !== "false";
// 推送邮件总开关：true=暂停所有推送邮件（周报+关键词订阅），false=正常发送
// 通过环境变量 PUSH_EMAIL_DISABLED=false 启用
const PUSH_EMAIL_DISABLED =
  (process.env.PUSH_EMAIL_DISABLED || "true").toLowerCase() !== "false";
const MAIL_FROM = `"AutoTreehole" <${MAIL_USER}>`;
const ALLOWED_EMAIL_DOMAINS = ["pku.edu.cn", "stu.pku.edu.cn"];
const TOKEN_SECRET = process.env.TOKEN_SECRET || "";
const TOKEN_MAX_AGE = 30 * 24 * 3600; // 令牌有效期 30 天（秒）
const CODE_TTL = 5 * 60;              // 验证码 5 分钟有效
const CODE_RESEND_INTERVAL = 60;       // 同一邮箱 60 秒才能重发
const CODE_MAX_ATTEMPTS = 5;           // 验证码最多尝试 5 次
const VERIFY_IP_DAILY_LIMIT = 10;      // 每 IP 每天最多 10 次验证请求

// 数据后台密码
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";

// 站长邮箱（接收用户留言，绝不暴露给前端）
const SITE_OWNER_EMAIL = process.env.SITE_OWNER_EMAIL || "";
// 站点公开地址（用于邮件内链接，如 https://autoth.example.com）
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
// 留言频率限制（防邮箱轰炸，但不过严以免误伤正常用户）
const MESSAGE_IP_HOURLY_LIMIT = 3;   // 每 IP 每小时最多 3 条
const MESSAGE_IP_DAILY_LIMIT = 8;    // 每 IP 每天最多 8 条
const MESSAGE_GLOBAL_HOURLY_LIMIT = 50; // 全局每小时最多 50 条（避免大批正常用户同时留言被误限）

// 频率限制：每 IP 每分钟最多 30 次普通请求、5 次报告请求
const RATE_LIMIT_NORMAL = 30;
// 访客密钥请求（内部隐藏入口）：共享桶每分钟 120 次（内部多人共用）
const RATE_LIMIT_GUEST = 120;
const RATE_LIMIT_REPORT = 5;
const RATE_WINDOW_MS = 60_000;
// 全局报告频率：所有用户合计每分钟最多 30 次、每天最多 500 次（防止分布式滥用 MiniMax Key）
const GLOBAL_REPORT_LIMIT_PER_MIN = 30;
const GLOBAL_REPORT_LIMIT_PER_DAY = 500;
// 每 IP 每天最多 30 次报告
const IP_DAILY_REPORT_LIMIT = 30;
const DAY_MS = 86_400_000;

// Agent 接入：个人 API Token 限流（独立桶，按 token）
const AGENT_RATE_PER_MIN = 20;    // 每 token 每分钟
const AGENT_RATE_PER_DAY = 500;   // 每 token 每天
const AGENT_GLOBAL_PER_MIN = 60;  // 全局每分钟（保护小机器）
const AGENT_MAX_TOKENS_PER_USER = 3;  // 每账号最多 Token 数
const AGENT_LIST_LIMIT = 30;      // 列表接口单次最大返回数
const AGENT_DIGEST_DEFAULT_DAYS = 3;  // digest 默认回看天数
// Agent 安全：Token 绑定首次使用的 IP+UA 指纹（防止传播后任意校外用户使用）
const AGENT_FINGERPRINT_BIND_WINDOW_SEC = 7 * 24 * 3600; // 首次使用后 7 天内仍允许指纹锁定完成（兜底）
const AGENT_FINGERPRINT_GRACE_MIN = 5; // 指纹建立缓冲期（分钟）：该期间允许多个 IP 绑定（避免本地 npx/客户端预热误锁）

// 输入限制
const MAX_KEYWORD_LEN = 80;
const MAX_LIMIT = 500;
const MAX_DAYS = 365;
const MAX_POSTS_FOR_LLM = 200;
const MIN_USEFUL_LEN = 4;

// LLM 服务配置（MiniMax / DeepSeek 为服务器提供的公共服务，其余需网友自行提供 Key）
const LLM_PROVIDERS = {
  minimax:   { key: "MINIMAX_API_KEY",   url: "https://api.minimax.chat/v1/text/chatcompletion_v2",                 model: "MiniMax-M3",       fmt: "openai", public: true,
    models: ["MiniMax-M3"] },
  deepseek:  { key: "DEEPSEEK_API_KEY",  url: "https://api.deepseek.com/v1/chat/completions",                       model: "deepseek-chat",    fmt: "openai", public: true,
    models: ["deepseek-chat", "deepseek-reasoner"] },
  openai:    { key: "OPENAI_API_KEY",    url: "https://api.openai.com/v1/chat/completions",                        model: "gpt-5.4-mini",     fmt: "openai", public: false,
    models: ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"] },
  anthropic: { key: "ANTHROPIC_API_KEY", url: "https://api.anthropic.com/v1/messages",                             model: "claude-sonnet-5",  fmt: "anthropic", public: false,
    models: ["claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5"] },
  kimi:      { key: "MOONSHOT_API_KEY",  url: "https://api.moonshot.cn/v1/chat/completions",                       model: "kimi-k2.5",        fmt: "openai", public: false,
    models: ["kimi-k2.5", "kimi-k2-0905-preview", "kimi-k2-turbo-preview"] },
  glm:       { key: "GLM_API_KEY",       url: "https://open.bigmodel.cn/api/paas/v4/chat/completions",              model: "glm-4.6",          fmt: "openai", public: false,
    models: ["glm-4.6", "glm-4.5", "glm-4.5-flash"] },
};

// 运行时限额追踪：记录已达限额的 public provider 及其标记时间，1 小时后自动恢复为可用
// 结构：Map<providerName, timestamp_ms>
const quotaExhausted = new Map();
const QUOTA_EXPIRE_MS = 60 * 60 * 1000; // 1 小时后自动重试该 provider
// 每 10 分钟清理过期记录
setInterval(() => {
  const now = Date.now();
  for (const [k, t] of quotaExhausted) {
    if (now - t > QUOTA_EXPIRE_MS) quotaExhausted.delete(k);
  }
}, 10 * 60 * 1000).unref?.();

/**
 * 主动探测单个 public provider 的真实可用性。
 * 发送最小请求（max_tokens=1），根据 HTTP 状态码与响应体判断是否限额：
 *   - 429 / 余额不足 / quota 相关 → 标记限额
 *   - 其他响应（含 400）→ key 有效且未限额，清除限额标记
 *   - 网络错误 → 保守不改变状态
 * 探测在启动后 10s 执行一次，之后每 10 分钟探测一次，确保状态真实。
 */
async function probeProvider(name, p) {
  const apiKey = process.env[p.key];
  if (!apiKey) return;
  const isAnthropic = p.fmt === "anthropic";
  const headers = { "Content-Type": "application/json" };
  let body;
  if (isAnthropic) {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    body = JSON.stringify({ model: p.model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] });
  } else {
    headers["Authorization"] = `Bearer ${apiKey}`;
    body = JSON.stringify({ model: p.model, max_tokens: 1, stream: false, messages: [{ role: "user", content: "hi" }] });
  }
  try {
    const resp = await fetch(p.url, { method: "POST", headers, body, signal: AbortSignal.timeout(30_000) });
    const text = await resp.text();
    // 限额判断：429 或错误体含 quota/limit/exceeded/余额不足 等
    const isQuota = resp.status === 429 || /quota|rate.?limit|exceeded|too many|余额不足|频率|limit reached|insufficient_balance/i.test(text);
    // MiniMax 限额时 HTTP 可能 200，但 base_resp.status_code 非 0
    let isMiniMaxQuota = false;
    try {
      const j = JSON.parse(text);
      if (j && j.base_resp && j.base_resp.status_code && j.base_resp.status_code !== 0) {
        const msg = j.base_resp.status_msg || "";
        isMiniMaxQuota = /quota|limit|exceeded|余额|频率|上限|用量|套餐|积分/i.test(msg);
      }
    } catch (_) {}
    if (isQuota || isMiniMaxQuota) {
      quotaExhausted.set(name, Date.now());
      console.log(`[probe] ${name} 已达限额，标记为不可用`);
    } else {
      // 任何非限额响应（含 400 参数错误）都说明 key 有效、未限额
      if (quotaExhausted.has(name)) {
        quotaExhausted.delete(name);
        console.log(`[probe] ${name} 已恢复可用，清除限额标记`);
      }
    }
  } catch (e) {
    // 网络超时/连接失败：保守不改变状态，避免误判
    console.log(`[probe] ${name} 探测失败（网络）: ${e.message}`);
  }
}

// 探测所有 public provider
async function probeAllProviders() {
  for (const [name, p] of Object.entries(LLM_PROVIDERS)) {
    if (p.public) await probeProvider(name, p);
  }
}

// 启动后 10s 探测一次（等待服务完全启动），之后每 10 分钟探测一次，确保状态真实
setTimeout(probeAllProviders, 10_000);
setInterval(probeAllProviders, 10 * 60 * 1000).unref?.();

// ==================== 频率限制 ====================
const rateBuckets = new Map();
// Agent Token 限流桶：token_hash -> { min:[ts], day:[ts] }
const agentRateBuckets = new Map();
let agentGlobalMin = []; // 全局每分钟计数
// 全局报告计数（分钟级 + 日级）
let globalReportMin = [];
let globalReportDay = [];
// 留言计数：按 IP（小时级 + 日级）+ 全局小时级
const messageIpHourly = new Map(); // ip -> [timestamps]
const messageIpDaily = new Map();  // ip -> [timestamps]
let messageGlobalHourly = [];

function messageRateCheck(ip) {
  const now = Date.now();
  const HOUR = 3600_000;
  const DAY = 86_400_000;
  // IP 小时级
  let h = messageIpHourly.get(ip) || [];
  h = h.filter(t => now - t < HOUR);
  if (h.length >= MESSAGE_IP_HOURLY_LIMIT) return false;
  // IP 日级
  let d = messageIpDaily.get(ip) || [];
  d = d.filter(t => now - t < DAY);
  if (d.length >= MESSAGE_IP_DAILY_LIMIT) return false;
  // 全局小时级
  messageGlobalHourly = messageGlobalHourly.filter(t => now - t < HOUR);
  if (messageGlobalHourly.length >= MESSAGE_GLOBAL_HOURLY_LIMIT) return false;
  // 通过，记录
  h.push(now); d.push(now); messageGlobalHourly.push(now);
  messageIpHourly.set(ip, h);
  messageIpDaily.set(ip, d);
  return true;
}

// 定时清理过期计数
setInterval(() => {
  const now = Date.now();
  const HOUR = 3600_000;
  const DAY = 86_400_000;
  for (const [ip, arr] of messageIpHourly) {
    if (arr.every(t => now - t >= HOUR)) messageIpHourly.delete(ip);
  }
  for (const [ip, arr] of messageIpDaily) {
    if (arr.every(t => now - t >= DAY)) messageIpDaily.delete(ip);
  }
}, 3600_000);

function rateLimit(ip, isReport, isGuest = false) {
  const now = Date.now();
  // 访客密钥请求（内部隐藏入口 /findus/）：多人可能共享同一出口 IP，
  // 使用独立共享桶 + 更高限额，避免误伤内部用户
  const bucketKey = isGuest ? "__guest_entry__" : ip;
  const normalLimit = isGuest ? RATE_LIMIT_GUEST : RATE_LIMIT_NORMAL;
  let bucket = rateBuckets.get(bucketKey);
  if (!bucket) { bucket = { normal: [], report: [], reportDay: [] }; rateBuckets.set(bucketKey, bucket); }
  // 普通请求：每 IP 每分钟 N 次
  if (!isReport) {
    bucket.normal = bucket.normal.filter((t) => now - t < RATE_WINDOW_MS);
    if (bucket.normal.length >= normalLimit) return false;
    bucket.normal.push(now);
    return true;
  }
  // 报告请求：多重限制
  // 1) 每 IP 每分钟
  bucket.report = bucket.report.filter((t) => now - t < RATE_WINDOW_MS);
  if (bucket.report.length >= RATE_LIMIT_REPORT) return false;
  // 2) 每 IP 每天
  bucket.reportDay = bucket.reportDay.filter((t) => now - t < DAY_MS);
  if (bucket.reportDay.length >= IP_DAILY_REPORT_LIMIT) return false;
  // 3) 全局每分钟
  globalReportMin = globalReportMin.filter((t) => now - t < RATE_WINDOW_MS);
  if (globalReportMin.length >= GLOBAL_REPORT_LIMIT_PER_MIN) return false;
  // 4) 全局每天
  globalReportDay = globalReportDay.filter((t) => now - t < DAY_MS);
  if (globalReportDay.length >= GLOBAL_REPORT_LIMIT_PER_DAY) return false;
  // 全部通过，记录
  bucket.report.push(now);
  bucket.reportDay.push(now);
  globalReportMin.push(now);
  globalReportDay.push(now);
  return true;
}

// 报告调用日志（审计用，只记录元信息，不含 Key）
function logReportCall(ip, provider, mode, success, errMsg) {
  const ts = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
  console.log(`[report] ${ts} ip=${ip} provider=${provider} mode=${mode} ${success ? "OK" : "FAIL:" + (errMsg || "")}`);
  // 入库（异步，失败不影响主流程）
  try {
    if (db) {
      db.prepare(
        "INSERT INTO report_logs (ip, provider, mode, success, err_msg, created_at) VALUES (?,?,?,?,?,?)"
      ).run(ip || "", provider || "", mode || "", success ? 1 : 0, errMsg || "", Math.floor(Date.now() / 1000));
    }
  } catch (e) { /* 入库失败忽略 */ }
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of rateBuckets) {
    const normalEmpty = b.normal.every((t) => now - t >= RATE_WINDOW_MS);
    const reportEmpty = b.report.every((t) => now - t >= RATE_WINDOW_MS);
    const dayEmpty = (!b.reportDay || b.reportDay.every((t) => now - t >= DAY_MS));
    if (normalEmpty && reportEmpty && dayEmpty) {
      rateBuckets.delete(ip);
    }
  }
}, RATE_WINDOW_MS);

/**
 * Agent Token 限流（独立桶，按 token_hash 计量）
 * @returns {boolean} true=允许，false=超限
 */
function agentRateLimit(tokenHash) {
  const now = Date.now();
  let b = agentRateBuckets.get(tokenHash);
  if (!b) { b = { min: [], day: [] }; agentRateBuckets.set(tokenHash, b); }
  // 每 token 每分钟
  b.min = b.min.filter((t) => now - t < RATE_WINDOW_MS);
  if (b.min.length >= AGENT_RATE_PER_MIN) return false;
  // 每 token 每天
  b.day = b.day.filter((t) => now - t < DAY_MS);
  if (b.day.length >= AGENT_RATE_PER_DAY) return false;
  // 全局每分钟
  agentGlobalMin = agentGlobalMin.filter((t) => now - t < RATE_WINDOW_MS);
  if (agentGlobalMin.length >= AGENT_GLOBAL_PER_MIN) return false;
  // 通过，记录
  b.min.push(now); b.day.push(now); agentGlobalMin.push(now);
  return true;
}

// 清理 Agent 限流桶
setInterval(() => {
  const now = Date.now();
  for (const [h, b] of agentRateBuckets) {
    if (b.min.every((t) => now - t >= RATE_WINDOW_MS) && b.day.every((t) => now - t >= DAY_MS)) {
      agentRateBuckets.delete(h);
    }
  }
}, RATE_WINDOW_MS);

// ==================== 安全告警系统 ====================
// 任何报错/超频/攻击/服务失败/可疑用户事件 → 入库 alert_logs + 邮件通知站长
// 节流：同 type 事件 ALERT_THROTTLE_MS 内只发一封邮件（但每次都入库，保证日志完整）
const ALERT_THROTTLE_MS = 10 * 60_000; // 10 分钟
const alertLastNotify = new Map(); // type -> 上次发邮件时间戳

// 告警级别 → 邮件主题前缀 + emoji
const ALERT_LEVEL_META = {
  info:    { tag: "[告警-信息]", emoji: "ℹ️" },
  warn:    { tag: "[告警-警告]", emoji: "⚠️" },
  error:   { tag: "[告警-严重]", emoji: "🚨" },
};

/**
 * 记录安全告警：入库 + 邮件通知（带节流）
 * @param {string} level   - info / warn / error
 * @param {string} type    - rate_limit / ssrf / brute_force / server_error / suspicious / token_warn
 * @param {string} subject - 一句话概述
 * @param {string} detail  - 详细信息（可选）
 * @param {string} ip      - 来源 IP（可选）
 */
function alertAdmin(level, type, subject, detail = "", ip = "") {
  const now = Date.now();
  const ts = new Date(now).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
  // 1) 入库（每次都记，保证日志完整）
  let notified = 0;
  try {
    if (db) {
      db.prepare(
        "INSERT INTO alert_logs (level, type, subject, detail, ip, notified, created_at) VALUES (?,?,?,?,?,?,?)"
      ).run(level, type, subject, detail.slice(0, 4000), ip, 0, Math.floor(now / 1000));
    }
  } catch (e) { /* 入库失败不阻断主流程 */ }

  // 2) 节流：同 type 10 分钟内只发一封邮件
  const last = alertLastNotify.get(type) || 0;
  if (now - last < ALERT_THROTTLE_MS) {
    return; // 节流期内，仅入库不发邮件
  }
  alertLastNotify.set(type, now);
  notified = 1;
  try {
    if (db) {
      db.prepare("UPDATE alert_logs SET notified = 1 WHERE id = last_insert_rowid()").run();
    }
  } catch (e) { /* ignore */ }

  // 3) 发邮件
  if (!SITE_OWNER_EMAIL || !MAIL_USER) return;
  const meta = ALERT_LEVEL_META[level] || ALERT_LEVEL_META.warn;
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;background:#F5F5F7;border-radius:12px;">
    <h2 style="color:#1D1D1F;font-size:18px;font-weight:600;margin-bottom:20px;">${meta.emoji} AutoTreehole 安全告警</h2>
    <table style="width:100%;font-size:14px;color:#1D1D1F;line-height:1.8;margin-bottom:20px;">
      <tr><td style="color:#86868B;width:90px;vertical-align:top;">级别</td><td><b>${level.toUpperCase()}</b></td></tr>
      <tr><td style="color:#86868B;vertical-align:top;">类型</td><td>${type}</td></tr>
      <tr><td style="color:#86868B;vertical-align:top;">事件</td><td>${esc(subject)}</td></tr>
      <tr><td style="color:#86868B;vertical-align:top;">来源 IP</td><td>${esc(ip) || "未知"}</td></tr>
      <tr><td style="color:#86868B;vertical-align:top;">时间</td><td>${ts}</td></tr>
    </table>
    ${detail ? `<div style="background:#fff;border-radius:8px;padding:20px 24px;"><p style="color:#1D1D1F;font-size:13px;line-height:1.8;white-space:pre-wrap;">${esc(detail)}</p></div>` : ""}
    <p style="color:#86868B;font-size:12px;margin-top:16px;">此邮件由 AutoTreehole 告警系统自动发送 · 同类事件 10 分钟内仅通知一次，完整日志见数据后台</p>
  </div>`;
  getMailer().sendMail({
    from: MAIL_FROM,
    to: SITE_OWNER_EMAIL,
    subject: `${meta.tag} ${subject.slice(0, 60)}`,
    html,
  }).then(() => {
    console.log(`[alert] 已通知站长: [${level}] ${type} - ${subject}`);
  }).catch(e => {
    console.error(`[alert] 邮件发送失败: ${e.message}`);
    alertLastNotify.delete(type); // 发送失败则重置节流，允许下次重试
  });
}

// 定时清理节流记录，避免内存泄漏
setInterval(() => {
  const now = Date.now();
  for (const [type, t] of alertLastNotify) {
    if (now - t >= ALERT_THROTTLE_MS) alertLastNotify.delete(type);
  }
}, 3600_000);

// ==================== 工具函数 ====================

/** 解析 JWT 的 exp 字段（不验签），返回剩余天数；失败返回 null */
function tokenDaysLeft(token) {
  if (!token) return null;
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
    if (!payload.exp) return null;
    return (payload.exp - Date.now() / 1000) / 86400;
  } catch {
    return null;
  }
}

function getClientIp(req) {
  // 仅信任 nginx 设置的 X-Real-IP（nginx 用 $remote_addr 覆盖，客户端无法伪造）
  // 不信任 X-Forwarded-For（nginx 用 $proxy_add_x_forwarded_for 追加，客户端可伪造）
  const real = req.headers["x-real-ip"];
  if (real && typeof real === "string") return real.trim();
  const raw = req.socket.remoteAddress || "unknown";
  return raw.replace(/^::ffff:/, "");
}

// 判断当前请求是否是 HTTPS：优先信任 nginx 设置的 X-Forwarded-Proto
//（nginx 反代时通过 `proxy_set_header X-Forwarded-Proto $scheme` 注入真实协议）
function isHttpsReq(req) {
  const proto = (req.headers["x-forwarded-proto"] || "").toLowerCase();
  if (proto === "https") return true;
  if (proto === "http") return false;
  // 后端被直接访问（绕过 nginx）的兜底：用 socket 判断
  return (req.socket && req.socket.encrypted) === true;
}

// 生成 treehole_token 的 Set-Cookie 头。
// 关键修复：Secure 标志只在 HTTPS 时加，避免 HTTP 环境下浏览器拒绝存储 → 导致登录状态不持久。
// 同时输出"双 cookie"策略：
//   1) HttpOnly + Secure（如是 HTTPS）+ SameSite=Lax —— 真正的鉴权凭据，前端 JS 读不到，防 XSS 盗号
//   2) 非 HttpOnly（JS 可读）的同名 cookie —— 兜底标识，前端 checkAuth 通过它判断"是否曾经登录过"
function buildAuthCookie(token, req) {
  const secureFlag = isHttpsReq(req) ? "; Secure" : "";
  // 清除时用 Max-Age=0 真正删除；下发时用 30 天
  const maxAge = `; Max-Age=${token ? TOKEN_MAX_AGE : 0}`;
  // 注意：每个属性必须用 "; " 分隔，否则会拼成 "HttpOnlyPath=/"，Path 失效后浏览器
  // 会把作用域默认成请求路径（如 /api/auth/），导致其他接口一律收不到 cookie → 401
  const attrs = `Path=/; SameSite=Lax${secureFlag}${maxAge}`;
  if (!token) {
    // 清除：两个一起清
    return [
      `treehole_token=; HttpOnly; ${attrs}`,
      `treehole_token_visible=; ${attrs}`
    ];
  }
  return [
    // 1) 真正鉴权 cookie（HttpOnly + Secure）
    `treehole_token=${token}; HttpOnly; ${attrs}`,
    // 2) 兜底标识（JS 可读，用于让前端能立刻感知"已登录"，并兼容某些浏览器/代理吃掉 HttpOnly cookie 的场景）
    //    注意：这个值只是"已登录"的标记，不含 token 本身，无法伪造身份。
    `treehole_token_visible=1; ${attrs}`
  ];
}

function setAuthCookies(res, token, req) {
  for (const c of buildAuthCookie(token, req)) {
    res.appendHeader("Set-Cookie", c);
  }
  // 清理旧 bug 遗留的 /api/auth 作用域 cookie（曾被浏览器按请求路径默认），
  // 否则它会在 /api/auth/* 请求里与新 cookie 同时出现并优先生效
  const secureFlag = isHttpsReq(req) ? "; Secure" : "";
  res.appendHeader("Set-Cookie", `treehole_token=; Max-Age=0; Path=/api/auth; SameSite=Lax${secureFlag}`);
  res.appendHeader("Set-Cookie", `treehole_token_visible=; Max-Age=0; Path=/api/auth; SameSite=Lax${secureFlag}`);
}

function clearAuthCookies(res, req) {
  for (const c of buildAuthCookie(null, req)) {
    res.appendHeader("Set-Cookie", c);
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  });
  res.end(body);
}

function sendError(res, status, message) { sendJson(res, status, { error: message }); }

/** 退订确认 HTML 页（邮件链接点击后展示） */
function sendUnsubHtml(res, message) {
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>退订确认</title></head>
  <body style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#F5F5F7;margin:0;padding:48px 24px;">
    <div style="max-width:420px;margin:0 auto;background:#fff;border-radius:12px;padding:40px 32px;text-align:center;">
      <div style="font-size:40px;margin-bottom:16px;">✓</div>
      <h1 style="color:#1D1D1F;font-size:20px;font-weight:600;margin:0 0 12px;">退订成功</h1>
      <p style="color:#86868B;font-size:14px;line-height:1.6;margin:0;">${message}</p>
      <p style="color:#86868B;font-size:12px;margin-top:24px;">你将不再收到该关键词的推送邮件。如需重新订阅，请前往 AutoTreehole 网站订阅页。</p>
    </div>
  </body></html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function fmtTime(ts) {
  if (!ts) return "未知时间";
  return new Date(ts * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
}

function isUseful(text) {
  const s = (text || "").trim();
  if (s.length < MIN_USEFUL_LEN) return false;
  let alpha = 0;
  for (const c of s) { if (/[a-zA-Z\u4e00-\u9fff]/.test(c)) { alpha++; if (alpha >= 2) return true; } }
  return false;
}

/** HTML 转义（用于邮件正文，防止帖子内容破坏 HTML / 注入） */
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function validateInt(val, min, max, def) {
  const n = parseInt(val, 10);
  if (isNaN(n)) return def;
  return Math.max(min, Math.min(max, n));
}

/** 判断 IP 字符串是否为内网/本地/链路本地地址（IPv4 + IPv6） */
function isPrivateIP(ip) {
  const s = String(ip).toLowerCase();
  // IPv4
  if (/^127\./.test(s) || /^10\./.test(s) || /^192\.168\./.test(s)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true;
  if (/^169\.254\./.test(s)) return true;
  if (/^0\./.test(s) || s === "0.0.0.0") return true;
  // IPv4-mapped IPv6
  if (/^::ffff:/.test(s)) {
    const v4 = s.replace(/^::ffff:/, "");
    return isPrivateIP(v4);
  }
  // IPv6 本地回环 / ULA / link-local
  if (s === "::1" || s === "localhost") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(s)) return true;   // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/.test(s)) return true;    // fe80::/10 link-local
  return false;
}

/** 安全校验：禁止 LLM 请求指向内网/本地/元数据地址（防 SSRF）
 *  异步版本：先做字符串黑名单快检，再 DNS 解析后校验所有返回 IP（防 DNS rebinding） */
async function assertSafeUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error("API URL 格式无效"); }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("API URL 协议无效（仅允许 http/https）");
  }
  const host = parsed.hostname.toLowerCase();
  // 第一层：字符串黑名单快检（拦截字面量内网地址）
  if (host === "localhost" || host === "::1" || host === "0.0.0.0" || isPrivateIP(host)) {
    throw new Error("不允许指向本地/内网地址");
  }
  // 第二层：DNS 解析后校验所有返回的 IP（防 DNS rebinding：域名解析到内网）
  const dns = require("dns").promises;
  try {
    const addrs = await dns.lookup(host, { all: true });
    for (const { address } of addrs) {
      if (isPrivateIP(address)) {
        throw new Error(`不允许指向内网地址（${host} → ${address}）`);
      }
    }
  } catch (e) {
    // DNS 解析失败：若 host 是 IP 字面量则已被第一层拦截；若是域名解析失败则放行让 fetch 自行报错
    if (e.message && e.message.includes("不允许指向")) throw e;
    // 其他 DNS 错误（ENOTFOUND 等）不拦截，交给 fetch 处理
  }
}

// ==================== 数据库（better-sqlite3 直读本地文件） ====================
let Database = null;
let db = null;

function ensureDb() {
  if (db) return db;
  Database = require("better-sqlite3");
  db = new Database(DB_PATH, { readonly: false, fileMustExist: true });
  // 开启 WAL 模式，支持并发读写
  db.pragma("journal_mode = WAL");
  // 创建用户认证与数据统计相关表
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      email         TEXT UNIQUE NOT NULL,
      verified_at   INTEGER NOT NULL,
      last_visit    INTEGER,
      visit_count   INTEGER DEFAULT 0,
      total_duration INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS verify_codes (
      email     TEXT PRIMARY KEY,
      code      TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      sent_at   INTEGER NOT NULL,
      attempts  INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS post_views (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      pid        INTEGER NOT NULL,
      user_email TEXT,
      user_ip    TEXT,
      viewed_at  INTEGER NOT NULL,
      duration   INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS visit_logs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_email  TEXT,
      ip          TEXT,
      entered_at  INTEGER NOT NULL,
      last_active INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_post_views_pid ON post_views(pid);
    CREATE INDEX IF NOT EXISTS idx_post_views_viewed_at ON post_views(viewed_at);
    CREATE INDEX IF NOT EXISTS idx_users_verified_at ON users(verified_at);
    CREATE INDEX IF NOT EXISTS idx_visit_logs_entered_at ON visit_logs(entered_at);
    CREATE TABLE IF NOT EXISTS invite_codes (
      code        TEXT PRIMARY KEY,
      note        TEXT,
      created_at  INTEGER NOT NULL,
      used_at     INTEGER,
      used_by     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_invite_codes_used ON invite_codes(used_at);
    CREATE TABLE IF NOT EXISTS report_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ip         TEXT,
      provider   TEXT,
      mode       TEXT,
      success    INTEGER NOT NULL,
      err_msg    TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_report_logs_created ON report_logs(created_at);
    CREATE TABLE IF NOT EXISTS favorites (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_email TEXT NOT NULL,
      pid        INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(user_email, pid)
    );
    CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_email);
    CREATE INDEX IF NOT EXISTS idx_favorites_pid ON favorites(pid);
    CREATE TABLE IF NOT EXISTS subscriptions (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_email   TEXT NOT NULL,
      notify_email TEXT NOT NULL,
      keyword      TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      UNIQUE(user_email, keyword)
    );
    CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_email);
    CREATE INDEX IF NOT EXISTS idx_subs_keyword ON subscriptions(keyword);
    CREATE TABLE IF NOT EXISTS subscription_sent (
      sub_id  INTEGER NOT NULL,
      pid     INTEGER NOT NULL,
      sent_at INTEGER NOT NULL,
      PRIMARY KEY(sub_id, pid)
    );
    CREATE INDEX IF NOT EXISTS idx_sub_sent_sub ON subscription_sent(sub_id);
    CREATE TABLE IF NOT EXISTS sub_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS alert_logs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      level      TEXT NOT NULL,        -- info / warn / error
      type       TEXT NOT NULL,        -- rate_limit / ssrf / brute_force / server_error / suspicious / token_warn
      subject    TEXT NOT NULL,
      detail     TEXT,
      ip         TEXT,
      notified   INTEGER DEFAULT 0,    -- 是否已发邮件（1=已发，0=节流未发）
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_logs_created ON alert_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_alert_logs_type ON alert_logs(type, created_at);
    CREATE TABLE IF NOT EXISTS weekly_reports (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      week_start INTEGER NOT NULL,   -- 上周一 00:00（上海时间）的时间戳（秒）
      week_end   INTEGER NOT NULL,   -- 本周一 00:00（上海时间）的时间戳（秒）
      content    TEXT NOT NULL,      -- 已 enrich 的 Markdown 周报
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_weekly_reports_start ON weekly_reports(week_start);

    -- 树洞周报邮件订阅：每周一生成周报后自动发送给订阅用户
    CREATE TABLE IF NOT EXISTS weekly_report_subscriptions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_email  TEXT NOT NULL,
      notify_email TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      UNIQUE(user_email)
    );
    CREATE INDEX IF NOT EXISTS idx_weekly_report_subs_user ON weekly_report_subscriptions(user_email);

    -- Agent 接入：用户个人 API Token（仅 PKU 邮箱用户可用）
    CREATE TABLE IF NOT EXISTS agent_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_email TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,   -- 存 SHA-256 hash，不存明文
      label TEXT DEFAULT '',
      last_used_at INTEGER DEFAULT 0,
      call_count INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER DEFAULT 0,      -- 0=有效，>0=已撤销
      -- 新增：安全绑定字段（首次使用 IP/UA 指纹，防止 Token 被校外扩散滥用）
      bound_ip TEXT DEFAULT '',
      bound_ua_hash TEXT DEFAULT '',
      bound_at INTEGER DEFAULT 0,
      -- 新增：短期自动过期（默认 90 天不使用自动失效，降低泄露窗口）
      expire_at INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_agent_tokens_hash ON agent_tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_agent_tokens_user ON agent_tokens(user_email);

    -- 作者信箱留言记录（登录用户 + 访客均入库）
    CREATE TABLE IF NOT EXISTS messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_email TEXT DEFAULT '',            -- 登录用户的邮箱；访客留言为空
      source     TEXT DEFAULT '',            -- 访客留言来源（如"获取邀请码""遇到问题"）；登录用户为空
      contact    TEXT DEFAULT '',            -- 联系方式（访客必填，登录用户选填）
      content    TEXT NOT NULL,              -- 留言正文
      ip         TEXT DEFAULT '',            -- 发送者 IP
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);
  `);
  // 兼容已存在的表：补充 pledged 字段
  try {
    db.exec("ALTER TABLE users ADD COLUMN pledged INTEGER DEFAULT 0");
  } catch (e) { /* 字段已存在则忽略 */ }
  // 兼容已存在的表：补充 banned / banned_at 字段（封禁用户登录）
  try {
    db.exec("ALTER TABLE users ADD COLUMN banned INTEGER DEFAULT 0");
    db.exec("ALTER TABLE users ADD COLUMN banned_at INTEGER");
  } catch (e) { /* 字段已存在则忽略 */ }
  // 兼容已存在的表：补充 verify_codes.ip 字段（用于每 IP 每日验证次数限制）
  try {
    db.exec("ALTER TABLE verify_codes ADD COLUMN ip TEXT DEFAULT ''");
    db.exec("CREATE INDEX IF NOT EXISTS idx_verify_codes_ip ON verify_codes(ip, sent_at)");
  } catch (e) { /* 字段已存在则忽略 */ }
  // 兼容已存在的表：补充 agent_tokens 安全绑定字段
  try {
    db.exec("ALTER TABLE agent_tokens ADD COLUMN bound_ip TEXT DEFAULT ''");
    db.exec("ALTER TABLE agent_tokens ADD COLUMN bound_ua_hash TEXT DEFAULT ''");
    db.exec("ALTER TABLE agent_tokens ADD COLUMN bound_at INTEGER DEFAULT 0");
    db.exec("ALTER TABLE agent_tokens ADD COLUMN expire_at INTEGER DEFAULT 0");
  } catch (e) { /* 字段已存在则忽略 */ }
  // 兼容已存在的表：补充密码登录相关字段（2026-08-28 密码登录改造）
  try { db.exec("ALTER TABLE users ADD COLUMN password_hash TEXT DEFAULT ''"); } catch (e) { /* 字段已存在则忽略 */ }
  try { db.exec("ALTER TABLE users ADD COLUMN password_salt TEXT DEFAULT ''"); } catch (e) { /* 字段已存在则忽略 */ }
  try { db.exec("ALTER TABLE users ADD COLUMN password_set_at INTEGER DEFAULT 0"); } catch (e) { /* 字段已存在则忽略 */ }
  try { db.exec("ALTER TABLE users ADD COLUMN avatar_seed TEXT DEFAULT ''"); } catch (e) { /* 字段已存在则忽略 */ }
  // 密码尝试表（防爆破）
  db.exec(`
    CREATE TABLE IF NOT EXISTS password_attempts (
      email        TEXT NOT NULL,
      ip           TEXT DEFAULT '',
      attempted_at INTEGER NOT NULL,
      success      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pwd_attempts_email ON password_attempts(email, attempted_at);
  `);
  console.log("[db] 数据库已连接（可写模式）:", DB_PATH);
  return db;
}

/**
 * 执行参数化查询，返回对象数组。
 */
function queryAll(sqlStr, params = []) {
  const stmt = db.prepare(sqlStr);
  return stmt.all(...params);
}

function queryOne(sqlStr, params = []) {
  const stmt = db.prepare(sqlStr);
  return stmt.get(...params) || null;
}

// ==================== 查询函数 ====================
function queryStats() {
  const holes = queryOne("SELECT COUNT(*) as c FROM holes").c;
  const comments = queryOne("SELECT COUNT(*) as c FROM comments").c;
  // 一次查询同时拿到 pid / timestamp / likes，节省 DB round-trip
  const tr = queryOne("SELECT MIN(timestamp) as min, MAX(timestamp) as max, MAX(pid) as latest_pid FROM holes");
  const avg = queryOne("SELECT AVG(likenum) as l, AVG(reply) as r FROM holes");
  const since = Math.floor(Date.now() / 1000) - 7 * 86400;
  const week = queryOne("SELECT COUNT(*) as c FROM holes WHERE timestamp >= ?", [since]).c;
  // 最新一条洞的发布时间 + 收藏数（实时显示用，cache 1 分钟）
  const latestRow = tr.latest_pid
    ? queryOne("SELECT pid, timestamp, likenum FROM holes WHERE pid = ?", [tr.latest_pid])
    : null;
  // 话题分布（近 7 天各分类帖子数 + 占比）
  const catRows = queryAll(
    "SELECT COALESCE(category,'其他') as category, COUNT(*) as count FROM holes WHERE timestamp >= ? GROUP BY category ORDER BY count DESC",
    [since]
  );
  const total7d = catRows.reduce((s, r) => s + r.count, 0);
  const categories = catRows.map(r => ({
    name: r.category,
    count: r.count,
    percent: total7d > 0 ? Math.round(r.count / total7d * 1000) / 10 : 0
  }));
  return {
    holes, comments, week,
    avg_like: avg.l || 0, avg_reply: avg.r || 0,
    min_ts: tr.min, max_ts: tr.max,
    latest_pid: tr.latest_pid,
    latest_ts: latestRow ? latestRow.timestamp : null,
    latest_like: latestRow ? latestRow.likenum : null,
    categories, total_7d: total7d
  };
}

// sort: 'like' = 收藏量降序（默认），'time' = 发布时间降序（最新发布优先）
const HOT_SORT_MAP = { like: "likenum DESC, pid DESC", time: "timestamp DESC, pid DESC" };

function queryHot(days, limit, minLike, sort, offset = 0) {
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const orderBy = HOT_SORT_MAP[sort] || HOT_SORT_MAP.like; // 白名单取值，防注入
  if (minLike && minLike > 0) {
    return queryAll(
      `SELECT pid, text, timestamp, likenum, reply, type, image_size, COALESCE(deleted,0) as deleted FROM holes WHERE timestamp >= ? AND likenum >= ? ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [since, minLike, limit, offset]
    );
  }
  return queryAll(
    `SELECT pid, text, timestamp, likenum, reply, type, image_size, COALESCE(deleted,0) as deleted FROM holes WHERE timestamp >= ? ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    [since, limit, offset]
  );
}

// sort: 'like' = 收藏量降序（默认）, 'time' = 发布时间最近；offset: 分页偏移
function querySearch(keyword, limit, days, sort, offset = 0) {
  const like = `%${keyword}%`;
  const orderBy = sort === "time" ? "timestamp DESC, pid DESC" : "likenum DESC, pid DESC"; // 白名单取值，防注入
  if (days) {
    const since = Math.floor(Date.now() / 1000) - days * 86400;
    return queryAll(
      `SELECT pid, text, timestamp, likenum, reply, type, image_size, COALESCE(deleted,0) as deleted FROM holes WHERE text LIKE ? AND timestamp >= ? ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [like, since, limit, offset]
    );
  }
  return queryAll(
    `SELECT pid, text, timestamp, likenum, reply, type, image_size, COALESCE(deleted,0) as deleted FROM holes WHERE text LIKE ? ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    [like, limit, offset]
  );
}

function queryShow(pid) {
  const post = queryOne(
    "SELECT pid, text, type, timestamp, reply, likenum, tag, image_size, COALESCE(deleted,0) as deleted, COALESCE(category,'其他') as category FROM holes WHERE pid = ?", [pid]
  );
  if (!post) return null;
  const comments = queryAll(
    "SELECT cid, pid, text, timestamp, name, comment_id, quote FROM comments WHERE pid = ? ORDER BY cid ASC",
    [pid]
  );
  return { post, comments };
}

function queryWeekPosts(days) {
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  return queryAll(
    "SELECT pid, text, timestamp, likenum, reply, COALESCE(deleted,0) as deleted FROM holes WHERE timestamp >= ? ORDER BY pid DESC", [since]
  );
}

function queryKeywordPosts(keywords) {
  const conds = keywords.map(() => "text LIKE ?").join(" OR ");
  const params = keywords.map((k) => `%${k}%`);
  return queryAll(
    `SELECT pid, text, timestamp, likenum, reply, COALESCE(deleted,0) as deleted FROM holes WHERE ${conds} ORDER BY likenum DESC, pid DESC`,
    params
  );
}

function queryPostsByPids(pids) {
  if (!pids.length) return [];
  const placeholders = pids.map(() => "?").join(",");
  return queryAll(
    `SELECT pid, text, timestamp, likenum, reply FROM holes WHERE pid IN (${placeholders})`, pids
  );
}

// ==================== 采样 ====================
function sampleForLlm(rows) {
  if (rows.length <= MAX_POSTS_FOR_LLM) return { posts: rows, sampled: false };
  const ranked = [...rows].sort((a, b) => (b.likenum + b.reply * 2) - (a.likenum + a.reply * 2));
  return { posts: ranked.slice(0, MAX_POSTS_FOR_LLM), sampled: true };
}

function filterUseful(rows) { return rows.filter((r) => isUseful(r.text)); }

// ==================== LLM 调用 ====================
function formatPostsBlock(rows) {
  return rows.map((r) =>
    `[#${r.pid}] ${fmtTime(r.timestamp)} 收藏=${r.likenum} 评论=${r.reply}\n正文：${(r.text || "").trim()}`
  ).join("\n\n");
}

function buildWeekPrompt(rows, days, totalUseful) {
  const sampleNote = totalUseful > rows.length
    ? `\n注：原始有效帖 ${totalUseful} 条过多，已按热度取前 ${rows.length} 条传入分析。` : "";
  const system = "你是资深高校校园动态分析师。基于北京大学树洞（匿名论坛）最近一段时间的帖子，撰写结构清晰、观点中肯、语言自然的中文分析报告。帖子为匿名内容，含口语与情绪表达，需客观提炼而非照搬。对明显不实或极端信息，理性提示不扩散。";
  const user = `以下是北京大学树洞最近 ${days} 天内的 ${rows.length} 条帖子（已过滤无意义内容）。${sampleNote}

${formatPostsBlock(rows)}

请撰写一份详细的 Markdown 分析报告，严格包含以下结构：

## 一、近期关注热点
按主题分类归纳，每个主题用 1-2 段详述，概括帖子实际内容，并在每条信息后标注来源洞号，格式「(#pid)」。

## 二、正在讨论的时事
与近期事件、政策、校园新闻、社会热点相关的内容；如无明显时事，说明话题以日常为主并简述倾向。

## 三、值得关注的信息
对北大学生有实际参考价值的信息，逐条列出并标注来源洞号「(#pid)」。

## 四、社区情绪与氛围
分析整体情绪基调，引用代表性帖子洞号佐证。

## 五、总体观察
2-3 句话概括近期树洞趋势。

要求：
- 全程中文，客观不编造帖子中不存在的内容
- 所有实质性内容必须标注来源洞号「(#pid)」，不得虚构洞号
- 概括实际内容，不要只列编号
- 篇幅充实，重点突出，避免空话套话`;
  return { system, user };
}

function buildKeywordPrompt(rows, keywords, totalUseful) {
  const kwStr = keywords.join(" / ");
  const sampleNote = totalUseful > rows.length
    ? `\n注：命中有效帖 ${totalUseful} 条过多，已按热度取前 ${rows.length} 条传入分析。` : "";
  const system = "你是资深信息分析师。用户给出关键词（可能含拼音缩写，如 xk=信科），需理解其可能含义，从帖子中识别所有相关内容并深入分析。";
  const user = `关键词：${kwStr}
说明：关键词可能包含拼音缩写（首字母缩写），请结合上下文理解其指代，识别所有语义相关的内容。

以下是命中关键词的 ${rows.length} 条帖子。${sampleNote}

${formatPostsBlock(rows)}

请围绕关键词撰写详细的 Markdown 专题分析报告：

## 一、相关内容汇总
按子话题分组，概括实际内容并标注来源洞号「(#pid)」。

## 二、关键信息提炼
提取有价值的事实性信息，逐条列出并标注洞号「(#pid)」。

## 三、态度与讨论
分析立场、情绪、共识与分歧，引用洞号佐证。

## 四、实用信息与建议
给出可操作的建议，标注信息来源洞号「(#pid)」。

要求：
- 全程中文，客观不编造
- 所有实质性内容必须标注来源洞号「(#pid)」
- 概括实际内容，不要只列编号
- 篇幅充实，信息密度高`;
  return { system, user };
}

async function callLlm(system, user, provider, customConfig, ip = "") {
  // 支持自定义 provider 配置（用户在前端填入 api-key / model / url）
  let p;
  if (customConfig && customConfig.apiKey && customConfig.url && customConfig.model) {
    // public provider 用自定义模型时，前端传 apiKey='__public__' 占位符，需替换为服务器 env Key
    let apiKey = customConfig.apiKey;
    let url = customConfig.url;
    let fmt = customConfig.fmt || "openai";
    if (apiKey === "__public__" && provider && LLM_PROVIDERS[provider]) {
      apiKey = process.env[LLM_PROVIDERS[provider].key];
      // 安全：使用服务器 Key 时强制走官方 URL，防止 Key 泄露到任意地址
      url = LLM_PROVIDERS[provider].url;
      fmt = LLM_PROVIDERS[provider].fmt;
    }
    // 安全：阻断 SSRF —— 禁止指向内网/本地地址（含 DNS rebinding 防护）
    try {
      await assertSafeUrl(url);
    } catch (ssrfErr) {
      alertAdmin("error", "ssrf", "检测到 SSRF 攻击尝试", `用户提交的 LLM URL 被安全策略拦截: ${url}\n原因: ${ssrfErr.message}`, ip);
      throw ssrfErr;
    }
    p = { url, model: customConfig.model, fmt, _apiKey: apiKey };
  } else {
    p = LLM_PROVIDERS[provider];
    if (!p) throw new Error(`未知 provider: ${provider}`);
    p = { ...p, _apiKey: process.env[p.key] };
  }
  if (!p._apiKey) throw new Error(`未配置 API Key（provider: ${provider || "custom"}）`);

  const isAnthropic = p.fmt === "anthropic";
  const headers = { "Content-Type": "application/json" };
  let body;

  if (isAnthropic) {
    headers["x-api-key"] = p._apiKey;
    headers["anthropic-version"] = "2023-06-01";
    body = JSON.stringify({ model: p.model, max_tokens: 4096, system, messages: [{ role: "user", content: user }] });
  } else {
    headers["Authorization"] = `Bearer ${p._apiKey}`;
    body = JSON.stringify({ model: p.model, temperature: 0.7, stream: false,
      messages: [{ role: "system", content: system }, { role: "user", content: user }] });
  }

  const resp = await fetch(p.url, { method: "POST", headers, body, signal: AbortSignal.timeout(170_000) });
  if (!resp.ok) {
    const text = await resp.text();
    // 识别限额/速率限制：HTTP 429 或错误体含 quota/rate_limit/exceeded 等
    if (resp.status === 429 || /quota|rate.?limit|exceeded|too many|余额不足|频率|limit reached|insufficient_balance/i.test(text)) {
      // 记录该 public provider 已达限额，供 handleProviders 返回不可用
      if (!customConfig && LLM_PROVIDERS[provider] && LLM_PROVIDERS[provider].public) quotaExhausted.set(provider, Date.now());
      const e = new Error(`模型繁忙或已达限额（${resp.status}），请稍后再试或更换模型`);
      e.code = "QUOTA";
      throw e;
    }
    throw new Error(`LLM HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }
  const data = await resp.json();
  // 限额标记：public provider 代理模式下，记录已达限额（供 handleProviders 返回不可用）
  const markQuotaIfPublic = () => {
    if (!customConfig && LLM_PROVIDERS[provider] && LLM_PROVIDERS[provider].public) quotaExhausted.set(provider, Date.now());
  };
  // minimax 限额时 HTTP 可能 200，但 base_resp.status_code 非 0
  if (data && data.base_resp && data.base_resp.status_code && data.base_resp.status_code !== 0) {
    const msg = data.base_resp.status_msg || "";
    if (/quota|limit|exceeded|余额|频率|上限|用量|套餐|积分/i.test(msg)) {
      markQuotaIfPublic();
      const e = new Error(`模型繁忙或已达限额，请稍后再试或更换模型`);
      e.code = "QUOTA";
      throw e;
    }
  }
  if (isAnthropic) {
    if (!data || !data.content || !data.content[0] || !data.content[0].text) {
      markQuotaIfPublic();
      const e = new Error("模型返回内容为空或响应结构异常");
      e.code = "QUOTA";
      throw e;
    }
    return data.content[0].text;
  }
  if (!data || !data.choices || !data.choices[0] || !data.choices[0].message) {
    // 响应结构异常（choices 为空/缺失），当作限额触发 fallback
    markQuotaIfPublic();
    const e = new Error("模型返回内容为空或响应结构异常");
    e.code = "QUOTA";
    throw e;
  }
  return data.choices[0].message.content;
}

/**
 * 带 fallback 的 LLM 调用：public 模式下 minimax 达限额时自动改用 deepseek 重试。
 * 仅在服务器 Key 代理（非自定义 customConfig）且 provider 为 minimax 时触发 fallback。
 * customConfig 模式（用户自带 Key）不 fallback，直接抛出由前端提示。
 */
async function callLlmWithFallback(system, user, provider, customConfig, ip = "") {
  try {
    return await callLlm(system, user, provider, customConfig, ip);
  } catch (e) {
    // 服务器 Key 代理模式下的 minimax：限额或响应异常时 fallback 到 deepseek
    const canFallback = !customConfig
      && provider === "minimax"
      && LLM_PROVIDERS.deepseek
      && process.env[LLM_PROVIDERS.deepseek.key];
    if (!canFallback) throw e;
    console.log(`[llm] minimax 调用失败（${e.code || "ERR"}: ${e.message.slice(0, 60)}），自动 fallback 到 deepseek`);
    return await callLlm(system, user, "deepseek", null, ip);
  }
}

// ==================== 报告后处理 ====================
function enrichReport(content) {
  const HOLE_PID_MIN = 10000;
  // 报告中的原洞链接指向本站内部详情页（/?pid=PID#detail），不跳转外部树洞平台
  const URL_TPL = "/?pid=";

  // 提取所有被引用的洞号（去重保序）
  const pids = [];
  const seen = new Set();
  for (const m of content.matchAll(/#(\d+)/g)) {
    const pid = parseInt(m[1], 10);
    if (pid >= HOLE_PID_MIN && !seen.has(pid)) { seen.add(pid); pids.push(pid); }
  }

  // 超链接化（指向本站详情页）
  const enriched = content.replace(/#(\d+)/g, (match, num) => {
    const pid = parseInt(num, 10);
    return pid >= HOLE_PID_MIN ? `[#${pid}](${URL_TPL}${pid}#detail)` : match;
  });

  if (!pids.length) return enriched;

  // 查库取原文
  const rows = queryPostsByPids(pids);
  const rowMap = new Map(rows.map((r) => [r.pid, r]));

  let appendix = "\n\n---\n\n## 被引用帖子原文\n\n";
  for (const pid of pids) {
    const r = rowMap.get(pid);
    if (r) {
      appendix += `### [#${pid}](${URL_TPL}${pid}#detail)\n- 时间：${fmtTime(r.timestamp)}　收藏：${r.likenum}　评论：${r.reply}\n- 原文：\n\n> ${(r.text || "").trim()}\n\n`;
    } else {
      appendix += `### [#${pid}](${URL_TPL}${pid}#detail)\n\n> （数据库中未找到该帖子）\n\n`;
    }
  }
  return enriched + appendix;
}

// ==================== 路由处理 ====================
function handleStats() { return { ...queryStats() }; }

function handleHot(query) {
  const days = validateInt(query.days, 1, MAX_DAYS, 7);
  const page = validateInt(query.page, 1, 99999, 1);
  const pageSize = validateInt(query.page_size, 1, MAX_LIMIT, 50);
  // 兼容旧版 limit 参数（如有传 limit 则忽略，强制分页模式）
  const minLike = query.min_like ? validateInt(query.min_like, 0, 9999, 0) : 0;
  // 排序规则：like = 收藏量降序（默认），time = 发布时间最近优先
  const sort = query.sort === "time" ? "time" : "like";
  const offset = (page - 1) * pageSize;

  // 统计总数（按相同的 WHERE 条件）
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const totalRow = minLike > 0
    ? queryOne("SELECT COUNT(*) as c FROM holes WHERE timestamp >= ? AND likenum >= ?", [since, minLike])
    : queryOne("SELECT COUNT(*) as c FROM holes WHERE timestamp >= ?", [since]);
  const total = totalRow ? totalRow.c : 0;

  const posts = queryHot(days, pageSize, minLike, sort, offset);
  return { posts, page, page_size: pageSize, total };
}

function handleSearch(query) {
  const keyword = (query.keyword || "").trim();
  if (!keyword) throw new Error("关键词不能为空");
  if (keyword.length > MAX_KEYWORD_LEN) throw new Error(`关键词过长（最多 ${MAX_KEYWORD_LEN} 字符）`);
  // 分页：优先读 page/page_size（新前端协议），兼容旧的 limit 参数
  const limit = validateInt(query.page_size || query.limit, 1, MAX_LIMIT, 50);
  const page = validateInt(query.page, 1, 999_999, 1);
  const offset = (page - 1) * limit;
  const sort = query.sort === "time" ? "time" : "like";
  const days = query.days ? validateInt(query.days, 1, MAX_DAYS, null) : null;
  // 与列表同条件的总数（供前端渲染页码分页器）
  const like = `%${keyword}%`;
  let total = 0;
  if (days) {
    const since = Math.floor(Date.now() / 1000) - days * 86400;
    const row = queryOne("SELECT COUNT(*) as c FROM holes WHERE text LIKE ? AND timestamp >= ?", [like, since]);
    total = row ? row.c : 0;
  } else {
    const row = queryOne("SELECT COUNT(*) as c FROM holes WHERE text LIKE ?", [like]);
    total = row ? row.c : 0;
  }
  return { posts: querySearch(keyword, limit, days, sort, offset), page, page_size: limit, total };
}

function handleShow(query) {
  const pid = validateInt(query.pid, 1, 99_999_999, 0);
  if (!pid) throw new Error("pid 参数无效");
  const result = queryShow(pid);
  if (!result) throw new Error(`不存在 pid=${pid} 的帖子`);
  return result;
}

function handleTrend(query) {
  const days = validateInt(query.days, 1, 30, 7);
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  // 按天聚合每日帖子数，使用本地时区
  const rows = queryAll(
    `SELECT date(timestamp, 'unixepoch', 'localtime') as day, COUNT(*) as count
     FROM holes WHERE timestamp >= ?
     GROUP BY day ORDER BY day ASC`,
    [since]
  );
  return { days: rows.map(r => r.day), counts: rows.map(r => r.count) };
}

async function handleReport(body, ip) {
  const provider = body.provider || "minimax";
  const customConfig = body.customConfig || null;
  // 判断调用模式：public=站长Key代理，custom=网友Key代理
  const mode = customConfig ? "custom-proxy" : "public";
  // 非自定义模式时校验预设 provider
  if (!customConfig && !LLM_PROVIDERS[provider]) throw new Error(`未知 provider: ${provider}`);
  // 非自定义模式时仅允许 public provider（服务器已配置 Key 的）
  if (!customConfig && !LLM_PROVIDERS[provider].public) {
    throw new Error(`${provider} 需要自行提供 API Key，请在前端配置或使用前端直连模式`);
  }
  const days = validateInt(body.days, 1, MAX_DAYS, 7);

  let posts, promptData;
  if (body.keyword && body.keyword.trim()) {
    const keywords = body.keyword.trim().split(/\s+/);
    if (keywords.length > 20) throw new Error("关键词过多（最多 20 个）");
    if (keywords.some((k) => k.length > MAX_KEYWORD_LEN)) throw new Error("关键词过长");
    const useful = filterUseful(queryKeywordPosts(keywords));
    posts = sampleForLlm(useful).posts;
    if (!posts.length) throw new Error("未找到与该关键词相关的帖子");
    promptData = buildKeywordPrompt(posts, keywords, useful.length);
  } else {
    const useful = filterUseful(queryWeekPosts(days));
    posts = sampleForLlm(useful).posts;
    if (!posts.length) throw new Error(`最近 ${days} 天无有效帖子`);
    promptData = buildWeekPrompt(posts, days, useful.length);
  }

  try {
    const content = await callLlmWithFallback(promptData.system, promptData.user, provider, customConfig, ip);
    logReportCall(ip, provider, mode, true);
    return { content: enrichReport(content) };
  } catch (e) {
    logReportCall(ip, provider, mode, false, e.message);
    throw e;
  }
}

// ==================== 树洞周报（每周一自动生成，所有用户可读） ====================
/**
 * 计算上周（上海时区 UTC+8，周一起算）的 [week_start, week_end) 时间戳（秒）。
 * week_start = 上周一 00:00（上海），week_end = 本周一 00:00（上海）。
 */
function lastWeekRangeShanghai() {
  const SH_OFFSET_MS = 8 * 3600_000;
  const shNow = new Date(Date.now() + SH_OFFSET_MS); // UTC 字段即上海墙上时间
  const day = shNow.getUTCDay(); // 0=周日, 1=周一, ..., 6=周六
  const monIdx = (day + 6) % 7;   // 周一=0, 周二=1, ..., 周日=6
  // 上海本周一 00:00 的绝对时刻 = Date.UTC(本周一日期) - 8h
  const thisMonMs = Date.UTC(shNow.getUTCFullYear(), shNow.getUTCMonth(), shNow.getUTCDate() - monIdx) - SH_OFFSET_MS;
  const lastMonMs = thisMonMs - 7 * 86_400_000;
  return { week_start: Math.floor(lastMonMs / 1000), week_end: Math.floor(thisMonMs / 1000) };
}

function buildWeeklyReportPrompt(rows, weekStart, weekEnd, totalUseful, sampled) {
  const startStr = fmtTime(weekStart);
  const endStr = fmtTime(weekEnd - 1);
  const sampleNote = sampled
    ? `\n注：上周有效帖 ${totalUseful} 条过多，已按热度取前 ${rows.length} 条传入分析。` : "";
  const system = "你是资深高校校园动态分析师。基于北京大学树洞（匿名论坛）上周的帖子，撰写一份面向全体用户的「树洞周报」。结构清晰、观点中肯、语言自然、可读性强。帖子为匿名内容，含口语与情绪表达，需客观提炼而非照搬。对明显不实或极端信息，理性提示不扩散。";
  const user = `以下是北京大学树洞上周（${startStr} 至 ${endStr}）的 ${rows.length} 条帖子（已过滤无意义内容）。${sampleNote}

${formatPostsBlock(rows)}

请撰写一份面向全体用户的「树洞周报」，使用 Markdown 格式，严格包含以下结构：

## 一、本周热点回顾
按主题分类归纳上周最受关注的讨论，每个主题用 1-2 段详述，概括帖子实际内容，并在每条信息后标注来源洞号，格式「(#pid)」。

## 二、值得关注的时事
上周与校园政策、社会热点、新闻事件相关的内容；如无明显时事，说明话题以日常为主并简述倾向。

## 三、实用信息汇总
对北大学生有实际参考价值的信息（如选课、考试、活动、招聘、生活服务等），逐条列出并标注来源洞号「(#pid)」。

## 四、社区情绪与氛围
分析上周整体情绪基调，引用代表性帖子洞号佐证。

## 五、本周小结
2-3 句话概括上周树洞趋势。

要求：
- 全程中文，客观不编造帖子中不存在的内容
- 所有实质性内容必须标注来源洞号「(#pid)」，不得虚构洞号
- 概括实际内容，不要只列编号
- 篇幅充实，重点突出，避免空话套话，适合一般用户快速阅读
- 不要在最前面加「# 北大树洞周报」之类的总标题，直接从「## 一、本周热点回顾」开始；文中也不得出现「北大树洞周报」字样，统一用「树洞周报」`;
  return { system, user };
}

/**
 * 生成上周树洞周报并入库（幂等：同一周只生成一次）。
 * 由定时器每周一凌晨触发，启动时也会补跑漏掉的最近一周。
 */
async function generateWeeklyReport(retryCount = 0) {
  await ensureDb();
  const { week_start, week_end } = lastWeekRangeShanghai();
  // 幂等：该周周报已存在则跳过
  if (queryOne("SELECT id FROM weekly_reports WHERE week_start = ?", [week_start])) {
    console.log(`[weekly] 上周周报已存在 (week_start=${week_start})，跳过生成`);
    return;
  }
  const rows = queryAll(
    "SELECT pid, text, timestamp, likenum, reply, COALESCE(deleted,0) as deleted FROM holes WHERE timestamp >= ? AND timestamp < ? ORDER BY pid ASC",
    [week_start, week_end]
  );
  if (!rows.length) { console.log("[weekly] 上周无帖子，跳过周报生成"); return; }
  const useful = filterUseful(rows);
  if (!useful.length) { console.log("[weekly] 上周无有效帖子，跳过周报生成"); return; }
  const { posts, sampled } = sampleForLlm(useful);
  const promptData = buildWeeklyReportPrompt(posts, week_start, week_end, useful.length, sampled);
  console.log(`[weekly] 开始生成周报：上周有效帖 ${useful.length} 条，传入 ${posts.length} 条${retryCount > 0 ? `（第 ${retryCount + 1} 次尝试）` : ""}`);
  try {
    const content = await callLlmWithFallback(promptData.system, promptData.user, "minimax", null, "system-weekly");
    const enriched = enrichReport(content);
    db.prepare(
      "INSERT INTO weekly_reports (week_start, week_end, content, created_at) VALUES (?,?,?,?)"
    ).run(week_start, week_end, enriched, Math.floor(Date.now() / 1000));
    console.log(`[weekly] 周报生成成功并入库 (week_start=${week_start})`);
    // 异步推送给订阅者，失败不影响主流程
    const reportRow = { week_start, week_end, content: enriched };
    sendWeeklyReportToSubscribers(reportRow).catch(e => console.error("[weekly] 订阅邮件发送失败:", e.message));
  } catch (e) {
    console.error(`[weekly] 周报生成失败: ${e.message}`);
    // 失败重试：最多 3 次，每次间隔 3 分钟（幂等，重试时已存在则跳过）
    if (retryCount < 2) {
      console.log(`[weekly] 将在 3 分钟后重试（剩余 ${2 - retryCount} 次）`);
      setTimeout(() => generateWeeklyReport(retryCount + 1).catch(err => console.error("[weekly] 重试失败:", err.message)), 180_000);
    } else {
      console.error("[weekly] 已达最大重试次数，等待下次定时触发");
      alertAdmin("error", "server_error", "树洞周报自动生成失败", `week_start=${week_start}\n已达最大重试次数(3)\n最后错误: ${e.message}`, "");
    }
  }
}

/** 补跑所有缺漏的历史周报（按从旧到新顺序串行生成）。
 *  - 只补"上周一之前且本周一之后"的所有自然周（已存在则跳过，幂等）
 *  - 不会重复推送邮件给订阅者（因为这些周报都是历史周报，不再发邮件） */
async function backfillMissingWeeklyReports() {
  await ensureDb();
  const SH_OFFSET_MS = 8 * 3600_000;
  const shNow = new Date(Date.now() + SH_OFFSET_MS);
  const day = shNow.getUTCDay();
  const monIdx = (day + 6) % 7;
  const thisMonSec = Math.floor((Date.UTC(shNow.getUTCFullYear(), shNow.getUTCMonth(), shNow.getUTCDate() - monIdx) - SH_OFFSET_MS) / 1000);
  // 本周一之前的所有"上周一"（含）→ 这次补跑的不包含当前"上周"，那个由定时器生成
  const targetWeeks = [];
  let ws = thisMonSec - 7 * 86400; // 上周一
  while (ws >= 1780000000) { // 太早的不要（数据库从今年初开始）
    if (!queryOne("SELECT id FROM weekly_reports WHERE week_start = ?", [ws])) {
      targetWeeks.push(ws);
    }
    ws -= 7 * 86400;
  }
  if (!targetWeeks.length) {
    console.log("[weekly] 启动补跑检查：没有缺漏的周报");
    return;
  }
  console.log(`[weekly] 启动补跑：缺漏 ${targetWeeks.length} 期（从旧到新）`);
  for (const week_start of targetWeeks) {
    const week_end = week_start + 7 * 86400;
    try {
      const rows = queryAll(
        "SELECT pid, text, timestamp, likenum, reply, COALESCE(deleted,0) as deleted FROM holes WHERE timestamp >= ? AND timestamp < ? ORDER BY pid ASC",
        [week_start, week_end]
      );
      if (!rows.length) {
        console.log(`[weekly] 补跑跳过 week_start=${week_start}（无帖子）`);
        continue;
      }
      const useful = filterUseful(rows);
      if (!useful.length) {
        console.log(`[weekly] 补跑跳过 week_start=${week_start}（无有效帖子）`);
        continue;
      }
      const { posts, sampled } = sampleForLlm(useful);
      const promptData = buildWeeklyReportPrompt(posts, week_start, week_end, useful.length, sampled);
      console.log(`[weekly] 补跑 week_start=${week_start}：${useful.length} 有效帖，传入 ${posts.length} 条`);
      const content = await callLlmWithFallback(promptData.system, promptData.user, "minimax", null, "system-weekly");
      const enriched = enrichReport(content);
      db.prepare(
        "INSERT INTO weekly_reports (week_start, week_end, content, created_at) VALUES (?,?,?,?)"
      ).run(week_start, week_end, enriched, Math.floor(Date.now() / 1000));
      console.log(`[weekly] 补跑成功 week_start=${week_start}`);
      // 历史补跑：不推送给订阅者（避免追溯邮件轰炸）
    } catch (e) {
      console.error(`[weekly] 补跑失败 week_start=${week_start}: ${e.message}`);
      // 失败也继续补下一期，不要因单期失败阻塞
    }
    // 每期之间间隔 5 秒，避免 LLM API rate limit
    await new Promise(r => setTimeout(r, 5000));
  }
  console.log("[weekly] 启动补跑全部完成");
}

/** 返回树洞周报：不带 week_start 时返回最近若干期列表（含摘要），带 week_start 返回单期全文 */
function handleWeeklyReport(query) {
  // 单期详情
  if (query && query.week_start) {
    const ws = parseInt(query.week_start, 10);
    if (!ws) return { available: false };
    const row = queryOne(
      "SELECT week_start, week_end, content, created_at FROM weekly_reports WHERE week_start = ?", [ws]
    );
    if (!row) return { available: false };
    return { available: true, week_start: row.week_start, week_end: row.week_end, content: row.content, created_at: row.created_at };
  }
  // 列表（最近 4 期，含摘要不含全文，避免传输过大）
  const rows = queryAll(
    "SELECT week_start, week_end, content, created_at FROM weekly_reports ORDER BY week_start DESC LIMIT 4"
  );
  if (!rows.length) return { available: false, reports: [] };
  const reports = rows.map((r) => {
    const plain = (r.content || "")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/[#*`>\[\]()_]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return {
      week_start: r.week_start,
      week_end: r.week_end,
      created_at: r.created_at,
      summary: plain.slice(0, 120),
    };
  });
  return { available: true, reports };
}

// ==================== 树洞周报邮件订阅 ====================

function handleWeeklyReportSubStatus(req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) return { loggedIn: false, subscribed: false };
  const email = payload.email;
  const row = queryOne("SELECT id FROM weekly_report_subscriptions WHERE user_email = ?", [email]);
  return { loggedIn: true, subscribed: !!row };
}

function handleWeeklyReportSubscribe(req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) throw new Error("未登录");
  const email = payload.email;
  // 邀请码为一次性凭证，不具备周报订阅资格（仅校园邮箱登录用户可订阅）
  if (isInviteUser(email)) throw new Error("周报订阅仅对校园邮箱登录用户开放");
  const notifyEmail = email;
  const now = Math.floor(Date.now() / 1000);
  try {
    db.prepare("INSERT INTO weekly_report_subscriptions (user_email, notify_email, created_at) VALUES (?, ?, ?)")
      .run(email, notifyEmail, now);
  } catch (e) {
    if (String(e.message).includes("UNIQUE")) throw new Error("你已经订阅了周报");
    throw e;
  }
  return { success: true };
}

function handleWeeklyReportUnsubscribe(req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) throw new Error("未登录");
  const email = payload.email;
  db.prepare("DELETE FROM weekly_report_subscriptions WHERE user_email = ?").run(email);
  return { success: true };
}

async function sendWeeklyReportToSubscribers(report) {
  if (!db) return;
  // 周报推送已停用：周报照常生成入库，但不再给任何订阅者发送邮件
  console.log("[weekly] 周报推送已停用，跳过邮件发送（报告已生成，可在「AI 报告」页查看）");
  return;
  try {
    const subs = queryAll("SELECT user_email, notify_email FROM weekly_report_subscriptions");
    if (!subs.length) {
      console.log("[weekly] 无周报订阅用户，跳过邮件发送");
      return;
    }
    const weekRange = `${fmtTime(report.week_start).slice(0, 10)} ~ ${fmtTime(report.week_end - 1).slice(0, 10)}`;
    const siteLink = PUBLIC_BASE_URL
      ? `<a href="${PUBLIC_BASE_URL}/" style="color:#86868B;">前往 AutoTreehole 阅读全文</a>`
      : `<span style="color:#86868B;">前往 AutoTreehole 阅读全文</span>`;
    const plainSummary = (report.content || "")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/[#*`>\[\]()_]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;background:#F5F5F7;border-radius:12px;">
      <h2 style="color:#1D1D1F;font-size:18px;font-weight:600;margin-bottom:6px;">树洞周报 · ${esc(weekRange)}</h2>
      <p style="color:#86868B;font-size:12px;margin-bottom:20px;">本周树洞周报已生成，为你自动推送。</p>
      <div style="background:#fff;border-radius:8px;padding:20px 24px;margin-bottom:16px;">
        <p style="color:#1D1D1F;font-size:14px;line-height:1.8;margin:0;">${esc(plainSummary)}……</p>
      </div>
      <p style="color:#86868B;font-size:11px;margin-top:20px;text-align:center;">
        ${siteLink}
      </p>
      <p style="color:#86868B;font-size:11px;margin-top:12px;text-align:center;">
        如需取消订阅，请在网站「AI 报告」页点击「已订阅」按钮退订。
      </p>
    </div>`;
    for (const sub of subs) {
      try {
        await sendPushEmail({
          from: MAIL_FROM,
          to: sub.notify_email,
          subject: `树洞周报 · ${weekRange}`,
          html,
        }, 'weekly');
        console.log(`[weekly] 已发送周报到 ${sub.notify_email}`);
      } catch (e) {
        console.error(`[weekly] 发送周报邮件失败 ${sub.notify_email}: ${e.message}`);
      }
    }
  } catch (e) {
    console.error(`[weekly] 发送周报邮件异常: ${e.message}`);
  }
}

/** 返回所有支持的 LLM provider 及其预设模型列表（public=true 表示服务器已配置 Key，可直接使用） */
function handleProviders() {
  const now = Date.now();
  const all = Object.entries(LLM_PROVIDERS).map(([name, p]) => {
    // public provider 运行时是否仍可用（Key 存在且未达限额，限额标记 1 小时后自动过期）
    const exhaustedAt = quotaExhausted.get(name);
    const isExhausted = exhaustedAt && (now - exhaustedAt < QUOTA_EXPIRE_MS);
    if (exhaustedAt && !isExhausted) quotaExhausted.delete(name); // 过期则清除
    return {
      name,
      label: name.charAt(0).toUpperCase() + name.slice(1),
      model: p.model,
      models: p.models || [p.model],
      fmt: p.fmt || "openai",
      url: p.url,
      public: !!p.public,
      available: !!p.public && !!process.env[p.key] && !isExhausted,
    };
  });
  return { providers: all };
}

/**
 * 报告预处理：只构建 prompt，不调用 LLM。
 * 用于前端直连模式 — 网友的 API Key 只在浏览器中使用，不经过服务器。
 */
function handleReportPrepare(body) {
  const days = validateInt(body.days, 1, MAX_DAYS, 7);
  let posts, promptData;
  if (body.keyword && body.keyword.trim()) {
    const keywords = body.keyword.trim().split(/\s+/);
    if (keywords.length > 20) throw new Error("关键词过多（最多 20 个）");
    if (keywords.some((k) => k.length > MAX_KEYWORD_LEN)) throw new Error("关键词过长");
    const useful = filterUseful(queryKeywordPosts(keywords));
    posts = sampleForLlm(useful).posts;
    if (!posts.length) throw new Error("未找到与该关键词相关的帖子");
    promptData = buildKeywordPrompt(posts, keywords, useful.length);
  } else {
    const useful = filterUseful(queryWeekPosts(days));
    posts = sampleForLlm(useful).posts;
    if (!posts.length) throw new Error(`最近 ${days} 天无有效帖子`);
    promptData = buildWeekPrompt(posts, days, useful.length);
  }
  return { system: promptData.system, user: promptData.user, postCount: posts.length };
}

/**
 * 报告后处理：对前端直连模式产生的 LLM 原始输出做链接化 + 附录原文。
 * 网友的 API Key 已在浏览器端使用完毕，此接口只接收纯文本内容，不涉及任何 Key。
 */
function handleReportEnrich(body) {
  if (!body.content || typeof body.content !== "string") throw new Error("content 不能为空");
  if (body.content.length > 200_000) throw new Error("内容过长");
  return { content: enrichReport(body.content) };
}

// ==================== 单帖 AI 总结 ====================
/**
 * 构建单帖总结 prompt：把帖子正文 + 全部评论喂给 LLM，要求结构化总结。
 * @param {object} post  - queryShow 返回的 post
 * @param {Array}  comments - queryShow 返回的 comments
 */
function buildSummaryPrompt(post, comments) {
  const fmtComment = (c, i) => {
    const name = c.name || "匿名";
    const quote = c.quote ? ` [回复#${c.quote}]` : "";
    return `${i + 1}楼 ${name}${quote}: ${(c.text || "").trim()}`;
  };
  const commentsBlock = comments.length
    ? comments.map(fmtComment).join("\n\n")
    : "（暂无评论）";

  const system = "你是善于提炼信息的中文内容分析师。用户会给你一条匿名校园论坛帖子及其全部评论，请客观、准确地总结其核心内容，不编造、不扩散未经证实的信息。";
  const user = `以下是北京大学树洞的一条帖子及其全部评论：

## 帖子 #${post.pid}
${(post.text || "").trim()}

## 评论（共 ${comments.length} 条）
${commentsBlock}

请用简洁的 Markdown 输出总结，严格包含以下结构：

### 核心话题
1-2 句话概括帖子在讨论什么。

### 主要观点
分条列出评论中出现的代表性观点（按支持/反对/中立归类），每条标注楼层序号。

### 情绪倾向
用一句话描述整体情绪基调（如：理性讨论 / 情绪激烈 / 求助焦虑 / 轻松调侃）。

### 关键信息
列出对北大师生有参考价值的实质性信息（如时间、地点、政策、经验等），无则写"无"。

要求：
- 全程中文，客观中立
- 不编造评论中不存在的内容
- 楼层序号即评论的排列顺序（1楼、2楼……）
- 控制在 300 字以内`;
  return { system, user };
}

/**
 * 单帖总结预处理：只构建 prompt，不调用 LLM（用于前端直连模式）。
 */
function handleSummaryPrepare(body) {
  const pid = validateInt(body.pid, 1, Number.MAX_SAFE_INTEGER);
  const data = queryShow(pid);
  if (!data || !data.post) throw new Error("帖子不存在");
  const pd = buildSummaryPrompt(data.post, data.comments);
  return { system: pd.system, user: pd.user, commentCount: data.comments.length };
}

/**
 * 单帖总结（服务器代理模式）：构建 prompt → 调用 LLM → 返回总结。
 */
async function handleSummary(body, ip) {
  const provider = body.provider || "minimax";
  const customConfig = body.customConfig || null;
  const mode = customConfig ? "custom-proxy" : "public";
  if (!customConfig && !LLM_PROVIDERS[provider]) throw new Error(`未知 provider: ${provider}`);
  if (!customConfig && !LLM_PROVIDERS[provider].public) {
    throw new Error(`${provider} 需要自行提供 API Key，请在前端配置或使用前端直连模式`);
  }
  const pid = validateInt(body.pid, 1, Number.MAX_SAFE_INTEGER);
  const data = queryShow(pid);
  if (!data || !data.post) throw new Error("帖子不存在");
  const pd = buildSummaryPrompt(data.post, data.comments);
  try {
    const content = await callLlmWithFallback(pd.system, pd.user, provider, customConfig, ip);
    logReportCall(ip, provider, mode + "-summary", true);
    return { content: enrichReport(content) };
  } catch (e) {
    logReportCall(ip, provider, mode + "-summary", false, e.message);
    throw e;
  }
}

// ==================== 请求体读取 ====================
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_048_576) { reject(new Error("请求体过大")); req.destroy(); }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// ==================== 邮件发送 ====================
let mailTransporter = null;
function getMailer() {
  if (mailTransporter) return mailTransporter;
  mailTransporter = nodemailer.createTransport({
    host: MAIL_HOST,
    port: MAIL_PORT,
    secure: MAIL_PORT === 465,
    auth: { user: MAIL_USER, pass: MAIL_PASS },
  });
  return mailTransporter;
}

/** 推送邮件开关拦截器：
 *  当 PUSH_EMAIL_DISABLED=true 时，所有"推送"类邮件（周报订阅、关键词订阅匹配）都直接吞掉，
 *  不调用 SMTP。验证码、系统告警等不通过此函数，不受影响。
 *  调用方在循环 for 内部用 try-catch 包住，仍然无副作用。 */
async function sendPushEmail(mailOptions, category) {
  // category: 'weekly' | 'keyword' — 仅用于日志
  if (PUSH_EMAIL_DISABLED) {
    console.log(`[mail] 推送邮件已全局暂停，跳过 (${category}): to=${mailOptions.to}, subject=${mailOptions.subject}`);
    return { skipped: true, reason: 'PUSH_EMAIL_DISABLED' };
  }
  return await getMailer().sendMail(mailOptions);
}

async function sendVerifyCodeEmail(toEmail, code) {
  const isPku = /@(pku|stu\.pku)\.edu\.cn$/i.test(toEmail);
  // 北大 ICoremail 收件服务器对新域名（autotreehole.cn）会静默黑洞，
  // 表面 SMTP 投递成功（250），但用户端永远看不到。
  // 兜底方案：PKU 用户在邮件正文里看到明确的"备用获取渠道"指引；
  // 同时后端 console.log 验证码到服务器日志，方便站长 pm2 logs 人工分发。
  const hint = isPku
    ? `<p style="color:#C8A9A9;font-size:13px;line-height:1.7;margin-top:20px;padding:14px;background:#FFF8F0;border-radius:8px;border:1px solid #F0E0D0;">
        ⚠️ 如果你 2 分钟内没收到验证码（北大邮件系统偶尔会静默吞掉来自新域名的邮件），<br>
        请点击登录页底部的 <b>「遇到问题？」</b> 按钮联系站长索取验证码，<br>
        或直接发邮件到 <a href="mailto:${SITE_OWNER_EMAIL}" style="color:#C8A9A9;text-decoration:underline">${SITE_OWNER_EMAIL}</a> 主题写你的注册邮箱。
      </p>`
    : "";
  const mailOptions = {
    from: MAIL_FROM,
    to: toEmail,
    subject: "AutoTreehole 验证码",
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:400px;margin:0 auto;padding:32px 24px;background:#F5F5F7;border-radius:12px;">
      <h2 style="color:#1D1D1F;font-size:20px;font-weight:600;margin-bottom:16px;">AutoTreehole 验证码</h2>
      <p style="color:#6E6E73;font-size:14px;line-height:1.8;margin-bottom:24px;">您正在验证校园邮箱以访问 AutoTreehole。验证码为：</p>
      <div style="text-align:center;padding:20px;background:#fff;border-radius:8px;margin-bottom:24px;">
        <span style="font-size:32px;font-weight:600;letter-spacing:8px;color:#1D1D1F;font-family:'SF Mono',Menlo,monospace;">${code}</span>
      </div>
      <p style="color:#86868B;font-size:12px;line-height:1.6;">验证码 5 分钟内有效。如非本人操作，请忽略此邮件。</p>
      ${hint}
    </div>`,
  };
  // PKU 用户的验证码额外输出到日志（供站长人工补发兜底用）
  if (isPku) {
    console.log(`[auth][pku-fallback] ${toEmail} 的验证码: ${code}`);
  }
  await getMailer().sendMail(mailOptions);
}

// ==================== 认证：令牌生成与验证 ====================
function generateToken(email) {
  const ts = Math.floor(Date.now() / 1000);
  const payload = `${email}.${ts}`;
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 3) return null;
  // email 可能含 . 号，所以用最后两段作为 ts 和 sig
  const sig = parts.pop();
  const ts = parseInt(parts.pop(), 10);
  const email = parts.join(".");
  if (isNaN(ts)) return null;
  const age = Math.floor(Date.now() / 1000) - ts;
  if (age > TOKEN_MAX_AGE) return null;
  const expectedSig = crypto.createHmac("sha256", TOKEN_SECRET).update(`${email}.${ts}`).digest("hex");
  // 恒时比较，防计时攻击
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { email, ts, age };
}

function isAllowedEmail(email) {
  if (!email || typeof email !== "string") return false;
  const lower = email.trim().toLowerCase();
  return ALLOWED_EMAIL_DOMAINS.some(d => lower.endsWith("@" + d));
}

function getCookie(req, name) {
  const cookies = req.headers.cookie || "";
  for (const c of cookies.split(";")) {
    const [k, ...v] = c.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/**
 * 数据接口鉴权：校验登录令牌 + 承诺状态，防匿名爬取帖子内容。
 * @returns {string|null} 已登录且已承诺的用户 email，否则 null
 */
function requireAuth(req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) return null;
  const user = queryOne("SELECT pledged, banned FROM users WHERE email = ?", [payload.email]);
  if (!user || !user.pledged) return null;
  if (user.banned) return null;
  return payload.email;
}

// ==================== 内部隐藏入口（/findus/）====================
// 免登录只读预览：密钥由 nginx 在 /findus/ 路径下注入页面，随请求头回传。
// 访客只放行只读数据接口（stats/hot/search/show/trend/周报/图片），
// 不创建用户、不写 track 记录、不允许任何写操作（写接口仍要求登录 Cookie）。
const GUEST_ENTRY_KEY = process.env.GUEST_ENTRY_KEY || "";
function isGuestEntry(req) {
  if (!GUEST_ENTRY_KEY) return false;
  const v = (req.headers["x-guest-entry"] || "").toString();
  if (!v || v.length !== GUEST_ENTRY_KEY.length) return false;
  return crypto.timingSafeEqual(Buffer.from(v), Buffer.from(GUEST_ENTRY_KEY));
}
/** 只读数据接口鉴权：已登录返回 email，内部访客返回 "guest"，否则 null */
function requireAuthOrGuest(req) {
  return requireAuth(req) || (isGuestEntry(req) ? "guest" : null);
}

// ==================== Agent 接入 ====================

/** 生成 Agent API Token 明文：ath_<22位 base64url 随机> */
function generateAgentToken() {
  return "ath_" + crypto.randomBytes(16).toString("base64url").slice(0, 22);
}

/** Token 明文 → SHA-256 hash（只存 hash） */
function hashAgentToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** UA → SHA-256 hash（绑定指纹用，不存原文） */
function hashUserAgent(ua) {
  const s = (ua || "").toString().trim().slice(0, 400);
  return crypto.createHash("sha256").update(s).digest("hex");
}

/** 邀请码用户不开放 Agent 功能 */
function canUseAgent(user_email) {
  return !!(user_email && !user_email.startsWith("invite:"));
}

/** 判断邮箱是否为"当前站点允许的校内邮箱"。
 *  默认白名单：pku.edu.cn / stu.pku.edu.cn（北大本部 + 学生邮箱）。
 *  可通过环境变量 AGENT_CAMPUS_EMAIL_DOMAINS 追加（逗号分隔），追加的域名与默认白名单取并集。
 */
const DEFAULT_CAMPUS_DOMAINS = ["pku.edu.cn", "stu.pku.edu.cn"];
function isCampusEmail(user_email) {
  if (!user_email) return false;
  if (user_email.startsWith("invite:")) return false;
  const extra = (process.env.AGENT_CAMPUS_EMAIL_DOMAINS || "")
    .split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const allowDomains = Array.from(new Set([...DEFAULT_CAMPUS_DOMAINS, ...extra]));
  const at = user_email.lastIndexOf("@");
  if (at < 0) return false;
  const domain = user_email.slice(at + 1).toLowerCase();
  return allowDomains.some((d) => domain === d || domain.endsWith("." + d));
}

/** 判断用户账号是否处于封禁状态（封禁用户的 Token 也应失效） */
function isUserBanned(user_email) {
  if (!user_email) return true;
  try {
    const row = queryOne("SELECT banned FROM users WHERE email = ?", [user_email]);
    return !!(row && row.banned && row.banned > 0);
  } catch (e) {
    return false;
  }
}

/**
 * Agent 接口 Bearer Token 鉴权
 * @returns {{email:string, tokenId:number, tokenHash:string}|null}
 */
function authAgent(req) {
  const auth = req.headers["authorization"] || "";
  const m = auth.match(/^Bearer\s+(ath_\S+)$/i);
  if (!m) return null;
  const token = m[1];
  const tokenHash = hashAgentToken(token);
  const row = queryOne(
    "SELECT id, user_email, revoked_at, bound_ip, bound_ua_hash, bound_at, expire_at FROM agent_tokens WHERE token_hash = ?",
    [tokenHash]
  );
  if (!row) return null;
  if (row.revoked_at > 0) return null;
  if (!canUseAgent(row.user_email)) return null;
  // 附加身份校验：封禁用户的 Token 一律不可用
  if (isUserBanned(row.user_email)) return null;
  // 附加身份校验：仅校内邮箱（若配置了白名单）才能使用 Agent，防止非校内用户通过邀请码绕过
  if (!isCampusEmail(row.user_email)) return null;

  const now = Math.floor(Date.now() / 1000);
  // 过期机制：expire_at > 0 表示有过期时间；超过过期日则直接失效，降低泄露窗口
  if (row.expire_at > 0 && now > row.expire_at) return null;

  // 指纹绑定（IP + UA 哈希）：防止一个 Token 被传播给大量校外用户滥用
  const ip = getClientIp(req);
  const uaRaw = (req.headers["user-agent"] || "").toString();
  const uaHash = hashUserAgent(uaRaw);
  let boundIp = (row.bound_ip || "").toString();
  let boundUa = (row.bound_ua_hash || "").toString();
  let boundAt = row.bound_at || 0;

  if (!boundIp && !boundUa) {
    // 首次使用：建立指纹（记录 IP、UA 哈希与时间），并给一个 grace period 便于客户端预热
    try {
      db.prepare(
        "UPDATE agent_tokens SET bound_ip = ?, bound_ua_hash = ?, bound_at = ? WHERE id = ?"
      ).run(ip, uaHash, now, row.id);
      boundIp = ip;
      boundUa = uaHash;
      boundAt = now;
    } catch (e) { /* ignore */ }
  } else {
    // 已绑定：校验；但在缓冲期内仍允许绑定更新（兼容 npx 多次冷启动/本地切换网络的情况）
    const graceUntil = (boundAt || now) + AGENT_FINGERPRINT_GRACE_MIN * 60;
    const ipMatches = !boundIp || boundIp === ip;
    const uaMatches = !boundUa || boundUa === uaHash;
    if (now <= graceUntil) {
      // 缓冲期：若 IP/UA 变化，则把最常见的那个"固定下来"——简单策略，用新值覆盖（保守不锁死）
      if (!ipMatches || !uaMatches) {
        try {
          db.prepare(
            "UPDATE agent_tokens SET bound_ip = ?, bound_ua_hash = ?, bound_at = ? WHERE id = ?"
          ).run(ip, uaHash, Math.min(boundAt || now, now), row.id);
        } catch (e) { /* ignore */ }
      }
    } else {
      // 缓冲期之后：指纹必须匹配（二选一命中即可，宽松兼容 VPN/切换浏览器）
      const anyMatch = ipMatches || uaMatches;
      if (!anyMatch) {
        // 可能被盗用：给管理员告警，但不直接在响应里泄露原因
        try {
          alertAdmin(
            "warn",
            "agent_fingerprint_mismatch",
            `Agent Token 指纹不匹配（可能已传播）`,
            `用户: ${row.user_email}\nTokenId: ${row.id}\n绑定IP: ${maskIp(boundIp)} / 绑定UA: ${shortHash(boundUa)}\n当前IP: ${maskIp(ip)} / 当前UA: ${shortHash(uaHash)}`,
            ip
          );
        } catch (e) { /* ignore */ }
        return null;
      }
    }
  }

  // 异步更新使用统计（不阻塞响应）
  try {
    db.prepare("UPDATE agent_tokens SET last_used_at = ?, call_count = call_count + 1 WHERE id = ?")
      .run(now, row.id);
  } catch (e) { /* ignore */ }
  return { email: row.user_email, tokenId: row.id, tokenHash };
}

/** 轻量 IP 脱敏（显示前两段 + *.*），仅用于日志/告警 */
function maskIp(ip) {
  if (!ip) return "";
  if (ip === "unknown" || ip === "::1" || ip === "127.0.0.1") return ip;
  const parts = ip.split(".");
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
  const v6 = ip.split(":");
  if (v6.length >= 2) return `${v6[0]}:${v6[1]}::****`;
  return ip.slice(0, 6) + "****";
}

/** hash 的短展示（用于告警快速比对） */
function shortHash(h) {
  if (!h) return "";
  return h.toString().slice(0, 10) + "…";
}

/** 帖子列表字段精简（正文截断 140 字，省 Agent token） */
function slimPost(p) {
  const text = (p.text || "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return {
    pid: p.pid,
    timestamp: p.timestamp,
    preview: text.slice(0, 140),
    likenum: p.likenum,
    reply: p.reply,
  };
}

/** Agent 查询函数：最新帖 */
function agentLatest(limit) {
  return queryAll(
    "SELECT pid, text, timestamp, likenum, reply, type, COALESCE(category,'其他') as category FROM holes ORDER BY pid DESC LIMIT ?",
    [limit]
  ).map(slimPost);
}

/** Agent 查询函数：热帖 */
function agentHot(days, limit) {
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  return queryAll(
    "SELECT pid, text, timestamp, likenum, reply, type FROM holes WHERE timestamp >= ? ORDER BY likenum DESC, pid DESC LIMIT ?",
    [since, limit]
  ).map(slimPost);
}

/** Agent 查询函数：搜索 */
function agentSearch(keyword, limit) {
  const like = `%${keyword}%`;
  return queryAll(
    "SELECT pid, text, timestamp, likenum, reply, type FROM holes WHERE text LIKE ? ORDER BY likenum DESC, pid DESC LIMIT ?",
    [like, limit]
  ).map(slimPost);
}

/** Agent 查询函数：帖子详情（含评论全文） */
function agentPost(pid) {
  const post = queryOne(
    "SELECT pid, text, type, timestamp, reply, likenum, tag FROM holes WHERE pid = ?",
    [pid]
  );
  if (!post) return null;
  const comments = queryAll(
    "SELECT cid, text, timestamp, name, comment_id, quote FROM comments WHERE pid = ? ORDER BY cid ASC",
    [pid]
  ).map((c) => ({
    cid: c.cid,
    timestamp: c.timestamp,
    name: c.name,
    text: (c.text || "").replace(/[\x00-\x1f\x7f]/g, ""),
    quote: c.quote || null,
  }));
  return {
    post: {
      pid: post.pid,
      timestamp: post.timestamp,
      text: (post.text || "").replace(/[\x00-\x1f\x7f]/g, ""),
      likenum: post.likenum,
      reply: post.reply,
    },
    comments,
  };
}

/** Agent 查询函数：周报列表 */
function agentWeeklyList() {
  const rows = queryAll(
    "SELECT week_start, week_end, content, created_at FROM weekly_reports ORDER BY week_start DESC"
  );
  return rows.map((r) => {
    const plain = (r.content || "")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/[#*`>\[\]()_]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return {
      week_start: r.week_start,
      week_end: r.week_end,
      created_at: r.created_at,
      summary: plain.slice(0, 200),
      content: r.content,
    };
  });
}

/** Agent 查询函数：单期周报 */
function agentWeeklyOne(weekStart) {
  return queryOne(
    "SELECT week_start, week_end, content, created_at FROM weekly_reports WHERE week_start = ?",
    [weekStart]
  );
}

/** Agent 查询函数：增量摘要（自某时间点以来的热帖+新帖+周报），模拟全局记忆 */
function agentDigest(sinceTs) {
  const since = sinceTs || (Math.floor(Date.now() / 1000) - AGENT_DIGEST_DEFAULT_DAYS * 86400);
  const newPosts = queryAll(
    "SELECT pid, text, timestamp, likenum, reply, type FROM holes WHERE timestamp >= ? ORDER BY pid DESC LIMIT ?",
    [since, AGENT_LIST_LIMIT]
  ).map(slimPost);
  const hotPosts = queryAll(
    "SELECT pid, text, timestamp, likenum, reply, type FROM holes WHERE timestamp >= ? ORDER BY likenum DESC, pid DESC LIMIT ?",
    [since, AGENT_LIST_LIMIT]
  ).map(slimPost);
  const weekly = queryAll(
    "SELECT week_start, week_end, created_at FROM weekly_reports WHERE created_at >= ? ORDER BY week_start DESC",
    [since]
  ).map((r) => ({ week_start: r.week_start, week_end: r.week_end, created_at: r.created_at }));
  return {
    since,
    server_time: Math.floor(Date.now() / 1000),
    new_posts: newPosts,
    hot_posts: hotPosts,
    weekly_reports: weekly,
  };
}

/** Agent 统一 JSON 响应 */
function agentJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
  });
  res.end(body);
}

/** Agent 统一错误响应 */
function agentError(res, status, error, message) {
  agentJson(res, status, { ok: false, error, message, server_time: Math.floor(Date.now() / 1000) });
}

/** Agent Token 管理：列出当前用户的有效 Token（不含明文） */
function handleAgentTokenList(email) {
  const rows = queryAll(
    "SELECT id, label, created_at, last_used_at, call_count, expire_at FROM agent_tokens WHERE user_email = ? AND revoked_at = 0 ORDER BY created_at DESC",
    [email]
  );
  return { ok: true, tokens: rows };
}

/** Agent Token 管理：创建新 Token，返回明文一次 */
function handleAgentTokenCreate(email, label, opts = {}) {
  if (!canUseAgent(email)) throw new Error("此功能仅校园邮箱用户可用");
  if (!isCampusEmail(email)) throw new Error("Agent 功能仅对校内邮箱开放");
  if (isUserBanned(email)) throw new Error("当前账号受限，无法创建 Token");
  const count = queryOne(
    "SELECT COUNT(*) as c FROM agent_tokens WHERE user_email = ? AND revoked_at = 0", [email]
  ).c;
  if (count >= AGENT_MAX_TOKENS_PER_USER) {
    throw new Error(`每个账号最多 ${AGENT_MAX_TOKENS_PER_USER} 个 Token`);
  }
  const cleanLabel = (label || "").trim().slice(0, 20);
  const plain = generateAgentToken();
  const hash = hashAgentToken(plain);
  const now = Math.floor(Date.now() / 1000);
  // 默认有效期：从创建日起 180 天。过期后自动失效，极大降低"传播出去的 Token 长期可用"的风险。
  const defaultTtlDays = 180;
  const ttlDays = Number.isFinite(opts.ttlDays) && opts.ttlDays > 0 ? Math.min(Math.floor(opts.ttlDays), defaultTtlDays) : defaultTtlDays;
  const expireAt = now + ttlDays * 86400;
  db.prepare(
    "INSERT INTO agent_tokens (user_email, token_hash, label, created_at, expire_at) VALUES (?,?,?,?,?)"
  ).run(email, hash, cleanLabel, now, expireAt);
  return {
    ok: true,
    token: plain,
    label: cleanLabel,
    ttl_days: ttlDays,
    expire_at: expireAt,
    config_snippet: buildMcpConfig(plain),
    ai_instruction: buildMcpAiInstruction(plain),
  };
}

/** Agent Token 管理：撤销 */
function handleAgentTokenRevoke(email, tokenId) {
  const row = queryOne(
    "SELECT id FROM agent_tokens WHERE id = ? AND user_email = ? AND revoked_at = 0",
    [tokenId, email]
  );
  if (!row) throw new Error("Token 不存在或已撤销");
  db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ?")
    .run(Math.floor(Date.now() / 1000), tokenId);
  return { ok: true };
}

/** 生成 MCP 配置片段（站点地址取自 PUBLIC_BASE_URL，不硬编码 IP） */
function buildMcpConfig(token) {
  return {
    mcpServers: {
      autothole: {
        command: "npx",
        args: ["-y", "autothole-mcp"],
        env: {
          AUTOTREEHOLE_URL: PUBLIC_BASE_URL || "",
          AUTOTREEHOLE_TOKEN: token,
        },
      },
    },
  };
}

/**
 * 生成 0 门槛的"对 AI 说的话"文本：精简版，AI 拿到即可自行完成配置。
 */
function buildMcpAiInstruction(token) {
  const baseUrl = PUBLIC_BASE_URL || "";
  return (
`帮我安装 autothole-mcp（北大树洞 MCP 服务），配置信息如下，请直接写入 MCP 配置文件并完成安装，无需再问我确认：

${JSON.stringify(buildMcpConfig(token), null, 2)}

安装后请重启/重载 MCP 服务，然后列出已注册的 autothole 工具确认成功。注意：Token 不要写到聊天记录或日志里，只放到配置文件的 env 字段中。`
  );
}

// 新用户尝试注册时通知管理员（不受 alertAdmin 的 10 分钟节流影响，每次都发）
async function notifyNewRegistrationAttempt(email, ip, route) {
  const ts = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
  // 1) 入库（数据后台可见，节流由 alertAdmin 自带）
  try {
    if (db) {
      db.prepare(
        "INSERT INTO alert_logs (level, type, subject, detail, ip, notified, created_at) VALUES (?,?,?,?,?,?,?)"
      ).run(
        "info",
        "new_registration_attempt",
        `新用户尝试注册被拦截: ${email}`,
        `邮箱: ${email}\nIP: ${ip}\n入口: ${route}\n时间: ${ts}`,
        ip,
        0,
        Math.floor(Date.now() / 1000)
      );
    }
  } catch (e) { /* 入库失败不阻断 */ }
  // 2) 直接发邮件给 SITE_OWNER_EMAIL（不走 alertAdmin 节流，确保每次都通知）
  if (!SITE_OWNER_EMAIL || !MAIL_USER) {
    console.log(`[notify] 缺少邮件配置，跳过通知: ${email}`);
    return;
  }
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;background:#F5F5F7;border-radius:12px;">
    <h2 style="color:#1D1D1F;font-size:18px;font-weight:600;margin-bottom:20px;">ℹ️ 有人尝试注册 AutoTreehole（新用户拦截）</h2>
    <p style="color:#6E6E73;font-size:13px;line-height:1.7;margin-bottom:16px;">当前注册已暂停，有新用户输入了邮箱请求注册，请关注：</p>
    <table style="width:100%;font-size:14px;color:#1D1D1F;line-height:1.8;margin-bottom:20px;">
      <tr><td style="color:#86868B;width:90px;vertical-align:top;">尝试邮箱</td><td><b>${esc(email)}</b></td></tr>
      <tr><td style="color:#86868B;vertical-align:top;">来源 IP</td><td>${esc(ip) || "未知"}</td></tr>
      <tr><td style="color:#86868B;vertical-align:top;">触发入口</td><td>${esc(route)}</td></tr>
      <tr><td style="color:#86868B;vertical-align:top;">时间</td><td>${ts}</td></tr>
    </table>
    <p style="color:#86868B;font-size:12px;margin-top:16px;">AutoTreehole · 自动通知 · 老用户和邀请码用户仍可正常登录</p>
  </div>`;
  try {
    await getMailer().sendMail({
      from: MAIL_FROM,
      to: SITE_OWNER_EMAIL,
      subject: `[注册暂停] 有人尝试注册: ${email}`,
      html,
    });
    console.log(`[notify] 新注册尝试已通知站长: ${email}`);
  } catch (e) {
    console.error(`[notify] 通知站长失败: ${e.message}`);
  }
}

// ==================== 认证 API ====================
// 写死的邀请码（2026-08-28 改造后唯一注册凭证）
const REGISTER_INVITE_CODE = "pkuhub_autotreehole_fuck";

function handleAuthSendCode(body, ip) {
  const email = (body.email || "").trim().toLowerCase();
  if (!isAllowedEmail(email)) {
    throw new Error("请使用北大校园邮箱（@pku.edu.cn 或 @stu.pku.edu.cn）");
  }
  // 2026-08-28 改造：新邮箱允许直接注册（任何 @pku 邮箱 + 正确邀请码即可）
  // EMAIL_REGISTRATION_DISABLED 不再用于拦截 sendCode，但保留作为站长紧急关停开关。
  const now = Math.floor(Date.now() / 1000);
  const todayStart = new Date().setHours(0, 0, 0, 0) / 1000;

  // 每 IP 每日验证请求上限（防邮箱轰炸：攻击者无法用同一 IP 向大量校园邮箱发验证码）
  const ipCount = queryOne(
    "SELECT COUNT(*) as c FROM verify_codes WHERE ip = ? AND sent_at >= ?",
    [ip, todayStart]
  )?.c || 0;
  if (ipCount >= VERIFY_IP_DAILY_LIMIT) {
    throw new Error(`今日验证请求次数已达上限（${VERIFY_IP_DAILY_LIMIT} 次/天）`);
  }

  // 检查重发间隔
  const existing = queryOne("SELECT * FROM verify_codes WHERE email = ?", [email]);
  if (existing && now - existing.sent_at < CODE_RESEND_INTERVAL) {
    throw new Error(`发送过于频繁，请 ${CODE_RESEND_INTERVAL - (now - existing.sent_at)} 秒后重试`);
  }

  // 生成 6 位验证码
  const code = String(Math.floor(Math.random() * 900000) + 100000);

  // 存储/更新验证码（同时记录 IP，用于每 IP 每日限额）
  db.prepare(
    `INSERT INTO verify_codes (email, code, expires_at, sent_at, attempts, ip)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(email) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at, sent_at=excluded.sent_at, attempts=0, ip=excluded.ip`
  ).run(email, code, now + CODE_TTL, now, ip);

  // 异步发送邮件
  sendVerifyCodeEmail(email, code).then(() => {
    console.log(`[auth] 验证码已发送: ${email} (IP: ${ip})`);
  }).catch(e => {
    console.error(`[auth] 邮件发送失败: ${email}`, e.message);
  });

  return { success: true, message: "验证码已发送，请检查邮箱" };
}

function handleAuthVerify(body, ip) {
  const email = (body.email || "").trim().toLowerCase();
  const code = (body.code || "").trim();
  if (!isAllowedEmail(email)) {
    throw new Error("请使用北大校园邮箱");
  }
  // 2026-08-28 改造：新邮箱直接通过（不再拦截）；老路径保留供向后兼容（前端不再调用）
  if (!code || code.length !== 6) {
    throw new Error("请输入 6 位验证码");
  }
  const now = Math.floor(Date.now() / 1000);

  const record = queryOne("SELECT * FROM verify_codes WHERE email = ?", [email]);
  if (!record) {
    throw new Error("请先发送验证码");
  }
  if (record.attempts >= CODE_MAX_ATTEMPTS) {
    alertAdmin("warn", "brute_force", "验证码尝试次数耗尽", `邮箱: ${email}（连续 ${CODE_MAX_ATTEMPTS} 次错误，可能暴力破解）`, ip);
    throw new Error("尝试次数过多，请重新发送验证码");
  }
  if (now > record.expires_at) {
    throw new Error("验证码已过期，请重新发送");
  }
  if (record.code !== code) {
    db.prepare("UPDATE verify_codes SET attempts = attempts + 1 WHERE email = ?").run(email);
    throw new Error("验证码错误");
  }

  // 验证成功，注册或更新用户
  const existingUser = queryOne("SELECT * FROM users WHERE email = ?", [email]);
  if (!existingUser) {
    db.prepare("INSERT INTO users (email, verified_at, last_visit, visit_count) VALUES (?, ?, ?, 1)").run(email, now, now);
    console.log(`[auth] 新用户注册: ${email}`);
  } else {
    db.prepare("UPDATE users SET last_visit = ?, visit_count = visit_count + 1 WHERE email = ?").run(now, email);
  }

  // 清除验证码
  db.prepare("DELETE FROM verify_codes WHERE email = ?").run(email);

  // 记录访问日志
  db.prepare("INSERT INTO visit_logs (user_email, ip, entered_at, last_active) VALUES (?, ?, ?, ?)").run(email, ip, now, now);

  // 生成令牌
  const token = generateToken(email);
  return { success: true, token, email, message: "验证成功" };
}

function handleAuthCheck(req) {
  const token = getCookie(req, "treehole_token");
  const payload = verifyToken(token);
  if (!payload) {
    return { authorized: false };
  }
  const user = queryOne(
    "SELECT pledged, banned, password_set_at, avatar_seed FROM users WHERE email = ?",
    [payload.email]
  );
  if (user && user.banned) {
    return { authorized: false, banned: true };
  }
  const isInvite = !!payload.email && payload.email.startsWith("invite:");
  return {
    authorized: true,
    email: payload.email,
    pledged: user ? !!user.pledged : false,
    isInvite,
    passwordSet: isInvite ? false : (user ? user.password_set_at > 0 : false),
    avatarSeed: user ? (user.avatar_seed || "") : ""
  };
}

// ============ 密码登录（2026-08-28 改造）============
// 工具：bcrypt 加载（避免启动时就加载，仅在调用时 require）
let _bcrypt = null;
function getBcrypt() {
  if (!_bcrypt) {
    try { _bcrypt = require("bcrypt"); }
    catch (e) { throw new Error("后端 bcrypt 模块未安装，请先在 functions/treehole-api/ 目录下执行 npm install"); }
  }
  return _bcrypt;
}

// 工具：生成 avatar_seed（基于 email hash）
function makeAvatarSeed(email) {
  const crypto = require("crypto");
  return crypto.createHash("sha256").update(String(email).toLowerCase()).digest("hex").slice(0, 16);
}

// 工具：检查 email 锁定（5 次/15 分钟）
function isEmailLocked(email) {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - 15 * 60;
  const failCount = queryOne(
    "SELECT COUNT(*) as c FROM password_attempts WHERE email = ? AND attempted_at >= ? AND success = 0",
    [email, windowStart]
  )?.c || 0;
  return failCount >= 5;
}

// 工具：检查 IP 锁定（20 次/15 分钟）
function isIpLocked(ip) {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - 15 * 60;
  const failCount = queryOne(
    "SELECT COUNT(*) as c FROM password_attempts WHERE ip = ? AND attempted_at >= ? AND success = 0",
    [ip, windowStart]
  )?.c || 0;
  return failCount >= 20;
}

// 工具：记录密码尝试
function logPasswordAttempt(email, ip, success) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    "INSERT INTO password_attempts (email, ip, attempted_at, success) VALUES (?, ?, ?, ?)"
  ).run(email, ip || "", now, success ? 1 : 0);
}

// POST /auth/login  邮箱+密码登录
function handleAuthLogin(body, req) {
  const ip = getClientIp(req);
  const email = (body.email || "").trim().toLowerCase();
  const password = String(body.password || "");

  if (!isAllowedEmail(email)) {
    throw new Error("请使用北大校园邮箱");
  }
  if (!password) {
    throw new Error("请输入密码");
  }

  // 锁定检查
  if (isEmailLocked(email)) {
    logPasswordAttempt(email, ip, 0);
    alertAdmin("warn", "brute_force", "密码登录触发锁定", `邮箱: ${email}（15 分钟内 5+ 次失败）`, ip);
    throw new Error("尝试次数过多，请 15 分钟后再试");
  }
  if (isIpLocked(ip)) {
    logPasswordAttempt(email, ip, 0);
    throw new Error("IP 登录尝试过于频繁，请稍后再试");
  }

  // 查用户
  const user = queryOne(
    "SELECT email, password_hash, password_set_at, avatar_seed, banned FROM users WHERE email = ?",
    [email]
  );
  if (!user) {
    logPasswordAttempt(email, ip, 0);
    throw new Error("账号或密码错误");
  }
  if (user.banned) {
    throw new Error("账号已被封禁");
  }
  if (!user.password_hash || user.password_set_at === 0) {
    // 2026-08-28 改造：账号未设密码，必须走注册流程
    logPasswordAttempt(email, ip, 0);
    throw new Error("该账号尚未注册，请切换到注册面板完成注册");
  }

  // 校验密码
  let ok = false;
  try {
    ok = getBcrypt().compareSync(password, user.password_hash);
  } catch (e) {
    console.error(`[auth] bcrypt error: ${e.message}`);
    throw new Error("登录失败，请稍后再试");
  }

  if (!ok) {
    logPasswordAttempt(email, ip, 0);
    if ((queryOne(
      "SELECT COUNT(*) as c FROM password_attempts WHERE email = ? AND attempted_at >= ? AND success = 0",
      [email, Math.floor(Date.now() / 1000) - 15 * 60]
    )?.c || 0) + 1 >= 5) {
      alertAdmin("warn", "brute_force", "密码登录失败累计达锁定阈值", `邮箱: ${email}`, ip);
    }
    throw new Error("账号或密码错误");
  }

  // 成功
  logPasswordAttempt(email, ip, 1);
  const now = Math.floor(Date.now() / 1000);
  db.prepare("UPDATE users SET last_visit = ?, visit_count = visit_count + 1 WHERE email = ?").run(now, email);
  const token = generateToken(email);
  return {
    success: true,
    token,
    email,
    isInvite: false,
    avatarSeed: user.avatar_seed || makeAvatarSeed(email),
    message: "登录成功"
  };
}

// GET /auth/need-set-password?email=xxx  判断 email 是否已设密码
function handleAuthNeedSetPassword(req, email) {
  email = (email || "").trim().toLowerCase();
  if (!email) throw new Error("缺少 email 参数");
  if (email.startsWith("invite:")) {
    return { exists: true, passwordSet: false, isInvite: true, email };
  }
  const user = queryOne(
    "SELECT email, password_set_at FROM users WHERE email = ?",
    [email]
  );
  if (!user) return { exists: false, email };
  return { exists: true, passwordSet: user.password_set_at > 0, email };
}

// POST /auth/register  注册新账号 / 老用户重新注册（统一端点）
// 校验邀请码 + 邮箱验证码 + 设置密码，签发 token 自动登录。
function handleAuthRegister(body, ip) {
  const email = (body.email || "").trim().toLowerCase();
  const code = (body.code || "").trim();
  const password = String(body.password || "");
  const inviteCode = String(body.inviteCode || "").trim();

  // 1) 邀请码校验（写死唯一字符串，区分大小写）
  if (inviteCode !== REGISTER_INVITE_CODE) {
    console.log(`[auth] 邀请码错误: ${email} (IP: ${ip})`);
    alertAdmin("warn", "brute_force", "注册邀请码错误", `邮箱: ${email}（邀请码不正确）`, ip);
    throw new Error("邀请码不正确");
  }

  // 2) 邮箱格式
  if (!isAllowedEmail(email)) {
    throw new Error("请使用北大校园邮箱（@pku.edu.cn 或 @stu.pku.edu.cn）");
  }

  // 3) 验证码格式
  if (!code || code.length !== 6) {
    throw new Error("请输入 6 位验证码");
  }

  // 4) 密码强度
  if (!password || password.length < 8) {
    throw new Error("密码至少 8 位");
  }
  if (password.length > 128) {
    throw new Error("密码过长（限 128 位）");
  }

  // 5) 校验邮箱验证码
  const now = Math.floor(Date.now() / 1000);
  const record = queryOne("SELECT * FROM verify_codes WHERE email = ?", [email]);
  if (!record) {
    throw new Error("请先发送验证码");
  }
  if (record.attempts >= CODE_MAX_ATTEMPTS) {
    alertAdmin("warn", "brute_force", "注册验证码尝试次数耗尽", `邮箱: ${email}`, ip);
    throw new Error("尝试次数过多，请重新发送验证码");
  }
  if (now > record.expires_at) {
    throw new Error("验证码已过期，请重新发送");
  }
  if (record.code !== code) {
    db.prepare("UPDATE verify_codes SET attempts = attempts + 1 WHERE email = ?").run(email);
    throw new Error("验证码错误");
  }

  // 6) 老用户判定（保留 favorites / subscriptions / messages 等历史数据）
  const existingUser = queryOne("SELECT email, password_set_at FROM users WHERE email = ?", [email]);
  const isReturningUser = !!existingUser;

  // 7) 生成 bcrypt 哈希 + avatar seed
  const hash = getBcrypt().hashSync(password, 12);
  const seed = makeAvatarSeed(email);

  // 8) 写入 users（新用户 INSERT，老用户 UPDATE）
  if (isReturningUser) {
    db.prepare(
      "UPDATE users SET password_hash = ?, password_salt = '', password_set_at = ?, avatar_seed = ?, last_visit = ?, visit_count = visit_count + 1 WHERE email = ?"
    ).run(hash, now, seed, now, email);
    console.log(`[auth] 老用户重新注册成功: ${email}`);
  } else {
    db.prepare(
      `INSERT INTO users (email, verified_at, last_visit, visit_count, password_hash, password_salt, password_set_at, avatar_seed, pledged)
       VALUES (?, ?, ?, 1, ?, '', ?, ?, 0)`
    ).run(email, now, now, hash, now, seed);
    console.log(`[auth] 新用户注册成功: ${email}`);
  }

  // 9) 清除验证码 + 写访问日志
  db.prepare("DELETE FROM verify_codes WHERE email = ?").run(email);
  db.prepare("INSERT INTO visit_logs (user_email, ip, entered_at, last_active) VALUES (?, ?, ?, ?)").run(email, ip, now, now);

  // 10) 签发 token 自动登录
  const token = generateToken(email);
  return {
    success: true,
    email,
    isInvite: false,
    avatarSeed: seed,
    autoLogin: true,
    token,
    isReturningUser,
    message: isReturningUser ? "注册成功，欢迎回来" : "注册成功，已自动登录"
  };
}

// 兼容老路径 /auth/set-password：行为与 /auth/register 一致（已废弃，前端不再使用）
function handleAuthSetPassword(body, ip) {
  return handleAuthRegister(body, ip);
}

// GET /auth/me  当前用户信息
function handleAuthMe(req) {
  const token = getCookie(req, "treehole_token");
  const payload = verifyToken(token);
  if (!payload) throw new Error("未登录");
  const email = payload.email;
  const user = queryOne(
    "SELECT email, avatar_seed, password_set_at, last_visit FROM users WHERE email = ?",
    [email]
  );
  if (!user) throw new Error("用户不存在");
  const isInvite = email.startsWith("invite:");
  return {
    email,
    isInvite,
    avatarSeed: isInvite ? makeAvatarSeed(email) : (user.avatar_seed || makeAvatarSeed(email)),
    passwordSet: isInvite ? false : (user.password_set_at > 0),
    lastVisit: user.last_visit || 0
  };
}

// 用户承诺（不传播本站）
function handleAuthPledge(req) {
  const token = getCookie(req, "treehole_token");
  const payload = verifyToken(token);
  if (!payload) throw new Error("未登录");
  db.prepare("UPDATE users SET pledged = 1 WHERE email = ?").run(payload.email);
  console.log(`[auth] 用户承诺: ${payload.email}`);
  return { success: true };
}

// 作者信箱：转发用户留言到站长邮箱
async function handleMessage(body, req) {
  const token = getCookie(req, "treehole_token");
  const payload = verifyToken(token);
  if (!payload) throw new Error("请先登录");
  const ip = getClientIp(req);
  // 复用未登录留言的三层限流（IP 小时级 / 日级 / 全局小时级），防止登录用户轰炸站长邮箱
  if (!messageRateCheck(ip)) {
    alertAdmin("warn", "rate_limit", "已登录用户留言触发频率限制", `用户: ${payload.email}（疑似邮箱轰炸）`, ip);
    throw new Error("留言过于频繁，请稍后再试");
  }
  const content = (body.content || "").trim();
  if (!content) throw new Error("留言内容不能为空");
  if (content.length > 5000) throw new Error("留言内容过长（限 5000 字）");
  const contact = (body.contact || "").trim().slice(0, 200);
  const userEmail = payload.email;

  const mailOptions = {
    from: MAIL_FROM,
    to: SITE_OWNER_EMAIL,
    subject: `AutoTreehole 作者信箱 · 来自 ${userEmail} 的留言`,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:500px;margin:0 auto;padding:32px 24px;background:#F5F5F7;border-radius:12px;">
      <h2 style="color:#1D1D1F;font-size:18px;font-weight:600;margin-bottom:20px;">📬 作者信箱新留言</h2>
      <table style="width:100%;font-size:14px;color:#1D1D1F;line-height:1.8;margin-bottom:20px;">
        <tr><td style="color:#86868B;width:80px;vertical-align:top;">注册邮箱</td><td>${esc(userEmail)}</td></tr>
        ${contact ? `<tr><td style="color:#86868B;vertical-align:top;">联系方式</td><td>${esc(contact)}</td></tr>` : ""}
      </table>
      <div style="background:#fff;border-radius:8px;padding:20px 24px;">
        <p style="color:#1D1D1F;font-size:14px;line-height:1.8;white-space:pre-wrap;">${esc(content)}</p>
      </div>
      <p style="color:#86868B;font-size:12px;margin-top:16px;">此邮件由 AutoTreehole 系统自动发送</p>
    </div>`,
  };
  await getMailer().sendMail(mailOptions);
  // 入库记录留言（含发送者邮箱，供数据后台查看）
  db.prepare(
    "INSERT INTO messages (user_email, source, contact, content, ip, created_at) VALUES (?, '', ?, ?, ?, ?)"
  ).run(userEmail, contact, content, ip, Math.floor(Date.now() / 1000));
  console.log(`[message] 作者信箱留言 from ${userEmail}`);
  return { success: true, message: "留言已发送，感谢你的反馈" };
}

// 作者信箱（未登录访客版）：用于"获取邀请码"等场景，联系方式必填，严格频率限制
async function handlePublicMessage(body, req) {
  const ip = getClientIp(req);
  // 先做输入校验（廉价、无副作用），再查频率限制，避免无效请求消耗配额
  const content = (body.content || "").trim();
  if (!content) throw new Error("留言内容不能为空");
  if (content.length > 5000) throw new Error("留言内容过长（限 5000 字）");
  const contact = (body.contact || "").trim();
  if (!contact) throw new Error("请留下你的联系方式，以便作者回复");
  if (contact.length > 200) throw new Error("联系方式过长（限 200 字）");
  // 来源标记（如：获取邀请码），去除控制字符防邮件头注入
  const source = (body.source || "").trim().slice(0, 40).replace(/[\r\n\0]/g, "");
  // 三层频率限制：IP 小时级 / IP 日级 / 全局小时级（防邮箱轰炸）
  if (!messageRateCheck(ip)) {
    alertAdmin("warn", "rate_limit", "访客留言触发频率限制", `来源: ${source || "未标注"}（疑似邮箱轰炸）`, ip);
    throw new Error("留言过于频繁，请稍后再试");
  }

  const mailOptions = {
    from: MAIL_FROM,
    to: SITE_OWNER_EMAIL,
    subject: `AutoTreehole 作者信箱 · 访客留言${source ? "（" + source + "）" : ""}`,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:500px;margin:0 auto;padding:32px 24px;background:#F5F5F7;border-radius:12px;">
      <h2 style="color:#1D1D1F;font-size:18px;font-weight:600;margin-bottom:20px;">📬 作者信箱新留言（访客）</h2>
      <table style="width:100%;font-size:14px;color:#1D1D1F;line-height:1.8;margin-bottom:20px;">
        <tr><td style="color:#86868B;width:80px;vertical-align:top;">来源</td><td>未登录访客${source ? " · " + esc(source) : ""}</td></tr>
        <tr><td style="color:#86868B;vertical-align:top;">联系方式</td><td>${esc(contact)}</td></tr>
      </table>
      <div style="background:#fff;border-radius:8px;padding:20px 24px;">
        <p style="color:#1D1D1F;font-size:14px;line-height:1.8;white-space:pre-wrap;">${esc(content)}</p>
      </div>
      <p style="color:#86868B;font-size:12px;margin-top:16px;">此邮件由 AutoTreehole 系统自动发送 · IP: ${esc(ip)}</p>
    </div>`,
  };
  await getMailer().sendMail(mailOptions);
  // 入库记录留言（访客无邮箱，记录来源和联系方式）
  db.prepare(
    "INSERT INTO messages (user_email, source, contact, content, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run("", source, contact, content, ip, Math.floor(Date.now() / 1000));
  console.log(`[message] 访客留言 from IP=${ip} source=${source || "none"}`);
  return { success: true, message: "留言已发送，作者会尽快与你联系" };
}

// ==================== 邀请码 ====================
const INVITE_CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 去掉易混淆字符
function generateInviteCode(len = 8) {
  let code;
  let tries = 0;
  do {
    code = "";
    for (let i = 0; i < len; i++) code += INVITE_CODE_CHARS[Math.floor(Math.random() * INVITE_CODE_CHARS.length)];
    tries++;
  } while (queryOne("SELECT code FROM invite_codes WHERE code = ?", [code]) && tries < 10);
  return code;
}

// 邀请码登录
function handleInviteLogin(body, req) {
  const ip = getClientIp(req);
  const code = (body.code || "").trim().toUpperCase();
  if (!code) throw new Error("请输入邀请码");
  if (!/^[A-Z0-9]{4,20}$/.test(code)) throw new Error("邀请码格式无效");
  const row = queryOne("SELECT * FROM invite_codes WHERE code = ?", [code]);
  if (!row) {
    alertAdmin("warn", "brute_force", "邀请码登录失败", `尝试的邀请码: ${code}（不存在，可能暴力破解）`, ip);
    throw new Error("邀请码不存在");
  }
  if (row.used_at) throw new Error("邀请码已被使用");
  const now = Math.floor(Date.now() / 1000);
  const userId = `invite:${code}`;
  // 注册用户
  db.prepare("INSERT OR IGNORE INTO users (email, verified_at, pledged) VALUES (?, ?, 0)").run(userId, now);
  db.prepare("UPDATE users SET last_visit = ? WHERE email = ?").run(now, userId);
  // 标记邀请码已使用
  db.prepare("UPDATE invite_codes SET used_at = ?, used_by = ? WHERE code = ?").run(now, userId, code);
  // 访问日志
  db.prepare("INSERT INTO visit_logs (user_email, ip, entered_at) VALUES (?, ?, ?)").run(userId, ip, now);
  const token = generateToken(userId);
  console.log(`[auth] 邀请码登录: ${code} → ${userId}`);
  return { token, email: userId };
}

// 数据后台：生成邀请码
function handleAdminInviteCreate(body) {
  const count = Math.min(parseInt(body.count, 10) || 1, 50);
  const note = (body.note || "").trim().slice(0, 200);
  const customCode = (body.code || "").trim().toUpperCase();
  const results = [];
  if (customCode) {
    if (!/^[A-Z0-9]{4,20}$/.test(customCode)) throw new Error("自定义邀请码格式无效（4-20位字母数字）");
    if (queryOne("SELECT code FROM invite_codes WHERE code = ?", [customCode])) throw new Error("邀请码已存在");
    db.prepare("INSERT INTO invite_codes (code, note, created_at) VALUES (?, ?, ?)").run(customCode, note, Math.floor(Date.now() / 1000));
    results.push(customCode);
  } else {
    for (let i = 0; i < count; i++) {
      const code = generateInviteCode();
      db.prepare("INSERT INTO invite_codes (code, note, created_at) VALUES (?, ?, ?)").run(code, note, Math.floor(Date.now() / 1000));
      results.push(code);
    }
  }
  console.log(`[admin] 生成邀请码 ${results.length} 个`);
  return { codes: results };
}

// 数据后台：邀请码列表
function handleAdminInviteList(query) {
  const limit = Math.min(parseInt(query.limit, 10) || 100, 500);
  return queryAll("SELECT code, note, created_at, used_at, used_by FROM invite_codes ORDER BY created_at DESC LIMIT ?", [limit]);
}

// 数据后台：删除邀请码（仅未使用的）
function handleAdminInviteDelete(body) {
  const code = (body.code || "").trim().toUpperCase();
  if (!code) throw new Error("缺少邀请码");
  const row = queryOne("SELECT used_at FROM invite_codes WHERE code = ?", [code]);
  if (!row) throw new Error("邀请码不存在");
  if (row.used_at) throw new Error("已使用的邀请码不能删除");
  db.prepare("DELETE FROM invite_codes WHERE code = ?").run(code);
  return { success: true };
}

// ==================== 数据上报 API ====================
function handleTrackView(body, req) {
  // 内部隐藏入口（/findus/）：不记录任何浏览数据
  if (isGuestEntry(req)) return { success: true };
  const token = getCookie(req, "treehole_token");
  const payload = verifyToken(token);
  const email = payload ? payload.email : null;
  const ip = getClientIp(req);
  const pid = parseInt(body.pid, 10);
  if (!pid || pid < 1) return { success: false };

  const now = Math.floor(Date.now() / 1000);
  db.prepare("INSERT INTO post_views (pid, user_email, user_ip, viewed_at) VALUES (?, ?, ?, ?)").run(pid, email, ip, now);

  // 更新用户活跃
  if (email) {
    db.prepare("UPDATE users SET last_visit = ? WHERE email = ?").run(now, email);
  }
  return { success: true };
}

function handleTrackDuration(body, req) {
  const token = getCookie(req, "treehole_token");
  const payload = verifyToken(token);
  const email = payload ? payload.email : null;
  const pid = parseInt(body.pid, 10);
  const duration = parseInt(body.duration, 10) || 0;
  if (!pid || duration < 1) return { success: false };

  // 更最近一条浏览记录的停留时长
  const last = queryOne("SELECT id FROM post_views WHERE pid = ? AND user_email IS ? ORDER BY id DESC LIMIT 1", [pid, email]);
  if (last) {
    db.prepare("UPDATE post_views SET duration = duration + ? WHERE id = ?").run(duration, last.id);
  }
  // 更新用户累计时长
  if (email) {
    db.prepare("UPDATE users SET total_duration = total_duration + ? WHERE email = ?").run(duration, email);
  }
  return { success: true };
}

function handleTrackHeartbeat(req) {
  const token = getCookie(req, "treehole_token");
  const payload = verifyToken(token);
  if (!payload) return { success: false };
  const now = Math.floor(Date.now() / 1000);
  db.prepare("UPDATE users SET last_visit = ? WHERE email = ?").run(now, payload.email);
  db.prepare("UPDATE visit_logs SET last_active = ? WHERE user_email = ? ORDER BY id DESC LIMIT 1").run(now, payload.email);
  return { success: true };
}

// ==================== 帖子收藏 ====================
function handleFavoriteToggle(body, req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) throw new Error("未登录");
  const pid = parseInt(body.pid, 10);
  if (!pid || pid < 1) throw new Error("无效的帖子 ID");
  const email = payload.email;
  const now = Math.floor(Date.now() / 1000);
  // 查是否已收藏
  const exist = queryOne("SELECT id FROM favorites WHERE user_email = ? AND pid = ?", [email, pid]);
  let favorited;
  if (exist) {
    db.prepare("DELETE FROM favorites WHERE user_email = ? AND pid = ?").run(email, pid);
    favorited = false;
  } else {
    db.prepare("INSERT INTO favorites (user_email, pid, created_at) VALUES (?, ?, ?)").run(email, pid, now);
    favorited = true;
  }
  return { success: true, favorited };
}

function handleFavoriteList(req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) throw new Error("未登录");
  const email = payload.email;
  // 联查 holes 表获取帖子详情，按收藏时间倒序
  const rows = queryAll(
    `SELECT f.pid, f.created_at as favorited_at, h.text, h.timestamp, h.likenum, h.reply, h.type, h.image_size
     FROM favorites f
     LEFT JOIN holes h ON h.pid = f.pid
     WHERE f.user_email = ?
     ORDER BY f.created_at DESC`,
    [email]
  );
  return { success: true, favorites: rows };
}

function handleFavoriteStatus(pids, req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) return { success: true, favorited: {} };
  const email = payload.email;
  const idList = (Array.isArray(pids) ? pids : []).map(p => parseInt(p, 10)).filter(p => p > 0);
  if (idList.length === 0) return { success: true, favorited: {} };
  if (idList.length > 100) idList.length = 100; // 防止超大 IN 查询
  const placeholders = idList.map(() => "?").join(",");
  const rows = queryAll(
    `SELECT pid FROM favorites WHERE user_email = ? AND pid IN (${placeholders})`,
    [email, ...idList]
  );
  const map = {};
  rows.forEach(r => { map[r.pid] = true; });
  return { success: true, favorited: map };
}

// ==================== 关键词订阅 ====================
const MAX_SUBS_PER_USER = 5;       // 每人最多 5 个关键词
const SUB_KEYWORD_MIN = 2;         // 最短 2 字（防订阅单字高频词导致邮件轰炸）
const SUB_KEYWORD_MAX = 30;
const SUB_SCAN_INTERVAL_MS = 2 * 60_000; // 每 2 分钟扫描一次
const SUB_DIGEST_MAX_POSTS = 20;   // 单封摘要最多列 20 条，超出提示
const SUB_DAILY_CAP = 30;          // 每用户每日最多 30 封（防异常）
// 关键词审查：禁止订阅的纯符号/无意义字符（仅含以下字符的关键词一律拒绝）
const SUB_KEYWORD_BANNED_CHARS = /^[。，、；：！？\.\,\;\:\!\?\s\-—_~·…\""\'\(\)（）\[\]【】\{\}<>《》\/\\|`@#\$%\^&\*\+=]+$/;
// 关键词在新帖中的命中率上限：若关键词在最近 500 帖中命中 ≥ 此值，视为超高频词，拒绝订阅
const SUB_KEYWORD_MAX_HIT_RATE = 0.15; // 15% 命中率上限
const SUB_KEYWORD_HIT_SAMPLE = 500;    // 取最近 500 帖作为样本

// 关键词审查：返回 null 表示通过，返回字符串表示拒绝原因
function validateSubscriptionKeyword(keyword) {
  if (!keyword) return "关键词不能为空";
  // 长度检查
  if (keyword.length < SUB_KEYWORD_MIN) return `关键词长度至少 ${SUB_KEYWORD_MIN} 字`;
  if (keyword.length > SUB_KEYWORD_MAX) return `关键词长度至多 ${SUB_KEYWORD_MAX} 字`;
  // 纯符号/标点检查
  if (SUB_KEYWORD_BANNED_CHARS.test(keyword)) return "关键词不能仅为标点符号或空白";
  // 纯数字检查（如 "1"、"123"）—— 此类词命中率极高且无实际意义
  if (/^\d+$/.test(keyword)) return "关键词不能为纯数字";
  // 超高频词检查：统计最近 N 帖的命中率
  try {
    const sample = queryAll("SELECT text FROM holes ORDER BY pid DESC LIMIT ?", [SUB_KEYWORD_HIT_SAMPLE]);
    if (sample.length > 0) {
      const hits = sample.filter(r => (r.text || "").includes(keyword)).length;
      const rate = hits / sample.length;
      if (rate >= SUB_KEYWORD_MAX_HIT_RATE) {
        return `关键词「${keyword}」在最近 ${sample.length} 帖中命中 ${hits} 次（${(rate*100).toFixed(1)}%），过于高频，无法订阅`;
      }
    }
  } catch (e) {
    // 审查失败时不阻塞订阅（降级），仅记录日志
    console.error("[subscribe] 关键词频率审查失败:", e.message);
  }
  return null;
}

function isInviteUser(email) { return email && email.startsWith("invite:"); }

function unsubToken(subId) {
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(`unsub:${subId}`).digest("hex").slice(0, 24);
  return `${subId}.${sig}`;
}

function verifyUnsubToken(token) {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const subId = parseInt(parts[0], 10);
  if (isNaN(subId)) return null;
  const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(`unsub:${subId}`).digest("hex").slice(0, 24);
  if (parts[1] !== expected) return null;
  return subId;
}

// 用户级一键退订（退订该用户全部关键词）
function unsubUserToken(email) {
  const sig = crypto.createHmac("sha256", TOKEN_SECRET).update(`unsuball:${email}`).digest("hex").slice(0, 24);
  return `${Buffer.from(email).toString("base64url")}.${sig}`;
}

function verifyUnsubUserToken(token) {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  let email;
  try { email = Buffer.from(parts[0], "base64url").toString("utf-8"); } catch { return null; }
  if (!email) return null;
  const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(`unsuball:${email}`).digest("hex").slice(0, 24);
  if (parts[1] !== expected) return null;
  return email;
}

function handleSubscribeList(req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) throw new Error("未登录");
  const email = payload.email;
  // LEFT JOIN subscription_sent + holes：统计每个订阅的推送次数 + 平均延迟（帖子发布到邮件发出的秒数）
  const rows = queryAll(
    `SELECT s.id, s.keyword, s.notify_email, s.created_at,
            COUNT(ss.pid) AS push_count,
            AVG(ss.sent_at - h.timestamp) AS avg_delay
     FROM subscriptions s
     LEFT JOIN subscription_sent ss ON ss.sub_id = s.id
     LEFT JOIN holes h ON h.pid = ss.pid
     WHERE s.user_email = ?
     GROUP BY s.id
     ORDER BY s.created_at ASC`,
    [email]
  );
  return { success: true, subscriptions: rows, max: MAX_SUBS_PER_USER, isInvite: isInviteUser(email) };
}

function handleSubscribeAdd(body, req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) throw new Error("未登录");
  const email = payload.email;
  // 邀请码为一次性凭证，不具备订阅推送资格（仅校园邮箱登录用户可订阅）
  if (isInviteUser(email)) {
    throw new Error("订阅推送仅对校园邮箱登录用户开放");
  }
  const keyword = String(body.keyword || "").trim().replace(/[\x00-\x1f\x7f]/g, "");
  // 关键词审查：长度 + 符号 + 数字 + 超高频词检测
  const rejectReason = validateSubscriptionKeyword(keyword);
  if (rejectReason) throw new Error(rejectReason);
  // 收信邮箱：强制使用用户注册邮箱（忽略前端传入的 notifyEmail，防止借订阅向他人邮箱轰炸）
  const notifyEmail = email;
  // 已取消订阅词数量上限（保留变量定义以兼容前端字段）
  const now = Math.floor(Date.now() / 1000);
  try {
    db.prepare("INSERT INTO subscriptions (user_email, notify_email, keyword, created_at) VALUES (?, ?, ?, ?)")
      .run(email, notifyEmail, keyword, now);
  } catch (e) {
    if (String(e.message).includes("UNIQUE")) throw new Error("该关键词已订阅");
    throw e;
  }
  return { success: true, max: MAX_SUBS_PER_USER };
}

function handleSubscribeRemove(body, req) {
  const payload = verifyToken(getCookie(req, "treehole_token"));
  if (!payload) throw new Error("未登录");
  const email = payload.email;
  const id = parseInt(body.id, 10);
  if (!id) throw new Error("无效的订阅 ID");
  db.prepare("DELETE FROM subscriptions WHERE id = ? AND user_email = ?").run(id, email);
  // 清理该订阅的已发送记录（已无意义）
  try { db.prepare("DELETE FROM subscription_sent WHERE sub_id = ?").run(id); } catch (e) {}
  return { success: true };
}

function handleSubscribeUnsubscribe(query) {
  // 公开接口（邮件内一键退订，无需登录）
  const subId = verifyUnsubToken(query.token);
  if (!subId) throw new Error("退订链接无效或已过期");
  const row = queryOne("SELECT user_email, keyword FROM subscriptions WHERE id = ?", [subId]);
  if (!row) return { success: true, already: true };
  db.prepare("DELETE FROM subscriptions WHERE id = ?").run(subId);
  try { db.prepare("DELETE FROM subscription_sent WHERE sub_id = ?").run(subId); } catch (e) {}
  console.log(`[subscribe] 用户 ${row.user_email} 一键退订关键词「${row.keyword}」`);
  return { success: true, keyword: row.keyword };
}

function handleSubscribeUnsubscribeAll(query) {
  // 公开接口（邮件内一键退订全部，无需登录）
  const email = verifyUnsubUserToken(query.token);
  if (!email) throw new Error("退订链接无效或已过期");
  const rows = queryAll("SELECT id, keyword FROM subscriptions WHERE user_email = ?", [email]);
  if (rows.length === 0) return { success: true, already: true };
  const ids = rows.map(r => r.id);
  db.prepare("DELETE FROM subscriptions WHERE user_email = ?").run(email);
  try {
    const placeholders = ids.map(() => "?").join(",");
    db.prepare(`DELETE FROM subscription_sent WHERE sub_id IN (${placeholders})`).run(...ids);
  } catch (e) {}
  console.log(`[subscribe] 用户 ${email} 一键退订全部 ${rows.length} 个关键词`);
  return { success: true, count: rows.length };
}

// 扫描新帖并推送摘要邮件
async function scanAndNotify() {
  if (!db) return;
  try {
    const meta = queryOne("SELECT value FROM sub_meta WHERE key = 'last_scan_pid'");
    let lastPid;
    if (!meta) {
      // 首次启动：水位线设为当前最大 pid，不补推历史
      const maxRow = queryOne("SELECT MAX(pid) as m FROM holes");
      lastPid = (maxRow && maxRow.m) ? maxRow.m : 0;
      db.prepare("INSERT OR REPLACE INTO sub_meta (key, value) VALUES ('last_scan_pid', ?)").run(String(lastPid));
      console.log(`[subscribe] 首次启动，水位线设为 pid=${lastPid}（不补推历史）`);
      return;
    }
    lastPid = parseInt(meta.value, 10) || 0;

    const newPosts = queryAll(
      "SELECT pid, text, timestamp, likenum, reply FROM holes WHERE pid > ? ORDER BY pid ASC",
      [lastPid]
    );
    if (newPosts.length === 0) return;

    const subs = queryAll("SELECT id, user_email, notify_email, keyword FROM subscriptions");
    const maxPid = newPosts[newPosts.length - 1].pid;

    if (subs.length === 0) {
      db.prepare("UPDATE sub_meta SET value = ? WHERE key = 'last_scan_pid'").run(String(maxPid));
      return;
    }

    // 今日每用户发送计数（防异常）
    const dayStart = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);
    const now = Math.floor(Date.now() / 1000);
    const insertSent = db.prepare("INSERT OR IGNORE INTO subscription_sent (sub_id, pid, sent_at) VALUES (?, ?, ?)");

    // user_email -> { notifyEmail, posts: Map(pid -> {post, keywords:[]}) }
    const userMap = new Map();

    for (const post of newPosts) {
      const text = post.text || "";
      for (const sub of subs) {
        if (!sub.keyword) continue;
        if (!text.includes(sub.keyword)) continue;
        // 去重：已推送过的 (sub_id, pid) 跳过
        const already = queryOne("SELECT 1 FROM subscription_sent WHERE sub_id = ? AND pid = ?", [sub.id, post.pid]);
        if (already) continue;
        // 记录为已发送（先记录，防重复推送；罕见 SMTP 失败可能漏推，可接受）
        insertSent.run(sub.id, post.pid, now);
        if (!userMap.has(sub.user_email)) {
          userMap.set(sub.user_email, { notifyEmail: sub.notify_email, posts: new Map(), count: 0 });
        }
        const u = userMap.get(sub.user_email);
        u.count++;
        if (!u.posts.has(post.pid)) {
          u.posts.set(post.pid, { pid: post.pid, text: post.text, timestamp: post.timestamp, likenum: post.likenum, reply: post.reply, keywords: [] });
        }
        u.posts.get(post.pid).keywords.push(sub.keyword);
      }
    }

    // 推进水位线
    db.prepare("UPDATE sub_meta SET value = ? WHERE key = 'last_scan_pid'").run(String(maxPid));

    if (userMap.size === 0) return;

    // 每用户发送一封摘要
    for (const [userEmail, data] of userMap) {
      // 每日上限检查
      const sentToday = queryOne(
        "SELECT COUNT(*) as c FROM subscription_sent WHERE sub_id IN (SELECT id FROM subscriptions WHERE user_email = ?) AND sent_at >= ?",
        [userEmail, dayStart]
      );
      const todayCount = sentToday ? sentToday.c : 0;
      if (todayCount > SUB_DAILY_CAP * SUB_DIGEST_MAX_POSTS) {
        console.log(`[subscribe] 用户 ${userEmail} 今日已达上限，跳过推送`);
        continue;
      }
      const posts = Array.from(data.posts.values());
      if (posts.length === 0) continue;
      try {
        await sendSubscriptionDigest(data.notifyEmail, userEmail, posts);
        console.log(`[subscribe] 已向 ${data.notifyEmail} 推送 ${posts.length} 条匹配帖（用户 ${userEmail}）`);
      } catch (e) {
        console.error(`[subscribe] 推送失败 ${data.notifyEmail}: ${e.message}`);
      }
    }
  } catch (e) {
    console.error(`[subscribe] 扫描异常: ${e.message}`);
  }
}

async function sendSubscriptionDigest(toEmail, userEmail, posts) {
  const overflow = posts.length > SUB_DIGEST_MAX_POSTS;
  const showPosts = posts.slice(0, SUB_DIGEST_MAX_POSTS);
  // 汇总本次命中的所有关键词，用于邮件标题
  const allKws = [...new Set(posts.flatMap(p => p.keywords || []))].slice(0, 3);
  const kwLabel = allKws.length ? allKws.map(k => `「${k}」`).join("") : "";
  const items = showPosts.map(p => {
    const time = p.timestamp ? new Date(p.timestamp * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
    const summary = (p.text || "").slice(0, 120).replace(/\s+/g, " ");
    const kws = [...new Set(p.keywords)].map(k => `<span style="display:inline-block;background:#FFF0F0;color:#B87878;padding:1px 8px;border-radius:10px;font-size:11px;margin-right:4px;">${esc(k)}</span>`).join("");
    return `<tr>
      <td style="padding:10px 0;border-bottom:1px solid #E8E8ED;">
        <div style="margin-bottom:4px;">${kws}</div>
        <div style="color:#1D1D1F;font-size:13px;line-height:1.6;">${esc(summary)}${p.text && p.text.length > 120 ? "…" : ""}</div>
        <div style="color:#86868B;font-size:11px;margin-top:4px;">#${p.pid} · ${esc(time)} · ♥ ${p.likenum || 0} · 💬 ${p.reply || 0}</div>
      </td>
    </tr>`;
  }).join("");
  const more = overflow ? `<p style="color:#86868B;font-size:12px;text-align:center;margin-top:12px;">还有 ${posts.length - SUB_DIGEST_MAX_POSTS} 条匹配，请前往网站查看</p>` : "";
  // 页脚链接：仅当配置了 PUBLIC_BASE_URL 时生成可点击链接
  const siteLink = PUBLIC_BASE_URL
    ? `<a href="${PUBLIC_BASE_URL}/" style="color:#86868B;">前往 AutoTreehole</a>`
    : `<span style="color:#86868B;">前往 AutoTreehole</span>`;
  const unsubLink = PUBLIC_BASE_URL
    ? `<a href="${PUBLIC_BASE_URL}/api/subscribe/unsubscribe-all?token=${unsubUserToken(userEmail)}" style="color:#86868B;">一键退订全部</a>`
    : `<span style="color:#86868B;">在网站订阅页可退订</span>`;
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;background:#F5F5F7;border-radius:12px;">
    <h2 style="color:#1D1D1F;font-size:18px;font-weight:600;margin-bottom:6px;">关键词订阅推送</h2>
    <p style="color:#86868B;font-size:12px;margin-bottom:20px;">发现 ${posts.length} 条匹配你订阅关键词的新帖</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;padding:4px 20px;">
      ${items}
    </table>
    ${more}
    <p style="color:#86868B;font-size:11px;margin-top:20px;text-align:center;">
      ${siteLink}
      &nbsp;·&nbsp;
      ${unsubLink}
    </p>
  </div>`;
  await sendPushEmail({
    from: MAIL_FROM,
    to: toEmail,
    subject: `关键词订阅 ${kwLabel}· ${posts.length} 条新帖匹配`,
    html,
  }, 'keyword');
}


// ==================== 数据后台统计 API ====================
function handleAdminStats() {
  const totalUsers = queryOne("SELECT COUNT(*) as c FROM users").c;
  const todayStart = new Date().setHours(0, 0, 0, 0) / 1000;
  const newToday = queryOne("SELECT COUNT(*) as c FROM users WHERE verified_at >= ?", [todayStart]).c;
  const activeToday = queryOne("SELECT COUNT(*) as c FROM users WHERE last_visit >= ?", [todayStart]).c;
  const totalViews = queryOne("SELECT COUNT(*) as c FROM post_views").c;
  const viewsToday = queryOne("SELECT COUNT(*) as c FROM post_views WHERE viewed_at >= ?", [todayStart]).c;

  // 用户增长曲线（按天累计）
  const growth = queryAll(
    `SELECT date(verified_at, 'unixepoch', 'localtime') as day, COUNT(*) as new_users
     FROM users GROUP BY day ORDER BY day ASC`
  );
  let cumulative = 0;
  const growthSeries = growth.map(g => {
    cumulative += g.new_users;
    return { day: g.day, new_users: g.new_users, cumulative };
  });

  // 日活跃用户（近 30 天）
  const dau = queryAll(
    `SELECT date(last_visit, 'unixepoch', 'localtime') as day, COUNT(DISTINCT email) as active
     FROM users WHERE last_visit >= ?
     GROUP BY day ORDER BY day ASC`,
    [Math.floor(Date.now() / 1000) - 30 * 86400]
  );

  // 热门帖子（浏览量 Top 20）
  const topPosts = queryAll(
    `SELECT pv.pid, COUNT(*) as views, h.text
     FROM post_views pv LEFT JOIN holes h ON h.pid = pv.pid
     GROUP BY pv.pid ORDER BY views DESC LIMIT 20`
  );

  // 最近注册用户（含浏览帖子数）
  const recentUsers = queryAll(
    `SELECT u.email, u.verified_at, u.last_visit, u.visit_count, u.total_duration,
       (SELECT COUNT(*) FROM post_views WHERE user_email = u.email) as view_count
     FROM users u ORDER BY u.verified_at DESC LIMIT 50`
  );

  // 浏览量趋势（近 30 天）
  const viewsTrend = queryAll(
    `SELECT date(viewed_at, 'unixepoch', 'localtime') as day, COUNT(*) as views
     FROM post_views WHERE viewed_at >= ?
     GROUP BY day ORDER BY day ASC`,
    [Math.floor(Date.now() / 1000) - 30 * 86400]
  );

  // 邀请码统计
  const totalInviteCodes = queryOne("SELECT COUNT(*) as c FROM invite_codes").c;
  const usedInviteCodes = queryOne("SELECT COUNT(*) as c FROM invite_codes WHERE used_at IS NOT NULL").c;
  const inviteUsers = queryAll(
    `SELECT email, verified_at, last_visit, visit_count, total_duration
     FROM users WHERE email LIKE 'invite:%' ORDER BY verified_at DESC LIMIT 50`
  );

  // AI 报告统计
  const totalReports = queryOne("SELECT COUNT(*) as c FROM report_logs").c;
  const successReports = queryOne("SELECT COUNT(*) as c FROM report_logs WHERE success = 1").c;
  const reportsToday = queryOne("SELECT COUNT(*) as c FROM report_logs WHERE created_at >= ?", [todayStart]).c;
  // 按 provider 统计
  const reportsByProvider = queryAll(
    `SELECT provider, COUNT(*) as count, SUM(success) as success_count
     FROM report_logs GROUP BY provider ORDER BY count DESC`
  );
  // 按 mode 统计
  const reportsByMode = queryAll(
    `SELECT mode, COUNT(*) as count, SUM(success) as success_count
     FROM report_logs GROUP BY mode ORDER BY count DESC`
  );
  // 近 30 天报告趋势
  const reportsTrend = queryAll(
    `SELECT date(created_at, 'unixepoch', 'localtime') as day, COUNT(*) as total, SUM(success) as success
     FROM report_logs WHERE created_at >= ?
     GROUP BY day ORDER BY day ASC`,
    [Math.floor(Date.now() / 1000) - 30 * 86400]
  );
  // 最近 50 条报告记录
  const recentReports = queryAll(
    `SELECT ip, provider, mode, success, err_msg, created_at
     FROM report_logs ORDER BY created_at DESC LIMIT 50`
  );

  // 收藏统计
  const totalFavorites = queryOne("SELECT COUNT(*) as c FROM favorites").c;
  const favoriteUsers = queryOne("SELECT COUNT(DISTINCT user_email) as c FROM favorites").c;
  // 收藏数 Top 帖子
  const topFavoritedPosts = queryAll(
    `SELECT f.pid, COUNT(*) as fav_count, h.text
     FROM favorites f LEFT JOIN holes h ON h.pid = f.pid
     GROUP BY f.pid ORDER BY fav_count DESC LIMIT 20`
  );
  // 收藏活跃用户 Top 10
  const topFavoritingUsers = queryAll(
    `SELECT user_email, COUNT(*) as fav_count
     FROM favorites GROUP BY user_email ORDER BY fav_count DESC LIMIT 10`
  );
  // 近 30 天收藏趋势
  const favoritesTrend = queryAll(
    `SELECT date(created_at, 'unixepoch', 'localtime') as day, COUNT(*) as favs
     FROM favorites WHERE created_at >= ?
     GROUP BY day ORDER BY day ASC`,
    [Math.floor(Date.now() / 1000) - 30 * 86400]
  );

  // 订阅统计
  const totalSubs = queryOne("SELECT COUNT(*) as c FROM subscriptions").c;
  const subUsers = queryOne("SELECT COUNT(DISTINCT user_email) as c FROM subscriptions").c;
  const topKeywords = queryAll(
    `SELECT keyword, COUNT(*) as cnt FROM subscriptions GROUP BY keyword ORDER BY cnt DESC LIMIT 20`
  );
  // 按用户聚合：每个用户订阅了哪些关键词（用于数据后台展示）
  const subByUserRows = queryAll(
    `SELECT user_email, notify_email, COUNT(*) as cnt, MAX(created_at) as latest
     FROM subscriptions GROUP BY user_email ORDER BY latest DESC LIMIT 500`
  );
  const subKeywordsByUser = queryAll(
    `SELECT user_email, keyword FROM subscriptions ORDER BY created_at ASC`
  );
  const kwMap = new Map();
  for (const r of subKeywordsByUser) {
    if (!kwMap.has(r.user_email)) kwMap.set(r.user_email, []);
    kwMap.get(r.user_email).push(r.keyword);
  }
  const subsByUser = subByUserRows.map(r => ({
    email: r.user_email,
    notifyEmail: r.notify_email,
    count: r.cnt,
    latest: r.latest,
    keywords: kwMap.get(r.user_email) || [],
  }));
  const totalSubSent = queryOne("SELECT COUNT(*) as c FROM subscription_sent").c;
  const subSentToday = queryOne(
    "SELECT COUNT(*) as c FROM subscription_sent WHERE sent_at >= ?",
    [Math.floor(new Date().setHours(0, 0, 0, 0) / 1000)]
  ).c;

  // 安全告警统计
  const totalAlerts = queryOne("SELECT COUNT(*) as c FROM alert_logs").c;
  const alertsToday = queryOne("SELECT COUNT(*) as c FROM alert_logs WHERE created_at >= ?", [todayStart]).c;
  const alertsNotified = queryOne("SELECT COUNT(*) as c FROM alert_logs WHERE notified = 1").c;
  // 按类型统计
  const alertsByType = queryAll(
    `SELECT type, COUNT(*) as count, SUM(notified) as notified_count
     FROM alert_logs GROUP BY type ORDER BY count DESC`
  );
  // 按级别统计
  const alertsByLevel = queryAll(
    `SELECT level, COUNT(*) as count
     FROM alert_logs GROUP BY level ORDER BY count DESC`
  );
  // 近 30 天告警趋势
  const alertsTrend = queryAll(
    `SELECT date(created_at, 'unixepoch', 'localtime') as day, COUNT(*) as total
     FROM alert_logs WHERE created_at >= ?
     GROUP BY day ORDER BY day ASC`,
    [Math.floor(Date.now() / 1000) - 30 * 86400]
  );
  // 最近 100 条告警记录
  const recentAlerts = queryAll(
    `SELECT id, level, type, subject, detail, ip, notified, created_at
     FROM alert_logs ORDER BY created_at DESC LIMIT 100`
  );

  // 用户画像：按年级（校园邮箱前两位数字）分组 + 邀请码用户占比
  // 邮箱格式如 24xxx@stu.pku.edu.cn → 24 级；invite:XXXXXX → 邀请码用户
  const portraitRows = queryAll(
    `SELECT
       CASE
         WHEN email LIKE 'invite:%' THEN 'invite'
         WHEN substr(email,1,2) GLOB '[0-9][0-9]' THEN substr(email,1,2)
         ELSE 'other'
       END as grade,
       COUNT(*) as count
     FROM users GROUP BY grade ORDER BY grade ASC`
  );

  // 作者信箱留言统计
  const totalMessages = queryOne("SELECT COUNT(*) as c FROM messages").c;
  const messagesToday = queryOne("SELECT COUNT(*) as c FROM messages WHERE created_at >= ?", [todayStart]).c;
  const recentMessages = queryAll(
    `SELECT id, user_email, source, contact, content, ip, created_at
     FROM messages ORDER BY created_at DESC LIMIT 100`
  );

  return {
    overview: { totalUsers, newToday, activeToday, totalViews, viewsToday },
    growth: growthSeries,
    dau,
    topPosts,
    recentUsers,
    viewsTrend,
    invite: {
      total: totalInviteCodes,
      used: usedInviteCodes,
      available: totalInviteCodes - usedInviteCodes,
      users: inviteUsers,
    },
    reports: {
      total: totalReports,
      success: successReports,
      fail: totalReports - successReports,
      today: reportsToday,
      byProvider: reportsByProvider.map(r => ({
        provider: r.provider || 'unknown',
        count: r.count,
        success: r.success_count || 0,
        fail: r.count - (r.success_count || 0),
      })),
      byMode: reportsByMode.map(r => ({
        mode: r.mode || 'unknown',
        count: r.count,
        success: r.success_count || 0,
        fail: r.count - (r.success_count || 0),
      })),
      trend: reportsTrend.map(r => ({
        day: r.day,
        total: r.total,
        success: r.success || 0,
        fail: r.total - (r.success || 0),
      })),
      recent: recentReports.map(r => ({
        ip: r.ip,
        provider: r.provider,
        mode: r.mode,
        success: !!r.success,
        errMsg: r.err_msg,
        createdAt: r.created_at,
      })),
    },
    favorites: {
      total: totalFavorites,
      users: favoriteUsers,
      topPosts: topFavoritedPosts.map(p => ({
        pid: p.pid,
        favCount: p.fav_count,
        text: p.text,
      })),
      topUsers: topFavoritingUsers.map(u => ({
        email: u.user_email,
        favCount: u.fav_count,
      })),
      trend: favoritesTrend.map(t => ({
        day: t.day,
        favs: t.favs,
      })),
    },
    subscriptions: {
      total: totalSubs,
      users: subUsers,
      sentTotal: totalSubSent,
      sentToday: subSentToday,
      topKeywords: topKeywords.map(k => ({ keyword: k.keyword, count: k.cnt })),
      byUser: subsByUser,
    },
    alerts: {
      total: totalAlerts,
      today: alertsToday,
      notified: alertsNotified,
      byType: alertsByType.map(t => ({ type: t.type, count: t.count, notified: t.notified_count || 0 })),
      byLevel: alertsByLevel.map(l => ({ level: l.level, count: l.count })),
      trend: alertsTrend.map(t => ({ day: t.day, total: t.total })),
      recent: recentAlerts.map(a => ({
        id: a.id,
        level: a.level,
        type: a.type,
        subject: a.subject,
        detail: a.detail,
        ip: a.ip,
        notified: !!a.notified,
        createdAt: a.created_at,
      })),
    },
    userPortrait: portraitRows.map(p => ({ grade: p.grade, count: p.count })),
    messages: {
      total: totalMessages,
      today: messagesToday,
      recent: recentMessages.map(m => ({
        id: m.id,
        userEmail: m.user_email,
        source: m.source,
        contact: m.contact,
        content: m.content,
        ip: m.ip,
        createdAt: m.created_at,
      })),
    },
  };
}

// ==================== 用户管理（admin） ====================

/** 用户列表（带搜索，分页） */
function handleAdminUsers(query) {
  const search = (query.search || "").trim();
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const pageSize = Math.min(parseInt(query.pageSize, 10) || 50, 200);
  const offset = (page - 1) * pageSize;
  // 排序白名单：默认按最后访问时间倒序（活跃度优先）
  const SORT_MAP = {
    last_visit: 'last_visit DESC',
    view_count: '(SELECT COUNT(*) FROM post_views WHERE user_email = users.email) DESC',
    visit_count: 'visit_count DESC',
    verified_at: 'verified_at DESC',
    total_duration: 'total_duration DESC',
  };
  const sortBy = SORT_MAP[query.sortBy] ? query.sortBy : 'last_visit';
  let where = "";
  const params = [];
  if (search) {
    where = "WHERE email LIKE ?";
    params.push(`%${search}%`);
  }
  const total = queryOne(`SELECT COUNT(*) as c FROM users ${where}`, params).c;
  const users = queryAll(
    `SELECT email, verified_at, last_visit, visit_count, total_duration, pledged, banned, banned_at
     FROM users ${where}
     ORDER BY ${SORT_MAP[sortBy]} LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  // 批量查每用户的收藏数 + 订阅数 + 浏览帖子数
  const emails = users.map(u => u.email);
  let favMap = {}, subMap = {}, viewMap = {};
  if (emails.length) {
    const placeholders = emails.map(() => "?").join(",");
    queryAll(`SELECT user_email, COUNT(*) as c FROM favorites WHERE user_email IN (${placeholders}) GROUP BY user_email`, emails)
      .forEach(r => { favMap[r.user_email] = r.c; });
    queryAll(`SELECT user_email, COUNT(*) as c FROM subscriptions WHERE user_email IN (${placeholders}) GROUP BY user_email`, emails)
      .forEach(r => { subMap[r.user_email] = r.c; });
    queryAll(`SELECT user_email, COUNT(*) as c FROM post_views WHERE user_email IN (${placeholders}) GROUP BY user_email`, emails)
      .forEach(r => { viewMap[r.user_email] = r.c; });
  }
  return {
    total,
    page,
    pageSize,
    sortBy,
    users: users.map(u => ({
      email: u.email,
      verifiedAt: u.verified_at,
      lastVisit: u.last_visit,
      visitCount: u.visit_count || 0,
      viewCount: viewMap[u.email] || 0,
      totalDuration: u.total_duration || 0,
      pledged: !!u.pledged,
      banned: !!u.banned,
      bannedAt: u.banned_at,
      favCount: favMap[u.email] || 0,
      subCount: subMap[u.email] || 0,
    })),
  };
}

/** 单用户活动详情 */
function handleAdminUserDetail(query) {
  const email = (query.email || "").trim();
  if (!email) throw new Error("缺少 email 参数");
  const user = queryOne(
    "SELECT email, verified_at, last_visit, visit_count, total_duration, pledged, banned, banned_at FROM users WHERE email = ?",
    [email]
  );
  if (!user) throw new Error("用户不存在");

  // 收藏列表（最近 100 条）
  const favorites = queryAll(
    `SELECT f.pid, h.text, h.likenum, h.reply
     FROM favorites f LEFT JOIN holes h ON h.pid = f.pid
     WHERE f.user_email = ? ORDER BY f.id DESC LIMIT 100`,
    [email]
  ).map(f => ({ pid: f.pid, text: f.text, likenum: f.likenum, reply: f.reply }));

  // 订阅关键词
  const subscriptions = queryAll(
    "SELECT keyword, notify_email, created_at FROM subscriptions WHERE user_email = ? ORDER BY created_at DESC",
    [email]
  ).map(s => ({ keyword: s.keyword, notifyEmail: s.notify_email, createdAt: s.created_at }));

  // 浏览历史（最近 100 条）
  const views = queryAll(
    `SELECT pv.pid, h.text, pv.viewed_at, pv.duration
     FROM post_views pv LEFT JOIN holes h ON h.pid = pv.pid
     WHERE pv.user_email = ? ORDER BY pv.viewed_at DESC LIMIT 100`,
    [email]
  ).map(v => ({ pid: v.pid, text: v.text, viewedAt: v.viewed_at, duration: v.duration }));

  // 访问日志（最近 30 条）
  const visits = queryAll(
    "SELECT ip, entered_at, last_active FROM visit_logs WHERE user_email = ? ORDER BY entered_at DESC LIMIT 30",
    [email]
  ).map(v => ({ ip: v.ip, enteredAt: v.entered_at, lastActive: v.last_active }));

  // AI 报告调用记录（通过 IP 关联，最近 50 条）
  const userIps = visits.map(v => v.ip).filter(Boolean);
  let reports = [];
  if (userIps.length) {
    const uniqueIps = [...new Set(userIps)].slice(0, 20);
    const ipPlaceholders = uniqueIps.map(() => "?").join(",");
    reports = queryAll(
      `SELECT ip, provider, mode, success, err_msg, created_at FROM report_logs
       WHERE ip IN (${ipPlaceholders}) ORDER BY created_at DESC LIMIT 50`,
      uniqueIps
    ).map(r => ({ ip: r.ip, provider: r.provider, mode: r.mode, success: !!r.success, errMsg: r.err_msg, createdAt: r.created_at }));
  }

  // Agent Token 列表
  const tokens = queryAll(
    "SELECT label, last_used_at, call_count, created_at, revoked_at FROM agent_tokens WHERE user_email = ? ORDER BY created_at DESC",
    [email]
  ).map(t => ({ label: t.label, lastUsedAt: t.last_used_at, callCount: t.call_count, createdAt: t.created_at, revokedAt: t.revoked_at }));

  return {
    user: {
      email: user.email,
      verifiedAt: user.verified_at,
      lastVisit: user.last_visit,
      visitCount: user.visit_count || 0,
      totalDuration: user.total_duration || 0,
      pledged: !!user.pledged,
      banned: !!user.banned,
      bannedAt: user.banned_at,
    },
    favorites,
    subscriptions,
    views,
    visits,
    reports,
    tokens,
  };
}

/** 封禁用户：同步撤销该用户的一切"对外能力"，避免封了人但他的 Token/订阅还能继续跑 */
function handleAdminUserBan(body) {
  const email = (body.email || "").trim();
  if (!email) throw new Error("缺少 email 参数");
  const user = queryOne("SELECT email FROM users WHERE email = ?", [email]);
  if (!user) throw new Error("用户不存在");
  const now = Math.floor(Date.now() / 1000);
  // 1) 标记封禁：登录态立即失效（requireAuth 会拒绝）
  db.prepare("UPDATE users SET banned = 1, banned_at = ? WHERE email = ?").run(now, email);
  // 2) 撤销该用户所有 Agent Token（authAgent 会因 revoked_at>0 / isUserBanned 双重拒绝）
  db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE user_email = ? AND revoked_at = 0").run(now, email);
  // 3) 删除该用户所有关键词订阅（不再产生新的命中推送邮件）
  db.prepare("DELETE FROM subscriptions WHERE user_email = ?").run(email);
  // 4) 取消该用户的树洞周报邮件订阅
  db.prepare("DELETE FROM weekly_report_subscriptions WHERE user_email = ?").run(email);
  console.log(`[admin] 封禁用户(含级联撤销): ${email}`);
  alertAdmin("warn", "suspicious", "用户被封禁", `邮箱: ${email}\n已同步撤销：Agent Token / 关键词订阅 / 周报订阅`, "");
  return { success: true };
}

/** 解封用户 */
function handleAdminUserUnban(body) {
  const email = (body.email || "").trim();
  if (!email) throw new Error("缺少 email 参数");
  db.prepare("UPDATE users SET banned = 0, banned_at = NULL WHERE email = ?").run(email);
  console.log(`[admin] 解封用户: ${email}`);
  return { success: true };
}

// ==================== 主服务 ====================
const server = http.createServer(async (req, res) => {
  // CORS 预检
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
    });
    res.end();
    return;
  }

  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;
  const query = parsed.query;
  const ip = getClientIp(req);
  // route 提到 try 外定义，使 catch 块的告警埋点也能访问（避免 ReferenceError）
  const route = pathname.startsWith("/api/") ? pathname.slice(5) : "";

  try {
    // 健康检查
    if (pathname === "/" || pathname === "/health") {
      sendJson(res, 200, { status: "ok", time: new Date().toISOString() });
      return;
    }

    if (!pathname.startsWith("/api/")) {
      sendError(res, 404, "Not Found");
      return;
    }

    // 服务状态（含 token 剩余天数，用于前端提示；需登录防泄露服务器内部状态）
    // 内部隐藏入口 /findus/ 的访客密钥也可访问（前端需展示一致的 UI）
    if (route === "status") {
      await ensureDb();
      if (!requireAuthOrGuest(req)) { sendError(res, 401, "请先登录"); return; }
      const days = tokenDaysLeft(PKU_TOKEN);
      sendJson(res, 200, {
        status: "ok",
        token_days_left: days !== null ? Math.round(days * 10) / 10 : null,
        token_warning: days !== null && days <= 7,
      });
      return;
    }

    // 报告接口
    if (route === "report") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!requireAuth(req)) { sendError(res, 401, "请先登录"); return; }
      if (!rateLimit(ip, true)) { alertAdmin("warn", "rate_limit", "AI 报告接口触发频率限制", `路由: /api/report`, ip); sendError(res, 429, "请求过于频繁。限制：每 IP 每分钟 5 次、每天 30 次；全局每天 500 次"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        sendJson(res, 200, await handleReport(body, ip));
      } catch (e) {
        // QUOTA 错误：模型限额/繁忙，返回友好提示 + code 标记供前端识别
        if (e && e.code === "QUOTA") {
          sendJson(res, 503, { error: e.message, code: "QUOTA" });
        } else {
          sendError(res, 500, e.message);
        }
      }
      return;
    }

    // 报告预处理（前端直连模式：只返回 prompt，不调用 LLM，网友 Key 不经过服务器）
    if (route === "report/prepare") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!requireAuth(req)) { sendError(res, 401, "请先登录"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁，每 IP 每分钟限 30 次"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      sendJson(res, 200, handleReportPrepare(body));
      return;
    }

    // 报告后处理（前端直连模式：对 LLM 原始输出做链接化 + 附录，不涉及 Key）
    if (route === "report/enrich") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!requireAuth(req)) { sendError(res, 401, "请先登录"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁，每 IP 每分钟限 30 次"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      sendJson(res, 200, handleReportEnrich(body));
      return;
    }

    // 单帖 AI 总结（服务器代理模式：用站长或用户配置的 Key 调用 LLM）
    if (route === "summarize") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!requireAuth(req)) { sendError(res, 401, "请先登录"); return; }
      if (!rateLimit(ip, true)) { alertAdmin("warn", "rate_limit", "AI 总结接口触发频率限制", `路由: /api/summarize`, ip); sendError(res, 429, "请求过于频繁。限制：每 IP 每分钟 5 次、每天 30 次；全局每天 500 次"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        sendJson(res, 200, await handleSummary(body, ip));
      } catch (e) {
        if (e && e.code === "QUOTA") {
          sendJson(res, 503, { error: e.message, code: "QUOTA" });
        } else {
          sendError(res, 500, e.message);
        }
      }
      return;
    }

    // 单帖总结预处理（前端直连模式：只返回 prompt，不调用 LLM，网友 Key 不经过服务器）
    if (route === "summarize/prepare") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!requireAuth(req)) { sendError(res, 401, "请先登录"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁，每 IP 每分钟限 30 次"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      sendJson(res, 200, handleSummaryPrepare(body));
      return;
    }

    // 树洞周报（每周一自动生成，所有用户可读，只读缓存）
    if (route === "report/weekly") {
      if (req.method !== "GET") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!requireAuthOrGuest(req)) { sendError(res, 401, "请先登录"); return; }
      if (!rateLimit(ip, false, isGuestEntry(req))) { sendError(res, 429, "请求过于频繁"); return; }
      sendJson(res, 200, handleWeeklyReport(query));
      return;
    }

    // 树洞周报邮件订阅状态（未登录也可查询，用于前端展示按钮状态）
    if (route === "weekly-report/status") {
      if (req.method !== "GET") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!rateLimit(ip, false, isGuestEntry(req))) { sendError(res, 429, "请求过于频繁"); return; }
      sendJson(res, 200, handleWeeklyReportSubStatus(req));
      return;
    }
    if (route === "weekly-report/subscribe") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!requireAuth(req)) { sendError(res, 401, "请先登录"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      try {
        sendJson(res, 200, handleWeeklyReportSubscribe(req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "weekly-report/unsubscribe") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      if (!requireAuth(req)) { sendError(res, 401, "请先登录"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      try {
        sendJson(res, 200, handleWeeklyReportUnsubscribe(req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }

    // 认证接口（不需要令牌即可访问）
    if (route === "auth/sendCode") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      // 仅拦截新用户（users 表中不存在的邮箱）；老用户仍可正常登录。
      // 这里只预读 email 域做判定，必须在 readBody 之前；因此此处仅做最早期拦截，
      // 详细逻辑在 handleAuthSendCode 内执行（读 body 之后）。
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        const result = handleAuthSendCode(body, ip);
        sendJson(res, 200, result);
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "auth/verify") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        const result = handleAuthVerify(body, ip);
        // 设置 HttpOnly Cookie（动态 Secure + 兜底可见 cookie）
        setAuthCookies(res, result.token, req);
        sendJson(res, 200, result);
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "auth/check") {
      await ensureDb();
      sendJson(res, 200, handleAuthCheck(req));
      return;
    }
    if (route === "auth/pledge") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      try {
        sendJson(res, 200, handleAuthPledge(req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "auth/logout") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      // 清除 HttpOnly Cookie（+ 兜底可见 cookie），使前端令牌立即失效
      clearAuthCookies(res, req);
      sendJson(res, 200, { success: true });
      return;
    }
    if (route === "auth/invite") {
      // 2026-08-28 改造：邀请码登录通道完全关闭（仅保留注册时的写死邀请码）
      sendError(res, 404, "邀请码登录已关闭，请使用校园邮箱注册");
      return;
    }
    if (route === "auth/login") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        const result = handleAuthLogin(body, req);
        if (result.token) {
          setAuthCookies(res, result.token, req);
        }
        sendJson(res, 200, result);
      } catch (e) {
        // 锁定返回 429，其余 400
        const code = e.message && e.message.includes("过于频繁") ? 429 : 400;
        sendError(res, code, e.message);
      }
      return;
    }
    if (route === "auth/register") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        const result = handleAuthRegister(body, ip);
        // 注册成功自动登录
        setAuthCookies(res, result.token, req);
        sendJson(res, 200, result);
      } catch (e) {
        // 邀请码错误不抛 4xx 误导，统一 400
        sendError(res, 400, e.message);
      }
      return;
    }
    if (route === "auth/set-password") {
      // 兼容老路径（2026-08-28 后已废弃，前端不再调用，但保留路由避免外部脚本 404）
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        const result = handleAuthSetPassword(body, ip);
        if (result.token) {
          setAuthCookies(res, result.token, req);
        }
        sendJson(res, 200, result);
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "auth/need-set-password") {
      if (req.method !== "GET") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      try {
        const url = new URL(req.url, "http://localhost");
        const email = url.searchParams.get("email") || "";
        sendJson(res, 200, handleAuthNeedSetPassword(req, email));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "auth/me") {
      if (req.method !== "GET") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      try {
        sendJson(res, 200, handleAuthMe(req));
      } catch (e) { sendError(res, 401, e.message); }
      return;
    }
    if (route === "message") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, await handleMessage(body, req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "public/message") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, await handlePublicMessage(body, req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }

    // ==================== Agent 接入 ====================
    // Token 管理（Cookie 鉴权，需登录）
    if (route === "agent/token/list") {
      await ensureDb();
      const email = requireAuth(req);
      if (!email) { sendError(res, 401, "请先登录"); return; }
      sendJson(res, 200, handleAgentTokenList(email));
      return;
    }
    if (route === "agent/token/create") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      const email = requireAuth(req);
      if (!email) { sendError(res, 401, "请先登录"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        sendJson(res, 200, handleAgentTokenCreate(email, body.label));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "agent/token/revoke") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      await ensureDb();
      const email = requireAuth(req);
      if (!email) { sendError(res, 401, "请先登录"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        sendJson(res, 200, handleAgentTokenRevoke(email, parseInt(body.id, 10)));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }

    // Agent 只读查询接口（Bearer Token 鉴权，独立限流）
    if (route.startsWith("agent/") && !route.startsWith("agent/token/")) {
      await ensureDb();
      const auth = authAgent(req);
      if (!auth) { agentError(res, 401, "invalid_token", "Token 无效或已撤销"); return; }
      if (!agentRateLimit(auth.tokenHash)) {
        alertAdmin("warn", "rate_limit", "Agent 接口触发频率限制", `用户: ${auth.email}\n路由: /api/${route}`, ip);
        agentError(res, 429, "rate_limited", "请求过于频繁，请稍后再试");
        return;
      }
      try {
        const server_time = Math.floor(Date.now() / 1000);
        if (route === "agent/latest") {
          const limit = Math.min(Math.max(parseInt(query.limit, 10) || 15, 1), AGENT_LIST_LIMIT);
          agentJson(res, 200, { ok: true, server_time, data: { posts: agentLatest(limit) } });
          return;
        }
        if (route === "agent/hot") {
          const days = Math.min(Math.max(parseInt(query.days, 10) || 7, 1), 14);
          const limit = Math.min(Math.max(parseInt(query.limit, 10) || 15, 1), AGENT_LIST_LIMIT);
          agentJson(res, 200, { ok: true, server_time, data: { posts: agentHot(days, limit) } });
          return;
        }
        if (route === "agent/search") {
          const keyword = (query.keyword || "").toString().replace(/[\x00-\x1f\x7f]/g, "").trim();
          if (!keyword) { agentError(res, 400, "bad_request", "keyword 不能为空"); return; }
          if (keyword.length > MAX_KEYWORD_LEN) { agentError(res, 400, "bad_request", `关键词最长 ${MAX_KEYWORD_LEN} 字`); return; }
          const limit = Math.min(Math.max(parseInt(query.limit, 10) || 15, 1), AGENT_LIST_LIMIT);
          agentJson(res, 200, { ok: true, server_time, data: { posts: agentSearch(keyword, limit) } });
          return;
        }
        if (route.startsWith("agent/post/")) {
          const pid = parseInt(route.split("/")[2], 10);
          if (!pid) { agentError(res, 400, "bad_request", "pid 无效"); return; }
          const result = agentPost(pid);
          if (!result) { agentError(res, 404, "not_found", "帖子不存在"); return; }
          agentJson(res, 200, { ok: true, server_time, data: result });
          return;
        }
        if (route === "agent/weekly") {
          agentJson(res, 200, { ok: true, server_time, data: { reports: agentWeeklyList() } });
          return;
        }
        if (route.startsWith("agent/weekly/")) {
          const ws = parseInt(route.split("/")[2], 10);
          if (!ws) { agentError(res, 400, "bad_request", "week_start 无效"); return; }
          const row = agentWeeklyOne(ws);
          if (!row) { agentError(res, 404, "not_found", "周报不存在"); return; }
          agentJson(res, 200, { ok: true, server_time, data: row });
          return;
        }
        if (route === "agent/digest") {
          // since 支持时间戳(秒)或天数(<=365)
          let sinceTs = null;
          if (query.since) {
            const s = parseFloat(query.since);
            sinceTs = s <= 365 ? Math.floor(Date.now() / 1000) - s * 86400 : Math.floor(s);
          }
          agentJson(res, 200, { ok: true, data: agentDigest(sinceTs) });
          return;
        }
        agentError(res, 404, "not_found", `未知 Agent 路由: /api/${route}`);
        return;
      } catch (e) {
        alertAdmin("error", "server_error", `Agent 接口错误: ${e.message.slice(0, 80)}`, `路由: /api/${route}\n堆栈: ${e.stack || e.message}`, ip);
        agentError(res, 500, "server_error", e.message);
        return;
      }
    }

    // 数据上报接口（需要令牌 + 限流，防止刷量操纵榜单）
    if (route === "track/view") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      sendJson(res, 200, handleTrackView(body, req));
      return;
    }
    if (route === "track/duration") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      sendJson(res, 200, handleTrackDuration(body, req));
      return;
    }
    if (route === "track/heartbeat") {
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      await ensureDb();
      sendJson(res, 200, handleTrackHeartbeat(req));
      return;
    }
    // 帖子收藏：toggle / list / status
    if (route === "favorite/toggle") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, handleFavoriteToggle(body, req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "favorite/list") {
      await ensureDb();
      try {
        sendJson(res, 200, handleFavoriteList(req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "favorite/status") {
      const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : query;
      await ensureDb();
      try {
        sendJson(res, 200, handleFavoriteStatus(body.pids, req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    // 关键词订阅：list / add / remove（需登录）
    if (route === "subscribe/list") {
      await ensureDb();
      try {
        sendJson(res, 200, handleSubscribeList(req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "subscribe/add") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, handleSubscribeAdd(body, req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "subscribe/remove") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, handleSubscribeRemove(body, req));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    // 邮件内一键退订（公开接口，返回 HTML 确认页）
    if (route === "subscribe/unsubscribe") {
      await ensureDb();
      try {
        const result = handleSubscribeUnsubscribe(query);
        sendUnsubHtml(res, result.already ? "该订阅已不存在" : `已退订关键词「${esc(result.keyword || "")}」`);
      } catch (e) { sendUnsubHtml(res, "退订失败：" + esc(e.message)); }
      return;
    }
    if (route === "subscribe/unsubscribe-all") {
      await ensureDb();
      try {
        const result = handleSubscribeUnsubscribeAll(query);
        sendUnsubHtml(res, result.already ? "你没有任何订阅" : `已一键退订全部 ${result.count} 个关键词`);
      } catch (e) { sendUnsubHtml(res, "退订失败：" + esc(e.message)); }
      return;
    }

    // 数据后台接口（需要管理员密码）
    // admin 端点统一做速率限制（防暴力破解）+ 恒时密码比较（防计时攻击）
    if (route.startsWith("admin/")) {
      if (!rateLimit(ip, false)) { sendError(res, 429, "请求过于频繁"); return; }
      const adminKey = (query.key || getCookie(req, "admin_key") || "").toString();
      // fail-closed：ADMIN_PASSWORD 为空或未设置时一律拒绝（防止空密码绕过）
      if (!ADMIN_PASSWORD || !adminKey) { sendError(res, 403, "无权访问"); return; }
      const a = Buffer.from(adminKey);
      const b = Buffer.from(ADMIN_PASSWORD);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        sendError(res, 403, "无权访问");
        return;
      }
    }
    if (route === "admin/stats") {
      await ensureDb();
      sendJson(res, 200, handleAdminStats());
      return;
    }
    if (route === "admin/invite/list") {
      await ensureDb();
      sendJson(res, 200, handleAdminInviteList(query));
      return;
    }
    if (route === "admin/invite/create") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, handleAdminInviteCreate(body));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "admin/invite/delete") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, handleAdminInviteDelete(body));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "admin/users") {
      await ensureDb();
      sendJson(res, 200, handleAdminUsers(query));
      return;
    }
    if (route === "admin/user/detail") {
      await ensureDb();
      try {
        sendJson(res, 200, handleAdminUserDetail(query));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "admin/user/ban") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, handleAdminUserBan(body));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }
    if (route === "admin/user/unban") {
      if (req.method !== "POST") { sendError(res, 405, "Method Not Allowed"); return; }
      const body = JSON.parse((await readBody(req)) || "{}");
      await ensureDb();
      try {
        sendJson(res, 200, handleAdminUserUnban(body));
      } catch (e) { sendError(res, 400, e.message); }
      return;
    }

    // 普通接口频率限制（访客密钥请求走独立共享桶，限额更高）
    if (!rateLimit(ip, false, isGuestEntry(req))) { sendError(res, 429, "请求过于频繁，每 IP 每分钟限 30 次"); return; }

    // providers 等轻量接口不需要加载数据库，优先快速响应
    // 内部隐藏入口 /findus/ 的访客密钥也可访问（前端需展示一致的模型列表）
    if (route === "providers") {
      await ensureDb();
      if (!requireAuthOrGuest(req)) { sendError(res, 401, "请先登录"); return; }
      sendJson(res, 200, handleProviders());
      return;
    }

    // 图片代理（用树洞 Token 抓取图片，流式返回给前端）
    if (route === "image") {
      await ensureDb();
      if (!requireAuthOrGuest(req)) { sendError(res, 401, "请先登录"); return; }
      const pid = parseInt(query.pid, 10);
      const idx = parseInt(query.idx, 10) || 0;
      if (!pid || pid < 1) { sendError(res, 400, "无效的 pid"); return; }
      if (!PKU_TOKEN) { sendError(res, 500, "服务器未配置树洞 Token"); return; }
      const imgUrl = `${PKU_API_BASE}pku_image/${pid}?img_idx=${idx}`;
      const imgReq = https.get(imgUrl, {
        headers: {
          "authorization": "Bearer " + PKU_TOKEN,
          "uuid": PKU_UUID,
          "referer": "https://treehole.pku.edu.cn/web/",
          "user-agent": "Mozilla/5.0",
        }
      }, (imgRes) => {
        if (imgRes.statusCode !== 200) {
          sendError(res, imgRes.statusCode, "图片获取失败");
          imgRes.resume();
          return;
        }
        const contentType = imgRes.headers["content-type"] || "image/jpeg";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "public, max-age=86400",
          "Access-Control-Allow-Origin": "*",
        });
        imgRes.pipe(res);
      });
      imgReq.on("error", (e) => { sendError(res, 502, "图片代理失败: " + e.message); });
      imgReq.setTimeout(10000, () => { imgReq.destroy(); sendError(res, 504, "图片获取超时"); });
      return;
    }

    await ensureDb();
    // 数据接口（stats/hot/search/show/trend）需登录 + 承诺，防匿名爬取帖子内容
    // （内部隐藏入口 /findus/ 的访客密钥也可只读访问，不写任何用户数据）
    if (!requireAuthOrGuest(req)) { sendError(res, 401, "请先登录"); return; }

    let result;
    switch (route) {
      case "stats":     result = handleStats(); break;
      case "hot":       result = handleHot(query); break;
      case "search":    result = handleSearch(query); break;
      case "show":      result = handleShow(query); break;
      case "trend":     result = handleTrend(query); break;
      default:          sendError(res, 404, `未知路由: /api/${route}`); return;
    }
    sendJson(res, 200, result);
  } catch (e) {
    console.error("[error]", e.message);
    const status = e.message.includes("不存在") || e.message.includes("未找到") ? 404
      : e.message.includes("无效") || e.message.includes("不能为空") || e.message.includes("过长") ? 400 : 500;
    // 500 级错误（服务失败）告警；4xx 多为用户输入问题，不告警以免刷屏
    if (status >= 500) {
      alertAdmin("error", "server_error", `服务内部错误: ${e.message.slice(0, 80)}`, `路由: /api/${route}\n堆栈: ${e.stack || e.message}`, ip);
    }
    sendError(res, status, e.message);
  }
});

// ==================== Token 过期告警（≤5天提醒，≤1天紧急通知） ====================
const TOKEN_WARN_DAYS = 5;     // 常规告警阈值：剩余≤5天
const TOKEN_CRITICAL_DAYS = 1; // 紧急告警阈值：剩余≤1天
let tokenWarnSent = false;     // 常规告警去重（同一过期周期仅发一次）
let tokenCriticalSent = false; // 紧急告警去重（同一过期周期仅发一次）

async function checkTokenAndWarn() {
  if (!PKU_TOKEN || !SITE_OWNER_EMAIL) return;
  const days = tokenDaysLeft(PKU_TOKEN);
  if (days === null) return;
  if (days > TOKEN_WARN_DAYS) {
    // Token 恢复健康（更新后剩余>5天），重置两个标记，便于下次到期再发
    tokenWarnSent = false;
    tokenCriticalSent = false;
    return;
  }

  // —— 常规告警（≤5天） ——
  if (!tokenWarnSent) {
    tokenWarnSent = true;
    try {
      await getMailer().sendMail({
        from: MAIL_FROM,
        to: SITE_OWNER_EMAIL,
        subject: `【提醒】AutoTreehole Token 将在 ${Math.ceil(days)} 天后过期`,
        html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;background:#F5F5F7;border-radius:12px;">
          <h2 style="color:#FF9500;font-size:18px;font-weight:600;margin-bottom:20px;">⚠️ 树洞 Token 即将过期</h2>
          <div style="background:#fff;border-radius:8px;padding:20px 24px;color:#1D1D1F;font-size:14px;line-height:1.8;">
            <p>当前 Token 剩余有效时间约 <strong>${Math.ceil(days)} 天</strong>（约 ${Math.ceil(days*24)} 小时）。</p>
            <p>过期后爬虫将无法抓取新帖、图片代理将失效。请尽快登录树洞刷新 Token，并更新服务器 <code style="background:#f5f5f7;padding:2px 6px;border-radius:3px;">.env</code> 中的 <code style="background:#f5f5f7;padding:2px 6px;border-radius:3px;">PKU_TOKEN</code> 与 <code style="background:#f5f5f7;padding:2px 6px;border-radius:3px;">PKU_UUID</code>，然后重启 PM2：<code style="background:#f5f5f7;padding:2px 6px;border-radius:3px;">pm2 restart treehole-api --update-env</code>。</p>
            <p style="color:#86868B;font-size:12px;margin-top:16px;margin-bottom:0;">此邮件由 AutoTreehole 系统自动发送，每过期周期仅发送一次。</p>
          </div>
        </div>`,
      });
      console.log(`[token-warn] 已发送 Token 常规告警邮件（剩余 ${Math.ceil(days)} 天）`);
    } catch (e) {
      console.error(`[token-warn] 常规告警邮件发送失败: ${e.message}`);
      tokenWarnSent = false; // 发送失败则允许下次重试
    }
  }

  // —— 紧急告警（≤1天） ——
  // 独立于常规告警：剩余≤1天时触发更高级别告警，记录到安全告警面板并发邮件
  if (days <= TOKEN_CRITICAL_DAYS && !tokenCriticalSent) {
    tokenCriticalSent = true;
    const hoursLeft = Math.max(0, Math.ceil(days * 24));
    // alertAdmin 会同时：1) 入库 alert_logs（数据后台"安全告警"面板可见） 2) 发送告警邮件
    // tokenCriticalSent 保证每过期周期只调用一次，不会被 alertAdmin 的 10 分钟节流拦截
    alertAdmin("error", "token_critical",
      `【紧急·最后${hoursLeft}小时】Token 即将失效，爬虫面临停摆`,
      `当前 Token 剩余约 ${Math.round(days * 10) / 10} 天（${hoursLeft} 小时）。\n` +
      `一旦过期：爬虫立即停止抓取、图片代理失效、周报/订阅连锁中断。\n\n` +
      `立即操作：\n` +
      `1. 登录 https://pkuhelper.pku.edu.cn\n` +
      `2. F12 → Application → Cookies → 复制 pku_token\n` +
      `3. F12 → Network → 任意请求 Headers → 复制 uuid\n` +
      `4. SSH 到服务器，更新 /opt/treehole/.env 中的 PKU_TOKEN / PKU_UUID\n` +
      `5. 执行 pm2 restart treehole-api --update-env`,
      "127.0.0.1");
    console.log(`[token-critical] 已触发 Token 紧急告警（剩余 ${hoursLeft} 小时）`);
  }
}

// 启动后 30 秒检查一次，之后每 1 小时检查一次（紧急阶段需更及时发现）
setTimeout(checkTokenAndWarn, 30_000);
setInterval(checkTokenAndWarn, 3600_000);

// ==================== 关键词订阅扫描定时器 ====================
// 启动后 60 秒首次扫描（首次仅设水位线不补推），之后每 2 分钟扫描一次
// 注意：ensureDb() 是同步函数（返回 db，非 Promise），不能链式调用 .then
setTimeout(() => { try { ensureDb(); scanAndNotify(); } catch (e) { console.error("[subscribe] 启动扫描失败:", e.message); } }, 60_000);
setInterval(() => { try { scanAndNotify(); } catch (e) { console.error("[subscribe] 定时扫描异常:", e.message); } }, SUB_SCAN_INTERVAL_MS);

// ==================== 树洞周报定时器（每周一 04:00 上海时间生成上周周报） ====================
// 启动后 180 秒先补齐所有缺漏的历史周报（按从旧到新串行生成，不推送邮件）
setTimeout(() => {
  backfillMissingWeeklyReports()
    .then(() => generateWeeklyReport().catch(e => console.error("[weekly] 启动生成上周失败:", e.message)))
    .catch(e => console.error("[weekly] 启动补跑失败:", e.message));
}, 180_000);
// 每小时检查一次：上海时间周一 04:00 触发
setInterval(() => {
  const sh = new Date(Date.now() + 8 * 3600_000); // 上海墙上时间
  if (sh.getUTCDay() === 1 && sh.getUTCHours() === 4) {
    generateWeeklyReport().catch(e => console.error("[weekly] 定时生成失败:", e.message));
  }
}, 3600_000);

// HTTP 服务器入口：监听指定端口
// 仅监听 127.0.0.1，公网通过 Nginx 反代访问，禁止绕过 Nginx 直连 9000
// 启动前强校验：TOKEN_SECRET 不能为空或默认值（否则任何人可离线伪造登录令牌）
if (!TOKEN_SECRET || TOKEN_SECRET.length < 16 || TOKEN_SECRET.startsWith("please_change")) {
  console.error("[FATAL] TOKEN_SECRET 未设置或过短或仍为默认值，拒绝启动。请生成随机密钥写入 .env");
  process.exit(1);
}
if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
  console.error("[FATAL] ADMIN_PASSWORD 未设置或过短（至少 12 位），拒绝启动。请在 .env 中设置管理员密码");
  process.exit(1);
}
server.listen(PORT, "127.0.0.1", () => { console.log(`[treehole-api] 服务启动，监听 127.0.0.1:${PORT}`); });
