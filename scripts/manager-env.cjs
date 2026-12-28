const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { parseEnv } = require("node:util");
const { verifyUploadSpoolMove, refusal } = require("./verify-upload-spool.cjs");
const { videoUploadRoot } = require("../config/storage.cjs");
const { JOB_ID } = require("../apps/api/src/video-worker-protocol.cjs");
const { catalog, impact, profileDefaults, validate } = require("./manager-env-schema.cjs");
const { conflict, diffEnv, invalid, parseEnvFile, rewriteEnv, versionPattern } = require("./manager-env-store.cjs");

const etagKey = crypto.randomBytes(32);
const spoolKeys = ["MEDIA_ROOT", "VIDEO_UPLOAD_ROOT", "SERVICE_CWD"];
const workerTools = [["FFMPEG_PATH", "ffmpeg"], ["FFPROBE_PATH", "ffprobe"]];

async function isExecutableFile(filename) {
  try {
    if (!(await fs.stat(filename)).isFile()) return false;
    await fs.access(filename, fs.constants.X_OK);
    return true;
  } catch (error) {
    // An unavailable installation directory shouldn't hide later PATH entries.
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code)) return false;
    throw error;
  }
}

function etag(source, content, shared) {
  // A plain file hash can be an offline password oracle for a one-key file.
  return crypto.createHmac("sha256", etagKey).update(JSON.stringify([source, shared])).update(content).digest("hex");
}

// Unknown settings are replaceable as strings, but their sensitivity cannot
// be inferred reliably (custom Directus adapters, vendor connection strings).
function masked(field, parsed) {
  return !field || field.type === "secret" || parsed.inlineNotes.has(field.key) ||
    /:\/\/[^/\s]*@|[?&][^?&=]*=/.test(parsed.values.get(field.key) || "");
}

// systemd injects resources before the launcher reads dotenv. A subsequent
// EnvironmentFile instead overrides those shared values in the unit itself.
function withResources(source, settings, shared) {
  return source.project && !source.unitFile ? { ...settings, ...shared } : { ...shared, ...settings };
}

function describe(source, parsed, processEnv, shared) {
  if (!parsed) return { source, fields: [], raw: "" };
  const effective = withResources(source, Object.fromEntries(parsed.values), shared);
  const defaults = profileDefaults(effective.RESOURCE_PROFILE);
  const inputDimension = effective.ASSETS_TRANSFORM_IMAGE_MAX_DIMENSION;
  if (/^\d+$/.test(inputDimension)) defaults.ASSETS_TRANSFORM_IMAGE_MAX_OUTPUT_DIMENSION = inputDimension;
  const entries = new Map(catalog[source.file].filter(field => !field.systemOnly || parsed.systemd || parsed.values.has(field.key))
    .map(field => [field.key, field]));
  const fields = [...new Set([...entries.keys(), ...parsed.values.keys()])].map(key => {
    const field = entries.get(key);
    const value = parsed.values.get(key);
    const inherited = !parsed.systemd && Object.hasOwn(source.project ? shared : processEnv, key);
    const details = field || { key, group: "未托管 / Unmanaged", label: "原始字符串，当前值已隐藏 / Custom setting", type: "string", clearable: true, unmanaged: true };
    const data = { ...details, inherited, present: value !== undefined };
    if (field?.systemOnly && !parsed.systemd) data.readOnly = true;
    if (field && Object.hasOwn(defaults, key)) data.default = defaults[key];
    // Only show shared defaults for the explicitly public resource controls.
    if (field && Object.hasOwn(shared, key) && catalog.resources.some(item => item.key === key) &&
        (/^\d+$/.test(shared[key]) || field.choices?.includes(shared[key]) ||
          (field.type === "boolean" && ["true", "false"].includes(shared[key])))) {
      data.default = shared[key];
      data.shared = !inherited;
    }
    if (masked(field, parsed)) return { ...data, secret: { set: Boolean(value), hint: value ? "•••" : "未设置" } };
    return { ...data, value };
  });
  // Comments sometimes contain disabled passwords. Preserve them on disk,
  // but omit their text along with inline notes from the read-only view.
  const raw = parsed.lines.map(line => {
    if (!line.key) return line.raw.trim() ? "# …" + line.eol : line.raw;
    if (masked(entries.get(line.key), parsed)) return line.prefix + "•••" + line.eol;
    return line.raw.slice(0, line.raw.length - line.suffix.length - line.eol.length) + line.eol;
  }).join("");
  return { source, fields, raw, etag: etag(source, parsed.content, shared) };
}

async function mediaActivity(token, request = fetch) {
  if (!token) return null;
  try {
    // Same private counters as maintenance.cjs check. Never send a credential
    // to a URL or port selected in an editable environment file.
    const response = await request("http://127.0.0.1:8060/health", {
      signal: AbortSignal.timeout(4000), redirect: "error", cache: "no-store",
      headers: { Authorization: "Bearer " + token }
    });
    if (!response.ok) { await response.body?.cancel(); return null; }
    const { resources } = await response.json();
    const counts = [resources?.activeWrites, resources?.filmControllers, resources?.queue?.active,
      resources?.queue?.pending, resources?.videoQueue?.active, resources?.videoQueue?.pending,
      resources?.filmQueue?.pending, resources?.videoUploads?.queued];
    if (counts.some(count => !Number.isSafeInteger(count) || count < 0) ||
        typeof resources.filmQueue.active !== "boolean" || typeof resources.videoUploads.active !== "boolean") return null;
    // Durable work can already be active before it acquires a processing slot.
    const active = Math.max(resources.filmControllers, Number(resources.filmQueue.active)) +
      Math.max(resources.queue.active + resources.videoQueue.active, Number(resources.videoUploads.active));
    const pending = resources.queue.pending + resources.videoQueue.pending + resources.filmQueue.pending + resources.videoUploads.queued;
    return { writes: resources.activeWrites, active, pending };
  } catch { return null; } // Unavailable is never equivalent to idle.
}

function createEnvManager({ files, processEnv, platform = process.platform, activity = mediaActivity, checkBuild, restart, appLaunchBlockReason,
  workerIdle, checkWorkerSettings, apiStopped }) {
  async function read(file, options) {
    const current = await files.open(file, options);
    current.shared = {};
    if (current.source.shared && current.parsed) {
      const resources = await files.open("resources");
      if (resources.parsed) current.shared = Object.fromEntries(resources.parsed.values);
      else current.source.blocked ||= "无法核对共享资源配置。";
    }
    return current;
  }

  async function view(file) {
    const current = await read(file, { inspectProject: true });
    return describe(current.source, current.parsed, processEnv, current.shared);
  }

  async function checkApiSpool(api, before, after) {
    const location = settings => {
      const env = api.source.systemd ? settings : { ...settings, ...processEnv };
      return videoUploadRoot(api.apiDirectory, env, env.SERVICE_CWD || api.apiDirectory);
    };
    const from = location(before), to = location(after);
    try { return await verifyUploadSpoolMove(from, to); }
    catch (error) {
      if (!["EACCES", "EPERM"].includes(error.code)) throw error;
      if (!api.source.systemd) throw refusal("read");
      return files.verifyNativeSpool(from, to);
    }
  }

  async function checkImportedSpool(staged) {
    // A backup can change API and shared systemd settings together. Compare
    // the effective combination before the first file in the archive is applied.
    const changes = new Map();
    for (const item of staged) {
      if (!["apps/api/.env", "systemd/api.env", "systemd/resources.env"].includes(item.name)) continue;
      const before = parseEnv(item.original?.toString("utf8") || "");
      const after = parseEnv(item.content.toString("utf8"));
      if (spoolKeys.some(key => before[key] !== after[key])) changes.set(item.name, after);
    }
    if (!changes.size) return;
    const api = await read("api");
    if (api.source.loader === "Docker Compose") return;
    const settings = changes.get(api.source.systemd && !api.source.project ? "systemd/api.env" : "apps/api/.env");
    const shared = api.source.shared && changes.get("systemd/resources.env");
    if (!settings && !shared) return;
    if (!api.parsed) throw conflict("无法核对 API 实际使用的续传目录。");
    const current = Object.fromEntries(api.parsed.values);
    await checkApiSpool(api, withResources(api.source, current, api.shared),
      withResources(api.source, settings || current, shared || api.shared));
  }

  async function workerToolPaths({ local = false } = {}) {
    const windows = platform === "win32";
    const paths = windows ? path.win32 : path.posix;
    const directories = new Set((processEnv.PATH || "").split(paths.delimiter)
      .map(entry => windows ? entry.trim().replace(/^"(.*)"$/, "$1") : entry)
      .filter(entry => paths.isAbsolute(entry)));
    const result = {};
    if (local) {
      // A service account may have a different PATH from the interactive
      // shell. Check known install locations without walking the filesystem.
      if (windows) {
        const add = (root, suffix) => {
          if (root && paths.isAbsolute(root)) directories.add(paths.join(root, suffix));
        };
        add("C:/", "ffmpeg/bin");
        add("D:/", "ffmpeg/bin");
        add(processEnv.ProgramFiles || "C:/Program Files", "ffmpeg/bin");
        add(processEnv.LOCALAPPDATA, "Microsoft/WinGet/Links");
        add(processEnv.USERPROFILE, "scoop/apps/ffmpeg/current/bin");
        add(processEnv.USERPROFILE, "scoop/shims");
        add(processEnv.ChocolateyInstall || "C:/ProgramData/chocolatey", "bin");
      } else {
        for (const dir of ["/usr/local/bin", "/usr/bin", "/opt/homebrew/bin", "/snap/bin"]) directories.add(dir);
      }
      // Prefer a matching installation, but keep individual hits if split.
      for (const dir of directories) {
        const pair = {};
        for (const [key, command] of workerTools) {
          const candidate = paths.join(dir, windows ? command + ".exe" : command);
          if (!await isExecutableFile(candidate)) continue;
          pair[key] = candidate;
          result[key] ||= candidate;
        }
        if (pair.FFMPEG_PATH && pair.FFPROBE_PATH) return pair;
      }
      return result;
    }

    // Only combined nodes can access the main site's redacted API view.
    // Keep its explicit paths and resolve bare commands in PATH order.
    const api = await view("api");
    if (api.source.blocked) throw conflict(api.source.blocked);
    for (const [key, command] of workerTools) {
      const field = api.fields.find(item => item.key === key);
      if (!field?.value || field.inherited) continue;
      if (paths.isAbsolute(field.value)) {
        result[key] = field.value;
        continue;
      }
      const executable = windows ? command + ".exe" : command;
      const value = windows ? field.value.toLowerCase() : field.value;
      if (value !== command && value !== executable) continue;
      for (const dir of directories) {
        const candidate = paths.join(dir, executable);
        if (!await isExecutableFile(candidate)) continue;
        result[key] = candidate;
        break;
      }
    }
    return result;
  }

  async function history(file) {
    const current = await files.open(file);
    if (!current.history) return [];
    return (await current.history.list()).map(record => ({
      id: record.id, time: new Date(Number(record.id.split("-")[0])).toISOString(),
      keys: record.keys, count: record.keys.length
    }));
  }

  async function prepare(payload, saving = false) {
    if (Object.keys(payload).some(key => !["file", "changes", "version", "etag", "apply", "force"].includes(key)) ||
        typeof payload.etag !== "string" || (payload.apply !== undefined && typeof payload.apply !== "boolean") ||
        (payload.force !== undefined && typeof payload.force !== "boolean")) throw invalid("请求参数或文件版本无效。");
    const file = payload.file;
    const current = await read(file);
    const { source, parsed } = current;
    if (source.blocked) throw conflict(source.blocked);
    if (etag(source, parsed.content, current.shared) !== payload.etag) throw conflict("配置或加载来源已更改，请刷新后重新预览。");
    const fields = new Map(catalog[file].map(field => [field.key, field]));
    let content;
    if (payload.version !== undefined) {
      if (typeof payload.version !== "string" || !versionPattern.test(payload.version) || payload.changes !== undefined) throw invalid("无效的历史版本。");
      content = await current.history.version(payload.version);
    } else {
      const changes = payload.changes;
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw invalid("请提供要修改的变量。");
      for (const [key, value] of Object.entries(changes)) {
        if (!fields.has(key) && !parsed.values.has(key)) throw invalid("仅允许目录中或文件中已有的变量。");
        if (value !== null && (typeof value !== "string" || /[\0\r\n]/.test(value))) throw invalid(key + " 请使用单行字符串。");
      }
      content = rewriteEnv(parsed, changes);
    }
    const next = parseEnvFile(content, parsed.systemd, file);
    if (next.duplicates.length) throw invalid("目标版本存在重复变量。");
    const diff = diffEnv(parsed.values, next.values, key => masked(fields.get(key), parsed) || masked(fields.get(key), next));
    const keys = diff.map(change => change.key);
    if (!keys.length) throw invalid("没有需要保存的改动。");
    const inherited = source.project ? current.shared : processEnv;
    if (!parsed.systemd && keys.some(key => Object.hasOwn(inherited, key))) throw conflict("进程环境已覆盖所选变量，请在注入来源修改。");
    if (keys.some(key => fields.get(key)?.readOnly || (fields.get(key)?.systemOnly && !parsed.systemd))) {
      throw invalid("所选变量由启动器管理，不能在此文件修改。");
    }
    // Local launchers merge inherited variables last. A required sibling
    // setting (e.g. the DB host) may be injected instead of present on disk.
    const effective = parsed.systemd ? next.values : new Map([...next.values, ...Object.entries(inherited)]);
    validate(file, effective, file === "worker" ? [...fields.keys()] : keys, current.shared);
    if (file === "worker") await checkWorkerSettings?.(effective);
    const action = impact(file, keys, source.consumers);
    const apply = saving && payload.apply === true;
    let manual = "";
    if (file === "manager") manual = keys.some(key => ["MANAGER_HOST", "MANAGER_PORT", "MANAGER_BASE_PATH"].includes(key))
      ? "请核对代理与新地址，在原进程管理器中重启 Manager 后使用新地址登录。"
      : "保存后可在 Service Manager 面板点击 Restart Manager，然后重新登录。按钮不可用时请从原启动位置重启。";
    else if (!source.canApply) manual = "当前平台仅支持保存，请自行重启开发进程。";
    else if (keys.some(key => ["HOST", "PORT"].includes(key))) manual = "监听地址变更后需同步调整代理和健康检查，请手动重启。";
    // Reuse the preview's save-only state, and recheck under the operation
    // lock before writing any file or attempting the first service restart.
    if (!manual && (!saving || apply) && action.services.some(id => id === "api" || id === "web")) {
      manual = await appLaunchBlockReason?.() || "";
    }
    if (apply && manual) throw conflict(manual);
    // Don't rewrite the node's credentials or attempt recovery while it
    // is processing a job. An initially stopped node must stay stopped
    // if the first launch fails and its configuration is rolled back.
    const previousRoot = file === "worker" && parsed.values.get("VIDEO_WORKER_ROOT");
    const moving = previousRoot && path.isAbsolute(previousRoot) && keys.includes("VIDEO_WORKER_ROOT") &&
      path.relative(previousRoot, effective.get("VIDEO_WORKER_ROOT")) !== "";
    const restartWorker = file === "worker" && (apply || (saving && moving)) && await workerIdle?.();
    if (moving) {
      // Sealed and ready inboxes consume no compute slot. Check the old
      // volume too, including save-only edits while the service is stopped.
      const inbox = await fs.readdir(path.join(previousRoot, "direct"), { withFileTypes: true }).catch(error => {
        if (error.code === "ENOENT") return [];
        throw conflict("无法核对原工作目录的直收任务，请检查磁盘和读取权限。");
      });
      if (restartWorker?.tasks?.some(task => task.direct) || inbox.some(item => item.isDirectory() && JOB_ID.test(item.name))) {
        throw conflict("原工作目录仍有未释放的直收任务。请在主站完成交付核对或取消未完成的上传，再切换工作目录。");
      }
      // Even a stopped worker can hold acknowledged inputs or a ready relay.
      // Let it reattach or reap expired leases before changing volumes.
      const jobs = path.join(previousRoot, "jobs");
      const entries = await fs.readdir(jobs, { withFileTypes: true }).catch(error => {
        if (error.code === "ENOENT") return [];
        throw conflict("无法核对原工作目录的中转任务，请检查磁盘和读取权限。");
      });
      for (const item of entries) {
        if (!item.isDirectory() || !JOB_ID.test(item.name)) continue;
        const journal = await fs.stat(path.join(jobs, item.name, "relay.json")).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (journal) throw conflict("原工作目录仍有中转任务。请先用原目录启动节点完成恢复或清理。");
      }
    }
    let jobs, api, token;
    let movedSpool = false;
    if ((file === "api" || (file === "resources" && source.consumers.includes("api"))) &&
        keys.some(key => spoolKeys.includes(key))) {
      api = file === "api" ? current : await read("api");
      if (!api.parsed) throw conflict("无法核对 API 实际使用的续传目录。");
      const effectiveApi = values => {
        const settings = Object.fromEntries(values);
        return file === "resources" ? withResources(api.source, Object.fromEntries(api.parsed.values), settings)
          : withResources(api.source, settings, current.shared);
      };
      movedSpool = await checkApiSpool(api, effectiveApi(parsed.values), effectiveApi(next.values));
    }
    const busy = counts => !counts || counts.active || counts.pending || counts.writes;
    async function activityNow() {
      const counts = await activity(token);
      // A verified offline migration has no HTTP health endpoint. Confirm
      // the service's stopped state before offering a normal Save and apply.
      if (!counts && movedSpool && await apiStopped?.()) return { writes: 0, active: 0, pending: 0 };
      return counts;
    }
    if (!manual && action.services.includes("api") && (!saving || apply)) {
      api = file === "api" ? current : await read("api");
      const settings = withResources(api.source, Object.fromEntries(api.parsed?.values || []), api.shared);
      token = !api.source.systemd && Object.hasOwn(processEnv, "UPLOAD_API_TOKEN")
        ? processEnv.UPLOAD_API_TOKEN : settings.UPLOAD_API_TOKEN;
      jobs = await activityNow();
      if (apply && busy(jobs) && !payload.force) {
        throw conflict("API 忙碌或无法确认写入状态。请重新预览，等待完成或明确选择仍要应用。");
      }
    }
    const cms = file === "resources" && action.services.includes("cms") ? await files.open("cms") : null;
    if (cms?.parsed) validate("cms", cms.parsed.values, [], Object.fromEntries(next.values));
    if (apply && action.rebuild) action.rebuild = await checkBuild(source);
    const preview = { file, path: source.path, diff, ...action, jobs, manual };
    // The returned closure is server-only. Re-checks and admission happen
    // inside the Manager operation lock, before any service is interrupted.
    async function commit() {
      const audit = file + " · " + keys.join(", ") + "。";
      await current.write(parsed.content, content, keys, { version: payload.version });
      if (!apply) return { message: "已保存 " + audit + (manual || "重启对应服务后生效。") };
      const attempted = [];
      let reason;
      try {
        for (const service of action.services) {
          // CMS readiness can take minutes. An idle API during admission
          // may have accepted work since then. Leave it running in that case.
          if (service === "api" && attempted.length && !payload.force && busy(await activityNow())) {
            reason = "API 活动状态已改变或无法确认，已取消 API 重启";
            throw conflict(reason);
          }
          attempted.push(service);
          await restart(service, action.rebuild && service === "web", serviceValues(service, next), keys);
        }
      } catch {
        const failed = reason || attempted.at(-1) + " 重启或健康检查失败";
        try { await current.write(content, parsed.content, keys, { rollback: true }); }
        catch {
          // Services already attempted may be stopped or running the new values.
          throw new Error(failed + "，无法自动还原文件，" + attempted.join(", ") + " 可能已停止或使用新配置。请立即检查历史、当前配置和服务状态。" + audit);
        }
        const unhealthy = [];
        for (const service of attempted) {
          if (service === "worker" && !restartWorker) continue;
          try { await restart(service, action.rebuild && service === "web", serviceValues(service, parsed), keys); }
          catch { unhealthy.push(service); }
        }
        if (unhealthy.length) throw new Error(failed + "，文件已还原，以下服务恢复失败：" + unhealthy.join(", ") + "。" + audit);
        if (file === "worker" && !restartWorker) throw new Error(failed + "。已还原旧配置，请检查节点日志。" + audit);
        throw new Error(failed + "。已自动还原旧配置并重启，恢复检查通过。" + audit);
      }
      return { message: "已保存并应用，健康检查通过。" + audit };
    }
    function serviceValues(service, version) {
      const values = Object.fromEntries(version.values);
      if (file === service) return new Map(Object.entries(withResources(source, values, current.shared)));
      if (file !== "resources") return;
      const overrides = service === "cms" ? cms : api;
      if (service !== "web" && overrides?.parsed) {
        const settings = Object.fromEntries(overrides.parsed.values);
        return new Map(Object.entries(withResources(overrides.source, settings, values)));
      }
    }
    return { preview, commit };
  }

  return { view, workerToolPaths, history, prepare, checkImportedSpool };
}

module.exports = { createEnvManager, mediaActivity };
