const { spawn } = require("node:child_process");

// Use the service account's existing OpenSSH config and known_hosts. Keep
// both ends on loopback and never accept arbitrary command-line switches.
function tunnelAddress(env) {
  const target = env.VIDEO_WORKER_SSH_TARGET;
  if (!target) return;
  const port = Number(env.VIDEO_WORKER_SSH_PORT || 18061);
  if (!/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(target) ||
      !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("请填写 SSH 主机别名或 user@host，主站回环端口须为 1024–65535。");
  }
  if ((env.VIDEO_WORKER_HOST || "127.0.0.1") !== "127.0.0.1" || env.VIDEO_WORKER_TLS_CERT || env.VIDEO_WORKER_TLS_KEY) {
    throw new Error("SSH 主动连接须监听 127.0.0.1，隧道内使用回环 HTTP。");
  }
  return { port, target };
}

function startTunnel(address, localPort, launch = spawn) {
  let child, timer, stopped = false, delay = 1000;
  const status = { port: address.port, state: "starting" };
  function connect() {
    if (stopped) return;
    const started = Date.now();
    status.state = "starting";
    child = launch("ssh", ["-NT", "-S", "none", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=3", "-R", "127.0.0.1:" + address.port + ":127.0.0.1:" + localPort, address.target],
    { windowsHide: true, stdio: "ignore" });
    child.once("spawn", () => { status.state = "running"; });
    child.once("error", error => {
      console.warn("[worker] SSH process unavailable:", error.code);
    });
    child.once("close", () => {
      child = undefined;
      if (stopped) return;
      status.state = "retrying";
      if (Date.now() - started > 60000) delay = 1000;
      timer = setTimeout(connect, delay);
      timer.unref();
      delay = Math.min(delay * 2, 30000);
    });
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    child?.kill();
    process.off("exit", stop);
    process.off("SIGTERM", terminate);
    process.off("SIGINT", terminate);
  }
  function terminate() {
    stop();
    process.exit(0);
  }
  connect();
  process.once("exit", stop);
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  return { status, stop };
}

module.exports = { startTunnel, tunnelAddress };
