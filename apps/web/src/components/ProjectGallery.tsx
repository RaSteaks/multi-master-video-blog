"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { useRouter } from "next/navigation";
import { AuthorSessionError, requestAuthorSignIn, useAuthorDevice, useAuthorSession } from "@/lib/author-session";
import { deleteProject, ProjectRequestError, projectRequest, readProjectList, readSavedProject, type WebsiteProject } from "@/lib/external-projects";
import { ActionMenu } from "./ActionMenu";
import { ListHeader } from "./ListHeader";
import { ProjectCollection, type CardSizing } from "./ProjectCollection";
import { spokenCardSize, type CardSize } from "@/lib/project-card-size";
import { useCardSizes } from "@/lib/use-card-sizes";
import { ProjectLayoutPanel } from "./ProjectLayoutPanel";
import { PROJECT_LAYOUTS, type ProjectLayout } from "../../../../shared/project-layouts.cjs";
import { usePageTool } from "@/lib/page-tools-registry";
import { ProjectEditor } from "./ProjectEditor";
import { ProjectViewer } from "./ProjectViewer";
import { ConfirmDialog } from "./SiteDialog";
import styles from "./Projects.module.css";
import layoutStyles from "./ProjectLayouts.module.css";

type ProjectList = { projects: WebsiteProject[]; hasMore: boolean; unavailable: boolean; missingProject?: boolean };
type Deletion = { project: WebsiteProject; busy: boolean; failed: boolean; detail: string };

// 12px matches the width of the ✎ and ◇ glyphs above it, so every label starts in line.
const TRASH_ICON = <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7"
  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  <path d="M2.5 4h11M6.2 4V2.6h3.6V4M3.9 4l.7 9a1.1 1.1 0 0 0 1.1 1h4.6a1.1 1.1 0 0 0 1.1-1l.7-9M6.6 6.8v4.4M9.4 6.8v4.4" />
</svg>;

function websiteHost(url: string) {
  try { return new URL(url).host; } catch { return url; }
}

export function ProjectGallery({ initial, presentation, createRequested, linkedProject }: {
  initial: ProjectList; presentation: { layout: ProjectLayout; unavailable: boolean }; createRequested: boolean; linkedProject?: number;
}) {
  const router = useRouter();
  const session = useAuthorSession();
  const device = useAuthorDevice();
  const [managed, setManaged] = useState(false);
  const management = managed && session.author;
  const [list, setList] = useState(initial);
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [mutation, setMutation] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editor, setEditor] = useState<WebsiteProject | "create" | null>(createRequested ? "create" : null);
  const [requested, setRequested] = useState(createRequested);
  if (requested !== createRequested) {
    setRequested(createRequested);
    if (createRequested) setEditor("create");
  }
  const [viewing, setViewing] = useState<WebsiteProject | null>(null);
  const [deletion, setDeletion] = useState<Deletion | null>(null);
  // Deleted rows stay out even when a list is restored from the server-rendered
  // first page (leaving management) or other loaded pages are kept.
  const [removed, setRemoved] = useState<ReadonlySet<number>>(() => new Set());
  const linked = initial.projects.find(project => project.id === linkedProject && project.open_mode !== "external");
  // Holds a route wipe back until the viewer below is on screen, so the visitor
  // lands inside the site rather than on a list that a dialog then covers.
  const [linkOpening, setLinkOpening] = useState(Boolean(linked));
  const [layoutState, setLayoutState] = useState({ saved: presentation.layout, preview: presentation.layout, unavailable: presentation.unavailable });
  const galleryRef = useRef<HTMLDivElement>(null);
  const manageRef = useRef<HTMLButtonElement>(null);
  const listRequest = useRef<AbortController | null>(null);
  const loadingMore = useRef(false);
  const locked = useRef(false);
  const requestVersion = useRef(0);
  const blocked = Boolean(viewing || editor || deletion);
  // Private rows disappear synchronously when the author session expires.
  const projects = (management ? list.projects : list.projects.filter(project => project.published))
    .filter(project => !removed.has(project.id));

  useEffect(() => {
    const version = ++requestVersion.current;
    listRequest.current?.abort();
    setPage(1); setError("");
    if (!management) { setList(initial); setBusy(false); return; }
    const controller = new AbortController();
    listRequest.current = controller; setBusy(true);
    projectRequest("/manage", { signal: controller.signal }).then(readProjectList).then(result => {
      if (!controller.signal.aborted && version === requestVersion.current) setList({ ...result, unavailable: false });
    }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "网站列表加载失败。"); })
      .finally(() => { if (version === requestVersion.current) setBusy(false); });
    return () => controller.abort();
  }, [management, initial]);
  useEffect(() => () => listRequest.current?.abort(), []);

  // A contact-strip link opens the site itself. The viewer is browser-only, so
  // this waits for the mount; focusing the card gives closing the click's trail.
  useEffect(() => {
    if (!linked) return;
    galleryRef.current?.querySelector<HTMLElement>(`#project-${linked.id} button`)?.focus({ preventScroll: true });
    setViewing(linked);
    setLinkOpening(false);
  }, [linked]);

  useEffect(() => {
    // Sorting/editor refreshes may deliver the last saved choice while the author
    // is already previewing another template. Preserve that unsaved preview.
    setLayoutState(current => ({ saved: presentation.layout,
      preview: current.preview === current.saved ? presentation.layout : current.preview,
      unavailable: presentation.unavailable }));
  }, [presentation.layout, presentation.unavailable]);

  function previewLayout(layout: ProjectLayout) {
    setLayoutState(current => ({ ...current, preview: layout }));
  }

  // 页面工具 → 展示布局, while the author manages the laboratory. The entry names the
  // layout on screen and opens a compact panel that leaves the gallery in view.
  const [layoutPanel, setLayoutPanel] = useState(false);
  const openLayoutPanel = useCallback(() => setLayoutPanel(true), []);
  const layoutName = PROJECT_LAYOUTS.find(option => option.value === layoutState.preview)?.label;
  const layoutTool = useMemo(() => management ? {
    id: "project-layout", label: "展示布局", value: layoutName, onSelect: openLayoutPanel,
    icon: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z" />
    </svg>,
  } : null, [management, layoutName, openLayoutPanel]);
  usePageTool(layoutTool);
  useEffect(() => { if (!management) setLayoutPanel(false); }, [management]);
  function closeLayoutPanel(restoreFocus: boolean) {
    setLayoutPanel(false);
    if (restoreFocus) document.querySelector<HTMLButtonElement>(".create-menu .action-menu-trigger")?.focus();
  }

  async function more() {
    if (loadingMore.current) return;
    loadingMore.current = true; setBusy(true); setError("");
    const version = requestVersion.current;
    const controller = new AbortController(); listRequest.current = controller;
    try {
      const result = readProjectList(await projectRequest(`${management ? "/manage" : ""}?page=${page + 1}`, { signal: controller.signal }, management));
      if (version !== requestVersion.current) return;
      setList(current => ({ projects: [...current.projects, ...result.projects.filter(item => !current.projects.some(old => old.id === item.id))], hasMore: result.hasMore, unavailable: false }));
      setPage(value => value + 1);
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "加载失败，请重试。"); }
    finally { loadingMore.current = false; if (version === requestVersion.current) setBusy(false); }
  }

  function closeViewer() {
    // The dialog holds the page's scroll until it has gone.
    flushSync(() => setViewing(null));
    const url = new URL(location.href);
    const project = url.searchParams.get("project");
    if (!project) return;
    document.getElementById(`project-${project}`)?.scrollIntoView({ block: "nearest" });
    // Reloading should show the laboratory rather than reopen the site. The native
    // call keeps this list: a server refresh would drop a row from beyond page one.
    url.searchParams.delete("project");
    window.history.replaceState(null, "", url);
  }

  function closeEditor() {
    setEditor(null);
    const url = new URL(location.href);
    if (url.searchParams.has("dialog")) {
      url.searchParams.delete("dialog");
      router.replace(`${url.pathname}${url.search}${url.hash}`, { scroll: false });
    } else router.refresh();
  }

  // 自由网格 sizes save straight to the project, like ordering, without a dialog.
  const sizes = useCardSizes(async (id, size) => {
    const updated = readSavedProject(await projectRequest(`/${id}`, { method: "PATCH", body: JSON.stringify({ card_columns: size.columns, card_rows: size.rows }) }));
    setList(current => ({ ...current, projects: current.projects.map(item => item.id === updated.id ? updated : item) }));
    // The server-rendered first page must show the new size once management ends.
    router.refresh();
  });
  const sizing: CardSizing = {
    drafts: sizes.drafts,
    change: (project, size) => sizes.change(project.id, size),
    commit: (project: WebsiteProject, size: CardSize, delay?: number) => {
      sizes.announce(spokenCardSize(project.title, size));
      sizes.commit(project.id, size, delay);
    },
  };

  async function publication(project: WebsiteProject) {
    if (locked.current) return;
    locked.current = true; setMutation(project.id); setError("");
    try {
      const updated = readSavedProject(await projectRequest(`/${project.id}`, { method: "PATCH", body: JSON.stringify({ published: !project.published }) }));
      setList(current => ({ ...current, projects: current.projects.map(item => item.id === updated.id ? updated : item) }));
      setNotice(updated.published ? "网站已发布到实验室。" : "已取消发布，网站保留为草稿。");
      router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "保存失败，请重试。"); }
    finally { locked.current = false; setMutation(null); }
  }

  async function confirmDeletion() {
    if (!deletion || locked.current) return;
    const { project } = deletion;
    locked.current = true;
    // Cleared first so a second deletion's identical notice is announced again.
    setNotice("");
    setDeletion({ project, busy: true, failed: false, detail: "" });
    try {
      await deleteProject(project.id);
    } catch (cause) {
      // The card stays; the dialog stays open on the reason, with Delete ready to retry.
      setDeletion({ project, busy: false, failed: true, detail: cause instanceof ProjectRequestError || cause instanceof AuthorSessionError ? cause.message : "" });
      return;
    } finally { locked.current = false; }
    // The card and its menu go with the row. Focus moves to the card that takes its
    // place (or the one before it, or the management switch), not the page start.
    const index = projects.findIndex(item => item.id === project.id);
    const neighbour = projects[index + 1] ?? projects[index - 1];
    flushSync(() => {
      setRemoved(current => new Set(current).add(project.id));
      setDeletion(null); setError(""); setNotice("卡片已从实验室删除。");
    });
    const card = neighbour && galleryRef.current?.querySelector<HTMLElement>(`#project-${neighbour.id} button`);
    (card || manageRef.current)?.focus();
  }

  return <>
    <ListHeader title="实验室" lead="我制作的一些网页与视觉实验">
      {device ? <button ref={manageRef} type="button" className={styles.manageButton} aria-pressed={management} onClick={() => { previewLayout(layoutState.saved); if (session.author) setManaged(value => !value); else requestAuthorSignIn(() => setManaged(true)); }}>{management ? "返回公开展示" : "管理网站"}</button> : null}
    </ListHeader>
    {management ? <p className={styles.note}>草稿仅作者可见。通过页头工具中的“添加网站”创建，编辑网站可调整排序；展示布局在右下角的页面工具（N）中切换。
      {layoutState.preview === "grid" ? <span className={layoutStyles.sizingHint}>在宽屏上拖动卡片的右边、下边或右下角，按网格调整大小，松开即保存；也可聚焦右下角后用方向键调整。</span> : null}</p> : null}
    {management && layoutPanel && typeof document !== "undefined" ? createPortal(<ProjectLayoutPanel layout={layoutState.preview} saved={layoutState.saved}
      unavailable={layoutState.unavailable} onChange={previewLayout} onClose={closeLayoutPanel}
      onSaved={layout => setLayoutState({ saved: layout, preview: layout, unavailable: false })} />, document.body) : null}
    <p className={styles.notice} role="status">{notice}</p>
    {initial.missingProject ? <p className={styles.note} role="status">此网站已下架或不存在，以下为其他已发布作品。</p> : null}
    {error || list.unavailable ? <div className={styles.failure} role="alert">
      <p>{error || "实验室暂时无法载入，请稍后重试。"}</p>
      {session.author && list.unavailable ? <p>请确认媒体 API 正常运行，并已安装网站项目的 CMS 数据模型。</p> : null}
      <button type="button" onClick={() => { setManaged(false); router.refresh(); }}>重新加载</button>
    </div> : null}
    {!projects.length && !list.unavailable && !busy && !error ? <div className={styles.empty}>
      <span aria-hidden="true">◇</span><h2>{management ? "还没有网站项目" : "作品整理中"}</h2>
      <p>{session.author ? "从页头工具添加第一个网站。" : "新的网页实验将在这里展出。"}</p>
    </div> : null}
    {sizes.error ? <p className="sortable-error" role="alert">{sizes.error}</p> : null}
    {management ? <p className="visually-hidden" role="status">{sizes.announcement}</p> : null}
    {/* Layout saves do not refresh the list or discard pages already loaded. */}
    <ProjectCollection projects={projects} layout={management ? layoutState.preview : layoutState.saved} blocked={blocked}
      linkedProject={linkedProject} pending={linkOpening} collectionRef={galleryRef} refreshes={page === 1} onView={setViewing}
      sizing={management ? sizing : undefined}
      renderManagement={project => management ? <div className={styles.cardManagement}>
        <span>{project.published ? "已发布" : "草稿"}</span>
        {mutation === project.id ? <span role="status">正在保存…</span> : <ActionMenu label={`管理${project.title}`} trigger="管理" groups={[{ items: [
          { label: "编辑网站", icon: <span aria-hidden="true">✎</span>, onSelect: () => setEditor(project) },
          { label: project.published ? "取消发布" : "发布到实验室", icon: <span aria-hidden="true">◇</span>, onSelect: () => void publication(project) },
        ] }, { items: [
          { label: "删除实验室卡片", tone: "danger", icon: TRASH_ICON, onSelect: () => setDeletion({ project, busy: false, failed: false, detail: "" }) },
        ] }]} />}
      </div> : null} />
    {list.hasMore ? <button type="button" className={styles.more} onClick={() => void more()} disabled={busy} aria-busy={busy}>{busy ? "正在加载…" : "加载更多"}</button> : busy ? <p role="status" className={styles.note}>正在加载网站…</p> : null}
    {editor ? <ProjectEditor project={editor === "create" ? null : editor} onClose={closeEditor} onSaved={saved => {
      setNotice(saved.published ? "网站已发布到实验室。" : "草稿已保存，可在管理网站中继续编辑。");
      closeEditor();
    }} /> : null}
    {viewing ? <ProjectViewer project={viewing} onClose={closeViewer} /> : null}
    {deletion ? <ConfirmDialog title={`从实验室删除“${deletion.project.title}”卡片？`} confirmLabel="删除实验室卡片" busyLabel="正在删除…"
      busy={deletion.busy} onConfirm={() => void confirmDeletion()} onCancel={() => setDeletion(null)}
      error={deletion.failed ? <>
        <p>无法删除这张卡片，请重试。</p>
        {deletion.detail ? <p>{deletion.detail}</p> : null}
      </> : null}>
      <p>删除后无法恢复。这张卡片连同简介、分组、排序和封面设置会从实验室永久移除；网站本身（{websiteHost(deletion.project.url)}）不受影响。</p>
      {deletion.project.published ? <p>它目前公开展示在实验室中。删除后访客会立即看不到它，旧的分享链接会提示“此网站已下架或不存在”。只想暂时隐藏的话，可以改用“取消发布”。</p> : null}
    </ConfirmDialog> : null}
  </>;
}
