const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { refusal } = require("./verify-upload-spool.cjs");
const { maxBytes } = require("./manager-config.cjs");
const { atomicWrite, conflict, digest, invalid, localHistory, parseEnvFile } = require("./manager-env-store.cjs");

const slots = new Map([
  ["api", "apps/api/.env"], ["cms", "apps/cms/directus/.env"], ["web", "apps/web/.env.local"],
  ["manager", ".env"], ["resources", null], ["worker", "deployment/video-worker/worker.env"]
]);
const writer = "/usr/local/libexec/video-blog-env-writer";
const changed = "环境文件已更改，请刷新后重新预览。";
const noWriter = "无法通过受限助手访问配置。请检查文件、权限、video-blog-env-writer 和 sudoers。";

function environmentFiles(unit) {
  return (unit.EnvironmentFiles || "").replace(/\s*\(ignore_errors=(?:yes|no)\)/g, "")
    .trim().split(/\s+/).filter(Boolean).map(file => file.replace(/^-/, ""));
}

// Only the fixed name goes into sudo's command line and audit logs. Never
// propagate stderr, stdout, or a child-process error containing request data.
// Tests replace the command to run the reviewed helper without privilege.
function privileged(file, request, command = ["/usr/bin/sudo", "-n", writer], timeout = 10000) {
  return new Promise((resolve, reject) => {
    const child = execFile(command[0], [...command.slice(1), file], {
      timeout, maxBuffer: 8 * maxBytes, encoding: "utf8"
    }, (error, stdout) => {
      if (error) return reject(conflict(noWriter));
      let data;
      try { data = JSON.parse(stdout); }
      catch { return reject(conflict(noWriter)); }
      if (data.error === "conflict") return reject(conflict(changed));
      if (data.error === "missing") return reject(invalid("历史版本不存在。"));
      if (request.op === "write" && !data.ok) return reject(conflict(noWriter));
      resolve(data);
    });
    child.stdin.on("error", () => reject(conflict(noWriter)));
    child.stdin.end(JSON.stringify(request));
  });
}

function createEnvFiles({ root, platform, config, readUnit, managerUnit, processEnv, helper = privileged,
  systemd = platform === "linux", container = platform === "linux" && (fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv")) }) {
  async function locate(file) {
    if (!slots.has(file)) throw invalid("不支持的配置文件。");
    const local = slots.get(file);
    const native = file !== "manager" && systemd;
    const slot = native ? "systemd/" + file + ".env" : local;
    const filename = slot && config.target(slot);
    const source = {
      file, path: native ? "/etc/video-blog/" + file + ".env" : local,
      loader: file === "web" ? "Next.js · .env.local" : "本地文件 · .env",
      unused: [], consumers: [], systemd: native, canApply: file !== "manager" && (native || platform === "win32" || file === "worker")
    };
    const docker = processEnv.container === "docker" || container
      || ["deployment/docker/.release.env", "deployment/docker/runtime.env", "deployment/docker/.env"].some(name => fs.existsSync(config.target(name)));
    if (docker) {
      source.loader = "Docker Compose";
      source.blocked = "Docker 部署仅供查看。请在 Compose 中修改环境并重新创建容器。";
      source.path = "deployment/docker/.env";
      return { source };
    }
    if (!slot) {
      source.blocked = "共享资源文件只用于 systemd，开发环境请在各服务中设置资源参数。";
      return { source };
    }
    if (!native) {
      if (file === "manager") {
        source.loader = "Manager · 根目录 .env（进程环境优先）";
        if (systemd) {
          const unit = await readUnit(managerUnit, "LoadState,EnvironmentFiles").catch(() => ({}));
          if (unit.EnvironmentFiles) source.loader += " · systemd " + environmentFiles(unit).join(" → ");
        }
      } else {
        source.unused = ["/etc/video-blog/" + file + ".env"];
        if (file === "web") source.loader += "（模式专用 .env.*.local 和进程环境优先）";
      }
      return { source, slot, filename };
    }

    if (local) source.unused = [local];
    const services = file === "resources" ? ["cms", "api", "web"] : [file];
    // A later manual build can consume saved settings too, even when the
    // current edit does not trigger a build. Check its account on every save.
    if (services.includes("web")) services.push("web-build");
    const units = await Promise.all(services.map(async id => {
      const unit = await readUnit("video-blog-" + id + ".service", "LoadState,EnvironmentFiles,User,WorkingDirectory").catch(() => ({}));
      return { id, unit, files: environmentFiles(unit) };
    }));
    source.loader = "systemd · " + units.map(item => item.id + " " + (item.files.join(" → ") || "未确认")).join(" · ");
    for (const { id, unit, files } of units) {
      if (id === "web-build" && !["loaded", "not-found"].includes(unit.LoadState)) {
        source.blocked = "无法确认 Web 构建单元的运行账号和环境文件。";
      }
      if (unit.LoadState === "loaded" && files.includes(source.path)) {
        if (id !== "web-build") source.consumers.push(id);
        if (!unit.User || ["root", "0"].includes(unit.User)) source.blocked = "只支持由非 root 用户运行的应用单元。";
      }
    }
    if (file === "resources") {
      if (!source.consumers.length || units.some(item => !["loaded", "not-found"].includes(item.unit.LoadState))) {
        source.blocked = "不能确认哪些单元加载共享资源文件。";
      }
    } else {
      const files = units[0].files;
      source.shared = files.includes("/etc/video-blog/resources.env");
      if (!source.consumers.length || files.at(-1) !== source.path) {
        if (!source.consumers.length) source.unused.push(source.path);
        source.path = files.at(-1) || null;
        source.blocked = "无法确认标准文件是单元最后加载的 EnvironmentFile，自定义路径只读。";
      }
    }
    return { source, slot, filename, unitDirectory: units[0].unit.WorkingDirectory };
  }

  async function open(file) {
    const { source, slot, filename, unitDirectory } = await locate(file);
    if (source.blocked) return { source };
    let content, history, write;
    if (source.systemd && (helper !== privileged || fs.existsSync(writer))) {
      try {
        content = (await helper(file, { op: "read" })).content;
        history = {
          list: async () => (await helper(file, { op: "history" })).versions,
          version: async id => (await helper(file, { op: "version", id })).content
        };
        let backup;
        write = async (previous, next, keys, { rollback, version } = {}) => {
          const result = await helper(file, {
            op: "write", expected: digest(previous), content: next, id: rollback ? backup : version
          });
          backup = result.id;
        };
      } catch (error) {
        if (error.statusCode !== 409) throw error;
        // A readable file should still be inspectable without sudo permission.
      }
    }
    if (content === undefined) {
      try {
        const stat = await config.inspect(slot);
        if (source.systemd && !stat) throw conflict(noWriter);
        source.missing = !stat;
        content = stat ? fs.readFileSync(filename, "utf8") : "";
        if (stat) fs.accessSync(filename, fs.constants.W_OK);
        fs.accessSync(path.dirname(filename), fs.constants.W_OK);
        if (source.systemd && (stat.uid !== process.getuid() || stat.uid === 0)) throw conflict(noWriter);
        history = localHistory(root, file);
        write = async (previous, next, keys, { rollback = false } = {}) => {
          const current = await config.inspect(slot);
          if (Boolean(current) !== (rollback || Boolean(stat)) ||
              (current ? fs.readFileSync(filename, "utf8") : "") !== previous) throw conflict(changed);
          history.save(previous, keys);
          // Undo a first-time creation only after confirming that the file
          // still contains exactly what this operation just wrote.
          if (rollback && !stat) return fs.unlinkSync(filename);
          atomicWrite(filename, next, current);
        };
      } catch (error) {
        source.blocked = source.systemd ? noWriter : "文件或目录不可访问。请检查权限、路径、链接和 1 MiB 大小限制。";
        if (error.statusCode === 400) source.blocked = error.message;
      }
    }
    if (content === undefined) return { source };
    let parsed;
    try { parsed = parseEnvFile(content, source.systemd, file); }
    catch (error) {
      if (!error.statusCode) throw error;
      source.blocked = error.message;
      return { source };
    }
    if (parsed.duplicates.length) {
      source.blocked = "存在重复变量，请先消除冲突：" + parsed.duplicates.join(", ");
      return { source };
    }
    const apiDirectory = unitDirectory?.endsWith(path.join("apps", "api")) ? unitDirectory : path.join(unitDirectory || root, "apps/api");
    return { source, parsed, history, write, apiDirectory };
  }
  async function verifyNativeSpool(previous, next) {
    const command = ["/usr/bin/sudo", "-n", "-u", "video-blog", "--", "/usr/local/libexec/video-blog-verify-upload-spool"];
    const result = await helper("api", { previous, next }, command, 3600000).catch(() => {
      throw conflict("请按 Linux 部署文档安装只读续传目录核验助手及对应的 sudoers 配置。");
    });
    if (result?.ok !== true || typeof result.moved !== "boolean") {
      throw refusal(["busy", "copy"].includes(result?.reason) ? result.reason : "read");
    }
    return result.moved;
  }
  return { open, verifyNativeSpool };
}

module.exports = { createEnvFiles, environmentFiles, privileged };
