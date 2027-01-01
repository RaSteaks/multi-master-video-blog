"use client";

import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { withDeadline } from "@/lib/abort-deadline";
import { authorHeaders, observeAuthorResponse } from "@/lib/author-session";
import type { Lang } from "./UploadPageClient";
import type { WorkerCheck } from "../../../../shared/video-worker-compatibility.cjs";
import styles from "./VideoWorkerPicker.module.css";

type VideoWorker = { id: string; name: string; enabled: boolean; direct?: boolean };
export type VideoWorkers = { automatic?: boolean; defaultId: string; servers: VideoWorker[]; configured: boolean };
export type WorkerInspection = { id: string; check: WorkerCheck | null };
type ResponseData = VideoWorkers & { origins?: string[]; id?: string; capabilities?: WorkerCheck; error?: string };

const text = {
  zh: {
    label: "视频处理服务器", local: "主服务器（本机）", disabled: "已停用", preferred: "默认", connect: "添加其他服务器地址",
    rotate: "更新节点令牌", saveToken: "测试并更新令牌", close: "收起", name: "服务器名称", origin: "服务器地址", secret: "节点专用令牌", placeholder: "例如，工作室 GPU",
    settings: "先在 Manager 的 API 环境设置 VIDEO_WORKER_ORIGINS，填写允许连接的地址，重启 API 后刷新本页。",
    help: "使用已部署的视频处理节点地址。节点只处理素材，成片写入上方选择的存储位置。",
    hint: "主站先接收原片，所选服务器负责 FFmpeg 处理。", add: "测试连接并添加", test: "检查连接",
    set: "设为默认", remove: "移除节点", confirm: "确认移除", cancel: "取消", working: "正在连接…",
    failed: "无法连接处理服务器，请核对地址和令牌。", removed: "已移除节点，已发布视频保持不变。", saved: "已保存默认处理服务器。",
    ready: "连接正常", busy: "节点忙", cpu: "未通过 Vulkan 滤镜检测，HDR 转 SDR 可能失败。", max: "单任务上限",
    timing: "fMP4 分片时间戳检测失败，请核对节点的 FFmpeg 和 FFprobe。",
    useDefault: "设为默认处理服务器", lost: "原节点已不可用，请重新选择。", allowed: "只能添加 Manager 已允许的地址。",
    restore: "此任务已绑定原节点。请在 Manager 恢复允许的地址，重启 API 后刷新本页。",
    upgrade: "主站尚未提供兼容性检查。请升级 API 后重新检查，或使用主服务器处理。",
    incompatible: "节点不兼容。请核对协议及 FFmpeg / FFprobe。", partial: "部分兼容", full: "完全兼容"
  },
  en: {
    label: "Video processing server", local: "Primary server (local)", disabled: "Disabled", preferred: "Default", connect: "Add server address",
    rotate: "Update worker token", saveToken: "Test and update token", close: "Close", name: "Server name", origin: "Server URL", secret: "Worker token", placeholder: "Studio GPU",
    settings: "Set VIDEO_WORKER_ORIGINS in Manager’s API environment, restart the API and reload this page.",
    help: "Enter a deployed video worker URL. The finished video goes to the storage target selected above.",
    hint: "The primary receives the media. The selected server runs FFmpeg.", add: "Test and add server", test: "Test connection",
    set: "Set as default", remove: "Remove server", confirm: "Confirm removal", cancel: "Cancel", working: "Connecting…",
    failed: "Could not reach the worker. Check the URL and token.", removed: "Worker removed. Published videos are unchanged.", saved: "Default processing server saved.",
    ready: "Connected", busy: "Busy", cpu: "The Vulkan filter check failed. HDR to SDR conversion may fail.", max: "Job limit",
    timing: "The fMP4 timing check failed. Check the worker’s FFmpeg and FFprobe.",
    useDefault: "Use as the default processing server", lost: "This worker is unavailable. Choose another server.", allowed: "Only addresses allowed in Manager can be added.",
    restore: "This job is tied to its original worker. Restore its allowed address in Manager, restart the API and reload.",
    upgrade: "Update the primary API to check compatibility, or choose the primary for processing.",
    incompatible: "Incompatible worker. Check the protocol and FFmpeg / FFprobe.", partial: "Partially compatible", full: "Fully compatible"
  }
};

export const localWorkers: VideoWorkers = { servers: [], defaultId: "local", configured: false };

export function VideoWorkerPicker({ token, lang, workers, selected, onSelect, onSettings, onBusy, onCheck }: {
  token: string; lang: Lang; workers: VideoWorkers; selected: string;
  // Omit onSelect during recovery. Only connection checks and credential rotation are safe for a pinned job.
  onSelect?: (id: string) => void; onSettings: (value: VideoWorkers) => void; onBusy: (busy: boolean) => void;
  onCheck?: (inspection: WorkerInspection) => void;
}) {
  const t = text[lang];
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [origin, setOrigin] = useState("");
  const [origins, setOrigins] = useState<string[]>([]);
  const [secret, setSecret] = useState("");
  const [preferred, setPreferred] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [pending, setPending] = useState<"inspect" | "manage" | null>(null);
  const busy = pending !== null;
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const request = useRef<AbortController | null>(null);
  const justPaired = useRef<string | null>(null);
  const current = workers.servers.find(server => server.id === selected);
  const automatic = workers.automatic && workers.servers.some(server => server.enabled);
  const unavailable = selected !== "local" && !(selected === "auto" && automatic) && !current?.enabled;

  // Check only the selected worker. Recovery stays pinned to its original
  // session and must remain accessible even if a new upload would be blocked.
  const inspect = useEffectEvent(() => { void manage("inspect"); });
  useEffect(() => {
    if (onCheck && current?.enabled && justPaired.current !== selected) inspect();
    else setPending(null);
    justPaired.current = null;
    return () => {
      request.current?.abort();
      request.current = null;
      onBusy(false);
    };
  }, [current?.enabled, selected, token, onBusy, onCheck]);

  function select(id: string) {
    setConfirm(false); setRotating(false); setSecret(""); setMessage(""); setError(""); onSelect?.(id);
  }

  async function manage(action: "load" | "add" | "test" | "inspect" | "default" | "remove" | "rotate") {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const checking = action === "test" || action === "inspect";
    setMessage(""); setError(""); setPending(action === "inspect" ? "inspect" : "manage"); onBusy(true);
    const endpoints = {
      load: ["GET", ""], add: ["POST", ""], test: ["POST", `/${selected}/check`], inspect: ["POST", `/${selected}/check`],
      rotate: ["PUT", `/${selected}/token`], default: ["PUT", "/default"], remove: ["DELETE", `/${selected}`]
    };
    const [method, path] = endpoints[action];
    let body: string | undefined;
    if (action === "inspect") body = JSON.stringify({ diagnose: true });
    if (action === "add") body = JSON.stringify({ name, origin, token: secret.trim(), setDefault: preferred });
    if (action === "rotate") body = JSON.stringify({ token: secret.trim() });
    if (action === "default") body = JSON.stringify({ id: selected });
    try {
      const response = await fetch("/api/uploads/video-workers" + path, {
        method, body, cache: "no-store", headers: { ...authorHeaders(token), "Content-Type": "application/json" },
        signal: withDeadline(controller.signal, 15000)
      });
      observeAuthorResponse(response.status, token);
      const data: ResponseData = await response.json();
      if (controller.signal.aborted) return;
      const check = data.capabilities;
      if (checking) onCheck?.({ id: selected, check: response.ok && check?.compatibility ? check : null });
      if (!response.ok) { setError(data.error || t.failed); return; }
      if (!checking) onSettings({ automatic: data.automatic, defaultId: data.defaultId, servers: data.servers, configured: data.configured });
      if (action === "load") {
        setOrigins(data.origins || []);
        if (data.origins?.length === 1) setOrigin(data.origins[0]);
      }
      if (action === "remove") { select(data.defaultId); setMessage(t.removed); }
      if (action === "default") setMessage(t.saved);
      if ((action === "add" || action === "rotate") && data.id) {
        if (data.id !== selected && check?.compatibility) justPaired.current = data.id;
        select(data.id); setName(""); setOrigin(""); setPreferred(false); setOpen(false);
        onCheck?.({ id: data.id, check: check?.compatibility ? check : null });
      }
      if ((checking || action === "add" || action === "rotate") && onCheck && !check?.compatibility) { setError(t.upgrade); return; }
      if (check?.compatibility === "incompatible") { setError(t.incompatible); return; }
      if (check) {
        const report = [check.busy ? t.busy : t.ready, t[check.compatibility],
          check.ffmpegVersion && `FFmpeg ${check.ffmpegVersion}`, check.ffprobeVersion && `FFprobe ${check.ffprobeVersion}`,
          check.hlsTiming === false && t.timing,
          check.vulkan != null && (check.vulkan ? "Vulkan + libplacebo" : t.cpu),
          check.zscale ? "zscale" : "", `${t.max} ${Number((check.maxBytes / 1024 ** 3).toFixed(2))} GiB`];
        setMessage(report.filter(Boolean).join(" · "));
      }
    } catch {
      if (!controller.signal.aborted) {
        if (checking) onCheck?.({ id: selected, check: null });
        setError(t.failed);
      }
    } finally {
      if (request.current === controller) {
        if (action === "add" || action === "rotate") setSecret("");
        request.current = null;
        setPending(null); onBusy(false);
      }
    }
  }

  return <div className={styles.panel}>
    {onSelect && <div className={styles.row}>
      <label>{t.label}
        <select aria-label={t.label} value={selected} disabled={pending === "manage"} onChange={event => select(event.target.value)}>
          <option value="local">{t.local}{workers.defaultId === "local" ? " · " + t.preferred : ""}</option>
          {automatic && <option value="auto">{lang === "zh" ? "自动选择空闲节点（主站中转）" : "Auto-select an available worker (relay)"}</option>}
          {!current && unavailable && <option disabled value={selected}>{t.lost}</option>}
          {workers.servers.map(server => <option key={server.id} value={server.id}>
            {server.name}{server.id === workers.defaultId ? " · " + t.preferred : ""}{!server.enabled ? " · " + t.disabled : ""}
          </option>)}
        </select>
      </label>
      <button type="button" disabled={busy} aria-expanded={open} aria-controls={uid} onClick={() => {
        setOpen(!open); setRotating(false); setConfirm(false); setSecret(""); setError(""); setMessage("");
        if (!open && workers.configured) void manage("load");
      }}>{open ? t.close : "+ " + t.connect}</button>
    </div>}
    {onSelect && (unavailable || !current?.direct) && <p className="field-note">{unavailable ? t.lost : t.hint}</p>}
    {!onSelect && unavailable && <p className="field-note">{t.restore}</p>}
    <div className={styles.tools}>
      {current?.enabled && <button type="button" disabled={busy} onClick={() => void manage("test")}>{t.test}</button>}
      {current?.enabled && <button type="button" disabled={busy} onClick={() => {
        setRotating(!rotating); setOpen(false); setConfirm(false); setSecret(""); setMessage(""); setError("");
      }}>{rotating ? t.cancel : t.rotate}</button>}
      {onSelect && !unavailable && selected !== "auto" && workers.defaultId !== selected &&
        <button type="button" disabled={busy} onClick={() => void manage("default")}>{t.set}</button>}
      {onSelect && current && workers.defaultId !== selected && <button type="button" disabled={busy}
        onClick={() => confirm ? void manage("remove") : setConfirm(true)}>{confirm ? t.confirm : t.remove}</button>}
      {confirm && <button type="button" disabled={busy} onClick={() => setConfirm(false)}>{t.cancel}</button>}
    </div>
    {rotating && current && <div className={styles.row}>
      <label>{t.secret}<input type="password" autoComplete="new-password" value={secret} disabled={busy}
        onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
        onChange={event => setSecret(event.target.value)} /></label>
      <button type="button" disabled={busy || !secret.trim()} onClick={() => void manage("rotate")}>{t.saveToken}</button>
    </div>}
    {open && <fieldset id={uid} className={styles.add} disabled={busy}
      onKeyDown={event => { if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault(); }}>
      <p className="field-note">{workers.configured ? t.help + " " + t.allowed : t.settings}</p>
      {workers.configured && <>
        <div className={styles.fields}>
          <label>{t.name}<input maxLength={60} placeholder={t.placeholder} value={name} onChange={event => setName(event.target.value)} /></label>
          <label>{t.origin}<input type="url" autoComplete="off" list={uid + "-origins"} spellCheck={false} placeholder="https://gpu.example.com"
            value={origin} onChange={event => setOrigin(event.target.value)} /></label>
          <datalist id={uid + "-origins"}>{origins.map(address => <option key={address} value={address} />)}</datalist>
          <label>{t.secret}<input type="password" autoComplete="new-password" maxLength={256} value={secret}
            onChange={event => setSecret(event.target.value)} /></label>
        </div>
        <div className={styles.tools}>
          <div className="upload-checks"><label><input type="checkbox" checked={preferred}
            onChange={event => setPreferred(event.target.checked)} />{t.useDefault}</label></div>
          <button type="button" disabled={!name.trim() || !origin.trim() || !secret.trim()}
            onClick={() => void manage("add")}>{t.add}</button>
        </div>
      </>}
    </fieldset>}
    {busy && <p className="field-note" role="status">{t.working}</p>}
    {message && <p className="field-note" role="status">{message}</p>}
    {error && <p className="slug-error" role="alert">{error}</p>}
  </div>;
}
