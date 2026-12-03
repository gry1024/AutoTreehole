import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const mcpDir = fileURLToPath(new URL("../", import.meta.url));
const apiDir = path.resolve(mcpDir, "../functions/treehole-api");
const Database = createRequire(path.join(apiDir, "index.js"))("better-sqlite3");

function seed(filename) {
  const db = new Database(filename);
  db.exec(`CREATE TABLE holes(pid INTEGER PRIMARY KEY, text TEXT, timestamp INTEGER, likenum INTEGER,
    reply INTEGER, crawled_at INTEGER, raw TEXT);
    CREATE TABLE comments(cid INTEGER PRIMARY KEY, pid INTEGER, text TEXT, timestamp INTEGER, name TEXT,
    comment_id INTEGER, quote TEXT);`);
  const insert = db.prepare("INSERT INTO holes(pid,text,timestamp,likenum,reply,crawled_at) VALUES (?,?,?,?,?,?)");
  const now = Math.floor(Date.now() / 1000);
  db.transaction(() => {
    for (let pid = 1; pid <= 231; pid++) {
      insert.run(pid, pid === 1 ? "考试 100%_!" : "考试", now - pid, pid % 4, 0, now);
    }
    insert.run(500, "历史\n帖", now - 90 * 86400, 150, 3, now);
    db.exec("INSERT INTO comments(cid,pid,text) VALUES (1,500,'第一条'), (2,500,'第二条')");
  })();
  db.close();
}

async function openPort() {
  const socket = net.createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function tool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

async function startArchive(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "treehole-mcp-test-"));
  const isolatedApi = path.join(temp, "functions", "treehole-api");
  await mkdir(isolatedApi, { recursive: true });
  // 让服务按原目录结构启动，只读取测试库和测试配置。
  for (const file of ["index.js", "post-search.js"]) {
    await copyFile(path.join(apiDir, file), path.join(isolatedApi, file));
  }
  const dbPath = path.join(temp, "fixture.db");
  seed(dbPath);
  const port = await openPort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(isolatedApi, "index.js")], {
    cwd: temp, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), TREEHOLE_DB_PATH: dbPath,
      NODE_PATH: [path.join(apiDir, "node_modules"), path.join(mcpDir, "node_modules")].join(path.delimiter),
      TOKEN_SECRET: "fixture-secret-for-local-tests", ADMIN_PASSWORD: "fixture-only-password",
      MINIMAX_API_KEY: "", DEEPSEEK_API_KEY: "", MAIL_USER: "", PKU_TOKEN: "", PKU_UUID: "" },
  });
  const clients = [];
  t.after(async () => {
    try {
      for (const client of clients.reverse()) await client.close();
    } finally {
      if (child.exitCode == null && child.signalCode == null) {
        const closed = once(child, "close");
        child.kill();
        await closed;
      }
      await rm(temp, { recursive: true, force: true });
    }
  });
  await new Promise((resolve, reject) => {
    let errors = "";
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.stdout.on("data", (chunk) => { if (chunk.toString().includes("服务启动")) resolve(); });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`服务退出 ${code}: ${errors}`)));
  });
  const rest = async (route, args = {}) => {
    const res = await fetch(`${base}/api/agent/${route}?${new URLSearchParams(args)}`);
    const result = await res.json();
    assert.equal(result.ok, true, result.message);
    return result.data;
  };
  return { base, dbPath, clients, rest };
}

test("REST, HTTP MCP and stdio search the same archive", { timeout: 20000 }, async (t) => {
  const { base, clients, rest } = await startArchive(t);
  const ids = [];
  for (let page = 1; page <= 3; page++) {
    const result = await rest("search", { keyword: "考试", sort: "time", limit: 100, page });
    assert.equal(result.total, 231);
    assert.equal(result.page_size, 100);
    assert.equal(result.has_more, page < 3);
    assert.equal(result.next_page, page === 3 ? null : page + 1);
    ids.push(...result.posts.map((p) => p.pid));
  }
  assert.deepEqual(ids, Array.from({ length: 231 }, (_, i) => i + 1));
  assert.deepEqual((await rest("search", { keyword: "%_!" })).posts.map((p) => p.pid), [1]);
  assert.deepEqual((await rest("search", { keyword: "考试", page: 1000 })).posts, []);
  assert.equal((await rest("latest")).posts[0].pid, 1);
  assert.equal((await rest("hot", { days: 0 })).posts[0].pid, 500);
  assert.equal((await rest("hot")).posts[0].pid, 231);
  assert.deepEqual(await rest("count", { days: 0, min_like: 150 }), { total: 1 });
  assert.deepEqual(await rest("count", { days: 30, min_like: 150 }), { total: 0 });
  for (const route of ["search?sort=bad", "search?pid=2x", "post/12bad"]) {
    assert.equal((await fetch(`${base}/api/agent/${route}`)).status, 400);
  }

  const direct = new Client({ name: "test-http", version: "1" });
  clients.push(direct);
  await direct.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
  const directTools = (await direct.listTools()).tools;
  assert.ok(directTools.some((item) => item.name === "count_posts"));
  const exact = await tool(direct, "search_posts", { keyword: "#500" });
  assert.equal(exact.total, 1);
  assert.equal(exact.posts[0].pid, 500);
  const detail = await tool(direct, "get_post", { pid: 500 });
  assert.equal(detail.stored_comments, 2);
  assert.equal(detail.comment_sync.status, "untracked");
  assert.equal(detail.post.reply, 3);
  assert.ok(detail.post.updated_at);
  assert.equal(detail.post.text, "历史\n帖");
  assert.ok(!Object.hasOwn(detail.post, "raw"));
  const firstComments = await rest("post/500", { comment_limit: 1 });
  assert.equal(firstComments.stored_comments, 2);
  assert.equal(firstComments.next_comment_page, 2);
  const lastComments = await tool(direct, "get_post", { pid: 500, comment_limit: 1, comment_page: 2 });
  assert.deepEqual(lastComments.comments.map((c) => c.cid), [2]);
  assert.equal(lastComments.next_comment_page, null);
  assert.equal((await direct.callTool({ name: "search_posts", arguments: { sort: "bad" } })).isError, true);

  const stdio = new Client({ name: "test-stdio", version: "1" });
  clients.push(stdio);
  await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(mcpDir, "index.js")],
    env: { AUTOTREEHOLE_URL: base }, stderr: "pipe" }));
  assert.deepEqual((await stdio.listTools()).tools, directTools);
  assert.deepEqual(await tool(stdio, "search_posts", { pid: 500 }), exact);
  assert.deepEqual(await tool(stdio, "count_posts", {}), { total: 232 });
});

test("the website prioritizes incomplete threads once and preserves source cooldowns", async (t) => {
  const { base, dbPath, rest } = await startArchive(t);
  const archive = new Database(dbPath);
  try {
    archive.exec(`
      ALTER TABLE holes ADD COLUMN type TEXT;
      ALTER TABLE holes ADD COLUMN image_size TEXT;
      ALTER TABLE holes ADD COLUMN tag TEXT;
      ALTER TABLE holes ADD COLUMN category TEXT;
      ALTER TABLE holes ADD COLUMN deleted INTEGER DEFAULT 0;
      CREATE TABLE crawler_comment_sync(pid INTEGER PRIMARY KEY, expected_reply INTEGER, next_page INTEGER,
        retry_at INTEGER, requested_at INTEGER DEFAULT 0, visible_total INTEGER);
      CREATE TABLE crawler_request_gate(id INTEGER PRIMARY KEY,paused_until REAL,comment_resume REAL,reason TEXT);
      INSERT INTO crawler_request_gate VALUES(1,0,0,'');
      UPDATE holes SET reply=3 WHERE pid=2;
      INSERT INTO crawler_comment_sync VALUES(2,3,1,0,0,NULL),(500,3,2,0,0,NULL);
    `);
    const show = async pid => (await fetch(base + "/api/show?pid=" + pid)).json();
    const hint = pid => fetch(base + "/api/comments/request", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pid }) });
    const job = pid => archive.prepare("SELECT next_page,retry_at,requested_at FROM crawler_comment_sync WHERE pid=?").get(pid);
    const now = Math.floor(Date.now() / 1000);
    const empty = await show(2);
    assert.equal(empty.post.reply, 3);
    assert.deepEqual(empty.comments, []);
    assert.equal(empty.comment_sync.status, "pending");
    assert.equal((await show(1)).comment_sync.status, "complete");
    assert.equal((await rest("post/500", { comment_limit: 1 })).comment_sync.status, "pending");
    assert.equal(job(500).requested_at, 0);
    assert.equal((await (await hint(500)).json()).status, "pending");
    assert.ok(job(500).requested_at >= now);
    archive.prepare("UPDATE crawler_comment_sync SET requested_at=?, retry_at=? WHERE pid=500").run(now - 60, now + 900);
    await hint(500);
    assert.deepEqual(job(500), { next_page: 2, retry_at: now + 900, requested_at: now - 60 });
    archive.prepare("UPDATE crawler_request_gate SET comment_resume=? WHERE id=1").run(now + 1200);
    assert.deepEqual((await show(500)).comment_sync, { status: "pending", retry_at: now + 1200, wait_reason: "access" });
    archive.prepare("UPDATE crawler_comment_sync SET next_page=0, requested_at=0, visible_total=0, retry_at=? WHERE pid=2").run(now + 3600);
    assert.deepEqual((await show(2)).comment_sync, { status: "limited", visible_total: 0, retry_at: now + 3600 });
    assert.equal((await (await hint(2)).json()).status, "limited");
    assert.equal(job(2).requested_at, 0);
    archive.exec("UPDATE crawler_comment_sync SET retry_at=0 WHERE pid=2");
    assert.equal((await (await hint(2)).json()).status, "pending");
    assert.equal(job(2).next_page, 1);
    archive.exec("INSERT INTO comments(cid,pid,text) VALUES (3,500,'第三条')");
    const filled = await show(500);
    assert.equal(filled.comments.length, 3);
    assert.equal(filled.comment_sync.status, "complete");
    assert.equal((await hint(999999)).status, 404);
    assert.equal((await hint("2bad")).status, 400);
  } finally {
    archive.close();
  }
});
