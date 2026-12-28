// Opt in with node --no-node-snapshot --test tests/manager-schema-integration.cjs.
// Real Directus and SQLite, with no checkout environment or installed services.
const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { randomUUID, randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createRequire } = require("node:module");
const vm = require("node:vm");
const { openDirectusDatabase } = require("../scripts/directus-db-utils.cjs");
const { setTimeout: delay } = require("node:timers/promises");
const execute = require("node:util").promisify(execFile);
const root = path.resolve(__dirname, "..");
const setup = path.join(root, "scripts/setup-directus-schema.cjs");

async function directusFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "manager-schema-"));
  const probe = http.createServer();
  await new Promise((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const url = "http://127.0.0.1:" + port;
  const env = {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NODE_ENV: "production", HOST: "127.0.0.1", PORT: String(port),
    SECRET: randomBytes(36).toString("hex"), KEY: randomUUID(), DB_CLIENT: "sqlite3", DB_FILENAME: path.join(dir, "cms.db"),
    DB_CONNECTION_STRING: "", DATABASE_URL: "", DB_SSL: "false", DB_POOL__MIN: "1", DB_POOL__MAX: "1",
    ADMIN_EMAIL: "fixture@example.com", ADMIN_PASSWORD: randomBytes(24).toString("base64url") + "a1!",
    CMS_ENV_FILE: path.join(dir, ".env"), PUBLIC_URL: url, DIRECTUS_URL: url,
    STORAGE_LOCATIONS: "local", STORAGE_LOCAL_DRIVER: "local", STORAGE_LOCAL_ROOT: path.join(dir, "uploads"),
    EXTENSIONS_PATH: path.join(dir, "extensions"), TELEMETRY: "false", UPDATE_CHECK: "false",
    WEBSOCKETS_ENABLED: "false", LOG_LEVEL: "error"
  };
  let child, token;
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) {
      const closed = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      await closed;
      clearTimeout(timer);
    }
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.writeFile(env.CMS_ENV_FILE, "");
  await fs.mkdir(env.EXTENSIONS_PATH);
  await fs.mkdir(env.STORAGE_LOCAL_ROOT);
  const cli = path.join(root, "node_modules/directus/cli.js");
  const options = { cwd: dir, env, timeout: 120000, maxBuffer: 8 * 1024 * 1024 };
  await execute(process.execPath, ["--no-node-snapshot", cli, "bootstrap"], options);
  child = spawn(process.execPath, ["--no-node-snapshot", cli, "start"], { cwd: dir, env, stdio: "ignore" });
  async function request(route, method = "GET", body) {
    const response = await fetch(url + route, {
      method, redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
      body: JSON.stringify(body)
    });
    if (response.status === 204) return;
    const data = await response.json();
    if (!response.ok) throw Error(method + " " + route + " " + response.status + " " + data.errors?.[0]?.extensions?.code);
    return data.data;
  }
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw Error("Directus exited before startup");
    try {
      token = (await request("/auth/login", "POST", { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })).access_token;
      break;
    } catch (error) {
      if (i === 199) throw error;
      await delay(250);
    }
  }
  const upgrade = () => execute(process.execPath, [setup, "--upgrade-only"], options);
  const checkVideo = () => execute(process.execPath, [setup, "--check-video-versions"], options);
  const noSecrets = result => {
    for (const value of [token, env.ADMIN_EMAIL, env.ADMIN_PASSWORD, env.SECRET]) {
      assert.equal((result.stdout + result.stderr).includes(value), false, "credential in schema output");
    }
  };
  return { dir, env, url, request, upgrade, checkVideo, noSecrets };
}

async function managerForFixture({ dir, env, url }) {
  const dashboard = path.join(root, "scripts/manager-dashboard.cjs");
  const requireScript = createRequire(dashboard);
  const context = vm.createContext({
    require: name => name === "./directus-db-utils.cjs" ? { loadDirectusEnv: () => ({ ...env }) } : requireScript(name),
    __dirname: path.join(dir, "scripts"), module: { exports: {} },
    process: { platform: "win32", execPath: process.execPath, pid: process.pid, env }, console, Buffer, URL, AbortSignal, setTimeout, clearTimeout,
    fetch: (target, options) => {
      assert.equal(new URL(target).origin, url);
      return fetch(target, options);
    }
  });
  vm.runInContext(await fs.readFile(dashboard, "utf8"), context);
  context.module.exports.serviceMap.get("cms").healthUrl = url + "/server/health";
  // The health account has its own long-lived session. Isolate the short-lived
  // administrator login while exercising the real policy and logout endpoints.
  context.getProcessServiceStatus = async () => ({ running: true, healthy: true });
  return context;
}

const relation = "/relations/external_projects/cover_image";
test("wrong relation target keeps the original POST failure", async t => {
  const fixture = await directusFixture(t);
  const { request, upgrade, noSecrets } = fixture;
  await request("/collections", "POST", { collection: "external_projects", schema: {}, meta: {} });
  await request("/fields/external_projects", "POST", { field: "cover_image", type: "uuid",
    meta: { interface: "file-image", special: ["file"] }, schema: { is_nullable: true } });
  await request("/relations", "POST", { collection: "external_projects", field: "cover_image",
    related_collection: "directus_users", schema: { on_delete: "SET NULL" } });
  await assert.rejects(upgrade(), error => {
    noSecrets(error);
    assert.equal(error.code, 1);
    assert.match(error.stderr, /POST \/relations failed: 400 INVALID_PAYLOAD:/);
    return true;
  });
  assert.equal((await request(relation)).related_collection, "directus_users");
  // Run the actual Manager child as well. Node resolves the linked entry
  // relative to its real script directory, while logs stay in the fixture.
  await fs.mkdir(path.join(fixture.dir, "scripts"));
  await fs.symlink(setup, path.join(fixture.dir, "scripts/setup-directus-schema.cjs"));
  const context = await managerForFixture(fixture);
  await assert.rejects(context.upgradeCmsSchema(fixture.env, { to: "a".repeat(40) }), /Schema log/);
  const logs = await context.readServiceLogs("schema");
  noSecrets(logs);
  assert.match(logs.stderr, /POST \/relations failed: 400 INVALID_PAYLOAD:/);
});

test("repeated upgrade preserves existing content, validation and presets", async t => {
  const { request, upgrade, checkVideo, noSecrets, dir } = await directusFixture(t);
  await assert.rejects(checkVideo());
  noSecrets(await upgrade());
  noSecrets(await checkVideo());
  const video = await request("/items/video_projects", "POST", { title: "Release fixture", slug: "release-fixture", masters: [
    { label: "Previous", type: "sdr", is_default: true, hls_url: "/media/old.m3u8", status: "ready", verification_status: "ready" }] });
  const api = require("../apps/api/test/helpers/imf-server.cjs").loadServer(dir);
  api.directusLogin = async () => "fixture";
  api.directusRequest = async (route, _token, options) => ({ data: await request(route, options?.method, options?.body) });
  const metadata = api.normalizeUpload({ title: video.title, slug: video.slug, masterType: "sdr", label: "New version", isDefault: "true" });
  const saved = await api.createOrUpdateDirectusRecords(metadata, path.join(dir, "take.mp4"), path.join(dir, "master.m3u8"),
    {}, {}, {}, { project: video, outputContract: {}, sourceContract: {}, sourceHash: "f".repeat(64) });
  const masters = await request("/items/video_masters?filter[project_id][_eq]=" + video.id);
  assert.equal(masters.length, 2);
  assert.deepEqual(masters.filter(row => row.is_default).map(row => row.id), [saved.master.id]);
  assert.equal((await request(relation)).related_collection, "directus_files");
  const project = await request("/items/external_projects", "POST",
    { title: "Fixture", url: "https://example.invalid", open_mode: "iframe" });
  const validation = { accent_color: { _neq: "#ff0011" } };
  await request("/fields/site_settings/accent_color", "PATCH", { meta: { validation } });
  const settings = await request("/settings?fields=storage_asset_presets");
  await request("/settings", "PATCH", { storage_asset_presets: [...settings.storage_asset_presets,
    { key: "custom-fixture", width: 120, height: 120, fit: "cover", quality: 60 }] });
  for (let i = 0; i < 2; i++) noSecrets(await upgrade());
  assert.equal((await request("/items/external_projects/" + project.id)).title, "Fixture");
  assert.deepEqual((await request("/fields/site_settings/accent_color")).meta.validation, validation);
  assert.ok((await request("/settings?fields=storage_asset_presets")).storage_asset_presets.some(item => item.key === "custom-fixture"));
});

test("Manager preflight releases real Directus sessions on policy acceptance and rejection", async t => {
  const { dir, env, url, request } = await directusFixture(t);
  const user = "limited@example.com";
  await request("/users", "POST", { email: user, password: env.ADMIN_PASSWORD, status: "active" });
  const database = await openDirectusDatabase(env);
  const count = async () => (await database.get("SELECT count(*) AS total FROM directus_sessions")).total;
  const context = await managerForFixture({ dir, env, url });
  try {
    const baseline = await count();
    await context.preflightLocalSchema();
    assert.equal(await count(), baseline);
    env.ADMIN_EMAIL = user;
    await assert.rejects(context.preflightLocalSchema(), /admin_access|policies\/me\/globals/);
    assert.equal(await count(), baseline);
  } finally {
    await database.close();
  }
});
