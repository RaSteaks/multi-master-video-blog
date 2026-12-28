// CMS 12 health checks authenticate without exposing the service account to the UI.
const { directusHealth } = require("./directus-health.cjs");
const { checkSchemaUrl, redactSchemaOutput } = require("./schema-diagnostics.cjs");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { createManagerAuth } = require("./manager-auth.cjs");
const { loginHtml } = require("./manager-login.cjs");
const { createEnvManager } = require("./manager-env.cjs");
const { createEnvFiles, environmentFiles } = require("./manager-env-files.cjs");
const { createWorkerManager } = require("./manager-worker.cjs");
const { workerSection, workerStyles, workerScript } = require("./manager-worker-ui.cjs");
const { windowsStartup } = require("./manager-startup.cjs");
const { conflict, setEnvValues } = require("./manager-env-store.cjs");
const { envSection, envStyles, envScript } = require("./manager-env-ui.cjs");
const { createOperationJournal } = require("./service-operations.cjs");
const { MODE_FILE, readWebMode, writeWebMode } = require("./systemd-web-mode.cjs");
const { createRepoUpdater, COMMIT_ID, SCHEMA_FILES } = require("./manager-repo.cjs");
const {
  runPowerShell: executePowerShell,
  stopProcessesCommand
} = require("./manager-powershell.cjs");
const {
  loadDirectusEnv,
  openDirectusDatabase
} = require("./directus-db-utils.cjs");

const ROOT = path.resolve(__dirname, "..");
const configTransfer = require("./manager-config.cjs").createConfigTransfer(ROOT);
const ROOT_ENV = loadEnvFile(path.join(ROOT, ".env"));
const HOST = managerEnv("MANAGER_HOST", "127.0.0.1");
const PORT = Number(managerEnv("MANAGER_PORT", 8070));
// Directus cold startup can take over a minute on Windows.
const WAIT_MS = Number(managerEnv("MANAGER_WAIT_MS", 90000));
const MANAGER_BASE_PATH = normalizeBasePath(
  managerEnv("MANAGER_BASE_PATH", "/manager")
);
const MANAGER_AUTH_USERNAME =
  managerEnv("MANAGER_AUTH_USERNAME", managerEnv("MANAGER_USER", "admin"));
const MANAGER_AUTH_PASSWORD =
  managerEnv("MANAGER_AUTH_PASSWORD", managerEnv("MANAGER_PASSWORD", ""));
const MANAGER_AUTH_ENABLED = MANAGER_AUTH_PASSWORD.length > 0;
// A PID can be reused, and a 401 can simply mean that a session expired.
const MANAGER_INSTANCE = crypto.randomUUID();
// The public login nonce cannot authorize authenticated management mutations.
const MANAGER_LOGIN_CSRF_TOKEN = crypto.randomBytes(32).toString("hex");
const managerAuth = createManagerAuth({ username: MANAGER_AUTH_USERNAME, password: MANAGER_AUTH_PASSWORD, basePath: MANAGER_BASE_PATH });
const systemd = process.platform === "linux";
const childProcess = require("node:child_process");
const execFileAsync = require("node:util").promisify(childProcess.execFile);
const MANAGER_UNIT = managerEnv("MANAGER_SYSTEMD_UNIT", "video-blog-manager.service");
// --no-block: systemd queues the restart and stops this process (and the client) afterwards.
const MANAGER_RESTART_COMMAND = ["/usr/bin/systemctl", "--no-block", "restart", MANAGER_UNIT];
const WINDOWS_MANAGER_SCRIPT = path.join(ROOT, "deployment", "windows", "manager-service.ps1");
// update-native.sh names each release directory <UTC timestamp>-<12-character commit>.
const RELEASE_LINK = managerEnv("MANAGER_RELEASE_LINK", "/opt/video-blog/current");
const POSTGRES_SERVICE_NAME =
  managerEnv("POSTGRES_SERVICE_NAME", "postgresql-x64-17");
const WEB_MODE_ENV_KEY = "MANAGER_WEB_MODE";
// systemd injects API credentials independently of the Manager's checkout.
// Only write a configured file that the actual service unit consumes.
const API_ENV_LABEL = systemd ? managerEnv("API_ENV_FILE", "/etc/video-blog/api.env") : "apps/api/.env";
const API_ENV_PATH = path.resolve(ROOT, API_ENV_LABEL);
const UPLOAD_TOKEN_PLACEHOLDERS = new Set([
  "__REPLACE_WITH_RANDOM_UPLOAD_TOKEN__",
  "__REPLACE_WITH_RANDOM_ARTICLE_TOKEN__"
]);
const TOKEN_MIN_LENGTH = 24;
const TOKEN_MAX_LENGTH = 256;
let currentWebMode = coerceWebMode(
  managerEnv(WEB_MODE_ENV_KEY, managerEnv("WEB_MODE", "development"))
);

const primaryServices = [
  {
    id: "postgres",
    name: "PostgreSQL",
    category: "Data",
    kind: "windows-service",
    serviceName: POSTGRES_SERVICE_NAME,
    healthLabel: "Directus DB"
  },
  {
    id: "cms",
    name: "Directus CMS",
    category: "CMS",
    kind: "process",
    port: 8055,
    healthUrl: "http://127.0.0.1:8055/server/health",
    openUrl: "http://127.0.0.1:8055/admin/",
    startArgs: ["run", "start:cms"],
    logName: "cms"
  },
  {
    id: "api",
    name: "Upload API",
    category: "Backend",
    kind: "process",
    port: 8060,
    healthUrl: "http://127.0.0.1:8060/health",
    openUrl: "http://127.0.0.1:8060/health",
    startArgs: ["run", "start:api"],
    logName: "api"
  },
  {
    id: "web",
    name: "Frontend Web",
    category: "Frontend",
    kind: "process",
    port: 3000,
    healthUrl: "http://127.0.0.1:3000/",
    openUrl: "http://127.0.0.1:3000/",
    buildArgs: ["run", "build:web"],
    logName: "web"
  }
];

// Ubuntu's postgresql.service is an aggregate oneshot. Control the actual cluster.
if (systemd) {
  for (const service of primaryServices) {
    service.kind = "systemd";
    service.serviceName = service.id === "postgres"
      ? managerEnv("MANAGER_POSTGRES_UNIT", "postgresql@17-main.service")
      : `video-blog-${service.id}.service`;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service$/.test(service.serviceName)) {
      throw new Error("Invalid systemd service name: " + service.serviceName);
    }
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service$/.test(MANAGER_UNIT)) {
    throw new Error("Invalid systemd service name: " + MANAGER_UNIT);
  }
}

const envFiles = createEnvFiles({
  root: ROOT, config: configTransfer, platform: process.platform, processEnv: process.env,
  systemd: systemd && fs.existsSync("/run/systemd/system"),
  managerUnit: MANAGER_UNIT, readUnit: (...args) => readUnit(...args)
});
const workerManager = createWorkerManager({ root: ROOT, files: envFiles, processEnv: process.env, platform: process.platform,
  waitMs: WAIT_MS, readUnit: (...args) => readUnit(...args) });
const serviceMap = new Map([...primaryServices, workerManager.service].map(service => [service.id, service]));
const roles = {
  primary: ["postgres", "cms", "api", "web"],
  worker: ["worker"],
  // Let the node become ready before the API replays its upload journal.
  combined: ["postgres", "cms", "worker", "api", "web"]
};
const roleKey = "MANAGER_SERVER_ROLE";
let serverRole = managerEnv(roleKey, "primary");
if (!Object.hasOwn(roles, serverRole)) throw new Error("Invalid MANAGER_SERVER_ROLE. Expected primary, worker or combined.");
let services = roles[serverRole].map(id => serviceMap.get(id));

function requireService(id) {
  if (!roles[serverRole].includes(id)) throw conflict("当前服务器角色不管理此服务，请刷新页面或切换角色。");
}

function requireConfigRole(file) {
  if (["worker", "cms", "api", "web"].includes(file)) requireService(file);
  if (file === "resources" && serverRole === "worker") throw conflict("纯节点模式不管理主站资源。");
}

async function changeRole(payload) {
  if (typeof payload?.role !== "string" || !Object.hasOwn(roles, payload.role)) {
    throw Object.assign(new Error("无效的服务器角色。"), { statusCode: 400 });
  }
  if (payload.previous !== serverRole) throw conflict("角色已变化，请刷新后重新选择。");
  if (Object.hasOwn(process.env, roleKey)) throw conflict("运行环境已指定服务器角色，请先移除环境覆盖。");
  if ((await readSchemaUpdate(false)).pending) throw conflict("请先完成待恢复的代码更新，再切换服务器角色。");
  if (payload.role === "primary" && serverRole !== "primary") {
    if (await workerManager.assertIdle()) throw conflict("请先停止 Video Worker 再切换到主服务器。");
    if ((await workerManager.startupStatus(true)).enabled) throw conflict("请先关闭节点开机自启。");
  }
  setRootEnvValue(roleKey, payload.role);
  serverRole = payload.role;
  services = roles[serverRole].map(id => serviceMap.get(id));
  repoStatusCache = null;
  return { message: "服务器角色已保存。已运行的服务保持原状。" };
}

const envManager = createEnvManager({
  files: envFiles,
  platform: process.platform,
  workerIdle: () => workerManager.assertIdle(),
  apiStopped: async () => (await getServiceStatus(serviceMap.get("api"))).running === false,
  async checkWorkerSettings(values) {
    const port = Number(values.get("VIDEO_WORKER_PORT") || 8061);
    if (port === PORT) throw conflict("节点端口不能与 Manager 共用。");
    // Use the same source as the editor, including the systemd helper on hosts
    // where Manager cannot read /etc/video-blog/api.env directly.
    const api = serverRole === "combined" ? await envFiles.open("api") : null;
    const settings = Object.fromEntries(api?.parsed?.values || []);
    const env = api && !api.source.systemd ? { ...settings, ...process.env } : settings;
    const tokens = publishingTokens(env);
    if ([MANAGER_AUTH_PASSWORD, tokens.upload, tokens.article].includes(values.get("VIDEO_WORKER_TOKEN"))) {
      throw conflict("必须使用独立的节点令牌，不能复用登录密码或发布令牌。");
    }
    const directory = path.resolve(values.get("VIDEO_WORKER_ROOT"));
    if (directory === ROOT || directory === path.parse(directory).root) throw conflict("请为节点选择独立的工作目录。");
    const media = path.resolve(ROOT, "apps/api", env.MEDIA_ROOT || "../../media");
    for (const target of [media, env.VIDEO_NAS_ROOT, env.VIDEO_UPLOAD_ROOT].filter(Boolean)) {
      const relative = path.relative(target, directory);
      if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) {
        throw conflict("节点工作目录必须位于主站媒体和上传目录之外。");
      }
    }
  },
  processEnv: process.env, checkBuild: checkEnvBuild, restart: restartForEnv, appLaunchBlockReason
});
const operationJournal = createOperationJournal(ROOT);
// Manager runs the code it loaded at startup; a Git update changes only the files on disk.
const loadedCode = new Map();
const repoUpdater = createRepoUpdater({
  root: ROOT, execFile: childProcess.execFile, env: process.env, platform: process.platform,
  gitPath: managerEnv("MANAGER_GIT_PATH", "git"), loadedFiles: () => loadedCode.keys(),
  // Keep classifying later pulls against the contract installed by an earlier one.
  schemaFiles: () => schemaContract?.files || SCHEMA_FILES
});
const REPO_STEP = { id: "repo" };
const LOCAL_UPDATE_UNAVAILABLE = "Pull and update requires Windows PowerShell and npm.cmd. Use Pull only and update services manually on macOS.";
const LOCAL_DEPENDENCY_STEP = "Verify root/CMS dependencies and install any remaining changes before restarting CMS.";
const RETRY_LOCAL_UPDATE = "A local update is incomplete. Use Retry update in Source repository or stack pull-update to finish it first.";
const SCHEMA_UPGRADE_COMMAND = "node scripts/setup-directus-schema.cjs --upgrade-only";
let schemaContract;
let repoStatusCache = null;
let managerRestart = null;
let releaseManagerRestartLock;
let eventLoopMonitor = null;
let eventLoopWindowStartedAt = Date.now();
let activeOperation = null;
async function lockServiceOperations() {
  await fsp.mkdir(path.join(ROOT, "logs"), { recursive: true });
  try {
    return await require("proper-lockfile").lock(path.join(ROOT, "logs", "service-operation"), {
      realpath: false, retries: 0, stale: 120000, update: 10000
    });
  } catch (error) {
    if (error.code === "ELOCKED") {
      error.statusCode = 409;
      error.message = "Another service operation is running in Manager or a startup script. Retry after it finishes.";
    }
    throw error;
  }
}

async function withOperation(label, operation, onStarted, prepare) {
  if (managerRestart?.state === "pending") {
    throw Object.assign(new Error("Manager is restarting. Sign in again after it returns."), { statusCode: 409 });
  }
  if (activeOperation) {
    const error = new Error("Another operation is running: " + activeOperation);
    error.statusCode = 409;
    throw error;
  }
  activeOperation = label;
  let release;
  try {
    release = await lockServiceOperations();
    // A CLI invocation may have changed the persisted mode since Manager started.
    currentWebMode = coerceWebMode(process.env[WEB_MODE_ENV_KEY] || loadEnvFile(path.join(ROOT, ".env"))[WEB_MODE_ENV_KEY] || managerEnv("WEB_MODE", "development"));
    // Validate the reviewed revision and maintenance state under the lock,
    // before acknowledging a long-running restart or build to the browser.
    const prepared = await prepare?.();
    const accepted = await operationJournal.begin(label);
    onStarted?.(accepted);
    try {
      const result = await operation(prepared);
      if (result?.restartManager) {
        // Check the newly installed code only after every service step succeeded.
        // Keep the update result visible if just the restart preflight fails.
        try {
          await operationJournal.step("manager", "preflight", verifyManagerRestart);
          result.message += " Manager restart requested.";
        } catch (error) {
          result.restartManager = false;
          result.message = "Applications updated. Manager restart failed: " + error.message + " " + result.message;
        }
      }
      await operationJournal.finish(null, result);
      if (result?.restartManager) {
        // Finish the journal before handing off, even if the browser has left.
        acceptManagerRestart(release);
        release = null;
        setTimeout(launchManagerRestart, 300);
      }
      return result;
    } catch (error) {
      await operationJournal.finish(error);
      throw error;
    }
  } finally {
    try { if (release) await release(); }
    finally { activeOperation = null; }
  }
}

async function beginManagedOperation(label, task, prepare) {
  // Acknowledge only after acquiring the same lock used by startup scripts.
  // Work survives navigation and no longer depends on a long proxy request.
  return new Promise((resolve, reject) => {
    withOperation(label, task, resolve, prepare).catch(reject);
  });
}

function serviceStep(service, phase, task) {
  if (activeOperation?.startsWith("env:")) {
    // Build/process errors can quote settings. Persist only the failing phase.
    return operationJournal.step(service.id, phase, async () => {
      try { await task(); }
      catch { throw new Error(service.id + " " + phase + " failed."); }
    });
  }
  return operationJournal.step(service.id, phase, task);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function sendHtml(res, body) {
  // Function.toString() preserves CRLF in a Windows checkout. HTML parsers
  // normalize line endings before checking the inline configuration and
  // pairing scripts, so hash and send the same text the browser will see.
  body = body.replace(/\r\n?/g, "\n");
  // Authorize only the exact server-rendered script. Injected scripts, eval,
  // third-party connections and framing are not needed by this local console.
  const scriptHashes = [...body.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => "'sha256-" + crypto.createHash("sha256").update(match[1]).digest("base64") + "'");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; script-src " + (scriptHashes.join(" ") || "'none'")
      + "; script-src-attr 'none'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'"
  });
  res.end(body);
}

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const values = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;

    const key = trimmed.slice(0, separator).trim();
    const value = unquoteEnvValue(trimmed.slice(separator + 1).trim());
    if (key) values[key] = value;
  }

  return values;
}

function unquoteEnvValue(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}

function managerEnv(name, fallback = "") {
  if (Object.prototype.hasOwnProperty.call(process.env, name)) {
    return process.env[name];
  }

  if (Object.prototype.hasOwnProperty.call(ROOT_ENV, name)) {
    return ROOT_ENV[name];
  }

  return fallback;
}

function setRootEnvValue(name, value) {
  setEnvValues(path.join(ROOT, ".env"), { [name]: value }, false, "manager");
  ROOT_ENV[name] = String(value);
}

function configuredToken(value) {
  const token = String(value || "").trim();
  return token && !UPLOAD_TOKEN_PLACEHOLDERS.has(token) ? token : "";
}

function maskedToken(token) {
  if (!token) return "Not configured";
  const fingerprint = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  return `•••••••• · ${fingerprint}`;
}

function apiUsesTokenFile(unit) {
  // systemctl show lists EnvironmentFiles in load order. Later files can
  // override earlier assignments, so require our file to be the last one.
  const last = environmentFiles(unit).at(-1);
  return unit.LoadState === "loaded" && last === API_ENV_PATH;
}

function tokenFileBlockReason(unitMatches) {
  if (systemd && !unitMatches) return "Cannot confirm the API unit's final EnvironmentFile. Check API_ENV_FILE and the service unit.";
  if (!systemd && (process.env.UPLOAD_API_TOKEN !== undefined || process.env.ARTICLE_API_TOKEN !== undefined)) {
    return "The API inherits publishing credentials from the process environment. Update them at their source.";
  }
  const stat = fs.lstatSync(API_ENV_PATH, { throwIfNoEntry: false });
  if (!stat && !systemd) return "";
  if (!stat?.isFile()) return "The API environment file is missing or is not a regular file.";
  fs.accessSync(API_ENV_PATH, fs.constants.R_OK | fs.constants.W_OK);
  fs.accessSync(path.dirname(API_ENV_PATH), fs.constants.W_OK);
  return "";
}

function readPublishingTokens(updates = {}) {
  const saved = fs.existsSync(API_ENV_PATH) ? require("node:util").parseEnv(fs.readFileSync(API_ENV_PATH, "utf8")) : {};
  return publishingTokens({ ...saved, ...updates });
}

function publishingTokens(env) {
  const upload = configuredToken(env.UPLOAD_API_TOKEN);
  // A nonempty article placeholder disables publishing, whereas a blank
  // article setting inherits the upload token. The API distinguishes both.
  const inherited = !env.ARTICLE_API_TOKEN?.trim() && Boolean(upload);
  return { upload, article: inherited ? upload : configuredToken(env.ARTICLE_API_TOKEN), inherited };
}

function uploadTokenStatus(unitMatches) {
  let tokens;
  try {
    const blocked = tokenFileBlockReason(unitMatches);
    if (blocked) return { path: API_ENV_LABEL, blocked, tokens: [] };
    tokens = readPublishingTokens();
  } catch (error) {
    return { path: API_ENV_LABEL, blocked: "Cannot manage this configuration file: " + error.message, tokens: [] };
  }

  return {
    path: API_ENV_LABEL,
    tokens: [
      {
        id: "upload",
        envKey: "UPLOAD_API_TOKEN",
        label: "Video & albums",
        configured: Boolean(tokens.upload),
        inherited: false,
        masked: maskedToken(tokens.upload)
      },
      {
        id: "article",
        envKey: "ARTICLE_API_TOKEN",
        label: "Articles",
        configured: Boolean(tokens.article),
        inherited: tokens.inherited,
        masked: maskedToken(tokens.article)
      }
    ]
  };
}

function validateManagedToken(value, label) {
  const token = String(value || "").trim();
  if (!token) return "";
  if (token.length < TOKEN_MIN_LENGTH || token.length > TOKEN_MAX_LENGTH) {
    const error = new Error(
      `${label} must be ${TOKEN_MIN_LENGTH}-${TOKEN_MAX_LENGTH} characters.`
    );
    error.statusCode = 400;
    throw error;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(token)) {
    const error = new Error(
      `${label} may only contain letters, numbers, hyphens, and underscores.`
    );
    error.statusCode = 400;
    throw error;
  }
  if (UPLOAD_TOKEN_PLACEHOLDERS.has(token)) {
    const error = new Error(`${label} cannot use a disabled placeholder value.`);
    error.statusCode = 400;
    throw error;
  }
  return token;
}

async function readJsonBody(req, maxBytes = 8192) {
  const contentType = String(req.headers["content-type"] || "")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    const error = new Error("Content-Type must be application/json.");
    error.statusCode = 415;
    throw error;
  }

  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (!body || Array.isArray(body) || typeof body !== "object") {
      throw new Error("Request body must be a JSON object.");
    }
    return body;
  } catch {
    // Parser diagnostics may echo credential fragments from malformed input.
    const error = new Error("Invalid JSON request body.");
    error.statusCode = 400;
    throw error;
  }
}

function parseWebMode(value) {
  const token = String(value || "").trim().toLowerCase();
  if (["prod", "production", "start", "start:web"].includes(token)) {
    return "production";
  }
  if (["dev", "development", "dev:web"].includes(token)) {
    return "development";
  }
  return null;
}

function coerceWebMode(value) {
  return parseWebMode(value) || "development";
}

function webModeLabel(mode) {
  return mode === "production" ? "Production" : "Development";
}

function webStartArgs(mode = currentWebMode) {
  return ["run", mode === "production" ? "start:web" : "dev:web"];
}

function webStartScript(mode = currentWebMode) {
  return mode === "production" ? "start:web" : "dev:web";
}

function redirectManager(res, suffix = "") {
  res.writeHead(303, { Location: (MANAGER_BASE_PATH || "") + suffix || "/", "Cache-Control": "no-store" });
  res.end();
}

function localOnly(req) {
  const address = req.socket.remoteAddress;
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

function normalizeBasePath(value) {
  const pathValue = String(value || "").trim();
  if (!pathValue || pathValue === "/") return "";
  return `/${pathValue.replace(/^\/+|\/+$/g, "")}`;
}

function stripManagerBasePath(pathname) {
  if (!MANAGER_BASE_PATH) return pathname;
  if (pathname === MANAGER_BASE_PATH) return "/";
  if (pathname.startsWith(`${MANAGER_BASE_PATH}/`)) {
    return pathname.slice(MANAGER_BASE_PATH.length) || "/";
  }
  return pathname;
}

function isAuthenticated(req) {
  // A reverse proxy is also a loopback peer, so missing credentials must fail closed.
  // Every HTTP client must use the throttled login path; Basic auth would create
  // an alternate unlimited password-guessing path and undermine logout.
  return MANAGER_AUTH_ENABLED && managerAuth.hasSession(req);
}

function requireManagerMutation(req, nonce = managerAuth.csrfToken(req)) {
  const origin = req.headers.origin;
  let sameOrigin = !origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      // Host survives the HTTPS reverse proxy; do not compare against backend HTTP.
      sameOrigin = ["http:", "https:"].includes(parsed.protocol) && parsed.host === req.headers.host;
    } catch { sameOrigin = false; }
  }
  if (!nonce || !sameOrigin || req.headers["sec-fetch-site"] === "cross-site") {
    throw Object.assign(new Error("Invalid management request origin or CSRF token."), { statusCode: 403 });
  }
  if (!timingSafeStringEqual(req.headers["x-manager-csrf"] || "", nonce)) {
    // A different tab can rotate the shared cookie while this page keeps its
    // old nonce. Distinguish that rejection without accepting or replaying work.
    throw Object.assign(new Error("Invalid management request origin or CSRF token."), {
      statusCode: 403, code: "MANAGER_CSRF_MISMATCH"
    });
  }
  if (String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw Object.assign(new Error("Content-Type must be application/json."), { statusCode: 415 });
  }
}

function timingSafeStringEqual(left, right) {
  const leftHash = crypto.createHash("sha256").update(String(left)).digest();
  const rightHash = crypto.createHash("sha256").update(String(right)).digest();
  return crypto.timingSafeEqual(leftHash, rightHash);
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function psArray(values) {
  return `@(${values.map((value) => psQuote(value)).join(",")})`;
}

function runPowerShell(command) {
  return executePowerShell(command, ROOT);
}

async function getPortOwners(port) {
  const command = [
    "$owners = @();",
    "try {",
    `$owners = Get-NetTCPConnection -LocalPort ${port} -ErrorAction SilentlyContinue |`,
    "Where-Object { $_.State -eq 'Listen' -and $_.OwningProcess } |",
    "Select-Object -ExpandProperty OwningProcess -Unique;",
    "} catch {}",
    "if (-not $owners) {",
    `$pattern = '^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$';`,
    "$owners = netstat.exe -ano -p TCP | ForEach-Object {",
    "if ($_ -match $pattern) { [int]$Matches[1] }",
    "} | Sort-Object -Unique;",
    "}",
    "$owners"
  ].join(" ");
  const stdout = await runPowerShell(command);
  return stdout
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}

async function getPortProcessTree(port, recovery = false) {
  const owners = await getPortOwners(port);
  if (!owners.length) return [];
  const command = [
    `$owners = @(${owners.join(",")});`,
    "$processes = Get-CimInstance Win32_Process;",
    "$byId = @{};",
    "$processes | ForEach-Object { $byId[[int]$_.ProcessId] = $_ };",
    "$protected = @{};",
    `$ancestor = ${process.pid};`,
    "while ($ancestor -and $byId.ContainsKey($ancestor) -and -not $protected.ContainsKey($ancestor)) {",
    "$protected[$ancestor] = $true; $ancestor = [int]$byId[$ancestor].ParentProcessId",
    "};",
    "$rows = @();",
    "foreach ($owner in $owners) {",
    "$current = [int]$owner;",
    "$depth = 0;",
    "while ($current -and $byId.ContainsKey($current)) {",
    "if ($protected.ContainsKey($current)) { break };",
    "$proc = $byId[$current];",
    "$name = [string]$proc.Name;",
    "$allowedAncestor = @('node.exe','cmd.exe') -contains $name.ToLowerInvariant();",
    "if ($depth -gt 0 -and -not $allowedAncestor) { break }",
    // For recovery also inspect the cmd.exe wrapper between node src/server.cjs
    // and npm's workspace runner, so the API can be positively identified.
    "if ($depth -gt 0 -and ([string]$proc.CommandLine -notmatch '(?i)(npm(?:-cli\\.js|\\.cmd)|next|directus"
      + (recovery ? "|src[\\\\/]server\\.cjs" : "")
      + ")' -or [string]$proc.CommandLine -match '(?i)(manager-dashboard|service-control|start-all-services|start-services)')) { break };",
    "if (-not ($rows | Where-Object { $_.ProcessId -eq $current })) {",
    "$rows += [pscustomobject]@{",
    "ProcessId = [int]$proc.ProcessId;",
    "ParentProcessId = [int]$proc.ParentProcessId;",
    "Name = $proc.Name;",
    "CommandLine = $proc.CommandLine;",
    "Depth = $depth",
    "}",
    "}",
    "$parentId = [int]$proc.ParentProcessId;",
    "if ($byId.ContainsKey($parentId) -and $byId[$parentId].CreationDate -gt $proc.CreationDate) { break };",
    "if ($parentId -eq $current -or ($rows | Where-Object { $_.ProcessId -eq $parentId })) { break };",
    "$current = $parentId;",
    "$depth++;",
    "}",
    "}",
    "$rows | Sort-Object Depth | ConvertTo-Json -Compress"
  ].join(" ");
  const stdout = await runPowerShell(command);
  if (!stdout) return [];
  const parsed = JSON.parse(stdout);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function checkHttp(url, timeoutMs = 3000, method = "GET", cmsEnv) {
  const started = Date.now();
  try {
    if (url.endsWith("/server/health")) {
      const health = await directusHealth(cmsEnv || loadDirectusEnv(process.env.CMS_ENV_FILE), url.replace(/\/server\/health$/, ""), timeoutMs);
      return { ...health, elapsed: Date.now() - started };
    }
    const response = await fetch(url, { method, cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return {
      ok: response.ok,
      status: response.status,
      elapsed: Date.now() - started
    };
  } catch (error) {
    return {
      ok: false,
      error: error.message,
      elapsed: Date.now() - started
    };
  }
}

function pollServiceHealth(service) {
  // Status polling can run every few seconds. Keep the homepage check for startup and updates.
  if (service.id === "web") return checkHttp(new URL("/favicon.ico", service.healthUrl).href, 3000, "HEAD");
  return checkHttp(service.healthUrl);
}

async function waitForProcessHealth(service, cmsEnv) {
  const started = Date.now();
  let lastError = null;

  while (Date.now() - started < WAIT_MS) {
    const status = await checkHttp(service.healthUrl, Math.max(1, Math.min(3000, WAIT_MS - (Date.now() - started))), "GET", cmsEnv);
    if (status.ok) return status;
    lastError = status.error || `HTTP ${status.status}`;
    await delay(900);
  }

  throw new Error(
    `${service.name} did not become healthy. Last error: ${lastError}`
  );
}

async function waitForPortStopped(service) {
  const started = Date.now();

  while (Date.now() - started < 12000) {
    const owners = await getPortOwners(service.port);
    if (owners.length === 0) return;
    await delay(500);
  }

  throw new Error(`${service.name} did not stop on port ${service.port}.`);
}

async function startProcessService(service, cmsEnv, recover = false) {
  const owners = await getPortOwners(service.port);
  if (owners.length > 0) {
    // A failed launch may still hold the port with the old configuration.
    // Check the startup endpoint (including Web's homepage) before replacing it.
    if (recover && !(await checkHttp(service.healthUrl)).ok) {
      await serviceStep(service, "recovery-stop", () => stopProcessService(service, owners));
    } else {
      if (!recover) await waitForProcessHealth(service, cmsEnv);
      return { ok: true, message: service.name + " is already running.", pids: owners };
    }
  }

  const logDir = path.join(ROOT, "logs");
  await fsp.mkdir(logDir, { recursive: true });
  if (service.id === "web" && currentWebMode === "production" &&
      !fs.existsSync(path.join(ROOT, "apps", "web", ".next", "BUILD_ID"))) {
    throw new Error("No production Web build is available. Use Build + Restart or npm run web:rebuild-restart first.");
  }

  const stdout = path.join(logDir, `${service.logName}.out.log`);
  const stderr = path.join(logDir, `${service.logName}.err.log`);
  const startArgs = service.id === "web" ? webStartArgs() : service.startArgs;
  const pidText = await runPowerShell(
    [
      "$process = Start-Process",
      "-FilePath 'npm.cmd'",
      `-ArgumentList ${psArray(startArgs)}`,
      `-WorkingDirectory ${psQuote(ROOT)}`,
      `-RedirectStandardOutput ${psQuote(stdout)}`,
      `-RedirectStandardError ${psQuote(stderr)}`,
      "-WindowStyle Hidden",
      "-PassThru;",
      "Write-Output $process.Id"
    ].join(" ")
  );

  await waitForProcessHealth(service, cmsEnv);
  return {
    ok: true,
    message:
      service.id === "web"
        ? `Started ${service.name} in ${webModeLabel(currentWebMode)} mode.`
        : `Started ${service.name}.`,
    pid: Number(pidText) || null
  };
}

async function stopProcessService(service, recoveryOwners) {
  const unidentified = () => conflict("Cannot identify the listener on port " + service.port + ". Please stop "
    + (service.id === "api" ? "API" : "Web") + " first, then Retry update.");
  const targets = await getPortProcessTree(service.port, Boolean(recoveryOwners)).catch(error => {
    throw recoveryOwners ? unidentified() : error;
  });
  if (recoveryOwners) {
    // A port and a generic node.exe name do not establish ownership. Match
    // the entry point and the checkout or npm workspace before an automatic stop.
    const listeners = targets.filter(row => row.Depth === 0);
    const entry = service.id === "api" ? /(?:^|[\s"/\\])src[\\/]server\.cjs(?:["\s]|$)/i
      : /[\\/]next[\\/]dist[\\/](?:bin[\\/]next|server[\\/]lib[\\/]start-server\.js)(?:["\s]|$)/i;
    const workspace = "@multi-master-video-blog/" + service.id;
    const root = ROOT.toLowerCase() + path.sep;
    const owned = row => recoveryOwners.includes(row.ProcessId) && /^node\.exe$/i.test(row.Name)
      && entry.test(row.CommandLine) && (row.CommandLine.toLowerCase().includes(root)
        || targets.some(parent => parent.Depth > 0 && parent.CommandLine?.includes(workspace)));
    if (listeners.length !== recoveryOwners.length || !listeners.every(owned)) throw unidentified();
  }
  if (targets.length === 0) {
    await waitForPortStopped(service);
    return { ok: true, message: `${service.name} is already stopped.` };
  }

  const ids = targets.map((target) => Number(target.ProcessId)).filter(Boolean);
  await runPowerShell(stopProcessesCommand(ids));
  await waitForPortStopped(service);
  return { ok: true, message: `Stopped ${service.name}.`, pids: ids };
}

async function buildWeb() {
  const web = serviceMap.get("web");
  const logDir = path.join(ROOT, "logs");
  await fsp.mkdir(logDir, { recursive: true });
  const stdout = path.join(logDir, "web.build.out.log");
  const stderr = path.join(logDir, "web.build.err.log");
  const buildId = path.join(ROOT, "apps", "web", ".next", "BUILD_ID");
  // A failed rebuild must not leave the old readiness marker over partial output.
  // Callers stop Web first because development and production share .next.
  await fsp.rm(buildId, { force: true });
  try {
    const exitCode = await runPowerShell(
      [
        "$process = Start-Process",
        "-FilePath 'npm.cmd'",
        `-ArgumentList ${psArray(web.buildArgs)}`,
        `-WorkingDirectory ${psQuote(ROOT)}`,
        `-RedirectStandardOutput ${psQuote(stdout)}`,
        `-RedirectStandardError ${psQuote(stderr)}`,
        "-WindowStyle Hidden",
        "-Wait",
        "-PassThru;",
        "Write-Output $process.ExitCode"
      ].join(" ")
    );

    if (!/^0$/.test(exitCode)) {
      throw new Error(`Web build failed with exit code ${exitCode}. Check logs/web.build.err.log.`);
    }
    if (!(await fsp.readFile(buildId, "utf8").catch(() => "")).trim()) {
      throw new Error("Web build produced no valid BUILD_ID. Check the Web build logs before retrying.");
    }
  } catch (error) {
    await fsp.rm(buildId, { force: true });
    throw error;
  }
}

async function installAppDependencies() {
  const logDir = path.join(ROOT, "logs");
  await fsp.mkdir(logDir, { recursive: true });
  // Limit installation to API/Web; npm ci would remove the shared node_modules
  // tree while CMS and Manager are still running (and may hold files on Windows).
  // Include build tools even when the controller inherits NODE_ENV=production.
  const workerOnly = serverRole === "worker";
  const args = ["install", "--workspace=@multi-master-video-blog/api",
    ...(workerOnly ? ["--ignore-scripts", "--no-save"] : ["--workspace=@multi-master-video-blog/web"]),
    "--include-workspace-root=false", "--include=dev", "--no-audit", "--no-fund"];
  const exitCode = await runPowerShell([
    "$process = Start-Process", "-FilePath 'npm.cmd'",
    `-ArgumentList ${psArray(args)}`, `-WorkingDirectory ${psQuote(ROOT)}`,
    `-RedirectStandardOutput ${psQuote(path.join(logDir, "app.dependencies.out.log"))}`,
    `-RedirectStandardError ${psQuote(path.join(logDir, "app.dependencies.err.log"))}`,
    "-WindowStyle Hidden", "-Wait", "-PassThru;", "Write-Output $process.ExitCode"
  ].join(" "));
  if (exitCode !== "0") {
    if (workerOnly) throw new Error("Video Worker dependency installation failed. See logs/app.dependencies.err.log and retry.");
    const retry = activeOperation === "pull-update" ? "Retry update" : "Update API + Web";
    throw new Error(`API + Web dependency installation failed with exit code ${exitCode}. API and Web remain stopped. Check logs/app.dependencies.err.log, fix the installation, then choose ${retry}.`);
  }
  return { message: (workerOnly ? "Video Worker" : "API + Web") + " dependencies installed. See logs/app.dependencies.out.log." };
}

async function getWindowsServiceState(serviceName) {
  const command = [
    `$svc = Get-Service -Name ${psQuote(serviceName)} -ErrorAction SilentlyContinue;`,
    "if (-not $svc) { throw 'Windows service not found.' }",
    "$item = [pscustomobject]@{",
    "Name = $svc.Name;",
    "DisplayName = $svc.DisplayName;",
    "Status = $svc.Status.ToString();",
    "StartType = $svc.StartType.ToString()",
    "};",
    "$item | ConvertTo-Json -Compress"
  ].join(" ");

  const stdout = await runPowerShell(command);
  return JSON.parse(stdout);
}

async function waitForWindowsService(serviceName, expectedStatus) {
  const command = [
    `$deadline = (Get-Date).AddSeconds(${Math.ceil(WAIT_MS / 1000)});`,
    "do {",
    `$svc = Get-Service -Name ${psQuote(serviceName)} -ErrorAction Stop;`,
    `if ($svc.Status -eq ${psQuote(expectedStatus)}) { Write-Output $svc.Status; exit 0 }`,
    "Start-Sleep -Milliseconds 700;",
    "} while ((Get-Date) -lt $deadline);",
    `throw "Service did not reach ${expectedStatus}."`
  ].join(" ");
  await runPowerShell(command);
}

async function startWindowsService(service) {
  const state = await getWindowsServiceState(service.serviceName).catch(() => null);
  if (state?.Status === "Running") {
    return { ok: true, message: `${service.name} is already running.` };
  }

  await controlWindowsService(service, "Start-Service");
  await waitForWindowsService(service.serviceName, "Running");
  return { ok: true, message: `Started ${service.name}.` };
}

async function stopWindowsService(service) {
  const state = await getWindowsServiceState(service.serviceName).catch(() => null);
  if (state?.Status === "Stopped") {
    return { ok: true, message: `${service.name} is already stopped.` };
  }

  await controlWindowsService(service, "Stop-Service", " -Force");
  await waitForWindowsService(service.serviceName, "Stopped");
  return { ok: true, message: `Stopped ${service.name}.` };
}

async function controlWindowsService(service, command, options = "") {
  try {
    await runPowerShell(
      command + " -Name " + psQuote(service.serviceName) + options + " -ErrorAction Stop"
    );
  } catch (error) {
    throw new Error(
      command + " failed for " + service.serviceName + ". " +
      "If access is denied, restart the Service Manager from an Administrator PowerShell " +
      "with npm run manager:restart, then retry. " +
      (error.stderr || error.message)
    );
  }
}

async function getProcessServiceStatus(service) {
  const [owners, httpStatus] = await Promise.all([
    getPortOwners(service.port).catch(() => []),
    pollServiceHealth(service)
  ]);
  const running = owners.length > 0 || httpStatus.status != null;

  const status = {
    id: service.id,
    name: service.name,
    category: service.category,
    kind: service.kind,
    port: service.port,
    healthUrl: service.healthUrl,
    openUrl: service.openUrl,
    running,
    pids: owners,
    healthy: httpStatus.ok,
    status: httpStatus.status || null,
    error: httpStatus.error || null,
    elapsed: httpStatus.elapsed,
    logName: service.logName
  };

  if (service.id === "web") {
    status.mode = currentWebMode;
    status.modeLabel = webModeLabel(currentWebMode);
    status.startScript = webStartScript(currentWebMode);
  }

  return status;
}

async function getWindowsServiceStatus(service, databaseStatus) {
  try {
    const state = await getWindowsServiceState(service.serviceName);
    const running = state.Status === "Running";
    return {
      id: service.id,
      name: service.name,
      category: service.category,
      kind: service.kind,
      serviceName: service.serviceName,
      running,
      healthy: running && databaseStatus.healthy,
      status: state.Status,
      startType: state.StartType,
      displayName: state.DisplayName,
      healthLabel: service.healthLabel,
      error: running ? databaseStatus.error || null : null
    };
  } catch (error) {
    return {
      id: service.id,
      name: service.name,
      category: service.category,
      kind: service.kind,
      serviceName: service.serviceName,
      running: false,
      healthy: false,
      status: "Missing",
      error: cleanPowerShellError(error)
    };
  }
}

async function readUnit(unit, properties) {
  const { stdout } = await execFileAsync("/usr/bin/systemctl", ["show", "--property=" + properties, unit], { timeout: 5000 })
    .catch(error => {
      // An optional build unit may be absent. Some systemctl versions return
      // a nonzero status along with an explicit not-found property.
      if (/^LoadState=not-found$/m.test(error.stdout)) return { stdout: error.stdout };
      throw error;
    });
  // ExecStart itself contains '=' signs. Keep everything after the first delimiter.
  const result = {};
  for (const line of stdout.trim().split("\n").filter(Boolean)) {
    const delimiter = line.indexOf("=");
    const key = line.slice(0, delimiter);
    // Some versions print EnvironmentFiles once per directive, in load order.
    const prefix = key === "EnvironmentFiles" && result[key] ? result[key] + " " : "";
    result[key] = prefix + line.slice(delimiter + 1);
  }
  return result;
}

const WEB_BUILD_UNIT = "video-blog-web-build.service";
const WEB_MODE_SETUP = "Enable Linux Web mode switching as described in docs/linux-deployment.md.";

async function systemdWebMode(unit) {
  const managed = /\brun-service\.cjs managed-web(?:\s|$)/.test(unit.ExecStart || "");
  if (managed) {
    const writable = await fsp.access(path.dirname(MODE_FILE), fs.constants.W_OK | fs.constants.X_OK).then(() => true, () => false);
    return { mode: readWebMode(MODE_FILE), modeSwitchAvailable: writable && unit.LoadState === "loaded" && Boolean(unit.User) && !["root", "0"].includes(unit.User) };
  }
  const command = unit.ExecStart || "";
  let mode = null;
  if (/\b(?:dev:web|next dev)\b/.test(command) || /\bnpm (?:run )?dev(?:\s|$)/.test(command)) mode = "development";
  if (/\b(?:start:web|start:linux:web|next start|run-service\.cjs web)\b/.test(command) || /\bnpm (?:run )?start(?:\s|$)/.test(command)) mode = "production";
  return { mode, modeSwitchAvailable: false };
}

async function getSystemdStatus(service, database) {
  const status = { id: service.id, name: service.name, category: service.category,
    kind: service.kind, serviceName: service.serviceName, openUrl: service.openUrl,
    port: service.port, running: false, healthy: false };
  try {
    const properties = "LoadState,ActiveState,SubState,MainPID" + (service.id === "api" ? ",EnvironmentFiles" : "");
    const state = await readUnit(service.serviceName, service.id === "web" ? properties + ",ExecStart,User" : properties);
    if (service.id === "api") status.tokenFileMatches = apiUsesTokenFile(state);
    status.unitState = state.LoadState === "loaded" ? state.ActiveState : state.LoadState;
    status.subState = state.SubState;
    status.pids = Number(state.MainPID) > 0 ? [Number(state.MainPID)] : [];
    status.running = state.LoadState === "loaded" && state.ActiveState === "active";
    if (status.running) {
      const health = service.id === "postgres" ? { ok: database.healthy, error: database.error }
        : await pollServiceHealth(service);
      status.healthy = health.ok;
      status.error = health.error;
      status.status = health.status;
    }
    if (service.id === "web") Object.assign(status, await systemdWebMode(state));
  } catch (error) {
    status.unitState = "unknown";
    status.error = error.message;
  }
  return status;
}

async function controlSystemd(service, action, cmsEnv) {
  // sudoers grants these exact commands only; never launch a second process on the port.
  await execFileAsync("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", action, service.serviceName],
    { timeout: Math.max(WAIT_MS, 120000) });
  if (action !== "stop" && service.healthUrl) await waitForProcessHealth(service, cmsEnv);
  return { message: `${service.serviceName}: ${action} completed.` };
}

async function checkWebBuildUnit(unit) {
  const build = await readUnit(WEB_BUILD_UNIT, "LoadState,User,WorkingDirectory,ExecStart");
  if (build.LoadState !== "loaded" || !build.User || ["root", "0"].includes(build.User) || build.User !== unit.User || build.WorkingDirectory !== unit.WorkingDirectory ||
      !/\brun-service\.cjs build(?:\s|$)/.test(build.ExecStart || "")) {
    throw new Error("Install the Web build unit with the same User and WorkingDirectory as Web. " + WEB_MODE_SETUP);
  }
  const memory = await fsp.readFile("/proc/meminfo", "utf8");
  if (Number(memory.match(/^MemTotal:\s+(\d+)/m)?.[1]) <= 2 * 1024 ** 2 &&
      Number(memory.match(/^SwapTotal:\s+(\d+)/m)?.[1]) < 2 * 1024 ** 2) {
    throw new Error("A production build on a 2 GiB host requires at least 2 GiB of swap. Web was not stopped.");
  }
  await execFileAsync("/usr/bin/sudo", ["-n", "-l", "/usr/bin/systemctl", "start", WEB_BUILD_UNIT], { timeout: 5000 });
}

function buildSystemdWeb() {
  return execFileAsync("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "start", WEB_BUILD_UNIT], { timeout: 31 * 60_000 });
}

async function checkEnvBuild(source) {
  if (!systemd) return currentWebMode === "production";
  try {
    const web = await readUnit(serviceMap.get("web").serviceName, "LoadState,User,WorkingDirectory,ExecStart,EnvironmentFiles");
    const { mode } = await systemdWebMode(web);
    if (mode === "development") return false;
    const build = await readUnit(WEB_BUILD_UNIT, "EnvironmentFiles");
    const runtimeFiles = environmentFiles(web);
    const buildFiles = environmentFiles(build);
    if (mode !== "production" || !runtimeFiles.includes(source.path) || runtimeFiles.length !== buildFiles.length ||
        runtimeFiles.some((file, index) => file !== buildFiles[index])) throw conflict(WEB_MODE_SETUP);
    await checkWebBuildUnit(web);
    return true;
  } catch {
    throw conflict("Web 构建预检失败，请核对运行模式、构建单元的环境文件、sudoers 和 swap。");
  }
}

async function restartForEnv(id, rebuild, values, keys) {
  if (rebuild && systemd) {
    return rebuildSystemdWeb();
  }
  // The helper may be the only reader of cms.env. Probe the credentials
  // from the version being activated, including during automatic recovery.
  let cmsEnv;
  if (id === "cms" && values) {
    const saved = Object.fromEntries(values);
    cmsEnv = systemd ? { ...process.env, ...saved } : { ...saved, ...process.env };
  }
  await handleAction(id, rebuild ? "rebuild-restart" : "restart", cmsEnv);
  if (id === "api" && values && keys.some(key => ["UPLOAD_API_TOKEN", "ARTICLE_API_TOKEN"].includes(key))) {
    const saved = Object.fromEntries(values);
    const tokens = publishingTokens(systemd ? saved : { ...saved, ...process.env });
    if (tokens.upload || tokens.article) await verifyPublishing(serviceMap.get(id), tokens);
  }
}

// Both callers validate the build unit before taking the site offline.
async function rebuildSystemdWeb() {
  await handleAction("web", "stop");
  await serviceStep(serviceMap.get("web"), "build", buildSystemdWeb);
  return handleAction("web", "start");
}

async function switchSystemdWeb(web, nextMode) {
  const unit = await readUnit(web.serviceName, "LoadState,ActiveState,User,WorkingDirectory,ExecStart");
  const { mode: previousMode, modeSwitchAvailable } = await systemdWebMode(unit);
  if (!modeSwitchAvailable) throw new Error(WEB_MODE_SETUP);
  if (previousMode === nextMode) return { ok: true, mode: nextMode, message: "Web is already in " + webModeLabel(nextMode) + " mode." };
  if (!["active", "inactive", "failed"].includes(unit.ActiveState)) throw new Error("Wait for the Web service operation to finish.");
  if (nextMode === "production") await checkWebBuildUnit(unit);
  // Fail before stopping Web if the Manager cannot persist the selection.
  await writeWebMode(MODE_FILE, previousMode);
  await serviceStep(web, "stop", () => controlSystemd(web, "stop"));
  try {
    if (nextMode === "production") {
      await serviceStep(web, "build", buildSystemdWeb);
    }
    await writeWebMode(MODE_FILE, nextMode);
    await serviceStep(web, "start", () => controlSystemd(web, "start"));
  } catch (error) {
    try {
      await serviceStep(web, "recovery-stop", () => controlSystemd(web, "stop"));
      await writeWebMode(MODE_FILE, previousMode);
      if (unit.ActiveState === "active") await serviceStep(web, "recovery-start", () => controlSystemd(web, "start"));
    } catch (recovery) {
      throw new Error("Web switch failed: " + error.message + ". Recovery failed: " + recovery.message);
    }
    const recovered = unit.ActiveState === "active" ? "Web restarted in its previous mode." : "Previous mode restored. Web is stopped.";
    throw new Error("Web switch failed: " + error.message + ". " + recovered);
  }
  return { ok: true, mode: nextMode, message: "Web switched to " + webModeLabel(nextMode) + " and passed its HTTP health check." };
}

async function getServiceStatus(service, databaseStatus) {
  if (service.id === "worker") return workerManager.status();
  if (systemd) return getSystemdStatus(service, databaseStatus);
  if (service.kind === "windows-service") {
    return getWindowsServiceStatus(service, databaseStatus);
  }

  return getProcessServiceStatus(service);
}

async function getDatabaseStatus() {
  if (serverRole === "worker") return null;
  let db = null;

  try {
    db = await openDirectusDatabase(loadDirectusEnv(process.env.CMS_ENV_FILE), { connectionTimeoutMillis: 3000, query_timeout: 3000, statement_timeout: 3000 });
    const tables = await db.listTables();
    const projects = await countTableRows(db, "video_projects", tables);
    const masters = await countTableRows(db, "video_masters", tables);
    const posts = await countTableRows(db, "posts", tables);

    return {
      id: "database",
      name: db.name,
      healthy: true,
      running: true,
      path: db.path,
      tables: tables.length,
      posts,
      projects,
      masters
    };
  } catch (error) {
    return {
      id: "database",
      name: "Directus Database",
      healthy: false,
      running: false,
      path: process.env.CMS_ENV_FILE || "apps/cms/directus/.env",
      error: error.message
    };
  } finally {
    if (db) {
      await db.close().catch(() => {});
    }
  }
}

async function countTableRows(db, table, tables) {
  if (!tables.includes(table)) {
    return "N/A";
  }

  const row = await db.get(`select count(*) as count from ${db.tableRef(table)}`);
  return Number(row.count);
}

function managerStatus() {
  return {
    id: "manager",
    name: "Service Manager",
    host: HOST,
    port: PORT,
    basePath: MANAGER_BASE_PATH,
    authEnabled: MANAGER_AUTH_ENABLED,
    pid: process.pid,
    uptime: Math.round(process.uptime()),
    node: process.version,
    platform: process.platform,
    role: serverRole,
    roleLocked: Object.hasOwn(process.env, roleKey),
    activeOperation,
    restart: managerRestart
  };
}

async function managerRuntime() {
  const [supervisor, changedCode] = await Promise.all([managerSupervisor(), loadedCodeChanges()]);
  const memory = process.memoryUsage();
  return { supervisor, changedCode, rss: memory.rss, heapUsed: memory.heapUsed, eventLoop: readEventLoopDelay() };
}

function snapshotLoadedCode() {
  for (const file of Object.keys(require.cache || {})) {
    const name = path.relative(ROOT, file);
    if (!name || name.startsWith("..") || path.isAbsolute(name) || name.split(path.sep).includes("node_modules")) continue;
    try {
      const stat = fs.statSync(file);
      const seen = { size: stat.size, mtimeMs: stat.mtimeMs, hash: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
      loadedCode.set(name.split(path.sep).join("/"), { file, hash: seen.hash, seen });
    } catch {}
  }
}

async function loadedCodeChanges() {
  const changed = [];
  await Promise.all([...loadedCode].map(async ([name, entry]) => {
    try {
      const stat = await fsp.stat(entry.file);
      if (stat.size !== entry.seen.size || stat.mtimeMs !== entry.seen.mtimeMs) {
        // Hash only after a stat change, so polling stays cheap.
        entry.seen = { size: stat.size, mtimeMs: stat.mtimeMs, hash: crypto.createHash("sha256").update(await fsp.readFile(entry.file)).digest("hex") };
      }
      if (entry.seen.hash !== entry.hash) changed.push(name);
    } catch { changed.push(name); }
  }));
  return changed.sort();
}

function readEventLoopDelay() {
  if (!eventLoopMonitor) return null;
  const delay = { p99Ms: Math.round(eventLoopMonitor.percentile(99) / 1e5) / 10, maxMs: Math.round(eventLoopMonitor.max / 1e5) / 10 };
  if (Date.now() - eventLoopWindowStartedAt > 60000) {
    eventLoopMonitor.reset();
    eventLoopWindowStartedAt = Date.now();
  }
  return delay;
}

async function managerSupervisor() {
  if (systemd) {
    const supervisor = { kind: "systemd", unit: MANAGER_UNIT, canRestart: false };
    try {
      const state = await readUnit(MANAGER_UNIT, "LoadState,ActiveState,SubState,MainPID,NRestarts,ControlGroup");
      supervisor.unitState = state.LoadState === "loaded" ? state.ActiveState : state.LoadState;
      supervisor.subState = state.SubState;
      supervisor.mainPid = Number(state.MainPID) || null;
      supervisor.restarts = Number(state.NRestarts) || 0;
      // npm or a shell can own MainPID while the actual Manager runs in the same unit.
      supervisor.canRestart = supervisor.mainPid === process.pid
        || (supervisor.mainPid !== null && await managerInUnitCgroup(state.ControlGroup));
      if (!supervisor.canRestart) supervisor.reason = "Cannot confirm this Manager belongs to " + MANAGER_UNIT + ". Restart it where it was started.";
    } catch (error) {
      supervisor.unitState = "unknown";
      supervisor.reason = "Cannot read " + MANAGER_UNIT + ": " + error.message;
    }
    return supervisor;
  }
  if (process.platform === "win32") {
    const canRestart = fs.existsSync(WINDOWS_MANAGER_SCRIPT);
    return { kind: "windows-process", script: "deployment/windows/manager-service.ps1", canRestart,
      reason: canRestart ? undefined : "deployment/windows/manager-service.ps1 is missing." };
  }
  return { kind: "foreground", canRestart: false, reason: "Restart Manager from the terminal that started it." };
}

async function managerInUnitCgroup(unitGroup) {
  if (!unitGroup?.startsWith("/") || unitGroup === "/") return false;
  // Only the unified (v2) or systemd (v1) hierarchy identifies the owning service.
  const groups = await fsp.readFile("/proc/self/cgroup", "utf8").catch(() => "");
  return groups.split("\n").some(line => {
    const group = /^(?:0::|\d+:name=systemd:)(\/.*)$/.exec(line)?.[1];
    return group === unitGroup || Boolean(group?.startsWith(unitGroup + "/"));
  });
}

async function requestManagerRestart() {
  if (activeOperation || managerRestart?.state === "pending") {
    throw Object.assign(new Error("Wait for the running operation to finish before restarting Manager."), { statusCode: 409 });
  }
  const release = await lockServiceOperations();
  try {
    await verifyManagerRestart();
    return acceptManagerRestart(release);
  } catch (error) {
    await release();
    throw error;
  }
}

function acceptManagerRestart(release) {
  managerRestart = { state: "pending", pid: process.pid, requestedAt: new Date().toISOString() };
  releaseManagerRestartLock = release;
  return { ...managerRestart };
}

async function verifyManagerRestart() {
  const supervisor = await managerSupervisor();
  if (!supervisor.canRestart) throw Object.assign(new Error(supervisor.reason), { statusCode: 400 });
  // A pull can bring Manager code that no longer loads. Refuse while this process
  // can still report it, instead of stopping the only Manager.
  try {
    // Never pass credentials on the command line. Refuse a handoff that would
    // disable login or strand this browser at the old management address.
    const probe = `
      const next = require(process.argv[1]).managerStatus();
      if (!next.authEnabled) process.exit(41);
      if (JSON.stringify([next.host, next.port, next.basePath]) !== process.argv[2]) process.exit(42);
    `;
    await execFileAsync(process.execPath, ["-e", probe, path.join(ROOT, "scripts", "manager-dashboard.cjs"),
      JSON.stringify([HOST, PORT, MANAGER_BASE_PATH])],
      { cwd: ROOT, timeout: 30000, windowsHide: true });
  } catch (error) {
    if (error.code === 41) throw conflict("The new configuration disables Manager login. Set MANAGER_AUTH_PASSWORD before restarting.");
    if (error.code === 42) throw conflict("The Manager address or base path changed. Check the proxy and restart from the original launcher.");
    // This can also become a persistent update step. Raw stderr may contain
    // source lines or configuration values, so retain only the error kind.
    const kind = String(error.stderr || "").match(/^([a-zA-Z]*Error):/m)?.[1];
    const reason = error.killed ? "The check timed out." : (kind || "Load error") + ". Check the Manager code and dependencies.";
    throw conflict("The Manager code on disk does not load, so Manager was not restarted.\n" + reason);
  }
  if (systemd) {
    try {
      // sudo -l checks the exact sudoers grant without running the restart.
      await execFileAsync("/usr/bin/sudo", ["-n", "-l", ...MANAGER_RESTART_COMMAND], { timeout: 5000 });
    } catch {
      throw Object.assign(new Error("sudo does not allow '" + MANAGER_RESTART_COMMAND.join(" ") + "' for this account. Install the updated deployment/linux/manager.sudoers."), { statusCode: 403 });
    }
  }
}

async function launchManagerRestart() {
  const attempt = managerRestart;
  const release = releaseManagerRestartLock;
  releaseManagerRestartLock = null;
  let launcher;
  const fail = error => {
    if (managerRestart !== attempt) return;
    managerRestart = { ...managerRestart, state: "failed", message: "Manager restart failed: " + cleanPowerShellError(error) };
  };
  try {
    // Either supervisor can kill this process before an exit callback runs.
    // Drop the disk lock first so the successor never inherits a stale lock.
    // The pending state still blocks HTTP mutations until this process exits.
    await release();
    if (systemd) {
      await execFileAsync("/usr/bin/sudo", ["-n", ...MANAGER_RESTART_COMMAND], { timeout: 15000 });
    } else {
      const logFile = path.join(ROOT, "logs", "manager.restart.log");
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const output = fs.openSync(logFile, "w");
      try {
        fs.writeSync(output, "[" + attempt.requestedAt + "] Launching PowerShell for Manager PID " + process.pid + " on port " + PORT + ".\n");
        // The detached PowerShell outlives this process: it stops Manager, waits for
        // the port to close and starts the successor, exactly like npm run manager:restart.
        launcher = childProcess.spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", WINDOWS_MANAGER_SCRIPT,
          "restart", "-Port", String(PORT), "-ExpectedPid", String(process.pid), "-NodePath", process.execPath],
          { cwd: ROOT, detached: true, windowsHide: true, stdio: ["ignore", output, output] });
        launcher.once("error", fail);
        launcher.once("exit", (code, signal) => {
          // A successful handoff kills this process before the launcher exits.
          fail(new Error("Windows launcher exited (" + (code ?? signal) + ") while Manager was still running. Check logs/manager.restart.log."));
        });
        launcher.unref();
      } finally {
        fs.closeSync(output);
      }
    }
  } catch (error) {
    fail(error);
    return;
  }
  setTimeout(() => {
    if (managerRestart !== attempt) return;
    if (!launcher) return fail(new Error("Manager is still running after 60 s. Check the Manager unit journal."));
    // A stalled launcher must not resume and stop this PID after a retry.
    const stopped = launcher.kill();
    fail(new Error("Manager is still running after 60 s. Windows launcher " +
      (stopped ? "was cancelled." : "could not be confirmed stopped.") + " Check logs/manager.restart.log."));
  }, 60000).unref();
}

async function allStatus() {
  const database = serverRole === "worker" ? null : await getDatabaseStatus();
  const [serviceStatuses, runtime] = await Promise.all([
    Promise.all(services.map((service) => getServiceStatus(service, database))),
    managerRuntime()
  ]);

  const api = serviceStatuses.find(item => item.id === "api");
  if (api?.healthy) {
    // An older API can still serve the blog without the task monitor.
    try { api.monitor = await workerManager.connection(serviceMap.get("api").healthUrl, { action: "monitor" }); }
    catch (error) { api.monitorError = error.message; }
  }
  return {
    updatedAt: new Date().toISOString(),
    manager: { ...managerStatus(), ...runtime },
    services: serviceStatuses,
    database,
    uploadTokens: serverRole === "worker" ? null : uploadTokenStatus(serviceStatuses.find(service => service.id === "api")?.tokenFileMatches),
    operation: await operationJournal.read()
  };
}

function migrationBlockReason(schema) {
  if (schema.signatureError && (schema.applied || schema.pending || schema.required)) return schema.signatureError;
  if (schema.pending?.impact.schema && !schema.pending.completed.includes("schema:migrate")) {
    return "CMS migration incomplete. Choose Retry update in Source repository before starting API and Web.";
  }
  if (schema.required) return "Choose Apply schema in Source repository before starting API and Web.";
  return "";
}

async function appLaunchBlockReason() {
  if (process.platform !== "win32" || serverRole === "worker") return "";
  return migrationBlockReason(await readSchemaUpdate("confirmed"));
}

async function requireAppLaunch() {
  const reason = await appLaunchBlockReason();
  if (reason) throw conflict(reason);
}

async function handleAction(serviceId, action, cmsEnv, recover = false) {
  const service = serviceMap.get(serviceId);
  if (!service) {
    const error = new Error(`Unknown service: ${serviceId}`);
    error.statusCode = 404;
    throw error;
  }

  requireService(serviceId);
  if (serviceId === "worker" && ["start", "stop", "restart"].includes(action)) {
    if (action === "restart") await workerManager.assertIdle({ restarting: true });
    if (action !== "start") {
      const result = await serviceStep(service, "stop", workerManager.stop);
      if (action === "stop") return result;
    }
    return serviceStep(service, "start", workerManager.start);
  }
  if (systemd && ["start", "stop", "restart"].includes(action)) {
    return serviceStep(service, action, () => controlSystemd(service, action, cmsEnv));
  }
  if (systemd && serviceId === "web" && action === "rebuild-restart") {
    const unit = await readUnit(service.serviceName, "LoadState,User,WorkingDirectory,ExecStart");
    if (unit.LoadState !== "loaded" || (await systemdWebMode(unit)).mode !== "production") {
      throw conflict("Build + Restart requires a Production Web unit.");
    }
    await checkWebBuildUnit(unit);
    return rebuildSystemdWeb();
  }

  if (service.kind === "windows-service") {
    if (action === "start") return serviceStep(service, "start", () => startWindowsService(service));
    if (action === "stop") return serviceStep(service, "stop", () => stopWindowsService(service));
    if (action === "restart") {
      await serviceStep(service, "stop", () => stopWindowsService(service));
      return serviceStep(service, "start", () => startWindowsService(service));
    }
  }

  if (service.kind === "process") {
    if (action !== "stop" && ["api", "web"].includes(serviceId)) await requireAppLaunch();
    if (action === "start") return serviceStep(service, "start", () => startProcessService(service, cmsEnv, recover));
    if (action === "stop") return serviceStep(service, "stop", () => stopProcessService(service));
    if (action === "restart") {
      await serviceStep(service, "stop", () => stopProcessService(service));
      return serviceStep(service, "start", () => startProcessService(service, cmsEnv));
    }
    if (action === "rebuild-restart" && service.id === "web") {
      if (currentWebMode !== "production") {
        const error = new Error("Build + Restart requires Production mode. Development uses Restart and hot reload.");
        error.statusCode = 400;
        throw error;
      }
      await serviceStep(service, "stop", () => stopProcessService(service));
      await serviceStep(service, "build", buildWeb);
      return serviceStep(service, "start", () => startProcessService(service));
    }
  }

  const error = new Error(`Unsupported action: ${action}`);
  error.statusCode = 400;
  throw error;
}

async function handleWebModeChange(modeValue) {
  requireService("web");
  const nextMode = parseWebMode(modeValue);
  if (!nextMode) {
    const error = new Error(`Unsupported web mode: ${modeValue}`);
    error.statusCode = 400;
    throw error;
  }

  const web = serviceMap.get("web");
  if (systemd) return switchSystemdWeb(web, nextMode);
  if (nextMode === currentWebMode) {
    return {
      ok: true,
      mode: currentWebMode,
      message: `Frontend Web is already in ${webModeLabel(currentWebMode)} mode.`
    };
  }

  await requireAppLaunch();
  const previousMode = currentWebMode;
  // Stop before next build: both modes share the .next output directory.
  await serviceStep(web, "stop", () => stopProcessService(web));
  try {
    if (nextMode === "production") await serviceStep(web, "build", buildWeb);
    currentWebMode = nextMode;
    await serviceStep(web, "start", () => startProcessService(web));
    setRootEnvValue(WEB_MODE_ENV_KEY, nextMode);
    // The persisted selection supersedes the startup override. Future operations
    // read the file so switches from other processes remain visible too.
    delete process.env[WEB_MODE_ENV_KEY];
  } catch (error) {
    currentWebMode = previousMode;
    let recovery = "Previous mode restored and restarted.";
    try {
      await serviceStep(web, "recovery-stop", () => stopProcessService(web));
      // Development uses the same .next directory, so rebuilding is required to
      // restore Production after a failed mode switch, not on ordinary Restart.
      if (previousMode === "production") await serviceStep(web, "recovery-build", buildWeb);
      await serviceStep(web, "recovery-start", () => startProcessService(web));
    } catch (recoveryError) {
      recovery = "Previous mode retained, but recovery failed: " + cleanPowerShellError(recoveryError);
    }
    throw new Error("Mode switch failed: " + cleanPowerShellError(error) + ". " + recovery);
  }

  return {
    ok: true,
    mode: currentWebMode,
    message: `Frontend Web switched to ${webModeLabel(currentWebMode)} mode and restarted.`
  };
}

async function handleUploadTokenChange(payload) {
  requireService("api");
  const updates = {};
  const uploadToken = validateManagedToken(
    payload.uploadToken,
    "Video and album token"
  );
  const articleToken = validateManagedToken(
    payload.articleToken,
    "Article token"
  );

  if (uploadToken) {
    updates.UPLOAD_API_TOKEN = uploadToken;
  }

  if (payload.articleUsesUploadToken === true) {
    updates.ARTICLE_API_TOKEN = "";
  } else if (articleToken) {
    updates.ARTICLE_API_TOKEN = articleToken;
  }

  // Recheck under the operation lock. A page may have been open during a
  // deployment that changed the service's environment file.
  const api = serviceMap.get("api");
  const matches = systemd && apiUsesTokenFile(await readUnit(api.serviceName, "LoadState,EnvironmentFiles"));
  const blocked = tokenFileBlockReason(matches);
  if (blocked) throw Object.assign(new Error(blocked), { statusCode: 409 });
  // Verify the intended settings, not whatever the file happens to contain after
  // the write. An empty article setting would silently inherit a rotated token.
  const tokens = readPublishingTokens(updates);
  if (payload.articleUsesUploadToken !== undefined && payload.articleUsesUploadToken !== tokens.inherited) {
    const message = tokens.inherited
      ? "Enter a separate article token or enable token sharing."
      : "Configure a video and album token before enabling token sharing.";
    throw Object.assign(new Error(message), { statusCode: 400 });
  }
  if (Object.keys(updates).length === 0) {
    throw Object.assign(new Error("Enter at least one new token or enable token sharing."), { statusCode: 400 });
  }
  await requireAppLaunch();
  setEnvValues(API_ENV_PATH, updates, systemd);
  try {
    await handleAction("api", "restart");
  } catch (error) {
    throw Object.assign(new Error("Token settings were saved, but the Upload API could not restart: " + cleanPowerShellError(error)),
      { statusCode: 502, restartOk: false });
  }
  await verifyPublishing(api, tokens);

  return {
    ok: true,
    restartOk: true,
    verified: true,
    message: "Token settings saved. Upload API restarted and publishing credentials verified.",
    uploadTokens: uploadTokenStatus(matches)
  };
}

async function verifyPublishing(api, tokens) {
  // Never follow redirects or forward credentials to a client-selected URL.
  // Older API versions only return liveness, which is not proof of rotation.
  try {
    const response = await fetch(api.healthUrl, {
      headers: {
        "X-Verify-Publishing": tokens.inherited ? "shared" : "separate",
        "X-Upload-Token": tokens.upload,
        "X-Article-Token": tokens.article
      },
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Configuration mismatch");
    }
    if ((await response.json()).publishingVerified !== true) throw new Error("Unsupported API");
  } catch (cause) {
    throw Object.assign(new Error("Token settings saved and API restarted, but activation is unconfirmed. Check the API version and environment overrides.", { cause }),
      { statusCode: 502, restartOk: true });
  }
}

function localUpdateBlockReason(impact) {
  if (process.platform !== "win32") return LOCAL_UPDATE_UNAVAILABLE;
  // A CMS restart can wait unless the migration needs the new runtime first.
  if (impact.schema && impact.cmsRuntime) return "CMS runtime or root/CMS dependencies changed. Choose Pull only, install any required dependencies and restart CMS, then choose Apply schema.";
  return "";
}

// Workers run the same media implementation as the API. Keep the original
// schema obligation for a later switch to primary without touching a CMS here.
function roleImpact(impact) {
  if (serverRole === "primary") return impact;
  const worker = Boolean(impact.worker || impact.api || impact.dependencies);
  if (serverRole === "combined") return { ...impact, worker };
  return { ...impact, worker, deferredSchema: Boolean(impact.schema || impact.deferredSchema),
    api: false, web: false, cms: false, schema: false, cmsRuntime: false, rootOrCmsDependencies: false };
}

function appNames() {
  if (serverRole === "worker") return "Video Worker";
  return serverRole === "combined" ? "API + Web + Worker" : "API + Web";
}

async function preflightLocalSchema() {
  const cms = serviceMap.get("cms");
  const status = await getProcessServiceStatus(cms);
  if (!status.running || !status.healthy) throw conflict("Start Directus CMS and confirm it is healthy before applying the schema.");
  const env = loadDirectusEnv(process.env.CMS_ENV_FILE);
  if (!env.ADMIN_EMAIL?.trim() || !env.ADMIN_PASSWORD) throw conflict("CMS schema upgrades require ADMIN_EMAIL and ADMIN_PASSWORD in the CMS configuration.");
  // The health account may be read-only. Authenticate the migration account
  // separately, always against the same local service, including in the child.
  checkSchemaUrl(env.DIRECTUS_URL);
  checkSchemaUrl(cms.healthUrl);
  env.DIRECTUS_URL = new URL(cms.healthUrl).origin;
  async function request(route, options) {
    try {
      const response = await fetch(env.DIRECTUS_URL + route, {
        ...options, redirect: "error", signal: AbortSignal.timeout(5000)
      });
      if (response.status === 204) return;
      if (response.ok) return (await response.json())?.data;
      await response.body?.cancel();
    } catch {
      // Neither the login response nor a redirect location belongs in the journal.
      throw conflict("CMS administrator check failed at " + route + ". Check the local CMS connection and credentials.");
    }
    throw conflict("CMS administrator check failed at " + route + ". Check the local CMS credentials and permissions.");
  }
  const login = await request("/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })
  });
  try {
    if (!login?.access_token) throw conflict("CMS administrator login returned no access token.");
    const globals = await request("/policies/me/globals", { headers: { Authorization: "Bearer " + login.access_token } });
    if (globals?.admin_access !== true) throw conflict("CMS schema upgrades require an administrator with admin_access enabled.");
    return env;
  } finally {
    if (login?.refresh_token) {
      // A failed logout must not replace the policy error or reveal its body.
      await request("/auth/logout", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: login.refresh_token })
      }).catch(() => console.warn("CMS administrator preflight session cleanup failed."));
    }
  }
}

// Both HTTP admission and CLI execution run under the service lock. A stale
// dialog must fail before a queued operation can inherit another plan's consent.
async function authorizeLocalUpdate(options, pullOnly = false) {
  if (serverRole === "worker" && options.applySchema) throw conflict("纯节点模式不执行 CMS 升级。");
  if (process.platform !== "win32") {
    if (options.supersedeTarget || options.applySchema) throw conflict(LOCAL_UPDATE_UNAVAILABLE);
    return;
  }
  const schema = await readSchemaUpdate("admission");
  const pending = schema.pending;
  const target = options.target;
  if (options.supersedeTarget && (pending?.target !== options.supersedeTarget || !target || target === pending.target)) {
    throw conflict("Stale supersede target. Check for updates and review the pending and incoming commits again.");
  }
  if (pending && !options.supersedeTarget) {
    if (options.applySchema || pullOnly) throw conflict(RETRY_LOCAL_UPDATE + " Pending target: " + pending.target + ".");
    if (target && target !== pending.target) {
      throw conflict("Pending update to " + pending.target + ". Retry that commit or review a newer commit and use stack pull-update "
        + target + " --supersede " + pending.target + " for a supported combined update. For a mixed CMS update use repo pull "
        + target + " --supersede " + pending.target + ".");
    }
  }
  // Only an explicit CLI commit may imply Apply schema. HTTP always supplies
  // a boolean, so an old Pull dialog naming today's HEAD cannot opt in.
  const checkHead = pending || options.applySchema || (!pullOnly && options.applySchema === undefined && target && schema.needed);
  if (!checkHead) return { schema };
  const current = await repoUpdater.status();
  const head = current.head?.hash;
  if (pending) {
    if (!current.available || current.inProgress || current.branch !== pending.branch
      || (head !== pending.target && (head !== pending.from || pending.completed.includes("repo:pull")))) {
      throw conflict("Unexpected HEAD or branch for the pending update to " + pending.target.slice(0, 7) + ". Inspect the checkout before retrying.");
    }
    if (options.supersedeTarget && head !== pending.target) throw conflict("Retry update to reach " + pending.target + " before superseding it.");
    // Git may have moved HEAD immediately before a crash.
    if (head === pending.target && pending.from !== head && !pending.completed.includes("repo:pull")) pending.completed.push("repo:pull");
    return { schema, resume: head === pending.target && !options.supersedeTarget };
  }
  if (options.applySchema || (options.applySchema === undefined && head === target)) {
    if (!current.available || !current.branch || current.inProgress || target !== head || !schema.needed) {
      throw conflict("Apply schema requires the current HEAD and a pending schema upgrade. Refresh Source repository.");
    }
    return { schema, apply: { branch: current.branch, from: head, to: head, count: 0, upToDate: true,
      impact: { schema: true }, message: "Applying the CMS schema at " + head.slice(0, 7) + "." } };
  }
  return { schema };
}

function outstandingImpact(schema, incoming) {
  const impact = { ...incoming };
  const pending = schema.pending;
  if (pending) {
    for (const [key, value] of Object.entries(pending.impact)) {
      if (value && !(key === "schema" && pending.completed.includes("schema:migrate"))) impact[key] = true;
    }
  }
  if (schema.required) impact.schema = true;
  if (schema.deferredSchema) impact.deferredSchema = true;
  return roleImpact(impact);
}

async function prepareLocalUpdate(options, authorized, pullOnly = false) {
  const { schema, apply, resume } = authorized;
  const pending = schema.pending;
  if (apply) {
    if (schema.signatureError) throw conflict(schema.signatureError);
    return apply;
  }
  const plan = resume
    ? { ...pending, to: pending.target, upToDate: true, message: "Resuming the reviewed update at " + pending.target.slice(0, 7) + "." }
    : await repoUpdater.prepare(options.target || pending?.target);
  if (pending && !resume) {
    const expected = options.supersedeTarget || pending.from;
    if (plan.upToDate || plan.from !== expected || plan.branch !== pending.branch) {
      throw conflict("Expected a fast-forward from " + expected + " on " + pending.branch + ". Inspect the checkout.");
    }
  }
  if (!pending && plan.upToDate && !pullOnly) {
    if (schema.required) throw conflict("Choose Apply schema or use stack pull-update " + plan.from + " before starting API and Web.");
    throw conflict(plan.message + " Nothing to pull; use Update " + appNames() + " instead.");
  }
  if (schema.signatureError && plan.upToDate) throw conflict(schema.signatureError);
  if (pending && !options.supersedeTarget) plan.impact = pending.impact;
  else plan.impact = outstandingImpact(schema, plan.impact);
  const reason = localUpdateBlockReason(plan.impact);
  if (!pullOnly && reason) {
    if (options.supersedeTarget) throw conflict(reason + " Use repo pull " + plan.to + " --supersede " + pending.target + ".");
    throw conflict(reason);
  }
  if (pullOnly && options.supersedeTarget && !reason) throw conflict("This update can run together. Use stack pull-update " + plan.to + " --supersede " + pending.target + ".");
  return plan;
}

async function updateLocalApps(pull, options, authorized) {
  const results = [];
  const primary = serverRole !== "worker";
  const worker = serverRole !== "primary";
  const statusOf = id => id === "worker" ? workerManager.status() : getProcessServiceStatus(serviceMap.get(id));
  let pending, applied;
  async function step(id, action, task) {
    const key = id + ":" + action;
    if (pending?.completed.includes(key)) {
      // A previously healthy service can have exited while the update was
      // paused. Recheck it before trusting its start checkpoint.
      if (action === "start") {
        if ((await statusOf(id)).healthy) return;
      } else if (action === "stop") {
        // A reboot or a manual start can invalidate a stop checkpoint. Do
        // not take a healthy API back down when only Web startup remains.
        const workLeft = !pending.completed.includes("app-dependencies:install")
          || (pending.impact.schema && !pending.completed.includes("schema:migrate"))
          || (primary && currentWebMode === "production" && !pending.completed.includes("web:build"));
        if (!workLeft || !(await statusOf(id)).running) return;
      } else return;
    }
    try {
      const result = await task();
      if (pending && !pending.completed.includes(key)) {
        pending.completed.push(key);
        await saveSchemaUpdate(applied, pending);
      }
      results.push({ serviceId: id, action, ok: true, message: result?.message || "Completed." });
      return result;
    } catch (error) {
      results.push({ serviceId: id, action, ok: false, message: cleanPowerShellError(error) });
      error.results = results;
      throw error;
    }
  }
  try {
    let plan, schemaEnv;
    if (worker) await workerManager.assertIdle({ restarting: true });
    if (pull) {
      const admission = authorized || await authorizeLocalUpdate(options);
      const schema = admission.schema;
      const check = admission.resume || admission.apply ? "resume" : "fetch";
      plan = await step("repo", check, () => serviceStep(REPO_STEP, check, () => prepareLocalUpdate(options, admission)));
      const retry = options.supersedeTarget ? null : schema.pending;
      const completed = options.supersedeTarget && !plan.impact.schema && schema.pending.completed.includes("schema:migrate")
        ? ["schema:migrate"] : [];
      if (plan.impact.schema && !retry?.completed.includes("schema:migrate")) {
        schemaEnv = await serviceStep({ id: "schema" }, "check-schema", preflightLocalSchema);
      }
      // Writing the first atomic checkpoint also proves logs/ is writable,
      // before either process is stopped. Never persist credentials or consent.
      applied = schema.applied;
      const record = retry || {
        branch: plan.branch, from: plan.from, target: plan.to, count: plan.count, impact: roleImpact(plan.impact), completed, role: serverRole
      };
      await saveSchemaUpdate(applied, record);
      pending = record;
    } else if (process.platform === "win32") {
      const schema = await readSchemaUpdate("confirmed");
      if (schema.pending) throw conflict(RETRY_LOCAL_UPDATE);
      const reason = migrationBlockReason(schema);
      if (reason) throw conflict(reason);
    }

    // Stop dispatch before shutting down the node, then release all Windows
    // file handles before Git and npm touch either workspace.
    if (primary) {
      await step("web", "stop", () => handleAction("web", "stop"));
      await step("api", "stop", () => handleAction("api", "stop"));
    }
    if (worker) await step("worker", "stop", () => handleAction("worker", "stop"));
    if (pull && !plan.upToDate) await step("repo", "pull", () => serviceStep(REPO_STEP, "pull", () => repoUpdater.fastForward(plan)));
    await step("app-dependencies", "install", () => serviceStep({ id: "app-dependencies" }, "install", installAppDependencies));
    if (schemaEnv) {
      await step("schema", "migrate", () => serviceStep({ id: "schema" }, "migrate", async () => {
        await waitForProcessHealth(serviceMap.get("cms"), schemaEnv);
        const signature = await schemaSignature();
        const result = await upgradeCmsSchema(schemaEnv, plan);
        if (signature !== await schemaSignature()) throw conflict("Schema inputs changed during migration. Retry update.");
        applied = signature;
        return result;
      }));
    }
    if (primary && currentWebMode === "production") await step("web", "build", () => serviceStep(serviceMap.get("web"), "build", buildWeb));
    // A worker failure must remain retryable, but it must not leave a healthy
    // site offline. The API keeps its own upload journal across node outages.
    let workerError;
    if (worker) {
      try { await step("worker", "start", () => handleAction("worker", "start")); }
      catch (error) {
        if (!primary) throw error;
        workerError = error;
      }
    }
    if (primary) {
      await step("api", "start", () => handleAction("api", "start", undefined, pull));
      await step("web", "start", () => handleAction("web", "start", undefined, pull));
    }
    if (workerError) throw workerError;
    if (!pull) return { ok: true, message: appNames() + " updated." + (primary ? " PostgreSQL and CMS were not restarted." : ""), results };
    await saveSchemaUpdate(applied, null, plan.impact.deferredSchema || undefined);
    const message = (plan.count ? "Pulled " + plan.count + " commit" + (plan.count === 1 ? "" : "s") + " to " + plan.to.slice(0, 7) + " and updated" : "Updated")
      + " " + appNames() + "." + (plan.impact.schema ? " Applied required CMS schema upgrades." : "");
    return { ok: true, results, ...repoUpdateResult(message, plan, options.restartManager, true) };
  } catch (error) {
    if (!pending) throw error;
    const states = await Promise.all(roles[serverRole].filter(id => ["api", "web", "worker"].includes(id)).map(async id => {
      const status = await statusOf(id);
      const label = { api: "API", worker: "Video Worker", web: "Web" }[id];
      if (!status.running) return label + " stopped";
      return label + (status.healthy ? " healthy" : " running but unhealthy");
    }));
    throw Object.assign(new Error(cleanPowerShellError(error) + " · " + states.join(", ") + ". Correct the failure and choose Retry update."), { results });
  } finally {
    if (pull) repoStatusCache = null;
  }
}

async function handleStackAction(action, options = {}, authorized) {
  if (action === "start-primary") {
    requireService("api");
    return runStackActions(roles.primary, "start");
  }
  if (action === "refresh-app" || action === "pull-update") {
    if (systemd) throw new Error("Use the systemd unit and deployment workflow to change the Web build or mode.");
    if (action === "pull-update" && process.platform !== "win32") throw conflict(LOCAL_UPDATE_UNAVAILABLE);
    return updateLocalApps(action === "pull-update", options, authorized);
  }
  const order = roles[serverRole];
  const reverse = [...order].reverse();
  if (action === "start-all") return runStackActions(order, "start");
  if (order.includes("worker")) await workerManager.assertIdle({ restarting: action === "restart-all" });
  // The Windows stop-services wrapper historically leaves PostgreSQL up.
  if (action === "stop-processes") return runStackActions(reverse.filter(id => id !== "postgres"), "stop");

  if (action === "stop-all") {
    return runStackActions(reverse, "stop");
  }

  if (action === "restart-all") {
    // Check the entire restart before taking even the first service offline.
    await requireAppLaunch();
    let stopError;
    try { await runStackActions(reverse, "stop"); }
    catch (error) { stopError = error; }
    await delay(1000);
    let started;
    try { started = await runStackActions(order, "start"); }
    catch (error) {
      if (stopError) {
        error.message = "Stop phase: " + stopError.message + "; startup recovery: " + error.message;
        error.results = [...stopError.results, ...error.results];
      }
      throw error;
    }
    if (stopError) {
      stopError.message = "Restart was incomplete: " + stopError.message + ". Startup recovery completed; services are running.";
      stopError.results = [...(stopError.results || []), ...(started.results || [])];
      throw stopError;
    }
    return { ...started, message: "Full stack restarted." };
  }

  const error = new Error(`Unsupported stack action: ${action}`);
  error.statusCode = 400;
  throw error;
}

async function runStackActions(serviceIds, action) {
  serviceIds.forEach(requireService);
  if (action === "start" && serviceIds.some(id => id === "api" || id === "web")) await requireAppLaunch();
  const results = [];

  for (const serviceId of serviceIds) {
    try {
      const result = await handleAction(serviceId, action);
      results.push({ serviceId, action, ok: true, message: result.message });
    } catch (error) {
      results.push({
        serviceId,
        action,
        ok: false,
        message: cleanPowerShellError(error)
      });
      if (action === "start" && serviceId !== "worker") break;
    }
  }

  const failed = results.filter((item) => !item.ok);
  if (failed.length > 0) {
    const error = new Error(
      failed.map((item) => `${item.serviceId}: ${item.message}`).join("; ")
    );
    error.statusCode = 500;
    error.results = results;
    throw error;
  }

  return {
    ok: true,
    message: `${action} completed.`,
    results
  };
}

function parseRepoTarget(value, required = false) {
  if (!required && (value === undefined || value === null || value === "")) return undefined;
  if (typeof value !== "string" || !COMMIT_ID.test(value)) {
    throw Object.assign(new Error("Pull target must be the full commit ID shown by Check for updates."), { statusCode: 400 });
  }
  return value;
}

async function readPullOptions(req) {
  const payload = await readJsonBody(req);
  const target = parseRepoTarget(payload?.target, true);
  if (payload.restartManager !== undefined && typeof payload.restartManager !== "boolean") {
    throw Object.assign(new Error("restartManager must be a boolean."), { statusCode: 400 });
  }
  if (payload.applySchema !== undefined && typeof payload.applySchema !== "boolean") {
    throw Object.assign(new Error("applySchema must be a boolean."), { statusCode: 400 });
  }
  const supersedeTarget = parseRepoTarget(payload.supersedeTarget, payload.supersedeTarget !== undefined);
  if (supersedeTarget && payload.applySchema) throw conflict("Apply schema cannot supersede an update.");
  return { target, supersedeTarget, restartManager: payload.restartManager === true, applySchema: payload.applySchema === true };
}

function repoStatus() {
  if (!repoStatusCache || Date.now() - repoStatusCache.at > 3000) {
    repoStatusCache = { at: Date.now(), promise: readRepoStatus() };
  }
  return repoStatusCache.promise;
}

// A Linux Manager can share its Git checkout with some units while others run
// a packaged release. Resolve symlinks and only act on units rooted in this tree.
async function checkoutUnits(ids) {
  const root = await fsp.realpath(ROOT);
  const workspace = { cms: "apps/cms/directus", api: "apps/api", web: "apps/web", worker: "" };
  const entries = await Promise.all(ids.map(async id => {
    const unit = await readUnit(serviceMap.get(id).serviceName, "LoadState,ActiveState,WorkingDirectory,ExecStart,User");
    if (unit.LoadState !== "loaded" || !unit.WorkingDirectory) return null;
    if (id === "worker" && !unit.ExecStart?.includes("--video-worker --managed")) return null;
    const cwd = await fsp.realpath(unit.WorkingDirectory);
    return cwd === root || cwd === path.join(root, workspace[id]) ? [id, unit] : null;
  }));
  return Object.fromEntries(entries.filter(Boolean));
}

async function readRepoStatus() {
  const repo = { ...await repoUpdater.status(), mode: systemd ? "systemd" : "windows", role: serverRole };
  if (repo.available) repo.impact = roleImpact(repo.impact);
  if (process.platform === "win32") {
    const schema = await readSchemaUpdate();
    repo.appLaunchBlockReason = migrationBlockReason(schema);
    if (repo.available) {
      repo.signatureError = schema.signatureError;
      repo.schemaUnconfirmed = serverRole !== "worker" && !schema.applied && !schema.required && !schema.signatureError;
      // Retry always describes the reviewed target, even if upstream now
      // contains a different combination of CMS and schema changes.
      repo.updateImpact = schema.pending?.impact;
      const impact = repo.updateImpact || repo.impact;
      if (schema.required) impact.schema = true;
      repo.schemaPending = schema.pending ? Boolean(schema.pending.impact.schema && !schema.pending.completed.includes("schema:migrate")) : schema.needed;
      repo.updatePending = Boolean(schema.pending);
      repo.updateTarget = schema.pending?.target;
      if (repo.updateTarget && repo.branch === schema.pending.branch && repo.head.hash === repo.updateTarget
        && repo.behind && !repo.ahead && !repo.inProgress && !repo.conflicts.length) {
        repo.supersedeImpact = outstandingImpact(schema, repo.impact);
        repo.supersedeBlockReason = localUpdateBlockReason(repo.supersedeImpact);
      }
    }
  } else if (!systemd) repo.mode = "darwin";
  if (!systemd && repo.available) repo.updateBlockReason = localUpdateBlockReason(repo.updateImpact || repo.impact);
  if (systemd && repo.available) {
    repo.checkoutServices = Object.keys(await checkoutUnits(roles[serverRole].filter(id => id !== "postgres")));
    repo.canMigrate = ["cms", "api", "web"].every(id => repo.checkoutServices.includes(id));
    if (repo.checkoutServices.length) {
      const schema = await readSchemaUpdate(repo.canMigrate);
      repo.signatureError = schema.signatureError;
      repo.schemaPending = schema.needed;
      repo.updatePending = Boolean(schema.pending);
      repo.updateImpact = schema.pending?.impact;
    }
    const release = await fsp.realpath(RELEASE_LINK).catch(() => null);
    repo.release = release && { path: release, revision: path.basename(release).match(/-([0-9a-f]{12})$/)?.[1] || null };
    if (serverRole !== "worker" && !repo.canMigrate) {
      // A completed pull clears incoming impact, but a separate release may
      // still be running the previous schema contract.
      let upgradeSchema = repo.impact?.schema;
      if (!upgradeSchema && release && !repo.head.hash.startsWith(repo.release.revision || "unknown")) {
        const installed = await schemaSignature(release).catch(() => null);
        const target = await schemaSignature().catch(() => null);
        upgradeSchema = Boolean(target && target !== installed);
      }
      repo.deployCommand = deployCommand(repo.head.hash, upgradeSchema);
    }
  }
  return repo;
}

function shellQuote(value) {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'";
}

function deployCommand(revision, upgradeSchema) {
  return "sudo bash " + shellQuote(path.join(ROOT, "deployment", "linux", "update-native.sh")) + " " + shellQuote(ROOT) + " " + revision
    + (upgradeSchema ? " --upgrade-schema" : "");
}

function repoUpdateResult(message, plan, requested, updatedApps = false) {
  // Only a successful pull touching the running controller may opt into a
  // restart. Local retries refer to the original pull and require fresh consent.
  const impact = plan.impact;
  const restartManager = Boolean(requested && (!plan.upToDate || (updatedApps && plan.count)) && impact.manager);
  const steps = [];
  // systemd reports checkout and release units in its own update summary.
  if (!systemd && serverRole === "worker") {
    if (!updatedApps && impact.worker) steps.push("Update Video Worker to install dependencies and restart the node.");
  } else if (!systemd) {
    if (impact.rootOrCmsDependencies) steps.push(LOCAL_DEPENDENCY_STEP);
    if (impact.cms) steps.push("Restart Directus CMS.");
    if (impact.schema && !updatedApps) {
      steps.push(process.platform === "win32" ? "Choose Apply schema to upgrade the CMS schema and update API + Web."
        : "Upgrade the CMS schema with " + SCHEMA_UPGRADE_COMMAND + " before updating API and Web.");
    }
    if (!updatedApps && process.platform !== "win32" && (impact.api || impact.web || impact.dependencies || impact.schema)) {
      steps.push("Install API and Web dependencies, rebuild Production Web if needed and restart API, then Web.");
    } else if (!updatedApps && !impact.schema && (impact.api || impact.web || impact.dependencies)) {
      steps.push("Run Update " + appNames() + " to load the API and Web changes.");
    }
  }
  if (impact.manager && !restartManager) steps.push("Restart Manager to load its updated controller.");
  if (impact.deployment) steps.push("Deployment files changed; review them before the next deployment.");
  if (!systemd && !updatedApps && !steps.length && !restartManager) steps.push("No service restart is needed for these files.");
  return { message: [message, ...steps].join(" "), restartManager };
}

async function handleRepoFetch() {
  try {
    return await serviceStep(REPO_STEP, "fetch", () => repoUpdater.fetch());
  } finally {
    repoStatusCache = null;
  }
}

async function handleRepoPull(target, restartManager = false, supersedeTarget, authorized) {
  try {
    const options = { target, supersedeTarget };
    const admission = authorized || await authorizeLocalUpdate(options, true);
    const schema = admission?.schema;
    const plan = await serviceStep(REPO_STEP, "fetch", () => admission
      ? prepareLocalUpdate(options, admission, true) : repoUpdater.prepare(target));
    if (systemd) return await pullSystemdCheckout(plan, restartManager);
    if (plan.upToDate) {
      if (schema?.required) return { message: plan.message + " Choose Apply schema or use stack pull-update " + plan.from + "." };
      return { message: plan.message };
    }
    // Keep the old pending record until HEAD proves this Pull only succeeded.
    const deferSchema = schema && (plan.impact.schema || plan.impact.deferredSchema);
    if (deferSchema) {
      await saveSchemaUpdate(schema.applied, schema.pending, schema.required, { from: plan.from, target: plan.to, schema: true });
    }
    const result = await serviceStep(REPO_STEP, "pull", () => repoUpdater.fastForward(plan));
    if (deferSchema) await saveSchemaUpdate(schema.applied, null, true);
    return repoUpdateResult(result.message, plan, restartManager);
  } finally {
    repoStatusCache = null;
  }
}

async function schemaInputs() {
  const source = "scripts/manager-repo.cjs";
  const bytes = await fsp.readFile(path.join(ROOT, source));
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  if (schemaContract?.hash === hash) return schemaContract.files;
  let files = SCHEMA_FILES;
  if (loadedCode.get(source)?.hash !== hash) {
    // Manager still owns its startup require cache. Ask a short-lived Node
    // process for the installed contract, without loading it into this one.
    const result = await execFileAsync(process.execPath, ["-e",
      'process.stdout.write(JSON.stringify(require("./scripts/manager-repo.cjs").SCHEMA_FILES))'], {
      cwd: ROOT, timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true, env: {}
    });
    files = JSON.parse(result.stdout);
    if (!Array.isArray(files) || !files.length || files.some(file => typeof file !== "string" || !file
      || path.isAbsolute(file) || file.split(/[\\/]/).includes(".."))) throw new Error("Invalid schema input list.");
  }
  schemaContract = { hash, files };
  return files;
}

async function schemaSignature(root = ROOT) {
  let files;
  try { files = await schemaInputs(); }
  catch { throw conflict("CMS schema signature unavailable. Check SCHEMA_FILES in scripts/manager-repo.cjs."); }
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(file + "\0");
    try { hash.update(await fsp.readFile(path.join(root, file))); }
    catch { throw conflict("CMS schema signature unavailable. Restore the required file " + file + " or correct SCHEMA_FILES."); }
  }
  return hash.digest("hex");
}

async function readSchemaUpdate(checkSchema = true) {
  // Recovery metadata remains useful even when the currently checked-out
  // script or one of its inputs is missing.
  const filename = path.join(ROOT, "logs", "schema-update.json");
  const text = await fsp.readFile(filename, "utf8").catch(error => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const saved = JSON.parse(text);
  const pending = saved?.pending;
  const intent = saved?.intent;
  const validPending = !pending || (pending.impact && typeof pending.impact === "object" && (systemd
    ? Array.isArray(pending.running) && pending.running.every(id => ["cms", "api", "web", "worker"].includes(id))
    : COMMIT_ID.test(pending.target) && COMMIT_ID.test(pending.from) && typeof pending.branch === "string"
      && Number.isSafeInteger(pending.count) && Array.isArray(pending.completed) && pending.completed.every(step => typeof step === "string")));
  if (!saved || typeof saved !== "object" || Array.isArray(saved)
    || (saved.signature !== undefined && !/^[a-f0-9]{64}$/.test(saved.signature)) || !validPending
    || (saved.required !== undefined && typeof saved.required !== "boolean")
    || (intent && (systemd || !COMMIT_ID.test(intent.from) || !COMMIT_ID.test(intent.target) || intent.schema !== true))) {
    throw new Error("Invalid logs/schema-update.json; restore the Manager update record before retrying.");
  }
  if (intent) {
    // A polling process can be looking at a CLI's in-flight pull. Re-read
    // under the shared lock before finalizing an abandoned intent on disk.
    if (!activeOperation && checkSchema !== "admission") {
      let release;
      try { release = await lockServiceOperations(); }
      catch (error) { if (error.statusCode !== 409) throw error; }
      if (release) {
        try { return await readSchemaUpdate("admission"); }
        finally { await release(); }
      }
    }
    const head = (await repoUpdater.status()).head?.hash;
    if (head === intent.target) {
      saved.required = true;
      saved.pending = null;
    } else if (head !== intent.from) throw conflict("Unexpected HEAD after Pull only. Inspect the checkout before retrying.");
    if (checkSchema === "admission") await saveSchemaUpdate(saved.signature, saved.pending, saved.required);
  }
  if (pending && (pending.role || "primary") !== serverRole) {
    throw conflict("请恢复未完成更新时的服务器角色，再继续该更新。");
  }
  if (serverRole === "worker") return { pending, applied: saved.signature, needed: false, deferredSchema: saved.required };
  let signature, signatureError;
  if (checkSchema && (checkSchema !== "confirmed" || saved.signature !== undefined)) {
    try { signature = await schemaSignature(); }
    catch (error) { signatureError = error.message; }
  }
  const needed = saved.required === true || Boolean(signatureError) || (checkSchema && signature !== saved.signature);
  const required = saved.required === true || (needed && saved.signature !== undefined);
  if (!systemd && saved.pending && (required || (saved.pending.completed.includes("schema:migrate") && !saved.signature))) {
    // A new schema invalidates the build and both health gates as well. Keep
    // the original pull/install and stop checkpoints for a safe resume.
    saved.pending.impact.schema = true;
    saved.pending.completed = saved.pending.completed.filter(key => !["schema:migrate", "web:build", "api:start", "web:start"].includes(key));
  }
  return { signature, signatureError, applied: saved.signature, needed, required, pending: saved.pending };
}

async function saveSchemaUpdate(signature, pending, required, intent) {
  const filename = path.join(ROOT, "logs", "schema-update.json");
  await fsp.mkdir(path.dirname(filename), { recursive: true });
  await fsp.writeFile(filename + ".tmp", JSON.stringify({ signature, pending, required, intent }), { mode: 0o600 });
  await fsp.rename(filename + ".tmp", filename);
}

async function upgradeCmsSchema(env, plan = {}) {
  checkSchemaUrl(env.DIRECTUS_URL);
  const log = path.join(ROOT, "logs", "schema");
  const head = plan.head?.hash || plan.to || (await repoUpdater.status()).head?.hash;
  const commits = [head, plan.from, plan.target].filter(id => COMMIT_ID.test(id));
  const redact = output => redactSchemaOutput(output, env, commits);
  const writeLogs = (stdout, stderr) => Promise.all([
    fsp.writeFile(log + ".out.log", redact(stdout)), fsp.writeFile(log + ".err.log", redact(stderr))
  ]);
  await fsp.mkdir(path.dirname(log), { recursive: true });
  await writeLogs();
  try {
    // Use a fresh process so a pull runs the new schema code, not Manager's old
    // require cache. Credentials travel only in the environment, never argv/logs.
    const result = await execFileAsync(process.execPath, [path.join(ROOT, "scripts/setup-directus-schema.cjs"), "--upgrade-only"], {
      cwd: ROOT, env, windowsHide: true, timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024,
    });
    await writeLogs(result.stdout, result.stderr);
    return { message: "Required CMS schema upgrades completed." };
  } catch (error) {
    await writeLogs(error.stdout, error.stderr || error.message);
    throw new Error("CMS schema upgrade failed. See the Schema log and " + (systemd ? "retry Pull" : "choose Retry update") + " after correcting the reported error.");
  }
}

async function pullSystemdCheckout(plan, restartManager) {
  const managed = roles[serverRole].filter(id => id !== "postgres");
  const units = await checkoutUnits(managed);
  const canMigrate = Boolean(units.cms && units.api && units.web);
  plan.impact = roleImpact(plan.impact);
  const schema = await readSchemaUpdate(canMigrate);
  const migrate = canMigrate && (schema.needed || plan.impact.schema);
  const impact = Object.fromEntries([...managed, "dependencies"].map(id => [id,
    Boolean(plan.impact[id] || schema?.pending?.impact[id] || (migrate && ["api", "web"].includes(id)))]));
  if (plan.upToDate && !migrate && !schema?.pending) return { message: plan.message };
  if (plan.impact.schema && !canMigrate && (units.api || units.web)) {
    throw new Error("Automatic schema upgrades require CMS, API and Web to use this checkout. Use the release deployment workflow for mixed installations.");
  }
  const affected = managed.filter(id => impact[id]);
  if (affected.includes("worker")) {
    if (!units.worker) throw conflict("请先安装使用当前仓库的 Video Worker systemd 单元。");
    if (units.worker.ActiveState === "active") await workerManager.assertIdle({ restarting: true });
  }
  const local = affected.filter(id => units[id]);
  // Persist the original running set for every update, including a failed health
  // check/build with no schema change. An up-to-date Git checkout can then retry.
  const running = local.filter(id => units[id].ActiveState === "active" || schema?.pending?.running.includes(id));
  for (const id of local) {
    if (!["active", "inactive", "failed"].includes(units[id].ActiveState)) throw new Error("Wait for the " + id + " unit operation to finish before pulling.");
  }
  let rebuild = false;
  if (local.includes("web")) {
    const { mode } = await systemdWebMode(units.web);
    if (!mode) throw new Error("Cannot determine the Web unit's mode. " + WEB_MODE_SETUP);
    rebuild = mode === "production";
    if (rebuild) await checkWebBuildUnit(units.web);
  }
  const install = impact.dependencies && local.length > 0;
  if (install && process.getuid() === 0) throw new Error("Run Manager as the checkout's unprivileged owner to install workspace dependencies.");
  const schemaEnv = migrate ? loadDirectusEnv(process.env.CMS_ENV_FILE) : null;
  if (migrate) {
    if (units.cms.ActiveState !== "active" && !running.includes("cms")) throw new Error("Start the checkout's CMS before applying schema upgrades.");
    if (!schemaEnv.ADMIN_EMAIL || !schemaEnv.ADMIN_PASSWORD) throw new Error("CMS schema upgrades need ADMIN_EMAIL and ADMIN_PASSWORD in the CMS configuration. Set CMS_ENV_FILE for an external configuration file.");
    schemaEnv.DIRECTUS_URL ||= new URL(serviceMap.get("cms").healthUrl).origin;
    checkSchemaUrl(schemaEnv.DIRECTUS_URL);
  }
  const pulled = plan.upToDate ? { message: plan.message }
    : await serviceStep(REPO_STEP, "pull", () => repoUpdater.fastForward(plan));
  let applied = schema?.applied;
  const rootDependencies = Boolean(plan.rootDependencies || schema?.pending?.rootDependencies);
  const pending = migrate || local.length ? { impact, running, rootDependencies, role: serverRole } : null;
  const deferred = schema.deferredSchema || plan.impact.deferredSchema || undefined;
  if (pending || deferred) await saveSchemaUpdate(applied, pending, deferred);
  try {
    // Build with the matching Web unit's identity and production environment.
    // Quiesce affected services before replacing dependencies or the .next tree.
    for (const id of [...running].reverse()) await handleAction(id, "stop");
    if (install) await serviceStep({ id: "app-dependencies" }, "install", () => execFileAsync("npm",
      ["install", ...new Set(local.map(id => "--workspace=@multi-master-video-blog/" + (id === "worker" ? "api" : id))),
        ...(serverRole === "worker" ? ["--ignore-scripts"] : []),
        "--include-workspace-root=" + rootDependencies, "--include=dev", "--no-save", "--no-audit", "--no-fund"],
      { cwd: ROOT, timeout: 15 * 60_000 }));
    // handleAction(start) awaits the real HTTP health check before resolving.
    // Never start the next affected service (or migrate/build) past a failed gate.
    if (running.includes("cms")) await handleAction("cms", "start");
    if (migrate) {
      await waitForProcessHealth(serviceMap.get("cms"));
      const signature = await schemaSignature();
      await serviceStep({ id: "schema" }, "migrate", () => upgradeCmsSchema(schemaEnv, plan));
      if (signature !== await schemaSignature()) throw conflict("Schema inputs changed during migration. Retry Pull.");
      applied = signature;
      await saveSchemaUpdate(applied, pending);
    }
    // Start API and build Web only after the new schema is available.
    let workerError;
    for (const id of local.filter(id => id !== "cms")) {
      if (id === "web" && rebuild) await serviceStep(serviceMap.get("web"), "build", buildSystemdWeb);
      if (!running.includes(id)) continue;
      try { await handleAction(id, "start"); }
      catch (error) {
        if (id !== "worker") throw error;
        workerError = error;
      }
    }
    if (workerError) throw workerError;
    if (pending) await saveSchemaUpdate(applied, null, deferred);
  } catch (error) {
    throw new Error(pulled.message + " Service update failed: " + error.message
      + (pending ? ". Correct the failed step and retry Pull to finish this update, even if Git is already up to date."
        : ". After correcting the failed step, restore the previously running services: " + (running.join(", ") || "none") + "."));
  }
  const summary = [pulled.message];
  if (migrate) summary.push("Applied required CMS schema upgrades.");
  if (rebuild) summary.push("Rebuilt production Web.");
  if (running.length) summary.push("Restarted and verified healthy in order: " + running.join(" → ") + ".");
  const outside = affected.filter(id => !units[id]);
  if (outside.length) summary.push("Outside this checkout or not installed: " + outside.join(", ") + ".");
  if (outside.length || (!canMigrate && plan.impact.schema)) summary.push("Deploy release units with " + deployCommand(plan.to, plan.impact.schema) + ".");
  return repoUpdateResult(summary.join(" "), plan, restartManager);
}

async function readServiceLogs(serviceId, { errorsOnly = false } = {}) {
  const service = serviceId === "manager"
    ? { id: "manager", name: "Service Manager", logName: "manager" }
    : serviceId === "schema" ? { id: "schema", name: "CMS schema", logName: "schema" }
    : serviceId === "web-build" ? { id: "web-build", name: "Web build", logName: "web.build" }
    : serviceId === "app-dependencies" ? { id: "app-dependencies", name: "API + Web dependencies", logName: "app.dependencies" }
    : serviceId === "repo" ? { id: "repo", name: "Git repository", logName: "git" }
    : serviceMap.get(serviceId);
  if (!service?.logName) {
    const error = new Error(`No logs configured for service: ${serviceId}`);
    error.statusCode = 404;
    throw error;
  }

  const logDir = path.join(ROOT, "logs");
  const stdoutPath = path.join(logDir, `${service.logName}.out.log`);
  const stderrPath = path.join(logDir, `${service.logName}.err.log`);
  if (systemd && serviceId === "web-build") return readUnitJournal(service, WEB_BUILD_UNIT);
  // Units send stdout/stderr to journald unless a custom unit redirects them into logs/.
  if (systemd && ["manager", "cms", "api", "web", "worker"].includes(serviceId) && !fs.existsSync(stdoutPath) && !fs.existsSync(stderrPath)) {
    const journal = await readUnitJournal(service, serviceId === "manager" ? MANAGER_UNIT : service.serviceName);
    // journald merges both streams. journalctl's stderr only describes the query.
    if (errorsOnly) return managerErrorLog([[journal.files.stdout, journal.stdout], ["journalctl stderr", journal.stderr]]);
    return journal;
  }

  const launcher = serviceId === "manager" && process.platform === "win32"
    ? await tailFile(path.join(logDir, "manager.restart.log")) : "";
  const stderr = await tailFile(stderrPath);
  if (errorsOnly) return managerErrorLog([["manager.restart.log", launcher], ["manager.err.log", stderr]]);
  return {
    serviceId,
    serviceName: service.name,
    updatedAt: new Date().toISOString(),
    stdout: await tailFile(stdoutPath) + (launcher ? "\n[manager.restart.log]\n" + launcher : ""),
    stderr,
    files: {
      stdout: path.relative(ROOT, stdoutPath),
      stderr: path.relative(ROOT, stderrPath)
    }
  };
}

function managerErrorLog(streams) {
  const text = streams.filter(([, output]) => output.trim())
    .map(([source, output]) => "[" + source + "]\n" + output.trim()).join("\n\n");
  return { errorLog: redactSchemaOutput(text, { ...ROOT_ENV, ...process.env }) };
}

async function readUnitJournal(service, unit) {
  const source = "journalctl -u " + unit;
  const output = await execFileAsync("/usr/bin/journalctl", ["--unit", unit, "--lines", "200", "--no-pager", "--output", "short-iso"],
    { timeout: 5000, maxBuffer: 2 * 1024 * 1024 }).catch(error => ({ stdout: "", stderr: error.stderr || error.message }));
  return {
    serviceId: service.id,
    serviceName: service.name,
    updatedAt: new Date().toISOString(),
    stdout: String(output.stdout || "").slice(-7000),
    stderr: String(output.stderr || "").slice(-7000),
    files: { stdout: source, stderr: source }
  };
}

async function tailFile(filePath, maxBytes = 7000) {
  try {
    const stat = await fsp.stat(filePath);
    const start = Math.max(0, stat.size - maxBytes);
    const handle = await fsp.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(stat.size - start);
      await handle.read(buffer, 0, buffer.length, start);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

function cleanPowerShellError(error) {
  return String(error.stderr || error.message || error).trim();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Bound slow/incomplete requests without shortening background service jobs.
const server = http.createServer({ maxHeaderSize: 16384, headersTimeout: 10000, requestTimeout: 15000 }, async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  try {
    if (!localOnly(req)) {
      sendJson(res, 403, { ok: false, error: "Local access only." });
      return;
    }

    if (!MANAGER_AUTH_ENABLED) {
      sendJson(res, 503, { ok: false, error: "Set MANAGER_AUTH_PASSWORD before using the management HTTP interface." });
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
    const pathname = stripManagerBasePath(url.pathname);
    if (!managerAuth.hasSession(req)) managerAuth.requireAnonymousBudget(res);

    if (req.method === "GET" && pathname === "/login") {
      if (managerAuth.hasSession(req)) redirectManager(res);
      else sendHtml(res, loginHtml({ basePath: MANAGER_BASE_PATH, nonce: MANAGER_LOGIN_CSRF_TOKEN, styles: managerStyles() }));
      return;
    }
    if (req.method === "POST" && pathname === "/api/login") {
      requireManagerMutation(req, MANAGER_LOGIN_CSRF_TOKEN);
      managerAuth.signIn(req, res, await readJsonBody(req, 4096));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (!isAuthenticated(req)) {
      if (req.method === "GET" && !pathname.startsWith("/api/")) redirectManager(res, "/login");
      else {
        // A successor has no sessions. Only expose an opaque per-process
        // identifier here, never the PID, restart errors or service state.
        res.setHeader("X-Manager-Instance", MANAGER_INSTANCE);
        sendJson(res, 401, { ok: false, error: "请登录 Manager 后继续。" });
      }
      return;
    }

    // Login has its own public nonce; all authenticated POSTs use this guard.
    if (req.method === "POST") {
      requireManagerMutation(req);
      const expectedRole = req.headers["x-manager-role"];
      if (expectedRole && expectedRole !== serverRole && pathname !== "/api/logout") {
        throw conflict("服务器角色已切换。请刷新后重新确认操作。");
      }
    }

    if (req.method === "POST" && pathname === "/api/logout") {
      managerAuth.signOut(req, res);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && pathname === "/") {
      sendHtml(res, html(managerAuth.csrfToken(req)));
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      sendJson(res, 200, await allStatus());
      return;
    }

    if (req.method === "POST" && pathname === "/api/manager/role") {
      const body = await readJsonBody(req);
      const result = await withOperation("manager:role", () => changeRole(body));
      sendJson(res, 200, { ok: true, ...result, role: serverRole });
      return;
    }

    if (process.platform === "win32" && pathname === "/api/startup" && req.method === "GET") {
      const targets = serverRole === "worker" ? ["manager"] : ["manager", "primary"];
      const tasks = await Promise.all(targets.map(async id => ({ id, ...await windowsStartup(ROOT, id, "status") })));
      sendJson(res, 200, { ok: true, tasks });
      return;
    }

    if (process.platform === "win32" && pathname === "/api/startup" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!["manager", "primary"].includes(body?.target) || typeof body.enabled !== "boolean") {
        sendJson(res, 400, { ok: false, error: "无效的开机任务。" });
        return;
      }
      const action = body.enabled ? "enable" : "disable";
      const result = await withOperation("startup:" + body.target, async () => {
        if (body.target === "primary") requireService("api");
        const task = await windowsStartup(ROOT, body.target, action);
        if (task.enabled !== body.enabled) throw conflict("系统未确认该开机任务，请重新读取。");
        return { message: body.enabled ? "已启用开机任务。" : "已关闭开机任务。" };
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === "POST" && pathname === "/api/worker/invite") {
      requireService("worker");
      // This ephemeral capability must never enter the operation history,
      // service status, ordinary log stream or a GET response.
      sendJson(res, 200, { ok: true, ...await workerManager.invite() });
      return;
    }

    if (pathname === "/api/worker/connections" && ["GET", "POST"].includes(req.method)) {
      requireService("api");
      const api = serviceMap.get("api").healthUrl;
      if (req.method === "GET") {
        sendJson(res, 200, { ok: true, ...await workerManager.connection(api, { action: "list" }, fetch) });
        return;
      }
      const body = await readJsonBody(req, 4096);
      if (!["connect", "local", "check", "default", "remove"].includes(body?.action)) {
        throw conflict("不支持的节点操作。");
      }
      const run = () => {
        requireService("api");
        if (body.action === "local") requireService("worker");
        return workerManager.connection(api, body, fetch);
      };
      const result = body.action === "check" ? await run() : await withOperation("worker:" + body.action, run);
      if (body.action === "check") {
        // Git or deployment status can be unavailable even for a healthy
        // worker. Never turn a completed pairing into an ambiguous failure.
        const repo = await repoStatus().catch(() => ({ available: false }));
        result.update = await repoUpdater.workerUpdate(result.capabilities.build, repo);
      }
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === "POST" && pathname === "/api/worker/pair") {
      const operation = await beginManagedOperation("worker:pair", () => serviceStep(workerManager.service, "pair",
        () => workerManager.connection(serviceMap.get("api").healthUrl, { action: "local", setDefault: true }, fetch)), () => {
        requireService("worker");
        requireService("api");
      });
      sendJson(res, 202, { ok: true, operation });
      return;
    }

    if (req.method === "POST" && ["/api/worker/probe", "/api/worker/startup"].includes(pathname)) {
      const body = await readJsonBody(req);
      const probe = pathname.endsWith("/probe");
      if (!probe && typeof body?.enabled !== "boolean") {
        sendJson(res, 400, { ok: false, error: "请选择开启或关闭开机自启。" });
        return;
      }
      const phase = probe ? "probe" : "startup";
      const operation = await beginManagedOperation("worker:" + phase, () => serviceStep(workerManager.service, phase,
        () => probe ? workerManager.probe() : workerManager.setStartup(body.enabled)), () => requireService("worker"));
      sendJson(res, 202, { ok: true, operation });
      return;
    }

    if (req.method === "GET" && pathname === "/api/repo") {
      sendJson(res, 200, { ok: true, repo: await repoStatus() });
      return;
    }

    if (req.method === "POST" && pathname === "/api/repo/fetch") {
      const operation = await beginManagedOperation("repo:fetch", handleRepoFetch);
      sendJson(res, 202, { ok: true, operation });
      return;
    }

    if (req.method === "POST" && pathname === "/api/repo/pull") {
      // The page sends the commit the operator reviewed; a newer upstream is never pulled unseen.
      const options = await readPullOptions(req);
      if (options.applySchema) throw conflict("Apply schema requires the app update action.");
      const operation = await beginManagedOperation("repo:pull",
        admission => handleRepoPull(options.target, options.restartManager, options.supersedeTarget, admission),
        () => authorizeLocalUpdate(options, true));
      sendJson(res, 202, { ok: true, operation });
      return;
    }

    if (req.method === "GET" && pathname === "/api/manager/status") {
      // A slow database or unhealthy application cannot delay reconnects.
      res.setHeader("X-Manager-Instance", MANAGER_INSTANCE);
      sendJson(res, 200, { ok: true, restart: managerRestart });
      return;
    }

    if (req.method === "POST" && pathname === "/api/manager/restart") {
      const restart = await requestManagerRestart();
      // A lost connection during preflight must not strand the admitted restart and its lock.
      const handoff = () => setTimeout(launchManagerRestart, 300);
      if (res.destroyed) handoff();
      else {
        res.once("close", handoff);
        sendJson(res, 202, { ok: true, restart });
      }
      return;
    }

    const operationMatch = pathname.match(/^\/api\/operations\/([a-f0-9-]{36})$/);
    if (req.method === "GET" && operationMatch) {
      const operation = await operationJournal.read(operationMatch[1]);
      sendJson(res, operation ? 200 : 404, operation ? { ok: true, operation } : { ok: false, error: "Operation is no longer available. Refresh service status before retrying." });
      return;
    }

    const logsMatch = pathname.match(/^\/api\/logs\/([^/]+)$/);
    if (req.method === "GET" && logsMatch) {
      const errorsOnly = logsMatch[1] === "manager" && url.searchParams.get("errors") === "1";
      sendJson(res, 200, await readServiceLogs(logsMatch[1], { errorsOnly }));
      return;
    }

    const stackMatch = pathname.match(/^\/api\/stack\/([^/]+)$/);
    if (req.method === "POST" && stackMatch) {
      if (!["start-all", "stop-all", "restart-all", "refresh-app", "pull-update"].includes(stackMatch[1])) {
        sendJson(res, 400, { ok: false, error: "Unsupported stack action." }); return;
      }
      const options = stackMatch[1] === "pull-update" ? await readPullOptions(req) : {};
      const operation = await beginManagedOperation(stackMatch[1], admission => handleStackAction(stackMatch[1], options, admission),
        stackMatch[1] === "pull-update" ? () => authorizeLocalUpdate(options) : undefined);
      sendJson(res, 202, { ok: true, operation });
      return;
    }

    if (req.method === "GET" && pathname === "/api/env/worker-tools") {
      requireService("worker");
      const local = url.searchParams.get("source") === "local";
      if (!local) requireService("api");
      sendJson(res, 200, { ok: true, paths: await envManager.workerToolPaths({ local }) });
      return;
    }

    if (req.method === "GET" && ["/api/env", "/api/env/history"].includes(pathname)) {
      const file = url.searchParams.get("file");
      requireConfigRole(file);
      const data = pathname.endsWith("/history") ? { versions: await envManager.history(file) } : await envManager.view(file);
      sendJson(res, 200, { ok: true, ...data });
      return;
    }

    if (req.method === "POST" && ["/api/env/preview", "/api/env/save"].includes(pathname)) {
      const payload = await readJsonBody(req, 256 * 1024);
      requireConfigRole(payload?.file);
      const prepare = () => {
        requireConfigRole(payload.file);
        return envManager.prepare(payload, true);
      };
      if (pathname.endsWith("/preview")) {
        sendJson(res, 200, { ok: true, preview: (await envManager.prepare(payload)).preview });
      } else if (payload.apply === true) {
        const operation = await beginManagedOperation("env:apply", plan => plan.commit(), prepare);
        sendJson(res, 202, { ok: true, operation });
      } else {
        const result = await withOperation("env:save", plan => plan.commit(), undefined, prepare);
        sendJson(res, 200, { ok: true, ...result });
      }
      return;
    }

    if (req.method === "POST" && ["/api/config/export", "/api/config/import"].includes(pathname)) {
      const payload = await readJsonBody(req, 2 * 1024 * 1024);
      if (pathname.endsWith("/export")) {
        let included;
        const archive = await withOperation("config-export", () => configTransfer.exportConfig(payload.password, names => { included = names; }));
        res.setHeader("X-Config-File-Count", String(included.length));
        sendJson(res, 200, archive);
      } else {
        const files = await withOperation("config-import", () => configTransfer.importConfig(payload.password, payload.archive, envManager.checkImportedSpool));
        sendJson(res, 200, { ok: true, files });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/upload-tokens") {
      const payload = await readJsonBody(req);
      const result = await withOperation("upload-tokens", () => handleUploadTokenChange(payload));
      sendJson(res, 200, { ok: true, result, status: await allStatus() });
      return;
    }

    const webModeMatch = pathname.match(/^\/api\/services\/web\/mode\/([^/]+)$/);
    if (req.method === "POST" && webModeMatch) {
      requireService("web");
      if (!parseWebMode(webModeMatch[1])) { sendJson(res, 400, { ok: false, error: "Unsupported web mode." }); return; }
      const operation = await beginManagedOperation("web-mode:" + webModeMatch[1], () => handleWebModeChange(webModeMatch[1]));
      sendJson(res, 202, { ok: true, operation });
      return;
    }

    const serviceMatch = pathname.match(/^\/api\/services\/([^/]+)\/([^/]+)$/);
    if (req.method === "POST" && serviceMatch) {
      if (!serviceMap.has(serviceMatch[1])) { sendJson(res, 404, { ok: false, error: "Unknown service." }); return; }
      requireService(serviceMatch[1]);
      if (!["start", "stop", "restart"].includes(serviceMatch[2]) && !(serviceMatch[1] === "web" && serviceMatch[2] === "rebuild-restart")) {
        sendJson(res, 400, { ok: false, error: "Unsupported service action." }); return;
      }
      const operation = await beginManagedOperation(serviceMatch[1] + ":" + serviceMatch[2], () => handleAction(serviceMatch[1], serviceMatch[2]));
      sendJson(res, 202, { ok: true, operation });
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found." });
  } catch (error) {
    sendJson(res, error.statusCode || 500, {
      ok: false,
      error: cleanPowerShellError(error),
      result: error.restartOk === undefined ? undefined : { restartOk: error.restartOk, verified: false },
      code: error.code === "MANAGER_CSRF_MISMATCH" ? error.code : undefined,
      results: error.results || undefined
    });
  }
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(
      `Service Manager is already running or port ${PORT} is in use.`
    );
    console.error(`Open http://${HOST}:${PORT} or run npm run manager:stop first.`);
    process.exitCode = 1;
    return;
  }

  throw error;
});

if (require.main === module) server.listen(PORT, HOST, () => {
  eventLoopMonitor = require("node:perf_hooks").monitorEventLoopDelay({ resolution: 20 });
  eventLoopMonitor.enable();
  console.log(`Service Manager listening on http://${HOST}:${PORT}`);
  if (MANAGER_BASE_PATH) {
    console.log(`Service Manager base path: ${MANAGER_BASE_PATH}`);
  }
  console.log(
    `Service Manager auth: ${MANAGER_AUTH_ENABLED ? `enabled for ${MANAGER_AUTH_USERNAME}` : "not configured; HTTP access disabled"}`
  );
});

module.exports = {
  server, html, withOperation, handleAction, handleStackAction, requireService,
  handleWebModeChange, getServiceStatus, getDatabaseStatus, runStackActions,
  waitForProcessHealth, serviceMap, cleanPowerShellError, managerStatus, allStatus, beginManagedOperation,
  repoStatus, handleRepoFetch, handleRepoPull, parseRepoTarget
};
// Every top-level require has run; this is the code the running Manager executes.
snapshotLoadedCode();

// Login and dashboard share one palette, typography and control stylesheet.
function managerStyles() {
  return String.raw`
    /* Service Manager — status-first console.
       One question answered first: is the stack running normally?
       Overview banner -> per-service cards -> live output -> records. */
    :root {
      color-scheme: light dark;
      --bg: #f3f4f7;
      --surface: #ffffff;
      --surface-2: #f7f8fa;
      --line: #e2e5eb;
      --line-strong: #c9ced8;
      --text: #151821;
      --muted: #596273;
      --accent: #2456d4;
      --accent-ink: #ffffff;
      --ok: #167a46;
      --ok-bg: #e5f4eb;
      --ok-line: #b5dcc4;
      --warn: #9a5500;
      --warn-bg: #fff0d6;
      --warn-line: #f0cf94;
      --bad: #c0262d;
      --bad-bg: #fde8e8;
      --bad-line: #f0b9bb;
      --idle: #596273;
      --idle-bg: #eceef2;
      --idle-line: #d5d9e1;
      --shadow: 0 1px 2px rgba(20, 24, 33, .05), 0 1px 1px rgba(20, 24, 33, .03);
      --radius: 10px;
      --radius-sm: 7px;
      --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, "Helvetica Neue", Arial, sans-serif;
      --mono: ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", monospace;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1015;
        --surface: #151a21;
        --surface-2: #1b212a;
        --line: #262d38;
        --line-strong: #3a4352;
        --text: #e8ebf1;
        --muted: #9aa4b4;
        --accent: #6c97ff;
        --accent-ink: #0b1020;
        --ok: #4fd08a;
        --ok-bg: #12291d;
        --ok-line: #1f4a33;
        --warn: #f2b44d;
        --warn-bg: #2d2210;
        --warn-line: #55401a;
        --bad: #ff7d83;
        --bad-bg: #321619;
        --bad-line: #6a2a2f;
        --idle: #9aa4b4;
        --idle-bg: #1d232c;
        --idle-line: #303847;
        /* Transparent, not none: service cards append their status stripe to this
           list, and "none" in a shadow list voids the whole declaration. */
        --shadow: 0 0 #0000;
      }
    }

    * { box-sizing: border-box; }
    html { -webkit-text-size-adjust: 100%; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font: 14px/1.5 var(--font);
      -webkit-font-smoothing: antialiased;
    }
    h1, h2, h3, p, dl, dd { margin: 0; }
    code, .mono { font-family: var(--mono); }
    ::selection { background: color-mix(in srgb, var(--accent) 30%, transparent); }
    code {
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--surface-2);
      border: 1px solid var(--line);
      font-size: 12px;
    }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

    .progress {
      position: fixed;
      inset: 0 0 auto 0;
      height: 3px;
      z-index: 20;
      overflow: hidden;
      opacity: 0;
      transition: opacity .2s;
      pointer-events: none;
    }
    .progress::after {
      content: "";
      display: block;
      width: 35%;
      height: 100%;
      background: var(--accent);
      animation: slide 1.1s ease-in-out infinite;
    }
    body:has(#managerApp[data-operating="true"]) .progress { opacity: 1; }
    @keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(300%); } }

    .app {
      width: min(1480px, 100%);
      margin: 0 auto;
      padding: 24px 20px 40px;
      display: grid;
      gap: 20px;
    }
    .app > * { min-width: 0; }

    /* Top bar */
    .topbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .brand { flex: 1 1 auto; min-width: 0; }
    h1 { font-size: 24px; line-height: 1.2; font-weight: 700; letter-spacing: -.01em; }
    .sync {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 32px;
      padding: 0 12px;
      border: 1px solid var(--line);
      border-radius: 999px;
      background: var(--surface);
      color: var(--muted);
      font-size: 12.5px;
    }
    .sync-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--idle); flex: none; }
    .sync[data-state="live"] .sync-dot { background: var(--ok); animation: pulse 2s ease-out infinite; }
    .sync[data-state="offline"] { color: var(--bad); border-color: var(--bad-line); background: var(--bad-bg); }
    .sync[data-state="offline"] .sync-dot { background: var(--bad); }
    @keyframes pulse {
      0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--ok) 55%, transparent); }
      70%, 100% { box-shadow: 0 0 0 6px transparent; }
    }

    /* Buttons */
    .button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 34px;
      padding: 0 13px;
      border: 1px solid var(--line-strong);
      border-radius: var(--radius-sm);
      background: var(--surface);
      color: var(--text);
      font: 600 13px/1 var(--font);
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
      transition: background-color .12s, border-color .12s, color .12s;
    }
    .button:hover:not(:disabled) { background: var(--surface-2); border-color: var(--muted); }
    .button:active:not(:disabled) { transform: translateY(1px); }
    .button:disabled { opacity: .5; cursor: not-allowed; }
    .button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
    .button.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.08); }
    .button.warn { color: var(--warn); }
    .button.warn:hover:not(:disabled) { background: var(--warn-bg); border-color: var(--warn); }
    .button.warn.restart-needed:not(:disabled) { background: var(--warn); border-color: var(--warn); color: var(--surface); }
    .button.danger { color: var(--bad); }
    .button.danger:hover:not(:disabled) { background: var(--bad-bg); border-color: var(--bad); }
    .button.active { background: var(--text); border-color: var(--text); color: var(--bg); }
    .button.active:hover:not(:disabled) { background: var(--text); }

    /* Overview banner */
    .overview {
      --tone: var(--idle);
      --tone-bg: var(--idle-bg);
      --tone-line: var(--idle-line);
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 18px 24px;
      padding: 20px;
      border: 1px solid var(--tone-line);
      border-radius: var(--radius);
      background: var(--tone-bg);
    }
    .overview[data-tone="ok"] { --tone: var(--ok); --tone-bg: var(--ok-bg); --tone-line: var(--ok-line); }
    .overview[data-tone="warn"] { --tone: var(--warn); --tone-bg: var(--warn-bg); --tone-line: var(--warn-line); }
    .overview[data-tone="bad"] { --tone: var(--bad); --tone-bg: var(--bad-bg); --tone-line: var(--bad-line); }
    /* Guard and help text must not widen the counts column and squeeze the title. */
    .overview > p { grid-column: 1 / -1; }
    .overview-main { display: flex; align-items: center; gap: 16px; min-width: 0; }
    .overview-icon {
      flex: none;
      display: grid;
      place-items: center;
      width: 48px;
      height: 48px;
      border-radius: 50%;
      background: var(--tone);
      color: var(--bg);
    }
    .overview-icon svg { width: 26px; height: 26px; display: block; }
    .overview-text { min-width: 0; }
    .overview-text h2 { font-size: 20px; line-height: 1.25; font-weight: 700; color: var(--tone); }
    .overview-text p { margin-top: 2px; color: var(--text); overflow-wrap: anywhere; }
    .counts { display: flex; gap: 8px; align-self: center; }
    .count {
      min-width: 92px;
      padding: 8px 12px;
      border: 1px solid var(--tone-line);
      border-radius: var(--radius-sm);
      background: color-mix(in srgb, var(--surface) 70%, transparent);
    }
    .count dt { color: var(--muted); font-size: 12px; }
    .count dd { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1.3; }
    .count.ok dd { color: var(--ok); }
    .count.alert dd { color: var(--bad); }
    .tally { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 8px; }
    .tally-chip {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 32px;
      padding: 0 12px 0 10px;
      border: 1px solid var(--line);
      border-radius: 999px;
      background: var(--surface);
      color: var(--text);
      font: 500 13px/1 var(--font);
      cursor: pointer;
    }
    .tally-chip:hover:not(:disabled) { border-color: var(--muted); }
    .tally-chip i { width: 9px; height: 9px; border-radius: 50%; background: var(--idle); flex: none; }
    .tally-chip.ok i { background: var(--ok); }
    .tally-chip.warn i { background: var(--warn); }
    .tally-chip.off i { background: var(--bad); }
    .tally-chip em { font-style: normal; color: var(--muted); font-size: 12px; }
    .stack-actions { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 8px; padding-top: 14px; border-top: 1px solid var(--tone-line); align-items: center; }
    .stack-actions .label { color: var(--muted); font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; margin-right: 4px; }
    .server-role { display: flex; flex-wrap: wrap; gap: 12px 20px; align-items: center; justify-content: space-between; padding: 14px 18px; }
    .server-role h2 { font-size: 15px; }
    .server-role .mode-switch { margin: 0; }
    .server-role p { color: var(--muted); font-size: 13px; }
    .server-role .button { padding-inline: 12px; }
    [data-card="worker"] { grid-column: 1 / -1; }
    [data-card="worker"] .facts { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    @media (max-width: 680px) {
      [data-card="worker"] .facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .worker-tools { display: flex; flex-wrap: wrap; gap: 8px; }
    .worker-tools .button { white-space: normal; }
    .worker-jobs { margin: 0; padding-left: 20px; color: var(--muted); overflow-wrap: anywhere; }
    #bootTasks .worker-tools { margin: 10px 0; }
    #bootTasks .button { flex: 1 0 auto; }
    .server-role .mode-switch .button[aria-pressed=true] { color: var(--accent-ink); background: var(--accent); border-color: var(--accent); }
    .app [hidden] { display: none; }
    @media (max-width: 600px) {
      .server-role { padding: 14px; }
      .server-role .mode-switch { width: 100%; }
      .server-role .mode-switch .button { flex: 1 1 auto; padding-inline: 6px; min-height: 44px; font-size: 13px; }
      .worker-tools .button { flex: 1 1 45%; }
    }

    /* Current task: the live phase, the latest command feedback and the steps of
       the latest operation share one surface instead of three stacked blocks. */
    .activity { display: grid; gap: 10px; align-content: start; padding: 16px; }
    .activity h2 { font-size: 15px; }
    .activity p { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
    #currentTasks ul { list-style: none; padding: 0; margin: 0; }
    #currentTasks li { overflow-wrap: anywhere; }
    #currentTasks li strong { display: flex; align-items: center; gap: 8px; margin-bottom: 2px; font-size: 14px; }
    #currentTasks li strong::before { content: ""; flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
    #currentTasks li p { padding-left: 16px; }
    .activity .task-warning { color: var(--warn); }
    .activity .task-warning:empty { display: none; }
    .activity .action-readout { padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text); }
    .activity .action-readout:empty { display: none; }
    .activity .action-readout.error { border-color: var(--bad-line); background: var(--bad-bg); color: var(--bad); }
    /* Named phases describe real work; a build has no meaningful percentage. */
    .operation-detail { display: grid; gap: 6px; padding-top: 12px; border-top: 1px solid var(--line); }
    .operation-detail[hidden] { display: none; }
    .operation-detail h3 { font-size: 14px; }
    .operation-log summary { cursor: pointer; font-size: 13px; color: var(--muted); }
    .operation-steps { display: grid; gap: 7px; margin: 10px 0 0; padding-left: 22px; }
    .operation-steps li { font-size: 13px; overflow-wrap: anywhere; }
    .operation-steps li[data-state="failed"] { color: var(--bad); }
    .operation-steps li[data-state="running"] { color: var(--accent); font-weight: 700; }
    .operation-logs { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .service-help { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
    .command-reference summary { cursor: pointer; font-size: 13px; color: var(--muted); }
    .command-reference code { display: block; padding: 4px 0; font-size: 12px; overflow-wrap: anywhere; }
    .command-reference[open] > summary { margin-bottom: 8px; }
    .command-reference .ledger, .command-reference .service-help { margin-bottom: 8px; }

    /* Console: health, services and output lead the left column. The rail keeps
       the current task, incoming updates and the controller beside them. */
    .console { display: grid; gap: 20px; }
    .console > * { min-width: 0; }
    .side { display: grid; gap: 14px; align-content: start; min-width: 0; }
    .side .svc-ops .button { flex: 1 1 auto; }
    /* Without the rail, the repository and Manager panels pair up rather than stretch. */
    @media (min-width: 900px) and (max-width: 1199px) {
      .side { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); }
    }
    @media (min-width: 1200px) {
      .console {
        grid-template-columns: minmax(0, 1fr) 380px;
        grid-template-rows: auto auto 1fr;
        grid-template-areas: "overview ." "services ." "logs .";
        align-items: start;
      }
      .overview { grid-area: overview; }
      .services { grid-area: services; }
      .log-panel { grid-area: logs; }
      /* Rail items span every row, so a tall task card never stretches the overview
         row. The rest of the rail starts below the card, whose height the page
         script publishes. */
      .activity, .side { grid-column: 2; grid-row: 1 / -1; }
      .side { margin-top: calc(var(--activity-height, 0px) + 14px); }
    }
    @media (min-width: 1200px) and (min-height: 640px) {
      /* A long failure report must scroll away to expose Retry update below it. */
      .activity:not(.update-pending) { position: sticky; top: 16px; z-index: 2; box-shadow: 0 6px 18px -10px rgba(20, 24, 33, .35); }
    }

    /* Settings change rarely, so they follow the console after a wider break. */
    .settings { margin-top: 12px; }
    .settings-grid { display: grid; gap: 14px; align-items: start; }
    @media (min-width: 900px) {
      .settings-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .settings-grid > :first-child { grid-row: span 2; }
    }
    @media (min-width: 1200px) {
      .settings-grid { grid-template-columns: minmax(0, 5fr) minmax(0, 4fr) minmax(0, 3fr); }
      .settings-grid > :first-child { grid-row: auto; }
    }

    /* Sections */
    .section-head { display: flex; align-items: baseline; gap: 12px; margin-bottom: 10px; }
    .section-head h2 { font-size: 15px; font-weight: 700; }
    .section-note { color: var(--muted); font-size: 12.5px; }

    /* Service cards */
    /* Two equal columns once the bay is 640px wide keep four cards as a 2 × 2 block,
       never 3 + 1. The bay sizes them from its own width, not a container query:
       WebKit lays a query container out before styling newly inserted cards, and
       that momentarily empty section clamped the page's scroll position. */
    .bay {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, max(313px, calc(50% - 7px))), 1fr));
      gap: 14px;
    }
    .svc {
      --tone: var(--idle);
      color: var(--text);
      display: grid;
      gap: 14px;
      align-content: start;
      padding: 16px 18px 18px;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: var(--surface);
      box-shadow: var(--shadow), inset 0 3px 0 var(--tone);
      min-width: 0;
    }
    .svc.ok { --tone: var(--ok); }
    .svc.warn { --tone: var(--warn); }
    .svc.off { --tone: var(--bad); }
    .svc.flash { animation: flash 1.2s ease-out; }
    @keyframes flash { 0% { outline: 3px solid var(--accent); outline-offset: 2px; } 100% { outline: 3px solid transparent; outline-offset: 2px; } }
    .svc-head { display: flex; align-items: flex-start; gap: 12px; justify-content: space-between; }
    .svc-title { min-width: 0; }
    .svc-title h3 { font-size: 16px; line-height: 1.3; font-weight: 700; }
    .svc-sub { color: var(--muted); font-size: 12.5px; overflow-wrap: anywhere; }
    .badge {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-height: 26px;
      padding: 0 11px 0 9px;
      border-radius: 999px;
      border: 1px solid var(--idle-line);
      background: var(--idle-bg);
      color: var(--idle);
      font-size: 12.5px;
      font-weight: 700;
    }
    .badge i { width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
    .badge.ok { color: var(--ok); background: var(--ok-bg); border-color: var(--ok-line); }
    .badge.warn { color: var(--warn); background: var(--warn-bg); border-color: var(--warn-line); }
    .badge.warn i { border-radius: 2px; transform: rotate(45deg); }
    .badge.off { color: var(--bad); background: var(--bad-bg); border-color: var(--bad-line); }
    .badge.off i { border-radius: 1px; }
    .svc-error { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .svc-error .svc-issue { flex: 1 1 200px; min-width: 0; }
    .copy-error { flex: none; min-width: 94px; }
    .clipboard-buffer { position: fixed; left: -9999px; top: 0; }
    .svc-issue {
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      font-size: 13px;
      overflow-wrap: anywhere;
      background: var(--idle-bg);
      color: var(--text);
    }
    .svc.warn .svc-issue { background: var(--warn-bg); }
    .svc.off .svc-issue { background: var(--bad-bg); }
    .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px 16px; }
    .fact { min-width: 0; }
    .fact dt { color: var(--muted); font-size: 12px; }
    .fact dd { font-family: var(--mono); font-size: 13px; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
    .svc-ops { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 14px; border-top: 1px solid var(--line); }
    .svc-ops .spacer { flex: 1 1 auto; }
    .mode-switch { display: inline-flex; gap: 0; margin-right: auto; }
    .mode-switch .button { border-radius: 0; margin-left: -1px; }
    .mode-switch .button:first-child { border-radius: var(--radius-sm) 0 0 var(--radius-sm); margin-left: 0; }
    .mode-switch .button:last-child { border-radius: 0 var(--radius-sm) var(--radius-sm) 0; }

    /* Panels */
    .panel { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); box-shadow: var(--shadow); min-width: 0; }
    .panel-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--line); }
    .panel-head h3 { font-size: 14px; font-weight: 700; }
    .panel-head .path-chip { margin-left: auto; font-family: var(--mono); font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
    .panel-body { padding: 16px; }
    .panel-head .badge { margin-left: auto; }

    /* Repository and Manager maintenance */
    .maint-body { display: grid; gap: 14px; }
    .notice { padding: 8px 10px; border: 1px solid var(--idle-line); border-radius: var(--radius-sm); background: var(--idle-bg); font-size: 13px; overflow-wrap: anywhere; white-space: pre-line; }
    .notice[data-tone="ok"] { border-color: var(--ok-line); background: var(--ok-bg); }
    .notice[data-tone="warn"] { border-color: var(--warn-line); background: var(--warn-bg); }
    .notice[data-tone="bad"] { border-color: var(--bad-line); background: var(--bad-bg); }
    .notice[hidden] { display: none; }
    .commits { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
    .commits li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0 10px; font-size: 13px; }
    .commits code { align-self: start; }
    .commits span { overflow-wrap: anywhere; }
    .commits small { grid-column: 2; color: var(--muted); font-size: 12px; }
    .impact { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 10px; color: var(--muted); font-size: 12.5px; }
    .impact b { padding: 1px 9px; border: 1px solid var(--warn-line); border-radius: 999px; background: var(--warn-bg); color: var(--warn); font-size: 12px; }
    .impact.touches b { border-color: var(--line-strong); background: transparent; color: var(--muted); }
    .repo-actions { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; padding-top: 14px; border-top: 1px solid var(--line); }
    .repo-actions .button { padding-inline: 8px; white-space: normal; line-height: 1.25; }
    .repo-foot { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .repo-foot details { min-width: 0; }
    .repo-log { flex: none; padding: 0; border: 0; background: transparent; color: var(--muted); font: 13px/1.5 var(--font); cursor: pointer; }
    .repo-log:hover, .repo-log:focus-visible { text-decoration: underline; }

    /* Live output */
    .log-panel { overflow: hidden; }
    .log-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 10px 14px; border-bottom: 1px solid var(--line); }
    .log-head h3 { font-size: 14px; font-weight: 700; }
    .live-state { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12.5px; font-weight: 600; }
    .live-state-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--idle); }
    .live-state.live { color: var(--ok); }
    .live-state.live .live-state-dot { background: var(--ok); }
    .live-state.syncing .live-state-dot { background: var(--accent); }
    .live-state.paused { color: var(--warn); }
    .live-state.paused .live-state-dot { background: var(--warn); }
    .live-state.error { color: var(--bad); }
    .live-state.error .live-state-dot { background: var(--bad); }
    .chan-tabs { display: inline-flex; flex-wrap: wrap; gap: 4px; padding: 3px; border-radius: 9px; background: var(--surface-2); border: 1px solid var(--line); }
    .chan-tab {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-height: 28px;
      padding: 0 11px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--muted);
      font: 600 13px/1 var(--font);
      cursor: pointer;
    }
    .chan-tab:hover:not(:disabled) { color: var(--text); }
    .chan-tab:disabled { opacity: .5; cursor: not-allowed; }
    .chan-tab.active { background: var(--surface); color: var(--text); box-shadow: 0 0 0 1px var(--line-strong); }
    .tab-led { width: 7px; height: 7px; border-radius: 50%; background: var(--line-strong); }
    .chan-tab.is-online .tab-led { background: var(--ok); }
    .rec-controls { margin-left: auto; display: flex; gap: 8px; align-items: center; }
    .rate-switch { display: inline-flex; }
    .rate-switch .button { border-radius: 0; margin-left: -1px; min-height: 30px; }
    .rate-switch .button:first-child { border-radius: var(--radius-sm) 0 0 var(--radius-sm); margin-left: 0; }
    .rate-switch .button:last-child { border-radius: 0 var(--radius-sm) var(--radius-sm) 0; }
    .rec-controls > .button { min-height: 30px; }

    .log {
      height: 340px;
      overflow: auto;
      background: #0b0e13;
      color: #d6dce6;
      font: 12.5px/1.55 var(--mono);
      overscroll-behavior: contain;
    }
    .stream + .stream { border-top: 1px solid #232a35; }
    .stream-gutter {
      position: sticky;
      top: 0;
      display: flex;
      gap: 10px;
      align-items: baseline;
      padding: 5px 14px;
      background: #121720;
      border-bottom: 1px solid #232a35;
      z-index: 1;
    }
    .stream-name { font-weight: 700; text-transform: uppercase; font-size: 11px; letter-spacing: .06em; color: #9db4ff; }
    .stream-stderr .stream-name { color: #ffb36b; }
    .stream-file { color: #7d8797; font-size: 11.5px; overflow-wrap: anywhere; }
    .stream-body { margin: 0; padding: 8px 0; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
    .stream-line { display: block; padding: 0 14px; }
    .stream-line:hover { background: #151b25; }
    .line-warn { color: #f2c46d; }
    .line-err { color: #ff8b90; background: rgba(255, 90, 100, .08); }
    .log-empty { display: grid; place-content: center; gap: 4px; height: 100%; padding: 24px; text-align: center; color: #a5afbf; }
    .log-empty-sub { font-size: 12px; color: #6f7a8b; }
    .log-foot { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 8px 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; }
    .follow-pill { padding: 1px 9px; border-radius: 999px; border: 1px solid var(--line-strong); font-size: 12px; font-weight: 600; }
    .follow-pill.on { color: var(--ok); border-color: var(--ok-line); background: var(--ok-bg); }
    .output-meta { overflow-wrap: anywhere; }
    .log-paths { margin-left: auto; font-family: var(--mono); font-size: 11.5px; overflow-wrap: anywhere; }

    /* Database list */
    .ledger { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0; }
    .ledger dt, .ledger dd { padding: 9px 0; border-bottom: 1px solid var(--line); }
    .ledger dt { color: var(--muted); padding-right: 16px; }
    .ledger dd { text-align: right; font-family: var(--mono); font-size: 13px; overflow-wrap: anywhere; }
    .ledger dt:nth-last-of-type(1), .ledger dd:last-of-type { border-bottom: 0; }
    .ledger dd.good { color: var(--ok); font-weight: 700; }
    .ledger dd.bad { color: var(--bad); font-weight: 700; }

    /* Credentials */
    .cred-desc { color: var(--muted); margin-bottom: 14px; }
    .cred-grid { display: grid; gap: 16px; }
    .field-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 6px; }
    .field label { font-weight: 600; }
    .cred-state { padding: 1px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--idle-bg); color: var(--idle); font-family: var(--mono); }
    .cred-state.configured { background: var(--ok-bg); color: var(--ok); }
    .cred-state.inherited { background: var(--warn-bg); color: var(--warn); }
    .input-row { display: flex; gap: 8px; flex-wrap: wrap; }
    .cred-input {
      flex: 1 1 200px;
      min-width: 0;
      min-height: 34px;
      padding: 0 10px;
      border: 1px solid var(--line-strong);
      border-radius: var(--radius-sm);
      background: var(--surface);
      color: var(--text);
      font: 13px var(--mono);
    }
    .cred-input:disabled { opacity: .5; }
    .cred-input[aria-invalid="true"] { border-color: var(--bad); }
    .field-help { margin-top: 6px; color: var(--muted); font-size: 12.5px; }
    .share { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-weight: 400 !important; }
    .form-foot { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--line); }
    .form-foot p { flex: 1 1 260px; color: var(--muted); font-size: 12.5px; }
    .backup { display: grid; gap: 14px; }
    .backup .cred-desc { margin-bottom: 0; }
    .backup .field label { display: block; margin-bottom: 6px; }
    .backup .cred-input { width: 100%; }
    .backup-step { display: grid; justify-items: start; gap: 8px; padding-top: 14px; border-top: 1px solid var(--line); }
    .backup-step .field { justify-self: stretch; }
    .backup-step .field-help { margin-top: 0; }
    #backupResult { overflow-wrap: anywhere; }
    #backupResult:empty { display: none; }
    input[type="file"] { max-width: 100%; color: var(--muted); font: 13px var(--font); }
    input[type="file"]::file-selector-button {
      margin-right: 10px;
      min-height: 34px;
      padding: 0 13px;
      border: 1px solid var(--line-strong);
      border-radius: var(--radius-sm);
      background: var(--surface);
      color: var(--text);
      font: 600 13px/1 var(--font);
      cursor: pointer;
    }
    input[type="file"]::file-selector-button:hover { background: var(--surface-2); border-color: var(--muted); }

    /* Dialog + toast */
    .action-dialog { width: min(420px, calc(100vw - 32px)); padding: 0; border: 1px solid var(--line-strong); border-radius: 12px; background: var(--surface); color: var(--text); box-shadow: 0 24px 60px rgba(0, 0, 0, .3); }
    .action-dialog:has(fieldset) { width: min(520px, calc(100vw - 32px)); }
    .action-dialog::backdrop { background: rgba(10, 12, 18, .55); }
    .action-dialog form { padding: 20px; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto; gap: 12px; max-height: calc(100dvh - 48px); overflow-wrap: anywhere; }
    .action-dialog h2 { font-size: 17px; }
    .dlg-content { overflow: auto; }
    .dlg-body { color: var(--muted); }
    .dlg-choices fieldset { min-width: 0; margin: 14px 0 0; padding: 0; border: 0; }
    .dlg-choices legend { padding: 0; font-weight: 700; }
    .dlg-choices label { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 9px; padding-top: 10px; cursor: pointer; }
    .dlg-choices label:has(:disabled) { cursor: not-allowed; color: var(--muted); }
    .dlg-choices .dlg-restart[hidden] { display: none; }
    .dlg-choices .dlg-restart { border-top: 1px solid var(--line); margin-top: 14px; padding-top: 12px; }
    .dlg-choices input { align-self: start; margin: 4px 0 0 4px; accent-color: var(--accent); }
    .dlg-choices small { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 4px; background: var(--surface-2); color: var(--accent); font-weight: 600; }
    .dlg-description, .dlg-warning { display: block; margin-top: 3px; font-size: 13px; color: var(--muted); }
    .dlg-warning { color: var(--warn); font-weight: 600; }
    .dlg-warning[hidden] { display: none; }
    .dlg-after:not(:empty) { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line); }
    .dlg-after ol { margin: 4px 0 0; padding-left: 22px; }
    .dlg-after li { font-size: 13px; }
    .dlg-after code { display: block; margin: 4px 0; }
    .dlg-ops { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 6px; }
    .toast {
      position: fixed;
      left: 50%;
      bottom: 24px;
      max-width: min(480px, calc(100vw - 32px));
      padding: 10px 16px;
      border-radius: var(--radius-sm);
      background: var(--text);
      color: var(--bg);
      font-weight: 500;
      box-shadow: 0 8px 24px rgba(0, 0, 0, .25);
      transform: translate(-50%, 16px);
      opacity: 0;
      pointer-events: none;
      transition: opacity .18s, transform .18s;
      z-index: 30;
    }
    .toast.show { opacity: 1; transform: translate(-50%, 0); }

    @media (max-width: 900px) {
      .overview { grid-template-columns: minmax(0, 1fr); }
      .counts { flex-wrap: wrap; }
    }
    @media (max-width: 560px) {
      .app { padding: 16px 12px 32px; gap: 16px; }
      h1 { font-size: 21px; }
      .overview { padding: 16px; }
      .overview-icon { width: 40px; height: 40px; }
      .overview-text h2 { font-size: 17px; }
      .count { flex: 1 1 0; min-width: 0; }
      .stack-actions .button { flex: 1 1 calc(50% - 8px); }
      .stack-actions .label { flex-basis: 100%; }
      .svc { padding: 14px; }
      .svc-ops .button { flex: 1 1 auto; }
      .mode-switch { flex: 1 1 100%; }
      .mode-switch .button { flex: 1 1 0; }
      .log { height: 260px; font-size: 12px; }
      .rec-controls { margin-left: 0; width: 100%; justify-content: space-between; }
      .chan-tabs { width: 100%; }
      .chan-tab { flex: 1 1 0; justify-content: center; padding: 0 6px; }
      .log-paths { margin-left: 0; }
    }
    @media (pointer: coarse) {
      .button, .chan-tab, .tally-chip, .cred-input, .repo-log, .dlg-choices label { min-height: 42px; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        scroll-behavior: auto !important;
        animation-duration: .01ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: .01ms !important;
      }
    }
`;
}

function html(csrfToken = "") {
  const nodeOnly = serverRole === "worker";
  const hasNode = serverRole !== "primary";
  const roleNames = { primary: "主服务器", worker: "视频处理节点", combined: "主站 + 节点" };
  const help = {
    primary: "运行博客、数据库和上传 API，可分发任务到其他机器。",
    worker: "仅处理视频任务，不启动网站和数据库。",
    combined: "本机运行完整博客，同时接收视频处理任务。"
  };
  return String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>Service Manager</title>
  <style>${managerStyles()}${envStyles()}${workerStyles()}</style>
</head>
<body>
  <div class="progress" aria-hidden="true"></div>
  <main id="managerApp" class="app" aria-busy="false">
    <header class="topbar">
      <div class="brand">
        <h1>Service Manager</h1>
      </div>
      <div class="sync" id="syncState" data-state="connecting" role="status" aria-live="polite">
        <span class="sync-dot" aria-hidden="true"></span>
        <span id="syncText">Connecting...</span>
      </div>
      <button class="button" type="button" id="refreshButton">Refresh</button>
      <button class="button" type="button" id="logoutButton" lang="zh-CN">退出登录</button>
    </header>

    <section class="panel server-role" aria-labelledby="roleTitle" lang="zh-CN">
      <div><h2 id="roleTitle">服务器角色</h2><p id="roleNote">${help[serverRole]}</p></div>
      <div class="mode-switch" role="group" aria-label="服务器角色">
        ${Object.entries(roleNames).map(([id, label]) => '<button class="button" type="button" disabled data-role="' + id
          + '" aria-pressed="' + (serverRole === id) + '">' + label + '</button>').join("")}
      </div>
    </section>

    <div class="console">
      <section class="overview" id="overview" data-tone="pending" aria-labelledby="overviewTitle">
        <div class="overview-main">
          <span class="overview-icon" id="overviewIcon" aria-hidden="true"></span>
          <div class="overview-text">
            <h2 id="overviewTitle">Checking services...</h2>
            <p id="overviewDetail">Reading the current state of the local stack.</p>
          </div>
        </div>
        <dl class="counts" id="summary" aria-label="Stack status overview">
          <div class="count" id="sumRunning"><dt>Running</dt><dd class="record-value">—</dd></div>
          <div class="count" id="sumHealthy"><dt>Healthy</dt><dd class="record-value">—</dd></div>
          <div class="count" id="sumStopped"><dt>Stopped</dt><dd class="record-value">—</dd></div>
        </dl>
        <div class="tally" id="tally" aria-label="Service status — select to jump to its card"></div>
        <div class="stack-actions" role="group" aria-label="Full stack controls">
          <span class="label">Whole stack</span>
          <button class="button primary" type="button" data-stack="start-all">Start all</button>
          <button class="button warn" type="button" data-stack="restart-all">Restart all</button>
          <button class="button danger" type="button" data-stack="stop-all">Stop all</button>
          ${systemd ? "" : '<button class="button" type="button" data-stack="refresh-app">Update ' + appNames() + '</button>'}
        </div>
        <p class="dlg-warning" data-launch-block hidden></p>
        <p class="service-help">${nodeOnly ? "Node mode manages Video Worker only. Finish active jobs before updating." :
          "Start order · " + (hasNode ? "PostgreSQL → CMS → Worker → API → Web" : "PostgreSQL → CMS → API → Web") +
          ". Stop in reverse order. " + (systemd ? "Units are managed by systemd." : "Restart reuses the current Web build. Update installs dependencies and rebuilds Production Web.")}</p>
      </section>

      <section class="panel activity current-tasks" id="activity" aria-labelledby="currentTasksTitle">
        <h2 id="currentTasksTitle" lang="zh-CN">当前任务</h2>
        <div id="currentTasks" role="status" aria-live="polite" aria-atomic="true" lang="zh-CN"><p>正在读取任务状态…</p></div>
        <p id="taskConnectionStatus" class="task-warning" role="status" aria-live="polite" lang="zh-CN"></p>
        <p class="action-readout" id="actionReadout" role="status" aria-live="polite"></p>
        <div class="operation-detail" id="operationPanel" hidden>
          <h3 id="operationTitle">Service operation</h3>
          <p id="operationSummary" role="status" aria-live="polite"></p>
          <details class="operation-log" id="operationDetails" open>
            <summary>Steps and logs</summary>
            <ol class="operation-steps" id="operationSteps"></ol>
            <div class="operation-logs">
              <button class="button" type="button" data-log="app-dependencies">View dependency install log</button>
              ${nodeOnly ? "" : '<button class="button" type="button" data-log="web-build">View Web build log</button>'}
              <button class="button" type="button" data-log="repo">View Git log</button>
            </div>
          </details>
        </div>
      </section>

      <section class="services" aria-labelledby="servicesTitle">
        <div class="section-head">
          <h2 id="servicesTitle">Services</h2>
          <span class="section-note">Checked every 2 s</span>
        </div>
        <div class="bay" id="cards" aria-label="Managed services"></div>
      </section>

      <section class="panel log-panel" id="outputMonitor" aria-label="Live output monitor">
        <header class="log-head">
          <h3>Live output</h3>
          <span class="live-state" id="liveLogState"><span class="live-state-dot" aria-hidden="true"></span><span id="liveLogStateText">Idle</span></span>
          <div class="chan-tabs" role="group" aria-label="Live output source">
            ${hasNode ? '<button class="chan-tab" type="button" data-log="worker" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>Worker</button>' : ""}
            <button class="chan-tab" ${nodeOnly ? "hidden" : ""} type="button" data-log="web" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>Web</button>
            <button class="chan-tab" type="button" data-log="app-dependencies" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>Dependencies</button>
            <button class="chan-tab" ${nodeOnly ? "hidden" : ""} type="button" data-log="web-build" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>Build</button>
            <button class="chan-tab" ${nodeOnly ? "hidden" : ""} type="button" data-log="api" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>API</button>
            <button class="chan-tab" ${nodeOnly ? "hidden" : ""} type="button" data-log="cms" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>CMS</button>
            <button class="chan-tab" ${nodeOnly ? "hidden" : ""} type="button" data-log="schema" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>Schema</button>
            <button class="chan-tab" type="button" data-log="repo" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>Git</button>
            <button class="chan-tab" type="button" data-log="manager" aria-pressed="false"><i class="tab-led" aria-hidden="true"></i>Manager</button>
          </div>
          <div class="rec-controls">
            <div class="rate-switch" role="group" aria-label="Live output refresh interval">
              <button class="button active" type="button" data-log-interval="3000" aria-pressed="true">3s</button>
              <button class="button" type="button" data-log-interval="10000" aria-pressed="false">10s</button>
            </div>
            <button class="button" type="button" id="toggleLogPolling" aria-pressed="false">Pause</button>
          </div>
        </header>
        <div class="log" id="log" role="region" aria-label="Live service output" aria-live="off" tabindex="0">
          <div class="log-empty"><p>Loading ${nodeOnly ? "Worker" : "Web"} output</p><p class="log-empty-sub">Connecting to the live output buffer...</p></div>
        </div>
        <footer class="log-foot">
          <span class="follow-pill on" id="followPill" title="Auto-scrolling to newest output">Follow</span>
          <p class="output-meta" id="liveLogMeta" role="status" aria-live="polite">Waiting for a log source.</p>
          <p class="log-paths" id="logPaths"></p>
        </footer>
      </section>

      <div class="side">
        <section class="panel" id="repoPanel" aria-labelledby="repoTitle">
          <header class="panel-head">
            <h3 id="repoTitle">Source repository</h3>
            <span class="path-chip" id="repoChip">Git</span>
          </header>
          <div class="panel-body maint-body">
            <p class="notice" id="repoNotice" role="status" aria-live="polite">Reading Git status...</p>
            <dl class="ledger" id="repoMeta"></dl>
            <div id="repoIncoming"></div>
            <div class="repo-actions">
              <button class="button" type="button" data-repo="fetch">Check for updates</button>
              <button class="button primary" type="button" data-repo="pull" disabled>Pull</button>
            </div>
            <p class="notice" id="schemaFeedback" role="status" hidden></p>
            <div class="repo-foot">
              <details class="command-reference">
                <summary>Checkout and commands</summary>
                <dl class="ledger" id="repoLocation"></dl>
                <p class="service-help">${nodeOnly
                  ? "Pull updates the checked-out code. A worker update installs the API workspace and restarts the video node without running a CMS upgrade or a Web build."
                  : systemd ? "Pull updates the reviewed commit and restarts affected running checkout units. Automatic schema upgrades require CMS, API and Web in this checkout. Production Web rebuilds before starting. Separate releases require deployment."
                  : process.platform === "win32"
                    ? "Pull fast-forwards to the reviewed commit and keeps unrelated edits. Pull and update installs dependencies and applies required CMS schema changes before building and starting the selected services. Pull only leaves service updates to you. Retry update can resume the saved commit or replace it with a reviewed fast-forward."
                    : LOCAL_UPDATE_UNAVAILABLE}</p>
                <code>node scripts/service-control.cjs repo status</code><code>node scripts/service-control.cjs repo fetch</code><code>node scripts/service-control.cjs repo pull [COMMIT]</code>${systemd ? '<code id="repoDeployCommand"></code>' : ""}${process.platform === "win32" ? "<code>node scripts/service-control.cjs stack pull-update [COMMIT]</code><code>node scripts/service-control.cjs stack pull-update NEW --supersede PENDING</code><code>node scripts/service-control.cjs repo pull NEW --supersede PENDING</code>" : ""}
              </details>
              <button class="repo-log" type="button" data-log="repo">Git output</button>
            </div>
          </div>
        </section>

        <section class="panel" id="managerPanel" aria-labelledby="managerTitle">
          <header class="panel-head">
            <h3 id="managerTitle">Service Manager</h3>
            <span class="badge" id="managerBadge"><i aria-hidden="true"></i><span>Checking</span></span>
          </header>
          <div class="panel-body maint-body">
            <p class="notice" id="managerIssue" role="status" aria-live="polite" hidden></p>
            <dl class="facts" id="managerFacts" aria-label="Manager runtime"></dl>
            <div class="svc-ops">
              <button class="button warn" type="button" data-manager="restart" aria-describedby="managerIssue" disabled>Restart Manager</button>
              <button class="button" type="button" data-log="manager" aria-label="Watch Service Manager output">Logs</button>
              <button class="button" type="button" data-copy-error="manager" aria-label="Copy Service Manager error log">Copy error log</button>
            </div>
            ${process.platform === "win32" ? '<details class="command-reference" id="bootTasks" lang="zh-CN"><summary>Windows 开机自启</summary>'
              + '<p class="service-help">修改本仓库的开机任务，当前进程保持原状。视频节点自启在节点卡片中单独设置。</p>'
              + '<div class="worker-tools" id="bootControls"></div><p class="service-help" role="status" id="bootStatus"></p></details>' : ""}
            <details class="command-reference">
              <summary>How restart works and commands</summary>
              <p class="service-help">Restart reloads the Manager's code and settings. Managed services keep running. ${systemd
                ? "It asks systemd to restart " + MANAGER_UNIT + " through the sudoers entry."
                : "It uses deployment/windows/manager-service.ps1, like npm run manager:restart."} Sessions live in memory, so sign in again afterwards.</p>
              ${systemd
                ? "<code>sudo systemctl restart " + MANAGER_UNIT + "</code><code>systemctl status " + MANAGER_UNIT + "</code><code>journalctl -u " + MANAGER_UNIT + " -f</code>"
                : "<code>npm run manager:restart</code><code>npm run manager:status</code>"}
            </details>
          </div>
        </section>
      </div>
    </div>

    ${workerSection(serverRole)}
    ${envSection(serverRole, process.platform)}
    <section class="settings" aria-labelledby="settingsTitle">
      <div class="section-head">
        <h2 id="settingsTitle">Settings</h2>
      </div>
      <div class="settings-grid">
        <section class="panel" aria-label="Publishing credentials" ${nodeOnly ? "hidden" : ""}>
          <header class="panel-head">
            <h3>Publishing credentials</h3>
            <span class="path-chip" id="tokenPath">Checking...</span>
          </header>
          <div class="panel-body">
            <p class="cred-desc" id="tokenSource">Checking the API configuration source…</p>
            <p class="dlg-warning" data-launch-block hidden></p>
            <form class="token-form" id="tokenForm" novalidate>
              <div class="cred-grid">
                <div class="field">
                  <div class="field-top">
                    <label for="uploadToken">Video &amp; albums</label>
                    <span class="cred-state" id="uploadTokenStatus">Checking...</span>
                  </div>
                  <div class="input-row">
                    <input class="cred-input" id="uploadToken" name="uploadToken" type="password" autocomplete="new-password" spellcheck="false" minlength="24" maxlength="256" placeholder="Leave blank to keep current" aria-describedby="uploadTokenHelp" />
                    <button class="button" type="button" data-token-generate="uploadToken">Generate</button>
                    <button class="button" type="button" data-token-toggle="uploadToken" aria-label="Show video and album token">Show</button>
                  </div>
                  <p class="field-help" id="uploadTokenHelp"><code>UPLOAD_API_TOKEN</code> protects video uploads, albums, photos, and film-scan jobs.</p>
                </div>

                <div class="field">
                  <div class="field-top">
                    <label for="articleToken">Articles</label>
                    <span class="cred-state" id="articleTokenStatus">Checking...</span>
                  </div>
                  <div class="input-row">
                    <input class="cred-input" id="articleToken" name="articleToken" type="password" autocomplete="new-password" spellcheck="false" minlength="24" maxlength="256" placeholder="Leave blank to keep current" aria-describedby="articleTokenHelp" />
                    <button class="button" type="button" data-token-generate="articleToken">Generate</button>
                    <button class="button" type="button" data-token-toggle="articleToken" aria-label="Show article token">Show</button>
                  </div>
                  <label class="share" for="articleUsesUploadToken">
                    <input id="articleUsesUploadToken" name="articleUsesUploadToken" type="checkbox" />
                    Use the video &amp; album token for articles
                  </label>
                  <p class="field-help" id="articleTokenHelp">To stop sharing, enter a separate article token before saving.</p>
                </div>
              </div>
              <div class="form-foot">
                <p>Each short code identifies a saved credential. The API confirms active credentials after a restart.</p>
                <button class="button primary" type="submit" id="saveTokensButton">Save tokens &amp; restart API</button>
              </div>
            </form>
          </div>
        </section>

        <section class="panel" aria-label="Configuration backup">
          <header class="panel-head"><h3>Configuration backup</h3></header>
          <div class="panel-body backup">
            <p class="cred-desc">Transfer encrypted configuration between servers, including .env credentials. Use the same backup password on both servers.</p>
            <div class="field">
              <label for="backupPassword">Backup password (12–256 characters)</label>
              <input class="cred-input" id="backupPassword" type="password" autocomplete="new-password" maxlength="256">
            </div>
            <div class="backup-step">
              <button class="button" id="backupExport" type="button">Export configuration</button>
              <p class="field-help">Includes available application and deployment environment files, project Compose, Nginx, systemd and database tuning files. Back up live host service definitions, certificates, database records and media separately.</p>
            </div>
            <div class="backup-step">
              <div class="field">
                <label for="backupFile">Backup file</label>
                <input id="backupFile" type="file" accept=".json,application/json">
              </div>
              <button class="button" id="backupImport" type="button">Import configuration</button>
              <p class="field-help">Import replaces matching configuration files. Review server addresses and paths before restarting services.</p>
            </div>
            <p id="backupResult" role="status"></p>
          </div>
        </section>

        <aside class="panel" aria-label="Database" ${nodeOnly ? "hidden" : ""}>
          <header class="panel-head">
            <h3>Database</h3>
            <span class="path-chip">PostgreSQL</span>
          </header>
          <div class="panel-body">
            <dl class="ledger" id="databaseMeta"></dl>
          </div>
        </aside>
      </div>
    </section>
  </main>

  <dialog id="actionDialog" class="action-dialog" aria-labelledby="actionDialogTitle" aria-describedby="actionDialogMessage">
    <form method="dialog">
      <h2 id="actionDialogTitle">Confirm service operation</h2>
      <div class="dlg-content">
        <p class="dlg-body" id="actionDialogMessage"></p>
        <div class="dlg-choices"></div>
        <div class="dlg-after" aria-live="polite"></div>
      </div>
      <div class="dlg-ops">
        <button class="button" value="cancel" autofocus>Cancel</button>
        <button class="button warn" id="actionDialogConfirm" value="confirm">Continue</button>
      </div>
    </form>
  </dialog>
  <div class="toast" id="toast" role="status" aria-live="polite" aria-atomic="true"></div>

  <script>
    const API_BASE = ${JSON.stringify(MANAGER_BASE_PATH)};
    const PAGE_INSTANCE = ${JSON.stringify(MANAGER_INSTANCE)};
    const SERVER_ROLE = ${JSON.stringify(serverRole)};
    const APP_NAMES = ${JSON.stringify(appNames())};
    const MUTATION_HEADERS = {
      "Content-Type": "application/json",
      "X-Manager-Role": SERVER_ROLE,
      "X-Manager-CSRF": ${JSON.stringify(csrfToken)}
    };
    const backupPassword = document.getElementById("backupPassword");
    const backupFile = document.getElementById("backupFile");
    const backupResult = document.getElementById("backupResult");
    for (const action of ["export", "import"]) {
      const button = document.getElementById(action === "export" ? "backupExport" : "backupImport");
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const payload = { password: backupPassword.value };
          if (payload.password.length < 12) throw new Error("Enter a backup password of at least 12 characters.");
          if (action === "import") {
            const file = backupFile.files[0];
            if (!file || file.size > 2097152) throw new Error("Select a configuration backup under 2 MiB.");
            if (!await confirmAction("Replace this server's matching configuration files using this backup?", "Import backup")) return;
            payload.archive = JSON.parse(await file.text());
          }
          const response = await managerFetch(apiPath("/api/config/" + action), {
            method: "POST", headers: MUTATION_HEADERS, body: JSON.stringify(payload)
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || "Transfer failed.");
          if (action === "export") {
            const url = URL.createObjectURL(new Blob([JSON.stringify(result)], { type: "application/json" }));
            const link = document.createElement("a");
            link.href = url;
            link.download = "video-blog-config-" + new Date().toISOString().slice(0,10) + ".json";
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            backupResult.textContent = "Encrypted backup downloaded (" + response.headers.get("X-Config-File-Count") + " configuration files).";
          } else {
            backupFile.value = "";
            backupResult.textContent = "Imported: " + result.files.join(", ") + ". Review configuration and restart affected services.";
          }
          backupPassword.value = "";
        } catch (error) { backupResult.textContent = error.message; }
        finally { button.disabled = false; }
      });
    }
    const AUTO_REFRESH_INTERVAL_MS = 2000;
    const LOG_SOURCE_LABELS = Object.freeze({
      worker: "Video Worker",
      web: "Web",
      "web-build": "Web build",
      "app-dependencies": "${nodeOnly ? "Video Worker" : "API + Web"} dependencies",
      schema: "CMS schema",
      api: "Upload API",
      cms: "Directus CMS",
      repo: "Git repository",
      manager: "Service Manager"
    });
    const IMPACT_LABELS = Object.freeze({
      api: "API", web: "Web", worker: "Video Worker", dependencies: "Dependencies", cms: "CMS", schema: "CMS schema", manager: "Manager", deployment: "Deployment files"
    });
    const AFTER_LABELS = Object.freeze({
      rootOrCmsDependencies: ${JSON.stringify(LOCAL_DEPENDENCY_STEP)}, cms: "Restart Directus CMS",
      schema: "Upgrade CMS schema", release: "Deploy release units", manager: "Restart Manager", deployment: "Review deployment files"
    });
    const ERROR_PATTERN = /error|fail|exception|fatal|unhandled|refused|traceback|panic|cannot find/i;
    const WARN_PATTERN = /warn|deprecat|retry|slow|pending/i;

    function successorAnswered(response) {
      const instance = response.headers.get("X-Manager-Instance");
      return Boolean(instance && instance !== PAGE_INSTANCE);
    }

    async function managerFetch(url, options) {
      const response = await fetch(url, options);
      if (response.status === 401) {
        // Session expiry changes only navigation; accepted service work continues.
        if (!managerRestartPending || successorAnswered(response)) {
          location.replace(API_BASE + "/login" + (successorAnswered(response) ? "?restarted=1" : ""));
        }
        throw new Error("登录已过期，请重新登录。");
      }
      if (response.status === 403) {
        const data = await response.clone().json().catch(() => null);
        if (data?.code === "MANAGER_CSRF_MISMATCH") {
          // Reload the nonce for the current cookie; never retry a management
          // POST automatically, since the operator must confirm the action again.
          location.replace((API_BASE || "/") + "?session=updated");
          throw new Error("登录状态已更新，正在重新加载管理页面。");
        }
      }
      return response;
    }

    const managerApp = document.getElementById("managerApp");
    const tally = document.getElementById("tally");
    const cards = document.getElementById("cards");
    const databaseMeta = document.getElementById("databaseMeta");
    const repoNoticeLine = document.getElementById("repoNotice");
    const repoChip = document.getElementById("repoChip");
    const repoMeta = document.getElementById("repoMeta");
    const repoLocation = document.getElementById("repoLocation");
    const repoIncoming = document.getElementById("repoIncoming");
    const managerBadge = document.getElementById("managerBadge");
    const managerIssue = document.getElementById("managerIssue");
    const managerFacts = document.getElementById("managerFacts");
    const outputMonitor = document.getElementById("outputMonitor");
    const syncState = document.getElementById("syncState");
    const syncText = document.getElementById("syncText");
    const overview = document.getElementById("overview");
    const overviewIcon = document.getElementById("overviewIcon");
    const overviewTitle = document.getElementById("overviewTitle");
    const overviewDetail = document.getElementById("overviewDetail");
    const liveLogState = document.getElementById("liveLogState");
    const liveLogStateText = document.getElementById("liveLogStateText");
    const liveLogMeta = document.getElementById("liveLogMeta");
    const actionReadout = document.getElementById("actionReadout");
    const logPaths = document.getElementById("logPaths");
    const followPill = document.getElementById("followPill");
    const log = document.getElementById("log");
    const toggleLogPolling = document.getElementById("toggleLogPolling");
    const toast = document.getElementById("toast");
    const refreshButton = document.getElementById("refreshButton");
    const tokenForm = document.getElementById("tokenForm");
    const tokenPath = document.getElementById("tokenPath");
    const uploadToken = document.getElementById("uploadToken");
    const articleToken = document.getElementById("articleToken");
    const articleUsesUploadToken = document.getElementById("articleUsesUploadToken");

    let state = null;
    let busy = false;
    let submittingOperation = false;
    let schemaOperationId = null;
    let trackedOperationId = null;
    let trackedOperationStartedAt = "";
    let operationPollTimer = null;
    let operationPollFailures = 0;
    let operationPollInFlight = false;
    let lastOperationSignature = "";
    let latestOperationStartedAt = "";
    const finishedOperations = new Set();
    let statusAvailable = false;
    let tokenFormDirty = false;
    let toastTimer = null;
    let refreshPromise = null;
    let statusRefreshing = false;
    let statusGeneration = 0;
    let activeLogService = SERVER_ROLE === "worker" ? "worker" : "web";
    let logPollingEnabled = true;
    let logPollIntervalMs = 3000;
    let logPollTimer = null;
    let logRequestController = null;
    let logRequestInFlight = false;
    let lastLogSignature = null;
    let lastLogError = null;
    let lastLogUpdatedAt = null;
    let repo = null;
    let repoError = "";
    let repoLoading = null;
    let lastOperationKey = "";
    let lastStatusLatencyMs = null;
    let managerRestartPending = null;
    let managerRestartFeedback = null;

    function esc(value) {
      return String(value ?? "N/A")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");
    }

    function setBusy(nextBusy) {
      const changed = busy !== nextBusy;
      busy = nextBusy;
      managerApp.dataset.operating = String(nextBusy);
      // Keep refresh, navigation and logs usable while mutations are locked.
      syncActionControls();
      syncArticleTokenInput();
      if (changed) scheduleLogPoll(logPollIntervalMs);
      updateLogControls();
    }

    function syncActionControls() {
      document.querySelectorAll("#bootControls button").forEach(button => { button.disabled = busy || !statusAvailable; });
      const launchBlock = repo?.appLaunchBlockReason || "";
      document.querySelectorAll("[data-launch-block]").forEach(note => {
        note.textContent = launchBlock;
        note.hidden = !launchBlock;
      });
      const worker = state?.services?.find(item => item.id === "worker");
      document.querySelectorAll("[data-action], [data-stack], [data-web-mode], [data-repo], [data-manager], [data-role], [data-worker], #tokenForm button, #tokenForm input").forEach(control => {
        let reason = busy ? "A service operation is running." : !statusAvailable ? "Refresh service status before running a command." : "";
        if (control.dataset.role && state?.manager?.roleLocked) reason ||= "服务器角色由进程环境指定。";
        if (control.dataset.worker === "startup" && worker?.startup?.enabled == null) reason ||= worker?.startup?.error || "无法读取开机自启状态";
        if (worker?.active && ((control.dataset.id === "worker" && control.dataset.action !== "start")
            || ["stop-all", "restart-all", "refresh-app"].includes(control.dataset.stack))) reason ||= "请等待节点完成处理和回传。";
        if (control.form === tokenForm) reason ||= state?.uploadTokens?.blocked;
        if (control.dataset.stack === "refresh-app" && repo?.updateTarget) reason ||= ${JSON.stringify(RETRY_LOCAL_UPDATE)};
        if ((["api", "web"].includes(control.dataset.id) && control.dataset.action !== "stop")
          || control.dataset.webMode || ["start-all", "restart-all", "refresh-app"].includes(control.dataset.stack)
          || (control.form === tokenForm && control.type === "submit")) reason ||= launchBlock;
        const service = state?.services?.find(item => item.id === control.dataset.id);
        if (!reason && service) {
          if (control.dataset.action === "start" && service.running) reason = "Already running. Use Restart if unhealthy.";
          if (["stop", "restart"].includes(control.dataset.action) && !service.running) reason = "Already stopped. Use Start.";
          if (control.dataset.action === "rebuild-restart" && service.mode !== "production") reason = "Available in Production mode only.";
        }
        if (!reason && control.dataset.webMode) {
          const web = state?.services?.find(item => item.id === "web");
          if (web?.kind === "systemd" && !web.modeSwitchAvailable) reason = "Install the mode-aware Web unit first.";
          else if (control.dataset.webMode === web?.mode) reason = "This mode is already selected.";
        }
        if (!reason && control.dataset.stack === "start-all" && state?.services?.every(item => item.running)) reason = "All services are running. Use Restart for unhealthy services.";
        if (!reason && ["stop-all", "restart-all"].includes(control.dataset.stack) && state?.services?.every(item => !item.running)) reason = "The stack is stopped. Use Start all.";
        if (!reason && control.dataset.repo) reason = repoBlockReason(control.dataset.repo);
        if (control.dataset.manager) {
          reason ||= managerBlockReason();
          if (state?.manager) renderManagerStatus(state.manager, control, reason);
        }
        control.disabled = Boolean(reason);
        if (control.matches("[data-action], [data-stack], [data-web-mode], [data-repo], [data-manager], [data-worker], [data-role], #tokenForm [type=submit]")) control.title = reason;
      });
    }

    function renderCurrentTasks(operation) {
      // Use accepted journal records for all managed services, including CLI commands
      // and reloads. Completed/interrupted records stay in the detail panel only.
      const names = { postgres: "PostgreSQL", cms: "CMS", api: "API", web: "web", worker: "Video Worker", "app-dependencies": "${nodeOnly ? "节点依赖" : "API 与 Web 依赖"}", schema: "CMS 数据结构", repo: "Git 仓库", manager: "Manager" };
      const actions = { start: "启动", stop: "停止", restart: "重启", "rebuild-restart": "构建并重启" };
      const labels = { "start-all": "启动全部服务", "stop-all": "停止全部服务", "restart-all": "重启全部服务", "refresh-app": "更新 ${hasNode ? appNames() : "API 和 web"}", "upload-tokens": "保存令牌并重启 API",
        "env:save": "保存配置", "env:apply": "保存并应用配置", "worker:probe": "检测 GPU", "worker:startup": "设置节点开机自启",
        "manager:role": "切换服务器角色", "worker:pair": "配对本机节点",
        "worker:connect": "配对视频节点", "worker:local": "配对本机节点",
        "worker:default": "切换默认处理服务器", "worker:remove": "移除视频节点",
        "repo:fetch": "检查仓库更新", "repo:pull": "拉取仓库更新", "pull-update": "拉取仓库并更新 ${hasNode ? appNames() : "API 和 Web"}" };
      const phases = { install: "安装依赖", start: "启动并检查健康状态", stop: "停止并等待退出", build: "构建生产版本", "recovery-stop": "停止服务以恢复", "recovery-build": "重新构建原模式", "recovery-start": "恢复原模式",
        migrate: "升级数据结构", "check-schema": "检查 CMS 健康状态和管理员权限", resume: "核对待完成的提交",
        fetch: "获取并检查远程提交", pull: "快进到目标提交", preflight: "重启前检查", probe: "验证 GPU 滤镜", startup: "更新系统启动配置" };
      let markup = '<p>当前没有正在执行的任务</p>';
      if (operation?.state === "running") {
        const [service, action] = operation.label.split(":");
        const task = labels[operation.label] || (service === "web-mode"
          ? "切换 web 至" + (action === "production" ? "生产模式" : "开发模式")
          : (actions[action] || action || "执行任务：") + (names[service] || service));
        const phase = operation.steps.find(step => step.state === "running");
        const detail = phase ? (names[phase.serviceId] || phase.serviceId) + " · " + (phases[phase.phase] || phase.phase) : "正在准备，请稍候…";
        markup = '<ul aria-label="正在执行的任务"><li><strong>' + esc("当前正在" + task) + '</strong><p>' + esc(detail) + '</p></li></ul>';
      }
      const target = document.getElementById("currentTasks");
      // Avoid repeating live announcements on every unchanged polling response.
      if (target.innerHTML !== markup) target.innerHTML = markup;
      document.getElementById("taskConnectionStatus").textContent = "";
    }

    function renderOperation(operation) {
      if (!operation) {
        // A pre-admission status request may arrive after a command was accepted.
        if (!latestOperationStartedAt) renderCurrentTasks(null);
        return;
      }
      if (operation.label.startsWith("env:") && typeof onEnvOperation === "function") onEnvOperation(operation);
      if (operation.startedAt < latestOperationStartedAt) return;
      latestOperationStartedAt = operation.startedAt || latestOperationStartedAt;
      // An older status request must not resurrect a completed operation.
      if (operation.state === "running" && finishedOperations.has(operation.id)) return;
      renderCurrentTasks(operation);
      if (operation.state !== "running") {
        if (!finishedOperations.has(operation.id) && (operation.label.startsWith("env:") ||
            operation.label === "worker:pair") && typeof reloadWorkerConnections === "function") reloadWorkerConnections();
        finishedOperations.add(operation.id);
        if (finishedOperations.size > 24) finishedOperations.delete(finishedOperations.values().next().value);
      }
      const names = { postgres: "PostgreSQL", cms: "Directus CMS", api: "Upload API", web: "Frontend Web", worker: "Video Worker", "app-dependencies": "${nodeOnly ? "Video Worker" : "API + Web"} dependencies", schema: "CMS schema", repo: "Git repository", manager: "Manager" };
      const phases = { install: "Install dependencies", start: "Start and verify", stop: "Stop and wait", build: "Build production Web", "recovery-stop": "Stop for recovery", "recovery-build": "Rebuild previous mode", "recovery-start": "Restore previous mode",
        migrate: "Upgrade schema", "check-schema": "Check CMS health and admin access", resume: "Verify saved target",
        fetch: "Fetch and check", pull: "Fast-forward", preflight: "Check restart", probe: "Test GPU", startup: "Configure startup" };
      const labels = { "start-all": "Start all services", "stop-all": "Stop all services", "restart-all": "Restart all services", "refresh-app": "Update ${appNames()}", "upload-tokens": "Save tokens and restart API",
        "env:save": "Save configuration", "env:apply": "Save and apply configuration",
        "web:rebuild-restart": "Build and restart Web",
        "repo:fetch": "Check for updates", "repo:pull": "Pull repository updates", "pull-update": "Pull and update ${appNames()}" };
      const parts = operation.label.split(":");
      const label = labels[operation.label] || (parts[0] === "web-mode" ? "Switch Web to " + parts[1] : (names[parts[0]] || parts[0]) + (parts[1] ? " · " + parts[1] : ""));
      const panel = document.getElementById("operationPanel");
      panel.hidden = false;
      const signature = JSON.stringify(operation);
      if (signature !== lastOperationSignature) {
        lastOperationSignature = signature;
        document.getElementById("operationTitle").textContent = operation.id === schemaOperationId ? "Apply schema" : label;
        const phase = operation.steps.find(step => step.state === "running");
        const failed = operation.steps.find(step => step.state === "failed");
        document.getElementById("operationSummary").textContent = operation.state === "running"
          ? "In progress · " + (phase ? names[phase.serviceId] + " / " + (phases[phase.phase] || phase.phase) : "Preparing") + ". You can leave this page; the operation continues."
          : operation.state === "succeeded" ? "Completed · " + operation.message
          // The failed step below already carries this error; name the step instead of repeating it.
          : failed && failed.message === operation.message
            ? "Needs attention · " + (names[failed.serviceId] || failed.serviceId) + " / " + (phases[failed.phase] || failed.phase) + " failed."
          : "Needs attention · " + operation.message;
        // Finished work folds to its summary; running or failed work keeps its steps open.
        document.getElementById("operationDetails").open = operation.state !== "succeeded";
        document.getElementById("operationSteps").innerHTML = operation.steps.map(step =>
          '<li data-state="' + esc(step.state) + '"><strong>' + esc((names[step.serviceId] || step.serviceId) + " · " + (phases[step.phase] || step.phase)) + '</strong> — '
          + esc(step.state === "running" ? "In progress" : step.state === "succeeded" ? "Completed" : "Failed")
          + (step.message ? ': ' + esc(step.message) : '') + '</li>').join("");
      }
      if (operation.id === schemaOperationId) {
        const summary = document.getElementById("operationSummary").textContent;
        if (operation.state === "running") setSchemaFeedback(summary, "warn");
        else if (operation.state === "succeeded") setSchemaFeedback(summary, "ok");
        else setSchemaFeedback("Needs attention · " + (operation.message || summary), "bad");
      }
      if (operation.state === "running") {
        // The operation panel reports progress and results; the readout keeps
        // only feedback the panel cannot show, such as rejected or unconfirmed requests.
        setActionReadout("");
        trackedOperationId = operation.id;
        trackedOperationStartedAt = operation.startedAt || "";
        setBusy(true);
        scheduleOperationPoll();
      } else if (trackedOperationId && !submittingOperation &&
          (trackedOperationId === operation.id || operation.startedAt > trackedOperationStartedAt)) {
        // The shared lock serializes operations. A newer terminal operation also
        // proves the previously tracked one ended, even if its last poll was missed.
        const restarting = trackedOperationId === operation.id && operation.state === "succeeded"
          && operation.restartAccepted === true
          && operation.steps.some(step => step.serviceId === "manager" && step.phase === "preflight" && step.state === "succeeded");
        trackedOperationId = null;
        trackedOperationStartedAt = "";
        clearTimeout(operationPollTimer);
        if (restarting) {
          reconnectManager();
          return;
        }
        setActionReadout("");
        // Revalidate service states before enabling commands against the old cards.
        statusAvailable = false;
        setBusy(false);
        if (!refreshPromise) refresh(true);
      }
    }

    function scheduleOperationPoll() {
      clearTimeout(operationPollTimer);
      if (trackedOperationId && operationPollFailures < 3) operationPollTimer = setTimeout(pollOperation, 1000);
    }

    async function pollOperation() {
      if (!trackedOperationId || operationPollInFlight) return;
      operationPollInFlight = true;
      const id = trackedOperationId;
      try {
        const response = await managerFetch(apiPath("/api/operations/" + encodeURIComponent(id)), { cache: "no-store", signal: AbortSignal.timeout(10000) });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Operation status unavailable.");
        operationPollFailures = 0;
        if (id === trackedOperationId) renderOperation(data.operation);
      } catch (error) {
        // Ignore an expired request for an operation that has been superseded.
        if (id !== trackedOperationId) return;
        operationPollFailures++;
        if (id === schemaOperationId) setSchemaFeedback("Status unavailable. Refresh before retrying.", "bad");
        document.getElementById("taskConnectionStatus").textContent = "任务状态暂时无法更新，以上为最后确认的状态。请刷新重新连接，勿重复提交。";
        setActionReadout("Cannot confirm the command result: " + error.message + ". The operation may still be running. Refresh to reconnect; do not resubmit.", "error");
      } finally {
        operationPollInFlight = false;
        scheduleOperationPoll();
      }
    }

    function setSchemaFeedback(message, tone) {
      const feedback = document.getElementById("schemaFeedback");
      feedback.hidden = !message;
      feedback.dataset.tone = tone;
      const text = message ? "Apply schema · " + message : "";
      if (feedback.textContent !== text) feedback.textContent = text;
    }

    async function submitOperation(url, label, body = {}) {
      const applyingSchema = label === "Apply schema";
      if (busy || !statusAvailable) {
        if (applyingSchema) setSchemaFeedback("Not submitted. Wait for other work to finish and refresh status.", "bad");
        return;
      }
      if (applyingSchema) setSchemaFeedback("Checking the current commit and pending upgrade…", "warn");
      submittingOperation = true;
      setBusy(true);
      setActionReadout(label + " · requesting operation...");
      try {
        const response = await managerFetch(apiPath(url), { method: "POST", headers: MUTATION_HEADERS, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
        const data = await response.json();
        if (applyingSchema && !response.ok && response.status < 500 && data.error) {
          setSchemaFeedback("Not accepted · " + data.error, "bad");
          setActionReadout("Apply schema · " + data.error, "error");
          return;
        }
        if (!response.ok || !data.ok) throw new Error(data.error || "Command was not accepted.");
        // An older POST acknowledgement must not replace a newer operation
        // already observed through status polling. renderOperation owns tracking.
        operationPollFailures = 0;
        // Windows and systemd use different update endpoints. Follow this
        // specific acknowledgement, never a previous operation from polling.
        if (applyingSchema) schemaOperationId = data.operation.id;
        renderOperation(data.operation);
      } catch (error) {
        statusAvailable = false;
        if (applyingSchema) setSchemaFeedback("Result unconfirmed · " + error.message + ". Refresh before retrying.", "bad");
        setActionReadout("Command result is unconfirmed: " + error.message + ". Refresh status before retrying.", "error");
      } finally {
        submittingOperation = false;
        if (!trackedOperationId) setBusy(false);
        await refreshPromise;
        await refresh(true);
      }
    }

    function syncArticleTokenInput() {
      const disabled = busy || !statusAvailable || Boolean(state?.uploadTokens?.blocked) || articleUsesUploadToken.checked;
      articleToken.disabled = disabled;
      document.querySelectorAll('[data-token-generate="articleToken"], [data-token-toggle="articleToken"]').forEach((button) => {
        button.disabled = disabled;
      });
    }

    let confirmationPending = false;
    async function confirmAction(message, label) {
      const choice = await confirmPlan({
        title: "Confirm service operation", summary: message,
        selected: { value: "confirm", confirmLabel: label, style: "warn" }
      });
      return choice === "confirm";
    }

    async function confirmPlan({ title, summary, choices = [], selected, afterSteps, offerRestart }) {
      if (confirmationPending || busy) return null;
      const dialog = document.getElementById("actionDialog");
      const options = dialog.querySelector(".dlg-choices");
      const after = dialog.querySelector(".dlg-after");
      const confirm = document.getElementById("actionDialogConfirm");
      document.getElementById("actionDialogTitle").textContent = title;
      document.getElementById("actionDialogMessage").textContent = summary;
      options.innerHTML = choices.length ? '<fieldset><legend>Update method</legend>' + choices.map((choice, index) =>
        '<label><input type="radio" name="plan" value="' + esc(choice.value) + '" aria-labelledby="planLabel' + index
        + '" aria-describedby="planDetails' + index + '"' + (choice === selected ? ' checked' : '') + (choice.disabled ? ' disabled' : '') + '>'
        + '<span><strong id="planLabel' + index + '">' + esc(choice.label) + '</strong><span id="planDetails' + index + '">'
        + (choice === selected ? '<small>Recommended</small>' : '')
        + (choice.description ? '<span class="dlg-description">' + esc(choice.description) + '</span>' : '')
        + (choice.warning ? '<span class="dlg-warning">' + esc(choice.warning) + '</span>' : '')
        + '</span></span></label>').join("") + '</fieldset>' : "";
      if (offerRestart || choices.some(choice => choice.offerRestart)) {
        options.insertAdjacentHTML("beforeend", '<label class="dlg-restart"><input type="checkbox" name="restartManager">'
          + '<span><strong>Restart Manager after a successful update</strong>'
          + '<span class="dlg-description">Checks the new Manager code first. All Manager sessions will end. Sign in again to see the result.</span></span></label>');
      }
      const restart = options.querySelector('[name="restartManager"]');

      function showChoice(choice) {
        if (restart && confirm.value !== choice.value) {
          restart.checked = false;
          restart.disabled = !(choice.offerRestart ?? offerRestart);
          restart.closest("label").hidden = restart.disabled;
        }
        confirm.value = choice.value;
        confirm.textContent = choice.confirmLabel;
        confirm.className = "button " + choice.style;
        const steps = afterSteps?.(choice.value, restart?.checked);
        if (!steps) {
          after.replaceChildren();
          return;
        }
        if (!steps.length && restart?.checked) {
          after.textContent = "This page will reconnect when the new Manager is ready.";
          return;
        }
        after.innerHTML = steps.length ? '<strong>After pulling</strong><ol>' + steps.map(step =>
          '<li>' + esc(step.text) + (step.command ? ' <code>' + esc(step.command) + '</code>' : '') + '</li>'
        ).join("") + '</ol>' : '<p class="dlg-body">Nothing else to do afterwards.</p>';
      }

      confirm.value = "";
      showChoice(selected);
      options.onchange = () => {
        const value = options.querySelector('input[name="plan"]:checked')?.value;
        showChoice(choices.find(choice => choice.value === value) || selected);
      };
      // Escape closes a native dialog without updating the previous return value.
      dialog.returnValue = "cancel";
      confirmationPending = true;
      try {
        return await new Promise((resolve) => {
          dialog.addEventListener("close", () => resolve(dialog.returnValue === "cancel" ? null : dialog.returnValue), { once: true });
          dialog.showModal();
          dialog.querySelector(".dlg-content").scrollTop = 0;
        });
      } finally {
        options.onchange = null;
        confirmationPending = false;
      }
    }

    function notify(message) {
      clearTimeout(toastTimer);
      toast.textContent = message;
      toast.classList.add("show");
      toastTimer = setTimeout(() => toast.classList.remove("show"), 3600);
    }

    function setActionReadout(text, tone) {
      actionReadout.textContent = text || "";
      actionReadout.className = "action-readout" + (tone ? " " + tone : "");
    }

    function apiPath(path) {
      return API_BASE + path;
    }

    function serviceState(item) {
      if (item.kind === "systemd" && !item.running && item.unitState !== "inactive")
        return { label: item.unitState, cls: "warn" };
      if (item.healthy) return { label: "Healthy", cls: "ok" };
      if (item.running) return { label: "Degraded", cls: "warn" };
      return { label: "Stopped", cls: "off" };
    }

    function issueText(item) {
      if (item.healthy) return "";
      if (item.id === "worker") return item.error || "节点未运行。首次使用请点「快速配置」，生成节点令牌并填写工作目录和媒体工具路径。";
      if (item.kind === "systemd") return item.error || (item.running
        ? "Health check failed" + (item.status ? " (HTTP " + item.status + ")" : "") + "."
        : item.serviceName + ": " + item.unitState);
      if (item.kind === "windows-service") {
        if (!item.running) return item.error || "Windows service is " + String(item.status || "not running").toLowerCase() + ".";
        return "Service is running but the database check failed" + (item.error ? ": " + item.error : ".");
      }
      if (!item.running) return "Nothing is listening on port " + item.port + ".";
      if (item.status) return "Port " + item.port + " is open but the health check returned HTTP " + item.status + ".";
      return "Port " + item.port + " is open but the health check failed" + (item.error ? ": " + item.error : ".");
    }

    async function copyServiceError(button) {
      const manager = button.dataset.copyError === "manager";
      const fallback = manager ? "复制失败，请打开 Logs 手动复制。" : "复制失败，请选中卡片中的错误文本手动复制。";
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      try {
        let text, success;
        if (manager) {
          // Snapshot the visible failure before polling can replace it. Fetch
          // fresh logs without changing the live monitor's source or scroll.
          const issue = managerIssue.dataset.tone === "bad" ? managerIssue.textContent : "";
          const pid = state?.manager?.pid;
          let log;
          try {
            const response = await managerFetch(apiPath("/api/logs/manager?errors=1"), {
              cache: "no-store", signal: AbortSignal.timeout(10000)
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || "HTTP " + response.status);
            log = data.errorLog;
          } catch (error) {
            if (!issue) { notify("读取 Manager 错误日志失败：" + error.message); return; }
          }
          if (!issue && !log) { notify("当前没有可复制的 Manager 错误日志。"); return; }
          text = ["Service Manager" + (pid ? " · PID " + pid : ""), issue, log].filter(Boolean).join("\n\n");
          success = log == null ? "日志读取失败，仅复制了 Manager 报错。" : "已复制 Manager 错误日志。";
        } else {
          const item = state?.services.find(service => service.id === button.dataset.copyError);
          const issue = item && issueText(item);
          if (!issue) { notify("当前没有可复制的错误。"); return; }
          const detail = item.error && !issue.includes(item.error) ? "\n" + item.error : "";
          text = item.name + "\n" + (item.serviceName || item.healthUrl || "") + "\n" + issue + detail;
          success = "已复制 " + item.name + " 错误。";
        }
        let copied = false;
        if (navigator.clipboard?.writeText) {
          try { await navigator.clipboard.writeText(text); copied = true; }
          catch { /* HTTP deployments and denied clipboard access use the selection fallback. */ }
        }
        if (!copied) {
          const input = document.createElement("textarea");
          input.className = "clipboard-buffer";
          input.value = text;
          input.readOnly = true;
          document.body.append(input);
          try { input.select(); copied = document.execCommand("copy"); }
          finally { input.remove(); button.focus({ preventScroll: true }); }
        }
        notify(copied ? success : fallback);
      } catch {
        notify(fallback);
      } finally {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    }

    function badgeHtml(item) {
      const status = serviceState(item);
      return '<span class="badge ' + status.cls + '"><i aria-hidden="true"></i>' + esc(status.label) + '</span>';
    }

    function fact(label, value) {
      return '<div class="fact"><dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd></div>';
    }

    function mediaActivity(activity, resources) {
      const host = activity?.resources || resources;
      const names = { probing: "探测素材", checking_media: "校验媒体", packaging: "封装 HLS", transcoding: "转码",
        converting_sdr: "生成 SDR", converting_imf: "转换 IMF", sending: "传送原片", retrieving: "回传文件" };
      const parts = [];
      if (activity) parts.push(names[activity.stage] || activity.stage);
      for (const [n, unit] of [[activity?.percent, "%"], [activity?.fps, " fps"], [activity?.speed, "×"]]) {
        if (Number.isFinite(n)) parts.push(n + unit);
      }
      if (activity?.remainingSeconds != null) parts.push("预计剩余 " + activity.remainingSeconds + " s");
      if (activity?.bytesPerSecond != null) parts.push((activity.bytesPerSecond / 1048576).toFixed(1) + " MiB/s");
      for (const [key, name] of [["cpu", "CPU"], ["memory", "RAM"], ["gpu", "GPU"], ["gpuMemory", "VRAM"]]) {
        if (Number.isFinite(host?.[key])) parts.push(name + " " + host[key] + "%");
      }
      return esc(parts.join(" · "));
    }
    function primaryTasks(item) {
      if (item.monitorError) return '<p class="service-help">' + esc("任务监控不可用 · " + item.monitorError) + '</p>';
      if (!item.monitor) return "";
      const names = { queued: "已排队", waiting_worker: "等待节点", processing: "准备处理", sending: "传送原片",
        remote_processing: "节点处理", retrieving: "回传", verifying_delivery: "验收", storing: "写入存储",
        publishing: "发布", derivatives: "处理其他版本", releasing: "等待节点释放中转文件" };
      return '<p class="service-help">' + mediaActivity(null, item.monitor.resources) + '</p>'
        + '<ul class="worker-jobs">' + item.monitor.tasks.map(job => '<li>' + esc(job.id.slice(0, 8)) + ' · '
          + esc(names[job.phase] || job.phase) + (job.activity ? ' · ' + mediaActivity(job.activity) : '') + '</li>').join("") + '</ul>';
    }

    function workerTools(item) {
      const status = item.startup?.enabled;
      const action = status == null ? "开机自启不可用" : status ? "关闭开机自启" : "开启开机自启";
      const phases = { receiving: "接收素材", sealed: "原片已核对，等待处理", processing: "正在处理", ready: "等待主站确认", failed: "处理失败" };
      const jobs = (item.tasks || []).map(job => '<li>' + (job.direct ? "直收 · " : "") + esc(job.id.slice(0, 8)) + ' · ' + esc(phases[job.state] || job.state)
        + (job.activity ? ' · ' + mediaActivity(job.activity) : '')
        + ' · ' + esc(new Date(job.created).toLocaleString()) + '</li>').join("");
      const canPair = SERVER_ROLE === "combined" && item.healthy && item.origin?.startsWith("http://");
      const local = SERVER_ROLE === "combined" ? '<button class="button" type="button" data-configure="api">主站连接设置</button>' : "";
      const pair = canPair ? '<button class="button" type="button" data-worker="pair">配对并设为本站默认</button>' : "";
      const hint = item.lastContact ? "最近一次主站请求 " + new Date(item.lastContact).toLocaleString() :
        "本次启动后尚未收到已验证的主站请求。";
      return '<div class="worker-tools" lang="zh-CN">'
        + '<button class="button' + (item.running ? "" : " primary") + '" type="button" data-configure="worker" aria-haspopup="dialog">快速配置</button>'
        + '<button class="button" type="button" data-open-links>快速连接</button>' + local + pair
        + '<button class="button" type="button" data-worker="probe">检测 GPU</button>'
        + '<button class="button" type="button" data-worker="startup">' + action + '</button></div>'
        + (item.startup?.error ? '<p class="service-help">' + esc(item.startup.error) + '</p>' : "")
        + (item.resources ? '<p class="service-help">' + mediaActivity(null, item.resources) + '</p>' : "")
        + (item.tunnel ? '<p class="service-help">SSH · ' + esc(item.tunnel.port) + ' · '
          + esc(({ starting: "正在启动", running: "进程运行中", retrying: "正在重连" })[item.tunnel.state]) + '</p>' : "")
        + (jobs ? '<ul class="worker-jobs">' + jobs + '</ul>' : "")
        + (item.healthy ? '<p class="service-help">' + esc(hint) + '</p>' : "");
    }

    function serviceCard(item) {
      const status = serviceState(item);
      const target = item.id === "worker" && item.origin ? item.origin : item.kind !== "process" ? item.serviceName : item.healthUrl;
      const pids = item.pids && item.pids.length ? item.pids.join(", ") : "N/A";
      let facts;
      if (item.id === "worker") {
        const caps = item.capabilities;
        const result = ok => caps ? (ok ? "可用" : "未通过") : "待检测";
        const device = !caps ? "待检测" : caps.software ? "软件 Vulkan" : caps.device || "未识别设备";
        facts = [fact("PID", pids), fact("任务 / 并发", item.running ? item.active + " / " + item.capacity : "—"),
          fact("运行版本", item.build?.commit ? item.build.commit.slice(0, 8) + (item.build.modified ? " · 有修改" : "") : "未报告"),
          fact("开机自启", item.startup?.enabled == null ? "未知" : item.startup.enabled ? "已开启" : "已关闭"),
          fact("GPU", device), fact("Vulkan + libplacebo", result(caps?.vulkan)), fact("zscale", result(caps?.zscale)),
          fact("FFmpeg", result(caps?.ffmpeg)), fact("FFprobe", result(caps?.ffprobe))];
      } else if (item.kind === "systemd") {
        facts = [fact("Unit", item.unitState), fact("State", item.subState || "N/A"),
          fact("Main PID", pids), fact(item.id === "postgres" ? "DB check" : "HTTP",
            item.id === "postgres" ? (item.healthy ? "OK" : "N/A") : item.status || "N/A")];
      } else if (item.kind === "windows-service") {
        facts = [
          fact("Service", item.serviceName),
          fact("State", item.status),
          fact("Start type", item.startType),
          fact("DB check", item.error ? "Failed" : (item.healthy ? "OK" : "N/A"))
        ];
      } else {
        facts = [
          fact("Port", item.port),
          fact("PID", pids),
          fact("HTTP", item.status || "N/A"),
          fact("Latency", item.elapsed != null ? item.elapsed + " ms" : "N/A")
        ];
      }
      if (item.id === "web") {
        facts.push(fact("Mode", item.mode === "production" ? "Production" : item.mode === "development" ? "Development" : "Unknown"));
        if (item.startScript) facts.push(fact("Script", item.startScript));
      }
      const issue = issueText(item);
      const webMode = item.id === "web"
        ? '<div class="mode-switch" role="group" aria-label="Frontend Web mode">'
          + '<button class="button ' + (item.mode === "development" ? "active" : "") + '" type="button" data-web-mode="development" aria-pressed="' + (item.mode === "development") + '">Development</button>'
          + '<button class="button ' + (item.mode === "production" ? "active" : "") + '" type="button" data-web-mode="production" aria-pressed="' + (item.mode === "production") + '">Production</button>'
          + '</div>'
        : "";
      const rebuild = item.id === "web" && item.mode === "production"
        ? '<button class="button" type="button" data-action="rebuild-restart" data-id="' + esc(item.id) + '" aria-label="Build and restart ' + esc(item.name) + '">Build + Restart</button>'
        : "";
      const open = item.openUrl
        ? '<a class="button" href="' + esc(item.openUrl) + '" target="_blank" rel="noreferrer" aria-label="Open ' + esc(item.name) + '">Open</a>'
        : "";
      const logs = item.logName
        ? '<button class="button" type="button" data-log="' + esc(item.id) + '" aria-label="Watch ' + esc(item.name) + ' output">Logs</button>'
        : "";

      return '<article class="svc ' + status.cls + '" data-card="' + esc(item.id) + '" aria-labelledby="service-' + esc(item.id) + '-title">'
        + '<header class="svc-head">'
        + '<div class="svc-title"><h3 id="service-' + esc(item.id) + '-title">' + esc(item.name) + '</h3>'
        + '<p class="svc-sub">' + esc(item.category) + " · " + esc(target) + '</p></div>'
        + badgeHtml(item)
        + '</header>'
        + (issue ? '<div class="svc-error"><p class="svc-issue">' + esc(issue) + '</p>'
          + '<button class="button copy-error" type="button" data-copy-error="' + esc(item.id) + '" aria-label="Copy ' + esc(item.name) + ' error">Copy error</button></div>' : "")
        + '<dl class="facts">' + facts.join("") + '</dl>'
        + (item.id === "api" ? primaryTasks(item) : "")
        + (item.id === "worker" ? workerTools(item) : '<p class="service-help">' + (item.kind === "systemd" && item.id === "web"
          ? (item.modeSwitchAvailable ? "Switching to Production stops Web, builds it, then starts it. Restart reuses the selected mode." : "To enable mode switching, follow the Linux Web setup in docs/linux-deployment.md.")
          : item.kind === "systemd" ? "Start, stop and restart control the systemd unit." : item.id === "web"
          ? (item.mode === "production" ? 'Start and Restart reuse the current production build. Source changes require Build + Restart; a failed build leaves Web stopped. Check the Build log before retrying.' : 'Development runs hot reload. Restart reloads the process; switch to Production to build for deployment.')
          : item.id === "postgres" ? 'Controls the Windows database service. Start all checks dependencies in order.'
          : item.id === "api" ? 'Restart reloads API code and configuration. Wait for uploads and conversions to finish first.'
          : 'Restart reloads CMS configuration. PostgreSQL should be healthy first.') + '</p>')
        + '<details class="command-reference"><summary>Equivalent commands</summary>'
        + (item.id === "worker" ? ['start', 'restart', 'stop', 'status', 'health'].map(action => '<code>node scripts/service-control.cjs worker ' + action + '</code>').join('')
          : item.kind === "systemd" ? ['start', 'restart', 'stop', 'status'].map(action => '<code>systemctl ' + action + ' ' + esc(item.serviceName) + '</code>').join('') : ['start', 'restart', 'stop', 'status', 'health'].map(action => '<code>npm run ' + esc(item.id) + ':' + action + '</code>').join(''))
        + (item.id === 'web' && item.mode === 'production' ? '<code>node scripts/service-control.cjs web rebuild-restart</code>' : '') + '</details>'
        + (["api", "web"].includes(item.id) ? '<p class="dlg-warning" data-launch-block hidden></p>' : "")
        + '<div class="svc-ops">'
        + webMode
        + (item.id === "api" && SERVER_ROLE === "primary" ? '<button class="button" type="button" data-open-links>快速连接</button>'
          + '<button class="button" type="button" data-configure="api">处理服务器地址</button>' : "")
        + '<button class="button' + (item.running ? "" : " primary") + '" type="button" data-action="start" data-id="' + esc(item.id) + '" aria-label="Start ' + esc(item.name) + '">Start</button>'
        + '<button class="button warn" type="button" data-action="restart" data-id="' + esc(item.id) + '" aria-label="Restart ' + esc(item.name) + '">Restart</button>'
        + rebuild
        + '<button class="button danger" type="button" data-action="stop" data-id="' + esc(item.id) + '" aria-label="Stop ' + esc(item.name) + '">Stop</button>'
        + '<span class="spacer"></span>'
        + open
        + logs
        + '</div>'
        + '</article>';
    }

    function ledgerRow(label, value, tone) {
      return '<dt>' + esc(label) + '</dt><dd' + (tone ? ' class="' + tone + '"' : '') + '>' + esc(value) + '</dd>';
    }

    function renderTally(data) {
      tally.innerHTML = data.services.map((item) => {
        const status = serviceState(item);
        return '<button class="tally-chip ' + status.cls + '" type="button" data-jump="' + esc(item.id) + '" title="Jump to ' + esc(item.name) + '">'
          + '<i aria-hidden="true"></i><span>' + esc(item.name) + '</span><em>' + esc(status.label) + '</em></button>';
      }).join("");
    }

    function jumpToService(id) {
      const card = cards.querySelector('[data-card="' + id + '"]');
      if (!card) return;
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      card.classList.remove("flash");
      requestAnimationFrame(() => card.classList.add("flash"));
      setTimeout(() => card.classList.remove("flash"), 1400);
    }

    function renderUploadTokens(config) {
      if (!config) return;
      tokenPath.textContent = config.path;
      document.getElementById("tokenSource").textContent = config.blocked ||
        "Saving restarts the Upload API and checks the credentials loaded by the new process.";
      if (config.blocked) {
        for (const id of ["uploadTokenStatus", "articleTokenStatus"]) {
          const badge = document.getElementById(id);
          badge.className = "cred-state";
          badge.textContent = "Unavailable";
        }
        return;
      }
      const upload = config.tokens.find((item) => item.id === "upload");
      const article = config.tokens.find((item) => item.id === "article");

      for (const item of [upload, article]) {
        if (!item) continue;
        const element = document.getElementById(item.id + "TokenStatus");
        element.textContent = item.configured
          ? (item.inherited ? "Shared · " : "Saved · ") + item.masked
          : "Not configured";
        element.className = "cred-state"
          + (item.configured ? " configured" : "")
          + (item.inherited ? " inherited" : "");
      }

      if (!tokenFormDirty && article) {
        articleUsesUploadToken.checked = article.inherited;
        syncArticleTokenInput();
      }
    }

    function setRecordCell(id, value, tone) {
      const cell = document.getElementById(id);
      if (!cell) return;
      cell.querySelector(".record-value").textContent = value;
      cell.classList.toggle("ok", tone === "ok");
      cell.classList.toggle("alert", tone === "alert");
    }

    const OVERVIEW_ICONS = Object.freeze({
      ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
      warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v7.5M12 17.6v.4"/></svg>',
      bad: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7l10 10M17 7L7 17"/></svg>'
    });

    function renderOverview(data) {
      const services = data.services;
      const total = services.length;
      const healthy = services.filter((item) => item.healthy);
      const down = services.filter((item) => !item.running);
      const degraded = services.filter((item) => item.running && !item.healthy);
      let tone;
      let title;
      let detail;
      if (healthy.length === total) {
        tone = "ok";
        title = "All services are running normally";
        detail = "Every health check passed on the last sync.";
      } else if (down.length === total) {
        tone = "bad";
        title = "The stack is stopped";
        detail = "No managed service is running. Use Start all to bring it up.";
      } else {
        tone = down.length ? "bad" : "warn";
        const problems = down.concat(degraded);
        title = problems.length + " of " + total + " services need attention";
        detail = problems.map((item) => item.name + " (" + serviceState(item).label.toLowerCase() + ")").join(" · ");
      }
      if (data.manager.activeOperation) {
        detail += " — operation in progress: " + data.manager.activeOperation;
      }
      overview.dataset.tone = tone;
      overviewIcon.innerHTML = OVERVIEW_ICONS[tone === "ok" ? "ok" : tone === "warn" ? "warn" : "bad"];
      overviewTitle.textContent = title;
      overviewDetail.textContent = detail;
    }

    function renderSummary(data) {
      const total = data.services.length;
      const running = data.services.filter((item) => item.running).length;
      const healthy = data.services.filter((item) => item.healthy).length;
      const stopped = total - running;
      setRecordCell("sumRunning", running + " / " + total, running === total ? "ok" : "");
      setRecordCell("sumHealthy", healthy + " / " + total, healthy === total ? "ok" : "");
      setRecordCell("sumStopped", String(stopped), stopped > 0 ? "alert" : "");
      renderOverview(data);
    }

    function plural(count, word) {
      return count + " " + word + (count === 1 ? "" : "s");
    }

    function formatTime(value) {
      return value ? new Date(value).toLocaleString() : "Never";
    }

    function formatDuration(seconds) {
      const total = Math.max(0, Math.round(Number(seconds) || 0));
      const days = Math.floor(total / 86400), hours = Math.floor(total % 86400 / 3600), minutes = Math.floor(total % 3600 / 60);
      return days ? days + "d " + hours + "h" : hours ? hours + "h " + minutes + "m" : minutes ? minutes + "m " + total % 60 + "s" : total + "s";
    }

    function commitLabel(commit) {
      return commit ? commit.short + " · " + commit.subject : "N/A";
    }

    async function loadRepo() {
      if (repoLoading) return repoLoading;
      repoLoading = (async () => {
        try {
          const response = await managerFetch(apiPath("/api/repo"), { cache: "no-store", signal: AbortSignal.timeout(30000) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || "Git status request failed.");
          repo = data.repo;
          repoError = "";
        } catch (error) {
          repoError = error.message;
        } finally {
          repoLoading = null;
          renderRepo();
          syncActionControls();
        }
      })();
      return repoLoading;
    }

    function repoNotice() {
      if (repoError) return ["bad", "Git status unavailable: " + repoError];
      if (!repo) return ["", "Reading Git status..."];
      if (!repo.available) return ["bad", repo.error];
      if (!repo.branch) return ["warn", "HEAD is detached. Check out the deployment branch in a terminal to enable updates."];
      if (repo.updateTarget && !repo.inProgress) return ["warn", "The update to " + repo.updateTarget.slice(0, 7)
        + " is incomplete. " + (repo.supersedeImpact ? "Retry this commit or review the newer update." : "Retry update to finish this commit."), "Retry update"];
      if (repo.mode === "windows" && !repo.upstream && !repo.inProgress && repo.schemaPending) {
        return ["warn", "Apply the CMS schema at the checked-out commit. No upstream is needed.", "Apply schema"];
      }
      if (!repo.upstream) return ["warn", repo.branch + " has no upstream branch. Run git branch --set-upstream-to=origin/" + repo.branch + " once in a terminal."];
      if (repo.inProgress) return ["warn", "A merge, rebase, cherry-pick or revert is in progress. Finish or abort it in a terminal."];
      if (repo.ahead && repo.behind) return ["bad", repo.branch + " has diverged: " + plural(repo.ahead, "local commit") + " and " + plural(repo.behind, "upstream commit") + ". Manager only fast-forwards; reconcile the branch in a terminal."];
      if (repo.conflicts.length) return ["bad", "Local changes to " + repo.conflicts.join(", ") + " conflict with the update. Commit, stash or discard them in a terminal; Manager never discards local work."];
      if (repo.updatePending) return ["warn", "The previous update is incomplete. Retry update to finish schema/build steps and restore its services.", "Retry update"];
      if (repo.behind) return ["warn", plural(repo.behind, "new commit") + " on " + repo.upstream + "." + (repo.localChanges ? " " + plural(repo.localChanges, "local modification") + " will be kept." : "")
        + (repo.schemaUnconfirmed ? " The local CMS schema is unconfirmed." : ""), "Pull " + plural(repo.behind, "commit")];
      if (repo.schemaUnconfirmed) return ["warn", "The local CMS schema is unconfirmed. Choose Apply schema once to upgrade it and record the current version.", "Apply schema"];
      if (repo.schemaPending) return ["warn", "Code is up to date; required CMS schema upgrades are pending.", "Apply schema"];
      if (repo.ahead) return ["ok", repo.branch + " is " + plural(repo.ahead, "commit") + " ahead of " + repo.upstream + "; there is nothing to pull.", "Up to date"];
      return ["ok", repo.branch + " matches " + repo.upstream + " as of the last check (" + formatTime(repo.lastFetchedAt) + ").", "Up to date"];
    }

    // The dialog can use a different impact for each reviewed revision.
    function repoFollowUp(impact = repo.updateTarget ? repo.updateImpact : repo.impact) {
      const systemd = repo.mode === "systemd";
      return {
        rootOrCmsDependencies: !systemd && impact.rootOrCmsDependencies,
        schema: !systemd && !repo.updateTarget && impact.schema && repo.updateBlockReason,
        cms: !systemd && impact.cms,
        release: systemd && ((!repo.canMigrate && impact.schema) || ["cms", "api", "web"].some(id =>
          (repo.impact[id] || repo.updateImpact?.[id]) && !repo.checkoutServices.includes(id))),
        manager: impact.manager,
        deployment: impact.deployment
      };
    }

    function renderRepo() {
      const [tone, notice, pullLabel = "Pull"] = repoNotice();
      const text = repo?.signatureError ? repo.signatureError + " " + notice : notice;
      document.getElementById("activity").classList.toggle("update-pending", Boolean(repo?.updatePending || repo?.schemaPending));
      repoNoticeLine.dataset.tone = tone;
      if (repoNoticeLine.textContent !== text) repoNoticeLine.textContent = text;
      document.querySelector('[data-repo="pull"]').textContent = pullLabel;
      const deploy = document.getElementById("repoDeployCommand");
      if (deploy) deploy.textContent = repo?.deployCommand || "";
      if (!repo?.available) {
        repoChip.textContent = "Git";
        setMarkup(repoMeta, "");
        setMarkup(repoLocation, "");
        setMarkup(repoIncoming, "");
        return;
      }
      repoChip.textContent = (repo.branch || "detached HEAD") + (repo.upstream ? " → " + repo.upstream : "");
      const rows = [
        ledgerRow("Current", commitLabel(repo.head)),
        ledgerRow("Upstream", commitLabel(repo.upstreamHead)),
        ledgerRow("Last checked", formatTime(repo.lastFetchedAt))
      ];
      if (repo.localChanges) {
        rows.push(ledgerRow("Local changes", plural(repo.localChanges, "file") + ": " + repo.localFiles.join(", ")
          + (repo.localChanges > repo.localFiles.length ? ", …" : ""), repo.conflicts.length ? "bad" : ""));
      }
      if (repo.mode === "systemd") {
        const release = repo.release;
        const matches = release?.revision && repo.head.hash.startsWith(release.revision);
        if (repo.checkoutServices?.length) rows.push(ledgerRow("Running from checkout", repo.checkoutServices.join(", ")));
        if (repo.deployCommand) rows.push(ledgerRow("Deployed release", release
          ? (release.revision || release.path) + (release.revision ? (matches ? " · matches this checkout" : " · differs from this checkout") : "")
          : "Not found", release && release.revision && !matches ? "bad" : ""));
      }
      setMarkup(repoMeta, rows.join(""));
      setMarkup(repoLocation, ledgerRow("Checkout", repo.root) + ledgerRow("Remote", repo.remote || "N/A"));
      // The rail shows the newest three; the rest stay one disclosure away.
      const touched = repo.supersedeImpact || (repo.updateTarget ? repo.updateImpact : repo.impact);
      const impact = Object.keys(IMPACT_LABELS).filter(key => touched[key]);
      const followUp = repoFollowUp();
      const afterwards = Object.keys(AFTER_LABELS).filter(key => followUp[key]);
      const more = repo.incoming.slice(3);
      const unlisted = repo.behind - repo.incoming.length;
      const incoming = repo.incoming.length
        ? '<ul class="commits" aria-label="Incoming commits">' + repo.incoming.slice(0, 3).map(commitItem).join("") + '</ul>'
          + (more.length ? '<details class="command-reference more-commits"><summary>' + esc("Show " + plural(more.length, "more commit")) + '</summary>'
            + '<ul class="commits">' + more.map(commitItem).join("") + '</ul></details>' : "")
          + (unlisted > 0 ? '<p class="service-help">' + esc(plural(unlisted, "older commit") + " not listed") + '</p>' : "")
        : "";
      setMarkup(repoIncoming, incoming || repo.updateTarget
        ? incoming
          + '<p class="impact touches">' + (impact.length ? "Touches " + impact.map(key => '<b>' + esc(IMPACT_LABELS[key]) + '</b>').join("") : "No service code changes") + '</p>'
          + (afterwards.length ? '<p class="impact afterwards">Afterwards ' + afterwards.map(key => '<b>' + esc(AFTER_LABELS[key]) + '</b>').join("") + '</p>' : "")
        : "");
    }

    const renderedMarkup = new Map();
    function setMarkup(element, markup) {
      // Rewriting unchanged markup on every poll would close open disclosures.
      if (renderedMarkup.get(element) === markup) return;
      renderedMarkup.set(element, markup);
      element.innerHTML = markup;
    }

    function commitItem(commit) {
      return '<li><code>' + esc(commit.short) + '</code><span>' + esc(commit.subject) + '</span><small>'
        + esc(commit.author + " · " + formatTime(commit.date)) + '</small></li>';
    }

    function repoBlockReason(action) {
      if (!repo) return repoError || "Reading Git status.";
      if (!repo.available) return repo.error;
      if (action === "pull" && repo.updateTarget && repo.branch && !repo.inProgress && !repoError) {
        return repo.supersedeImpact ? "" : repo.updateBlockReason;
      }
      if (action === "pull" && repo.mode === "windows" && repo.branch && !repo.behind && repo.schemaPending && !repo.inProgress && !repoError) return "";
      if (!repo.branch || !repo.upstream) return "Requires a checked-out branch with an upstream.";
      if (action === "fetch") return "";
      if (repoError) return repoError;
      if (repo.inProgress) return "Finish the merge or rebase in a terminal first.";
      if (repo.ahead && repo.behind) return "The branch has diverged; Manager only fast-forwards.";
      if (repo.conflicts.length) return "Local changes conflict with the incoming commits.";
      if (!repo.behind && !repo.schemaPending && !repo.updatePending) return "Nothing to pull. Use Check for updates first.";
      return "";
    }

    async function runRepoAction(action) {
      if (busy || !statusAvailable || !repo || repoBlockReason(action)) return;
      if (action === "fetch") {
        schemaOperationId = null;
        setSchemaFeedback("", "");
        await submitOperation("/api/repo/fetch", "Check for updates");
        return;
      }
      const target = repo.updateTarget
        ? { hash: repo.updateTarget, short: repo.updateTarget.slice(0, 7) }
        : (repo.behind ? repo.upstreamHead : repo.head);
      const label = repo.updatePending ? "Retry update" : repo.behind ? "Pull" : "Apply schema";
      // Bind both targets before opening the dialog. Polling can replace repo
      // while the operator is still deciding which revision to authorize.
      const newer = repo.supersedeImpact && repo.upstreamHead;
      const choice = await confirmPlan(repoPullPlan(target, label));
      if (!choice) return;
      schemaOperationId = null;
      setSchemaFeedback("", "");
      const replace = choice === "supersede" || choice === "supersede-pull";
      const body = replace ? { target: newer.hash, supersedeTarget: target.hash } : { target: target.hash };
      if (document.querySelector('#actionDialog [name="restartManager"]:checked')) body.restartManager = true;
      if (choice === "pull-update" || choice === "supersede") {
        if (label === "Apply schema") body.applySchema = true;
        await submitOperation("/api/stack/pull-update", label === "Pull" || replace ? "Pull and update " + APP_NAMES : label, body);
      } else {
        await submitOperation("/api/repo/pull", replace ? "Pull only" : label, body);
      }
    }

    function repoPullPlan(target, label) {
      const title = label === "Pull" ? "Pull " + plural(repo.behind, "commit") + " to " + target.short : label;
      let summary = repo.behind ? "Fast-forward " + repo.branch + " from " + repo.head.short + " to " + target.short + " (" + plural(repo.behind, "commit") + " from " + repo.upstream + ")?"
        : "Finish the pending update for " + repo.head.short + "?";
      if (repo.localChanges) summary += " " + plural(repo.localChanges, "local modification") + " will be kept.";
      const production = state.services.find(item => item.id === "web")?.mode === "production";
      const original = repoFollowUp();
      const replacement = repo.supersedeImpact && repoFollowUp(repo.supersedeImpact);
      const darwin = repo.mode === "darwin";
      const schemaChange = repo.impact.schema;
      const schemaWarning = "The site stays offline while the CMS schema upgrades; some steps rewrite tables. Active uploads and conversions are interrupted.";
      const choices = [];
      let selected = { value: "pull", confirmLabel: label, style: "warn" };
      if (repo.mode === "systemd") {
        const schema = repo.canMigrate && (repo.schemaPending || repo.impact.schema);
        const local = repo.checkoutServices.filter(id => repo.impact[id] || repo.updateImpact?.[id] || (schema && ["api", "web"].includes(id)));
        if (schema) summary += " Apply required CMS schema upgrades before API/Web start; site content, custom validation and access policies are preserved.";
        if (local.length) {
          summary += " After pulling, restart affected running checkout services (" + local.join(", ") + ").";
          if (local.includes("api")) summary += " Active uploads and conversions may be interrupted.";
          if (repo.impact.dependencies || repo.updateImpact?.dependencies) summary += " Install dependencies before restarting.";
          if (local.includes("web") && production) summary += " Rebuild Production Web before starting it.";
        }
        if (!repo.canMigrate && repo.impact.schema) summary += " Apply the CMS schema through the release deployment.";
        if (original.release) summary += " Services outside this checkout need a separate deployment.";
      } else if (repo.updatePending || label === "Apply schema") {
        selected.value = "pull-update";
        if (repo.updatePending) {
          summary = "Resume the update to " + target.short + " from its last completed step. Newer commits will wait.";
          if (repo.schemaPending) summary += " " + schemaWarning;
          if (replacement) {
            const next = repo.upstreamHead.short;
            const only = Boolean(repo.supersedeBlockReason);
            const impact = repo.supersedeImpact;
            selected = { ...selected, label: "Retry update to " + target.short, description: summary,
              disabled: Boolean(repo.updateBlockReason), warning: repo.updateBlockReason };
            summary = "Resume the incomplete update or replace it with a reviewed fast-forward from " + target.short + " to " + next + ".";
            if (repo.localChanges) summary += " " + plural(repo.localChanges, "local modification") + " will be kept.";
            choices.push(selected, {
              value: only ? "supersede-pull" : "supersede",
              label: only ? "Pull " + next + " only" : "Update to " + next + " (" + plural(repo.behind, "commit") + ")",
              confirmLabel: only ? "Pull only" : "Pull and update", style: only ? "primary" : "warn",
              offerRestart: replacement.manager && !managerBlockReason(),
              description: "Touches " + Object.keys(IMPACT_LABELS).filter(key => impact[key]).map(key => IMPACT_LABELS[key]).join(", ") + ". "
                + (only ? "Leaves API and Web as they are. The schema upgrade remains required."
                  : "Stops Web and API, pulls, installs dependencies" + (impact.schema ? ", upgrades the CMS schema" : "")
                    + (production ? ", rebuilds Production Web" : "") + " and starts both. The site is offline during install and build."),
              warning: repo.supersedeBlockReason || (impact.schema ? schemaWarning : "Active uploads and conversions are interrupted.")
            });
            if (selected.disabled) selected = choices[1];
          }
        } else {
          summary = (repo.schemaUnconfirmed ? "The local CMS schema is unconfirmed. This one-time upgrade records the current schema version. " : "")
            + "Stop Web and API, install dependencies, apply the schema at " + target.short
            + (production ? ", rebuild Production Web" : "") + " and start both services. " + schemaWarning;
        }
      } else if (schemaChange || repo.impact.api || repo.impact.web || repo.impact.worker || repo.impact.dependencies) {
        const update = {
          value: "pull-update", label: "Pull and update " + APP_NAMES, confirmLabel: "Pull and update", style: "warn",
          disabled: Boolean(repo.updateBlockReason),
          description: repo.updateBlockReason ? "" : "Checks the update while the site keeps serving, then stops Web and API, pulls, installs dependencies"
            + (schemaChange ? ", upgrades the CMS schema" : "") + (production ? ", rebuilds Production Web" : "")
            + " and starts both. The site is offline during install and build. If either fails, API and Web stay stopped.",
          warning: repo.updateBlockReason || (schemaChange ? schemaWarning : "Active uploads and conversions are interrupted.")
        };
        const pull = {
          value: "pull", label: "Pull only", confirmLabel: "Pull only", style: "primary",
          description: "API and Web keep running the code they already loaded." + (production ? "" : " Development Web may hot-reload.")
        };
        choices.push(update, pull);
        selected = update.disabled ? pull : update;
      } else {
        summary += " Only the checkout changes. Running services stay online.";
      }

      if (repo.mode === "windows" && SERVER_ROLE !== "primary") {
        const workerOnly = SERVER_ROLE === "worker";
        if (workerOnly && repo.updatePending) summary = "Resume the reviewed worker update to " + target.short + ".";
        for (const choice of choices) {
          if (choice.value === "pull") {
            if (workerOnly) choice.description = "Keep the running node on its loaded code. Restart after checking the new dependencies.";
            else choice.description += " The running worker stays online.";
          } else if (!choice.disabled && choice.value !== "supersede-pull") {
            if (workerOnly) {
              choice.description = "Stop the idle node, update its API dependencies and start Video Worker. No CMS migration or Web build.";
              choice.warning = "The node refuses to stop while it is processing or returning a job.";
            } else choice.description += " The worker stops after the API and starts before it.";
          }
        }
        if (!workerOnly && (repo.updatePending || label === "Apply schema")) summary += " The local worker is included.";
      }
      // Status describes the current HEAD. Pin the post-pull command to the reviewed
      // revision and keep the whole plan stable if status refreshes during review.
      const deploy = repo.deployCommand?.replace(" " + repo.head.hash, " " + target.hash);
      function afterSteps(value, restartManager) {
        const followUp = value.startsWith("supersede") ? replacement : original;
        const steps = [];
        if (followUp.rootOrCmsDependencies) steps.push({ text: AFTER_LABELS.rootOrCmsDependencies });
        if (followUp.cms) steps.push({ text: AFTER_LABELS.cms });
        if (choices.length && (value === "pull" || value === "supersede-pull")) {
          if (schemaChange || value === "supersede-pull") steps.push(darwin
            ? { text: "Upgrade the CMS schema before API and Web load the new code", command: ${JSON.stringify(SCHEMA_UPGRADE_COMMAND)} }
            : { text: "Choose Apply schema to upgrade the CMS schema and update API + Web" });
          if (darwin) steps.push({ text: "Install API and Web dependencies, rebuild Production Web if needed and restart API, then Web" });
          else if (!schemaChange && value !== "supersede-pull") steps.push({ text: "Run Update " + APP_NAMES + " (Services panel)" });
        }
        if (followUp.release) steps.push({ text: "Deploy release units with", command: deploy });
        if (followUp.manager && !restartManager) steps.push({ text: "Restart Manager" });
        if (followUp.deployment) steps.push({ text: "Review the changed deployment files" });
        return steps;
      }
      return { title, summary, choices, selected, afterSteps, offerRestart: original.manager && !managerBlockReason() };
    }

    function managerState(manager, blockReason) {
      if (managerRestartPending || manager.restart?.state === "pending") {
        return { cls: "warn", label: "Restarting", tone: "warn", issue: "Waiting for a new Manager instance. This page will reconnect automatically." };
      }
      if (managerRestartFeedback) return managerRestartFeedback;
      if (manager.restart?.state === "failed") return { cls: "off", label: "Restart failed", tone: "bad", issue: manager.restart.message };
      if (manager.changedCode?.length) {
        return { cls: "warn", label: "Restart needed", tone: "warn",
          issue: "The Manager code on disk differs from the running copy (" + manager.changedCode.join(", ") + "). "
            + (blockReason || "Restart Manager to load it.") };
      }
      return { cls: "ok", label: "Running", tone: "", issue: blockReason };
    }

    function supervisorLabel(supervisor) {
      if (!supervisor) return "N/A";
      if (supervisor.kind === "systemd") {
        return supervisor.unit + " · " + (supervisor.unitState || "unknown") + (supervisor.restarts ? " · " + plural(supervisor.restarts, "automatic restart") : "");
      }
      return supervisor.kind === "windows-process" ? "manager-service.ps1" : "Foreground process";
    }

    function renderManagerStatus(manager, button, blockReason) {
      const status = managerState(manager, blockReason);
      button.classList.toggle("restart-needed", status.label === "Restart needed");
      managerBadge.className = "badge " + status.cls;
      managerBadge.lastElementChild.textContent = status.label;
      managerIssue.hidden = !status.issue;
      managerIssue.dataset.tone = status.tone;
      if (managerIssue.textContent !== (status.issue || "")) managerIssue.textContent = status.issue || "";
    }

    function renderManagerFacts(manager) {
      managerFacts.innerHTML = [
        fact("Address", manager.host + ":" + manager.port),
        fact("PID", manager.pid),
        fact("Uptime", formatDuration(manager.uptime)),
        fact("Memory", manager.rss ? (manager.rss / 1048576).toFixed(1) + " MiB" : "N/A"),
        fact("Event loop p99", manager.eventLoop ? manager.eventLoop.p99Ms + " ms" : "N/A"),
        fact("Status response", lastStatusLatencyMs != null ? lastStatusLatencyMs + " ms" : "N/A"),
        fact("Node", manager.node),
        fact("Supervisor", supervisorLabel(manager.supervisor))
      ].join("");
    }

    function managerBlockReason() {
      const manager = state?.manager;
      if (!manager) return "Refresh status before restarting Manager.";
      if (managerRestartPending || manager.restart?.state === "pending") return "Manager is restarting.";
      if (manager.activeOperation) return "Wait for the running operation to finish.";
      if (!manager.supervisor?.canRestart) return manager.supervisor?.reason || "This Manager process cannot restart itself.";
      return "";
    }

    async function restartManager() {
      if (busy || !statusAvailable || managerBlockReason()) return;
      if (!await confirmAction("Restart Service Manager? Managed services keep running. Manager first checks that its code on disk loads. This page reconnects when the new Manager is ready; sign in again because sessions are kept in memory.", "Restart Manager")) return;
      if (busy || !statusAvailable || managerBlockReason()) return;
      managerRestartFeedback = { cls: "warn", label: "Checking", tone: "warn", issue: "Checking the launcher, login settings and Manager code…" };
      setBusy(true);
      setActionReadout("Restart Manager · checking the new code and requesting restart...");
      try {
        const response = await managerFetch(apiPath("/api/manager/restart"), { method: "POST", headers: MUTATION_HEADERS, body: "{}", signal: AbortSignal.timeout(45000) });
        const data = await response.json();
        if (response.status === 202 && data.restart?.state === "pending") {
          reconnectManager();
          return;
        }
        if (data.ok === false && data.error) {
          managerRestartFeedback = { cls: "off", label: "Restart blocked", tone: "bad", issue: data.error };
          setBusy(false);
          setActionReadout("Manager was not restarted: " + data.error, "error");
          await refresh(true);
          return;
        }
      } catch {
        // The supervisor may have stopped Manager before the proxy forwarded
        // the 202. Probe for a successor without replaying the POST.
      }
      reconnectManager("Restart response lost. Checking whether Manager restarted…");
    }

    function reconnectManager(message = "Manager is restarting. Sign in again when the login page appears.") {
      if (managerRestartPending) return;
      managerRestartFeedback = null;
      managerRestartPending = { startedAt: Date.now() };
      statusGeneration++;
      clearTimeout(logPollTimer);
      logRequestController?.abort();
      setBusy(true);
      setActionReadout(message);
      setSyncState("connecting", "Waiting for Manager…");
      watchManagerRestart(managerRestartPending);
    }

    async function watchManagerRestart(pending) {
      while (managerRestartPending === pending) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        let response;
        try {
          response = await fetch(apiPath("/api/manager/status"), { cache: "no-store", signal: AbortSignal.timeout(4000) });
        } catch {
          // The old process has exited; wait for its successor to listen.
          setSyncState("offline", "Manager restarting...");
        }
        // Ignore proxy errors and expired sessions on the original process.
        if ((response?.status === 401 || response?.ok) && successorAnswered(response)) {
          if (response.status === 401) location.replace(API_BASE + "/login?restarted=1");
          else location.reload();
          return;
        }
        const data = await response?.json().catch(() => null);
        const failed = data?.restart?.state === "failed";
        const elapsed = Math.floor((Date.now() - pending.startedAt) / 1000);
        if (failed || elapsed >= 90) {
          managerRestartPending = null;
          const issue = failed ? data.restart.message : "Manager restart was not confirmed after 90 s. Check the Manager log before retrying.";
          managerRestartFeedback = { cls: "off", label: failed ? "Restart failed" : "Unconfirmed", tone: "bad", issue };
          statusAvailable = false;
          setBusy(false);
          setActionReadout(issue, "error");
          setSyncState("offline", "Restart not confirmed");
          scheduleLogPoll(logPollIntervalMs);
          refresh(true);
          return;
        }
        setSyncState("connecting", "Waiting for Manager · " + elapsed + " s");
      }
    }

    let lastSyncAt = null;
    function setSyncState(stateName, text) {
      syncState.dataset.state = stateName;
      syncText.textContent = text;
    }

    function render(data) {
      if (data.manager.role && data.manager.role !== SERVER_ROLE) {
        statusAvailable = false;
        syncActionControls();
        setActionReadout("服务器角色已在另一页面切换，请重新载入本页。", "error");
        return;
      }
      state = data;
      statusAvailable = true;
      renderSummary(data);
      lastSyncAt = new Date(data.updatedAt);
      setSyncState("live", "Live · updated " + lastSyncAt.toLocaleTimeString());
      document.title = data.services.filter((item) => item.healthy).length + "/" + data.services.length + " healthy · Service Manager";

      renderTally(data);
      // Keep the dialog's original trigger mounted so native focus restoration works.
      // Unchanged cards stay mounted too, so polling does not relayout them every 2 s.
      const cardMarkup = data.services.map(serviceCard).join("");
      if (!confirmationPending && renderedMarkup.get(cards) !== cardMarkup) {
        const focused = cards.contains(document.activeElement) ? document.activeElement : null;
        const focusKey = focused?.dataset.copyError ? '[data-copy-error="' + focused.dataset.copyError + '"]' : focused?.dataset.action ? '[data-id="' + focused.dataset.id + '"][data-action="' + focused.dataset.action + '"]'
          : focused?.dataset.webMode ? '[data-web-mode="' + focused.dataset.webMode + '"]'
          : focused?.dataset.log ? '[data-log="' + focused.dataset.log + '"]'
          : focused?.tagName === 'SUMMARY' ? '[data-card="' + focused.closest('[data-card]').dataset.card + '"] summary' : null;
        const openCommands = new Set([...cards.querySelectorAll('.command-reference[open]')].map(item => item.closest('[data-card]').dataset.card));
        setMarkup(cards, cardMarkup);
        cards.querySelectorAll('.command-reference').forEach(item => { item.open = openCommands.has(item.closest('[data-card]').dataset.card); });
        if (focusKey) cards.querySelector(focusKey)?.focus({ preventScroll: true });
      }
      renderOperation(data.operation);
      if (data.manager.restart?.state === "pending") reconnectManager();
      // A finished pull or fetch changes the checkout; reread it once per transition.
      const operationKey = data.operation ? data.operation.id + ":" + data.operation.state : "";
      if (operationKey !== lastOperationKey) {
        lastOperationKey = operationKey;
        loadRepo();
      }
      syncActionControls();
      updateLogControls();
      renderUploadTokens(data.uploadTokens);
      renderManagerFacts(data.manager);
      if (data.database) databaseMeta.innerHTML = [
        ledgerRow("Status", data.database.healthy ? "Healthy" : "Unavailable", data.database.healthy ? "good" : "bad"),
        ledgerRow("Path", data.database.path),
        ledgerRow("Tables", data.database.tables),
        ledgerRow("Posts", data.database.posts),
        ledgerRow("Projects", data.database.projects),
        ledgerRow("Masters", data.database.masters),
        ledgerRow("Error", data.database.error || "N/A", data.database.error ? "bad" : "")
      ].join("");
    }

    function refresh(silent = false) {
      if (refreshPromise) return refreshPromise;
      // watchManagerRestart owns status requests until the successor answers.
      if (managerRestartPending) return Promise.resolve();
      if (!silent) {
        statusRefreshing = true;
        updateLogControls();
      }
      const generation = statusGeneration;
      refreshPromise = (async () => {
        try {
          const started = performance.now();
          const response = await managerFetch(apiPath("/api/status"), { cache: "no-store", signal: AbortSignal.timeout(15000) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || "Status request failed");
          lastStatusLatencyMs = Math.round(performance.now() - started);
          if (generation === statusGeneration) render(data);
        } catch (error) {
          if (generation === statusGeneration) {
            statusAvailable = false;
            syncActionControls();
            setSyncState("offline", "Manager unreachable" + (lastSyncAt ? " · last data " + lastSyncAt.toLocaleTimeString() : ""));
            document.getElementById("taskConnectionStatus").textContent = "无法连接 Manager，任务状态尚未确认。请刷新重试。";
          }
          if (!silent && generation === statusGeneration) {
            setActionReadout("Status refresh failed: " + error.message, "error");
            notify(error.message);
          }
        } finally {
          refreshPromise = null;
          if (statusRefreshing) {
            statusRefreshing = false;
            updateLogControls();
          }
        }
      })();
      return refreshPromise;
    }

    async function selectRole(button) {
      const role = button.dataset.role;
      if (role === SERVER_ROLE || busy || !statusAvailable) return;
      if (tokenFormDirty || document.querySelector('#envFields [data-changed="true"]')) {
        setActionReadout("请先保存或撤销尚未提交的配置。", "error");
        return;
      }
      const scope = role === "worker" ? "纯节点模式不再管理主站服务。需要关闭它们时请先在本页停止。"
        : role === "combined" ? "可同时运行博客和独立的视频处理节点。" : "请先停止本机节点并关闭其开机自启。";
      if (!await confirmAction("切换到“" + button.textContent + "”？" + scope + " 只更改管理范围，现有进程保持原状。", "切换角色")) return;
      setBusy(true);
      try {
        const response = await managerFetch(apiPath("/api/manager/role"), { method: "POST", headers: MUTATION_HEADERS,
          body: JSON.stringify({ previous: SERVER_ROLE, role }), signal: AbortSignal.timeout(25000) });
        const data = await response.json();
        if (!response.ok || data.role !== role) throw new Error(data.error || "未确认角色切换，请刷新。");
        location.reload();
      } catch (error) { setActionReadout(error.message, "error"); setBusy(false); }
    }

    async function workerAction(action) {
      const worker = state?.services.find(item => item.id === "worker");
      if (!worker || busy || !statusAvailable) return;
      if (action === "probe") return submitOperation("/api/worker/probe", "检测 GPU");
      if (action === "pair") {
        if (!await confirmAction("将 " + worker.origin + " 配对到本站并设为新上传的默认处理节点？已配对时会同步当前令牌，原任务的节点编号保持不变。", "配对并设为默认")) return;
        return submitOperation("/api/worker/pair", "配对本机节点");
      }
      if (action !== "startup" || worker.startup?.enabled == null) return;
      const enabled = !worker.startup.enabled;
      const label = enabled ? "开启开机自启" : "关闭开机自启";
      if (!await confirmAction(label + "？仅修改本机 Video Worker 的 " + worker.startup.kind + " 设置，不改变当前运行状态。", label)) return;
      await submitOperation("/api/worker/startup", label, { enabled });
    }

    const bootTasks = document.getElementById("bootTasks");
    if (bootTasks) {
      const controls = document.getElementById("bootControls");
      const status = document.getElementById("bootStatus");
      async function loadBootTasks() {
        controls.replaceChildren();
        status.textContent = "正在读取任务计划程序…";
        try {
          const response = await managerFetch(apiPath("/api/startup"), { cache: "no-store", signal: AbortSignal.timeout(25000) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error);
          for (const task of data.tasks) {
            const label = (task.enabled ? "关闭" : "开启") + (task.id === "manager" ? " Manager " : "主站") + "自启";
            const button = document.createElement("button");
            button.type = "button";
            button.className = "button";
            button.textContent = label;
            button.onclick = async () => {
              if (busy || !statusAvailable) return;
              const scope = task.id === "manager" ? "仅涉及 Manager。" : "主站包含 PostgreSQL、CMS、API 和 Web。";
              if (!await confirmAction(label + "？" + scope + " 使用当前 Windows 账户的计划任务。", label)) return;
              setBusy(true);
              try {
                const res = await managerFetch(apiPath("/api/startup"), { method: "POST", headers: MUTATION_HEADERS,
                  body: JSON.stringify({ target: task.id, enabled: !task.enabled }), signal: AbortSignal.timeout(25000) });
                const result = await res.json();
                if (!res.ok) throw new Error(result.error);
                await loadBootTasks();
              } catch (error) { status.textContent = error.message; }
              finally { setBusy(false); }
            };
            controls.append(button);
          }
          syncActionControls();
          status.textContent = data.tasks.map(item => (item.id === "manager" ? "Manager" : "主站") + (item.enabled ? " 已开启" : " 已关闭")).join(" · ");
        } catch (error) { status.textContent = error.message; }
      }
      bootTasks.ontoggle = () => { if (bootTasks.open) void loadBootTasks(); };
    }

    async function runServiceAction(id, action) {
      if (busy || !statusAvailable) return;
      const service = state?.services?.find(item => item.id === id);
      if (!service) return;
      const label = action === "rebuild-restart" ? "Build + Restart" : action[0].toUpperCase() + action.slice(1);
      if (["stop", "restart", "rebuild-restart"].includes(action)) {
        const impact = action === "rebuild-restart" ? " Web will be offline during the build. If it fails, Web stays stopped. Check the Build log before retrying."
          : id === "api" ? " Active uploads and conversions will be interrupted."
          : id === "worker" ? " 仅操作本机节点。处理和回传期间无法停机。"
          : id === "postgres" ? " CMS and dependent requests will lose database access."
          : id === "cms" ? " Content and management requests may fail until CMS is healthy." : " Website requests will be interrupted.";
        if (!await confirmAction(label + " " + service.name + "?" + impact, label)) return;
      }
      await submitOperation("/api/services/" + encodeURIComponent(id) + "/" + encodeURIComponent(action), label + " " + service.name);
    }

    async function runStackAction(action) {
      if (busy || !statusAvailable) return;
      const labels = { "start-all": "Start all", "stop-all": "Stop all", "restart-all": "Restart all", "refresh-app": "Update " + APP_NAMES };
      const label = labels[action];
      if (!label) return;
      if (action !== "start-all") {
        const message = SERVER_ROLE === "worker"
          ? (action === "refresh-app" ? "只更新视频节点的 API 依赖并重启节点，不操作主站或数据库。" : "只操作本机视频处理节点。")
          : SERVER_ROLE === "combined" && action === "refresh-app"
          ? "停止节点、Web 和 API，安装依赖并按需构建 Web，再依次启动节点、API、Web。更新期间网站和上传会中断。"
          : SERVER_ROLE === "combined" ? label + " five services? Stop order · Web → API → Worker → CMS → PostgreSQL. Active uploads and website requests will be interrupted."
          : action === "refresh-app"
          ? "Stop API and Web, install their dependencies, then start both services? Production Web will be rebuilt before startup. PostgreSQL and CMS stay running. Active uploads and website requests will be interrupted. Installation or build failure leaves API and Web stopped; fix the error and retry."
          : label + " four services? This interrupts website, CMS and upload requests, including active conversions. The stop order is Web → API → CMS → PostgreSQL.";
        if (!await confirmAction(message, label)) return;
      }
      await submitOperation("/api/stack/" + encodeURIComponent(action), label);
    }

    async function setWebMode(mode) {
      if (busy || !statusAvailable) return;
      const nextLabel = mode === "production" ? "Production" : "Development";
      const current = state?.services?.find(item => item.id === "web")?.mode;
      if (current === mode) return;
      if (!await confirmAction("Switch Web to " + nextLabel + "? The website stops during the switch. Production also runs a fresh build.", "Switch to " + nextLabel)) return;
      await submitOperation("/api/services/web/mode/" + encodeURIComponent(mode), "Switch Web to " + nextLabel);
    }

    async function saveUploadTokens() {
      if (busy || !statusAvailable || state?.uploadTokens?.blocked) return;
      if (!tokenForm.checkValidity()) {
        const invalid = tokenForm.querySelector(":invalid");
        invalid?.setAttribute("aria-invalid", "true");
        invalid?.focus();
        setActionReadout("Token validation failed: " + (invalid?.validationMessage || "Check the token fields."), "error");
        return;
      }

      const payload = {
        uploadToken: uploadToken.value.trim(),
        articleToken: articleUsesUploadToken.checked ? "" : articleToken.value.trim(),
        articleUsesUploadToken: articleUsesUploadToken.checked
      };
      const currentArticle = state?.uploadTokens?.tokens?.find((item) => item.id === "article");
      const sharingChanged = Boolean(currentArticle?.inherited) !== payload.articleUsesUploadToken;
      if (!payload.uploadToken && !payload.articleToken && !sharingChanged) {
        notify("Enter a new token or change the article sharing option.");
        return;
      }

      setBusy(true);
      setActionReadout("Saving upload tokens and restarting the Upload API...");
      try {
        const response = await managerFetch(apiPath("/api/upload-tokens"), {
          method: "POST",
          headers: MUTATION_HEADERS,
          body: JSON.stringify(payload)
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "Token update failed");

        uploadToken.value = "";
        articleToken.value = "";
        uploadToken.type = "password";
        articleToken.type = "password";
        document.querySelectorAll("[data-token-toggle]").forEach((button) => {
          button.textContent = "Show";
        });
        tokenFormDirty = false;
        render(data.status);
        const message = data.result.message;
        setActionReadout(message);
        notify(message);
      } catch (error) {
        setActionReadout("Error: " + error.message, "error");
        notify(error.message);
        await refreshPromise;
        await refresh(true);
      } finally {
        setBusy(false);
      }
    }

    function generateToken(inputId) {
      const input = document.getElementById(inputId);
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      input.value = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      input.type = "text";
      tokenFormDirty = true;
      const toggle = document.querySelector('[data-token-toggle="' + inputId + '"]');
      if (toggle) toggle.textContent = "Hide";
      input.focus();
      input.select();
    }

    function toggleToken(inputId, button) {
      const input = document.getElementById(inputId);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.textContent = show ? "Hide" : "Show";
      button.setAttribute("aria-label", (show ? "Hide " : "Show ") + inputId.replace(/([A-Z])/g, " $1").toLowerCase());
    }

    function logSourceLabel(id = activeLogService) {
      return LOG_SOURCE_LABELS[id] || id || "No source";
    }

    function isNearBottom() {
      return log.scrollHeight - log.scrollTop - log.clientHeight < 48;
    }

    function followBottom() {
      log.scrollTop = log.scrollHeight;
      updateFollowPill();
    }

    function updateFollowPill() {
      const on = isNearBottom();
      followPill.classList.toggle("on", on);
      followPill.textContent = on ? "Follow" : "Manual";
      followPill.title = on
        ? "Auto-scrolling to newest output"
        : "Auto-scroll paused — scroll back to the bottom to resume";
    }

    function updateLogControls() {
      const hasSource = Boolean(LOG_SOURCE_LABELS[activeLogService]);
      document.querySelectorAll("[data-log]").forEach((button) => {
        const active = button.dataset.log === activeLogService;
        button.classList.toggle("active", active && button.classList.contains("chan-tab"));
        button.setAttribute("aria-pressed", String(active));
        const service = button.dataset.log === "manager"
          ? { running: true }
          : state?.services?.find((item) => item.id === button.dataset.log);
        button.classList.toggle("is-online", Boolean(service && service.running));
      });
      document.querySelectorAll("[data-log-interval]").forEach((button) => {
        const active = Number(button.dataset.logInterval) === logPollIntervalMs;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
        button.disabled = !hasSource;
      });

      toggleLogPolling.disabled = !hasSource;
      toggleLogPolling.textContent = logPollingEnabled ? "Pause" : "Resume";
      toggleLogPolling.setAttribute("aria-pressed", String(!logPollingEnabled));

      let stateClass = "";
      let stateText = "Idle";
      let metaText = "Waiting for a log source.";
      if (hasSource && statusRefreshing) {
        stateClass = "syncing";
        stateText = "Sync";
        metaText = "Refreshing stack status...";
      } else if (hasSource && !logPollingEnabled) {
        stateClass = "paused";
        stateText = "Paused";
        metaText = logSourceLabel() + " · polling paused";
      } else if (hasSource && document.visibilityState !== "visible") {
        stateClass = "paused";
        stateText = "Hidden";
        metaText = logSourceLabel() + " · polling waits while this tab is hidden";
      } else if (hasSource && lastLogError) {
        stateClass = "error";
        stateText = "Error";
        metaText = logSourceLabel() + " · " + lastLogError;
      } else if (hasSource && logRequestInFlight) {
        stateClass = "syncing";
        stateText = "Syncing";
        metaText = logSourceLabel() + " · reading output";
      } else if (hasSource) {
        stateClass = "live";
        stateText = "Live";
        metaText = logSourceLabel()
          + (lastLogUpdatedAt ? " · updated " + lastLogUpdatedAt.toLocaleTimeString() : " · waiting for first update")
          + " · every " + (logPollIntervalMs / 1000) + " sec";
      }

      liveLogState.className = "live-state" + (stateClass ? " " + stateClass : "");
      liveLogStateText.textContent = stateText;
      liveLogMeta.textContent = metaText;
      updateFollowPill();
    }

    function showScreenNotice(title, sub) {
      log.replaceChildren();
      const box = document.createElement("div");
      box.className = "log-empty";
      const head = document.createElement("p");
      head.textContent = title;
      box.append(head);
      if (sub) {
        const note = document.createElement("p");
        note.className = "log-empty-sub";
        note.textContent = sub;
        box.append(note);
      }
      log.append(box);
      logPaths.textContent = "";
    }

    function streamBlock(kind, label, filePath, content) {
      const text = String(content || "").replace(/\r/g, "");
      if (!text.trim()) return null;

      const wrap = document.createElement("section");
      wrap.className = "stream stream-" + kind;

      const gutter = document.createElement("div");
      gutter.className = "stream-gutter";
      const name = document.createElement("span");
      name.className = "stream-name";
      name.textContent = label;
      const file = document.createElement("span");
      file.className = "stream-file";
      file.textContent = filePath;
      gutter.append(name, file);

      const body = document.createElement("pre");
      body.className = "stream-body";
      for (const line of text.split("\n")) {
        const row = document.createElement("span");
        row.className = "stream-line";
        if (ERROR_PATTERN.test(line)) {
          row.classList.add("line-err");
        } else if (kind === "stdout" && WARN_PATTERN.test(line)) {
          row.classList.add("line-warn");
        }
        row.textContent = line.length ? line : " ";
        body.append(row);
      }

      wrap.append(gutter, body);
      return wrap;
    }

    function renderLogStreams(data) {
      log.replaceChildren();
      const streams = [
        streamBlock("stdout", "stdout", data.files.stdout, data.stdout),
        streamBlock("stderr", "stderr", data.files.stderr, data.stderr)
      ].filter(Boolean);

      if (streams.length === 0) {
        const empty = document.createElement("div");
        empty.className = "log-empty";
        empty.innerHTML = "<p>No output recorded for " + esc(logSourceLabel(data.serviceId)) + "</p>"
          + '<p class="log-empty-sub">New lines appear here automatically while polling is live.</p>';
        log.append(empty);
        logPaths.textContent = "";
        return;
      }

      streams.forEach((stream) => log.append(stream));
      logPaths.textContent = data.files.stdout + "   ·   " + data.files.stderr;
    }

    async function loadLogs(id, options = {}) {
      if (!LOG_SOURCE_LABELS[id]) return;
      const sourceChanged = id !== activeLogService;
      if (logRequestInFlight && !sourceChanged) return;

      if (sourceChanged) {
        activeLogService = id;
        lastLogSignature = null;
        lastLogUpdatedAt = null;
        lastLogError = null;
        showScreenNotice("Loading " + logSourceLabel(id) + " output", "Reading the latest buffered output...");
      }

      logRequestController?.abort();
      const controller = new AbortController();
      logRequestController = controller;
      logRequestInFlight = true;
      updateLogControls();

      try {
        const response = await managerFetch(apiPath("/api/logs/" + encodeURIComponent(id)), {
          cache: "no-store",
          signal: controller.signal
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Log request failed");
        if (controller !== logRequestController) return;

        const signature = data.stdout + "\n---stderr---\n" + data.stderr;
        const follow = sourceChanged || options.forceFollow || isNearBottom();
        if (signature !== lastLogSignature) {
          renderLogStreams(data);
          lastLogSignature = signature;
        }
        if (follow) followBottom();
        lastLogError = null;
        lastLogUpdatedAt = new Date(data.updatedAt || Date.now());
      } catch (error) {
        if (error.name === "AbortError") return;
        lastLogError = "refresh failed: " + error.message;
        if (options.announce) notify(error.message);
      } finally {
        if (controller === logRequestController) {
          logRequestController = null;
          logRequestInFlight = false;
          updateLogControls();
        }
      }
    }

    function scheduleLogPoll(delay = logPollIntervalMs) {
      clearTimeout(logPollTimer);
      if (
        !activeLogService ||
        !logPollingEnabled ||
        managerRestartPending ||
        document.visibilityState !== "visible"
      ) return;
      logPollTimer = setTimeout(async () => {
        if (document.visibilityState === "visible") {
          await loadLogs(activeLogService);
        }
        scheduleLogPoll(logPollIntervalMs);
      }, delay);
    }

    async function selectLogSource(id) {
      if (!LOG_SOURCE_LABELS[id]) return;
      const sourceChanged = id !== activeLogService;
      logPollingEnabled = true;
      if (sourceChanged) {
        logRequestController?.abort();
        logRequestController = null;
        logRequestInFlight = false;
        activeLogService = id;
        lastLogSignature = null;
        lastLogUpdatedAt = null;
        lastLogError = null;
        showScreenNotice("Loading " + logSourceLabel(id) + " output", "Reading the latest buffered output...");
      }
      updateLogControls();
      await loadLogs(id, { announce: true, forceFollow: true });
      scheduleLogPoll(logPollIntervalMs);
    }

    function setLogPollInterval(value) {
      const interval = Number(value);
      if (![3000, 10000].includes(interval)) return;
      logPollIntervalMs = interval;
      updateLogControls();
      scheduleLogPoll(logPollIntervalMs);
    }

    async function toggleLiveLogs() {
      if (!activeLogService) return;
      logPollingEnabled = !logPollingEnabled;
      clearTimeout(logPollTimer);
      if (!logPollingEnabled) {
        logRequestController?.abort();
        updateLogControls();
        return;
      }
      updateLogControls();
      await loadLogs(activeLogService, { announce: true });
      scheduleLogPoll(logPollIntervalMs);
    }

    document.addEventListener("click", (event) => {
      const roleButton = event.target.closest("[data-role]");
      if (roleButton) { void selectRole(roleButton); return; }
      const workerButton = event.target.closest("[data-worker]");
      if (workerButton) { void workerAction(workerButton.dataset.worker); return; }
      const copyError = event.target.closest("[data-copy-error]");
      if (copyError) { if (!copyError.disabled) void copyServiceError(copyError); return; }
      const actionButton = event.target.closest("[data-action]");
      if (actionButton) {
        runServiceAction(actionButton.dataset.id, actionButton.dataset.action);
        return;
      }

      const stackButton = event.target.closest("[data-stack]");
      if (stackButton) {
        runStackAction(stackButton.dataset.stack);
        return;
      }

      const repoButton = event.target.closest("[data-repo]");
      if (repoButton) {
        runRepoAction(repoButton.dataset.repo);
        return;
      }

      if (event.target.closest("[data-manager]")) {
        restartManager();
        return;
      }

      const jumpButton = event.target.closest("[data-jump]");
      if (jumpButton) {
        jumpToService(jumpButton.dataset.jump);
        return;
      }

      const logButton = event.target.closest("[data-log]");
      if (logButton) {
        if (!logButton.closest("#outputMonitor")) {
          outputMonitor.scrollIntoView({ behavior: "smooth", block: "start" });
        }
        selectLogSource(logButton.dataset.log);
        return;
      }

      const logIntervalButton = event.target.closest("[data-log-interval]");
      if (logIntervalButton) {
        setLogPollInterval(logIntervalButton.dataset.logInterval);
        return;
      }

      const modeButton = event.target.closest("[data-web-mode]");
      if (modeButton) {
        setWebMode(modeButton.dataset.webMode);
        return;
      }

      const generateButton = event.target.closest("[data-token-generate]");
      if (generateButton) {
        generateToken(generateButton.dataset.tokenGenerate);
        return;
      }

      const toggleButton = event.target.closest("[data-token-toggle]");
      if (toggleButton) {
        toggleToken(toggleButton.dataset.tokenToggle, toggleButton);
      }
    });

    tokenForm.addEventListener("input", (event) => {
      event.target.removeAttribute("aria-invalid");
      tokenFormDirty = true;
    });
    articleUsesUploadToken.addEventListener("change", syncArticleTokenInput);
    tokenForm.addEventListener("submit", (event) => {
      event.preventDefault();
      saveUploadTokens();
    });
    toggleLogPolling.addEventListener("click", toggleLiveLogs);
    refreshButton.addEventListener("click", () => {
      operationPollFailures = 0;
      if (trackedOperationId) pollOperation();
      refresh();
      loadRepo();
    });
    document.getElementById("logoutButton").addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const response = await managerFetch(apiPath("/api/logout"), { method: "POST", headers: MUTATION_HEADERS, signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error("退出失败，请重试。");
        location.replace(API_BASE + "/login");
      } catch (error) {
        setActionReadout(error.message, "error");
        button.disabled = false;
      }
    });
    log.addEventListener("scroll", updateFollowPill, { passive: true });
    // In the two-column console the rest of the rail sits under the task card,
    // so its sticky offset follows that card's height.
    const activityCard = document.getElementById("activity");
    new ResizeObserver(() => {
      activityCard.parentElement.style.setProperty("--activity-height", activityCard.offsetHeight + "px");
    }).observe(activityCard);
    // Do not advertise usable mutation controls before the first status response.
    syncActionControls();
    syncArticleTokenInput();
    if (new URLSearchParams(location.search).get("session") === "updated") {
      // Carry only recovery feedback across navigation, never form credentials.
      setActionReadout("登录状态已更新。上次操作未执行，请重新确认后操作。");
      history.replaceState(null, "", API_BASE || "/");
    }
    refresh();
    loadRepo();
    selectLogSource(activeLogService).catch((error) => {
      lastLogError = "refresh failed: " + error.message;
      updateLogControls();
    });
    setInterval(() => {
      if (document.visibilityState === "visible") {
        refresh(true);
      }
    }, AUTO_REFRESH_INTERVAL_MS);
    // Git status spawns several processes; it does not need the 2 s service cadence.
    setInterval(() => {
      if (document.visibilityState === "visible" && !managerRestartPending) loadRepo();
    }, 30000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        refresh(true);
        if (logPollingEnabled) {
          loadLogs(activeLogService).finally(() => scheduleLogPoll(logPollIntervalMs));
        }
      } else {
        clearTimeout(logPollTimer);
        logRequestController?.abort();
      }
    });
  </script>
  <script>${envScript()}</script>
  <script>${workerScript()}</script>
</body>
</html>`;
}
