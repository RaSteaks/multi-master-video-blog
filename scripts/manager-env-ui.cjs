const { convertUnits } = require("./manager-env-schema.cjs");

function envStyles() {
  return `
    #envCenter [hidden], #envSetup [hidden], #envDialog [hidden] { display: none; }
    #envCenter { min-width: 0; overflow-wrap: anywhere; }
    #envCenter summary { cursor: pointer; font-weight: 600; }
    .env-bar, .env-controls, .env-footer { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; }
    .env-bar { border-bottom: 1px solid var(--line); border-radius: var(--radius) var(--radius) 0 0; background: var(--surface-2); padding: 12px 16px; }
    #envFile { flex: 0 1 180px; font: 600 14px var(--font); }
    #envSearch { flex: 1 1 160px; max-width: 400px; margin-right: auto; font: 14px var(--font); }
    .env-bar .mode-switch { margin-right: 0; }
    .env-info { padding: 14px 16px; }
    #envPath { font: 600 13px var(--mono); }
    .env-info .notice { margin-top: 10px; }
    .env-group { border-top: 1px solid var(--line); }
    .env-group summary { padding: 12px 16px; }
    .env-group summary:hover { background: var(--surface-2); }
    .env-group summary span { color: var(--muted); margin-left: 8px; font-size: 12px; }
    .env-row, .env-version { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: center; gap: 10px 20px; padding: 11px 16px; border-top: 1px solid var(--line); }
    .env-row[data-changed=true] { box-shadow: inset 3px 0 var(--accent); background: var(--surface-2); }
    .env-row label { display: block; color: var(--text); font-weight: 500; }
    .env-row .mono { font-size: 12px; color: var(--muted); }
    .env-controls .cred-input { flex: 1 1 112px; width: 0; }
    .env-controls .env-unit { flex: 0 0 84px; }
    .env-controls .button { padding: 0 10px; }
    .env-row [data-error], #envDialogError { color: var(--bad); font-size: 13px; }
    .env-version { grid-template-columns: minmax(0, 1fr) auto; }
    .env-footer { padding: 12px 16px; position: sticky; bottom: 0; z-index: 2; background: var(--surface); border-top: 1px solid var(--line); border-radius: 0 0 var(--radius) var(--radius); }
    #envCount { margin-right: auto; font-weight: 600; font-variant-numeric: tabular-nums; }
    #envRaw { max-height: 480px; overflow: auto; margin: 0; padding: 16px; background: var(--surface-2); white-space: pre-wrap; font: 13px/1.65 var(--mono); }
    #envDialog { width: min(660px, calc(100vw - 24px)); padding: 20px; overflow-wrap: anywhere; }
    #envImpact { white-space: pre-line; margin-block: 10px; }
    #envDiff { margin: 12px 0; max-height: 40vh; overflow: auto; border-block: 1px solid var(--line); font: 13px/1.6 var(--mono); }
    #envDiff > div { padding: 9px 0; }
    #envDiff > div + div { border-top: 1px solid var(--line); }
    #envDiff del, #envDiff ins { display: block; white-space: pre-wrap; text-decoration: none; }
    #envDiff del { color: var(--bad); }
    #envDiff ins { color: var(--ok); }
    #envDialog .dlg-ops { flex-wrap: wrap; margin-top: 14px; }
    #envForceLabel { display: block; margin: 10px 0; color: var(--warn); }
    #envSetup { width: min(680px, calc(100vw - 24px)); max-height: calc(100dvh - 32px); overflow-wrap: anywhere; }
    #envSetup header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 16px 16px 0; }
    #envSetup .setup-help { padding: 6px 16px 14px; color: var(--muted); font-size: 13px; }
    #envSetup #envPath, #envSetup #envSource, #envSetup .env-group:first-child > summary { display: none; }
    #envSetup .env-info { padding: 0 16px; }
    #envSetup .env-info .notice { margin: 0 0 12px; }
    #envSetup .env-group:first-child { border: 0; }
    #envSetup .env-group summary { cursor: pointer; font-weight: 600; }
    #envSetup .env-group:first-child .env-row { grid-template-columns: minmax(0, 1fr); gap: 6px; }
    #envSetup .env-group:first-child .mono { display: none; }
    #envSetup .env-row label { font-weight: 600; }
    #envSetup .env-group:first-child .cred-input { min-width: min(220px, 100%); }
    #envSetup .env-controls [data-error]:empty { display: none; }
    #envSetup .env-footer { border-radius: 0; }
    #envSetup .setup-tools { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 16px 14px; }
    #envDiscover { margin: 10px 0 0; }
    #envSetup #envDiscover { margin: 0 0 12px; }
    @media (max-width: 740px) {
      .env-row, .env-version { grid-template-columns: minmax(0, 1fr); }
      .env-bar .button { flex: 1 1 auto; }
      #envFile { flex: 1 1 120px; }
      #envSearch { max-width: none; flex-basis: 100%; order: 1; }
      #envCount { flex: 1 0 100%; }
      .env-footer .button { flex: 1; }
      #envCenter .cred-input, #envSetup .cred-input { font-size: 16px; }
      .env-controls .env-unit { flex-basis: 76px; }
      .env-controls { gap: 6px; }
      #envDialog { padding: 16px; }
    }
  `;
}

function envSection(role = "primary") {
  return `
    <section id="envCenter" class="panel" aria-label="配置文件" lang="zh-CN">
      <div class="env-bar">
        <select class="cred-input" id="envFile" aria-label="配置文件">
          ${role === "worker" ? "" : '<option value="api">Upload API</option><option value="cms">Directus CMS</option><option value="web">Frontend Web</option><option value="resources">共享资源</option>'}
          ${role === "primary" ? "" : '<option value="worker">Video Worker</option>'}
          <option value="manager">Manager</option>
        </select>
        <button type="button" class="button" id="envReload">重新读取</button>
        <input type="search" class="cred-input" id="envSearch" placeholder="搜索变量名、分组或说明" aria-label="搜索配置" autocomplete="off" disabled>
        <div class="mode-switch" aria-label="配置视图" role="group">
          <button type="button" class="button active" data-env-view="fields" aria-pressed="true">参数</button>
          <button type="button" class="button" data-env-view="raw" aria-pressed="false">原文</button>
          <button type="button" class="button" data-env-view="history" aria-pressed="false">历史</button>
        </div>
      </div>
      <div id="envEditor">
        <div class="env-info">
          <p id="envPath"></p><p id="envSource" class="field-help"></p>
          <p id="envBlock" class="notice" data-tone="warn" hidden></p>
          ${role === "primary" ? "" : '<button type="button" class="button" id="envDiscover" hidden>自动查找 FFmpeg 和 FFprobe</button>'}
          <p id="envMessage" class="notice" role="status" data-tone="warn">配置组件未加载，请刷新页面并确认 Manager 已更新并重启。</p>
        </div>
        <div id="envFields"></div>
        <pre id="envRaw" aria-label="已保存的原文（只读，已隐藏密钥和注释）" hidden></pre>
        <div id="envHistory" hidden></div>
        <div class="env-footer">
          <span id="envCount" aria-live="polite">未保存 0 项</span>
          <button class="button" id="envDiscard" disabled>撤销全部</button>
          <button class="button primary" id="envPreview" disabled>预览改动</button>
        </div>
      </div>
    </section>`;
}

// Dialogs stay outside the views: a hidden view must not hide a modal.
function envDialogs(role = "primary", platform = process.platform) {
  return `
    ${role === "primary" ? "" : `<dialog id="envSetup" class="action-dialog" lang="zh-CN" aria-labelledby="envSetupTitle" data-windows="${platform === "win32"}">
      <header><h2 id="envSetupTitle">节点快速配置</h2><button class="button" id="envClose">关闭</button></header>
      <p class="setup-help">使用节点服务器上的绝对路径。工作目录须与主站媒体目录分开。保存并应用会启动或重启节点。</p>
      <div class="setup-tools">
        ${role === "combined" ? '<button class="button" id="envTools">从主站补全工具路径</button>' : ""}
        <button class="button" id="envSetupReload">重新读取</button>
        <button class="button" id="envFull">完整配置与历史</button>
      </div>
    </dialog>`}
    <dialog id="envDialog" class="action-dialog" aria-labelledby="envDialogTitle">
      <h2 id="envDialogTitle">预览配置改动</h2>
      <p id="envImpact"></p><div id="envDiff"></div>
      <p class="notice" id="envCaution" data-tone="warn" hidden></p>
      <label id="envForceLabel" hidden><input type="checkbox" id="envForce"> 仍要应用，可能中断写入和媒体任务</label>
      <p id="envDialogError" role="alert"></p>
      <div class="dlg-ops">
        <button class="button" id="envCancel" autofocus>取消</button>
        <button class="button" id="envSave">仅保存</button>
        <button class="button primary" id="envApply">保存并应用</button>
      </div>
    </dialog>`;
}

// Serialized as a second CSP-hashed script. All environment data is fetched
// after authentication and inserted with textContent or DOM properties.
function mountEnvironment(convertUnits) {
  const el = id => document.getElementById("env" + id);
  const center = el("Center"), dialog = el("Dialog"), fields = el("Fields"), setup = el("Setup");
  const windows = setup?.dataset.windows === "true";
  const workerPaths = {
    VIDEO_WORKER_ROOT: windows ? "D:/VideoWorkerData" : "/var/lib/video-blog-worker",
    FFMPEG_PATH: windows ? "D:/ffmpeg/bin/ffmpeg.exe" : "/usr/bin/ffmpeg",
    FFPROBE_PATH: windows ? "D:/ffmpeg/bin/ffprobe.exe" : "/usr/bin/ffprobe"
  };
  const views = center.querySelectorAll("[data-env-view]");
  const changes = new Map(), errors = new Set();
  let data, reviewed, pendingId, setupRequests;
  let loading = false;
  function note(message = "", tone = "warn") {
    el("Message").textContent = message;
    el("Message").hidden = !message;
    el("Message").dataset.tone = tone;
    if (message && setup?.open) setup.scrollTop = 0;
  }
  function sync() {
    el("Count").textContent = "未保存 " + changes.size + " 项";
    el("Discard").disabled = !changes.size || loading;
    el("Preview").disabled = !changes.size || errors.size > 0 || loading || Boolean(data?.source.blocked);
    el("Reload").disabled = loading;
    el("File").disabled = loading;
    el("Search").disabled = loading || !data;
    if (setup) {
      el("SetupReload").disabled = loading;
      el("Discover").hidden = data?.source.file !== "worker" || fields.hidden;
      el("Discover").disabled = loading || Boolean(data?.source.blocked);
    }
    if (el("Tools")) el("Tools").disabled = loading || !data || Boolean(data.source.blocked);
    for (const button of views) button.disabled = loading || !data;
    fields.inert = loading;
    el("History").inert = loading;
    if (changes.size) window.addEventListener("beforeunload", warnBeforeLeaving);
    else window.removeEventListener("beforeunload", warnBeforeLeaving);
    // The sidebar badge and the overview check report unsaved drafts.
    onEnvDraft(changes.size, Boolean(data?.source.blocked));
  }
  function warnBeforeLeaving(event) {
    event.preventDefault();
    event.returnValue = "";
  }
  async function request(route, body, signal) {
    const options = body ? { method: "POST", headers: MUTATION_HEADERS, body: JSON.stringify(body) } : { cache: "no-store" };
    const response = await managerFetch(apiPath("/api/env" + route), { ...options, signal });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "请求失败，请重新读取。");
    return result;
  }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(text, action) {
    const node = element("button", "button", text);
    node.type = "button";
    node.onclick = action;
    return node;
  }
  function hideWorkerToken() {
    const reveal = el("Reveal");
    if (!reveal) return;
    document.getElementById("field-VIDEO_WORKER_TOKEN").type = "password";
    reveal.textContent = "显示新令牌";
  }
  function rowFor(field) {
    const row = element("div", "env-row");
    row.dataset.key = field.key;
    const title = element("div", "");
    const label = element("label", "", field.label);
    label.htmlFor = "field-" + field.key;
    title.append(label, element("span", "mono", field.key));
    if (field.inherited) title.append(element("p", "field-help", "进程环境已覆盖，需在注入来源修改。"));
    if (field.readOnly) title.append(element("p", "field-help", "启动器参数，仅供查看。"));
    if (field.shared) title.append(element("p", "field-help", "未设置时沿用 resources.env"));
    const controls = element("div", "env-controls");
    const choices = field.type === "boolean" ? ["true", "false"] : field.choices;
    const input = element(choices && !field.secret ? "select" : "input", "cred-input");
    input.id = label.htmlFor;
    input.autocomplete = field.secret ? "new-password" : "off";
    const original = field.value ?? "";
    const unit = element("select", "cred-input env-unit");
    const error = element("p", "");
    error.dataset.error = "";
    error.setAttribute("role", "alert");
    const blocked = Boolean(data.source.blocked || field.inherited || field.readOnly);
    function reset() {
      changes.delete(field.key);
      errors.delete(field.key);
      row.replaceWith(rowFor(field));
      sync();
    }
    const undo = button("撤销", reset);
    undo.hidden = true;
    function changed(value) {
      const dirty = value === null ? field.present : value !== original;
      if (dirty) changes.set(field.key, value);
      else changes.delete(field.key);
      row.dataset.changed = String(dirty);
      undo.hidden = !dirty;
      sync();
    }
    function update() {
      error.textContent = "";
      errors.delete(field.key);
      let value = input.value;
      if (choices && !field.secret && !value) value = null;
      if (field.units && !field.secret && value) {
        try { value = convertUnits(value, field.units[unit.value]); }
        catch (issue) {
          error.textContent = issue.message;
          errors.add(field.key);
        }
      }
      changed(value);
    }
    input.disabled = blocked;
    if (field.secret) {
      input.type = "password";
      input.placeholder = "输入新值";
      const workerToken = field.file === "worker" && field.key === "VIDEO_WORKER_TOKEN" && !blocked;
      input.hidden = !workerToken || field.secret.set;
      const replace = button("替换", () => {
        replace.hidden = true;
        input.hidden = false;
        input.focus();
      });
      replace.disabled = blocked;
      if (input.hidden) controls.append(element("span", "cred-state", field.secret.hint), replace);
      if (workerToken) {
        input.placeholder = "粘贴专用令牌，或点击生成";
        const generate = button("生成令牌", () => {
          input.value = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join("");
          input.type = "password";
          reveal.hidden = false;
          reveal.textContent = "显示新令牌";
          update();
          input.focus();
        });
        generate.hidden = field.secret.set;
        replace.addEventListener("click", () => { generate.hidden = false; });
        const reveal = button("显示新令牌", () => {
          input.type = input.type === "password" ? "text" : "password";
          reveal.textContent = input.type === "password" ? "显示新令牌" : "隐藏令牌";
          input.select();
        });
        reveal.id = "envReveal";
        reveal.hidden = true;
        label.after(element("p", "field-help", field.secret.set
          ? "已配置，留空保留原令牌。更换后所有主站都需要重新配对。"
          : "请使用独立令牌。节点启动后可用一次性配对码连接主站，无需复制令牌。"));
        controls.append(generate, reveal);
      }
    } else if (choices) {
      input.add(new Option("未设置 · " + field.default, ""));
      for (const value of new Set([...choices, original].filter(Boolean))) input.add(new Option(value, value));
      input.value = original;
    } else {
      input.type = field.type === "url" ? "url" : "text";
      if (field.min !== undefined) input.inputMode = field.units ? "decimal" : "numeric";
      input.value = original;
      input.placeholder = field.default === "" ? "未设置" : "默认 " + field.default;
      if (field.file === "worker" && workerPaths[field.key]) input.placeholder = "例如 " + workerPaths[field.key];
    }
    controls.append(input);
    input.oninput = update;
    if (field.units && !field.secret) {
      unit.setAttribute("aria-label", field.key + " 单位");
      unit.disabled = blocked;
      const baseUnit = field.unit || (field.type === "bytes" ? "B" : "ms");
      const amount = original || String(field.default);
      let selected = baseUnit;
      for (const [name, factor] of Object.entries(field.units)) {
        unit.add(new Option(name, name));
        if (/^[1-9]\d{0,15}$/.test(amount) && typeof factor === "number" && BigInt(amount) % BigInt(factor) === 0n) selected = name;
      }
      unit.value = selected;
      let previous = unit.value;
      function display(amount) {
        const factor = field.units[unit.value];
        input.value = !amount || unit.value === baseUnit ? amount : convertUnits(amount, factor, true);
        input.placeholder = "默认 " + field.default + " " + baseUnit;
      }
      display(original);
      unit.onchange = () => {
        try {
          display(input.value === "" ? "" : convertUnits(input.value, field.units[previous]));
          previous = unit.value;
          update();
        } catch (issue) {
          unit.value = previous;
          error.textContent = issue.message;
        }
      };
      controls.append(unit);
    }
    if (field.present && field.clearable && !blocked) {
      controls.append(button(field.secret ? "清除" : "移除", () => {
        errors.delete(field.key);
        controls.replaceChildren(element("span", "cred-state inherited", "待移除"), undo);
        changed(null);
      }));
    }
    controls.append(undo, error);
    row.append(title, controls);
    return row;
  }
  function renderFields() {
    fields.replaceChildren();
    changes.clear();
    errors.clear();
    const groups = new Map();
    for (const field of data.fields) {
      if (!groups.has(field.group)) {
        const group = element("details", "env-group");
        const heading = element("summary", "", field.group);
        heading.append(element("span", ""));
        group.append(heading);
        fields.append(group);
        groups.set(field.group, group);
      }
      groups.get(field.group).append(rowFor(field));
    }
    filter();
    sync();
  }
  function filter() {
    const query = el("Search").value.trim().toLowerCase();
    let first = true;
    for (const group of fields.querySelectorAll("details")) {
      let count = 0;
      for (const row of group.querySelectorAll(".env-row")) {
        row.hidden = !(row.firstChild.textContent + group.firstChild.firstChild.textContent).toLowerCase().includes(query);
        if (!row.hidden) count++;
      }
      group.querySelector("summary span").textContent = count;
      group.hidden = !count;
      group.open = Boolean(query) || first;
      first = false;
    }
    el("Empty")?.remove();
    if (query && !fields.querySelector("details:not([hidden])")) {
      const empty = element("p", "panel-body", "没有匹配的变量。");
      empty.id = "envEmpty";
      fields.append(empty);
    }
  }
  async function view(name) {
    hideWorkerToken();
    for (const button of views) {
      const active = name === button.dataset.envView;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    fields.hidden = el("Search").hidden = name !== "fields";
    el("Raw").hidden = name !== "raw";
    el("History").hidden = name !== "history";
    if (name !== "history") return sync();
    const history = el("History");
    history.replaceChildren();
    loading = true;
    sync();
    try {
      const result = await request("/history?file=" + data.source.file);
      if (!result.versions.length) history.append(element("p", "panel-body", "还没有历史版本。首次保存后会在这里显示旧配置。"));
      for (const version of result.versions) {
        const item = element("div", "env-version");
        const time = element("div", "", new Date(version.time).toLocaleString() + " · " + version.count + " 项");
        time.append(element("p", "field-help mono", version.keys.join(", ")));
        const restore = button("预览恢复", () => preview(version.id));
        restore.disabled = Boolean(data.source.blocked);
        item.append(time, restore);
        history.append(item);
      }
    } catch (error) { note(error.message, "bad"); }
    finally { loading = false; sync(); }
  }
  // An accepted save invalidates the revision even if the follow-up GET
  // fails. Never reuse that revision with an empty editor or retry a write.
  function clearEditor() {
    data = undefined;
    fields.replaceChildren();
    changes.clear();
    errors.clear();
    el("History").replaceChildren();
    el("Raw").textContent = el("Path").textContent = el("Source").textContent = "";
    el("Block").hidden = true;
  }
  async function load(message, tone) {
    loading = true;
    sync();
    note("正在读取配置…");
    try {
      data = await request("?file=" + el("File").value);
      const source = data.source;
      el("Path").textContent = (source.path || "未确认配置来源") + (source.missing ? " · 保存时创建" : "");
      el("Source").textContent = source.loader + (source.unused.length ? " · 当前服务未使用 " + source.unused.join("、") : "");
      el("Block").textContent = source.blocked ? "只读 · " + source.blocked : "";
      el("Block").hidden = !source.blocked;
      el("Raw").textContent = data.raw || "（空文件或当前不可读取）";
      el("Search").value = "";
      renderFields();
      view("fields");
      note(message, tone);
    } catch (error) {
      if (data) el("File").value = data.source.file;
      note((message || "") + " 读取失败，请点击「重新读取」。" + error.message, "bad");
      if (!data && el("File").value === "worker" && !setup.open) notify("读取节点配置失败，请重新打开「快速配置」核对。");
    } finally { loading = false; sync(); }
  }
  async function preview(version) {
    hideWorkerToken();
    if (version && changes.size && !await confirmAction("恢复此版本后将丢弃尚未保存的编辑。", "预览恢复")) return;
    const payload = { file: data.source.file, etag: data.etag, ...(version ? { version } : { changes: Object.fromEntries(changes) }) };
    const signal = setupRequests?.signal;
    loading = true;
    sync();
    note();
    try {
      const { preview } = await request("/preview", payload, signal);
      if (signal && !setup.open) return;
      reviewed = payload;
      el("DialogTitle").textContent = version ? "恢复历史版本" : "预览配置改动";
      const jobs = preview.jobs;
      const check = jobs === null ? "无法核对 API 活动" : jobs && ("媒体任务 " + jobs.active + " · 排队 " + jobs.pending + " · 写入 " + jobs.writes);
      el("Impact").textContent = [preview.path, "生效需重启 " + preview.services.join(" → "),
        preview.rebuild ? "生产 Web 需要重新构建" : "无需重新构建 Web", check].filter(Boolean).join("\n");
      el("Diff").replaceChildren();
      for (const diff of preview.diff) {
        const item = element("div", "");
        item.append(element("strong", "", ({ added: "新增", changed: "修改", removed: "移除" })[diff.kind] + "  " + diff.key));
        if (diff.masked) item.append(element("p", "", diff.masked));
        else {
          if (diff.from !== undefined) item.append(element("del", "", "− " + (diff.from || "（空）")));
          if (diff.to !== undefined) item.append(element("ins", "", "+ " + (diff.to || "（空）")));
        }
        el("Diff").append(item);
      }
      el("Caution").textContent = preview.manual;
      el("Caution").hidden = !preview.manual;
      el("Force").checked = false;
      el("ForceLabel").hidden = Boolean(preview.manual || jobs === undefined || (jobs && !jobs.active && !jobs.pending && !jobs.writes));
      el("Apply").hidden = Boolean(preview.manual);
      el("Apply").disabled = !el("ForceLabel").hidden;
      el("DialogError").textContent = "";
      dialog.showModal();
    } catch (error) {
      if (!signal?.aborted) note(error.message, "bad");
    }
    finally { loading = false; sync(); }
  }
  async function save(apply) {
    loading = true;
    sync();
    el("Save").disabled = el("Apply").disabled = el("Cancel").disabled = el("Force").disabled = true;
    try {
      const result = await request("/save", { ...reviewed, apply, force: apply && el("Force").checked });
      dialog.close();
      clearEditor();
      if (setup?.open) {
        setup.close();
        notify(apply ? "正在应用节点配置，请查看当前任务。" : "已保存节点配置，启动或重启节点后生效。");
      }
      if (result.operation) {
        pendingId = result.operation.id;
        note("配置正在应用，进度和恢复结果会显示在当前任务中。");
        renderOperation(result.operation);
      } else await load(result.message, "ok");
    } catch (error) {
      el("DialogError").textContent = error.message;
    } finally {
      el("Save").disabled = el("Cancel").disabled = el("Force").disabled = false;
      el("Apply").disabled = !el("ForceLabel").hidden && !el("Force").checked;
      loading = Boolean(pendingId);
      sync();
    }
  }
  function showCenter() {
    navigate("env", { focus: false });
    el("File").focus({ preventScroll: true });
  }
  if (setup) {
    el("Close").onclick = () => setup.close();
    el("Full").onclick = () => setup.close("full");
    setup.onclose = () => {
      // Only the preview and tool suggestions belong to this dialog. The
      // shared editor's reads and confirmed saves must survive the handoff.
      setupRequests.abort();
      setupRequests = undefined;
      hideWorkerToken();
      center.append(el("Editor"));
      if (setup.returnValue === "full") showCenter();
      else if (changes.size) notify("尚未保存，重新打开快速配置可继续填写。");
    };
  }
  async function fillWorkerTools(local) {
    const signal = setupRequests?.signal;
    const timeout = AbortSignal.timeout(10000);
    loading = true;
    sync();
    note(local ? "正在节点服务器上查找 FFmpeg 和 FFprobe…" : "正在读取主站工具路径…");
    try {
      const route = local ? "/worker-tools?source=local" : "/worker-tools";
      const { paths } = await request(route, undefined, signal ? AbortSignal.any([signal, timeout]) : timeout);
      if (signal?.aborted) return;
      let filled = 0;
      const missing = [];
      for (const [key, name] of [["FFMPEG_PATH", "FFmpeg"], ["FFPROBE_PATH", "FFprobe"]]) {
        const input = document.getElementById("field-" + key);
        if (!input || input.disabled || input.type !== "text") continue;
        const value = input.value.trim().toLowerCase();
        const command = name.toLowerCase();
        if (value && !(local && (value === command || value === command + ".exe"))) continue;
        if (!paths[key]) {
          missing.push(name);
          continue;
        }
        input.value = paths[key];
        input.dispatchEvent(new Event("input"));
        filled++;
      }
      const prefix = local ? "已自动填入 " : "已从主站补全 ";
      const result = filled ? prefix + filled + " 项。" : "";
      if (missing.length) note(result + "请手动填写 " + missing.join("、") + " 的绝对路径。");
      else note(result || "没有需要补全的空项。", "ok");
    } catch (error) {
      if (!signal?.aborted) note((local ? "查找工具失败。" : "无法读取主站工具路径。") + error.message, "bad");
    }
    finally {
      if (signal?.aborted) note();
      loading = false;
      sync();
    }
  }
  if (setup) el("Discover").onclick = () => fillWorkerTools(true);
  if (el("Tools")) el("Tools").onclick = () => fillWorkerTools(false);
  // The editor loads when its page opens. Leaving the page hides a revealed
  // worker token; drafts stay so the operator can come back to them.
  onView("env", () => { if (!data && !loading) load(); }, hideWorkerToken);
  document.addEventListener("click", async event => {
    const target = event.target.closest("[data-configure]");
    if (!target || loading) return;
    const file = target.dataset.configure;
    const requestedOrigin = target.dataset.origin;
    const direct = target.dataset.direct;
    if (changes.size && data?.source.file !== file && !await confirmAction("切换文件会丢弃未保存的编辑。", "放弃改动")) return;
    if (data?.source.file !== file) {
      el("File").value = file;
      if (file === "worker") clearEditor();
      else {
        await load();
        if (data?.source.file !== file) return showCenter();
      }
    }
    const key = direct ? "VIDEO_WORKER_DIRECT_ORIGINS" : "VIDEO_WORKER_ORIGINS";
    el("Search").value = file === "api" ? key : "";
    filter();
    await view("fields");
    if (file === "worker") {
      // Move the live editor, keeping a single draft, revision and preview.
      // Service cards are replaced by polling and cannot own form inputs.
      setup.append(el("Editor"));
      setupRequests = new AbortController();
      setup.returnValue = "";
      setup.showModal();
      setup.scrollTop = 0;
      if (!data) await load();
      return;
    }
    // Pre-fill a draft only. Keep unrelated allowed addresses and require
    // the same preview, save and API restart as a manual setting change.
    const worker = state?.services.find(item => item.id === "worker");
    const input = document.getElementById("field-" + key);
    const origin = requestedOrigin || (worker?.healthy && worker.origin?.startsWith("http://") ? worker.origin : "");
    if (file === "api" && direct && input?.type === "text" && !input.disabled) {
      const mappings = input.value.split(",").map(value => value.trim()).filter(value =>
        value && URL.parse(value.split("=")[0].trim())?.origin !== direct);
      const ingress = target.dataset.ingress;
      if (ingress) mappings.push(direct === ingress ? direct : direct + "=" + ingress);
      input.value = mappings.join(",");
      input.dispatchEvent(new Event("input"));
      note("已更新直收地址草稿。请核对所有映射，预览改动并保存应用，新上传会使用更新后的路径。");
    } else if (file === "api" && origin && input?.type === "text" && !input.disabled &&
        (requestedOrigin || !changes.has("VIDEO_WORKER_ORIGINS"))) {
      const addresses = input.value.split(",").map(address => address.trim()).filter(Boolean);
      if (!addresses.some(value => URL.parse(value)?.origin === origin)) {
        input.value = [...addresses, origin].join(",");
        input.dispatchEvent(new Event("input"));
        note("已填入节点地址。请预览改动并保存应用，API 重启后返回“处理节点”页配对。");
      } else if (requestedOrigin) {
        note("地址已在配置中。如尚未生效，请保存改动并重启 API，再刷新连接。");
      }
    }
    showCenter();
  });
  el("Search").oninput = filter;
  async function reload() {
    hideWorkerToken();
    if (changes.size && !await confirmAction("尚有未保存的改动，确定放弃并重新读取？", "放弃改动")) {
      el("File").value = data.source.file;
      return;
    }
    await load();
  }
  el("File").onchange = el("Reload").onclick = reload;
  if (setup) el("SetupReload").onclick = reload;
  for (const button of views) button.onclick = () => view(button.dataset.envView);
  el("Discard").onclick = renderFields;
  el("Preview").onclick = () => preview();
  el("Cancel").onclick = () => dialog.close();
  el("Force").onchange = () => { el("Apply").disabled = !el("Force").checked; };
  el("Save").onclick = () => save(false);
  el("Apply").onclick = () => save(true);
  dialog.oncancel = event => { if (loading) event.preventDefault(); };
  dialog.onclose = () => { reviewed = undefined; };
  note();
  return operation => {
    if (pendingId !== operation.id || operation.state === "running") return;
    pendingId = undefined;
    load(operation.message, operation.state === "succeeded" ? "ok" : "bad");
  };
}

function envScript() {
  return "const onEnvOperation = (" + mountEnvironment.toString() + ")(" + convertUnits.toString() + ");";
}

module.exports = { envStyles, envSection, envDialogs, envScript };
