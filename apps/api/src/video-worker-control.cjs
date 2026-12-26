const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const lockfile = require("proper-lockfile");

// The Manager must still reach the old process after an edit to the media
// port, TLS or token. Use a per-launch loopback channel. Its private key is
// unrelated to the pairing token and is never sent to the media endpoint.
const descriptor = root => path.join(root, "logs", "worker-control.json");
const controlLock = { realpath: false, stale: 30000 };

async function openWorkerControl(root, { status, stop, probe, invite }) {
  const filename = descriptor(root);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const release = await lockfile.lock(filename, controlLock);
  const key = crypto.randomBytes(32).toString("hex");
  const server = http.createServer({ headersTimeout: 5000, requestTimeout: 5000 }, async (req, res) => {
    if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url === "/status") return res.end(JSON.stringify(status()));
    if (invite && req.method === "POST" && req.url === "/invite") {
      return res.end(JSON.stringify(invite()));
    }
    if (req.method === "POST" && req.url === "/stop") {
      if (!stop()) return res.writeHead(409).end();
      return res.end("{}");
    }
    if (req.method === "POST" && req.url === "/probe") {
      try { res.end(JSON.stringify(await probe())); }
      catch { res.writeHead(500).end(); }
      return;
    }
    res.writeHead(404).end();
  });
  const temp = filename + "." + crypto.randomUUID();
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const data = { port: server.address().port, key, pid: process.pid };
    await fs.writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await fs.rename(temp, filename);
  } catch (error) {
    server.close();
    await release();
    throw error;
  }
  return async () => {
    await fs.rm(filename, { force: true });
    server.close();
    await release();
  };
}

async function workerControl(root, action = "status") {
  const filename = descriptor(root);
  // A crash can leave the descriptor behind even after both the PID and the
  // port have been recycled. Only contact the owner of a current lease.
  if (!await lockfile.check(filename, controlLock)) return null;
  let data;
  try { data = JSON.parse(await fs.readFile(filename, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Cannot read the private Video Worker control record.");
  }
  if (!Number.isInteger(data?.port) || data.port < 1 || data.port > 65535 || !/^[a-f0-9]{64}$/.test(data.key)
      || !Number.isSafeInteger(data.pid) || data.pid < 1) throw new Error("Invalid Video Worker control record.");
  let response;
  try {
    response = await fetch("http://127.0.0.1:" + data.port + "/" + action, {
      method: action === "status" ? "GET" : "POST", redirect: "error",
      signal: AbortSignal.timeout(action === "probe" ? 35000 : 2500),
      headers: { Authorization: "Bearer " + data.key }
    });
  } catch {
    // Shutdown removes the record after releasing the spool. A concurrent
    // poll can have read it just before the control listener closed.
    const record = await fs.stat(filename).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!record || !await lockfile.check(filename, controlLock)) return null;
    throw new Error("Video Worker control is unavailable. Check its process and logs.");
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 409) throw Object.assign(new Error("Video Worker 仍有未完成的任务，请等待回传结束。"), { statusCode: 409 });
    throw new Error("Video Worker rejected the local control request.");
  }
  const result = await response.json();
  if (action === "status" && result?.pid !== data.pid) throw new Error("Video Worker identity changed. Refresh status.");
  return result;
}

module.exports = { openWorkerControl, workerControl };
