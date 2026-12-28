const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { execFile, execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { test } = require("node:test");
const { createRepoUpdater, SCHEMA_FILES } = require("../scripts/manager-repo.cjs");

function sandbox(t) {
  // Real Git against local repositories only; global and system configuration
  // (signing, hooks, credential helpers) cannot leak into the fixture.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manager-repo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const globalConfig = path.join(dir, "gitconfig");
  fs.writeFileSync(globalConfig, "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const write = (root, file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  const remote = path.join(dir, "origin.git");
  const author = path.join(dir, "author");
  const checkout = path.join(dir, "checkout");
  git(dir, "init", "--bare", "--quiet", remote);
  git(dir, "clone", "--quiet", remote, author);
  for (const file of ["apps/api/src/server.cjs", "apps/web/src/page.tsx", "scripts/manager-dashboard.cjs", "deployment/docker/compose.yaml", "README.md"]) {
    write(author, file, "initial " + file + "\n");
  }
  git(author, "add", ".");
  git(author, "commit", "--quiet", "-m", "Initial");
  git(author, "push", "--quiet", "origin", "HEAD:main");
  git(dir, "clone", "--quiet", remote, checkout);
  const publish = (files, message = "Upstream change", ...pushOptions) => {
    for (const [file, content] of Object.entries(files)) write(author, file, content);
    git(author, "add", ".");
    git(author, "commit", "--quiet", "-m", message);
    git(author, "push", "--quiet", ...pushOptions, "origin", "HEAD:main");
    return git(author, "rev-parse", "HEAD");
  };
  const updater = (options = {}) => createRepoUpdater({
    root: checkout, execFile, env, platform: process.platform,
    loadedFiles: () => ["scripts/manager-dashboard.cjs"], ...options
  });
  return { dir, env, git, write, author, checkout, publish, updater };
}

test("worker update hints compare running builds with fetched history without triggering an update", async t => {
  const f = sandbox(t);
  const repo = f.updater();
  const initial = f.git(f.checkout, "rev-parse", "HEAD");
  const build = { commit: initial, modified: false };
  const page = f.publish({ "apps/web/src/page.tsx": "new homepage\n" });
  const compare = async value => (await repo.workerUpdate(value, await repo.status())).state;
  assert.equal(await compare(build), "current");
  await repo.fetch();
  assert.equal(await compare(build), "unchanged");
  const worker = f.publish({ "apps/api/src/video-worker.cjs": "updated relay\n" });
  await repo.fetch();
  assert.equal(await compare({ commit: page, modified: false }), "available");
  assert.equal(await compare({ commit: worker, modified: false }), "current");
  assert.equal(await compare({ ...build, modified: true }), "unverified");
  assert.equal(await compare({ commit: "d".repeat(40), modified: false }), "unknown");
  assert.equal(await compare({ commit: "--help" }), "unknown");
  assert.equal(await compare(null), "unknown");
  assert.equal(f.git(f.checkout, "rev-parse", "HEAD"), initial);
});

// Real Git, signatures, controller, journal and lock. Only the machine-level
// operations are replaced, so the same checkout can survive a Manager reload.
async function windowsRollout(t) {
  const f = sandbox(t);
  const repo = f.updater({ platform: "win32" });
  const inputs = Object.fromEntries(SCHEMA_FILES.map(file => [file, "initial schema\n"]));
  const contract = fs.readFileSync(require.resolve("../scripts/manager-repo.cjs"), "utf8");
  const from = f.publish({ ...inputs, "scripts/manager-repo.cjs": contract, ".gitignore": "logs/\n" });
  await repo.fastForward(await repo.prepare(from));
  const head = () => f.git(f.checkout, "rev-parse", "HEAD");
  const record = () => JSON.parse(fs.readFileSync(path.join(f.checkout, "logs/schema-update.json")));
  const state = { failure: "", calls: [], running: new Set(["api", "web"]) };
  const call = name => {
    state.calls.push(name);
    if (state.failure === name) throw Error("failed " + name);
  };
  const dashboard = require.resolve("../scripts/manager-dashboard.cjs");
  function launch() {
    const context = vm.createContext({
      require: createRequire(dashboard), __dirname: path.join(f.checkout, "scripts"), module: { exports: {} },
      process: { platform: "win32", pid: process.pid, execPath: process.execPath, env: { ...f.env, MANAGER_WEB_MODE: "production" } },
      console, Buffer, URL, AbortSignal, fetch, setTimeout, clearTimeout
    });
    vm.runInContext(fs.readFileSync(dashboard, "utf8"), context);
    const controller = context.module.exports;
    context.stopProcessService = async service => { call(service.id + ":stop"); state.running.delete(service.id); };
    context.startProcessService = async service => { call(service.id + ":start"); state.running.add(service.id); };
    context.getProcessServiceStatus = async service => ({ running: state.running.has(service.id), healthy: state.running.has(service.id) });
    context.installAppDependencies = async () => call("install");
    context.buildWeb = async () => call("build");
    context.preflightLocalSchema = async () => { call("preflight"); return {}; };
    context.waitForProcessHealth = async () => {};
    context.upgradeCmsSchema = async () => call("migrate");
    context.verifyManagerRestart = async () => { call("restart"); throw Error("Unexpected restart"); };
    const update = (target, options = {}) => controller.withOperation("pull-update",
      () => controller.handleStackAction("pull-update", { target, ...options }));
    const pull = (target, previous) => controller.withOperation("repo:pull", () => controller.handleRepoPull(target, false, previous));
    async function cli(...args) {
      // Keep the real argument parser, command routing and exit status.
      const script = require.resolve("../scripts/service-control.cjs");
      const processStub = { argv: [process.execPath, script, ...args], exitCode: 0 };
      const output = [];
      await vm.runInNewContext(fs.readFileSync(script, "utf8"), {
        require: () => controller, process: processStub,
        console: { log: value => output.push(value), error: value => output.push(value) }
      });
      return { code: processStub.exitCode, text: output.join("\n") };
    }
    return { controller, context, update, pull, cli };
  }
  return { ...f, from, head, record, state, launch, contract };
}

test("worker-only Windows pulls preserve CMS obligations and retry without touching primary services", async t => {
  const f = await windowsRollout(t);
  fs.writeFileSync(path.join(f.checkout, ".env"), "MANAGER_SERVER_ROLE=worker\n");
  const target = f.publish({
    "apps/api/src/server.cjs": "updated worker\n", "scripts/setup-directus-schema.cjs": "future schema\n",
    "apps/cms/directus/package.json": "{}\n"
  });
  const launch = () => {
    const manager = f.launch();
    const worker = vm.runInContext("workerManager", manager.context);
    worker.assertIdle = async () => null;
    worker.stop = async () => { f.state.calls.push("worker:stop"); };
    worker.start = async () => { f.state.calls.push("worker:start"); };
    worker.status = async () => ({ running: false, healthy: false });
    return manager;
  };
  const worker = launch();
  await worker.controller.handleRepoFetch();
  const repo = await worker.controller.repoStatus();
  assert.equal(repo.impact.worker, true);
  assert.equal(repo.impact.schema, false);
  assert.equal(repo.schemaPending, false);
  f.state.failure = "install";
  await assert.rejects(worker.update(target), /Retry update/);
  assert.equal(f.head(), target);
  assert.deepEqual(f.state.calls, ["worker:stop", "install"]);
  assert.equal(f.record().pending.role, "worker");
  f.state.failure = "";
  const retry = launch();
  assert.equal((await retry.controller.repoStatus()).updateTarget, target);
  await retry.update(target);
  assert.deepEqual(f.state.calls, ["worker:stop", "install", "install", "worker:start"]);
  assert.equal(f.record().pending, null);
  assert.equal(f.record().required, true);
  await assert.rejects(retry.controller.handleAction("api", "start"), { statusCode: 409 });
  fs.writeFileSync(path.join(f.checkout, ".env"), "MANAGER_SERVER_ROLE=primary\n");
  assert.equal((await f.launch().controller.repoStatus()).schemaPending, true);
});

test("combined updates check the idle worker first, stop it after the API and restart it before the API", async t => {
  const f = await windowsRollout(t);
  fs.writeFileSync(path.join(f.checkout, ".env"), "MANAGER_SERVER_ROLE=combined\n");
  const target = f.publish({ "apps/api/src/server.cjs": "shared implementation\n" });
  const manager = f.launch();
  const worker = vm.runInContext("workerManager", manager.context);
  worker.stop = async () => { f.state.calls.push("worker:stop"); };
  worker.start = async () => { f.state.calls.push("worker:start"); };
  worker.assertIdle = async () => { throw new Error("worker still busy"); };
  await assert.rejects(manager.update(target), /worker still busy/);
  assert.equal(f.head(), f.from);
  assert.deepEqual(f.state.calls, []);
  worker.assertIdle = async () => null;
  worker.status = async () => ({ running: false, healthy: false });
  worker.start = async () => { f.state.calls.push("worker:start"); throw new Error("worker unavailable"); };
  await assert.rejects(manager.update(target), /worker unavailable.*API healthy.*Web healthy/);
  assert.equal(f.head(), target);
  assert.deepEqual(f.state.calls, ["web:stop", "api:stop", "worker:stop", "install", "build", "worker:start", "api:start", "web:start"]);
  f.state.calls.length = 0;
  worker.start = async () => { f.state.calls.push("worker:start"); };
  await manager.update(target);
  assert.deepEqual(f.state.calls, ["worker:start"]);
  assert.equal(f.record().pending, null);
});

test("Windows rejects stale confirmations and explicitly replaces a failed migration or build", async t => {
  for (const failure of ["migrate", "build"]) await t.test(failure, async t => {
    const f = await windowsRollout(t);
    const x = f.publish({ [SCHEMA_FILES[0]]: "X", "apps/web/src/page.tsx": "broken" });
    const y = f.publish({ "apps/web/src/page.tsx": "fixed" });
    const { update, pull, controller } = f.launch();
    f.state.failure = failure;
    await assert.rejects(update(x), /Retry update/);
    assert.equal(f.head(), x);
    const pending = f.record();
    f.state.calls.length = 0;
    await assert.rejects(update(y, { restartManager: true }), { statusCode: 409, message: new RegExp("stack pull-update " + y + " --supersede " + x) });
    await assert.rejects(pull(y), { statusCode: 409 });
    await assert.rejects(update(x, { applySchema: true }), /Retry update/);
    await assert.rejects(update(y, { supersedeTarget: f.from }), /Stale supersede/);
    await assert.rejects(update(f.from, { supersedeTarget: x }), /Expected a fast-forward/);
    assert.deepEqual(f.state.calls, []);
    assert.deepEqual(f.record(), pending);
    await assert.rejects(update(), /Retry update/);
    assert.equal(f.head(), x);
    if (failure === "migrate") {
      f.state.failure = "preflight";
      await assert.rejects(update(y, { supersedeTarget: x }), /failed preflight/);
      assert.deepEqual(f.record(), pending);
    }
    f.state.failure = "";
    f.state.calls.length = 0;
    await update(y, { supersedeTarget: x });
    assert.equal(f.head(), y);
    assert.equal(f.record().pending, null);
    assert.equal(f.state.calls.includes("migrate"), failure === "migrate");
    assert.deepEqual(f.state.calls.slice(-3), ["build", "api:start", "web:start"]);
    await assert.rejects(update(y, { supersedeTarget: x }), /Stale supersede/);
    assert.equal((await controller.repoStatus()).schemaPending, false);
  });
});

test("Windows supersede requires the recorded branch at X and reconciles a lost pull checkpoint", async t => {
  const f = await windowsRollout(t);
  const x = f.publish({ "apps/web/src/page.tsx": "broken" });
  const y = f.publish({ "apps/web/src/page.tsx": "fixed" });
  const { update } = f.launch();
  f.state.failure = "web:stop";
  await assert.rejects(update(x), /Retry update/);
  const replace = () => update(y, { supersedeTarget: x });
  f.state.failure = "";
  f.state.calls.length = 0;
  await assert.rejects(replace(), /reach .* before superseding/);
  f.git(f.checkout, "switch", "-q", "-c", "other", x);
  await assert.rejects(replace(), /Unexpected HEAD/);
  f.git(f.checkout, "switch", "-q", "main");
  f.git(f.checkout, "merge", "--ff-only", x);
  f.git(f.checkout, "commit", "--allow-empty", "-qm", "Unrelated manual move");
  await assert.rejects(replace(), /Unexpected HEAD/);
  assert.deepEqual(f.state.calls, []);
  f.git(f.checkout, "switch", "-q", "-C", "main", x);
  await replace();
  assert.equal(f.head(), y);
});

test("Apply schema never pulls, works ahead and mixed Pull only carries the migration through CMS recovery", async t => {
  const f = await windowsRollout(t);
  const { update, pull, controller } = f.launch();
  const y = f.publish({ "config/directus-runtime.json": "{}" });
  await assert.rejects(update(y, { applySchema: true }), { statusCode: 409 });
  assert.equal(f.head(), f.from);
  assert.deepEqual(f.state.calls, []);
  f.state.failure = "migrate";
  await assert.rejects(update(f.from, { applySchema: true }), /Retry update/);
  assert.equal(f.record().pending.from, f.record().pending.target);
  f.state.failure = "";
  await assert.rejects(update(y, { supersedeTarget: f.from }), /Pull only/);
  await pull(y, f.from);
  assert.equal(f.record().required, true);
  assert.equal(f.record().pending, null);
  await assert.rejects(update(), new RegExp("Apply schema.*stack pull-update " + y));
  await controller.withOperation("cms:restart", () => controller.handleAction("cms", "restart"));
  f.git(f.checkout, "commit", "--allow-empty", "-qm", "Local deployment");
  const ahead = f.head();
  f.git(f.checkout, "remote", "set-url", "origin", path.join(f.dir, "offline"));
  await update(ahead);
  assert.equal(f.head(), ahead);
  assert.equal((await controller.repoStatus()).schemaPending, false);
  assert.equal(f.state.calls.filter(call => call === "migrate").length, 2);
});

test("service-control routes both supersede commands, rejects stale targets and applies the current HEAD offline", async t => {
  const f = await windowsRollout(t);
  const { cli } = f.launch();
  const x = f.publish({ [SCHEMA_FILES[0]]: "schema failure" });
  const y = f.publish({ "apps/web/src/page.tsx": "build failure" });
  const z = f.publish({ "config/directus-runtime.json": "{}" });
  f.state.failure = "migrate";
  assert.equal((await cli("stack", "pull-update", x)).code, 1);
  f.state.calls.length = 0;
  const stale = await cli("stack", "pull-update", y);
  assert.equal(stale.code, 1);
  assert.match(stale.text, new RegExp("stack pull-update " + y + " --supersede " + x));
  for (const args of [["api", "start"], ["processes", "start", "cms", "web"],
    ["stack", "pull-update", y, "--supersede"], ["repo", "pull", y, "--supersede", "short"]]) {
    assert.equal((await cli(...args)).code, 1);
  }
  assert.deepEqual(f.state.calls, []);
  assert.equal((await cli("stack", "pull-update")).code, 1);
  assert.equal(f.head(), x);
  assert.equal((await cli("stack", "pull-update", y, "--supersede", x)).code, 1);
  assert.equal(f.head(), y);
  assert.equal(f.record().pending.target, y);
  assert.equal((await cli("repo", "pull", z, "--supersede", y)).code, 0);
  assert.equal(f.head(), z);
  f.state.failure = "";
  const apply = await cli("stack", "pull-update");
  assert.equal(apply.code, 1);
  assert.match(apply.text, new RegExp("Apply schema.*stack pull-update " + z));
  assert.equal((await cli("cms", "restart")).code, 0);
  f.git(f.checkout, "remote", "set-url", "origin", path.join(f.dir, "offline"));
  assert.equal((await cli("stack", "pull-update", z)).code, 0);
  assert.equal(f.record().pending, null);
});

test("Supersede checkpoint write failure leaves X usable and a later attempt resets only unfinished work", async t => {
  const f = await windowsRollout(t);
  const { update, context } = f.launch();
  const x = f.publish({ [SCHEMA_FILES[0]]: "first", "deployment/new": "review" });
  const y = f.publish({ "apps/web/src/page.tsx": "fix" });
  f.state.failure = "build";
  await assert.rejects(update(x), /failed build/);
  const previous = f.record();
  f.state.calls.length = 0;
  const save = context.saveSchemaUpdate;
  context.saveSchemaUpdate = async () => { throw Error("checkpoint is read-only"); };
  await assert.rejects(update(y, { supersedeTarget: x, restartManager: true }), /read-only/);
  assert.deepEqual(f.record(), previous);
  assert.equal(f.head(), x);
  assert.deepEqual(f.state.calls, []);
  context.saveSchemaUpdate = save;
  f.state.failure = "web:stop";
  await assert.rejects(update(y, { supersedeTarget: x }), /failed web:stop/);
  const pending = f.record().pending;
  assert.equal(pending.from, x);
  assert.equal(pending.target, y);
  assert.equal(pending.count, 1);
  assert.equal(pending.impact.web && pending.impact.deployment, true);
  assert.deepEqual(pending.completed, ["schema:migrate"]);
  assert.equal(pending.restartManager, undefined);
  f.state.failure = "";
  await update();
  assert.equal(f.head(), y);
  assert.equal(f.state.calls.includes("migrate"), false);
});

test("Installed schema inputs survive add, rename, removal, Manager reload and signature drift", async t => {
  const f = await windowsRollout(t);
  const source = "scripts/manager-repo.cjs";
  const added = "scripts/added-input.cjs";
  const renamed = "scripts/new-input.cjs";
  const withInput = name => f.contract.replace("const SCHEMA_FILES = [", 'const SCHEMA_FILES = ["' + name + '", ');
  const x = f.publish({ [source]: withInput(added), [added]: "first", [SCHEMA_FILES[0]]: "X" });
  f.state.failure = "build";
  const old = f.launch();
  await assert.rejects(old.update(x), /failed build/);
  assert.ok(f.record().pending.completed.includes("schema:migrate"));
  assert.equal(f.git(f.checkout, "status", "--porcelain"), "");
  const fresh = f.launch();
  assert.equal((await fresh.controller.repoStatus()).schemaPending, false);
  f.state.failure = "";
  f.state.calls.length = 0;
  await fresh.update();
  assert.deepEqual(f.state.calls, ["build", "api:start", "web:start"]);
  const signature = f.record().signature;
  f.git(f.author, "rm", "-q", added);
  const rename = f.publish({ [source]: withInput(renamed), [renamed]: "first" });
  await fresh.update(rename);
  assert.notEqual(f.record().signature, signature, "the name contributes to the signature");
  f.git(f.author, "rm", "-q", renamed);
  const drop = f.publish({ [source]: f.contract });
  await fresh.update(drop);
  assert.equal((await fresh.controller.repoStatus()).schemaPending, false);
  f.state.failure = "web:start";
  const more = f.publish({ [SCHEMA_FILES[0]]: "new" });
  await assert.rejects(fresh.update(more), /failed web:start/);
  const complete = f.record();
  assert.ok(complete.pending.completed.includes("api:start"));
  const missing = SCHEMA_FILES[2];
  fs.unlinkSync(path.join(f.checkout, missing));
  const broken = f.launch();
  const status = await broken.controller.repoStatus();
  assert.equal(status.updateTarget, more);
  assert.equal(status.schemaPending, true);
  assert.match(status.signatureError, /signature unavailable.*directus-asset-presets/);
  await assert.rejects(broken.update(), /signature unavailable/);
  assert.deepEqual(f.record(), complete);
  f.write(f.checkout, missing, "changed");
  f.state.failure = "";
  f.state.calls.length = 0;
  const recovered = f.launch();
  assert.equal((await recovered.controller.repoStatus()).schemaPending, true);
  await recovered.update();
  assert.deepEqual(f.state.calls, ["preflight", "api:stop", "migrate", "build", "api:start", "web:start"]);
  assert.notEqual(f.record().signature, complete.signature);
  assert.equal((await recovered.controller.repoStatus()).schemaPending, false);
});

test("First Pull only reconciles interrupted intent against real HEAD without inventing success", async t => {
  for (const after of [false, true]) await t.test(after ? "after fast-forward" : "before fast-forward", async t => {
    const f = await windowsRollout(t);
    const x = f.publish({ [SCHEMA_FILES[0]]: "revised schema" });
    const { context, pull } = f.launch();
    const updater = vm.runInContext("repoUpdater", context);
    const fastForward = updater.fastForward;
    updater.fastForward = async plan => {
      assert.deepEqual(f.record().intent, { from: f.from, target: x, schema: true });
      if (after) await fastForward(plan);
      throw Error("simulated interruption");
    };
    await assert.rejects(pull(x), /simulated interruption/);
    const next = f.launch();
    const status = await next.controller.repoStatus();
    assert.equal(status.schemaUnconfirmed, !after);
    assert.equal(f.record().intent, undefined);
    assert.equal(Boolean(f.record().required), after);
    assert.equal(Boolean(status.appLaunchBlockReason), after);
    assert.equal(f.head(), after ? x : f.from);
    if (after) await next.update(x, { applySchema: true });
    else await next.pull(x);
    assert.equal(f.record().intent, undefined);
    assert.equal(Boolean(f.record().required), !after);
  });
});

test("reports an up-to-date checkout and a directory that is not a repository", async t => {
  const fixture = sandbox(t);
  const repo = await fixture.updater().status();
  assert.equal(repo.available, true);
  assert.equal(repo.branch, "main");
  assert.equal(repo.upstream, "origin/main");
  assert.equal(repo.behind, 0);
  assert.equal(repo.head.subject, "Initial");
  const plain = await createRepoUpdater({ root: fixture.dir, execFile, env: fixture.env }).status();
  assert.equal(plain.available, false);
  assert.match(plain.error, /not running from a Git checkout|not .*Git working tree/);
});

test("fetch reveals incoming commits and the services they affect without changing the checkout", async t => {
  const fixture = sandbox(t);
  const before = fixture.git(fixture.checkout, "rev-parse", "HEAD");
  fixture.publish({ "apps/api/src/server.cjs": "api v2\n", "scripts/manager-dashboard.cjs": "manager v2\n" }, "Change API and Manager");
  const repo = fixture.updater();
  const result = await repo.fetch();
  assert.match(result.message, /origin\/main has 1 commit that main does not/);
  const status = await repo.status();
  assert.equal(status.behind, 1);
  assert.equal(status.incoming[0].subject, "Change API and Manager");
  assert.deepEqual(status.impact, { manager: true, dependencies: false, schema: false, api: true, web: false,
    cms: false, cmsRuntime: false, rootOrCmsDependencies: false, deployment: false });
  assert.equal(fixture.git(fixture.checkout, "rev-parse", "HEAD"), before);
  assert.match(fs.readFileSync(path.join(fixture.checkout, "logs/git.out.log"), "utf8"), /\$ git fetch/);
});

test("fetch explains an unwritable object directory and succeeds once access is restored", {
  skip: process.platform === "win32" || process.geteuid?.() === 0
}, async t => {
  const fixture = sandbox(t);
  const commit = fixture.publish({ "README.md": "Incoming change\n" });
  // Fetch unpacks this commit into its two-character directory even when objects/ itself is writable.
  const bucket = path.join(fixture.checkout, ".git", "objects", commit.slice(0, 2));
  fs.mkdirSync(bucket, { recursive: true });
  const mode = fs.statSync(bucket).mode & 0o777;
  const repo = fixture.updater();
  fs.chmodSync(bucket, 0o555);
  try {
    await assert.rejects(repo.fetch(), /Git cannot write incoming objects[\s\S]*insufficient permission for adding an object/);
    assert.match(fs.readFileSync(path.join(fixture.checkout, "logs/git.err.log"), "utf8"), /Grant the account that runs Manager write access/);
  } finally {
    fs.chmodSync(bucket, mode);
  }
  assert.equal((await repo.fetch()).behind, 1);
});

test("pull preflight reports an existing index lock and leaves it in place", async t => {
  const fixture = sandbox(t);
  const commit = fixture.publish({ "README.md": "Incoming change\n" });
  const lock = path.join(fixture.checkout, ".git", "index.lock");
  fs.writeFileSync(lock, "in use");
  await assert.rejects(fixture.updater().prepare(commit), /existing Git lock[\s\S]*index\.lock': File exists/i);
  assert.equal(fs.readFileSync(lock, "utf8"), "in use");
});

test("pull preflight reports index lock permission denial and can retry after the directory is writable", {
  skip: process.platform === "win32" || process.geteuid?.() === 0
}, async t => {
  const fixture = sandbox(t);
  const commit = fixture.publish({ "README.md": "Incoming change\n" });
  const repo = fixture.updater();
  await repo.fetch();
  const gitDir = path.join(fixture.checkout, ".git");
  const mode = fs.statSync(gitDir).mode & 0o777;
  fs.chmodSync(gitDir, 0o555);
  try {
    await assert.rejects(repo.prepare(commit), error => {
      assert.match(error.message, /write access to the directory[\s\S]*index\.lock': Permission denied/i);
      assert.doesNotMatch(error.message, /another Git process|delete the .lock/i);
      return true;
    });
  } finally {
    fs.chmodSync(gitDir, mode);
  }
  await repo.fastForward(await repo.prepare(commit));
  assert.equal(fixture.git(fixture.checkout, "rev-parse", "HEAD"), commit);
});

test("pull handles stale file metadata while preserving staged and unstaged local edits", async t => {
  const fixture = sandbox(t);
  const repo = fixture.updater();
  const target = fixture.publish({ "README.md": "New upstream documentation\n" });
  const customized = "deployment/docker/compose.yaml";
  fixture.write(fixture.checkout, customized, "staged configuration\n");
  fixture.git(fixture.checkout, "add", "--", customized);
  fixture.write(fixture.checkout, customized, "working configuration\n");
  // A permissions change or touch can invalidate cached stat data without changing the blob.
  const earlier = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(path.join(fixture.checkout, "README.md"), earlier, earlier);

  await repo.fastForward(await repo.prepare(target));
  assert.equal(fixture.git(fixture.checkout, "rev-parse", "HEAD"), target);
  assert.equal(fixture.git(fixture.checkout, "show", ":" + customized), "staged configuration");
  assert.equal(fs.readFileSync(path.join(fixture.checkout, customized), "utf8"), "working configuration\n");
});

test("checkout impact includes the services consuming storage config and the shared lockfile", async t => {
  const fixture = sandbox(t);
  const repo = fixture.updater();
  const storage = await repo.prepare(fixture.publish({ "config/storage.cjs": "module.exports = {};\n" }, "Update storage"));
  assert.equal(storage.impact.cms, true);
  assert.equal(storage.impact.api, true);
  assert.equal(storage.impact.web, false);
  await repo.fastForward(storage);
  const workers = await repo.prepare(fixture.publish({ "config/video-workers.cjs": "module.exports = {};\n" }, "Update worker validation"));
  assert.equal(workers.impact.api, true);
  assert.equal(workers.impact.web, false);
  assert.equal(workers.impact.cms, false);
  await repo.fastForward(workers);
  const lock = await repo.prepare(fixture.publish({ "package-lock.json": "{}\n" }, "Update shared dependencies"));
  assert.equal(lock.rootDependencies, true);
  assert.deepEqual(lock.impact, { manager: false, dependencies: true, schema: false, api: true, web: true,
    cms: true, cmsRuntime: true, rootOrCmsDependencies: true, deployment: false });
  await repo.fastForward(lock);
  const schema = await repo.prepare(fixture.publish({ "shared/project-layouts.cjs": "module.exports = {};\n" }, "Update schema"));
  assert.equal(schema.impact.schema, true);

});

test("Windows CMS impact follows the launcher's startup files and keeps schema-only inputs separate", async t => {
  const fixture = sandbox(t);
  const repo = fixture.updater({ platform: "win32" });
  const change = async file => {
    const plan = await repo.prepare(fixture.publish({ [file]: "changed\n" }));
    await repo.fastForward(plan);
    return plan.impact;
  };
  for (const file of ["apps/cms/directus/README.md", "apps/cms/directus/.env.example"]) {
    assert.equal((await change(file)).cms, false, file);
  }
  for (const file of SCHEMA_FILES) {
    const impact = await change(file);
    assert.equal(impact.schema, true, file);
    assert.equal(impact.cms, file === "scripts/directus-db-utils.cjs", file);
    assert.equal(impact.cmsRuntime, file === "scripts/directus-db-utils.cjs", file);
  }
  for (const file of ["scripts/run-service.cjs", "config/resource-profile.cjs"]) {
    const impact = await change(file);
    assert.equal(impact.cms, true, file);
    assert.equal(impact.cmsRuntime, false, file);
  }
  for (const file of ["config/storage.cjs",
    "config/directus-runtime.json", "config/private-cms-collections.json", "scripts/directus-health.cjs",
    "scripts/directus-public-access.cjs", "apps/cms/directus/extensions/fixture/index.js"]) {
    const impact = await change(file);
    assert.equal(impact.cms && impact.cmsRuntime, true, file);
    assert.equal(impact.rootOrCmsDependencies, false, file);
  }
});

test("fast-forwards to the exact reviewed commit, even when upstream has moved on", async t => {
  const fixture = sandbox(t);
  const reviewed = fixture.publish({ "apps/web/src/page.tsx": "web v2\n" }, "Reviewed");
  const repo = fixture.updater();
  await repo.fetch();
  const later = fixture.publish({ "apps/web/src/page.tsx": "web v3\n" }, "Not reviewed yet");
  const plan = await repo.prepare(reviewed);
  assert.equal(plan.upToDate, false);
  assert.equal(plan.count, 1);
  assert.equal(plan.impact.web, true);
  const result = await repo.fastForward(plan);
  assert.equal(fixture.git(fixture.checkout, "rev-parse", "HEAD"), reviewed);
  assert.notEqual(reviewed, later);
  assert.match(result.message, /Fast-forwarded main from \w{7} to \w{7} \(1 commit\)/);
  assert.equal(fs.readFileSync(path.join(fixture.checkout, "apps/web/src/page.tsx"), "utf8"), "web v2\n");
  const again = await repo.prepare(reviewed);
  assert.equal(again.upToDate, true);
});

test("workspace dependency graphs isolate Web updates and include changed shared consumers", async t => {
  const fixture = sandbox(t);
  const repo = fixture.updater();
  const manifest = { name: "fixture", private: true, workspaces: ["apps/api", "apps/web", "apps/cms/directus"], engines: { node: ">=22.12.0" } };
  const lock = { lockfileVersion: 3, packages: {
    "": { ...manifest },
    "apps/api": { dependencies: { backend: "1.0.0" } },
    "apps/web": { dependencies: { frontend: "1.0.0" } },
    "apps/cms/directus": { dependencies: { cms: "1.0.0" } },
    "node_modules/backend": { version: "1.0.0" },
    "node_modules/frontend": { version: "1.0.0", dependencies: { shared: "1.0.0" } },
    "node_modules/cms": { version: "1.0.0", dependencies: { shared: "1.0.0" } },
    "node_modules/shared": { version: "1.0.0" },
  } };
  const publish = async extra => {
    const plan = await repo.prepare(fixture.publish({ "package.json": JSON.stringify(manifest), "package-lock.json": JSON.stringify(lock), ...extra }));
    await repo.fastForward(plan);
    return plan;
  };
  await publish({ "apps/web/package.json": JSON.stringify(lock.packages["apps/web"]) });
  // Reproduce the reported update: an engine declaration plus Web lint tooling.
  manifest.engines.node = ">=22.13.0";
  lock.packages["apps/web"].devDependencies = { lint: "1.0.0" };
  lock.packages["node_modules/lint"] = { version: "1.0.0", dev: true };
  const web = await publish({ "apps/web/package.json": JSON.stringify(lock.packages["apps/web"]) });
  assert.deepEqual(web.impact, { manager: false, dependencies: true, schema: false, api: false, web: true,
    cms: false, cmsRuntime: false, rootOrCmsDependencies: false, deployment: false });

  lock.packages["node_modules/shared"].version = "2.0.0";
  const sharedTarget = fixture.publish({ "package-lock.json": JSON.stringify(lock) });
  await repo.fetch();
  const shared = await repo.prepare(sharedTarget);
  assert.deepEqual((await repo.status()).impact, shared.impact, "Preview and execution use the same dependency graph");
  assert.equal(shared.impact.cms, true);
  assert.equal(shared.impact.cmsRuntime && shared.impact.rootOrCmsDependencies, true);
  assert.equal(shared.impact.web, true);
  assert.equal(shared.impact.api, false);
  await repo.fastForward(shared);

  // A nested install can replace a hoisted dependency; removals also need reload.
  lock.packages["node_modules/frontend/node_modules/shared"] = { version: "3.0.0" };
  const nested = await publish();
  assert.equal(nested.impact.web, true);
  assert.equal(nested.impact.cms, false);
  delete lock.packages["node_modules/frontend/node_modules/shared"];
  assert.equal((await publish()).impact.web, true);

  const manifestOnly = await publish({ "apps/web/package.json": JSON.stringify({ dependencies: { frontend: "2.0.0" } }) });
  assert.equal(manifestOnly.impact.dependencies, true, "An edited manifest still installs even before its lockfile changes");
  assert.equal(manifestOnly.impact.cms, false);

  manifest.overrides = { shared: "3.0.0" };
  const root = await publish();
  assert.equal(root.impact.api && root.impact.web && root.impact.cms, true, "Root install overrides affect all services");
  assert.equal(root.impact.cmsRuntime && root.impact.rootOrCmsDependencies, true);
});

test("Windows combined updates separate CMS maintenance from migration prerequisites", async t => {
  const fixture = sandbox(t);
  const repo = fixture.updater({ platform: "win32" });
  const manifest = { private: true, workspaces: ["apps/api", "apps/web", "apps/cms/directus"] };
  const lock = { lockfileVersion: 3, packages: {
    "": { ...manifest }, "apps/api": {}, "apps/web": { dependencies: { shared: "^1" } },
    "apps/cms/directus": { dependencies: { shared: "^1" } }, "node_modules/shared": { version: "1.0.0" }
  } };
  await repo.fastForward(await repo.prepare(fixture.publish({
    ...Object.fromEntries(SCHEMA_FILES.map(file => [file, "initial schema\n"])),
    "scripts/manager-repo.cjs": fs.readFileSync(require.resolve("../scripts/manager-repo.cjs"), "utf8"),
    "package.json": JSON.stringify(manifest), "package-lock.json": JSON.stringify(lock)
  })));
  // Exercise the same status and stack entry points as service-control, with
  // real Git and checkpoints but no changes to installed services or packages.
  const dashboard = require.resolve("../scripts/manager-dashboard.cjs");
  const context = vm.createContext({
    require: createRequire(dashboard), __dirname: path.join(fixture.checkout, "scripts"), module: { exports: {} },
    process: { platform: "win32", pid: process.pid, execPath: process.execPath, env: { ...fixture.env, MANAGER_WEB_MODE: "development" } },
    console, Buffer, URL, AbortSignal, fetch, setTimeout, clearTimeout
  });
  vm.runInContext(fs.readFileSync(dashboard, "utf8"), context);
  const controller = context.module.exports;
  const calls = [];
  context.handleAction = async (id, action) => calls.push(id + ":" + action);
  context.getProcessServiceStatus = async () => ({ running: true, healthy: true });
  context.installAppDependencies = async () => calls.push("install");
  context.preflightLocalSchema = async () => ({});
  context.waitForProcessHealth = async () => {};
  context.upgradeCmsSchema = async () => calls.push("migrate");
  const review = async files => {
    fixture.publish(files);
    await controller.handleRepoFetch();
    return controller.repoStatus();
  };
  const update = () => controller.withOperation("pull-update", () => controller.handleStackAction("pull-update"));

  manifest.scripts = { lint: "check-web" };
  const scripts = await review({ "package.json": JSON.stringify(manifest), "apps/web/src/page.tsx": "web v2\n" });
  assert.equal(scripts.impact.cms, true);
  assert.equal(scripts.impact.cmsRuntime, false);
  assert.equal(scripts.updateBlockReason, "");
  assert.match((await update()).message, /updated API \+ Web\. Restart Directus CMS\.$/);
  assert.deepEqual(calls.splice(0), ["web:stop", "api:stop", "install", "api:start", "web:start"]);

  lock.packages["node_modules/shared"].version = "1.1.0";
  const shared = await review({ "package-lock.json": JSON.stringify(lock) });
  assert.equal(shared.impact.cmsRuntime, true);
  assert.equal(shared.updateBlockReason, "");
  assert.match((await update()).message, /Verify root\/CMS dependencies and install any remaining changes before restarting CMS\. Restart Directus CMS\.$/);
  assert.deepEqual(calls.splice(0), ["web:stop", "api:stop", "install", "api:start", "web:start"]);

  manifest.scripts.lint = "check-web-v2";
  const schema = await review({ "package.json": JSON.stringify(manifest), "scripts/directus-asset-presets.cjs": "schema v2\n" });
  assert.equal(schema.impact.schema, true);
  assert.equal(schema.updateBlockReason, "");
  assert.match((await update()).message, /Applied required CMS schema upgrades\. Restart Directus CMS\.$/);
  assert.deepEqual(calls.splice(0), ["web:stop", "api:stop", "install", "migrate", "api:start", "web:start"]);

  // A new root package can be required by the incoming migration even
  // when it isn't part of the Directus workspace's dependency graph.
  const rootManifest = { ...manifest, dependencies: { migration: "1.0.0" } };
  const rootLock = structuredClone(lock);
  rootLock.packages[""].dependencies = rootManifest.dependencies;
  rootLock.packages["node_modules/migration"] = { version: "1.0.0" };
  const root = await review({ "package.json": JSON.stringify(rootManifest), "package-lock.json": JSON.stringify(rootLock),
    "scripts/directus-asset-presets.cjs": "schema v3\n" });
  assert.equal(root.impact.rootOrCmsDependencies, true);
  assert.match(root.updateBlockReason, /Pull only.*restart CMS.*Apply schema/);
  await assert.rejects(update(), { statusCode: 409, message: root.updateBlockReason });
  assert.deepEqual(calls, []);

  // The next reviewed diff has just the schema change and an extension.
  const mixed = await review({ "package.json": JSON.stringify(manifest), "package-lock.json": JSON.stringify(lock),
    "apps/cms/directus/extensions/fixture/index.js": "extension v2\n" });
  assert.equal(mixed.impact.rootOrCmsDependencies, false);
  assert.match(mixed.updateBlockReason, /Pull only.*restart CMS.*Apply schema/);
  await assert.rejects(update(), { statusCode: 409, message: mixed.updateBlockReason });
  assert.deepEqual(calls, []);
  assert.equal(fixture.git(fixture.checkout, "rev-parse", "HEAD"), schema.upstreamHead.hash);
});

test("keeps unrelated local edits and refuses edits the update would overwrite", async t => {
  const fixture = sandbox(t);
  // Servers customize tracked deployment files; an unrelated update keeps them.
  fixture.write(fixture.checkout, "deployment/docker/compose.yaml", "server customization\n");
  const first = fixture.publish({ "apps/web/src/page.tsx": "web v2\n" });
  const repo = fixture.updater();
  await repo.fastForward(await repo.prepare(first));
  assert.equal(fixture.git(fixture.checkout, "rev-parse", "HEAD"), first);
  assert.equal(fs.readFileSync(path.join(fixture.checkout, "deployment/docker/compose.yaml"), "utf8"), "server customization\n");

  const second = fixture.publish({ "deployment/docker/compose.yaml": "upstream compose\n" });
  await repo.fetch();
  const status = await repo.status();
  assert.deepEqual(status.conflicts, ["deployment/docker/compose.yaml"]);
  await assert.rejects(repo.prepare(second), error => error.statusCode === 409 && /deployment\/docker\/compose\.yaml would be overwritten.*never discards/.test(error.message));
  assert.equal(fixture.git(fixture.checkout, "rev-parse", "HEAD"), first);
  assert.equal(fs.readFileSync(path.join(fixture.checkout, "deployment/docker/compose.yaml"), "utf8"), "server customization\n");
});

test("an untracked file in the way fails verification before anything changes", async t => {
  const fixture = sandbox(t);
  const target = fixture.publish({ "apps/api/src/new-module.cjs": "upstream\n" });
  fixture.write(fixture.checkout, "apps/api/src/new-module.cjs", "local draft\n");
  const repo = fixture.updater();
  await assert.rejects(repo.prepare(target), /untracked working tree files would be overwritten|would be overwritten/);
  assert.equal(fs.readFileSync(path.join(fixture.checkout, "apps/api/src/new-module.cjs"), "utf8"), "local draft\n");
  assert.equal(fixture.git(fixture.checkout, "status", "--porcelain", "--untracked-files=no"), "");
});

test("ignored local files block preflight and remain protected after preflight", async t => {
  const fixture = sandbox(t);
  const filename = "deployment/local-settings";
  fixture.write(fixture.checkout, ".git/info/exclude", filename + "\n");
  fixture.write(fixture.checkout, filename, "keep this local configuration");
  const target = fixture.publish({ [filename]: "upstream configuration" });
  const repo = fixture.updater();
  await assert.rejects(repo.prepare(target), { statusCode: 409 });
  fs.renameSync(path.join(fixture.checkout, filename), path.join(fixture.dir, "saved"));
  const plan = await repo.prepare(target);
  fs.renameSync(path.join(fixture.dir, "saved"), path.join(fixture.checkout, filename));
  await assert.rejects(repo.fastForward(plan), /overwritten/);
  assert.equal(fs.readFileSync(path.join(fixture.checkout, filename), "utf8"), "keep this local configuration");
  assert.equal(fixture.git(fixture.checkout, "rev-parse", "HEAD"), plan.from);
});

test("rejects a deleted upstream even when its tracking ref still exists", async t => {
  const f = sandbox(t);
  const target = f.publish({ "README.md": "reviewed" });
  f.git(f.author, "push", "origin", "HEAD:release");
  f.git(f.checkout, "fetch"); f.git(f.checkout, "branch", "--set-upstream-to=origin/release");
  f.git(f.author, "push", "origin", "--delete", "release");
  assert.equal(f.git(f.checkout, "rev-parse", "origin/release"), target);
  await assert.rejects(f.updater().prepare(target), /remote ref.*release/);
});

test("preflight protects ignored files on either side of a file/directory replacement", async t => {
  for (const [incoming, local] of [["runtime", "runtime/settings.env"], ["runtime/settings.env", "runtime"]]) {
    const f = sandbox(t), repo = f.updater();
    f.write(f.checkout, ".git/info/exclude", "runtime\n");
    f.write(f.checkout, local, "private configuration");
    const target = f.publish({ [incoming]: "upstream version" });
    await assert.rejects(repo.prepare(target), { statusCode: 409 });
    assert.equal(fs.readFileSync(path.join(f.checkout, local), "utf8"), "private configuration");
  }
});

test("a different branch at the verified commit must not be updated", async t => {
  const f = sandbox(t);
  const target = f.publish({ "README.md": "update" });
  const repo = f.updater(), plan = await repo.prepare(target);
  f.git(f.checkout, "switch", "-c", "other");
  await assert.rejects(repo.fastForward(plan), { statusCode: 409 });
  assert.equal(f.git(f.checkout, "rev-parse", "other"), plan.from);
  assert.equal(f.git(f.checkout, "rev-parse", "main"), plan.from);
});

test("refuses diverged branches, rewritten history, detached HEAD and malformed targets", async t => {
  const fixture = sandbox(t);
  const repo = fixture.updater();
  await assert.rejects(repo.prepare("--upload-pack=touch /tmp/x"), error => error.statusCode === 400);

  const remoteOnly = fixture.publish({ "README.md": "remote\n" });
  fixture.write(fixture.checkout, "README.md", "local commit\n");
  fixture.git(fixture.checkout, "commit", "--quiet", "-am", "Local only");
  await assert.rejects(repo.prepare(remoteOnly), /local commits that are not on origin\/main.*only fast-forwards/);
  fixture.git(fixture.checkout, "reset", "--quiet", "--hard", "origin/main~1");

  // The reviewed commit disappears from upstream after a force push.
  fixture.git(fixture.author, "reset", "--quiet", "--hard", "HEAD~1");
  const replacement = fixture.publish({ "README.md": "rewritten\n" }, "Rewritten", "--force");
  await assert.rejects(repo.prepare(remoteOnly), /no longer on origin\/main/);
  assert.equal((await repo.prepare(replacement)).upToDate, false);

  fixture.git(fixture.checkout, "checkout", "--quiet", "--detach");
  await assert.rejects(repo.prepare(replacement), /HEAD is detached/);
});

test("never waits for prompts, keeps polling lock-free and redacts remote credentials", async t => {
  const fixture = sandbox(t);
  fixture.git(fixture.checkout, "remote", "set-url", "origin", "https://user:secret-token@example.invalid/repo.git");
  const calls = [];
  const spy = (file, args, options, callback) => { calls.push({ args, env: options.env }); return execFile(file, args, options, callback); };
  const repo = fixture.updater({ execFile: spy, fetchTimeoutMs: 20000 });
  const status = await repo.status();
  assert.equal(status.remote, "https://example.invalid/repo.git");
  assert.doesNotMatch(JSON.stringify(status), /secret-token/);
  assert.ok(calls.every(call => call.env.GIT_TERMINAL_PROMPT === "0" && call.env.GCM_INTERACTIVE === "never" && call.env.GIT_OPTIONAL_LOCKS === "0"));
  await assert.rejects(repo.fetch());
  const fetchCall = calls.find(call => call.args[0] === "fetch");
  assert.equal(fetchCall.env.GIT_SSH_COMMAND, "ssh -o BatchMode=yes");
  assert.equal(fetchCall.env.GIT_OPTIONAL_LOCKS, undefined);
  assert.doesNotMatch(fs.readFileSync(path.join(fixture.checkout, "logs/git.out.log"), "utf8"), /secret-token/);

  // An administrator's own SSH client choice is respected.
  fixture.git(fixture.checkout, "config", "core.sshCommand", "ssh -i /keys/deploy");
  calls.length = 0;
  await assert.rejects(repo.fetch());
  assert.equal(calls.find(call => call.args[0] === "fetch").env.GIT_SSH_COMMAND, undefined);
});

test("explains missing Git, timeouts and untrusted ownership", async t => {
  const fixture = sandbox(t);
  const fail = error => (file, args, options, callback) => callback(Object.assign(new Error("fixture"), error), "", error.stderr || "");
  let repo = fixture.updater({ execFile: fail({ code: "ENOENT" }) });
  assert.match((await repo.status()).error, /Git was not found.*MANAGER_GIT_PATH/);
  repo = fixture.updater({ execFile: fail({ code: 128, stderr: "fatal: detected dubious ownership in repository at '/srv/repo'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory /srv/repo" }) });
  assert.match((await repo.status()).error, /another account owns it[\s\S]*safe\.directory \/srv\/repo/);
  let call = 0;
  const slowFetch = (file, args, options, callback) => args[0] === "fetch"
    ? callback(Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" }), "", "")
    : (call++, execFile(file, args, options, callback));
  repo = fixture.updater({ execFile: slowFetch, fetchTimeoutMs: 1000 });
  await assert.rejects(repo.fetch(), /git fetch did not finish within 1 s/);
  assert.ok(call > 0);
  assert.match(fs.readFileSync(path.join(fixture.checkout, "logs/git.err.log"), "utf8"), /did not finish/);
});
