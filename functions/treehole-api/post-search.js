// 在独立只读连接上执行子串查询，长查询期间主线程可继续处理洞号和登录请求。
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");

function searchPosts(db, { keyword, since, sort, page, limit, pid, minLike, agentView, countOnly }) {
  const order = sort === "time" ? "timestamp DESC, pid DESC" : "likenum DESC, pid DESC";
  const conditions = [];
  const params = [];
  if (pid != null) {
    conditions.push("pid = ?");
    params.push(pid);
  }
  if (keyword) {
    conditions.push(agentView ? "text LIKE ? ESCAPE '!'" : "text LIKE ?");
    params.push(`%${agentView ? keyword.replace(/[!_%]/g, "!$&") : keyword}%`);
  }
  if (since != null) {
    conditions.push("timestamp >= ?");
    params.push(since);
  }
  if (minLike > 0) {
    conditions.push("likenum >= ?");
    params.push(minLike);
  }
  const index = keyword && pid == null ? " INDEXED BY idx_holes_search" : "";
  const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
  const matches = `FROM holes${index}${where}`;
  return db.transaction(() => {
    const { total } = db.prepare(`SELECT COUNT(*) AS total ${matches}`).get(...params);
    if (countOnly) return { total };
    const offset = (page - 1) * limit;
    const columns = agentView ? "pid, text, timestamp, likenum, reply"
      : "pid, text, timestamp, likenum, reply, type, image_size, COALESCE(deleted,0) AS deleted";
    const posts = offset >= total ? [] : db.prepare(`
      SELECT ${columns}
      FROM holes WHERE pid IN (SELECT pid ${matches} ORDER BY ${order} LIMIT ? OFFSET ?)
      ORDER BY ${order}`).all(...params, limit, offset);
    return { posts, page, page_size: limit, total };
  })();
}

if (!isMainThread) {
  const db = new (require("better-sqlite3"))(workerData, { readonly: true });
  parentPort.on("message", ({ id, query }) => {
    try {
      parentPort.postMessage({ id, result: searchPosts(db, query) });
    } catch (error) {
      parentPort.postMessage({ id, error: error.message });
    }
  });
}

let activeWorker;
let sequence = 0;
function runSearch(dbPath, query) {
  if (!activeWorker) {
    const worker = new Worker(__filename, { workerData: dbPath });
    const pending = new Map();
    activeWorker = { worker, pending };
    worker.on("message", ({ id, result, error }) => {
      const task = pending.get(id);
      if (!task) return;
      pending.delete(id);
      if (error) task.reject(new Error(error));
      else task.resolve(result);
    });
    function close(error) {
      if (activeWorker?.worker === worker) activeWorker = null;
      for (const task of pending.values()) task.reject(error);
      pending.clear();
    }
    worker.on("error", close);
    worker.on("exit", () => close(new Error("搜索线程已退出")));
  }
  const { worker, pending } = activeWorker;
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, query });
  });
}
module.exports = { runSearch, searchPosts };
