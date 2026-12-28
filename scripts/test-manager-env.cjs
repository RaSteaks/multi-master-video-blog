const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseEnv } = require("node:util");
const { createConfigTransfer } = require("./manager-config.cjs");
const { parseEnvFile, rewriteEnv, diffEnv, localHistory } = require("./manager-env-store.cjs");
const { catalog, convertUnits, validate, impact } = require("./manager-env-schema.cjs");
const { createEnvFiles, privileged } = require("./manager-env-files.cjs");
const { createEnvManager, mediaActivity } = require("./manager-env.cjs");
const { startAuthFixture } = require("../tests/helpers/manager-auth-fixture.cjs");

test("edits retain CRLF, whitespace, export, inline notes, quotes, order and final newline state", () => {
  const original = "# heading\r\n\r\n export SITE_TITLE = 'a # b'   # keep\r\nPORT=8055\nEMPTY=\r\nLAST=end";
  const parsed = parseEnvFile(original);
  assert.equal(rewriteEnv(parsed, {}), original);
  assert.equal(rewriteEnv(parsed, { SITE_TITLE: "a # b" }), original);
  const updated = rewriteEnv(parsed, { SITE_TITLE: "new title", PORT: null, EXTRA: "text # 2" });
  assert.equal(updated, "# heading\r\n\r\n export SITE_TITLE = 'new title'   # keep\r\nEMPTY=\r\nLAST=end\r\nEXTRA=\"text # 2\"\r\n");
  assert.equal(parseEnv(updated).SITE_TITLE, "new title");
  assert.deepEqual(diffEnv(parsed.values, parseEnvFile(updated).values, key => key === "EXTRA"), [
    { key: "SITE_TITLE", kind: "changed", from: "a # b", to: "new title" },
    { key: "PORT", kind: "removed", from: "8055", to: undefined },
    { key: "EXTRA", kind: "added", masked: "••• (changed)" }
  ]);
  const windows = "D:\\new folder\\files";
  assert.equal(parseEnv(rewriteEnv(parsed, { DIR: windows })).DIR, windows);
  const native = parseEnvFile('PASSWORD="a\\\"b#c"\n', true);
  assert.equal(native.values.get("PASSWORD"), 'a"b#c');
  assert.equal(parseEnvFile(rewriteEnv(native, { PASSWORD: 'c"d\\a' }), true).values.get("PASSWORD"), 'c"d\\a');
});

test("ambiguous input, duplicates and line injection never get silently rewritten", () => {
  const duplicate = parseEnvFile("NAME=1\nexport NAME=2\n");
  assert.deepEqual(duplicate.duplicates, ["NAME"]);
  assert.throws(() => rewriteEnv(duplicate, { NAME: "3" }), { statusCode: 400 });
  for (const invalid of ["BROKEN", "SECRET=\"unterminated\nPASSWORD=secret", "A=a\0", "#".repeat(1048577)]) {
    assert.throws(() => parseEnvFile(invalid), { statusCode: 400 });
  }
  assert.throws(() => rewriteEnv(parseEnvFile(""), { NAME: "x\nINJECT=1" }), { statusCode: 400 });
  for (const content of ["CUSTOM=\x60hidden\nHOST=private\x60\n", "A= \nHOST=private\n", "A=\ud800"]) {
    assert.throws(() => parseEnvFile(content), { statusCode: 400 });
  }
  assert.throws(() => parseEnvFile("export HOST=local", true), { statusCode: 400 });
  // systemd < 254 treats the line after a comment ending in a backslash as a comment.
  for (const comment of ["# note \\\nHOST=hidden\n", " ; note\\\r\nHOST=hidden\r\n"]) {
    assert.throws(() => parseEnvFile(comment, true), { statusCode: 400 });
  }
  assert.equal(parseEnvFile("# note \\\nHOST=local\n").values.get("HOST"), "local");
  assert.throws(() => parseEnvFile("STORAGE_OSS_SECRET=abc#ignored", true, "cms"), { statusCode: 400 });
  const empty = rewriteEnv(parseEnvFile("A = text\nHOST=local\n"), { A: "" });
  assert.deepEqual(parseEnv(empty), { A: "", HOST: "local" });
  const root = parseEnvFile("MANAGER_AUTH_PASSWORD=one#two\n", false, "manager");
  assert.equal(root.values.get("MANAGER_AUTH_PASSWORD"), "one#two");
  assert.equal(rewriteEnv(root, { MANAGER_AUTH_PASSWORD: "replacement" }), "MANAGER_AUTH_PASSWORD=replacement\n");
});

test("shared native settings survive Node parsing and local Next keeps literal dollars and backslashes", async t => {
  const { root } = await fixture(t);
  const cms = parseEnvFile("STORAGE_OSS_SECRET=old\r\n", true, "cms");
  for (const value of ['a#"b=$c\\new\\end', "a'b = c#d", "\\$", "a\\b\\"]) {
    const updated = rewriteEnv(cms, { STORAGE_OSS_SECRET: value });
    assert.equal(parseEnv(updated).STORAGE_OSS_SECRET, value);
    assert.equal(parseEnvFile(updated, true, "cms").values.get("STORAGE_OSS_SECRET"), value);
  }
  const value = "price=$BUDGET # \\reports\\new";
  const web = rewriteEnv(parseEnvFile("", false, "web"), { SITE_TITLE: value });
  await fs.writeFile(path.join(root, ".env.local"), web);
  const next = require.resolve("next/dist/bin/next", { paths: [path.resolve(__dirname, "../apps/web")] });
  const actual = execFileSync(process.execPath, ["-e", [
    'const loader = require("node:module").createRequire(process.argv[1])("@next/env");',
    'process.stdout.write(loader.loadEnvConfig(process.cwd(), true).combinedEnv.SITE_TITLE);'
  ].join("\n"), next], { cwd: root, env: { BUDGET: "unexpected" }, encoding: "utf8" });
  assert.equal(actual, value);
  assert.equal(parseEnvFile(web, false, "web").values.get("SITE_TITLE"), value);
});

test("the catalogue covers deployed examples, base units, profile ranges and activation dependencies", async () => {
  for (const [file, example] of [["api", "api"], ["cms", "cms"], ["web", "web"], ["resources", "profiles/low-2gb"]]) {
    const text = await fs.readFile(path.join(__dirname, "../deployment/linux/" + example + ".env.example"), "utf8");
    for (const key of parseEnvFile(text).values.keys()) assert.ok(catalog[file].some(item => item.key === key), key);
  }
  const field = key => catalog.api.find(item => item.key === key);
  assert.equal(convertUnits(8, field("VIDEO_UPLOAD_MAX_BYTES").units.GiB), "8589934592");
  assert.equal(convertUnits(1.5, field("MAX_UPLOAD_BYTES").units.MiB), "1572864");
  assert.equal(convertUnits(2, field("UPLOAD_REQUEST_TIMEOUT_MS").units.min), "120000");
  assert.equal(convertUnits(7200, field("VIDEO_UPLOAD_TTL_HOURS").units.s), "2");
  assert.equal(convertUnits("1.001", 1000), "1001");
  const oneByte = convertUnits("1", field("MAX_UPLOAD_BYTES").units.GiB, true);
  assert.equal(convertUnits(oneByte, field("MAX_UPLOAD_BYTES").units.GiB), "1");
  assert.throws(() => convertUnits("1", 60, true));
  for (const value of ["0x10", "1e3", "1.00000000000000000001", "9007199254740992"]) {
    assert.throws(() => convertUnits(value, 1));
  }
  assert.throws(() => convertUnits(1, field("VIDEO_UPLOAD_TTL_HOURS").units.min));
  validate("api", new Map([["FFMPEG_THREADS", "0"]]), ["FFMPEG_THREADS"]);
  validate("api", new Map([["VIDEO_WORKER_ORIGINS", "https://gpu.example.com,http://127.0.0.1:8061"]]), ["VIDEO_WORKER_ORIGINS"]);
  validate("api", new Map([["VIDEO_WORKER_DIRECT_ORIGINS", "http://127.0.0.1:18061=https://gpu.example.com"]]), ["VIDEO_WORKER_DIRECT_ORIGINS"]);
  validate("api", new Map([["MEDIA_PROCESS_MAX_PENDING", "0"]]), ["MEDIA_PROCESS_MAX_PENDING"]);
  assert.throws(() => validate("manager", new Map([["MANAGER_HOST", ""]]), ["MANAGER_HOST"]), { statusCode: 400 });
  validate("manager", new Map(), ["MANAGER_HOST"]);
  for (const [key, value] of [["FFMPEG_THREADS", "-1"], ["PORT", "65536"], ["TRUST_PROXY", "yes"],
    ["VIDEO_UPLOAD_MAX_BYTES", "3.5"], ["VIDEO_UPLOAD_MAX_BYTES", "1.00000000000000000001"],
    ["RESOURCE_PROFILE", "huge"], ["UPLOAD_API_TOKEN", "short"],
    ["VIDEO_WORKER_ORIGINS", "http://gpu.example.com"], ["VIDEO_WORKER_ORIGINS", "https://first:secret@gpu.example.com"],
    ["VIDEO_WORKER_DIRECT_ORIGINS", "http://127.0.0.1:8061=http://not-secure.example"],
    ["VIDEO_WORKER_DIRECT_ORIGINS", "https://host.example=https://user:password@host.example"],
    ["VIDEO_WORKER_DIRECT_ORIGINS", "https://host.example,https://host.example:443=https://other.example"],
    ["VIDEO_WORKER_ORIGINS", "https://gpu.example.com/path"], ["VIDEO_REMOTE_CONCURRENCY", "0"],
    ["VIDEO_NAS_ROOT", "../nas"], ["DIRECTUS_URL", "javascript:alert(1)"]]) {
    assert.throws(() => validate("api", new Map([[key, value]]), [key]), { statusCode: 400 });
  }
  assert.throws(() => validate("cms", new Map([["DB_POOL__MIN", "7"], ["DB_POOL__MAX", "4"]]), ["DB_POOL__MIN"]), /DB_POOL__MIN/);
  assert.throws(() => validate("cms", new Map([["DB_CLIENT", "sqlite3"]]), ["DB_CLIENT"]), /DB_FILENAME/);
  assert.throws(() => validate("cms", new Map([["DB_CLIENT", "pg"]]), ["DB_CLIENT"]), /DB_HOST/);
  validate("cms", new Map([["DB_CLIENT", "pg"], ["DB_CONNECTION_STRING", "postgres://fixture"]]), ["DB_CLIENT"]);
  validate("cms", new Map([["DB_CLIENT", "sqlite3"], ["DB_FILENAME", "./test.db"]]), ["DB_CLIENT"]);
  assert.throws(() => validate("cms", new Map([["STORAGE_LOCATIONS", "oss,local"]]), ["STORAGE_LOCATIONS"]), /OSS/);
  assert.deepEqual(impact("api", ["MEDIA_ROOT"]), { services: ["api"], rebuild: false });
  assert.deepEqual(impact("cms", ["STORAGE_OSS_KEY"]).services, ["cms", "api"]);
  assert.deepEqual(impact("cms", ["DB_PASSWORD"]).services, ["cms"]);
  assert.deepEqual(impact("resources", ["FFMPEG_THREADS"], ["cms", "api", "web"]).services, ["cms", "api", "web"]);
  for (const key of ["NEXT_PUBLIC_CUSTOM", "API_INTERNAL_URL", "SITE_TITLE", "NEXT_ALLOWED_DEV_ORIGINS", "NEXT_DIST_DIR"]) {
    assert.equal(impact("web", [key]).rebuild, true);
    assert.equal(impact("resources", [key]).rebuild, true);
    assert.equal(impact("resources", [key], ["api"]).rebuild, false);
  }
  assert.equal(impact("web", ["REVALIDATE_SECRET"]).rebuild, false);
});

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "env-center-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "apps/api"), { recursive: true });
  const filename = path.join(root, "apps/api/.env");
  const config = createConfigTransfer(root, path.join(root, "native"));
  const files = createEnvFiles({ root, config, platform: "darwin", processEnv: {}, container: false, ...options });
  const manager = createEnvManager({ files, processEnv: {}, activity: async () => null, ...options });
  return { root, filename, files, manager };
}

test("worker tool suggestions use absolute API paths or executable commands on the Manager PATH", async t => {
  const processEnv = {};
  const { root, filename, manager } = await fixture(t, { processEnv });
  const dir = path.join(root, "media tools");
  await fs.mkdir(dir);
  const ffmpeg = path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  const ffprobe = path.join(dir, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  await fs.writeFile(ffmpeg, "", { mode: 0o700 });
  await fs.mkdir(ffprobe);
  processEnv.PATH = ["relative", path.join(root, "missing"), dir].join(path.delimiter);
  await fs.writeFile(filename, "FFMPEG_PATH=ffmpeg\nFFPROBE_PATH=ffprobe\n");
  assert.deepEqual(await manager.workerToolPaths(), { FFMPEG_PATH: ffmpeg });
  await fs.rmdir(ffprobe);
  await fs.writeFile(ffprobe, "", { mode: 0o700 });
  assert.deepEqual(await manager.workerToolPaths(), { FFMPEG_PATH: ffmpeg, FFPROBE_PATH: ffprobe });
  processEnv.PATH = "";
  assert.deepEqual(await manager.workerToolPaths(), {});
  await fs.writeFile(filename, "FFMPEG_PATH=./tools/ffmpeg\nFFPROBE_PATH=" + ffprobe + "\n");
  assert.deepEqual(await manager.workerToolPaths(), { FFPROBE_PATH: ffprobe });
  processEnv.FFPROBE_PATH = "inherited";
  await fs.writeFile(filename, "FFMPEG_PATH=/private/ffmpeg?key=hidden\nFFPROBE_PATH=" + ffprobe + "\n");
  assert.deepEqual(await manager.workerToolPaths(), {});
});

test("local worker discovery prefers an executable pair without reading API configuration", async t => {
  const processEnv = {};
  const { root, manager } = await fixture(t, { processEnv, platform: process.platform, files: {
    open() { assert.fail("local discovery must not open environment files"); }
  } });
  const first = path.join(root, "incomplete");
  const second = path.join(root, "media tools");
  const windows = process.platform === "win32";
  const ffmpeg = windows ? "ffmpeg.exe" : "ffmpeg";
  const ffprobe = windows ? "ffprobe.exe" : "ffprobe";
  await fs.mkdir(first);
  await fs.mkdir(second);
  await fs.writeFile(path.join(first, ffmpeg), "", { mode: 0o700 });
  await fs.mkdir(path.join(first, ffprobe));
  await fs.writeFile(path.join(second, ffmpeg), "", { mode: 0o700 });
  await fs.writeFile(path.join(second, ffprobe), "", { mode: 0o700 });
  processEnv.PATH = ["relative", first, windows ? '"' + second + '"' : second].join(path.delimiter);
  assert.deepEqual(await manager.workerToolPaths({ local: true }), {
    FFMPEG_PATH: path.join(second, ffmpeg), FFPROBE_PATH: path.join(second, ffprobe)
  });
});

test("worker settings validate TLS and paths, hide credentials and preserve the previous file on failure", async t => {
  let busy = true;
  const restarts = [];
  const { root, manager } = await fixture(t, {
    workerIdle: async () => {
      if (busy) throw Object.assign(new Error("worker busy"), { statusCode: 409 });
      return null;
    },
    restart: async id => { restarts.push(id); throw new Error("isolated failure"); }
  });
  const filename = path.join(root, "deployment/video-worker/worker.env");
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const initial = await manager.view("worker");
  const changes = { VIDEO_WORKER_TOKEN: "x".repeat(48), FFMPEG_PATH: path.join(root, "ffmpeg"),
    FFPROBE_PATH: path.join(root, "ffprobe"), VIDEO_WORKER_ROOT: path.join(root, "working files") };
  const payload = { file: "worker", changes, etag: initial.etag, apply: true };
  for (const bad of [
    { VIDEO_WORKER_SSH_TARGET: "-Fconfig" }, { VIDEO_WORKER_SSH_PORT: "80" },
    { VIDEO_WORKER_SSH_TARGET: "worker@example.org", VIDEO_WORKER_HOST: "localhost" },
    { VIDEO_WORKER_TOKEN: "bad" }, { VIDEO_WORKER_PORT: "8060" }, { VIDEO_WORKER_CONCURRENCY: "0" },
    { VIDEO_WORKER_ROOT: "../folder" }, { VIDEO_WORKER_HOST: "192.0.2.51" }, { VIDEO_WORKER_TLS_CERT: path.join(root, "tls.pem") }
  ]) await assert.rejects(manager.prepare({ ...payload, changes: { ...changes, ...bad } }), { statusCode: 400 });
  const plan = await manager.prepare(payload);
  assert.deepEqual(plan.preview.services, ["worker"]);
  assert.ok(!JSON.stringify(plan.preview).includes(changes.VIDEO_WORKER_TOKEN));
  await assert.rejects(manager.prepare(payload, true), /worker busy/);
  await assert.rejects(fs.access(filename), { code: "ENOENT" });
  busy = false;
  await assert.rejects((await manager.prepare(payload, true)).commit(), /还原旧配置/);
  assert.deepEqual(restarts, ["worker"]);
  await assert.rejects(fs.access(filename), { code: "ENOENT" });
  await (await manager.prepare({ ...payload, apply: false }, true)).commit();
  const view = await manager.view("worker");
  assert.equal(view.fields.find(item => item.key === "VIDEO_WORKER_TOKEN").secret.set, true);
  assert.ok(!JSON.stringify(view).includes(changes.VIDEO_WORKER_TOKEN));
  assert.equal(parseEnv(await fs.readFile(filename, "utf8")).VIDEO_WORKER_ROOT, changes.VIDEO_WORKER_ROOT);
});

test("switching worker volumes protects active and stopped direct inboxes but permits same-root configuration", async t => {
  let live;
  const { root, manager } = await fixture(t, { workerIdle: async () => live, restart: async () => {} });
  const old = path.join(root, "old");
  const inbox = path.join(old, "direct", require("node:crypto").randomUUID());
  await fs.mkdir(path.join(root, "deployment/video-worker"), { recursive: true });
  const changes = { VIDEO_WORKER_TOKEN: "x".repeat(48), FFMPEG_PATH: path.join(root, "ffmpeg"),
    FFPROBE_PATH: path.join(root, "ffprobe"), VIDEO_WORKER_ROOT: old };
  const prepare = async (values, apply = false) => manager.prepare({ file: "worker", changes: values,
    etag: (await manager.view("worker")).etag, apply }, true);
  await (await prepare(changes)).commit();
  const move = { VIDEO_WORKER_ROOT: path.join(root, "new") };
  live = { active: 0, tasks: [{ direct: true, state: "sealed" }] };
  await assert.rejects(prepare(move, true), /直收任务/);
  await (await prepare({ FFMPEG_THREADS: "2" }, true)).commit();
  live = null;
  await fs.mkdir(inbox, { recursive: true });
  await assert.rejects(prepare(move), /直收任务/);
  await assert.rejects(prepare(move, true), /直收任务/);
  await fs.rmdir(inbox);
  const job = path.join(old, "jobs", require("node:crypto").randomUUID());
  await fs.mkdir(job, { recursive: true });
  await fs.writeFile(path.join(job, "relay.json"), "{}");
  await assert.rejects(prepare(move), /中转任务/);
  await fs.unlink(path.join(job, "relay.json"));
  await (await prepare(move, true)).commit();
  assert.equal((await manager.view("worker")).fields.find(field => field.key === "VIDEO_WORKER_ROOT").value, move.VIDEO_WORKER_ROOT);
});

test("a primary spool move preserves an interrupted upload, the worker registry and pending outboxes", async t => {
  const { manager, root, filename } = await fixture(t, { platform: "win32", restart: async () => {},
    activity: async () => null, apiStopped: async () => true });
  const source = path.join(root, "old", "uploads"), target = path.join(root, "new", "uploads");
  const id = require("node:crypto").randomUUID();
  const workerId = require("node:crypto").randomUUID();
  const sessionDir = path.join(source, id);
  await fs.mkdir(sessionDir, { recursive: true });
  await fs.writeFile(filename, "VIDEO_UPLOAD_ROOT=" + source + "\n");
  const registry = { defaultId: workerId, servers: [{ id: workerId, name: "Worker", origin: "http://127.0.0.1:8061", token: "a".repeat(40) }] };
  await fs.writeFile(path.join(source, "processing-servers.json"), JSON.stringify(registry));
  await fs.writeFile(path.join(sessionDir, "session.json"), JSON.stringify({ id, state: "receiving", phase: "uploading",
    expiresAt: Date.now() + 3600000, total: 8, fields: { processingServerId: workerId }, files: [{ name: "take.mp4", size: 8, offset: 4, chunks: [] }] }));
  await fs.writeFile(path.join(sessionDir, "0.bin"), "take");
  const outbox = path.join(source, "../video-oss");
  await fs.mkdir(outbox);
  await fs.writeFile(path.join(outbox, id + ".json"), "[]");
  const change = async (apply = true) => manager.prepare({ file: "api", changes: { VIDEO_UPLOAD_ROOT: target },
    etag: (await manager.view("api")).etag, apply }, true);
  for (const apply of [false, true]) await assert.rejects(change(apply), { statusCode: 409 });
  const backupRoot = path.join(root, "backup");
  await fs.mkdir(path.join(backupRoot, "apps/api"), { recursive: true });
  await fs.writeFile(path.join(backupRoot, "apps/api/.env"), "VIDEO_UPLOAD_ROOT=" + target + "\n");
  const backup = await createConfigTransfer(backupRoot).exportConfig("spool fixture password");
  const restore = () => createConfigTransfer(root).importConfig("spool fixture password", backup, manager.checkImportedSpool);
  await assert.rejects(restore(), { statusCode: 409 });
  assert.equal(parseEnv(await fs.readFile(filename, "utf8")).VIDEO_UPLOAD_ROOT, source);
  await fs.cp(source, target, { recursive: true });
  await assert.rejects(change(), { statusCode: 409 });
  await fs.cp(outbox, path.join(target, "../video-oss"), { recursive: true });
  await fs.writeFile(path.join(target, id, "0.bin"), "oops");
  await assert.rejects(change(), { statusCode: 409 });
  await fs.writeFile(path.join(target, id, "0.bin"), "take");
  const unlock = await require("../apps/api/src/video-spool.cjs").lockSpool(source, "fixture");
  const installedCheck = () => JSON.parse(execFileSync(process.execPath, [path.join(__dirname, "verify-upload-spool.cjs"), "api"],
    { input: JSON.stringify({ previous: source, next: target }), encoding: "utf8" }));
  try {
    await assert.rejects(change(), /停止/);
    assert.deepEqual(installedCheck(), { ok: false, reason: "busy" });
  } finally { await unlock(); }
  assert.deepEqual(installedCheck(), { ok: true, moved: true });
  const native = createEnvFiles({ root, helper: (slot, input, command) => {
    assert.deepEqual(command, ["/usr/bin/sudo", "-n", "-u", "video-blog", "--", "/usr/local/libexec/video-blog-verify-upload-spool"]);
    return privileged(slot, input, [process.execPath, path.join(__dirname, "verify-upload-spool.cjs")]);
  } });
  assert.equal(await native.verifyNativeSpool(source, target), true);
  await assert.rejects(native.verifyNativeSpool(source, path.join(root, "empty")), { statusCode: 409 });
  await (await change()).commit();
  const selected = parseEnv(await fs.readFile(filename, "utf8")).VIDEO_UPLOAD_ROOT;
  const workers = require("../apps/api/src/video-workers.cjs").createVideoWorkers({ env: { VIDEO_WORKER_ORIGINS: registry.servers[0].origin }, root: selected });
  await workers.init();
  assert.equal(workers.list().defaultId, workerId);
  const uploads = require("../apps/api/src/video-upload-store.cjs").createVideoUploadStore({ root: selected, mediaRoot: path.join(root, "media"), canProcess: () => false });
  await uploads.init();
  try { assert.equal(uploads.status(id).files[0].offset, 4); } finally { await uploads.close(); }
});

test("only fixed regular files can be edited, including when the target changes after preview", async t => {
  const { root, filename, manager } = await fixture(t);
  for (const file of ["../.env", "/etc/passwd", "__proto__", "constructor", "systemd/other.env", ["api"]]) {
    await assert.rejects(manager.view(file), { statusCode: 400 });
  }
  const version = await manager.view("api");
  const payload = { file: "api", etag: version.etag, changes: { MAX_UPLOAD_BYTES: "2048" } };
  const prepared = await manager.prepare(payload, true);
  await fs.writeFile(filename, "MAX_UPLOAD_BYTES=512\n");
  await assert.rejects(prepared.commit(), { statusCode: 409 });
  await assert.rejects(manager.prepare(payload, true), { statusCode: 409 });
  assert.equal(await fs.readFile(filename, "utf8"), "MAX_UPLOAD_BYTES=512\n");
  await fs.symlink(filename, path.join(root, ".env"));
  assert.ok((await manager.view("manager")).source.blocked);
  await fs.symlink(path.dirname(filename), path.join(root, "apps/web"), "dir");
  assert.ok((await manager.view("web")).source.blocked);
  await fs.symlink(path.dirname(filename), path.join(root, ".manager-env-history"), "dir");
  const plan = await manager.prepare({ ...payload, etag: (await manager.view("api")).etag }, true);
  await assert.rejects(plan.commit(), { statusCode: 409 });
  assert.deepEqual(await fs.readdir(path.dirname(filename)), [".env"]);
});

test("Linux checkout units read service files relative to Manager and apply API changes to the same file", async t => {
  const unit = { LoadState: "loaded", User: "admin", EnvironmentFiles: "" };
  const restarted = [];
  const { root, filename, manager } = await fixture(t, {
    platform: "linux", readUnit: async () => unit,
    helper: async () => assert.fail("project files must not use the privileged writer"),
    activity: async token => {
      assert.equal(token, "fixture-secret");
      return { active: 0, pending: 0, writes: 0 };
    },
    restart: async service => restarted.push(service)
  });
  unit.WorkingDirectory = root;
  await fs.writeFile(path.join(root, ".env"), "MANAGER_PORT=8071\n");
  await fs.writeFile(filename, "export PORT=8060\nUPLOAD_API_TOKEN=fixture-secret\n");
  await fs.mkdir(path.join(root, "apps/cms/directus"), { recursive: true });
  await fs.writeFile(path.join(root, "apps/cms/directus/.env"), "PORT=8055\n");
  await fs.mkdir(path.join(root, "apps/web"));
  await fs.writeFile(path.join(root, "apps/web/.env"), "SITE_TITLE=base\n");
  assert.equal((await manager.view("manager")).source.path, ".env");
  assert.equal((await manager.view("cms")).source.path, "apps/cms/directus/.env");
  assert.equal((await manager.view("web")).source.path, "apps/web/.env");
  await fs.writeFile(path.join(root, "apps/web/.env.local"), "SITE_TITLE=local\n");
  assert.equal((await manager.view("web")).source.path, "apps/web/.env.local");
  unit.WorkingDirectory = path.dirname(filename);
  const api = await manager.view("api");
  assert.equal(api.source.path, "apps/api/.env");
  assert.equal(api.source.blocked, undefined);
  assert.equal(api.fields.find(field => field.key === "PORT").value, "8060");
  assert.doesNotMatch(JSON.stringify(api), /fixture-secret/);
  const payload = { file: "api", etag: api.etag, apply: true, changes: { VIDEO_WORKER_ORIGINS: "https://worker.example:8443" } };
  await (await manager.prepare(payload, true)).commit();
  assert.deepEqual(restarted, ["api"]);
  assert.equal(parseEnv(await fs.readFile(filename, "utf8")).VIDEO_WORKER_ORIGINS, payload.changes.VIDEO_WORKER_ORIGINS);
  assert.equal(await fs.readFile(path.join(root, ".env"), "utf8"), "MANAGER_PORT=8071\n");
  assert.equal((await manager.history("api")).length, 1);
});

test("Linux project paths respect explicit unit files, overrides, linked files and unconfirmed checkouts", async t => {
  const unit = { LoadState: "loaded", User: "admin" };
  const { root, filename, manager } = await fixture(t, {
    platform: "linux", readUnit: async () => unit,
    helper: async () => assert.fail("do not invoke the external writer")
  });
  unit.WorkingDirectory = root;
  unit.EnvironmentFiles = filename + " (ignore_errors=no)";
  await fs.writeFile(filename, "PORT=8069\n");
  const view = await manager.view("api");
  assert.equal(view.source.path, "apps/api/.env");
  assert.equal(view.source.blocked, undefined);
  unit.EnvironmentFiles += " /custom/override.env (ignore_errors=no)";
  assert.ok((await manager.view("api")).source.blocked);
  const edit = { file: "api", etag: view.etag, changes: { PORT: "8071" } };
  await assert.rejects(manager.prepare(edit, true), { statusCode: 409 });
  unit.EnvironmentFiles = "";
  await assert.rejects(manager.prepare(edit, true), { statusCode: 409 });
  unit.WorkingDirectory = path.dirname(root);
  const other = await manager.view("api");
  assert.match(other.raw, /PORT=8069/);
  assert.ok(other.source.blocked);
  await assert.rejects(manager.prepare({ ...edit, etag: other.etag }, true), { statusCode: 409 });
  unit.WorkingDirectory = root;
  unit.User = "root";
  assert.ok((await manager.view("api")).source.blocked);
  unit.User = "admin";
  await fs.rename(filename, path.join(root, ".env"));
  await fs.symlink(path.join(root, ".env"), filename);
  const linked = await manager.view("api");
  assert.ok(linked.source.blocked);
  assert.equal(linked.raw, "");
});

test("Linux project dotenv respects injected resources and remains inspectable without systemctl", async t => {
  const unit = { LoadState: "loaded", User: "admin", EnvironmentFiles: "/etc/video-blog/resources.env" };
  let unavailable = false;
  const { manager, files, root, filename } = await fixture(t, {
    platform: "linux", readUnit: async () => {
      if (unavailable) throw new Error("systemctl unavailable");
      return unit;
    },
    helper: async file => {
      assert.equal(file, "resources");
      return { content: "FFMPEG_THREADS=3\n" };
    }
  });
  unit.WorkingDirectory = root;
  await fs.writeFile(filename, "FFMPEG_THREADS=2\nPORT=8060\nUPLOAD_API_TOKEN=fixture-secret\n");
  const api = await manager.view("api");
  assert.equal(api.source.path, "apps/api/.env");
  assert.equal(api.fields.find(field => field.key === "FFMPEG_THREADS").inherited, true);
  await assert.rejects(manager.prepare({ file: "api", etag: api.etag, changes: { FFMPEG_THREADS: "5" } }), /覆盖/);
  unavailable = true;
  const view = await manager.view("api");
  assert.ok(view.source.blocked);
  assert.match(view.raw, /PORT=8060/);
  assert.doesNotMatch(JSON.stringify(view), /fixture-secret/);
  assert.equal((await files.open("api")).parsed, undefined);
});

test("Linux worker project settings require the worker launcher flag or explicit EnvironmentFile", async t => {
  const unit = { LoadState: "loaded", User: "admin", ExecStart: "node apps/api/src/server.cjs --video-worker --managed" };
  const { manager, root } = await fixture(t, { platform: "linux", readUnit: async () => unit });
  unit.WorkingDirectory = root;
  await fs.mkdir(path.join(root, "deployment/video-worker"), { recursive: true });
  await fs.writeFile(path.join(root, "deployment/video-worker/worker.env"), "VIDEO_WORKER_PORT=8064\n");
  assert.ok((await manager.view("worker")).source.blocked);
  unit.ExecStart += " --worker-config";
  const worker = await manager.view("worker");
  assert.equal(worker.source.path, "deployment/video-worker/worker.env");
  assert.equal(worker.source.blocked, undefined);
  assert.equal(worker.fields.find(field => field.key === "VIDEO_WORKER_PORT").value, "8064");
});

test("systemd follows the actual ordered files and only the units consuming resources", async t => {
  const units = {
    cms: "/etc/video-blog/resources.env (ignore_errors=no) /etc/video-blog/cms.env (ignore_errors=no)",
    api: "/etc/video-blog/resources.env (ignore_errors=no) /etc/video-blog/api.env (ignore_errors=no)",
    web: "/custom/web.env (ignore_errors=no)"
  };
  const calls = [];
  const { manager } = await fixture(t, {
    platform: "linux",
    readUnit: async unit => ({ LoadState: "loaded", User: "video-blog", EnvironmentFiles: units[unit.split("-")[2].split(".")[0]] }),
    helper: async (name, request) => {
      calls.push([name, request.op]);
      return { content: name === "resources" ? "RESOURCE_PROFILE=low-2gb\n" : "DIRECTUS_PASSWORD=hidden\n" };
    }
  });
  const resources = await manager.view("resources");
  assert.deepEqual(resources.source.consumers, ["cms", "api"]);
  const { preview } = await manager.prepare({ file: "resources", etag: resources.etag, changes: { FFMPEG_THREADS: "2" } });
  assert.deepEqual(preview.services, ["cms", "api"]);
  assert.ok((await manager.view("web")).source.blocked);
  const api = await manager.view("api");
  assert.deepEqual(api.source.unused, ["apps/api/.env"]);
  assert.ok(!JSON.stringify(api).includes("hidden"));
  assert.equal(api.fields.find(field => field.key === "FFMPEG_THREADS").default, 1);
  assert.equal(api.fields.find(field => field.key === "API_HEAP_MIB").default, 256);
  units.api += " /override.env";
  await assert.rejects(manager.prepare({ file: "api", etag: api.etag, changes: { PORT: "8071" } }, true), { statusCode: 409 });
  assert.ok(calls.every(([file, op]) => ["api", "cms", "resources"].includes(file) && op === "read"));
});

test("systemd saves through the helper and rebuilds only the consuming Web service", async t => {
  const contents = { resources: "RESOURCE_PROFILE=low-2gb\n", web: "SITE_TITLE=old\n" };
  const calls = [];
  const { manager } = await fixture(t, {
    platform: "linux",
    readUnit: async name => ({
      LoadState: "loaded", User: "video-blog",
      EnvironmentFiles: "/etc/video-blog/resources.env /etc/video-blog/" + name.split("-")[2].split(".")[0] + ".env"
    }),
    helper: async (name, request) => {
      if (request.op === "read") return { content: contents[name] };
      calls.push([name, request.op]);
      contents[name] = request.content;
      return { ok: true };
    },
    checkBuild: async () => { calls.push("preflight"); return true; },
    restart: async (service, rebuild) => { calls.push([service, rebuild]); }
  });
  const edit = { file: "web", changes: { SITE_TITLE: "new" }, etag: (await manager.view("web")).etag, apply: true };
  contents.resources = "RESOURCE_PROFILE=low-4gb\n";
  await assert.rejects(manager.prepare(edit, true), { statusCode: 409 });
  assert.deepEqual(calls, []);
  const plan = await manager.prepare({ ...edit, etag: (await manager.view("web")).etag }, true);
  await plan.commit();
  assert.equal(contents.web, "SITE_TITLE=new\n");
  assert.deepEqual(calls, ["preflight", ["web", "write"], ["web", true]]);
});

test("a root Web build blocks both input files and shared defaults cannot expose hidden values", async t => {
  let user = "root";
  const { manager } = await fixture(t, {
    platform: "linux",
    readUnit: async name => ({
      LoadState: "loaded", User: name.includes("web-build") ? user : "video-blog",
      EnvironmentFiles: "/etc/video-blog/resources.env /etc/video-blog/" + name.split("-")[2].split(".")[0] + ".env"
    }),
    helper: async name => ({ content: name === "resources"
      ? "FFMPEG_THREADS=https://account:private-only@host\nCUSTOM=private-only\n"
      : "HOST=localhost # private-only\nASSETS_TRANSFORM_IMAGE_MAX_DIMENSION=57894\nASSETS_TRANSFORM_IMAGE_MAX_OUTPUT_DIMENSION=94213\n" })
  });
  for (const file of ["web", "resources"]) assert.match((await manager.view(file)).source.blocked, /root/);
  user = "video-blog";
  const api = await manager.view("api");
  assert.ok(api.etag);
  assert.doesNotMatch(JSON.stringify(api), /private-only|57894|94213/);
  assert.equal(api.fields.find(field => field.key === "HOST").secret.set, true);
  assert.equal(api.fields.find(field => field.key === "FFMPEG_THREADS").default, 0);
});

test("the helper receives the reviewed history id and uses the fresh backup for rollback", async t => {
  const reviewed = "1234567890123-1234567890abcdef";
  const backup = "1234567890124-abcdef1234567890";
  const writes = [];
  const { manager } = await fixture(t, {
    platform: "linux",
    readUnit: async () => ({ LoadState: "loaded", User: "video-blog", EnvironmentFiles: "/etc/video-blog/api.env" }),
    helper: async (name, request) => {
      if (request.op === "read") return { content: "TRUST_PROXY=false\n" };
      if (request.op === "version") return { content: "TRUST_PROXY=true\nCUSTOM=private-value\n" };
      writes.push(request.id);
      return { ok: true, id: backup };
    },
    activity: async () => ({ active: 0, pending: 0, writes: 0 }),
    restart: async () => { if (writes.length === 1) throw new Error("unhealthy"); }
  });
  const plan = await manager.prepare({ file: "api", etag: (await manager.view("api")).etag, version: reviewed, apply: true }, true);
  assert.doesNotMatch(JSON.stringify(plan.preview), /private-value/);
  await assert.rejects(plan.commit(), /恢复检查通过/);
  assert.deepEqual(writes, [reviewed, backup]);
});

test("the Web build must load the same files in the same order as the runtime", async t => {
  const session = await startAuthFixture({ platform: "linux" });
  t.after(() => session.close());
  const runtime = "/etc/video-blog/resources.env /etc/video-blog/web.env";
  let build = "/etc/video-blog/web.env /etc/video-blog/resources.env";
  session.context.readUnit = async name => ({
    ExecStart: "node scripts/run-service.cjs web", EnvironmentFiles: name.includes("web-build") ? build : runtime
  });
  let checks = 0;
  session.context.checkWebBuildUnit = async () => { checks++; };
  const source = { path: "/etc/video-blog/web.env" };
  await assert.rejects(session.context.checkEnvBuild(source), { statusCode: 409 });
  assert.equal(checks, 0);
  build = runtime;
  assert.equal(await session.context.checkEnvBuild(source), true);
  const root = path.resolve(session.context.__dirname, "..");
  session.context.readUnit = async () => ({ LoadState: "loaded", User: "admin", WorkingDirectory: root,
    ExecStart: "node scripts/run-service.cjs web", EnvironmentFiles: "" });
  assert.equal(await session.context.checkEnvBuild({ project: true, path: "apps/web/.env.local" }), true);
  const calls = [];
  session.context.handleAction = async (service, verb) => calls.push([service, verb]);
  session.context.buildSystemdWeb = async () => calls.push(["web", "build"]);
  await session.context.restartForEnv("web", true);
  assert.deepEqual(calls, [["web", "stop"], ["web", "build"], ["web", "start"]]);
});

test("API admission includes durable queues, refuses incomplete health and never follows redirects", async () => {
  const resources = {
    activeWrites: 0, filmControllers: 0, queue: { active: 0, pending: 0 }, videoQueue: { active: 0, pending: 0 },
    filmQueue: { active: false, pending: 0 }, videoUploads: { active: false, queued: 0 }
  };
  const check = () => mediaActivity("fixture-only", async (url, options) => {
    assert.equal(url, "http://127.0.0.1:8060/health");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer fixture-only");
    return Response.json({ resources });
  });
  assert.deepEqual(await check(), { writes: 0, active: 0, pending: 0 });
  resources.filmQueue.pending = 2;
  resources.videoUploads.queued = 1;
  resources.videoUploads.active = true;
  assert.deepEqual(await check(), { writes: 0, active: 1, pending: 3 });
  delete resources.videoUploads;
  assert.equal(await check(), null);
});

test("work arriving during CMS startup cancels the API restart and only recovers CMS", async t => {
  const original = "STORAGE_LOCAL_ROOT=old\r\n";
  const contents = { cms: original, api: "UPLOAD_API_TOKEN=prior-fixture-token\n" };
  const calls = [];
  let reads = 0;
  const { manager } = await fixture(t, {
    platform: "linux",
    readUnit: async name => ({ LoadState: "loaded", User: "video-blog",
      EnvironmentFiles: "/etc/video-blog/" + name.split("-")[2].split(".")[0] + ".env" }),
    helper: async (name, request) => {
      if (request.op === "read") return { content: contents[name] };
      contents[name] = request.content;
      return { ok: true };
    },
    activity: async token => {
      assert.equal(token, "prior-fixture-token");
      return { writes: reads++, active: 0, pending: 0 };
    },
    restart: async (service, rebuild, values) => calls.push([service, values.get("STORAGE_LOCAL_ROOT")])
  });
  const payload = { file: "cms", etag: (await manager.view("cms")).etag, changes: { STORAGE_LOCAL_ROOT: "new" }, apply: true };
  await assert.rejects((await manager.prepare(payload, true)).commit(), /已取消 API 重启/);
  assert.deepEqual(calls, [["cms", "new"], ["cms", "old"]]);
  assert.equal(contents.cms, original);
});

test("Docker is read-only, macOS only saves and inherited overrides cannot be bypassed", async t => {
  const docker = await fixture(t, { processEnv: { container: "docker" } });
  assert.match((await docker.manager.view("api")).source.blocked, /Docker/);
  await assert.rejects(docker.manager.prepare({ file: "api", etag: "", changes: { PORT: "7000" } }, true), { statusCode: 409 });
  const { manager } = await fixture(t, { processEnv: { DIRECTUS_PASSWORD: "from-process" } });
  const api = await manager.view("api");
  assert.equal(api.source.canApply, false);
  assert.equal(JSON.stringify(api).includes("from-process"), false);
  await assert.rejects(manager.prepare({ file: "api", etag: api.etag, changes: { DIRECTUS_PASSWORD: "x" } }, true), { statusCode: 409 });
  await assert.rejects(manager.prepare({ file: "api", etag: api.etag, changes: { TRUST_PROXY: "true" }, apply: true }, true), { statusCode: 409 });
});

test("local job admission and token verification honor process overrides without disclosing them", async t => {
  const inherited = "fixture-hidden-inherited-token";
  const processEnv = { UPLOAD_API_TOKEN: inherited };
  const { manager, filename } = await fixture(t, {
    platform: "win32", processEnv,
    activity: async token => {
      assert.equal(token, inherited);
      return { active: 0, pending: 0, writes: 0 };
    }
  });
  await fs.writeFile(filename, "UPLOAD_API_TOKEN=old-file-token\n");
  const file = "api";
  const changes = { ARTICLE_API_TOKEN: "fixture-article-replacement" };
  const plan = await manager.prepare({ file, changes, etag: (await manager.view(file)).etag, apply: true }, true);
  assert.doesNotMatch(JSON.stringify(plan.preview), /inherited-token|file-token|article-replacement/);
  const session = await startAuthFixture({ platform: "win32", env: processEnv });
  t.after(() => session.close());
  session.context.handleAction = async () => {};
  let verified;
  session.context.verifyPublishing = async (service, tokens) => { verified = tokens; };
  await session.context.restartForEnv("api", false, new Map(Object.entries(changes)), Object.keys(changes));
  assert.equal(verified.upload, inherited);
  assert.equal(verified.article, changes.ARTICLE_API_TOKEN);
});

test("busy or unknown counters block apply and failed health restores the original bytes then restarts", async t => {
  let jobs = { active: 1, pending: 2, writes: 1 };
  const restarts = [];
  const { manager, filename } = await fixture(t, {
    platform: "win32", activity: async () => jobs,
    restart: async service => {
      restarts.push([service, await fs.readFile(filename, "utf8")]);
      if (restarts.length === 1) throw new Error("sensitive-service-diagnostic");
    }
  });
  const original = "# unchanged\r\nMAX_UPLOAD_BYTES='512'\r\nDIRECTUS_PASSWORD=old-secret\r\n";
  await fs.writeFile(filename, original, { mode: 0o640 });
  const payload = { file: "api", etag: (await manager.view("api")).etag, changes: { MAX_UPLOAD_BYTES: "1024" }, apply: true };
  assert.deepEqual((await manager.prepare(payload)).preview.jobs, jobs);
  await assert.rejects(manager.prepare(payload, true), { statusCode: 409 });
  jobs = null;
  await assert.rejects(manager.prepare(payload, true), { statusCode: 409 });
  assert.equal(await fs.readFile(filename, "utf8"), original);
  const plan = await manager.prepare({ ...payload, force: true }, true);
  await assert.rejects(plan.commit(), error => /已自动还原/.test(error.message) && !/sensitive|secret/.test(error.message));
  assert.deepEqual(restarts, [["api", original.replace("512", "1024")], ["api", original]]);
  assert.equal(await fs.readFile(filename, "utf8"), original);
  if (process.platform !== "win32") assert.equal((await fs.stat(filename)).mode & 0o777, 0o640);
  assert.equal((await manager.history("api")).length, 2);
});

test("failed first activation restores absence but never deletes a subsequent external edit", async t => {
  for (const external of [false, true]) {
    let calls = 0;
    const { manager, filename } = await fixture(t, {
      platform: "win32", activity: async () => ({ writes: 0, active: 0, pending: 0 }),
      restart: async () => {
        if (++calls !== 1) return;
        if (external) await fs.writeFile(filename, "TRUST_PROXY=false\n");
        throw new Error("unhealthy");
      }
    });
    const view = await manager.view("api");
    const plan = await manager.prepare({ file: "api", etag: view.etag, changes: { TRUST_PROXY: "true" }, apply: true }, true);
    await assert.rejects(plan.commit(), external ? /无法自动还原/ : /恢复检查通过/);
    if (external) assert.equal(await fs.readFile(filename, "utf8"), "TRUST_PROXY=false\n");
    else await assert.rejects(fs.stat(filename), { code: "ENOENT" });
    assert.equal(calls, external ? 1 : 2);
  }
});

test("a second failed health check reports failed recovery without service diagnostics", async t => {
  const { manager, filename } = await fixture(t, {
    platform: "win32", activity: async () => ({ active: 0, pending: 0, writes: 0 }),
    restart: async () => { throw new Error("private-diagnostic"); }
  });
  await fs.writeFile(filename, "TRUST_PROXY=false\n");
  const plan = await manager.prepare({ file: "api", etag: (await manager.view("api")).etag, changes: { TRUST_PROXY: "true" }, apply: true }, true);
  await assert.rejects(plan.commit(), error => /恢复失败：api/.test(error.message) && !error.message.includes("private-diagnostic"));
  assert.equal(await fs.readFile(filename, "utf8"), "TRUST_PROXY=false\n");
});

test("local history is bounded per file and never follows links or reads public records", async t => {
  const { root } = await fixture(t);
  const history = localHistory(root, "api");
  localHistory(root, "cms").save("SECRET=private", ["SECRET"]);
  for (let i = 0; i < 34; i++) history.save("PORT=" + i, ["PORT"]);
  const records = history.list();
  const dir = path.join(root, ".manager-env-history");
  assert.equal(records.length, 30);
  assert.equal((await fs.readdir(dir)).length, 31);
  assert.equal(history.version(records[0].id), "PORT=33");
  assert.equal(history.version(records.at(-1).id), "PORT=4");
  const latest = path.join(dir, "api-" + records[0].id + ".json");
  if (process.platform !== "win32") {
    await fs.chmod(latest, 0o644);
    assert.throws(() => history.list(), { statusCode: 409 });
  }
  await fs.unlink(latest);
  await fs.symlink(path.join(dir, "api-" + records[1].id + ".json"), latest);
  assert.throws(() => history.version(records[0].id), { statusCode: 400 });
});

test("authenticated preview, save and restore never disclose credentials, unknown values or comments", async t => {
  const session = await startAuthFixture({ platform: "darwin" });
  t.after(() => session.close());
  const root = path.resolve(session.context.__dirname, "..");
  await fs.mkdir(path.join(root, "apps/api"), { recursive: true });
  const file = path.join(root, "apps/api/.env");
  const original = "# old-secret\nDIRECTUS_PASSWORD='old-secret'\nCUSTOM_ID=other-secret\nTRUST_PROXY=false # old-secret\nARTICLE_API_TOKEN=old-secret-article-token-12345\n";
  await fs.writeFile(file, original);
  const url = session.url + session.basePath;
  assert.equal((await fetch(url + "/api/env?file=api")).status, 401);
  assert.equal((await fetch(url + "/api/env/history?file=api")).status, 401);
  for (const action of ["preview", "save"]) {
    assert.equal((await fetch(url + "/api/env/" + action, { method: "POST" })).status, 401);
  }
  const login = await (await fetch(url + "/login")).text();
  const headers = { "content-type": "application/json", "x-manager-csrf": login.match(/LOGIN_NONCE = "([a-f0-9]+)"/)[1] };
  const auth = await fetch(url + "/api/login", { method: "POST", headers, body: JSON.stringify({ username: "admin", password: session.password }) });
  headers.cookie = auth.headers.get("set-cookie").split(";")[0];
  const page = await (await fetch(url, { headers })).text();
  async function api(route, body, status = 200) {
    const res = await fetch(url + "/api/env" + route, { method: body ? "POST" : "GET", headers, body: JSON.stringify(body) });
    const text = await res.text();
    assert.doesNotMatch(text, /old-secret|other-secret|new-secret/);
    assert.equal(res.status, status, text);
    return JSON.parse(text);
  }
  await api("/save", {}, 403);
  await api("/preview", {}, 403);
  headers["x-manager-csrf"] = page.match(/"X-Manager-CSRF": "([a-f0-9]+)"/)[1];
  await api("?file=..%2F.env", undefined, 400);
  const view = await api("?file=api");
  assert.equal(view.fields.find(field => field.key === "CUSTOM_ID").unmanaged, true);
  assert.deepEqual(view.fields.find(field => field.key === "DIRECTUS_PASSWORD").secret, { set: true, hint: "•••" });
  const payload = { file: "api", etag: view.etag, changes: { DIRECTUS_PASSWORD: "new-secret", TRUST_PROXY: "true" } };
  await api("/save", { ...payload, path: "/invalid" }, 400);
  await api("/save", { ...payload, changes: { DIRECTUS_PASSWORD: null } }, 400);
  await api("/save", { ...payload, changes: { DIRECTUS_PASSWORD: "new-secret\nHOST=other-secret" } }, 400);
  await api("/save", { ...payload, changes: { NEW_CUSTOM: "new-secret" } }, 400);
  await api("/save", { ...payload, changes: { MAX_UPLOAD_BYTES: "wrong" } }, 400);
  await api("/save", { ...payload, changes: { CUSTOM_ID: "x".repeat(270000) } }, 413);
  const preview = await api("/preview", payload);
  assert.equal(preview.preview.diff[0].masked, "••• (changed)");
  assert.equal(await fs.readFile(file, "utf8"), original);
  await api("/save", payload);
  assert.equal(await fs.readFile(file, "utf8"), original.replace("'old-secret'", "'new-secret'").replace("false", "true"));
  await api("/save", payload, 409);
  const [version] = (await api("/history?file=api")).versions;
  assert.deepEqual(version.keys, ["DIRECTUS_PASSWORD", "TRUST_PROXY"]);
  assert.equal(version.count, 2);
  if (process.platform !== "win32") assert.equal((await fs.stat(path.join(root, ".manager-env-history/api-" + version.id + ".json"))).mode & 0o777, 0o600);
  const restore = { file: "api", etag: (await api("?file=api")).etag, version: version.id };
  await api("/preview", { ...restore, version: "../.env" }, 400);
  await api("/preview", restore);
  await api("/save", restore);
  assert.equal(await fs.readFile(file, "utf8"), original);
  const clear = { file: "api", etag: (await api("?file=api")).etag, changes: { ARTICLE_API_TOKEN: null, CUSTOM_ID: "new-secret" } };
  assert.ok((await api("/preview", clear)).preview.diff.every(change => change.masked));
  await api("/save", clear);
  assert.ok(!parseEnv(await fs.readFile(file, "utf8")).ARTICLE_API_TOKEN);
  const beforeClear = (await api("/history?file=api")).versions[0];
  const undoClear = { file: "api", etag: (await api("?file=api")).etag, version: beforeClear.id };
  assert.ok((await api("/preview", undoClear)).preview.diff.every(change => change.masked));
  await api("/save", undoClear);
  assert.equal(await fs.readFile(file, "utf8"), original);
  assert.doesNotMatch(await fs.readFile(path.join(root, "logs/service-operation.json"), "utf8"), /old-secret|other-secret|new-secret/);
  await fs.writeFile(path.join(root, ".manager-env-history/api-" + version.id + ".json"), "old-secret");
  await api("/history?file=api", undefined, 400);
});

test("native deployment runs release, mutable-tree and maintenance work as the service user",
  { skip: process.platform === "win32" }, async t => {
    const { root } = await fixture(t);
    // Redirect the fixed host paths to a disposable tree. Only the service
    // account stand-in creates directories. No sudo or real service is used.
    const original = await fs.readFile(path.join(__dirname, "../deployment/linux/update-native.sh"), "utf8");
    const script = original.replace("$EUID == 0", "$EUID == " + process.getuid())
      .replaceAll("/etc/video-blog", root + "/config").replaceAll("/opt/video-blog", root + "/opt")
      .replaceAll("/var/lib/video-blog", root + "/state").replace("/run/video-blog-update.lock", root + "/lock")
      .replaceAll("/usr/bin/node", "fixture-node");
    await fs.mkdir(path.join(root, "opt/releases"), { recursive: true });
    await fs.writeFile(path.join(root, "update.sh"), script);
    async function stub(name, body) {
      await fs.writeFile(path.join(root, name), "#!/bin/sh\nset -e\n" + body + "\n", { mode: 0o700 });
    }
    for (const cmd of ["flock", "curl", "mv"]) await stub(cmd, "exit 0");
    await stub("systemctl", 'echo "unit $*" >> "$TEST_ROOT/order"');
    await stub("git", 'if [ "$3" = rev-parse ]; then echo abcdef123456; fi');
    await stub("readlink", 'echo "$TEST_ROOT/previous"');
    await stub("ln", 'case "$3" in "$TEST_ROOT/opt/current.next"|"$TEST_ROOT/opt/current.rollback") exit 0 ;; *) exit 1 ;; esac');
    await stub("runuser", [
      'test "$1 $2 $3" = "-u video-blog --"', "shift 3",
      'test ! -e /dev/fd/9',
      'echo "$*" >> "$TEST_ROOT/calls"',
      'echo "$*" >> "$TEST_ROOT/order"',
      'case "$1" in',
      '  fixture-node) echo low-4gb ;;',
      '  mkdir) shift; /bin/mkdir "$@" ;;',
      '  tar) cat >/dev/null; mkdir -p "$4/scripts"; touch "$4/scripts/video-version-schema.cjs" ;;',
      '  env) case "$*" in *--check-video-versions) test -z "$FAIL_SCHEMA" ;; esac ;;',
      '  ln) exit 0 ;;',
      '  *) exit 1 ;;', 'esac'
    ].join("\n"));
    execFileSync("bash", ["update.sh", root, "main", "--upgrade-schema"], {
      cwd: root, env: { TEST_ROOT: root, PATH: root + ":/usr/bin:/bin" }, timeout: 10000
    });
    const calls = (await fs.readFile(path.join(root, "calls"), "utf8")).trim().split("\n");
    assert.deepEqual(calls.map(line => line.split(" ")[0]),
      ["fixture-node", "env", "mkdir", "tar", "env", "env", "mkdir", "ln", "ln", "env", "env", "env", "env", "env"]);
    assert.match(calls[1], /maintenance\.cjs drain$/);
    assert.match(calls[1], /API_INTERNAL_URL=http:\/\/127\.0\.0\.1:8060 /);
    assert.match(calls[9], /DIRECTUS_URL=http:\/\/127\.0\.0\.1:8055 /);
    assert.match(calls[9], /directus-health\.cjs$/);
    assert.match(calls[10], /setup-directus-schema\.cjs --upgrade-only$/);
    assert.match(calls[11], /setup-directus-schema\.cjs --check-video-versions$/);
    assert.match(calls[13], /API_INTERNAL_URL=http:\/\/127\.0\.0\.1:8060 .*maintenance\.cjs off$/);
    const order = await fs.readFile(path.join(root, "order"), "utf8");
    assert.ok(order.indexOf("--check-video-versions") < order.indexOf("unit start video-blog-cms video-blog-api"));
    // The ordinary two-argument deployment only checks. A failed check
    // restores the old release before any public service is restarted.
    await fs.rm(path.join(root, "opt/releases"), { recursive: true });
    await fs.mkdir(path.join(root, "opt/releases"));
    await fs.writeFile(path.join(root, "order"), "");
    assert.throws(() => execFileSync("bash", ["update.sh", root, "main"], {
      cwd: root, env: { TEST_ROOT: root, PATH: root + ":/usr/bin:/bin", FAIL_SCHEMA: "1" }, stdio: "pipe", timeout: 10000
    }), /--upgrade-schema/);
    const rollback = await fs.readFile(path.join(root, "order"), "utf8");
    assert.doesNotMatch(rollback, /--upgrade-only/);
    assert.ok(rollback.indexOf("unit stop video-blog-web video-blog-api video-blog-cms") > rollback.indexOf("--check-video-versions"));
    assert.ok(rollback.indexOf("unit start video-blog-cms video-blog-api") > rollback.indexOf("unit stop video-blog-web video-blog-api video-blog-cms"));
  });

test("standalone writer rejects invalid arguments, links, syntax, size and stale content and keeps private history",
  { skip: process.platform === "win32" }, async t => {
    const { root } = await fixture(t);
    const helper = path.join(__dirname, "../deployment/linux/video-blog-env-writer");
    assert.throws(() => execFileSync("python3", ["-IS", helper, "../api"], { input: "", stdio: "pipe" }));
    // Load the installed-code path as an unprivileged library in a disposable
    // directory. The command line has no directory override or test switch.
    execFileSync("python3", ["-IS", "-c", String.raw`
import hashlib, json, os, pathlib, runpy, sys
writer = runpy.run_path(sys.argv[1])
operate = writer["operate"]
assert {name: sorted(keys) for name, keys in writer["ALLOWED"].items()} == json.load(sys.stdin)
base = pathlib.Path(sys.argv[2])
target = base / "api.env"
def request(op, **kwargs):
    return operate(str(base), "api", dict(op=op, **kwargs))
def rejected(fn):
    try: fn()
    except (ValueError, OSError): return
    raise AssertionError("unsafe operation accepted")
rejected(lambda: operate(str(base), "../api", {"op": "read"}))
target.symlink_to("apps")
rejected(lambda: request("read"))
target.unlink()
os.mkfifo(target)
rejected(lambda: request("read"))
target.unlink()
target.write_bytes(b"a" * 1048577)
rejected(lambda: request("read"))
target.write_bytes(b"PORT=8055\r\n")
target.chmod(0o644)
rejected(lambda: request("read"))
target.chmod(0o640)
os.link(target, base / "linked.env")
rejected(lambda: request("read"))
(base / "linked.env").unlink()
expected = hashlib.sha256(target.read_bytes()).hexdigest()
def save(value):
    return request("write", content=value, expected=expected)
for value in ["INVALID", "INVALID-NAME=v", "PORT=7\nPORT=8", "X="+"a"*1048576, "X=\"open", "X=a\0"]:
    rejected(lambda: save(value))
history = base / ".history"
history.symlink_to("apps")
rejected(lambda: save("PORT=8060\n"))
history.unlink()
assert save("PORT=8060\n")["ok"]
assert save("PORT=8061\n")["error"] == "conflict"
assert target.read_bytes() == b"PORT=8060\n"
assert target.stat().st_mode & 0o777 == 0o640
version, = request("history")["versions"]
assert version["keys"] == ["PORT"]
assert request("version", id=version["id"])["content"] == "PORT=8055\r\n"
assert next(history.iterdir()).stat().st_mode & 0o777 == 0o600
assert history.stat().st_mode & 0o777 == 0o700
rejected(lambda: request("version", id="../../api"))
expected = hashlib.sha256(target.read_bytes()).hexdigest()
for extra in ["CUSTOM_NEW", "NODE_OPTIONS", "LD_PRELOAD", "SITE_TITLE"]:
    rejected(lambda: save(f"PORT=8060\n{extra}=fixture\n"))
# An existing private setting can be removed. Only an exact restore may add it back.
original = "PORT=8080\nCUSTOM_EXISTING=fixture\n"
target.write_bytes(original.encode())
expected = hashlib.sha256(target.read_bytes()).hexdigest()
backup = save("PORT=8080\n")["id"]
expected = hashlib.sha256(target.read_bytes()).hexdigest()
rejected(lambda: save(original))
rejected(lambda: request("write", id=backup, expected=expected, content=original+"OTHER=x\n"))
assert request("write", id=backup, expected=expected, content=original)["ok"]
assert target.read_bytes() == original.encode()
for port in range(32):
    expected = hashlib.sha256(target.read_bytes()).hexdigest()
    assert save(f"PORT={port}\n")["ok"]
assert len(list(history.iterdir())) == len(request("history")["versions"]) == 30
assert request("version", id=version["id"]) == {"error": "missing"}
latest = request("history")["versions"][0]["id"]
assert request("version", id=latest)["content"] == "PORT=30\n"
entry = history / f"api-{latest}.json"
entry.chmod(0o640)
rejected(lambda: request("version", id=latest))
entry.unlink()
entry.symlink_to(target)
rejected(lambda: request("version", id=latest))
history.chmod(0o750)
rejected(lambda: request("history"))
base.chmod(0o770)
rejected(lambda: request("read"))
`, helper, root], {
      input: JSON.stringify(Object.fromEntries(["api", "cms", "web", "resources", "worker"].map(file =>
        [file, catalog[file].map(field => field.key).sort()]))),
      timeout: 10000
    });
  });

test("the reviewed helper, its client and the Manager never disclose seeded secrets on the native path",
  { skip: process.platform === "win32" }, async t => {
    const { root } = await fixture(t);
    const base = path.join(root, "etc");
    await fs.mkdir(base, { mode: 0o700 });
    // Run the unmodified helper's operate() against a disposable directory
    // through the production client, including its error mapping.
    const shim = [
      "import json, runpy, sys",
      "operate = runpy.run_path(sys.argv[1])['operate']",
      "try:",
      "    print(json.dumps(operate(sys.argv[2], sys.argv[3], json.loads(sys.stdin.buffer.read()))))",
      "except (OSError, ValueError, TypeError, KeyError, RecursionError):",
      "    sys.exit('Unsafe or invalid environment request.')"
    ].join("\n");
    const writer = path.join(__dirname, "../deployment/linux/video-blog-env-writer");
    const helper = (file, request) => privileged(file, request, ["python3", "-IS", "-c", shim, writer, base]);
    const original = [
      "# zq9-comment", "DIRECTUS_PASSWORD='zq9-directus'", "UPLOAD_API_TOKEN=zq9uploadtoken0000000000000",
      "CUSTOM_KEY=zq9-custom", "PUBLIC_ASSET_IDS=https://user:zq9-url@host/x", "HOST=127.0.0.1 # zq9-inline",
      "TRUST_PROXY=false", "PUBLIC_MEDIA_FILES=\"视频/站点 1.mp4\"", ""
    ].join("\n");
    const target = path.join(base, "api.env");
    await fs.writeFile(target, original);
    await fs.writeFile(path.join(base, "resources.env"), "RESOURCE_PROFILE=low-2gb\nCUSTOM_SHARED=zq9-shared\n");
    for (const name of ["api", "resources"]) await fs.chmod(path.join(base, name + ".env"), 0o640);
    let restarts = 0;
    const { manager } = await fixture(t, {
      platform: "linux", helper,
      readUnit: async name => ({ LoadState: "loaded", User: "video-blog",
        EnvironmentFiles: "/etc/video-blog/resources.env /etc/video-blog/" + name.split("-")[2].split(".")[0] + ".env" }),
      activity: async token => {
        assert.equal(token, "zq9uploadtoken0000000000000");
        return { active: 0, pending: 0, writes: 0 };
      },
      restart: async (service, rebuild, values) => {
        if (++restarts === 1) throw new Error("diagnostic " + values.get("DIRECTUS_PASSWORD"));
      }
    });
    const seen = [];
    const keep = value => { seen.push(JSON.stringify(value)); return value; };
    const failure = async promise => { await assert.rejects(promise, error => keep(error.message) && error.statusCode !== 500); };
    const view = keep(await manager.view("api"));
    keep(await manager.view("resources"));
    assert.equal(view.source.blocked, undefined);
    assert.deepEqual(view.fields.find(field => field.key === "DIRECTUS_PASSWORD").secret, { set: true, hint: "•••" });
    assert.match(view.raw, /PUBLIC_MEDIA_FILES="视频\/站点 1\.mp4"/);
    assert.deepEqual(keep(await manager.history("api")), []);
    const changes = { DIRECTUS_PASSWORD: "zq9-new-pass", TRUST_PROXY: "true", CUSTOM_KEY: "zq9-custom-2", PUBLIC_ASSET_IDS: "https://u:zq9-url2@h/" };
    const payload = { file: "api", etag: view.etag, changes };
    keep((await manager.prepare(payload)).preview);
    for (const bad of [{ UPLOAD_API_TOKEN: "zq9 bad!" }, { MAX_UPLOAD_BYTES: "zq9" }, { NEW_KEY: "zq9" }, { CUSTOM_KEY: "zq9\nHOST=x" }]) {
      await failure(manager.prepare({ ...payload, changes: bad }, true));
    }
    await failure(manager.prepare({ file: "api", etag: view.etag, version: "1234567890123-0123456789abcdef" }));
    // A failed health check restores the exact previous bytes through the helper.
    await failure((await manager.prepare({ ...payload, apply: true }, true)).commit());
    assert.equal(await fs.readFile(target, "utf8"), original);
    assert.equal((await fs.stat(target)).mode & 0o777, 0o640);
    const versions = keep(await manager.history("api"));
    assert.equal(versions.length, 2);
    const saved = keep(await (await manager.prepare({ ...payload, etag: (await manager.view("api")).etag }, true)).commit());
    assert.match(saved.message, /DIRECTUS_PASSWORD/);
    assert.equal(parseEnvFile(await fs.readFile(target, "utf8"), true, "api").values.get("DIRECTUS_PASSWORD"), "zq9-new-pass");
    keep(await manager.view("api"));
    const restore = { file: "api", etag: (await manager.view("api")).etag, version: versions.at(-1).id };
    keep((await manager.prepare(restore)).preview);
    keep(await (await manager.prepare(restore, true)).commit());
    assert.equal(await fs.readFile(target, "utf8"), original);
    const history = path.join(base, ".history");
    assert.equal((await fs.stat(history)).mode & 0o777, 0o700);
    for (const name of await fs.readdir(history)) assert.equal((await fs.stat(path.join(history, name))).mode & 0o777, 0o600);
    assert.equal(seen.length, 15);
    for (const text of seen) assert.doesNotMatch(text, /zq9/);
  });

test("HTTP responses, operation records and Manager logs never contain seeded secrets, including after a failed apply",
  async t => {
    const session = await startAuthFixture({ platform: "win32" });
    t.after(() => session.close());
    const root = path.resolve(session.context.__dirname, "..");
    const seeds = {
      "apps/api/.env": "# zq9-comment\nDIRECTUS_PASSWORD=zq9-directus\nUPLOAD_API_TOKEN=zq9uploadtoken0000000000000\nCUSTOM=zq9-custom\nTRUST_PROXY=false # zq9-inline\n",
      "apps/cms/directus/.env": "KEY=zq9-key\nSECRET=zq9-secret\nDB_CONNECTION_STRING=postgres://u:zq9-db@h/db\nSTORAGE_OSS_SECRET=zq9-oss\n",
      "apps/web/.env.local": "REVALIDATE_SECRET=zq9-revalidate\nCUSTOM_WEB=zq9-web\n",
      ".env": "MANAGER_PASSWORD=zq9-manager\nUNRELATED=zq9-root\n"
    };
    for (const [name, content] of Object.entries(seeds)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), content);
    }
    const logged = [];
    const methods = ["log", "error", "warn", "info"];
    const saved = Object.fromEntries(methods.map(name => [name, console[name]]));
    for (const name of methods) console[name] = (...args) => { logged.push(args.map(String).join(" ")); };
    // Never contact a real local API with fixture credentials.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => String(url).startsWith("http://127.0.0.1:8060/")
      ? new Response("{}", { status: 503 }) : realFetch(url, options);
    t.after(() => { Object.assign(console, saved); globalThis.fetch = realFetch; });
    session.context.handleAction = async () => { throw new Error("zq9-service-diagnostic"); };
    const url = session.url + session.basePath;
    const login = await (await fetch(url + "/login")).text();
    const headers = { "content-type": "application/json", "x-manager-csrf": login.match(/LOGIN_NONCE = "([a-f0-9]+)"/)[1] };
    const auth = await fetch(url + "/api/login", { method: "POST", headers, body: JSON.stringify({ username: "admin", password: session.password }) });
    headers.cookie = auth.headers.get("set-cookie").split(";")[0];
    headers["x-manager-csrf"] = (await (await fetch(url, { headers })).text()).match(/"X-Manager-CSRF": "([a-f0-9]+)"/)[1];
    const texts = [];
    async function call(route, body, status = 200) {
      const res = await fetch(url + route, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) });
      const text = await res.text();
      texts.push(text);
      assert.equal(res.status, status, text);
      return JSON.parse(text);
    }
    for (const file of ["api", "cms", "web", "manager", "resources"]) {
      await call("/api/env?file=" + file);
      await call("/api/env/history?file=" + file);
    }
    const view = await call("/api/env?file=api");
    const changes = { DIRECTUS_PASSWORD: "zq9-new", CUSTOM: "zq9-custom-new", TRUST_PROXY: "true" };
    await call("/api/env/preview", { file: "api", etag: view.etag, changes });
    await call("/api/env/preview", { file: "api", etag: view.etag, changes: { UPLOAD_API_TOKEN: "zq9 not valid" } }, 400);
    await call("/api/env/save", { file: "api", etag: view.etag, changes: { ...changes, MAX_UPLOAD_BYTES: "zq9" } }, 400);
    await call("/api/env/save", { file: "api", etag: "zq9", changes }, 409);
    await call("/api/env/preview", "{\"zq9-malformed", 400);
    const { operation } = await call("/api/env/save", { file: "api", etag: view.etag, changes, apply: true, force: true }, 202);
    let state = operation;
    for (let attempt = 0; state.state === "running" && attempt < 100; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      state = (await call("/api/operations/" + operation.id)).operation;
    }
    assert.equal(state.state, "failed");
    assert.match(state.message, /已自动还原|恢复失败/);
    assert.equal(await fs.readFile(path.join(root, "apps/api/.env"), "utf8"), seeds["apps/api/.env"]);
    await call("/api/env/save", { file: "api", etag: (await call("/api/env?file=api")).etag, changes });
    const [version] = (await call("/api/env/history?file=api")).versions;
    await call("/api/env/preview", { file: "api", etag: (await call("/api/env?file=api")).etag, version: version.id });
    texts.push(await fs.readFile(path.join(root, "logs/service-operation.json"), "utf8"), ...logged);
    for (const text of texts) assert.doesNotMatch(text, /zq9/);
  });
