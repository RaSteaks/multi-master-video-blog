const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
const { test } = require("node:test");
const sourcePath = path.join(__dirname, "manager-dashboard.cjs");
const source = fs.readFileSync(sourcePath, "utf8");
function harness(root = path.resolve(__dirname, ".."), env = {}, platform = "win32", execFile, modules = {}) {
  const requireModule = createRequire(sourcePath);
  // execFile alone, or a { execFile, spawn } stand-in for the whole module.
  const childProcess = typeof execFile === "function" ? { execFile } : execFile;
  const context = vm.createContext({ require: id => id === "node:child_process" && childProcess ? childProcess : modules[id] ?? requireModule(id), module: { exports: {} }, __dirname: path.join(root, "scripts"),
    process: { env: { ...process.env, ...env }, pid: process.pid, execPath: process.execPath, platform, uptime: process.uptime }, console, Buffer, URL, AbortSignal, fetch, setTimeout, clearTimeout });
  vm.runInContext(source, context);
  // A VM require wrapper has no cache for snapshotLoadedCode to enumerate.
  const contract = "scripts/manager-repo.cjs";
  if (fs.existsSync(path.join(root, contract))) {
    const hash = require("node:crypto").createHash("sha256").update(fs.readFileSync(path.join(__dirname, "manager-repo.cjs"))).digest("hex");
    vm.runInContext("loadedCode", context).set(contract, { hash, file: path.join(root, contract), seen: {} });
  }
  return { context, run: (code) => vm.runInContext(code, context) };
}

test("module import does not start an HTTP listener", () => {
  assert.equal(require("./manager-dashboard.cjs").server.listening, false);
});

test("the saved role scopes boot, stack control and logs without running services on selection", async t => {
  const { bootCommand } = require("./windows-boot.cjs");
  const root = temporaryRoot(t);
  const manager = harness(root);
  manager.run('var calls=[]; handleAction=async (id,action)=>{calls.push(id+":"+action); return {message:"ok"}};');
  await manager.run('changeRole({previous:"primary",role:"combined"})');
  assert.equal(manager.run("calls.length"), 0);
  assert.equal(harness(root).run('managerStatus().role'), "combined");
  await assert.rejects(manager.run('changeRole({previous:"primary",role:"worker"})'), { statusCode: 409 });
  await manager.run('handleStackAction("start-all")');
  assert.equal(manager.run('calls.join()'), "postgres:start,cms:start,worker:start,api:start,web:start");
  await manager.run('calls=[];handleStackAction("start-primary")');
  assert.equal(manager.run('calls.join()'), "postgres:start,cms:start,api:start,web:start");
  await manager.run('calls=[];handleStackAction("stop-processes")');
  assert.equal(manager.run('calls.join()'), "web:stop,api:stop,worker:stop,cms:stop");
  await manager.run('changeRole({previous:"combined",role:"worker"})');
  await manager.run('calls=[]; handleStackAction("start-all")');
  assert.equal(manager.run('calls.join()'), "worker:start");
  await assert.rejects(manager.run('handleStackAction("start-primary")'), { statusCode: 409 });
  assert.equal(await manager.run('getDatabaseStatus()'), null);
  assert.equal((await manager.run('readServiceLogs("worker")')).files.stdout, path.join("logs", "worker.out.log"));
  assert.equal(bootCommand("primary", "worker"), null);
  assert.equal(bootCommand("worker", "primary"), null);
  assert.deepEqual(bootCommand("worker", "combined"), ["apps/api/src/server.cjs", "--video-worker", "--managed", "--worker-config"]);
  assert.throws(() => bootCommand("user-command", "combined"));
  manager.run('workerManager.startupStatus=async()=>({enabled:true})');
  await assert.rejects(manager.run('changeRole({previous:"worker",role:"primary"})'), /自启/);
  assert.equal(harness(root).run("serverRole"), "worker");
});

test("a systemd worker-only checkout restarts a failed worker update without a CMS connection", async t => {
  const root = temporaryRoot(t);
  const { run, context } = harness(root, { MANAGER_SERVER_ROLE: "worker" }, "linux");
  context.unit = { LoadState: "loaded", WorkingDirectory: root, User: "node", ActiveState: "active",
    ExecStart: "/usr/bin/node apps/api/src/server.cjs --video-worker --managed" };
  run('var calls=[],broken=true;workerManager.assertIdle=async()=>null;readUnit=async name=>{if(name!=="video-blog-worker.service")throw Error("primary probed");return unit};' +
    'handleAction=async (id,action)=>{calls.push(id+":"+action);if (broken && action==="start") throw Error("worker health failed")};' +
    'repoUpdater.fastForward=async()=>({message:"changed"});' +
    'var update=()=>pullSystemdCheckout({to:"a".repeat(40),upToDate:!broken,impact:broken?{api:true,web:true,cms:true,schema:true}:{}},false);');
  await assert.rejects(run("update()"), /worker health failed/);
  const pending = await run("readSchemaUpdate()");
  assert.deepEqual(Array.from(pending.pending.running), ["worker"]);
  assert.equal(pending.deferredSchema, true);
  await run("broken=false;update()");
  assert.equal(run("calls.join()"), "worker:stop,worker:start,worker:stop,worker:start");
  assert.equal((await run("readSchemaUpdate()")).pending, null);
});

test("publishing settings follow the API unit's final environment file, independently of the checkout", async t => {
  const root = temporaryRoot(t);
  const file = path.join(root, "api.env");
  fs.writeFileSync(file, "PORT=8060\nUPLOAD_API_TOKEN=previous\nARTICLE_API_TOKEN=\n", { mode: 0o640 });
  const { context, run } = harness(root, { API_ENV_FILE: file }, "linux");
  const unit = { LoadState: "loaded", EnvironmentFiles: file + " (ignore_errors=no) /other.env (ignore_errors=no)" };
  context.readUnit = async () => unit;
  let restarts = 0;
  context.handleAction = async () => { restarts++; };
  const value = "temporary-upload-publishing-value";
  const save = () => context.handleUploadTokenChange({ uploadToken: value, articleUsesUploadToken: true });
  await assert.rejects(save(), { statusCode: 409 });
  assert.equal(restarts, 0);
  assert.match(fs.readFileSync(file, "utf8"), /UPLOAD_API_TOKEN=previous/);
  assert.ok(run("uploadTokenStatus(false)").blocked);

  unit.EnvironmentFiles = "/resources.env (ignore_errors=no) " + file + " (ignore_errors=no)";
  context.fetch = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:8060/health");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers["X-Upload-Token"], value);
    assert.equal(options.headers["X-Article-Token"], value);
    assert.equal(options.headers["X-Verify-Publishing"], "shared");
    return Response.json({ publishingVerified: true });
  };
  const result = await save();
  assert.equal(restarts, 1);
  assert.equal(result.verified, true);
  assert.equal(result.uploadTokens.path, file);
  assert.equal(result.uploadTokens.tokens[1].inherited, true);
  assert.ok(!JSON.stringify(result).includes(value));
  assert.equal(fs.readFileSync(file, "utf8"), "PORT=8060\nUPLOAD_API_TOKEN=" + value + "\nARTICLE_API_TOKEN=\n");
  assert.equal(fs.existsSync(path.join(root, "apps/api/.env")), false);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});

test("Linux publishing credentials follow a checkout API without an external environment file", async t => {
  const root = temporaryRoot(t);
  const file = path.join(root, "apps/api/.env");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "export PORT=8060\nUPLOAD_API_TOKEN=previous\n");
  const { context } = harness(root, {}, "linux");
  delete context.process.env.API_ENV_FILE;
  const unit = { LoadState: "loaded", User: "admin", WorkingDirectory: root, EnvironmentFiles: "" };
  context.readUnit = async () => unit;
  context.handleAction = async () => {};
  context.fetch = async () => Response.json({ publishingVerified: true });
  const status = context.uploadTokenStatus(await context.apiTokenFile(unit));
  assert.equal(status.path, "apps/api/.env");
  assert.equal(status.tokens[0].configured, true);
  const token = "checkout-publishing-token-test";
  const result = await context.handleUploadTokenChange({ uploadToken: token, articleUsesUploadToken: true });
  assert.equal(result.uploadTokens.path, status.path);
  assert.ok(!JSON.stringify(result).includes(token));
  assert.equal(require("node:util").parseEnv(fs.readFileSync(file, "utf8")).UPLOAD_API_TOKEN, token);
  unit.EnvironmentFiles = "/custom/other.env";
  await assert.rejects(context.handleUploadTokenChange({ uploadToken: token }), { statusCode: 409 });
});

test("stopping article token sharing requires an explicit replacement before any write or restart", async t => {
  const root = temporaryRoot(t);
  const { context } = harness(root);
  delete context.process.env.UPLOAD_API_TOKEN;
  delete context.process.env.ARTICLE_API_TOKEN;
  const file = path.join(root, "apps/api/.env");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = "UPLOAD_API_TOKEN=previous\nARTICLE_API_TOKEN=\n";
  fs.writeFileSync(file, original);
  let restarts = 0;
  context.handleAction = async () => { restarts++; };
  const change = { uploadToken: "replacement-media-fixture-token", articleUsesUploadToken: false };
  await assert.rejects(context.handleUploadTokenChange(change), { statusCode: 400, message: /separate article token/ });
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(restarts, 0);

  const articleToken = "replacement-article-fixture-token";
  context.fetch = async (url, options) => {
    assert.equal(options.headers["X-Verify-Publishing"], "separate");
    assert.equal(options.headers["X-Article-Token"], articleToken);
    assert.equal(options.headers["X-Upload-Token"], change.uploadToken);
    return Response.json({ publishingVerified: true });
  };
  const result = await context.handleUploadTokenChange({ ...change, articleToken });
  assert.equal(restarts, 1);
  assert.equal(result.verified, true);
  assert.equal(result.uploadTokens.tokens[1].inherited, false);
});

test("token writes are private, reject inherited overrides and distinguish a restart from activation", async t => {
  const root = temporaryRoot(t);
  const { context } = harness(root, { UPLOAD_API_TOKEN: "inherited" });
  const file = path.join(root, "apps/api/.env");
  const save = () => context.handleUploadTokenChange({ uploadToken: "temporary-upload-publishing-value" });
  context.handleAction = async () => { throw new Error("fixture restart failed"); };
  await assert.rejects(save(), { statusCode: 409 });
  assert.equal(fs.existsSync(file), false);
  delete context.process.env.UPLOAD_API_TOKEN;
  delete context.process.env.ARTICLE_API_TOKEN;
  await assert.rejects(save(), { statusCode: 502, restartOk: false });
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  context.handleAction = async () => {};
  for (const response of [Response.json({ status: "ok" }), new Response(null, { status: 401 })]) {
    context.fetch = async () => response;
    await assert.rejects(save(), { statusCode: 502, restartOk: true, message: /activation is unconfirmed/ });
  }
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [".env"]);
});

test("rejects concurrent operations and releases lock after failure", async (t) => {
  const root = temporaryRoot(t);
  const { withOperation } = harness(root).context.module.exports;
  let unblock;
  const held = new Promise(resolve => { unblock = resolve; });
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const first = withOperation("test", async () => { entered(); await held; throw new Error("test failure"); });
  const rejected = assert.rejects(first, /test failure/);
  await ready;
  await assert.rejects(withOperation("overlap", async () => {}), e => e.statusCode === 409);
  const { run } = harness(root);
  await assert.rejects(run('withOperation("separate-instance", async () => {})'), e => e.statusCode === 409);
  unblock();
  await rejected;
  assert.equal(await withOperation("next", async () => 42), 42);
});

test("production rebuild stops before building; development rejects misleading build action", async () => {
  const { run } = harness();
  run('var calls = []; stopProcessService = async () => calls.push("stop"); buildWeb = async () => calls.push("build"); startProcessService = async () => calls.push("start");');
  run('currentWebMode = "production"');
  await run('handleAction("web", "rebuild-restart")');
  assert.equal(run('calls.join(",")'), 'stop,build,start');
  run('calls = []; currentWebMode = "development"');
  await assert.rejects(run('handleAction("web", "rebuild-restart")'), /Production mode/);
  assert.equal(run('calls.join(",")'), '');
});

test("ordinary production restart reuses a build and missing build gives an actionable error", async t => {
  const { run } = harness(temporaryRoot(t));
  run('currentWebMode="production"; var calls=[]; stopProcessService=async()=>calls.push("stop"); startProcessService=async()=>calls.push("start"); buildWeb=async()=>{throw new Error("must not build")};');
  await run('handleAction("web","restart")');
  assert.equal(run('calls.join(",")'), 'stop,start');
  const second = harness(temporaryRoot(t));
  second.run('currentWebMode="production"; getPortOwners=async()=>[]; buildWeb=async()=>{throw new Error("must not build")};');
  await assert.rejects(second.run('startProcessService(serviceMap.get("web"))'), /No production Web build.*Build \+ Restart/);
});

test("update stops API/Web before installing, builds only in production, then starts in dependency order", async t => {
  const { run } = harness(temporaryRoot(t));
  run('currentWebMode="production"; var calls=[]; handleAction=async(id,action)=>{calls.push(id+":"+action);return {message:"ok"}}; installAppDependencies=async()=>calls.push("install"); buildWeb=async()=>calls.push("build");');
  await run('handleStackAction("refresh-app")');
  assert.equal(run('calls.join(",")'), 'web:stop,api:stop,install,build,api:start,web:start');
  run('calls=[]; currentWebMode="development";');
  await run('handleStackAction("refresh-app")');
  assert.equal(run('calls.join(",")'), 'web:stop,api:stop,install,api:start,web:start');
});

test("application update records every completed step and never advances past a failure", async t => {
  const expected = ['web:stop', 'api:stop', 'app-dependencies:install', 'web:build', 'api:start', 'web:start'];
  for (const failure of expected) {
    const { run, context } = harness(temporaryRoot(t), { MANAGER_WEB_MODE: "production" });
    context.failure = failure;
    run('currentWebMode="production"; var calls=[]; var invoke=async(key)=>{calls.push(key);if(key===failure)throw new Error("fixture failure");return {message:"ok"}}; stopProcessService=async(s)=>invoke(s.id+":stop"); startProcessService=async(s)=>invoke(s.id+":start"); installAppDependencies=async()=>invoke("app-dependencies:install"); buildWeb=async()=>invoke("web:build");');
    await assert.rejects(run('withOperation("refresh-app",()=>handleStackAction("refresh-app"))'), error => {
      assert.equal(error.results.length, expected.indexOf(failure) + 1);
      assert.equal(error.results.at(-1).ok, false);
      return /fixture failure/.test(error.message);
    });
    assert.equal(run('calls.join(",")'), expected.slice(0, expected.indexOf(failure) + 1).join(','));
    const journal = await run('operationJournal.read()');
    assert.equal(journal.state, 'failed');
    assert.equal(journal.steps.at(-1).state, 'failed');
    assert.equal(journal.steps.at(-1).serviceId + ':' + journal.steps.at(-1).phase, failure);
  }
});

test("dependency install waits for scoped npm with build tools, logs output, and propagates failures", async t => {
  const root = temporaryRoot(t);
  const { run } = harness(root);
  run('var command; runPowerShell=async(value)=>{command=value;return "0"};');
  await run('installAppDependencies()');
  const command = run('command');
  assert.match(command, /-FilePath 'npm\.cmd'/);
  assert.match(command, /'install','--workspace=@multi-master-video-blog\/api','--workspace=@multi-master-video-blog\/web'/);
  assert.match(command, /'--include-workspace-root=false','--include=dev','--no-audit','--no-fund'/);
  assert.match(command, /-Wait -PassThru/);
  assert.ok(command.includes(root));
  assert.match(command, /app\.dependencies\.out\.log/);
  assert.match(command, /app\.dependencies\.err\.log/);
  assert.doesNotMatch(command, /'ci'|--ignore-scripts|--workspace=.*cms/);
  fs.writeFileSync(path.join(root, 'logs/app.dependencies.err.log'), 'fixture install failure');
  assert.equal((await run('readServiceLogs("app-dependencies")')).stderr, 'fixture install failure');
  for (const result of ['1', '']) {
    run(`runPowerShell=async()=>${JSON.stringify(result)}`);
    await assert.rejects(run('installAppDependencies()'), /API and Web remain stopped.*app.dependencies.err.log/);
  }
});

test("update installs newly declared workspace dependencies with real npm and retains CMS/root packages", { skip: !process.env.npm_execpath }, async t => {
  const root = temporaryRoot(t);
  const execFile = require('node:util').promisify(require('node:child_process').execFile);
  const writePackage = (directory, data) => {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
    fs.writeFileSync(path.join(root, directory, 'package.json'), JSON.stringify(data));
  };
  for (const name of ['runtime-fixture', 'build-fixture', 'cms-fixture', 'manager-fixture']) {
    writePackage('packages/' + name, { name, version: '1.0.0', main: 'index.cjs' });
    fs.writeFileSync(path.join(root, 'packages', name, 'index.cjs'), `module.exports=${JSON.stringify(name)};`);
  }
  writePackage('.', { private: true, workspaces: ['apps/*'], dependencies: { 'manager-fixture': 'file:packages/manager-fixture' } });
  for (const id of ['api', 'web', 'cms']) writePackage('apps/' + id, { name: '@multi-master-video-blog/' + id, version: '1.0.0',
    ...(id === 'cms' ? { dependencies: { 'cms-fixture': 'file:../../packages/cms-fixture' } } : {}) });
  const npm = args => execFile(process.execPath, [process.env.npm_execpath, ...args, '--offline', '--cache', path.join(root, 'npm-cache')],
    { cwd: root, env: { ...process.env, NODE_ENV: 'production' }, timeout: 30000 });
  await npm(['install', '--no-audit', '--no-fund']);
  for (const id of ['api', 'web']) writePackage('apps/' + id, { name: '@multi-master-video-blog/' + id, version: '1.0.0',
    dependencies: { 'runtime-fixture': 'file:../../packages/runtime-fixture' },
    ...(id === 'web' ? { devDependencies: { 'build-fixture': 'file:../../packages/build-fixture' } } : {}) });
  const { run, context } = harness(root);
  // Translate only the Windows launch boundary; execute the actual generated npm
  // arguments against local fixtures, with no registry or installed-service access.
  context.runPowerShell = async command => {
    const args = [...command.match(/-ArgumentList @\((.*?)\) -WorkingDirectory/)[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
    await npm(args);
    return '0';
  };
  await run('installAppDependencies()');
  for (const id of ['api', 'web']) {
    const localRequire = createRequire(path.join(root, 'apps', id, 'package.json'));
    assert.equal(localRequire('runtime-fixture'), 'runtime-fixture');
    if (id === 'web') assert.equal(localRequire('build-fixture'), 'build-fixture');
  }
  assert.equal(createRequire(path.join(root, 'apps/cms/package.json'))('cms-fixture'), 'cms-fixture');
  assert.equal(createRequire(path.join(root, 'package.json'))('manager-fixture'), 'manager-fixture');
});

test("accepted operations expose progress and survive an independent observer", async t => {
  const root=temporaryRoot(t), { run, context }=harness(root);
  let release;
  context.blocked=new Promise(resolve=>{release=resolve});
  const accepted=await run('beginManagedOperation("api:restart",()=>serviceStep(serviceMap.get("api"),"start",async()=>{await blocked; return {message:"healthy"}}))');
  assert.equal(accepted.state,"running");
  const observer=harness(root);
  const running=await observer.run('operationJournal.read()');
  assert.equal(running.id,accepted.id);
  assert.equal(running.state,"running");
  await assert.rejects(observer.run('beginManagedOperation("overlap",async()=>{})'), error=>error.statusCode===409);
  release();
  // Poll the durable outcome, not arbitrary sleep-based execution assumptions.
  let outcome;
  for(let attempt=0;attempt<100;attempt++) {
    outcome=await observer.run('operationJournal.read()');
    if(outcome.state!=="running") break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(outcome.state,"succeeded");
  assert.equal(outcome.steps[0].state,"succeeded");
});

test("failed operations keep step outcomes without storing secret result fields", async t => {
  const root=temporaryRoot(t), {run}=harness(root);
  await assert.rejects(run('withOperation("test",()=>serviceStep(serviceMap.get("api"),"start",async()=>{throw new Error("unhealthy")}))'),/unhealthy/);
  let result=await run('operationJournal.read()');
  assert.equal(result.state,"failed"); assert.equal(result.steps[0].state,"failed");
  await run('withOperation("test",async()=>({message:"done",token:"secret-value"}))');
  result=await run('operationJournal.read()');
  assert.doesNotMatch(JSON.stringify(result),/secret-value/);
  fs.writeFileSync(path.join(root,"logs/service-operation.json"),JSON.stringify({...result,state:"running"}));
  assert.equal((await run('operationJournal.read()')).state,"interrupted");
});

test("HTTP accepts a service operation before completion and exposes its final failure", async t => {
  const {run,context}=harness(temporaryRoot(t), { MANAGER_AUTH_PASSWORD: "fixture-only" });
  // The fixture isolates HTTP dispatch from authentication tests and real OS services.
  run('isAuthenticated=()=>true; requireManagerMutation=()=>{};');
  let unblock;context.gate=new Promise(resolve=>{unblock=resolve});
  run('handleAction=async()=>{await gate; throw new Error("fixture startup failed")};');
  const server=context.module.exports.server;
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  const response=await fetch(base+'/api/services/api/restart',{method:'POST'});
  assert.equal(response.status,202);
  const {operation}=await response.json();
  const overlap=await fetch(base+'/api/services/web/start',{method:'POST'});
  assert.equal(overlap.status,409);
  assert.equal((await fetch(base+'/api/services/api/invalid',{method:'POST'})).status,400);
  assert.equal((await fetch(base+'/api/services/unknown/start',{method:'POST'})).status,404);
  unblock();
  let final;
  for(let n=0;n<100;n++){
    final=(await (await fetch(base+'/api/operations/'+operation.id)).json()).operation;
    if(final.state!=='running')break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(final.state,'failed'); assert.match(final.message,/fixture startup failed/);
});

test("all four service aliases and stack aliases use the shared controller", () => {
  const scripts=require('../package.json').scripts;
  for(const id of ['postgres','cms','api','web']) for(const action of ['start','stop','restart','status','health']) {
    assert.equal(scripts[id+':'+action],`node scripts/service-control.cjs ${id} ${action}`);
  }
  assert.equal(scripts['services:update'],'node scripts/service-control.cjs stack refresh-app');
});

test("failed build never starts the web service", async () => {
  const { run } = harness();
  run('var started = false; currentWebMode = "production"; stopProcessService = async () => {}; buildWeb = async () => { throw new Error("build failed") }; startProcessService = async () => { started = true };');
  await assert.rejects(run('handleAction("web", "rebuild-restart")'), /build failed/);
  assert.equal(run('started'), false);
});

test("mode change persists only after health succeeds", async () => {
  const { run } = harness();
  run('var calls = []; currentWebMode = "development"; stopProcessService = async () => calls.push("stop"); buildWeb = async () => calls.push("build"); startProcessService = async () => calls.push("start:" + currentWebMode); setRootEnvValue = () => calls.push("persist");');
  await run('handleWebModeChange("production")');
  assert.equal(run('calls.join(",")'), 'stop,build,start:production,persist');
});

test("mode switch startup failure restores previous mode without saving", async () => {
  const { run } = harness();
  run('var calls = []; currentWebMode = "development"; stopProcessService = async () => calls.push("stop"); buildWeb = async () => {}; setRootEnvValue = () => { throw new Error("must not save") }; startProcessService = async () => { calls.push(currentWebMode); if (currentWebMode === "production") throw new Error("unhealthy") };');
  await assert.rejects(run('handleWebModeChange("production")'), /Previous mode restored/);
  assert.equal(run('currentWebMode'), 'development');
  assert.equal(run('calls.join(",")'), 'stop,production,stop,development');
});

test("occupied but unhealthy port is not startup success", async () => {
  const { run } = harness();
  run('getPortOwners = async () => [123]; waitForProcessHealth = async () => { throw new Error("unhealthy listener") };');
  await assert.rejects(run('startProcessService(serviceMap.get("api"))'), /unhealthy listener/);
});

test("startup stops at failed dependency; stop-all still attempts all services", async () => {
  const { run } = harness();
  run('var calls = []; handleAction = async (id) => { calls.push(id); if (id === "cms") throw new Error("failed"); return { message: "ok" } };');
  await assert.rejects(run('runStackActions(["postgres", "cms", "api", "web"], "start")'));
  assert.equal(run('calls.join(",")'), 'postgres,cms');
  run('calls = []');
  await assert.rejects(run('runStackActions(["web", "api", "cms", "postgres"], "stop")'));
  assert.equal(run('calls.join(",")'), 'web,api,cms,postgres');
});

test("HTTP health timeout aborts an unresponsive server", async () => {
  const http = require("node:http");
  const server = http.createServer(() => {});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { run } = harness();
    const result = await run('checkHttp("http://127.0.0.1:' + server.address().port + '", 50)');
    assert.equal(result.ok, false);
    assert.ok(result.elapsed < 2000);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("Web status polling skips the page render while startup checks the homepage", async t => {
  const requests = [];
  const server = require("node:http").createServer((req, res) => {
    requests.push([req.method, req.url]);
    res.writeHead(200).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const { run } = harness();
  run(`serviceMap.get("web").healthUrl = "http://127.0.0.1:${server.address().port}/"`);
  assert.equal((await run('pollServiceHealth(serviceMap.get("web"))')).ok, true);
  assert.equal((await run('waitForProcessHealth(serviceMap.get("web"))')).ok, true);
  assert.deepEqual(requests, [["HEAD", "/favicon.ico"], ["GET", "/"]]);
});

test("rendered browser script parses and uses persistent feedback", () => {
  const { html } = require("./manager-dashboard.cjs");
  const page = html();
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  new vm.Script(script);
  assert.doesNotMatch(script, /\bconfirm\(/);
  assert.doesNotMatch(script, /reportValidity\(/);
});

test("Manager database and CMS health use the same external CMS_ENV_FILE as schema upgrades", async t => {
  const root = temporaryRoot(t);
  const cmsEnv = path.join(root, "external-cms.env");
  fs.writeFileSync(cmsEnv, "DIRECTUS_HEALTH_EMAIL=health@example.invalid\nDIRECTUS_HEALTH_PASSWORD=fixture-external\n");
  const checks = [];
  const { run } = harness(root, { CMS_ENV_FILE: cmsEnv }, "linux", undefined, {
    "./directus-db-utils.cjs": {
      loadDirectusEnv: require("./directus-db-utils.cjs").loadDirectusEnv,
      openDirectusDatabase: async env => {
        checks.push({ databaseProbe: env.DIRECTUS_HEALTH_EMAIL });
        return { listTables: async () => [], close: async () => {} };
      }
    },
    "./directus-health.cjs": { directusHealth: async (env, base) => {
      checks.push({ email: env.DIRECTUS_HEALTH_EMAIL, password: env.DIRECTUS_HEALTH_PASSWORD, base });
      return { ok: true, status: 200 };
    } },
  });
  assert.equal((await run('checkHttp(serviceMap.get("cms").healthUrl)')).ok, true);
  assert.equal((await run('getDatabaseStatus()')).healthy, true);
  assert.deepEqual(checks, [{ email: "health@example.invalid", password: "fixture-external", base: "http://127.0.0.1:8055" },
    { databaseProbe: "health@example.invalid" }]);
});

function browserOperationHarness() {
  // Run the functions emitted to the browser with controlled responses/timing;
  // no real service, DOM implementation or wall-clock polling is involved.
  const script = require('./manager-dashboard.cjs').html().match(/<script>([\s\S]*?)<\/script>/)[1];
  const nodes = new Map();
  const context = vm.createContext({
    document: { getElementById(id) { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); } },
    AbortSignal, clearTimeout() {}, fetch() { throw new Error('Unexpected request'); }
  });
  vm.runInContext(`
    let busy=false, submittingOperation=false, trackedOperationId=null, trackedOperationStartedAt="", schemaOperationId=null;
    let operationPollTimer=null, operationPollFailures=0, operationPollInFlight=false;
    let lastOperationSignature="", latestOperationStartedAt="", statusAvailable=true, refreshPromise=null;
    let readout="", refreshes=0, latestOperation=null; const finishedOperations=new Set(), observedOperations=new Set(), MUTATION_HEADERS={};
    const esc=String, apiPath=value=>value;
    function setBusy(value){busy=value;}
    function setActionReadout(value){readout=value;}
    function scheduleOperationPoll(){}
    function renderTaskStrip(){}
    function renderChecks(){}
    async function refresh(){refreshes++;statusAvailable=true;}
  ` + script.match(/    const TASK_NAMES[\s\S]*?(?=\n\n    function taskLabel)/)[0] + '\n'
    + ['managerFetch','taskLabel','taskPhase','renderCurrentTasks','renderOperation','submitOperation','pollOperation'].map(name => {
    const match=script.match(new RegExp('    (?:async )?function '+name+'\\([\\s\\S]*?^    }','m'));
    assert.ok(match,name);return match[0];
  }).join('\n'),context);
  return {context,run:code=>vm.runInContext(code,context),summary:()=>nodes.get('operationSummary')?.textContent,render(operation){context.incoming=operation;vm.runInContext('renderOperation(incoming)',context);}};
}
const browserOperation = (id,state,second=0) => ({id,label:'api:restart',state,startedAt:`2026-01-01T00:00:0${second}.000Z`,steps:[],message:id+' '+state});

test("a newer terminal operation unlocks a missed completion without accepting stale results", () => {
  for(const terminal of ['succeeded','failed','interrupted']) {
    const ui=browserOperationHarness();
    ui.render(browserOperation('A','running'));
    ui.render(browserOperation('B',terminal,2));
    assert.equal(ui.run('busy'),false);
    assert.equal(ui.run('trackedOperationId'),null);
    assert.equal(ui.run('refreshes'),1);
    ui.render(browserOperation('A','succeeded'));
    ui.render(browserOperation('A','running'));
    assert.equal(ui.run('busy'),false);
    // The operation panel keeps the accepted result; the readout does not repeat it.
    assert.match(ui.summary(),new RegExp(' · B '+terminal+'$'));
    assert.equal(ui.run('readout'),'');
  }
});

test("old completion cannot unlock a newer running command, even with equal timestamps", () => {
  for(const second of [0,2]) {
    const ui=browserOperationHarness();
    ui.render(browserOperation('A','running'));
    ui.render(browserOperation('B','running',second));
    ui.render(browserOperation('A','succeeded'));
    assert.equal(ui.run('busy'),true);assert.equal(ui.run('trackedOperationId'),'B');
    ui.render(browserOperation('B','succeeded',second));
    assert.equal(ui.run('busy'),false);
  }
});

test("late POST acknowledgement cannot replace an operation already observed by polling", async () => {
  const ui=browserOperationHarness();let respond;
  ui.context.fetch=()=>new Promise(resolve=>{respond=resolve;});
  const pending=ui.run('submitOperation("/api/services/api/restart","Restart API")');
  ui.render(browserOperation('A','running'));
  ui.render(browserOperation('B','running',2));
  respond({ok:true,json:async()=>({ok:true,operation:browserOperation('A','running')})});
  await pending;
  assert.equal(ui.run('trackedOperationId'),'B');assert.equal(ui.run('busy'),true);
  ui.render(browserOperation('B','succeeded',2));
  assert.equal(ui.run('busy'),false);
});

test("terminal result seen during POST admission is reconciled on the next status refresh", async () => {
  const ui=browserOperationHarness();let respond;
  ui.context.fetch=()=>new Promise(resolve=>{respond=resolve;});
  const pending=ui.run('submitOperation("/api/services/api/restart","Restart API")');
  ui.render(browserOperation('A','running'));
  ui.render(browserOperation('B','succeeded',2));
  assert.equal(ui.run('busy'),true,'Do not unlock while POST acceptance is still pending');
  respond({ok:true,json:async()=>({ok:true,operation:browserOperation('A','running')})});
  await pending;
  ui.render(browserOperation('B','succeeded',2));
  assert.equal(ui.run('busy'),false);assert.equal(ui.run('trackedOperationId'),null);
});

test("failure from an expired poll cannot overwrite the newer completed result", async () => {
  const ui=browserOperationHarness();let reject;
  ui.context.fetch=()=>new Promise((_resolve,fail)=>{reject=fail;});
  ui.render(browserOperation('A','running'));
  const pending=ui.run('pollOperation()');
  ui.render(browserOperation('B','succeeded',2));
  reject(new Error('Old request timed out'));await pending;
  assert.equal(ui.summary(),'Completed · B succeeded');assert.equal(ui.run('readout'),'');assert.equal(ui.run('operationPollFailures'),0);
  assert.equal(ui.run('busy'),false);
});

test("restart-all recovers stopped services while preserving stop errors", async () => {
  const { run } = harness();
  run('var calls = []; delay = async () => {}; runStackActions = async (ids, action) => { calls.push(action); if (action === "stop") { const error = new Error("postgres access denied"); error.results = [{serviceId:"postgres",ok:false}]; throw error; } return {ok:true}; };');
  await assert.rejects(run('handleStackAction("restart-all")'), /Restart was incomplete.*Startup recovery completed/);
  assert.equal(run('calls.join(",")'), 'stop,start');
});

test("empty production build exit code is not success", async t => {
  const { run } = harness(temporaryRoot(t));
  run('runPowerShell = async () => "";');
  await assert.rejects(run('buildWeb()'), /Web build failed/);
});

test("failed build invalidates the old build marker and zero exit still requires a fresh marker", async t => {
  const root=temporaryRoot(t),{run}=harness(root);
  const buildId=path.join(root,'apps/web/.next/BUILD_ID');
  fs.mkdirSync(path.dirname(buildId),{recursive:true});fs.writeFileSync(buildId,'old');
  run('runPowerShell=async()=>"1";');
  await assert.rejects(run('buildWeb()'),/exit code 1/);
  assert.equal(fs.existsSync(buildId),false);
  run('runPowerShell=async()=>"0";');
  await assert.rejects(run('buildWeb()'),/no valid BUILD_ID/);
});

function temporaryRoot(t) {
  const os = require("node:os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "manager-regression-"));
  t.after(() => {
    const relative = path.relative(os.tmpdir(), root);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("persisted mode switch supersedes startup override and honors later file changes", async (t) => {
  const root = temporaryRoot(t);
  const { run } = harness(root, { MANAGER_WEB_MODE: "development" });
  run('stopProcessService = async () => {}; buildWeb = async () => {}; startProcessService = async () => {};');
  await run('withOperation("switch", () => handleWebModeChange("production"))');
  assert.equal(await run('withOperation("next", async () => currentWebMode)'), "production");
  fs.writeFileSync(path.join(root, ".env"), "MANAGER_WEB_MODE=development\n");
  assert.equal(await run('withOperation("external-switch", async () => currentWebMode)'), "development");
});

test("failed mode switch retains the startup override", async (t) => {
  const { run } = harness(temporaryRoot(t), { MANAGER_WEB_MODE: "development" });
  run('stopProcessService = async () => {}; startProcessService = async () => {}; buildWeb = async () => { throw new Error("build failed"); };');
  await assert.rejects(run('withOperation("switch", () => handleWebModeChange("production"))'), /build failed/);
  assert.equal(run('process.env.MANAGER_WEB_MODE'), "development");
  assert.equal(await run('withOperation("next", async () => currentWebMode)'), "development");
});

test("service startup releases the operation while the npm service stays running", { skip: process.platform !== "win32", timeout: 30000 }, async (t) => {
  const root = temporaryRoot(t);
  const http = require("node:http");
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { serve: "node service.cjs" } }));
  fs.writeFileSync(path.join(root, "service.cjs"), `
    require('node:fs').writeFileSync('service.pid', String(process.pid));
    require('node:fs').writeSync(1, 'fixture started'); require('node:fs').writeSync(2, 'fixture stderr');
    const server = require('node:http').createServer((req,res)=>res.end('healthy'));
    server.listen(${port}, '127.0.0.1');
    setTimeout(()=>process.exit(0), 20000);
  `);
  const { run } = harness(root, { MANAGER_WAIT_MS: "5000" });
  run(`var fixture = {id:'fixture', name:'Fixture', port:${port}, healthUrl:'http://127.0.0.1:${port}', startArgs:['run','serve'], logName:'fixture'};`);
  try {
    const started = Date.now();
    await run('withOperation("start-all", () => startProcessService(fixture))');
    assert.ok(Date.now() - started < 10000, "startup must finish before the service exits");
    assert.equal(run('activeOperation'), null);
    assert.equal(await run('withOperation("next", async () => 42)'), 42);
    assert.equal((await run('checkHttp(fixture.healthUrl)')).ok, true);
    assert.match(fs.readFileSync(path.join(root, 'logs/fixture.out.log'), 'utf8'), /fixture started/);
    assert.match(fs.readFileSync(path.join(root, 'logs/fixture.err.log'), 'utf8'), /fixture stderr/);
  } finally {
    await run('stopProcessService(fixture)');
  }
});

test("Linux reports unit state separately from application health and controls only mapped units", async t => {
  const calls = [];
  let state = "active";
  const execFile = (file, args, options, callback) => {
    calls.push([file, ...args]);
    callback(null, { stdout: `LoadState=loaded\nActiveState=${state}\nSubState=running\nMainPID=42\n` });
  };
  const { run } = harness(temporaryRoot(t), {}, "linux", execFile);
  run('checkHttp = async () => ({ok:false,status:500}); waitForProcessHealth = async () => {};');
  const web = await run('getServiceStatus(serviceMap.get("web"), {})');
  assert.equal(web.running, true);
  assert.equal(web.healthy, false);
  assert.equal(web.status, 500);
  assert.equal(web.pids[0], 42);
  state = "failed";
  assert.equal((await run('getServiceStatus(serviceMap.get("cms"), {})')).unitState, "failed");
  for (const [id, unit] of Object.entries({ postgres: "postgresql@17-main", cms: "video-blog-cms", api: "video-blog-api", web: "video-blog-web" })) {
    for (const action of ["start", "stop", "restart"]) {
      await run(`handleAction("${id}", "${action}")`);
      assert.deepEqual(calls.at(-1), ["/usr/bin/sudo", "-n", "/usr/bin/systemctl", action, unit + ".service"]);
    }
  }
  await assert.rejects(run('handleStackAction("refresh-app")'), /deployment workflow/);
});

test("Linux Web mode switch uses the active unit's build, persists both directions and recovers failures", async t => {
  const root = temporaryRoot(t);
  const modeFile = path.join(root, "web-mode");
  fs.writeFileSync(modeFile, "development\n");
  const mode = () => fs.readFileSync(modeFile, "utf8").trim();
  let webCommand = "/usr/bin/node scripts/run-service.cjs managed-web";
  let buildDirectory = root;
  let swap = 2 * 1024 ** 2;
  let failing = "";
  let priorState = "active";
  const actions = [];
  const execFile = (file, args, options, callback) => {
    const unit = args.at(-1);
    if (args[0] === "show") {
      const building = unit === "video-blog-web-build.service";
      const command = building ? "/usr/bin/node scripts/run-service.cjs build" : webCommand;
      return callback(null, { stdout: "LoadState=loaded\nActiveState=" + priorState + "\nSubState=running\nUser=admin\nWorkingDirectory=" +
        (building ? buildDirectory : root) + "\nExecStart={ path=/usr/bin/node ; argv[]=" + command + " ; ignore_errors=no }\n" });
    }
    if (args.includes("-l")) return callback(null, { stdout: "" });
    const action = unit === "video-blog-web-build.service" ? "build" : args.at(-2) + ":" + mode();
    actions.push(action);
    callback(action === failing ? Error(action + " failed") : null, { stdout: "" });
  };
  const { run } = harness(root, {}, "linux", execFile, {
    "./systemd-web-mode.cjs": { ...require("./systemd-web-mode.cjs"), MODE_FILE: modeFile },
    "node:fs/promises": { ...fs.promises, readFile: (file, ...args) => file === "/proc/meminfo"
      ? Promise.resolve("MemTotal: 2000000 kB\nSwapTotal: " + swap + " kB\n") : fs.promises.readFile(file, ...args) }
  });
  run('waitForProcessHealth = async () => {}; checkHttp = async () => ({ok:true,status:200});');
  const change = value => run(`withOperation("web-mode:${value}", () => handleWebModeChange("${value}"))`);
  const status = () => run('getServiceStatus(serviceMap.get("web"), {})');
  assert.equal((await status()).modeSwitchAvailable, true);
  await change("production");
  assert.deepEqual(actions.splice(0), ["stop:development", "build", "start:production"]);
  assert.equal((await status()).mode, "production");
  await change("production");
  assert.deepEqual(actions, []);
  await change("development");
  assert.deepEqual(actions.splice(0), ["stop:production", "start:development"]);
  for (failing of ["build", "start:production"]) {
    await assert.rejects(change("production"), /Web restarted in its previous mode/);
    assert.equal(mode(), "development");
    assert.equal(actions.splice(0).at(-1), "start:development");
    assert.equal((await run("operationJournal.read()")).state, "failed");
  }
  priorState = "inactive";
  failing = "build";
  await assert.rejects(change("production"), /Web is stopped/);
  assert.deepEqual(actions.splice(0), ["stop:development", "build", "stop:development"]);
  priorState = "active";
  swap = 0;
  await assert.rejects(change("production"), /swap/);
  buildDirectory = root + "/wrong-release";
  await assert.rejects(change("production"), /WorkingDirectory/);
  webCommand = "/usr/bin/npm run dev:web";
  assert.equal((await status()).mode, "development");
  assert.equal((await status()).modeSwitchAvailable, false);
  await assert.rejects(change("production"), /Enable Linux Web mode/);
  assert.deepEqual(actions, [], "preflight failures must keep the old Web serving");
});

test("Linux Pull updates only running checkout units and builds Web for its actual mode", async t => {
  const root = temporaryRoot(t);
  fs.mkdirSync(path.join(root, "apps/api"), { recursive: true });
  const release = temporaryRoot(t);
  const calls = [];
  let failBuild = false, failSchema = false;
  for (const file of require("./manager-repo.cjs").SCHEMA_FILES) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(__dirname, "..", file), path.join(root, file));
  }
  fs.copyFileSync(path.join(__dirname, "manager-repo.cjs"), path.join(root, "scripts/manager-repo.cjs"));
  const cmsEnv = path.join(root, "cms.env");
  fs.writeFileSync(cmsEnv, 'ADMIN_EMAIL="fixture@example.invalid"\nADMIN_PASSWORD="fixture-secret"\nDIRECTUS_URL=http://127.0.0.1:18055\n');
  const execFile = (file, args, options, callback) => {
    const action = file === process.execPath ? "schema" : file === "npm" ? "install" : args.at(-2) + ":" + args.at(-1);
    if (action === "schema") {
      assert.equal(args.at(-1), "--upgrade-only");
      assert.equal(options.env.ADMIN_PASSWORD, "fixture-secret");
      assert.equal(options.env.DIRECTUS_URL, "http://127.0.0.1:18055");
      assert.equal(args.includes("fixture-secret"), false);
    }
    calls.push(action);
    callback(failSchema && action === "schema" ? Object.assign(Error("schema failed"), { stderr: "fixture migration error" })
      : failBuild && action === "start:video-blog-web-build.service" ? Error("build failed") : null, { stdout: "" });
  };
  const { run } = harness(root, { CMS_ENV_FILE: cmsEnv }, "linux", execFile);
  run(`var calls = []; var impact = {}, cwd = ROOT, mode = "dev:web", active = "active", upToDate = false;
    process.getuid = () => 1000;
    readUnit = async name => ({ LoadState:"loaded", ActiveState:name === "video-blog-cms.service" ? "active" : active, User:"admin", ExecStart:"npm run "+mode,
      WorkingDirectory:name === "video-blog-api.service" && cwd === ROOT ? ROOT+"/apps/api" : cwd });
    waitForProcessHealth = async () => {}; checkWebBuildUnit = async () => { calls.push("preflight") };
    repoUpdater.prepare = async () => ({impact, upToDate, message:"Already current", to:"b".repeat(40)});
    repoUpdater.fastForward = async () => { calls.push("pull"); return {message:"pulled"} };`);
  await run("readSchemaUpdate().then(state => saveSchemaUpdate(state.signature, null))");
  const pull = async impact => run(`impact=${JSON.stringify(impact)}; handleRepoPull()`);
  await pull({ api:true });
  assert.deepEqual(calls.splice(0), ["stop:video-blog-api.service", "start:video-blog-api.service"]);
  await pull({ web:true });
  assert.deepEqual(calls.splice(0), ["stop:video-blog-web.service", "start:video-blog-web.service"]);
  run('mode="start:web"; calls=[]');
  await pull({ cms:true, web:true, dependencies:true });
  assert.equal(run('calls.join(",")'), "preflight,pull");
  assert.deepEqual(calls.splice(0), ["stop:video-blog-web.service", "stop:video-blog-cms.service", "install",
    "start:video-blog-cms.service", "start:video-blog-web-build.service", "start:video-blog-web.service"]);
  run('active="inactive"');
  await pull({ api:true });
  assert.deepEqual(calls, []);
  run(`active="active"; cwd=${JSON.stringify(release)}`);
  assert.match((await pull({ api:true })).message, /update-native/);
  assert.deepEqual(calls, []);
  run('cwd=ROOT');
  run('mode="start:web"; active="active"; calls=[]');
  fs.appendFileSync(path.join(root, "shared/project-layouts.cjs"), "\n// fixture schema revision\n");
  failSchema = true;
  await assert.rejects(pull({ schema:true }), /schema upgrade failed.*retry Pull/);
  assert.deepEqual(calls.splice(0), ["stop:video-blog-web.service", "stop:video-blog-api.service", "schema"]);
  const failed = await run('readSchemaUpdate()');
  assert.equal(failed.needed, true);
  assert.deepEqual(Array.from(failed.pending.running), ["api", "web"]);
  assert.equal((await run('readServiceLogs("schema")')).stderr, "fixture migration error");
  failSchema = false;
  run('active="inactive"; upToDate=true; calls=[]');
  await pull({});
  assert.deepEqual(calls.splice(0), ["stop:video-blog-web.service", "stop:video-blog-api.service", "schema",
    "start:video-blog-api.service", "start:video-blog-web-build.service", "start:video-blog-web.service"]);
  assert.equal(run('calls.includes("pull")'), false, "Retry after fast-forward does not need another commit");
  const finished = await run('readSchemaUpdate()');
  assert.equal(finished.needed, false);
  assert.equal(finished.pending, null);
  await pull({});
  assert.deepEqual(calls, [], "An unchanged, completed schema is not applied again");
  run('active="active"; upToDate=false; calls=[]');
  failBuild = true;
  await assert.rejects(pull({ web:true }), /pulled.*build failed.*retry Pull/);
  assert.deepEqual(calls.splice(0), ["stop:video-blog-web.service", "start:video-blog-web-build.service"]);
  assert.deepEqual(Array.from((await run('readSchemaUpdate()')).pending.running), ["web"]);
  failBuild = false;
  run('active="inactive"; upToDate=true');
  await pull({});
  assert.deepEqual(calls.splice(0), ["stop:video-blog-web.service", "start:video-blog-web-build.service", "start:video-blog-web.service"]);
  assert.equal((await run('readSchemaUpdate()')).pending, null);
  run('active="active"; upToDate=false');
  run('checkWebBuildUnit = async () => { throw Error("missing build unit") }; calls=[]');
  await assert.rejects(pull({ web:true }), /missing build unit/);
  assert.equal(run('calls.length'), 0, "preflight failed before Git or service changes");
  run('repoUpdater.fastForward = async () => { throw Error("checkout failed") }');
  await assert.rejects(pull({ api:true }), /checkout failed/);
  assert.deepEqual(calls, []);
});

test("Linux Pull waits for each HTTP health gate and retries failed startup after a Manager reload", async t => {
  for (const failure of [null, "cms", "api"]) await t.test(failure || "delayed healthy responses", async t => {
    const root = localCheckout(t);
    const ids = ["cms", "api", "web"];
    const states = Object.fromEntries(ids.map(id => [id, "active"]));
    const calls = [];
    let unhealthy = failure;
    let hold = failure === null;
    const gates = Object.fromEntries(ids.map(id => [id, { entered: Promise.withResolvers(), released: Promise.withResolvers() }]));
    const server = require("node:http").createServer(async (req, res) => {
      const id = req.url.slice(1);
      calls.push("health:" + id);
      gates[id].entered.resolve();
      if (hold) await gates[id].released.promise;
      res.writeHead(unhealthy === id ? 503 : 200).end("fixture health");
    });
    t.after(async () => {
      for (const gate of Object.values(gates)) gate.released.resolve();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const execFile = (file, args, options, callback) => {
      assert.equal(file, "/usr/bin/sudo");
      const id = args.at(-1).match(/^video-blog-(cms|api|web)\.service$/)[1];
      const action = args.at(-2);
      calls.push(action + ":" + id);
      states[id] = action === "stop" ? "inactive" : "active";
      callback(null, "", "");
    };
    const create = retry => {
      const manager = harness(root, { MANAGER_WAIT_MS: failure ? "50" : "5000" }, "linux", execFile);
      Object.assign(manager.context, { fixtureStates: states, fixtureCalls: calls, fixtureRetry: retry });
      manager.run(`readUnit = async name => ({LoadState:"loaded", ActiveState:fixtureStates[name.split("-")[2].split(".")[0]],
        User:"fixture", WorkingDirectory:ROOT, ExecStart:"npm run dev:web"});
        for (const id of ["cms","api","web"]) serviceMap.get(id).healthUrl = "http://127.0.0.1:${server.address().port}/"+id;
        repoUpdater.status = async () => ({available:true, head:{hash:"b".repeat(40)}});
        repoUpdater.prepare = async () => ({upToDate:fixtureRetry, impact:fixtureRetry ? {} : {cms:true,api:true,web:true}, message:"Already current"});
        repoUpdater.fastForward = async () => { fixtureCalls.push("pull"); return {message:"pulled"} };`);
      return manager;
    };
    const manager = create(false);
    await manager.run('readSchemaUpdate().then(state => saveSchemaUpdate(state.signature, null))');
    const updating = manager.run('withOperation("repo:pull", () => handleRepoPull())');
    if (!failure) {
      for (const [index, id] of ids.entries()) {
        await gates[id].entered.promise;
        assert.equal(calls.includes("start:" + ids[index + 1]), false, "The next service must wait for " + id);
        const journal = await manager.run('operationJournal.read()');
        assert.equal(journal.steps.at(-1).serviceId, id);
        assert.equal(journal.steps.at(-1).state, "running", "Health verification remains part of the start step");
        gates[id].released.resolve();
      }
      await updating;
    } else {
      await assert.rejects(updating, /did not become healthy.*503.*retry Pull/);
      assert.equal(calls.includes("start:" + ids[ids.indexOf(failure) + 1]), false);
      const journal = await manager.run('operationJournal.read()');
      assert.equal(journal.steps.at(-1).state, "failed");
      assert.equal(journal.steps.at(-1).serviceId, failure);
      unhealthy = null;
      hold = false;
      calls.length = 0;
      const reloaded = create(true);
      assert.equal((await reloaded.run('readRepoStatus()')).updatePending, true);
      await reloaded.run('withOperation("repo:pull", () => handleRepoPull())');
      assert.equal((await reloaded.run('readRepoStatus()')).updatePending, false);
    }
    assert.deepEqual(calls.filter(call => call !== "pull"), ["stop:web", "stop:api", "stop:cms",
      "start:cms", "health:cms", "start:api", "health:api", "start:web", "health:web"]);
    assert.equal((await manager.run('readSchemaUpdate()')).pending, null);
  });
});

function localCheckout(t) {
  const root = temporaryRoot(t);
  for (const file of require("./manager-repo.cjs").SCHEMA_FILES) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "fixture schema\n");
  }
  fs.copyFileSync(path.join(__dirname, "manager-repo.cjs"), path.join(root, "scripts/manager-repo.cjs"));
  return root;
}

test("Windows pull + update verifies before stopping, updates only after both stop, then installs and starts", async t => {
  const { run } = harness(localCheckout(t));
  const target = "b".repeat(40);
  run('currentWebMode="production"; var calls=[]; handleAction=async(id,action)=>{calls.push(id+":"+action);return {message:"ok"}}; installAppDependencies=async()=>calls.push("install"); buildWeb=async()=>calls.push("build");'
    + 'getProcessServiceStatus=async()=>({running:false,healthy:false});'
    + 'repoUpdater.prepare=async target=>{calls.push("verify:"+target);return {branch:"main",upToDate:false,count:2,from:"a".repeat(40),to:target,impact:{manager:true,api:true}}};'
    + 'repoUpdater.fastForward=async plan=>{calls.push("pull:"+plan.to);return {message:"pulled"}};');
  const result = await run(`handleStackAction("pull-update", { target: "${target}" })`);
  assert.equal(run('calls.join(",")'), `verify:${target},web:stop,api:stop,pull:${target},install,build,api:start,web:start`);
  assert.match(result.message, /^Pulled 2 commits to bbbbbbb and updated API \+ Web\. Restart Manager/);
  assert.doesNotMatch(result.message, /Run Update API \+ Web/);

  // A refused verification and an empty update both fail while the site still serves.
  run('calls=[]; repoUpdater.prepare=async()=>{calls.push("verify");throw Object.assign(new Error("Local changes to x would be overwritten"),{statusCode:409})};');
  await assert.rejects(run(`handleStackAction("pull-update", { target: "${target}" })`), error => /would be overwritten/.test(error.message) && error.results.length === 1);
  run('repoUpdater.prepare=async()=>({upToDate:true,message:"main already contains bbbbbbb."});');
  await assert.rejects(run(`handleStackAction("pull-update", { target: "${target}" })`), /Nothing to pull; use Update API \+ Web/);
  assert.equal(run('calls.join(",")'), 'verify');

  // A failed checkout update leaves API and Web stopped instead of starting a partial tree.
  run('calls=[]; repoUpdater.prepare=async target=>({upToDate:false,count:1,from:"a".repeat(40),to:target,impact:{}}); repoUpdater.fastForward=async()=>{calls.push("pull");throw new Error("unable to unlink")};');
  await assert.rejects(run(`handleStackAction("pull-update", { target: "${target}" })`), /unable to unlink/);
  assert.equal(run('calls.join(",")'), 'web:stop,api:stop,pull');
});

// Keep Manager's real lock, journal, schema signatures and retry file across
// reloads. Substitute only the external Git, CMS, npm and process boundaries.
function localRollout(t, platform = "win32") {
  const root = localCheckout(t);
  const from = "a".repeat(40), target = "b".repeat(40);
  const origin = "http://127.0.0.1:18972";
  const env = { ADMIN_EMAIL: "fixture-admin@example.invalid", ADMIN_PASSWORD: "fixture-password",
    DIRECTUS_URL: "https://wrong.invalid", PUBLIC_URL: "https://public.invalid" };
  const state = {
    head: from, upstream: target, impact: { schema: true }, failure: "", calls: [], reviewed: [],
    services: { cms: "healthy", api: "healthy", web: "healthy" }, admin: true, login: true
  };
  const record = path.join(root, "logs", "schema-update.json");
  function perform(name) {
    state.calls.push(name);
    if (state.failure === name) throw Error("failure in " + name);
  }
  function launch() {
    const manager = harness(root, { MANAGER_WEB_MODE: "production" }, platform, (file, args, options, callback) => {
      assert.equal(file, process.execPath);
      assert.deepEqual([...args], [path.join(root, "scripts/setup-directus-schema.cjs"), "--upgrade-only"]);
      assert.equal(options.windowsHide, true);
      assert.equal(options.timeout, 300000);
      assert.equal(options.env.DIRECTUS_URL, origin);
      assert.equal(options.env.ADMIN_PASSWORD, env.ADMIN_PASSWORD);
      state.calls.push("migrate");
      const output = { stdout: "Authorization: Bearer hidden-auth-value " + env.ADMIN_EMAIL,
        stderr: env.ADMIN_PASSWORD + ' {"access_token":"hidden-token-value"} eyJabc.def.ghi' };
      if (state.failure === "migrate") return callback(Object.assign(Error("failed migration"), output));
      callback(null, output);
    }, { "./directus-db-utils.cjs": { loadDirectusEnv: () => ({ ...env }) } });
    const { context, run } = manager;
    run("serviceMap.get('cms')").healthUrl = origin + "/server/health";
    const repo = run("repoUpdater");
    repo.status = async () => ({ available: true, branch: "main", head: { hash: state.head },
      upstreamHead: { hash: state.upstream }, impact: { ...state.impact } });
    repo.prepare = async reviewed => {
      const to = reviewed || state.upstream;
      state.reviewed.push(to);
      perform("verify");
      const upToDate = to === state.head;
      return { branch: "main", from: state.head, to, count: upToDate ? 0 : 1, upToDate,
        rootDependencies: true, impact: upToDate ? {} : { ...state.impact }, message: "Verified" };
    };
    repo.fastForward = async plan => {
      perform("pull");
      state.head = plan.to;
      if (plan.impact.schema) fs.appendFileSync(path.join(root, "scripts/setup-directus-schema.cjs"), "// changed\n");
      perform("verify-head");
      return { message: "Pulled" };
    };
    context.getProcessServiceStatus = async service => {
      const value = state.services[service.id];
      return { running: value !== "stopped", healthy: value === "healthy" };
    };
    context.fetch = async (url, options) => {
      assert.equal(options.redirect, "error");
      if (url === origin + "/auth/login") {
        assert.equal(options.method, "POST");
        assert.deepEqual(JSON.parse(options.body), { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD });
        if (!state.login) return Response.json({ error: env.ADMIN_PASSWORD }, { status: 401 });
        return Response.json({ data: { access_token: "fixture-admin-token" } });
      }
      assert.equal(url, origin + "/policies/me/globals");
      assert.equal(options.headers.Authorization, "Bearer fixture-admin-token");
      return Response.json({ data: { admin_access: state.admin } });
    };
    context.waitForProcessHealth = async (service, config) => {
      assert.equal(service.id, "cms");
      assert.equal(config.DIRECTUS_URL, origin);
      perform("cms:health");
    };
    context.stopProcessService = async service => {
      perform(service.id + ":stop");
      state.services[service.id] = "stopped";
    };
    context.startProcessService = async service => {
      if (state.services[service.id] === "stopped") perform(service.id + ":start");
      state.services[service.id] = "unhealthy";
      perform(service.id + ":health");
      state.services[service.id] = "healthy";
    };
    context.installAppDependencies = async () => perform("install");
    context.buildWeb = async () => perform("build");
    const save = context.saveSchemaUpdate;
    context.saveSchemaUpdate = async (signature, pending, required, intent) => {
      if (intent) perform("intent");
      else if (!pending) {
        if (!required && fs.existsSync(record)) perform("clear");
      } else if (!pending.completed.length) perform("persist");
      else if (pending.completed.at(-1) === "schema:migrate" && state.failure === "signature") perform("signature");
      return save(signature, pending, required, intent);
    };
    return { run, update: target => context.withOperation("pull-update", () => context.handleStackAction("pull-update", { target })) };
  }
  return { root, from, target, env, state, record, launch };
}

test("Windows unconfirmed schema requires explicit Apply schema and never migrates an unrelated pull", async t => {
  const fixture = localRollout(t);
  const { state, target } = fixture;
  const { run, update } = fixture.launch();
  state.impact = { web: true, dependencies: true };
  const first = await run("readRepoStatus()");
  assert.equal(first.schemaUnconfirmed && first.schemaPending && !first.updatePending, true);
  await update(target);
  assert.ok(!state.calls.includes("migrate"));
  assert.equal((await run("readRepoStatus()")).schemaUnconfirmed, true);
  await assert.rejects(update(), /Nothing to pull/);
  const stale = require("node:stream").Readable.from([Buffer.from(JSON.stringify({ target }))]);
  stale.headers = { "content-type": "application/json" };
  await assert.rejects(run("handleStackAction")("pull-update", await run("readPullOptions")(stale)), /Nothing to pull/);
  assert.ok(!state.calls.includes("migrate"));
  state.calls.length = 0;
  const result = await update(target);
  assert.match(result.message, /Applied required CMS schema upgrades/);
  assert.doesNotMatch(result.message, /Choose Apply schema|--upgrade-only/);
  assert.deepEqual(state.calls, ["persist", "web:stop", "api:stop", "install", "cms:health", "migrate",
    "build", "api:start", "api:health", "web:start", "web:health", "clear"]);
  const after = await run("readRepoStatus()");
  assert.equal(after.schemaPending || after.schemaUnconfirmed || after.updatePending, false);
  await assert.rejects(update(target), /Nothing to pull/);
  assert.equal(state.calls.filter(call => call === "migrate").length, 1);
});

test("Pull only leaves an explicit schema step even before the first recorded signature", async t => {
  for (const seeded of [false, true]) {
    const fixture = localRollout(t);
    const { run, update } = fixture.launch();
    if (seeded) await run("readSchemaUpdate().then(schema => saveSchemaUpdate(schema.signature, null))");
    const result = await run('withOperation("repo:pull", () => handleRepoPull("' + fixture.target + '"))');
    assert.match(result.message, /Choose Apply schema/);
    assert.deepEqual(fixture.state.calls, ["verify", "intent", "pull", "verify-head"]);
    const status = await run("readRepoStatus()");
    assert.equal(status.schemaPending && !status.updatePending, true);
    fixture.state.upstream = "c".repeat(40);
    fixture.state.impact = { web: true };
    const later = await run('withOperation("repo:pull", () => handleRepoPull())');
    assert.match(later.message, /Choose Apply schema/);
    assert.doesNotMatch(later.message, /Run Update API/);
    await assert.rejects(run('handleStackAction("refresh-app")'), /Apply schema/);
    await update(fixture.state.upstream);
    assert.equal((await run("readRepoStatus()")).schemaPending, false);
  }
});

test("local schema preflight rejects unsafe updates before any checkout or process change", async t => {
  for (const [reason, change, message] of [
    ["stopped CMS", f => { f.state.services.cms = "stopped"; }, /healthy/],
    ["unhealthy CMS", f => { f.state.services.cms = "unhealthy"; }, /healthy/],
    ["missing email", f => { delete f.env.ADMIN_EMAIL; }, /ADMIN_EMAIL/],
    ["missing password", f => { delete f.env.ADMIN_PASSWORD; }, /ADMIN_PASSWORD/],
    ["login failed", f => { f.state.login = false; }, /auth\/login/],
    ["missing policy", f => { f.state.admin = false; }, /admin_access/],
    ["mixed", f => { f.state.impact = { schema: true, cms: true, cmsRuntime: true }; }, /Pull only.*restart CMS.*Apply schema/],
    ["macOS", () => {}, /Windows PowerShell and npm.cmd/],
    ["cannot persist", f => { f.state.failure = "persist"; }, /failure in persist/],
    ["fetch refused", f => { f.state.failure = "verify"; }, /failure in verify/]
  ]) await t.test(reason, async t => {
    const fixture = localRollout(t, reason === "macOS" ? "darwin" : "win32");
    change(fixture);
    const { run, update } = fixture.launch();
    const block = (await run("readRepoStatus()")).updateBlockReason;
    const before = { ...fixture.state.services };
    await assert.rejects(update(fixture.target), error => {
      if (reason === "mixed" || reason === "macOS") assert.equal(error.message, block);
      assert.match(error.message, message);
      return true;
    });
    if (reason === "macOS") assert.doesNotMatch(run("html()"), /service-control\.cjs stack pull-update/);
    assert.deepEqual(fixture.state.services, before);
    assert.equal(fixture.state.head, fixture.from);
    assert.ok(!fs.existsSync(fixture.record));
    assert.ok(fixture.state.calls.every(call => ["verify", "persist"].includes(call)));
    assert.doesNotMatch(JSON.stringify(await run("operationJournal.read()")), /fixture-password|fixture-admin-token/);
    if (fixture.state.failure) {
      fixture.state.failure = "";
      await update(fixture.target);
      assert.equal(fixture.state.head, fixture.target);
      assert.equal((await run("readRepoStatus()")).updatePending, false);
    }
  });
});

test("Windows checks required and pending migrations against the reviewed CMS runtime before stopping", async t => {
  for (const pending of [false, true]) {
    const fixture = localRollout(t);
    const { state, target } = fixture;
    const { run, update } = fixture.launch();
    const runtime = { cms: true, cmsRuntime: true, dependencies: true, rootOrCmsDependencies: true };
    if (pending) {
      // HEAD has moved and a newer upstream diff no longer shows the mixed change.
      state.head = target;
      state.upstream = "c".repeat(40);
      state.impact = { web: true };
      await run("saveSchemaUpdate")(undefined, { branch: "main", from: fixture.from, target, count: 1,
        impact: { ...runtime, schema: true }, completed: ["repo:pull"] });
    } else {
      state.impact = runtime;
      await run("saveSchemaUpdate(undefined, null, true)");
    }
    const status = await run("readRepoStatus()");
    assert.match(status.updateBlockReason, /Pull only.*restart CMS.*Apply schema/);
    await assert.rejects(update(), { statusCode: 409, message: status.updateBlockReason });
    assert.deepEqual(state.calls, pending ? [] : ["verify"]);
  }
});

test("Migration guard covers local launch paths before any stop or write and permits recovery", async t => {
  const root = localCheckout(t);
  const config = path.join(root, "apps/api/.env");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const original = "LOCAL_TEST_SETTING=one\n";
  fs.writeFileSync(config, original);
  const { run, context } = harness(root, { MANAGER_WEB_MODE: "production" });
  delete context.process.env.UPLOAD_API_TOKEN;
  delete context.process.env.ARTICLE_API_TOKEN;
  run(`var calls = [];
    stopProcessService = stopWindowsService = async service => calls.push(service.id + ":stop");
    startProcessService = startWindowsService = async service => calls.push(service.id + ":start");
    installAppDependencies = async () => calls.push("install");
    buildWeb = async () => calls.push("build");`);
  const env = run("envManager");
  const action = task => context.withOperation("test", task);
  const app = () => context.handleAction("api", "start");
  await action(() => context.handleStackAction("refresh-app"));
  assert.equal(run("calls.splice(0).join()"), "web:stop,api:stop,install,build,api:start,web:start");
  const pending = { from: "a".repeat(40), target: "b".repeat(40), count: 1, branch: "main",
    impact: { schema: true }, completed: ["repo:pull"] };
  await context.saveSchemaUpdate(undefined, pending);
  const reason = await context.appLaunchBlockReason();
  assert.match(reason, /Retry update/);
  const blocked = { statusCode: 409, message: reason };
  for (const id of ["api", "web"]) {
    for (const command of ["start", "restart", ...(id === "web" ? ["rebuild-restart"] : [])]) {
      await assert.rejects(action(() => context.handleAction(id, command)), blocked);
    }
  }
  for (const command of ["start-all", "restart-all"]) await assert.rejects(action(() => context.handleStackAction(command)), blocked);
  await assert.rejects(action(() => context.runStackActions(["cms", "api"], "start")), blocked);
  await assert.rejects(action(() => context.handleWebModeChange("development")), blocked);
  await assert.rejects(action(() => context.handleUploadTokenChange({ uploadToken: "replacement-media-fixture-token" })), blocked);
  const payload = { file: "api", etag: (await env.view("api")).etag, changes: { LOCAL_TEST_SETTING: "two" } };
  assert.equal((await env.prepare(payload)).preview.manual, reason);
  await assert.rejects(action(() => env.prepare({ ...payload, apply: true, force: true }, true)), blocked);
  assert.equal(fs.readFileSync(config, "utf8"), original);
  assert.equal(run("calls.length"), 0);
  await action(async () => (await env.prepare(payload, true)).commit());
  assert.match(fs.readFileSync(config, "utf8"), /LOCAL_TEST_SETTING=two/);
  await action(() => context.runStackActions(["postgres", "cms"], "start"));
  await action(() => context.handleStackAction("stop-all"));
  assert.equal(run("calls.splice(0).join()"), "postgres:start,cms:start,web:stop,api:stop,cms:stop,postgres:stop");
  await context.saveSchemaUpdate(undefined, null, true);
  await assert.rejects(action(app), /Apply schema/);
  await context.saveSchemaUpdate(await context.schemaSignature(), null);
  fs.appendFileSync(path.join(root, "scripts/setup-directus-schema.cjs"), "changed");
  await assert.rejects(action(app), /Apply schema/);
  assert.equal(run("calls.length"), 0);
});

test("Windows checkpoints resume the reviewed schema update after every interrupted phase", async t => {
  for (const failure of ["web:stop", "api:stop", "pull", "verify-head", "install", "cms:health", "migrate", "signature",
    "build", "api:start", "api:health", "web:start", "web:health", "clear"]) await t.test(failure, async t => {
    const fixture = localRollout(t);
    const { state, target, launch } = fixture;
    const manager = launch();
    await manager.run("readSchemaUpdate().then(schema => saveSchemaUpdate(schema.signature, null))");
    state.failure = failure;
    await assert.rejects(manager.update(target), error => {
      assert.match(error.message, /Retry update/);
      if (failure === "api:stop") assert.match(error.message, /API healthy, Web stopped/);
      if (failure === "web:health") assert.match(error.message, /API healthy, Web running but unhealthy/);
      if (failure === "api:health") assert.match(error.message, /API running but unhealthy, Web stopped/);
      return true;
    });
    const saved = JSON.parse(fs.readFileSync(fixture.record));
    assert.equal(saved.pending.target, target);
    assert.equal(saved.pending.impact.schema, true);
    assert.equal(state.head, ["web:stop", "api:stop", "pull"].includes(failure) ? fixture.from : target);
    const status = await manager.run("readRepoStatus()");
    assert.equal(status.updatePending, true);
    assert.equal(status.schemaPending, !saved.pending.completed.includes("schema:migrate"));
    assert.equal(status.updateTarget, target);
    await assert.rejects(manager.run('handleStackAction("refresh-app")'), /Retry update/);
    await assert.rejects(manager.run("handleRepoPull()"), /Retry update/);
    if (failure === "migrate") {
      for (const file of ["schema.out.log", "schema.err.log"]) {
        assert.doesNotMatch(fs.readFileSync(path.join(fixture.root, "logs", file), "utf8"),
          /fixture-password|fixture-admin|hidden-auth-value|hidden-token-value|eyJabc/);
      }
      state.head = "d".repeat(40);
      await assert.rejects(launch().update(), /Unexpected HEAD/);
      state.head = target;
    }
    state.failure = "";
    state.upstream = "c".repeat(40);
    state.impact = { schema: true, cms: true, cmsRuntime: true };
    const alreadyPulled = state.head === target;
    state.calls.length = 0;
    const retry = launch();
    assert.equal((await retry.run("readRepoStatus()")).updateBlockReason, "", "A newer mixed update cannot block the reviewed retry");
    const result = await retry.update();
    assert.equal(result.ok, true);
    assert.equal(state.head, target);
    assert.ok(state.reviewed.every(commit => commit === target));
    assert.equal(state.calls.includes("verify"), !alreadyPulled);
    assert.equal(state.calls.includes("pull"), !alreadyPulled);
    for (const [phase, call] of [["web:stop", "web:stop"], ["api:stop", "api:stop"], ["app-dependencies:install", "install"],
      ["schema:migrate", "migrate"], ["web:build", "build"], ["api:start", "api:start"], ["web:start", "web:start"]]) {
      if (saved.pending.completed.includes(phase)) assert.ok(!state.calls.includes(call), call + " repeated");
    }
    assert.equal(state.calls.includes("migrate"), !saved.pending.completed.includes("schema:migrate"));
    assert.deepEqual(state.services, { cms: "healthy", api: "healthy", web: "healthy" });
    const complete = await retry.run("readRepoStatus()");
    assert.equal(complete.updatePending || complete.schemaPending, false);
    for (const file of ["schema.out.log", "schema.err.log", "schema-update.json", "service-operation.json"]) {
      assert.doesNotMatch(fs.readFileSync(path.join(fixture.root, "logs", file), "utf8"),
        /fixture-password|fixture-admin|hidden-auth-value|hidden-token-value|eyJabc/);
    }
  });
});

test("Retry replaces an unhealthy owned process once, preserves a healthy API and refuses unknown listeners", async t => {
  for (const id of ["api", "web", "unknown"]) await t.test(id, async t => {
    const root = localCheckout(t);
    const { context, run } = harness(root, { MANAGER_WEB_MODE: "development", MANAGER_WAIT_MS: "50" });
    const affected = id === "web" ? "web" : "api";
    const port = run("serviceMap").get(affected).port;
    const target = "b".repeat(40);
    const completed = ["web:stop", "api:stop", "repo:pull", "app-dependencies:install"];
    if (id === "web") completed.push("api:start");
    await context.saveSchemaUpdate(await context.schemaSignature(), { branch: "main", from: "a".repeat(40),
      target, count: 1, completed, impact: { api: true, web: true } });
    run("repoUpdater").status = async () => ({ available: true, head: { hash: target }, branch: "main" });
    const calls = [];
    let occupied = true, fresh = false;
    const server = require("node:http").createServer((req, res) => {
      res.writeHead(req.url === "/" + affected && !fresh ? 503 : 200).end();
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    for (const service of ["api", "web"]) run("serviceMap").get(service).healthUrl = "http://127.0.0.1:" + server.address().port + "/" + service;
    context.getPortOwners = async requested => requested === port ? (occupied ? [123] : []) : [456];
    context.getPortProcessTree = async () => [{ ProcessId: 123, Depth: 0, Name: "node.exe",
      CommandLine: id === "unknown" ? "node C:\\other\\src\\server.cjs" : id === "api" ? "node src/server.cjs"
        : "node " + path.join(root, "node_modules/next/dist/bin/next") + " start" },
      { ProcessId: 128, Depth: 2, Name: "node.exe", CommandLine: "npm-cli.js --workspace @multi-master-video-blog/" + id + " run start" }];
    context.runPowerShell = async command => {
      if (command.includes("Stop-Process")) { occupied = false; calls.push("stop"); return ""; }
      assert.match(command, /Start-Process/);
      assert.ok(command.includes("start:api") || command.includes("dev:web"));
      assert.equal(occupied, false);
      fresh = occupied = true;
      calls.push("start");
      return "999";
    };
    const result = context.withOperation("pull-update", () => context.handleStackAction("pull-update"));
    if (id === "unknown") {
      await assert.rejects(result, /stop API first, then Retry update/);
      assert.deepEqual(calls, []);
      assert.ok((await context.readSchemaUpdate()).pending);
    } else {
      await result;
      assert.deepEqual(calls, ["stop", "start"]);
      const journal = await run("operationJournal.read()");
      assert.deepEqual(Array.from(journal.steps.filter(step => step.phase === "recovery-stop"), step => step.serviceId), [affected]);
      assert.equal((await context.readSchemaUpdate()).pending, null);
    }
  });
});

test("schema CLI preserves rejected POSTs when GET cannot confirm the collection or relation", async t => {
  const root = temporaryRoot(t);
  let rejectCollection = true;
  const calls = [];
  const server = require("node:http").createServer((req, res) => {
    req.resume();
    const call = req.method + " " + req.url;
    calls.push(call);
    const send = (status, data) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    if (call === "POST /auth/login") return send(200, { data: { access_token: "fixture-admin-token" } });
    const rejected = { errors: [{ message: rejectCollection ? "fixture-password" : "Field description is required",
      extensions: { code: "INVALID_PAYLOAD" } }], access_token: "fixture-admin-token" };
    if (call === "POST /collections") return send(400, rejected);
    if (call === "GET /collections/external_projects") {
      if (rejectCollection) return send(404, rejected);
      return send(200, { data: { collection: "external_projects" } });
    }
    if (call === "POST /fields/external_projects") return send(200, {});
    if (call === "POST /relations") return send(409, rejected);
    if (call === "GET /relations/external_projects/cover_image") return send(200, { data: null });
    send(500, rejected);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const execute = require("node:util").promisify(require("node:child_process").execFile);
  const run = () => execute(process.execPath, [path.join(__dirname, "setup-directus-schema.cjs"), "--external-projects-only"], {
    cwd: root, env: { CMS_ENV_FILE: path.join(root, ".env"), ADMIN_EMAIL: "fixture@example.invalid",
      ADMIN_PASSWORD: "fixture-password", DIRECTUS_URL: "http://127.0.0.1:" + server.address().port }
  });
  await assert.rejects(run(), { code: 1, stderr: /^POST \/collections failed: 400 INVALID_PAYLOAD\s*$/ });
  assert.equal(calls.at(-1), "GET /collections/external_projects");
  rejectCollection = false;
  await assert.rejects(run(), { code: 1, stderr: /^POST \/relations failed: 409 INVALID_PAYLOAD: Field description is required\s*$/ });
  assert.equal(calls.at(-1), "GET /relations/external_projects/cover_image");
});

test("Schema diagnostics retain validation context and only known commits while masking nested credentials", async t => {
  const root = localCheckout(t);
  const { context } = harness(root);
  const env = { ADMIN_EMAIL: "fixture@example.invalid", ADMIN_PASSWORD: "fixture-password",
    DIRECTUS_URL: "https://operator:short-pass@localhost" };
  const script = path.join(root, "scripts/setup-directus-schema.cjs");
  const from = "1".repeat(40), to = "2".repeat(40), other = "3".repeat(40);
  const payload = JSON.stringify({ message: JSON.stringify({ access_token: "nested-value", password: "short with spaces" }) });
  fs.writeFileSync(script, 'console.error(' + JSON.stringify([from, to, other, env.DIRECTUS_URL, env.ADMIN_PASSWORD,
    JSON.stringify(payload), "Bearer canary", '{"refresh_token":"tiny"}'].join(" ")) + '); process.exitCode = 1;');
  await assert.rejects(context.upgradeCmsSchema(env), /Remove embedded credentials/);
  assert.equal(fs.existsSync(path.join(root, "logs/schema.err.log")), false);
  env.DIRECTUS_URL = "http://127.0.0.1";
  await assert.rejects(context.upgradeCmsSchema(env, { from, to }), /Schema log/);
  const log = fs.readFileSync(path.join(root, "logs/schema.err.log"), "utf8");
  assert.ok(log.includes(from) && log.includes(to) && !log.includes(other));
  assert.match(log, /https:\/\/\[redacted\]@localhost/);
  assert.doesNotMatch(log, /short-pass|operator|fixture-password|nested-value|short with spaces|canary|tiny/);
});

test("HTTP pull endpoints accept only the reviewed full commit ID", async t => {
  const { run } = harness(localCheckout(t), { MANAGER_AUTH_PASSWORD: "fixture-only" });
  run('isAuthenticated=()=>true; requireManagerMutation=()=>{}; var pulled=[]; handleRepoPull=async target=>{pulled.push("repo:"+target);return {message:"ok"}}; handleStackAction=async(action,options)=>{pulled.push(action+":"+options.target);return {message:"ok"}};');
  const server = run('module.exports.server');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const settle = async response => {
    const { operation } = await response.json();
    for (let attempt = 0; attempt < 100; attempt++) {
      const latest = (await (await fetch(base + '/api/operations/' + operation.id)).json()).operation;
      if (latest.state !== 'running') return latest;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  for (const body of [{}, { target: 'main' }, { target: '--upload-pack=touch /tmp/x' }, { target: 'a'.repeat(39) },
    { target: 'a'.repeat(40), supersedeTarget: null }, { target: 'a'.repeat(40), supersedeTarget: "short" },
    { target: 'a'.repeat(40), restartManager: "false" }, { target: 'a'.repeat(40), applySchema: "false" }]) {
    assert.equal((await post('/api/repo/pull', body)).status, 400);
    assert.equal((await post('/api/stack/pull-update', body)).status, 400);
  }
  const target = 'c'.repeat(40);
  let response = await post('/api/repo/pull', { target });
  assert.equal(response.status, 202);
  assert.equal((await settle(response)).state, 'succeeded');
  response = await post('/api/stack/pull-update', { target });
  assert.equal(response.status, 202);
  await settle(response);
  assert.equal(run('pulled.join(",")'), `repo:${target},pull-update:${target}`);

  const pending = "d".repeat(40);
  run('repoUpdater.status = async () => ({available:true, branch:"main", head:{hash:"d".repeat(40)}}); pulled = [];');
  assert.equal((await post("/api/stack/pull-update", { target, applySchema: true })).status, 409);
  await run("saveSchemaUpdate")(undefined, { branch: "main", from: target, target: pending,
    count: 1, completed: ["repo:pull"], impact: { schema: true } });
  // A second operator's dialog predates both the pending record and the newly
  // reviewed target. No stale request may ever reach the action or handoff.
  for (const options of [{ target }, { target, supersedeTarget: "a".repeat(40) }, { target: pending, applySchema: true }]) {
    for (const endpoint of ["/api/stack/pull-update", "/api/repo/pull"]) {
      assert.equal((await post(endpoint, { ...options, restartManager: true })).status, 409);
    }
  }
  assert.equal(run("pulled.length"), 0);
  assert.equal(run("managerRestart"), null);
});

test("Linux Build + Restart verifies the build unit before stopping Web and waits for the build", async t => {
  const { run } = harness(temporaryRoot(t), {}, "linux");
  run(`var calls = [], mode = "dev:web", canBuild = false, buildFails = false;
    readUnit = async () => ({ LoadState:"loaded", ExecStart:"npm run " + mode });
    checkWebBuildUnit = async () => { calls.push("check"); if (!canBuild) throw Error("no build unit"); };
    controlSystemd = async (service, action) => calls.push(service.id + ":" + action);
    buildSystemdWeb = async () => { calls.push("build"); if (buildFails) throw Error("build failed"); };`);
  const rebuild = () => run('handleAction("web", "rebuild-restart")');
  await assert.rejects(rebuild(), { statusCode: 409 });
  assert.equal(run('calls.length'), 0);
  run('mode = "start:web"');
  await assert.rejects(rebuild(), /no build unit/);
  assert.equal(run('calls.splice(0).join()'), "check");
  run('canBuild = true; buildFails = true');
  await assert.rejects(rebuild(), /build failed/);
  assert.equal(run('calls.splice(0).join()'), "check,web:stop,build");
  run('buildFails = false');
  await rebuild();
  assert.equal(run('calls.join()'), "check,web:stop,build,web:start");
});

test("Manager checks the next process's login and address before handing over", async t => {
  const root = temporaryRoot(t);
  fs.mkdirSync(path.join(root, "scripts"));
  const { run } = harness(root, { MANAGER_HOST: "127.0.0.1", MANAGER_PORT: "18072", MANAGER_BASE_PATH: "/control" });
  const write = change => {
    const next = { host: "127.0.0.1", port: 18072, basePath: "/control", authEnabled: true, ...change };
    fs.writeFileSync(path.join(root, "scripts/manager-dashboard.cjs"), "exports.managerStatus = () => (" + JSON.stringify(next) + ");");
  };
  write({ authEnabled: false });
  await assert.rejects(run("requestManagerRestart()"), /disables Manager login/);
  write({ port: 18073 });
  await assert.rejects(run("requestManagerRestart()"), /address or base path changed/);
  write({ basePath: "/other" });
  await assert.rejects(run("requestManagerRestart()"), /address or base path changed/);
  assert.equal(run("managerRestart"), null);
  write({});
  await run("verifyManagerRestart()");
});

test("post-update Manager handoff requires consent, changed code and a completed healthy update", async t => {
  for (const platform of ["win32", "linux"]) {
    const root = localCheckout(t);
    const { run, context } = harness(root, {}, platform);
    let finish;
    const launched = new Promise(resolve => { finish = resolve; });
    context.finish = finish;
    run(`var managerChanged = true, failCheck = false, failStart = false, calls = [];
      repoUpdater.prepare = async () => ({ branch:"main", from:"a".repeat(40), impact: { api: true, manager: managerChanged }, to: "b".repeat(40), count: 1 });
      repoUpdater.status = async () => ({ available:true, branch:"main", head:{hash:"b".repeat(40)} });
      getProcessServiceStatus = async () => ({ running:false, healthy:false });
      repoUpdater.fastForward = async () => ({ message: "Pulled fixture" });
      checkoutUnits = async () => ({ api: { ActiveState: "active" } });
      installAppDependencies = async () => {};
      handleAction = async (id, action) => {
        calls.push(id + ":" + action);
        if (action === "start" && failStart) throw Error("start failed");
      };
      verifyManagerRestart = async () => {
        calls.push("preflight");
        if (failCheck) throw Error("invalid controller");
      };
      launchManagerRestart = async () => {
        const journal = await operationJournal.read();
        await releaseManagerRestartLock();
        finish(journal);
      };
      var update = consent => withOperation(systemd ? "repo:pull" : "pull-update", () => systemd
        ? handleRepoPull(undefined, consent) : handleStackAction("pull-update", { restartManager: consent }));`);
    assert.match((await run("update(false)")).message, /Restart Manager/);
    await run("managerChanged = false; update(true)");
    await assert.rejects(run("managerChanged = true; failStart = true; update(true)"), /start failed/);
    assert.equal(run('calls.includes("preflight")'), false);
    const partial = await run("failStart = false; failCheck = true; update(true)");
    assert.match(partial.message, /^Applications updated\. Manager restart failed: invalid controller/);
    assert.equal(run("managerRestart"), null);
    const completed = await run("operationJournal.read()");
    assert.equal(completed.state, "succeeded");
    assert.equal(completed.restartAccepted, undefined);
    assert.equal(completed.steps.at(-1).state, "failed");
    if (platform === "win32") {
      assert.ok(completed.results.length > 0);
      assert.deepEqual(completed.results, structuredClone(partial.results));
    }
    await run("failCheck = false; update(true)");
    assert.equal(run('calls.slice(-2).join()'), platform === "linux" ? "api:start,preflight" : "web:start,preflight");
    assert.equal(run("managerRestart.state"), "pending");
    const journal = await launched;
    assert.equal(journal.state, "succeeded");
    assert.equal(journal.restartAccepted, true);
    assert.match(journal.message, /Manager restart requested/);
    assert.doesNotMatch(journal.message, /Restart Manager to load/);
  }
});

test("Manager restart refuses during work, for foreground processes and when the code on disk cannot load", async t => {
  const root = temporaryRoot(t);
  let loadError = null;
  const spawned = [];
  const launcher = new EventEmitter();
  const childProcess = {
    execFile: (file, args, options, callback) => loadError
      ? callback(Object.assign(new Error('exit 1'), { stderr: loadError }), '', loadError)
      : callback(null, { stdout: '' }),
    spawn: (file, args, options) => { spawned.push({ file, args, options }); return launcher; }
  };
  const foreground = harness(root, {}, 'darwin', childProcess);
  await assert.rejects(foreground.run('requestManagerRestart()'), error => error.statusCode === 400 && /terminal that started it/.test(error.message));

  const { run } = harness(root, {}, 'win32', childProcess);
  run('activeOperation = "web:restart"');
  await assert.rejects(run('requestManagerRestart()'), error => error.statusCode === 409);
  run('activeOperation = null');
  loadError = "scripts/manager-dashboard.cjs:12\nSyntaxError: Unexpected token '}' near fixture-secret";
  await assert.rejects(run('requestManagerRestart()'), error => error.statusCode === 409 && /does not load.*\n[\s\S]*SyntaxError/.test(error.message)
    && !error.message.includes("fixture-secret"));
  assert.equal(run('managerRestart'), null);
  assert.equal(spawned.length, 0);

  loadError = null;
  const restart = await run('requestManagerRestart()');
  assert.equal(restart.state, 'pending');
  const operationPath = path.join(root, "logs", "service-operation");
  await assert.rejects(require("proper-lockfile").lock(operationPath, { realpath: false }), { code: "ELOCKED" });
  await assert.rejects(run('withOperation("web:start", async () => {})'), error => error.statusCode === 409 && /restarting/.test(error.message));
  await run('launchManagerRestart()');
  assert.equal(spawned[0].file, process.execPath);
  assert.deepEqual([...spawned[0].args], [path.join(root, 'scripts/manager-dashboard.cjs'), '--restart-successor']);
  assert.equal(spawned[0].options.stdio[3], "ipc");
  assert.equal(spawned[0].options.detached, true);
  assert.equal(spawned[0].options.windowsHide, true);
  const log = path.join(root, 'logs/manager.restart.log');
  assert.match(fs.readFileSync(log, "utf8"), /starting Node successor/);
  fs.writeFileSync(log, "Restart cancelled.");
  launcher.emit("exit", 1, null);
  assert.equal(run("managerRestart.state"), "failed");
  assert.match(run("managerRestart.message"), /Node successor exited/);
  assert.match((await run('readServiceLogs("manager")')).stdout, /manager.restart.log.*Restart cancelled/s);
  fs.writeFileSync(path.join(root, "logs/manager.out.log"), "ordinary stdout");
  fs.writeFileSync(path.join(root, "logs/manager.err.log"), "启动失败 password=fixture-secret");
  const { errorLog } = await run('readServiceLogs("manager", { errorsOnly: true })');
  assert.match(errorLog, /manager.restart.log.*Restart cancelled.*manager.err.log.*启动失败 password=\[redacted\]/s);
  assert.doesNotMatch(errorLog, /ordinary stdout|fixture-secret/);
  await run('withOperation("api:start", async () => ({ message:"fixture" }))');
});

test("a live Manager detects an early successor exit and cancels only its own stalled restart", async t => {
  const launchers = [];
  const { run, context } = harness(temporaryRoot(t), {}, "win32", {
    execFile() {},
    spawn() {
      const launcher = new EventEmitter();
      launcher.pid = 1234;
      launcher.kill = () => (launcher.cancelled = true);
      launchers.push(launcher);
      return launcher;
    }
  });
  const deadlines = [];
  context.setTimeout = (callback, ms) => {
    assert.equal(ms, 60000);
    deadlines.push(callback);
    return { unref() {} };
  };
  await run("acceptManagerRestart(async () => {}); launchManagerRestart()");
  launchers[0].emit("exit", 0, null);
  assert.match(run("managerRestart.message"), /successor exited \(0\)/);
  await run("acceptManagerRestart(async () => {}); launchManagerRestart()");
  deadlines[0]();
  assert.equal(launchers[0].cancelled, undefined);
  assert.equal(run("managerRestart.state"), "pending");
  deadlines[1]();
  assert.equal(launchers[1].cancelled, true);
  launchers[1].emit("exit", null, "SIGTERM");
  assert.match(run("managerRestart.message"), /timed out after 60 s/);
});

test("Windows handoff restores the listener on failure and waits for a real Node successor", { timeout: 15000 }, async t => {
  const { spawn, execFile } = require("node:child_process");
  const { once } = require("node:events");
  const root = temporaryRoot(t);
  const entry = path.join(root, "scripts", "manager-dashboard.cjs");
  fs.mkdirSync(path.dirname(entry));
  const probe = require("node:net").createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const env = { ...process.env, MANAGER_HOST: "127.0.0.1", MANAGER_PORT: String(port),
    MANAGER_BASE_PATH: "/control", MANAGER_AUTH_PASSWORD: "fixture-only" };
  let child;
  const { run, context } = harness(root, env, "win32", {
    execFile,
    spawn(file, args, options) {
      child = spawn(file, args, { ...options, env });
      return child;
    }
  });
  const server = run("server");
  const exit = Promise.withResolvers();
  context.process.exit = exit.resolve;
  const instance = async () => {
    const response = await fetch("http://127.0.0.1:" + port + "/control/api/manager/status");
    assert.equal(response.status, 401);
    return response.headers.get("X-Manager-Instance");
  };
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  try {
    const before = await instance();
    assert.ok(before);
    // A child that dies after the port was released must not strand the browser.
    fs.writeFileSync(entry, `
      process.once("message", () => process.exit(7));
      process.send({ state:"ready", host:"127.0.0.1", port:${port}, basePath:"/control", authEnabled:true });
    `);
    const restored = once(server, "listening");
    await run("acceptManagerRestart(async () => {}); launchManagerRestart()");
    await restored;
    assert.match(run("managerRestart.message"), /successor exited \(7\)/);
    assert.equal(await instance(), before);

    // Load the actual entry point against the temporary root, resolving
    // its modules from the checkout without copying any environment files.
    fs.writeFileSync(entry, 'require = require("node:module").createRequire(' + JSON.stringify(sourcePath) + '); require.main = module;\n' + source);
    await run("acceptManagerRestart(async () => {}); launchManagerRestart()");
    assert.equal(await exit.promise, 0);
    assert.equal(server.listening, false);
    const after = await instance();
    assert.ok(after);
    assert.notEqual(after, before);
    assert.match(fs.readFileSync(path.join(root, "logs/manager.restart.log"), "utf8"), /loaded.*binding port.*listening on port/s);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      // The simulated old process has exited. Do not run its recovery handler during cleanup.
      child.removeAllListeners("exit");
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
});

test("Linux restart requires owning the unit and the exact sudoers grant, then queues a non-blocking restart", async t => {
  const calls = [];
  let mainPid = 1;
  let sudoAllowed = true;
  const execFile = (file, args, options, callback) => {
    calls.push([file, ...args]);
    if (file === '/usr/bin/sudo' && args[1] === '-l' && !sudoAllowed) return callback(Object.assign(new Error('not allowed'), { code: 1 }));
    callback(null, { stdout: `LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${mainPid}\nNRestarts=2\n` });
  };
  const { run } = harness(temporaryRoot(t), {}, 'linux', execFile);
  await assert.rejects(run('requestManagerRestart()'), error => error.statusCode === 400 && /Cannot confirm this Manager belongs to video-blog-manager\.service/.test(error.message));
  mainPid = process.pid;
  sudoAllowed = false;
  await assert.rejects(run('requestManagerRestart()'), error => error.statusCode === 403 && /manager\.sudoers/.test(error.message));
  assert.equal(run('managerRestart'), null);
  sudoAllowed = true;
  assert.equal((await run('requestManagerRestart()')).state, 'pending');
  const command = ['/usr/bin/systemctl', '--no-block', 'restart', 'video-blog-manager.service'];
  assert.deepEqual(calls.at(-1), ['/usr/bin/sudo', '-n', '-l', ...command]);
  await run('launchManagerRestart()');
  assert.deepEqual(calls.at(-1), ['/usr/bin/sudo', '-n', ...command]);
  const supervisor = await run('managerSupervisor()');
  assert.equal(supervisor.canRestart, true);
  assert.equal(supervisor.restarts, 2);

  // A unit without log redirection reports through the journal instead.
  const logs = await run('readServiceLogs("manager")');
  assert.deepEqual(calls.at(-1).slice(0, 3), ['/usr/bin/journalctl', '--unit', 'video-blog-manager.service']);
  assert.equal(logs.files.stdout, 'journalctl -u video-blog-manager.service');
  const { errorLog } = await run('readServiceLogs("manager", { errorsOnly: true })');
  assert.match(errorLog, /journalctl -u video-blog-manager.service.*LoadState=loaded/s);
  for (const id of ['cms', 'api', 'web']) {
    const unitLogs = await run(`readServiceLogs("${id}")`);
    assert.deepEqual(calls.at(-1).slice(0, 3), ['/usr/bin/journalctl', '--unit', `video-blog-${id}.service`]);
    assert.equal(unitLogs.serviceId, id);
  }
});

test("Linux restart recognizes a wrapped Manager only inside its systemd unit", async t => {
  const group = "/system.slice/video-blog-manager.service";
  let membership = "";
  const execFile = (file, args, options, callback) => {
    const unit = file === "/usr/bin/systemctl";
    if (unit) assert.ok(args[1].split(",").includes("ControlGroup"));
    callback(null, { stdout: unit ? `LoadState=loaded\nActiveState=active\nMainPID=1\nControlGroup=${group}\n` : "" });
  };
  const { run } = harness(temporaryRoot(t), {}, "linux", execFile, {
    "node:fs/promises": { ...fs.promises, readFile: async (file, encoding) => {
      if (file !== "/proc/self/cgroup") return fs.promises.readFile(file, encoding);
      if (membership === null) throw new Error("procfs unavailable");
      return membership;
    } }
  });
  for (membership of [null, "0::/user.slice/session.scope", "0::" + group + "-other", "1:cpu:" + group]) {
    await assert.rejects(run("requestManagerRestart()"), error => error.statusCode === 400);
  }
  membership = "4:cpu:/other\n1:name=systemd:" + group;
  assert.equal((await run("managerSupervisor()")).canRestart, true);
  membership = "0::" + group + "/workers";
  assert.equal((await run("requestManagerRestart()")).state, "pending");
  await run("launchManagerRestart()");
});

test("restart excludes a CLI operation throughout preflight and unlocks on rejection", async t => {
  const root = temporaryRoot(t), operationPath = path.join(root, "logs", "service-operation");
  const manager = harness(root);
  let enter, resume;
  manager.context.started = new Promise(resolve => { enter = resolve; });
  manager.context.enter = enter;
  manager.context.preflight = new Promise(resolve => { resume = resolve; });
  manager.run('verifyManagerRestart = async () => { enter(); await preflight; throw new Error("rejected"); }');
  const restart = manager.run("requestManagerRestart()");
  await manager.context.started;
  const lockfile = require("proper-lockfile");
  await assert.rejects(lockfile.lock(operationPath, { realpath: false }), { code: "ELOCKED" });
  resume();
  await assert.rejects(restart, /rejected/);
  const release = await lockfile.lock(operationPath, { realpath: false });
  try { await assert.rejects(manager.run("requestManagerRestart()"), { statusCode: 409 }); }
  finally { await release(); }
});

test("restart polling restores controls at the deadline when every status request fails", async () => {
  const script = require("./manager-dashboard.cjs").html().match(/<script>([\s\S]*?)<\/script>/)[1];
  const watcher = script.match(/    async function watchManagerRestart\(pending\) \{[\s\S]*?\n    \}/)[0];
  const messages = [], busy = [];
  const context = vm.createContext({ managerRestartPending: { pid: 1, startedAt: Date.now() - 91000 },
    setTimeout: callback => callback(), fetch: async () => { throw new Error("offline"); },
    apiPath: value => value, AbortSignal, setSyncState() {}, setBusy: value => busy.push(value),
    setActionReadout: text => messages.push(text), managerRestartFeedback: null, statusAvailable: true,
    scheduleLogPoll() {}, refresh() {}, logPollIntervalMs: 1000 });
  await vm.runInContext(watcher + "\nwatchManagerRestart(managerRestartPending)", context);
  assert.equal(context.managerRestartPending, null);
  assert.equal(context.statusAvailable, false);
  assert.deepEqual(busy, [false]);
  assert.match(messages[0], /not confirmed after 90 s/);
});

test("Manager reports its own code that changed on disk since it loaded", async t => {
  const root = temporaryRoot(t);
  const file = path.join(root, 'scripts/manager-extra.cjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'module.exports = 1;\n');
  const { run, context } = harness(root);
  context.require.cache = { [file]: {}, [path.join(root, 'node_modules/pkg/index.js')]: {}, [path.join(path.dirname(root), 'outside.cjs')]: {} };
  run('snapshotLoadedCode()');
  assert.equal(run('[...loadedCode.keys()].join(",")'), 'scripts/manager-extra.cjs');
  assert.equal(await run('loadedCodeChanges().then(JSON.stringify)'), '[]');
  fs.writeFileSync(file, 'module.exports = 22;\n');
  assert.equal(await run('loadedCodeChanges().then(JSON.stringify)'), '["scripts/manager-extra.cjs"]');
  fs.writeFileSync(file, 'module.exports = 1;\n');
  assert.equal(await run('loadedCodeChanges().then(JSON.stringify)'), '[]');
});
