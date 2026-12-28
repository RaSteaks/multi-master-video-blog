const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { conflict, invalid } = require("./manager-env-store.cjs");
const run = promisify(execFile);

async function windowsStartup(root, target, action, execute = run) {
  if (!["manager", "primary", "worker"].includes(target) || !["enable", "disable", "status"].includes(action)) {
    throw invalid("不支持的系统启动操作。");
  }
  const script = path.join(root, "deployment/windows/managed-startup.ps1");
  try {
    const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", script, "-Target", target, "-Action", action, "-NodePath", process.execPath], { cwd: root, windowsHide: true, timeout: 20000 });
    const result = JSON.parse(stdout.trim());
    if (typeof result.enabled !== "boolean") throw new Error("Invalid startup status.");
    return { enabled: result.enabled, kind: "Task Scheduler" };
  } catch {
    throw conflict("无法管理开机任务。请检查 Windows 任务计划程序、同名任务与当前账户权限。注册开机任务需要管理员权限。");
  }
}

module.exports = { windowsStartup };
