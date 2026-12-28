const assert = require("node:assert/strict");
const { test } = require("node:test");
const vm = require("node:vm");
const { html } = require("../scripts/manager-dashboard.cjs");

function taskHarness() {
  // Exercise the emitted browser functions with journal snapshots, never services.
  const script = html().match(/<script>([\s\S]*?)<\/script>/)[1];
  const nodes = new Map();
  const context = vm.createContext({ document: { getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, {});
    return nodes.get(id);
  } } });
  const functions = ["esc", "taskLabel", "taskPhase", "renderCurrentTasks", "renderOperation"].map(name =>
    script.match(new RegExp("    function " + name + "\\([\\s\\S]*?^    }", "m"))[0]);
  // Task wording is shared with the sidebar strip and the overview checks.
  const wording = script.match(/    const TASK_NAMES[\s\S]*?(?=\n\n    function taskLabel)/)[0];
  vm.runInContext(`
    let latestOperationStartedAt='', lastOperationSignature='', trackedOperationId=null, schemaOperationId=null;
    let trackedOperationStartedAt='', submittingOperation=false, refreshPromise=null, statusAvailable=true;
    let operationPollTimer=null, latestOperation=null; const finishedOperations=new Set(), observedOperations=new Set();
    function setBusy() {} function setActionReadout() {} function scheduleOperationPoll() {}
    function clearTimeout() {} function refresh() {} function renderTaskStrip() {} function renderChecks() {}
  ` + wording + "\n" + functions.join("\n"), context);
  return {
    nodes,
    render(operation) { context.operation = operation; vm.runInContext("renderOperation(operation)", context); },
    content() { return nodes.get("currentTasks").innerHTML; }
  };
}

function operation(label, state = "running", steps = []) {
  return { id: "task-1", label, state, steps, startedAt: "2026-10-22T00:00:00Z", message: "Result" };
}

test("current tasks name start, stop and restart for all four services before a phase begins", () => {
  for (const [id, name] of Object.entries({ postgres: "PostgreSQL", cms: "CMS", api: "API", web: "web" })) {
    for (const [action, verb] of Object.entries({ start: "启动", stop: "停止", restart: "重启" })) {
      const ui = taskHarness();
      ui.render(operation(id + ":" + action));
      assert.ok(ui.content().includes("当前正在" + verb + name));
      assert.match(ui.content(), /正在准备/);
    }
  }
});

test("batch commands show their actual active service and phase", () => {
  for (const [id, name] of Object.entries({ postgres: "PostgreSQL", cms: "CMS", api: "API", web: "web" })) {
    const ui = taskHarness();
    ui.render(operation("restart-all", "running", [
      { serviceId: "web", phase: "stop", state: "succeeded" },
      { serviceId: id, phase: "start", state: "running" }
    ]));
    assert.match(ui.content(), /当前正在重启全部服务/);
    assert.ok(ui.content().includes(name + " · 启动并检查健康状态"));
  }
  for (const label of ["start-all", "stop-all", "refresh-app", "upload-tokens", "web-mode:production", "web-mode:development", "web:rebuild-restart", "repo:fetch", "repo:pull", "pull-update"]) {
    const ui = taskHarness();
    ui.render(operation(label));
    assert.doesNotMatch(ui.content(), /undefined|当前没有/);
  }
});

test("empty, restored, completed, failed and interrupted tasks stay distinct from stale snapshots", () => {
  for (const state of ["succeeded", "failed", "interrupted"]) {
    const ui = taskHarness();
    ui.render(null);
    assert.match(ui.content(), /当前没有正在执行的任务/);
    ui.render(operation("web:restart"));
    ui.render(null); // Late empty response must not hide an accepted command.
    assert.match(ui.content(), /当前正在重启web/);
    ui.render(operation("web:restart", state));
    assert.match(ui.content(), /当前没有正在执行的任务/);
    assert.equal(ui.nodes.get("operationPanel").hidden, false);
    ui.render(operation("web:restart"));
    assert.match(ui.content(), /当前没有正在执行的任务/);
  }
});

test("application update explains installation progress and keeps dependency logs discoverable", () => {
  const ui = taskHarness();
  ui.render(operation("refresh-app", "running", [{ serviceId: "app-dependencies", phase: "install", state: "running" }]));
  assert.match(ui.content(), /API 与 Web 依赖 · 安装依赖/);
  assert.match(ui.nodes.get("operationSummary").textContent, /API \+ Web dependencies \/ Install dependencies/);
  assert.match(html(), /data-log="app-dependencies"/);
  assert.doesNotMatch(html(), /Install changed dependencies first|install changed dependencies first/);
});

test("task phase content is escaped before rendering", () => {
  const ui = taskHarness();
  ui.render(operation("restart-all", "running", [{ serviceId: "<img src=x>", phase: "<script>", state: "running" }]));
  assert.doesNotMatch(ui.content(), /<img|<script/);
  assert.match(ui.content(), /&lt;img/);
});

test("Git updates name the repository phase in both task panels", () => {
  const ui = taskHarness();
  ui.render(operation("pull-update", "running", [
    { serviceId: "repo", phase: "fetch", state: "succeeded" },
    { serviceId: "web", phase: "stop", state: "succeeded" },
    { serviceId: "repo", phase: "pull", state: "running" }
  ]));
  assert.match(ui.content(), /当前正在拉取仓库并更新 API 和 Web/);
  assert.match(ui.content(), /Git 仓库 · 快进到目标提交/);
  assert.match(ui.nodes.get("operationSummary").textContent, /Git repository \/ Fast-forward/);
  assert.match(html(), /data-log="repo"/);
  const schema = taskHarness();
  schema.render(operation("repo:pull", "running", [{ serviceId: "schema", phase: "migrate", state: "running" }]));
  assert.match(schema.content(), /CMS 数据结构 · 升级数据结构/);
  assert.match(schema.nodes.get("operationSummary").textContent, /CMS schema \/ Upgrade schema/);
  assert.match(html(), /data-log="schema"/);
  const manager = taskHarness();
  manager.render(operation("repo:pull", "running", [{ serviceId: "manager", phase: "preflight", state: "running" }]));
  assert.match(manager.content(), /Manager · 重启前检查/);
  assert.match(manager.nodes.get("operationSummary").textContent, /Manager \/ Check restart/);
});

test("a failed step shows its error once while the summary names the step", () => {
  const ui = taskHarness();
  const error = "error: Entry 'docs/linux-deployment.md' not uptodate. Cannot merge.";
  ui.render({ ...operation("repo:pull", "failed", [{ serviceId: "repo", phase: "fetch", state: "failed", message: error }]), message: error });
  assert.equal(ui.nodes.get("operationSummary").textContent, "Needs attention · Git repository / Fetch and check failed.");
  assert.equal(ui.nodes.get("operationSteps").innerHTML.split("Cannot merge.").length, 2);
  // A recovery result differs from the failed step, so the summary still reports it.
  const recovered = taskHarness();
  recovered.render(operation("web-mode:production", "failed", [{ serviceId: "web", phase: "build", state: "failed", message: "Build failed" }]));
  assert.equal(recovered.nodes.get("operationSummary").textContent, "Needs attention · Result");
});
