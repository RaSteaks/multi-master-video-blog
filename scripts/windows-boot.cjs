// Task Scheduler runs a fixed target under the registering account. A stale
// task must never launch a service excluded by this checkout's current role.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function bootCommand(target, role) {
  if (target === "manager") return ["scripts/manager-dashboard.cjs"];
  if (target === "primary") return role === "worker" ? null : ["scripts/service-control.cjs", "stack", "start-primary"];
  if (target === "worker") return role === "primary" ? null : ["apps/api/src/server.cjs", "--video-worker", "--managed", "--worker-config"];
  throw new Error("Invalid Windows startup target.");
}

if (require.main === module) {
  const target = process.argv[2];
  const root = path.resolve(__dirname, "..");
  const command = bootCommand(target, require("./manager-dashboard.cjs").managerStatus().role);
  if (command) {
    const dir = path.join(root, "logs");
    fs.mkdirSync(dir, { recursive: true });
    const out = fs.openSync(path.join(dir, target + ".out.log"), "a", 0o600);
    const err = fs.openSync(path.join(dir, target + ".err.log"), "a", 0o600);
    try {
      // Keep the task alive for the lifetime of the service and use files
      // rather than a bounded stdout pipe for long-running media work.
      const result = spawnSync(process.execPath, [path.join(root, command[0]), ...command.slice(1)], {
        cwd: root, windowsHide: true, stdio: ["ignore", out, err]
      });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    } finally { fs.closeSync(out); fs.closeSync(err); }
  }
}

module.exports = { bootCommand };
