"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { authorHeaders, observeAuthorResponse, requestAuthorSignIn, useAuthorSession } from "@/lib/author-session";
import { assetUrl } from "@/lib/asset-url";
import {
  HOME_LIMITS, HOME_MODES, PROFILE_LIMITS, readHomeCuration,
  type HomeCuration, type HomeMode, type HomeProfile, type HomeSection,
} from "../../../../../../shared/home-curation.cjs";
import styles from "./HomeCurator.module.css";

type Candidate = { id: number; title: string; cover: string | null; albumTitle?: string };
type Catalogue = { items: Candidate[]; hasMore: boolean };
type Library = Record<HomeSection, Candidate[]>;
type Tab = HomeSection | "profile";
type Edit = { saved: HomeCuration; draft: HomeCuration; known: Library; tab: Tab; revision: string };

// Like the album workspace, keep unsaved edits in this tab only. A fresh
// authenticated read is required before restoring them after Back or expiry.
let pending: Edit | undefined;

const sections: Record<Tab, string> = {
  photos: "摄影", videos: "放映厅", posts: "影像手记", projects: "实验室", profile: "个人简介",
};
const modes: Record<HomeMode, string> = { auto: "自动更新", mixed: "精选并补位", manual: "仅手动精选" };
const profileFields: Record<keyof HomeProfile, string> = {
  intro: "个人介绍", work: "创作经历与研究方向", contact: "联系说明", github: "GitHub 链接", bilibili: "哔哩哔哩链接",
};

async function request(query: string, options: { signal?: AbortSignal; config?: HomeCuration; revision?: string } = {}) {
  const response = await fetch("/api/home-curation" + query, {
    method: options.config ? "PATCH" : "GET", cache: "no-store",
    headers: { ...authorHeaders(""), ...(options.config ? { "Content-Type": "application/json" } : {}),
      ...(options.revision && { "If-Match": options.revision }) },
    body: options.config ? JSON.stringify(options.config) : undefined,
    signal: options.signal ?? AbortSignal.timeout(20000),
  });
  observeAuthorResponse(response.status, "");
  const data: unknown = await response.json();
  if (!response.ok) {
    if (response.status >= 500) throw new Error("策展服务暂时不可用，请稍后重试。");
    throw Object.assign(new Error(data && typeof data === "object" && "error" in data && typeof data.error === "string"
      ? data.error : "保存失败，请检查登录状态。"), { status: response.status });
  }
  if (!data || typeof data !== "object") throw new Error("策展数据暂时不可用。");
  return data;
}

function candidates(value: unknown): Candidate[] {
  if (!Array.isArray(value) || !value.every(item => item && Number.isSafeInteger(item.id) && item.id > 0
    && typeof item.title === "string" && (item.cover === null || typeof item.cover === "string")
    && (item.albumTitle == null || typeof item.albumTitle === "string"))) throw new Error("作品清单无效，请重新加载。");
  return value;
}

async function loadEditor(signal: AbortSignal): Promise<Edit> {
  const data = await request("", { signal });
  if (!("config" in data) || !("revision" in data) || typeof data.revision !== "string" || !("pinned" in data) || !data.pinned || typeof data.pinned !== "object") {
    throw new Error("无法读取已保存的策展内容。");
  }
  const pinned = data.pinned as Record<string, unknown>;
  const saved = readHomeCuration(data.config, true);
  const known = {
    photos: candidates(pinned.photos), videos: candidates(pinned.videos),
    posts: candidates(pinned.posts), projects: candidates(pinned.projects),
  };
  if (!pending) return { saved, draft: saved, known, revision: data.revision, tab: "photos" };

  // PATCH replaces the whole setting. Carry over only the edited fields,
  // so a fresh selection or biography from the server survives a later save.
  const previous = pending;
  const draft = { ...saved, profile: { ...saved.profile }, summaries: { ...saved.summaries } };
  for (const section of Object.keys(HOME_LIMITS) as HomeSection[]) {
    const rule = previous.draft[section];
    if (JSON.stringify(rule) === JSON.stringify(previous.saved[section])) continue;
    draft[section] = rule;
    // Only new, unsaved pins lack a server-supplied label. Do not resurrect
    // a withdrawn pin that disappeared from the authenticated response.
    known[section].push(...previous.known[section].filter(item => rule.ids.includes(item.id)
      && !previous.saved[section].ids.includes(item.id) && !saved[section].ids.includes(item.id)));
  }
  for (const key of Object.keys(profileFields) as (keyof HomeProfile)[]) {
    const value = previous.draft.profile[key];
    if (value !== previous.saved.profile[key]) draft.profile[key] = value;
  }
  for (const id of saved.posts.ids) {
    if (!draft.posts.ids.includes(id)) delete draft.summaries[id];
  }
  for (const id of draft.posts.ids) {
    const value = previous.draft.summaries[id];
    if (value === previous.saved.summaries[id]) continue;
    if (value === undefined) delete draft.summaries[id];
    else draft.summaries[id] = value;
  }
  return { saved, draft, known, revision: data.revision, tab: previous.tab };
}

function Thumbnail({ item }: { item: Candidate }) {
  const src = assetUrl(item.cover, "contact-frame-2x");
  return src ? <Image alt="" width={96} height={64} src={src} unoptimized /> : <span className={styles.noCover}>无封面</span>;
}

export function HomeCurator() {
  const session = useAuthorSession();
  if (!session.author) return <div className={styles.gate}>
    <p>请使用作者身份管理首页。</p>
    <button type="button" onClick={() => requestAuthorSignIn(() => {})}>作者登录</button>
  </div>;
  // Never mount the desk with the previous session's initial snapshot.
  return <AuthorizedCurator key={session.expiresAt} />;
}

function AuthorizedCurator() {
  const [editor, setEditor] = useState<Edit>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    loadEditor(controller.signal).then(data => {
      if (!controller.signal.aborted) setEditor(data);
    }, cause => {
      if (!controller.signal.aborted) setError(cause.message);
    });
    return () => controller.abort();
  }, [retry]);

  if (editor) return <Desk initial={editor} reload={() => { setEditor(undefined); setRetry(count => count + 1); }} />;
  if (error) return <div className={styles.gate}>
    <p role="alert">{error}</p>
    <button type="button" onClick={() => { setError(""); setRetry(retry + 1); }}>重新加载</button>
  </div>;
  return <p role="status">正在读取首页…</p>;
}

function Desk({ initial, reload }: { initial: Edit; reload: () => void }) {
  const [tab, setTab] = useState(initial.tab);
  const [saved, setSaved] = useState(initial.saved);
  const [revision, setRevision] = useState(initial.revision);
  const [conflict, setConflict] = useState(false);
  const [draft, setDraft] = useState(initial.draft);
  const [known, setKnown] = useState(initial.known);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const [notice, setNotice] = useState(dirty ? "已恢复此标签页未保存的更改，请核对后保存。" : "");
  useEffect(() => {
    pending = dirty ? { saved, draft, known, tab, revision } : undefined;
  }, [dirty, saved, draft, known, tab, revision]);

  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    // Next links can leave the editor without unloading the document.
    // A new-tab visit to the public page leaves the current draft intact.
    function confirmLeave(event: MouseEvent) {
      if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link.target === "_blank" || link.hasAttribute("download") || link.origin !== location.origin
        || (link.pathname === location.pathname && link.search === location.search)) return;
      if (window.confirm("首页策展还有未保存的更改，确定离开吗？")) return;
      event.preventDefault();
      event.stopPropagation();
    }
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", confirmLeave, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", confirmLeave, true);
    };
  }, [dirty]);

  function change(config: HomeCuration) {
    setDraft(config);
    setError("");
    setNotice("");
  }
  async function save() {
    setSaving(true);
    setError("");
    try {
      const data = await request("", { config: draft, revision });
      if (!("config" in data) || !("revision" in data) || typeof data.revision !== "string") throw new Error("未收到保存结果，请重新加载确认。");
      const next = readHomeCuration(data.config, true);
      // A save can finish after a history navigation has unmounted this desk.
      if (pending?.draft === draft) pending = undefined;
      setSaved(next);
      setRevision(data.revision);
      setDraft(next);
      setNotice("已保存，首页将在缓存刷新后更新。");
    } catch (cause) {
      if (cause instanceof Error && "status" in cause && cause.status === 412) setConflict(true);
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
    } finally { setSaving(false); }
  }

  return <div className={styles.desk}>
    <div className={styles.tabs} role="group" aria-label="切换展区">
      {(Object.keys(sections) as Tab[]).map(section => (
        <button type="button" key={section} aria-pressed={tab === section} onClick={() => setTab(section)}>
          {sections[section]}
        </button>
      ))}
    </div>
    <fieldset disabled={saving} className={styles.panel}>
      {tab === "profile" ? <div className={styles.profile}>
        <h2>工作室里的自我介绍</h2>
        <p>留空沿用本站介绍和联系链接。此处的修改不改变首屏资料卡。</p>
        {(Object.keys(profileFields) as (keyof HomeProfile)[]).map(field => {
          const props = {
            value: draft.profile[field] ?? "", maxLength: PROFILE_LIMITS[field],
            onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
              change({ ...draft, profile: { ...draft.profile, [field]: event.target.value } }),
          };
          return <label key={field}>{profileFields[field]}
            {field === "github" || field === "bilibili" ? <input type="url" placeholder="https://" {...props} /> : <textarea rows={field === "intro" ? 5 : 3} {...props} />}
          </label>;
        })}
      </div> : <Selection key={tab} section={tab} draft={draft} change={change}
        known={known[tab]} remember={item => {
          if (!known[tab].some(row => row.id === item.id)) setKnown({ ...known, [tab]: [...known[tab], item] });
        }} />}
    </fieldset>
    <div className={styles.actions}>
      <span role={error ? "alert" : "status"}>{error || notice || (dirty ? "有未保存的更改" : "与已保存设置一致")}</span>
      <button type="button" disabled={!dirty || saving} onClick={() => change(saved)}>放弃更改</button>
      {conflict && <button type="button" onClick={reload}>重新读取并核对草稿</button>}
      <button type="button" className={styles.primary} disabled={!dirty || saving || conflict} onClick={save}>{saving ? "正在保存…" : "保存首页"}</button>
      <a href="/" target="_blank" rel="noreferrer">查看首页 ↗</a>
    </div>
  </div>;
}

function Selection({ section, draft, change, known, remember }: {
  section: HomeSection; draft: HomeCuration; change: (draft: HomeCuration) => void;
  known: Candidate[]; remember: (item: Candidate) => void;
}) {
  const rule = draft[section];
  const limit = HOME_LIMITS[section];
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [catalogue, setCatalogue] = useState<Catalogue>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ section, q: query.trim(), page: String(page) });
        const data = await request("?" + params, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!("items" in data) || !("hasMore" in data) || typeof data.hasMore !== "boolean") throw new Error("无法读取作品。");
        setCatalogue({ items: candidates(data.items), hasMore: data.hasMore });
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法读取作品。");
      }
    }, query ? 220 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [section, query, page, retry]);

  function browse(value: string, number: number) {
    setError(""); setCatalogue(undefined); setQuery(value); setPage(number);
  }
  function update(ids: number[], mode = rule.mode) {
    const summaries = { ...draft.summaries };
    if (section === "posts") for (const id of rule.ids) if (!ids.includes(id)) delete summaries[id];
    change({ ...draft, summaries, [section]: { mode, ids } });
  }
  function move(index: number, destination: number) {
    const ids = [...rule.ids];
    const [id] = ids.splice(index, 1);
    ids.splice(destination, 0, id);
    update(ids);
  }

  return <>
    <div className={styles.modes} role="group" aria-label="展示方式">
      {HOME_MODES.map(mode => <button key={mode} type="button" aria-pressed={rule.mode === mode}
        onClick={() => update(rule.ids, mode)}>{modes[mode]}</button>)}
    </div>
    <p>{rule.mode === "manual" && "只展示精选作品。作品下架后，不会自动补入其他作品。"}
      {rule.mode === "mixed" && "先按精选顺序展示，其余位置自动补齐。"}
      {rule.mode === "auto" && "暂时保留精选顺序。加入作品后切换为精选并补位。"}
      {rule.mode !== "manual" && (section === "photos"
        ? "自动展示相簿中的首页选片，没有选片时使用公开相簿封面。" : "自动展示沿用栏目排序。")}</p>
    <div className={styles.columns}>
      <section aria-label="公开作品" className={styles.library}>
        <div className={styles.heading}>
          <h2>公开作品</h2>
          <input type="search" maxLength={120} placeholder={section === "photos" ? "搜索说明或相簿名" : "搜索标题"}
            aria-label="搜索作品" value={query} onChange={event => browse(event.target.value, 1)} />
        </div>
        {error ? <div role="alert">{error} <button type="button" onClick={() => { setError(""); setRetry(retry + 1); }}>重试</button></div>
          : !catalogue ? <p role="status">正在读取…</p> : !catalogue.items.length ? <p>没有匹配的公开作品。</p>
          : <div className={styles.options}>
            {catalogue.items.map(item => {
              const selected = rule.ids.includes(item.id);
              return <button type="button" key={item.id} disabled={selected || rule.ids.length >= limit}
                aria-label={`加入 ${item.title}`} onClick={() => {
                  remember(item);
                  update([...rule.ids, item.id], rule.mode === "auto" ? "mixed" : rule.mode);
                }}>
                <Thumbnail item={item} />
                <span>{item.title}<small>{item.albumTitle && item.albumTitle !== item.title && item.albumTitle + " · "}#{item.id}</small></span>
                <strong aria-hidden="true">{selected ? "✓" : "+"}</strong>
              </button>;
            })}
          </div>}
        {(page > 1 || catalogue?.hasMore) && <div className={styles.pager}>
          <button type="button" disabled={page <= 1} onClick={() => browse(query, page - 1)}>上一页</button>
          <span>第 {page} 页</span>
          <button type="button" disabled={!catalogue?.hasMore} onClick={() => browse(query, page + 1)}>下一页</button>
        </div>}
      </section>
      <section aria-label="精选顺序" className={styles.picks}>
        <h2>精选顺序 <small>{rule.ids.length} / {limit}</small></h2>
        {!rule.ids.length && <p>{rule.mode === "manual" ? "未选择作品，首页仅显示栏目入口。" : "可固定代表作品，第一项优先展示。"}</p>}
        <ol>
          {rule.ids.map((id, i) => {
            const item = known.find(option => option.id === id);
            const title = item?.title || `已下架或不存在的作品 #${id}`;
            return <li key={id}>
              <div className={styles.chosen}>
                {item && <Thumbnail item={item} />}
                <span>{item && <small>{i === 0 && "首位 · "}#{id}</small>}{title}</span>
                <div>
                  <button type="button" aria-label={"上移 " + title} disabled={!i} onClick={() => move(i, i - 1)}>↑</button>
                  <button type="button" aria-label={"下移 " + title} disabled={i === rule.ids.length - 1} onClick={() => move(i, i + 1)}>↓</button>
                  <button type="button" aria-label={"移除 " + title} onClick={() => update(rule.ids.filter(key => key !== id))}>移除</button>
                </div>
              </div>
              {section === "posts" && <label>首页摘要
                <textarea maxLength={180} rows={2} placeholder="留空自动提取文章内容" value={draft.summaries[id] ?? ""}
                  onChange={event => change({ ...draft, summaries: { ...draft.summaries, [id]: event.target.value } })} />
              </label>}
            </li>;
          })}
        </ol>
      </section>
    </div>
  </>;
}
