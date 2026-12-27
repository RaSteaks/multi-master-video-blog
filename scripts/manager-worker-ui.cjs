const { videoWorkerOrigin } = require("../config/video-workers.cjs");

function workerStyles() {
  return `
    #workerLinks { min-width: 0; overflow-wrap: anywhere; }
    #workerLinks [hidden] { display: none; }
    #workerLinks > summary { cursor: pointer; font-size: 16px; font-weight: 600; padding: 15px 16px; }
    #workerLinks > summary span { margin-inline-start: 10px; color: var(--muted); font: 13px var(--font); }
    #workerLinks fieldset { border: none; min-width: 0; margin: 0; padding: 0; }
    #workerLinks .link-block { display: grid; gap: 12px; border-top: 1px solid var(--line); padding: 16px; }
    #workerLinks h3 { font-size: 15px; font-weight: 600; }
    #workerLinks .link-fields { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, .8fr) minmax(0, 1fr); gap: 12px; }
    #workerLinks .cred-input { width: 100%; min-width: 0; margin-top: 5px; }
    #workerLinks .link-bar, #workerLinks .link-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 16px; }
    #workerLinks .link-row { border-bottom: 1px solid var(--line); padding-block: 12px; }
    #workerLinks .link-row > div { min-width: 0; }
    #workerLinks .link-report { flex-basis: 100%; font-size: 13px; line-height: 1.6; }
    #workerLinks .link-report:empty { display: none; }
    #workerLinks .link-report summary { cursor: pointer; }
    #workerLinks .link-report strong { color: var(--warn); }
    #workerLinks .link-report[data-level=full] strong { color: var(--ok); }
    #workerLinks .link-report[data-level=incompatible] strong { color: var(--bad); }
    #workerLinks .link-report dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 196px), 1fr));
      gap: 8px 16px; margin: 8px 0; padding: 12px; background: var(--surface-2); border-radius: var(--radius-sm); }
    #workerLinks .link-report dt { color: var(--muted); }
    #workerLinks .link-report dd { margin: 0; }
    #workerLinks .link-direct { flex: 1 0 100%; display: grid; grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px; align-items: end; background: var(--surface-2); padding: 12px; border-radius: var(--radius-sm); }
    #workerLinks .link-direct p { grid-column: 1 / -1; }
    #workerLinks .link-row code { font: 13px/1.6 var(--mono); color: var(--muted); }
    #workerLinks .link-row strong { margin-inline-end: 10px; }
    #workerLinks .link-default { color: var(--ok); font-weight: 600; }
    #workerLinks .link-disabled { color: var(--bad); }
    #workerLinks .link-note { color: var(--muted); font-size: 13px; line-height: 1.6; }
    #workerLinks input[type=checkbox] { vertical-align: middle; margin-right: 6px; accent-color: var(--accent); }
    #workerLinks .link-message { margin: 12px 16px; }
    #workerLinks .link-row .link-message { flex-basis: 100%; margin: 0; }
    #workerLinks .link-block > .link-message { margin: 0; }
    #linkInviteResult { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: end; }
    #linkInviteResult .link-note { grid-column: 1 / -1; }
    @media (max-width: 740px) {
      #workerLinks > summary span { display: block; margin: 4px 0 0 16px; }
      #workerLinks .link-fields, #workerLinks .link-direct { grid-template-columns: minmax(0, 1fr); }
      #linkInviteResult { grid-template-columns: minmax(0, 1fr); }
      #workerLinks .worker-tools { width: 100%; }
      #workerLinks .cred-input { font-size: 16px; }
      #workerLinks .link-row > div:first-child { flex-basis: 100%; }
    }`;
}

function workerSection(role) {
  const receiver = role !== "worker";
  return `<details class="panel" id="workerLinks" lang="zh-CN">
    <summary>视频节点连接<span>${receiver ? "主站配对、连接测试和默认处理服务器" : "为主站生成一次性配对码"}</span></summary>
    <fieldset id="linkControls">
    ${receiver ? `<div class="link-block">
      <div class="link-bar"><h3 id="linkDefault">主站处理分配</h3>
        <div class="worker-tools">
          <button class="button" type="button" id="linkReload">刷新连接</button>
          <button class="button" type="button" id="linkCheckAll" hidden>检查全部节点</button>
          <button class="button" type="button" id="linkReset" hidden>改用主服务器</button>
        </div>
      </div>
      <p class="link-note" id="linkVersions" hidden></p>
      <div id="linkServers"></div>
      <form id="linkForm" autocomplete="off">
        <div class="link-fields">
          <label>主站可访问的节点地址
            <input class="cred-input" id="linkOrigin" type="url" list="linkOrigins" maxlength="2048" required
              placeholder="https://gpu.example.com" spellcheck="false" aria-describedby="linkHint">
          </label>
          <datalist id="linkOrigins"></datalist>
          <label>节点名称<input class="cred-input" id="linkName" maxlength="60" placeholder="例如 工作室 GPU"></label>
          <label>一次性配对码或节点令牌<input class="cred-input" id="linkSecret" type="password" autocomplete="off"
              maxlength="256" placeholder="从节点 Manager 粘贴" required></label>
        </div>
        <p id="linkHint" class="link-note"></p>
        <div class="link-bar">
          <label><input id="linkPreferred" type="checkbox">设为新上传的默认处理服务器</label>
          <div class="worker-tools">
            ${role === "combined" ? '<button type="button" class="button" id="linkLocal">使用本机节点</button>' : ""}
            <button class="button" id="linkAllow" type="button" data-configure="api">加入允许地址</button>
            <button class="button primary" id="linkSubmit" type="submit">验证并配对</button>
          </div>
        </div>
      </form>
    </div>` : ""}
    ${role !== "primary" ? `<div class="link-block">
      <div class="link-bar">
        <div><h3>让其他主站连接本机</h3>
          <p class="link-note">在主站填写此节点的 HTTPS 地址或 SSH 反向隧道的主站端口。配对码仅可使用一次，重新生成会使旧码失效。</p>
        </div>
        <button type="button" class="button" id="linkInvite">生成配对码</button>
      </div>
      <div id="linkInviteResult" hidden>
        <label>本机配对码<input id="linkCode" class="cred-input" type="password" autocomplete="off" readonly></label>
        <div class="worker-tools"><button type="button" class="button" id="linkCopy">复制配对码</button>
        <button type="button" class="button" id="linkReveal">显示</button></div>
        <p class="link-note" id="linkExpiry"></p>
      </div>
    </div>` : ""}
    </fieldset>
    <p class="notice link-message" id="linkMessage" role="status" hidden></p>
  </details>`;
}

// Mounted outside the polling service cards. A status refresh must not
// replace an in-progress form, move focus, or reissue a pairing request.
function mountWorkerConnections(videoWorkerOrigin) {
  const el = name => document.getElementById("link" + name);
  const panel = document.getElementById("workerLinks");
  const form = el("Form");
  const origin = el("Origin");
  const secret = el("Secret");
  let list, loading = false, expiry;
  const reports = new Map();
  const worker = () => state?.services.find(service => service.id === "worker");
  const local = () => worker()?.healthy && worker().origin?.startsWith("http://") ? worker().origin : "";

  function message(text, tone = "ok") {
    const item = el("Message");
    item.hidden = !text;
    item.textContent = text;
    item.dataset.tone = tone;
  }

  async function call(path, body) {
    const options = body ? { method: "POST", headers: MUTATION_HEADERS, body: JSON.stringify(body) } : {};
    const response = await managerFetch(apiPath("/api/worker/" + path),
      { ...options, cache: "no-store", signal: AbortSignal.timeout(22000) });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "未确认结果，请刷新连接列表。");
    return data;
  }

  async function run(work, feedback = panel) {
    if (loading) return;
    // Keep diagnostics beside the tested node even on a narrow screen.
    // Move the live region out of the rows before rebuilding the list.
    feedback.append(el("Message"));
    el("Controls").disabled = loading = true;
    message("正在连接…", "warn");
    try { await work(); }
    catch (error) {
      message(error.name === "TimeoutError" ? "请求超时，请先刷新列表确认结果，再决定是否重新配对。" : error.message, "bad");
    } finally { el("Controls").disabled = loading = false; }
  }

  function address() {
    try { return videoWorkerOrigin(origin.value); }
    catch { return ""; }
  }

  function fields() {
    const url = address();
    const current = list?.servers.find(item => item.origin === url);
    const sameMachine = url && url === local();
    const allowed = list?.origins.includes(url);
    el("Name").disabled = Boolean(current || sameMachine);
    el("Name").placeholder = current?.name || (sameMachine ? "本机视频节点" : "例如 工作室 GPU");
    secret.disabled = Boolean(sameMachine);
    secret.placeholder = sameMachine ? "本机自动读取" : "从节点 Manager 粘贴";
    if (sameMachine) secret.value = "";
    el("Submit").disabled = !allowed;
    el("Submit").textContent = current ? "验证并更新配对" : "验证并配对";
    el("Allow").hidden = Boolean(allowed);
    el("Allow").disabled = !url;
    el("Allow").dataset.origin = url;
    let hint = "跨机请用 HTTPS，回环地址仅适用于同机或已建立的 SSH 隧道。";
    if (list?.origins.length) hint = "可选择 " + list.origins.length + " 个已允许的地址。" + hint;
    if (origin.value && !url) hint = "请填写完整的 HTTPS 站点地址或回环地址，不含路径、参数或登录信息。";
    else if (url && !allowed) hint = "此地址尚未在运行中的 API 生效。加入允许地址后预览、保存并应用，再刷新连接。";
    else if (sameMachine) hint = "本机地址已允许。Manager 将在服务器内读取节点凭据。";
    else if (current) hint = "已登记此地址。重新配对只更新凭据，原节点编号和在途任务保留。";
    else if (allowed) hint = "地址已允许。填写节点配对码或专用令牌后，主站将验证连接并登记。";
    el("Hint").textContent = hint;
  }

  function version(build) {
    const revision = build?.commit?.slice(0, 8) || "提交未知";
    return (build?.version ? "v" + build.version + " · " : "") + revision + (build?.modified ? "（有修改）" : "");
  }

  function showReport(result) {
    const report = reports.get(result.id);
    if (!report) return;
    const info = result.capabilities;
    const level = info.compatibility;
    const labels = { full: "完全兼容", partial: "部分兼容", incompatible: "不兼容" };
    const updates = { current: "已是上游版本", available: "有节点更新", unchanged: "节点运行文件无变更",
      ahead: "节点领先上游", diverged: "提交历史已分叉，请核对分支", unverified: "请核对节点本地修改" };
    const update = result.update;
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    const badge = document.createElement("strong");
    badge.textContent = labels[level] || "兼容性未知";
    report.dataset.level = level || "unknown";
    const hint = update ? updates[update.state] || "更新状态未知" : "待检查更新";
    summary.append(badge, "节点 " + version(info.build) + " · " + hint);
    const grid = document.createElement("dl");
    function fact(name, value) {
      const group = document.createElement("div");
      const title = document.createElement("dt");
      title.textContent = name;
      const data = document.createElement("dd");
      data.textContent = value;
      group.append(title, data);
      grid.append(group);
    }
    fact("主站 API", version(info.primaryBuild));
    fact("通信协议", info.protocol || "未知");
    fact("交付协议", info.delivery || "未报告");
    if (level && level !== "incompatible") {
      const support = value => value == null ? "未知" : value ? "支持" : "不支持";
      fact("往返耗时 / 任务占用", info.latencyMs + " ms · " + info.active + "/" + info.capacity);
      fact("Vulkan / zscale", support(info.vulkan) + " / " + support(info.zscale));
      fact("AAC 编码", support(info.aac));
      fact("节点直收", support(info.direct));
      fact("多音轨保留", support(info.features.multiAudio));
      fact("内容校验", support(info.features.contentVerification));
      fact("SDR 转码", support(info.features.sdrTranscode));
      fact("HDR 转 SDR", support(info.features.hdrToSdr));
      fact("Dolby Vision", support(info.features.dolbyVision));
      fact("IMF", support(info.features.imf));
      fact("批量传输 / 长轮询", support(info.features.batchTransfer) + " / " + support(info.features.longPolling));
    }
    if (update?.target) fact("主站上游", update.target.slice(0, 8));
    if (update?.lastFetchedAt) fact("上次获取上游", new Date(update.lastFetchedAt).toLocaleString());
    details.append(summary, grid);
    const note = document.createElement("p");
    note.className = "link-note";
    if (level === "incompatible") note.textContent = "暂不能接收新任务。请检查节点协议及 FFmpeg / FFprobe。";
    else if (!level) note.textContent = "请先升级主站 API 以检查版本和处理能力。";
    else if (!info.features.multiAudio) note.textContent = info.primaryProbe
      ? "中转时主站会核对音轨，多音轨素材需要升级节点。" : "主站无法核对音轨，上传视频文件前请升级节点。";
    else if (level === "partial") note.textContent = "部分能力不可用或未经确认，请展开查看并核对节点版本和媒体工具。";
    if (update?.state === "available") note.textContent += "等待任务完成后，在处理机的 Manager 中核对并更新节点。";
    report.replaceChildren(details, note);
  }

  function showList(data) {
    list = data;
    reports.clear();
    el("CheckAll").hidden = !list.servers.some(item => item.enabled);
    el("Versions").hidden = el("CheckAll").hidden;
    el("Versions").textContent = "主站 API 运行版本 " + version(list.primaryBuild) +
      "。节点版本与主站上次获取的上游提交比较。要刷新上游，请先在 Source repository 点击 Check for updates。";
    const current = list.servers.find(item => item.id === list.defaultId);
    el("Default").textContent = current && !current.enabled
      ? "默认节点 " + current.name + " 已停用，请恢复地址或切换处理服务器"
      : "新上传默认使用 " + (current ? current.name : "主服务器（本机）");
    el("Reset").hidden = list.defaultId === "local";
    el("Origins").replaceChildren(...list.origins.map(value => new Option(value, value)));
    const rows = el("Servers");
    rows.replaceChildren();
    if (!list.servers.length) {
      rows.className = "link-note";
      rows.textContent = "还没有已配对的节点。当前 API 允许 " + list.origins.length + " 个地址。";
    } else rows.className = "";
    for (const item of list.servers) {
      const row = document.createElement("div");
      row.className = "link-row";
      const identity = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = item.name;
      const status = document.createElement("span");
      status.className = !item.enabled ? "link-disabled" : current === item ? "link-default" : "link-note";
      status.textContent = !item.enabled ? "地址已停用" : current === item ? "默认" : "已配对";
      const url = document.createElement("code");
      url.textContent = item.origin;
      identity.append(title, status, document.createElement("br"), url);
      const route = document.createElement("p");
      route.className = "link-note";
      route.textContent = item.uploadOrigin ? "节点直收 · " + item.uploadOrigin : "主服务器中转";
      identity.append(route);
      const controls = document.createElement("div");
      controls.className = "worker-tools";
      function button(label, click) {
        const btn = document.createElement("button");
        btn.className = "button";
        btn.type = "button";
        btn.textContent = label;
        btn.onclick = click;
        controls.append(btn);
      }
      if (item.enabled) {
        button("测试连接", () => submit({ action: "check", id: item.id }, "", row));
        button("配置直收", () => {
          const open = row.querySelector(".link-direct");
          if (open) { open.remove(); return; }
          const editor = document.createElement("div");
          editor.className = "link-direct";
          const label = document.createElement("label");
          label.textContent = "浏览器可直接访问的节点地址";
          const input = document.createElement("input");
          input.type = "url";
          input.className = "cred-input";
          input.placeholder = "https://worker.example.com";
          input.value = item.uploadOrigin || (item.origin.startsWith("https://") ? item.origin : "");
          label.append(input);
          const save = document.createElement("button");
          save.className = "button primary";
          save.type = "button";
          save.dataset.configure = "api";
          save.dataset.direct = item.origin;
          const hint = document.createElement("p");
          hint.className = "link-note";
          input.oninput = () => {
            const disable = !input.value.trim() && Boolean(item.uploadOrigin);
            save.textContent = disable ? "填写停用草稿" : "填写直收配置";
            let address;
            try { address = disable ? "" : videoWorkerOrigin(input.value); }
            catch { address = undefined; }
            save.disabled = address === undefined || address === item.uploadOrigin;
            save.dataset.ingress = address || "";
            hint.textContent = input.value && !address ? "地址需为 HTTPS 站点或开发机回环地址，不含路径或参数。" :
              "直收地址应指向这台节点的 /v1/ingest/ 服务。主站隧道的回环地址通常无法从浏览器访问。清空可停用，保存并应用后生效。";
          };
          input.oninput();
          editor.append(label, save, hint);
          row.append(editor);
          input.focus();
        });
        if (current !== item) button("设为默认", () => submit({ action: "default", id: item.id }, "新上传默认使用 " + item.name + "？"));
      }
      button(item.enabled ? "更新配对" : "恢复地址", () => select(item.origin));
      if (current !== item) button("移除", () => submit({ action: "remove", id: item.id }, "移除 " + item.name + " 的登记和凭据？已发布的视频保持不变。"));
      row.append(identity, controls);
      if (item.enabled) {
        const report = document.createElement("div");
        report.className = "link-report";
        reports.set(item.id, report);
        row.append(report);
      }
      rows.append(row);
    }
    fields();
  }

  function select(url) {
    origin.value = url;
    secret.value = el("Name").value = "";
    el("Preferred").checked = false;
    fields();
    (secret.disabled || el("Submit").disabled ? origin : secret).focus();
  }

  async function submit(body, question, feedback = form.parentElement) {
    if (loading || (question && !await confirmAction(question, "确认"))) return;
    await run(async () => {
      if (body.action === "local" || body.action === "connect") secret.value = "";
      if (body.action === "check") reports.get(body.id)?.replaceChildren();
      const result = await call("connections", body);
      const info = result.capabilities;
      const incompatible = info?.compatibility === "incompatible";
      const details = info && !incompatible ? [
        info.latencyMs + " ms", "任务 " + info.active + "/" + info.capacity,
        "上限 " + Number((info.maxBytes / 1024 ** 3).toFixed(2)) + " GiB",
        info.vulkan == null ? "Vulkan 未知" : info.vulkan ? "Vulkan + libplacebo" : "Vulkan 不可用", info.zscale ? "zscale" : "",
        info.direct ? "支持节点直收" : "仅支持中转"
      ].filter(Boolean).join(" · ") : "";
      if (body.action !== "check") {
        form.reset();
        showList(await call("connections"));
      }
      if (info) showReport(result);
      const item = list?.servers.find(server => server.id === result.id);
      const warning = info && (!info.vulkan || info.compatibility === "partial");
      message((item ? item.name + " " : "") + result.message + details, incompatible ? "bad" : warning ? "warn" : "ok");
    }, feedback);
  }

  function reload() {
    if (!form || !panel.open) return;
    return run(async () => {
      list = null;
      el("CheckAll").hidden = el("Versions").hidden = true;
      el("Servers").replaceChildren();
      el("Origins").replaceChildren();
      el("Default").textContent = "主站处理分配";
      el("Reset").hidden = true;
      fields();
      showList(await call("connections"));
      message("");
    });
  }

  function clearCode() {
    clearTimeout(expiry);
    el("Code").type = "password";
    el("Code").value = "";
    el("Reveal").textContent = "显示";
    el("InviteResult").hidden = true;
  }
  if (el("Invite")) {
    el("Invite").onclick = () => run(async () => {
      clearCode();
      const invite = await call("invite", {});
      if (!panel.open) return;
      el("Code").value = invite.code;
      el("Expiry").textContent = "5 分钟内有效，截止至 " + new Date(invite.expiresAt).toLocaleTimeString() + "。只交给可信的主站管理员。";
      el("InviteResult").hidden = false;
      message("");
      expiry = setTimeout(() => { clearCode(); message("配对码已过期，请重新生成。", "warn"); }, 300000);
    });
    el("Copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(el("Code").value);
        message("已复制，请在主站的“视频节点连接”中粘贴。");
      } catch { message("无法访问剪贴板，请点“显示”后手动复制。", "warn"); }
    };
    el("Reveal").onclick = () => {
      const show = el("Code").type === "password";
      el("Code").type = show ? "text" : "password";
      el("Reveal").textContent = show ? "隐藏" : "显示";
    };
  }
  if (form) {
    el("Reload").onclick = reload;
    el("CheckAll").onclick = () => run(async () => {
      // Keep each result beside its node, even when another worker is offline.
      const pending = reports.entries();
      let failed = 0;
      await Promise.all(Array.from({ length: Math.min(3, reports.size) }, async () => {
        for (const [id, report] of pending) {
          report.textContent = "检查中…";
          try { showReport(await call("connections", { action: "check", id })); }
          catch (error) {
            failed++;
            report.textContent = error.name === "TimeoutError" ? "检查超时，请单独重试。" : error.message;
          }
        }
      }));
      message("已检查 " + reports.size + " 个节点。" + (failed ? failed + " 个未能连接。" : ""), failed ? "warn" : "ok");
    });
    el("Reset").onclick = () => submit({ action: "default", id: "local" }, "将新上传切回主服务器处理？");
    if (el("Local")) el("Local").onclick = () => {
      if (!local()) return message("请先启动同机回环节点。使用 HTTPS 时按证书域名填写。", "warn");
      select(local());
    };
    origin.oninput = () => { secret.value = ""; fields(); };
    form.onsubmit = event => {
      event.preventDefault();
      const url = address();
      if (!url || !list?.origins.includes(url)) return fields();
      const body = { origin: url, setDefault: el("Preferred").checked };
      if (url === local()) body.action = "local";
      else {
        body.action = "connect";
        body.name = el("Name").value.trim() || new URL(url).host;
        const value = secret.value.trim();
        if (/^join_[a-zA-Z0-9_-]{32}$/.test(value)) body.code = value;
        else body.token = value;
      }
      const updating = list.servers.some(item => item.origin === url);
      submit(body, (updating ? "更新配对凭据" : "配对节点") + " " + url + (body.setDefault ? " 并设为默认" : "") + "？");
    };
    fields();
  }
  function clearSecrets() {
    if (secret) secret.value = "";
    if (el("Code")) clearCode();
  }
  panel.ontoggle = () => { if (panel.open) reload(); else clearSecrets(); };
  window.addEventListener("pagehide", clearSecrets);
  document.addEventListener("click", event => {
    const button = event.target.closest("[data-open-links]");
    if (!button) return;
    if (panel.open) reload();
    panel.open = true;
    panel.scrollIntoView({ block: "start" });
    panel.querySelector("summary").focus({ preventScroll: true });
  });
  return reload;
}

function workerScript() {
  return "const reloadWorkerConnections = (" + mountWorkerConnections.toString() + ")(" + videoWorkerOrigin.toString() + ");";
}

module.exports = { workerSection, workerScript, workerStyles };
