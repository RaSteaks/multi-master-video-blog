"use client";

import Link from "next/link";
import Image from "next/image";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { defaultUrlTransform, type Components } from "react-markdown";
import type { Root } from "mdast";
import { renderArticleMarkdown } from "./MarkdownContent";
import { ArticleReader, LanguageSwitcher, ReadingValue, revealArticleTarget } from "./ArticleReadingMode";
import { articleImageKey } from "@/lib/article-media";
import type { AssetDimensions } from "@/lib/directus";
import { articleAsIs, hasArticleBody, setArticleAsIs } from "../../../../shared/article-reading-directive.cjs";
import { ArticleInferenceReport, type ReportAction } from "./ArticleInferenceReport";
import { keepEdit } from "@/lib/article-report";
import { MarkdownPre } from "./MarkdownPre";
import { SiteDialog } from "./SiteDialog";
import styles from "./ArticleEditor.module.css";
import { AuthenticatedAssetImage } from "./AuthenticatedAssetImage";
import { MARKDOWN_EXTENSION, useDroppedFiles } from "@/lib/dropped-files";
import { createImageKey, inlineImageMarkdown, MAX_IMAGE_BYTES, MAX_INLINE_IMAGES, MAX_MARKDOWN_BYTES, readMarkdown, type MarkdownImport } from "@/lib/markdown-import";
import { createSourceImageIndexer, editArticleImage } from "@/lib/markdown-image-references";
import { ARTICLE_IMAGE_PREFIX } from "../../../../shared/article-image-target.cjs";
import { collectMarkdownImages, hasMisplacedImageTarget, parseMarkdownImages, remarkImagePositions,
  replaceArticleImageUrls, type MarkdownImageIndex } from "../../../../shared/markdown-images.mjs";
import { markdownHeadings } from "@/lib/markdown-headings";
import { authorHeaders, canAuthorize, observeAuthorResponse, useAuthorSession } from "@/lib/author-session";
import { AuthorCredential } from "@/components/AuthorCredential";
import { ImageLibraryStatus } from "./ImageLibraryStatus";
import { ImageLibraryLink, ImageLibraryProvider, RemoteImageGallery } from "./RemoteImageGallery";
import { IMAGE_LIBRARY_UPDATED, imageUsageText, type ImageUsage } from "@/lib/image-library";

type SubmitPhase = "idle" | "uploading" | "success" | "error";
type ViewMode = "write" | "split" | "preview";

type PendingImage = {
  key: string;
  file: File;
  alt: string;
  previewUrl: string;
};

type CoverAsset = {
  file: File;
  previewUrl: string;
  persistedId?: string;
};

type ArticleResult = {
  id: string | number;
  slug: string;
  published: boolean;
  url?: string;
};

type ArticleResponse = {
  status?: string;
  imageUsage?: ImageUsage;
  archivePending?: boolean;
  article?: ArticleResult & {
    coverImage?: { id: string; url: string } | null;
  };
  uploadedImages?: Array<{ key?: string; id?: string; url?: string }>;
  error?: string;
  message?: string;
};

type SelectionRange = { start: number; end: number };
type ImageSnapshot = { content: string; keys: Set<string>; index?: MarkdownImageIndex };
const NO_IMAGE_KEYS = new Set<string>();

type EditorFingerprint = {
  title: string;
  slug: string;
  category: string;
  tags: string[];
  tagInput: string;
  content: string;
  cover: string;
  images: Array<{
    key: string;
    alt: string;
    file: string;
  }>;
};

const MAX_ARTICLE_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_TAG_LENGTH = 64;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function slugify(value: string) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
}

function timestampSlug() {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-T:]/g, "");
  return `article-${stamp}`;
}

function normalizeTags(values: string[]) {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values.flatMap((item) => item.split(/[,，]/))) {
    const tag = value.trim().replace(/^#+/, "").slice(0, MAX_TAG_LENGTH);
    const key = tag.toLocaleLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result.slice(0, 12);
}

function revealSourceRange(editor: HTMLTextAreaElement, range: SelectionRange) {
  // Selecting text doesn't reliably scroll a textarea. Measure the wrapped prefix at the
  // editor's actual width, without touching its value or undo history.
  const measure = document.createElement("textarea");
  measure.className = styles.sourceMeasure;
  measure.style.width = getComputedStyle(editor).width;
  // Count the target line even when the prefix ends in a newline.
  measure.value = editor.value.slice(0, range.start) + "\u200b";
  editor.after(measure);
  const lineBottom = measure.scrollHeight;
  measure.remove();

  editor.focus({ preventScroll: true });
  editor.setSelectionRange(range.start, range.end);
  editor.scrollTop = lineBottom - editor.clientHeight / 2;
  // Window and textarea scroll independently. Use the line's actual position after clamping
  // and center it in the space below the site header (which scrolls away on phones).
  const lineInViewport = editor.getBoundingClientRect().top + lineBottom - editor.scrollTop;
  const headerBottom = Math.max(0, document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0);
  window.scrollBy({ top: lineInViewport - (headerBottom + window.innerHeight) / 2, behavior: "instant" });
}

function countWords(value: string) {
  const han = value.match(/[\p{Script=Han}]/gu)?.length ?? 0;
  const words = value
    .replace(/[\p{Script=Han}]/gu, " ")
    .match(/[\p{Letter}\p{Number}]+(?:['’-][\p{Letter}\p{Number}]+)*/gu)?.length ?? 0;
  return han + words;
}

function cleanAlt(value: string) {
  return value.replace(/[\]\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
}

function altFromFile(file: File) {
  return cleanAlt(file.name.replace(/\.[^.]+$/, "")) || "文章插图";
}

function fileIdentity(file: File | undefined) {
  return file ? `${file.name}:${file.size}:${file.lastModified}` : "";
}

function editorFingerprint(input: {
  title: string;
  slug: string;
  category: string;
  tags: string[];
  tagInput: string;
  content: string;
  cover?: File;
  images: PendingImage[];
}): EditorFingerprint {
  return {
    title: input.title,
    slug: input.slug,
    category: input.category,
    tags: input.tags,
    tagInput: input.tagInput,
    content: input.content,
    cover: fileIdentity(input.cover),
    images: input.images.map((image) => ({
      key: image.key,
      alt: image.alt,
      file: fileIdentity(image.file),
    })),
  };
}

function editorFingerprintsEqual(
  left: EditorFingerprint,
  right: EditorFingerprint,
) {
  if (
    left.title !== right.title ||
    left.slug !== right.slug ||
    left.category !== right.category ||
    left.tagInput !== right.tagInput ||
    left.content !== right.content ||
    left.cover !== right.cover ||
    left.tags.length !== right.tags.length ||
    left.images.length !== right.images.length
  ) {
    return false;
  }

  for (let index = 0; index < left.tags.length; index += 1) {
    if (left.tags[index] !== right.tags[index]) return false;
  }

  for (let index = 0; index < left.images.length; index += 1) {
    const leftImage = left.images[index];
    const rightImage = right.images[index];
    if (
      leftImage.key !== rightImage.key ||
      leftImage.alt !== rightImage.alt ||
      leftImage.file !== rightImage.file
    ) {
      return false;
    }
  }

  return true;
}

function isSafeLink(value: string) {
  const url = value.trim();
  return /^(https?:\/\/|mailto:|\/|#)/i.test(url) && !/^\/\//.test(url);
}

function previewUrlTransform(url: string) {
  if (url.startsWith(ARTICLE_IMAGE_PREFIX)) return url;
  return defaultUrlTransform(url);
}

function sourceImageIndex(content: string, snapshot: ImageSnapshot | null) {
  return snapshot?.content === content && snapshot.index ? snapshot.index : parseMarkdownImages(content);
}

const ArticlePreview = memo(function ArticlePreview({
  content,
  title,
  images,
  token,
  indexImages,
  onImageIndex,
  onReportAction,
}: {
  content: string;
  title: string;
  images: PendingImage[];
  token?: string;
  indexImages: boolean;
  onImageIndex: (snapshot: ImageSnapshot) => void;
  onReportAction: ReportAction;
}) {
  const capture = useMemo(() => {
    if (!indexImages) return null;
    let index: MarkdownImageIndex | undefined;
    // Inspect the tree already parsed by ReactMarkdown. Publish it after this
    // render commits, so a discarded deferred render cannot replace the index.
    return {
      plugins: [remarkImagePositions, () => (tree: Root) => { index = collectMarkdownImages(tree, content); }],
      publish() { if (index) onImageIndex({ content, index, keys: new Set(index.byKey.keys()) }); },
    };
  }, [content, indexImages, onImageIndex]);
  useLayoutEffect(() => { capture?.publish(); }, [capture]);
  const imageMap = useMemo(
    () => new Map(images.map((image) => [image.key, image])),
    [images],
  );
  const [dimensions, setDimensions] = useState<ReadonlyMap<string, AssetDimensions>>(() => new Map());
  const bodyRef = useRef<HTMLElement>(null);
  const components = useMemo<Components>(
    () => ({
      pre: MarkdownPre,
      img: ({ src, alt, node, ...props }) => {
        const source = typeof src === "string" ? src : undefined;
        const key = source?.startsWith(ARTICLE_IMAGE_PREFIX)
          ? source.slice(ARTICLE_IMAGE_PREFIX.length)
          : null;
        const localImage = key ? imageMap.get(key) : null;

        if (key && !localImage && !node?.data?.inPicture) {
          return (
            <span className={styles.missingImage} role="note" data-report-offset={node?.position?.start.offset}>
              图片附件尚未选择：{alt || key}
            </span>
          );
        }

        const asset = articleImageKey(source);
        const image = <AuthenticatedAssetImage
          {...props}
          token={token}
          src={key ? localImage?.previewUrl : source}
          alt={key && !localImage ? `图片附件尚未选择：${alt || key}` : alt ?? ""}
          data-image-key={localImage?.key}
          data-source-start={localImage ? node?.position?.start.offset : undefined}
          tabIndex={localImage ? -1 : undefined}
          onLoad={asset && !node?.data?.inPicture ? event => {
            // Natural dimensions come from the authorized preview (or local blob).
            // In a picture they would describe the selected source, not its fallback.
            const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
            if (!width || !height) return;
            setDimensions(current => {
              const known = current.get(asset);
              if (known?.width === width && known.height === height) return current;
              return new Map(current).set(asset, { width, height });
            });
          } : undefined}
        />;
        if (node?.data?.inPicture) return image;
        return <span className={styles.previewImage}>{image}{alt ? <span>{alt}</span> : null}</span>;
      },
      a: ({ href, children, node: _node, ...props }) => {
        const local = href?.startsWith(ARTICLE_IMAGE_PREFIX) ? imageMap.get(href.slice(ARTICLE_IMAGE_PREFIX.length)) : undefined;
        const external = Boolean(local || href?.startsWith("http"));
        return (
          <a
            {...props}
            href={local?.previewUrl ?? href}
            target={external ? "_blank" : undefined}
            rel={external ? "noreferrer" : undefined}
          >
            {children}
          </a>
        );
      },
    }),
    [imageMap, token],
  );

  const rendered = useMemo(() => hasArticleBody(content) ? renderArticleMarkdown({
    children: content, components, remarkPlugins: capture?.plugins, urlTransform: previewUrlTransform,
  }, true, dimensions) : undefined, [content, components, capture, dimensions]);
  const presentation = rendered?.forTitle(title);
  const duplicate = presentation?.duplicate;
  useLayoutEffect(() => {
    if (!duplicate) return;
    const heading = bodyRef.current?.querySelector<HTMLElement>("[data-title-candidate]");
    if (!heading) return;
    heading.dataset.duplicateTitle = "true";
    heading.setAttribute("aria-hidden", "true");
    return () => { delete heading.dataset.duplicateTitle; heading.removeAttribute("aria-hidden"); };
  }, [rendered, duplicate]);
  if (!rendered || !presentation) {
    return (
      <div className={styles.previewEmpty}>
        <span aria-hidden="true">Aa</span>
        <strong>预览区等待内容</strong>
        <p>从左侧开始写作，这里会呈现最终的 Markdown 排版。</p>
      </div>
    );
  }

  return (
    <>
      {presentation.report && <ArticleInferenceReport report={presentation.report} source={content} onAction={onReportAction} />}
      <ArticleReader articleKey="author-preview" revision={rendered.body} languages={Object.keys(rendered.languageMinutes)}>
        <div className={styles.previewBody}>
          {title && <h1 data-report-title><ReadingValue all={presentation.translatedTitle?.text ?? presentation.title} values={presentation.translatedTitle?.texts} /></h1>}
          <LanguageSwitcher />
          <article ref={bodyRef} className="markdown-flow">{rendered.body}</article>
        </div>
      </ArticleReader>
    </>
  );
});

function MarkdownPickerButton({ label, folder = false, onSelect }: {
  label: string; folder?: boolean; onSelect: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <button type="button" className="album-action-button" onClick={() => input.current?.click()}>{label}</button>
    <input ref={input} type="file" multiple hidden aria-label={label}
      {...(folder ? { webkitdirectory: "" } : { accept: ".md,.markdown,.jpg,.jpeg,.png,.webp,.gif,.avif" })}
      onChange={event => {
        onSelect(Array.from(event.currentTarget.files ?? []));
        event.currentTarget.value = "";
      }} />
  </>;
}

function ToolbarButton({
  label,
  mark,
  shortcut,
  onClick,
}: {
  label: string;
  mark: string;
  shortcut?: string;
  onClick: () => void;
}) {
  return (
    <button
      className={styles.toolButton}
      type="button"
      onClick={onClick}
      aria-label={shortcut ? `${label}（${shortcut}）` : label}
      title={shortcut ? `${label} · ${shortcut}` : label}
    >
      {mark}
    </button>
  );
}

export function ArticleEditor() {
  const session = useAuthorSession();
  const [token, setToken] = useState("");
  // A guest composing a manuscript can read published originals. A supplied
  // token or a live session always uses the authenticated, in-memory image path.
  const previewToken = canAuthorize(token, "upload", session) ? token : undefined;
  const [showToken, setShowToken] = useState(false);
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [category, setCategory] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [content, setContent] = useState("");
  const [cover, setCover] = useState<CoverAsset | null>(null);
  const [removeCoverRequested, setRemoveCoverRequested] = useState(false);
  const [images, setImages] = useState<PendingImage[]>([]);
  const [coverDragging, setCoverDragging] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("split");
  const [imageToLocate, setImageToLocate] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkText, setLinkText] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [linkError, setLinkError] = useState("");
  // Phones have no room for side-by-side panes: start in "write" and never stay in split view there.
  useEffect(() => {
    const query = window.matchMedia("(max-width: 640px)");
    const enforce = () => {
      if (query.matches) setViewMode((mode) => (mode === "split" ? "write" : mode));
    };
    enforce();
    query.addEventListener("change", enforce);
    return () => query.removeEventListener("change", enforce);
  }, []);

  const [phase, setPhase] = useState<SubmitPhase>("idle");
  const [message, setMessage] = useState("尚未保存");
  const [importPickerOpen, setImportPickerOpen] = useState(false);
  const [pendingImport, setPendingImport] = useState<MarkdownImport | null>(null);
  const [importError, setImportError] = useState("");
  useDroppedFiles("article", importMarkdown);
  const [progress, setProgress] = useState(0);
  const [attemptedAction, setAttemptedAction] = useState<"draft" | "publish" | null>(null);
  const [lastArticle, setLastArticle] = useState<ArticleResult | null>(null);
  const attempted = attemptedAction !== null;
  const isUploading = phase === "uploading";

  const tokenRef = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const slugRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const previewContentRef = useRef<HTMLDivElement>(null);
  const alignedScroll = useRef<{ editor: number; preview: number } | null>(null);
  const clearHighlight = useRef<(() => void) | null>(null);
  useEffect(() => () => clearHighlight.current?.(), []);
  const onReportAction = useCallback<ReportAction>((entry, source, action) => {
    const editor = textareaRef.current;
    const preview = previewRef.current;
    if (!editor || !preview) return "";
    // Textareas normalize CRLF in .value and selection indices. Report offsets
    // always address the original draft, including imported line endings.
    const normalized = source.includes("\r") ? source.replace(/\r\n?/g, "\n") : source;
    if (editor.value !== normalized) return "正在更新报告，请稍后重试。";
    const caret = (offset: number) => normalized === source ? offset : source.slice(0, offset).replace(/\r\n?/g, "\n").length;
    if (action === "keep" && entry.keep) {
      const edit = keepEdit(source, entry.keep, entry.keep.marker === undefined);
      if (!edit) return "标记与其他内容共用一行，请在源码中调整。";
      const pane = editor.parentElement!;
      // Preview-only mode normally removes this pane from layout. Make it focusable
      // for the native undo transaction without moving the visible preview.
      pane.dataset.reportEditing = "true";
      editor.focus({ preventScroll: true });
      editor.setSelectionRange(caret(edit.start), caret(edit.end));
      try {
        const applied = document.execCommand(edit.text ? "insertText" : "delete", false, edit.text.replace(/\r\n/g, "\n"));
        if (!applied || source !== normalized) setContent(source.slice(0, edit.start) + edit.text + source.slice(edit.end));
      } finally {
        delete pane.dataset.reportEditing;
      }
      preview.querySelector<HTMLElement>("[data-inference-report] > summary")?.focus({ preventScroll: true });
      return edit.text ? "已加入保持原样标记。" : "已取消保持原样。";
    }
    const atOffset = `[data-report-offset="${entry.offset}"]`;
    const anchor = entry.id && preview.querySelector<HTMLElement>(`article [id="${CSS.escape(entry.id)}"]`);
    const target = (entry.tag && preview.querySelector<HTMLElement>(`article ${CSS.escape(entry.tag)}${atOffset}`)) || anchor ||
      preview.querySelector<HTMLElement>(entry.title ? "[data-report-title]" : `article ${atOffset}`);
    if (!target) return "此位置仅见于源码。";
    clearHighlight.current?.();
    revealArticleTarget(target);
    target.dataset.reportHighlight = "true";
    // A repeated title is normally clipped and hidden from assistive technology.
    // Expose it for keyboard and screen-reader users while inspecting the change.
    if (target.hasAttribute("data-duplicate-title")) target.removeAttribute("aria-hidden");
    target.tabIndex = -1;
    target.scrollIntoView({ block: "center", behavior: "instant" });
    if (viewMode === "split" && entry.offset !== undefined) {
      const start = caret(entry.offset);
      revealSourceRange(editor, { start, end: start });
      alignedScroll.current = { editor: editor.scrollTop, preview: preview.scrollTop };
      if (matchMedia("(max-width: 760px)").matches) target.scrollIntoView({ block: "center", behavior: "instant" });
    } else if (viewMode === "split" && entry.title) titleRef.current?.focus();
    else target.focus({ preventScroll: true });
    const timer = window.setTimeout(() => clearHighlight.current?.(), 2200);
    clearHighlight.current = () => {
      window.clearTimeout(timer);
      delete target.dataset.reportHighlight;
      if (target.hasAttribute("data-duplicate-title")) target.setAttribute("aria-hidden", "true");
      clearHighlight.current = null;
    };
    return entry.line ? `已定位到第 ${entry.line} 行。` : "已定位到标题。";
  }, [viewMode]);
  const importSequence = useRef(0);
  const coverInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const imageRangeRef = useRef<SelectionRange>({ start: 0, end: 0 });
  const linkRangeRef = useRef<SelectionRange>({ start: 0, end: 0 });
  const objectUrlsRef = useRef(new Set<string>());
  const xhrRef = useRef<XMLHttpRequest | null>(null);

  useEffect(() => {
    const editor = textareaRef.current;
    const preview = previewRef.current;
    if (viewMode !== "split" || !editor || !preview) return;

    let source: HTMLElement = editor;
    const alignPanes = () => {
      const target = source === editor ? preview : editor;
      const range = source.scrollHeight - source.clientHeight;
      if (range <= 0) return;
      const fraction = Math.max(0, Math.min(1, source.scrollTop / range));
      const top = fraction * (target.scrollHeight - target.clientHeight);
      if (Math.abs(target.scrollTop - top) < 0.5) return;
      target.scrollTop = top;
      // Record applied offsets after browser rounding, just as for an explicit image jump.
      alignedScroll.current = { editor: editor.scrollTop, preview: preview.scrollTop };
    };
    function followPane(event: Event) {
      const pane = event.currentTarget as HTMLElement;
      const alignedTop = alignedScroll.current?.[pane === editor ? "editor" : "preview"];
      if (event.type === "scroll" && pane.scrollTop === alignedTop) return;
      alignedScroll.current = null;
      source = pane;
      alignPanes();
    }

    // Deferred Markdown layout, loaded images and pane resizing can change the scroll range.
    const observer = new ResizeObserver(alignPanes);
    observer.observe(editor);
    observer.observe(preview);
    if (previewContentRef.current) observer.observe(previewContentRef.current);
    // Typing takes the lead even when the caret is visible and the textarea doesn't scroll.
    editor.addEventListener("input", followPane);
    editor.addEventListener("scroll", followPane);
    preview.addEventListener("scroll", followPane);
    return () => {
      alignedScroll.current = null;
      observer.disconnect();
      editor.removeEventListener("input", followPane);
      editor.removeEventListener("scroll", followPane);
      preview.removeEventListener("scroll", followPane);
    };
  }, [viewMode]);

  const effectiveTags = useMemo(
    () => normalizeTags([...tags, tagInput]),
    [tagInput, tags],
  );
  const deferredContent = useDeferredValue(content);
  const deferredTitle = useDeferredValue(title);
  const indexImages = (deferredContent.includes("![") || /<img\b/i.test(deferredContent)) && (images.length > 0 || deferredContent.includes("article-image"));
  const [imageSnapshot, setImageSnapshot] = useState<ImageSnapshot | null>(null);
  const imageIndexer = useRef<ReturnType<typeof createSourceImageIndexer> | null>(null);
  const [workerAvailable, setWorkerAvailable] = useState(true);
  const referencedKeys = indexImages && imageSnapshot ? imageSnapshot.keys : NO_IMAGE_KEYS;
  const referencedImageCount = images.filter(image => referencedKeys.has(image.key)).length;
  const needsSourceIndex = viewMode === "write" && indexImages && imageSnapshot?.content !== deferredContent;

  useEffect(() => {
    if (!needsSourceIndex || !workerAvailable) return;
    let current = true;
    // Coalesce typing bursts. Only attachment keys cross back from the worker;
    // source positions are read on demand when the author chooses a location.
    const timer = window.setTimeout(() => {
      try {
        const indexer = imageIndexer.current ??= createSourceImageIndexer(() => setWorkerAvailable(false));
        indexer.request(deferredContent, keys => {
          if (current) setImageSnapshot({ content: deferredContent, keys: new Set(keys) });
        });
      } catch {
        // A blocked worker still leaves on-demand indexing at the tray and on submit.
        setWorkerAvailable(false);
      }
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [needsSourceIndex, workerAvailable, deferredContent]);
  useEffect(() => () => { imageIndexer.current?.close(); imageIndexer.current = null; }, [viewMode, workerAvailable]);

  function refreshSourceTray() {
    // The author may reach the tray before a worker reply or after a chunk load fails.
    if (viewMode !== "write" || imageSnapshot?.content === content) return;
    const index = parseMarkdownImages(content);
    setImageSnapshot({ content, index, keys: new Set(index.byKey.keys()) });
  }

  useLayoutEffect(() => {
    if (!imageToLocate || (viewMode !== "write" && deferredContent !== content)) return;
    const editor = textareaRef.current;
    const preview = previewRef.current;
    if (editor && preview) {
      const image = preview.querySelector<HTMLImageElement>(`img[data-image-key="${imageToLocate}"]`);
      // An unreferenced footnote still belongs to the draft but has no preview DOM.
      if (viewMode === "preview" && !image && sourceImageIndex(content, imageSnapshot).byKey.has(imageToLocate)) {
        setViewMode("write");
        return;
      }
      if (image) revealArticleTarget(image);
      image?.scrollIntoView({ block: "center", behavior: "instant" });
      if (viewMode === "preview") {
        image?.focus({ preventScroll: true });
      } else {
        // Footnotes can render after their source position. Match the actual preview
        // occurrence when it exists, even when the same attachment appears twice.
        const occurrences = sourceImageIndex(content, imageSnapshot).byKey.get(imageToLocate);
        const range = image ? occurrences?.find(ref => ref.start === Number(image.dataset.sourceStart)) : occurrences?.[0];
        if (range) revealSourceRange(editor, range);
        if (viewMode === "split") {
          alignedScroll.current = { editor: editor.scrollTop, preview: preview.scrollTop };
        }
      }
    }
    setImageToLocate(null);
  }, [imageToLocate, imageSnapshot, content, deferredContent, viewMode]);

  const wordCount = useMemo(() => countWords(content), [content]);
  const readingMinutes =
    wordCount === 0 ? 0 : Math.max(1, Math.ceil(wordCount / 400));
  const documentName = useMemo(
    () => `${slug.trim() || slugify(title) || "untitled"}.md`,
    [slug, title],
  );

  const currentFingerprint = useMemo(
    () =>
      editorFingerprint({
        title,
        slug,
        category,
        tags,
        tagInput,
        content,
        cover: cover?.file,
        images,
      }),
    [category, content, cover, images, slug, tagInput, tags, title],
  );
  const latestFingerprintRef = useRef(currentFingerprint);
  latestFingerprintRef.current = currentFingerprint;
  const [savedFingerprint, setSavedFingerprint] = useState(() =>
    editorFingerprint({
      title: "",
      slug: "",
      category: "",
      tags: [],
      tagInput: "",
      content: "",
      images: [],
    }),
  );
  const isDirty = !editorFingerprintsEqual(currentFingerprint, savedFingerprint);

  useEffect(() => {
    const objectUrls = objectUrlsRef.current;
    return () => {
      importSequence.current += 1;
      for (const url of objectUrls) URL.revokeObjectURL(url);
      const request = xhrRef.current;
      if (request) {
        request.onload = null;
        request.onerror = null;
        request.onabort = null;
        request.abort();
      }
    };
  }, []);

  useEffect(() => {
    if (!isDirty) return;

    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const confirmLinkNavigation = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey)
        return;
      const element = event.target instanceof Element ? event.target : null;
      const anchor = element?.closest<HTMLAnchorElement>("a[href]");
      if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
      const destination = new URL(anchor.href, window.location.href);
      const current = new URL(window.location.href);
      if (
        destination.origin === current.origin &&
        destination.pathname === current.pathname &&
        destination.search === current.search
      )
        return;
      if (window.confirm("文章还有未保存的更改，确定离开此页面吗？")) return;
      event.preventDefault();
      event.stopPropagation();
    };

    window.addEventListener("beforeunload", warnBeforeUnload);
    document.addEventListener("click", confirmLinkNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", warnBeforeUnload);
      document.removeEventListener("click", confirmLinkNavigation, true);
    };
  }, [isDirty]);

  useEffect(() => {
    if (phase === "success" && isDirty) {
      setPhase("idle");
      setMessage("已保存版本之后还有新的未保存更改");
    }
  }, [isDirty, phase]);

  function makePreviewUrl(file: File) {
    const url = URL.createObjectURL(file);
    objectUrlsRef.current.add(url);
    return url;
  }

  function releasePreviewUrl(url: string) {
    URL.revokeObjectURL(url);
    objectUrlsRef.current.delete(url);
  }

  function validateImage(file: File) {
    if (!file.type.startsWith("image/") || file.type === "image/svg+xml")
      return `${file.name} 不是支持的位图格式`;
    if (file.size > MAX_IMAGE_BYTES)
      return `${file.name} 超过 12 MB 限制`;
    return null;
  }

  function handleTitle(value: string) {
    setTitle(value);
    if (!slugTouched) setSlug(slugify(value));
  }

  async function importMarkdown(files: File[], original?: File) {
    if (isUploading || !files.length) return;
    setImportPickerOpen(false);
    const sequence = ++importSequence.current;
    setImportError("");
    let imported: MarkdownImport;
    try {
      imported = await readMarkdown(files, original);
    } catch (error) {
      if (sequence !== importSequence.current || xhrRef.current) return;
      setPhase("error");
      const reason = error instanceof Error ? error.message : "Markdown 读取失败，请重新选择文件。";
      setImportError(reason);
      setMessage(reason);
      return;
    }
    if (sequence !== importSequence.current || xhrRef.current) return;
    // Check after reading so a first keystroke during file selection is protected too.
    const current = latestFingerprintRef.current;
    if (imported.missing.length || (current.content && current.content !== imported.content) ||
      (imported.images.length && current.images.length)) {
      setPendingImport(imported);
      return;
    }
    applyMarkdown(imported);
  }

  function applyMarkdown(imported: MarkdownImport) {
    const referenced = parseMarkdownImages(imported.content).byKey;
    const retained = images.filter(image => referenced.has(image.key));
    const contentBytes = new TextEncoder().encode(imported.content).byteLength;
    const imageBytes = [...retained, ...imported.images].reduce((sum, image) => sum + image.file.size, 0);
    const totalBytes = contentBytes + imageBytes + (cover && !cover.persistedId ? cover.file.size : 0);
    let limitError = "";
    if (contentBytes > MAX_MARKDOWN_BYTES) limitError = "导入后的 Markdown 正文超过 2 MiB 限制。";
    else if (retained.length + imported.images.length > MAX_INLINE_IMAGES) limitError = "每篇文章最多添加 24 张正文图片。";
    else if (totalBytes > MAX_ARTICLE_UPLOAD_BYTES) limitError = "文章、封面与正文图片合计超过 64 MiB 限制。";
    if (limitError) {
      setPhase("error");
      setMessage(limitError);
      setImportError(limitError);
      return;
    }
    // Allocate previews only after approval. Replacing an illustrated manuscript frees its old blobs.
    if (imported.images.length) {
      for (const image of images) {
        if (!referenced.has(image.key)) releasePreviewUrl(image.previewUrl);
      }
      setImages([...retained, ...imported.images.map(image => ({ ...image, previewUrl: makePreviewUrl(image.file) }))]);
    }
    if (!latestFingerprintRef.current.title.trim()) {
      let suggested = imported.document.name.replace(MARKDOWN_EXTENSION, "");
      for (const heading of markdownHeadings(imported.content)) {
        if (heading.level === 1) {
          suggested = heading.text;
          break;
        }
      }
      handleTitle(suggested.slice(0, 200));
    }
    setContent(imported.content);
    setPendingImport(null);
    setPhase("idle");
    const imageCount = imported.images.length ? `，已匹配 ${imported.images.length} 张图片` : "";
    const missing = imported.missing.length ? `，${imported.missing.length} 个图片路径保留原文` : "";
    setMessage(`已导入「${imported.document.name}」${imageCount}${missing}，请检查后保存。`);
    if (textareaRef.current) textareaRef.current.scrollTop = 0;
    if (previewRef.current) previewRef.current.scrollTop = 0;
  }

  function regenerateSlug() {
    setSlug(slugify(title) || timestampSlug());
    setSlugTouched(true);
    requestAnimationFrame(() => slugRef.current?.focus());
  }

  function commitTag(value = tagInput) {
    const next = normalizeTags([...tags, value]);
    setTags(next);
    setTagInput("");
  }

  function handleTagKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === "," || event.key === "，") {
      event.preventDefault();
      commitTag();
      return;
    }
    if (event.key === "Backspace" && !tagInput && tags.length > 0)
      setTags((current) => current.slice(0, -1));
  }

  function removeTag(index: number) {
    setTags((current) => current.filter((_, itemIndex) => itemIndex !== index));
  }

  function setCoverFile(file: File | undefined) {
    if (!file || isUploading) return;
    const error = validateImage(file);
    if (error) {
      setPhase("error");
      setMessage(error);
      return;
    }
    if (cover) releasePreviewUrl(cover.previewUrl);
    setCover({ file, previewUrl: makePreviewUrl(file) });
    setRemoveCoverRequested(false);
    setPhase("idle");
    setMessage("封面已选择，保存文章时会一并上传");
  }

  function removeCover() {
    if (isUploading) return;
    setRemoveCoverRequested(Boolean(cover?.persistedId));
    if (cover) releasePreviewUrl(cover.previewUrl);
    setCover(null);
    if (coverInputRef.current) coverInputRef.current.value = "";
  }

  function handleCoverDrop(event: ReactDragEvent<HTMLDivElement>) {
    event.preventDefault();
    setCoverDragging(false);
    if (isUploading) return;
    setCoverFile(event.dataTransfer.files[0]);
  }

  function selection(): SelectionRange {
    const field = textareaRef.current;
    const end = field?.selectionEnd ?? content.length;
    return { start: field?.selectionStart ?? end, end };
  }

  function replaceRange(
    range: SelectionRange,
    replacement: string,
    selectionStart: number,
    selectionEnd = selectionStart,
  ) {
    const source = textareaRef.current?.value ?? content;
    const start = Math.max(0, Math.min(range.start, source.length));
    const end = Math.max(start, Math.min(range.end, source.length));
    // Commit the controlled value before selecting it so rapid edits keep their own selection.
    flushSync(() => {
      if (viewMode === "preview") setViewMode("write");
      setContent(source.slice(0, start) + replacement + source.slice(end));
    });
    textareaRef.current?.focus();
    textareaRef.current?.setSelectionRange(selectionStart, selectionEnd);
  }

  function wrapSelection(before: string, after: string, placeholder: string) {
    const range = selection();
    const source = textareaRef.current?.value ?? content;
    let selected = source.slice(range.start, range.end);
    if (before === "~~" && selected) {
      // GFM requires non-whitespace immediately inside both strikethrough delimiters.
      const text = selected.trim();
      if (!text) return;
      range.start += selected.indexOf(text);
      range.end = range.start + text.length;
      selected = text;
    }
    selected ||= placeholder;
    const replacement = `${before}${selected}${after}`;
    const innerStart = range.start + before.length;
    replaceRange(range, replacement, innerStart, innerStart + selected.length);
  }

  function prefixLines(prefix: string | ((index: number) => string), { placeholder = "", list = false } = {}) {
    const source = textareaRef.current?.value ?? content;
    const range = selection();
    const lineStart = range.start === 0 ? 0 : source.lastIndexOf("\n", range.start - 1) + 1;
    // A selection ending at the start of the next line excludes that line.
    const lastOffset = Math.max(range.start, range.end - 1);
    const nextBreak = source.indexOf("\n", lastOffset);
    const lineEnd = nextBreak === -1 ? source.length : nextBreak;
    const selected = source.slice(lineStart, lineEnd);
    const emptyCaret = range.start === range.end && !selected;
    let itemIndex = 0;
    const replacement = selected.split("\n").map(line => {
      if (!emptyCaret && !line.trim() && (placeholder || list)) return line;
      const mark = typeof prefix === "string" ? prefix : prefix(itemIndex++);
      return mark + (emptyCaret ? placeholder : line);
    }).join("\n");
    // Without a blank line, GFM can absorb following prose into the last list item.
    const followingLine = source.slice(lineEnd + 1).split("\n", 1)[0];
    const separateList = list && replacement.slice(replacement.lastIndexOf("\n") + 1).trim() && followingLine.trim() &&
      !/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(followingLine);
    replaceRange(
      { start: lineStart, end: lineEnd },
      separateList ? replacement + "\n" : replacement,
      emptyCaret && placeholder ? lineStart + replacement.length - placeholder.length : lineStart,
      lineStart + replacement.length,
    );
  }

  function insertCodeBlock() {
    const range = selection();
    const source = textareaRef.current?.value ?? content;
    const code = source.slice(range.start, range.end) || "代码";
    // The outer fence must survive backticks in pasted Markdown examples.
    const runs = code.match(/`+/g) ?? [];
    const fence = "`".repeat(runs.reduce((size, run) => Math.max(size, run.length + 1), 3));
    const leading = range.start > 0 && source[range.start - 1] !== "\n" ? "\n" : "";
    const trailing = range.end < source.length && source[range.end] !== "\n" ? "\n" : "";
    const opening = leading + fence + "\n";
    const start = range.start + opening.length;
    replaceRange(range, opening + code + (code.endsWith("\n") ? "" : "\n") + fence + trailing, start, start + code.length);
  }

  function openLinkEditor() {
    const range = selection();
    const source = textareaRef.current?.value ?? content;
    linkRangeRef.current = range;
    setLinkText(source.slice(range.start, range.end));
    setLinkUrl("");
    setLinkError("");
    setLinkOpen(true);
  }

  function insertLink() {
    if (!isSafeLink(linkUrl)) {
      setLinkError("请输入 http(s)、mailto、站内 / 路径或 # 锚点链接");
      return;
    }
    const label = cleanAlt(linkText) || linkUrl.trim();
    const replacement = `[${label}](${linkUrl.trim()})`;
    replaceRange(
      linkRangeRef.current,
      replacement,
      linkRangeRef.current.start + replacement.length,
    );
    setLinkOpen(false);
  }

  function closeLinkEditor() {
    setLinkOpen(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function queueInlineImages(fileList: FileList | File[], at = selection()) {
    const files = Array.from(fileList);
    const accepted: PendingImage[] = [];
    const errors: string[] = [];
    const remainingSlots = MAX_INLINE_IMAGES - images.length;
    const source = textareaRef.current?.value ?? content;
    const selectedAlt = cleanAlt(source.slice(at.start, at.end));

    for (const file of files) {
      if (accepted.length >= remainingSlots) {
        errors.push(`每篇文章最多添加 ${MAX_INLINE_IMAGES} 张正文图片`);
        break;
      }
      const error = validateImage(file);
      if (error) {
        errors.push(error);
        continue;
      }
      accepted.push({
        key: createImageKey(),
        file,
        alt: accepted.length === 0 && selectedAlt ? selectedAlt : altFromFile(file),
        previewUrl: makePreviewUrl(file),
      });
    }
    if (accepted.length === 0) {
      if (errors.length) {
        setPhase("error");
        setMessage(errors[0]);
      }
      return;
    }

    const markdown = accepted
      .map((image) => inlineImageMarkdown(image.alt, ARTICLE_IMAGE_PREFIX + image.key))
      .join("\n\n");
    const leading = at.start > 0 && source[at.start - 1] !== "\n" ? "\n\n" : "";
    const trailing = at.end < source.length && source[at.end] !== "\n" ? "\n\n" : "";
    const insertion = `${leading}${markdown}${trailing}`;
    setImages((current) => [...current, ...accepted]);
    replaceRange(at, insertion, at.start + insertion.length);
    setPhase(errors.length ? "error" : "idle");
    setMessage(
      errors.length
        ? `已插入 ${accepted.length} 张图片；${errors[0]}`
        : `已插入 ${accepted.length} 张图片，保存时会与文章统一上传`,
    );
  }

  function openImagePicker() {
    imageRangeRef.current = selection();
    imageInputRef.current?.click();
  }

  function handleImageInput(event: ChangeEvent<HTMLInputElement>) {
    if (event.target.files?.length)
      queueInlineImages(event.target.files, imageRangeRef.current);
    event.target.value = "";
  }

  function handleEditorPaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (!files.length) return;
    event.preventDefault();
    queueInlineImages(files, {
      start: event.currentTarget.selectionStart,
      end: event.currentTarget.selectionEnd,
    });
  }

  function handleEditorDrop(event: ReactDragEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.dataTransfer.files);
    if (!files.length) return;
    event.preventDefault();
    if (files.some(file => MARKDOWN_EXTENSION.test(file.name))) {
      void importMarkdown(files);
      return;
    }
    queueInlineImages(files, {
      start: event.currentTarget.selectionStart,
      end: event.currentTarget.selectionEnd,
    });
  }

  function updateImageAlt(key: string, value: string) {
    const alt = cleanAlt(value);
    setImages((current) =>
      current.map((image) => (image.key === key ? { ...image, alt } : image)),
    );
    setContent(current => editArticleImage(current, key, alt));
  }

  function removeInlineImage(key: string) {
    const image = images.find((item) => item.key === key);
    if (image) releasePreviewUrl(image.previewUrl);
    setImages((current) => current.filter((item) => item.key !== key));
    setContent(current => editArticleImage(current, key));
  }

  function reinsertInlineImage(image: PendingImage) {
    const range = selection();
    const markdown = inlineImageMarkdown(image.alt, ARTICLE_IMAGE_PREFIX + image.key);
    replaceRange(range, markdown, range.start + markdown.length);
  }

  function handleEditorKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    const modifier = event.metaKey || event.ctrlKey;
    if (modifier && event.key.toLowerCase() === "b") {
      event.preventDefault();
      wrapSelection("**", "**", "粗体文本");
    } else if (modifier && event.key.toLowerCase() === "i") {
      event.preventDefault();
      wrapSelection("*", "*", "斜体文本");
    } else if (modifier && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openLinkEditor();
    } else if (event.key === "Tab" && !event.shiftKey && !modifier && !event.altKey) {
      event.preventDefault();
      const range = selection();
      replaceRange(range, "  ", range.start + 2);
    }
  }

  function validateSubmission(published: boolean, index: MarkdownImageIndex, attachments: PendingImage[]) {
    if (!canAuthorize(token, "article")) return { field: tokenRef, message: "请输入文章访问令牌" };
    if (!title.trim()) return { field: titleRef, message: "请输入文章标题" };
    if (!slug.trim()) return { field: slugRef, message: "请输入 URL 标识" };
    if (!SLUG_PATTERN.test(slug.trim())) return { field: slugRef, message: "URL 标识只能包含小写字母、数字与单个连字符" };

    const contentBytes = new TextEncoder().encode(content).byteLength;
    if (contentBytes > MAX_MARKDOWN_BYTES)
      return { field: textareaRef, message: "Markdown 正文超过 2 MB 限制" };
    const uploadBytes = contentBytes + (cover && !cover.persistedId ? cover.file.size : 0) +
      attachments.reduce((total, image) => total + image.file.size, 0);
    if (uploadBytes > MAX_ARTICLE_UPLOAD_BYTES) return { field: textareaRef, message: "文章、封面与正文图片合计超过 64 MB 限制" };
    const missing = index.byKey.size - attachments.length;
    if (missing > 0) return { field: textareaRef, message: `正文中有 ${missing} 张图片缺少本地附件` };
    if (hasMisplacedImageTarget(content, index)) return { field: textareaRef, message: "本地附件地址必须用于图片，或用于图片和链接共用的引用定义" };
    if (published && !hasArticleBody(content)) return { field: textareaRef, message: "发布前请填写 Markdown 正文" };
    return null;
  }

  function submitArticle(published: boolean) {
    if (phase === "uploading") return;
    // Submission can precede a deferred preview or a worker reply. Use this exact
    // source snapshot for the manifest and again when its upload completes.
    const index = sourceImageIndex(content, imageSnapshot);
    const referencedImages = images.filter(image => index.byKey.has(image.key));
    const error = validateSubmission(published, index, referencedImages);
    setAttemptedAction(published ? "publish" : "draft");
    if (error) {
      setPhase("error");
      setMessage(error.message);
      error.field.current?.focus();
      return;
    }

    const submitted = {
      articleId: lastArticle?.id,
      title: title.trim(),
      slug: slug.trim(),
      category: category.trim(),
      tags: effectiveTags,
      content,
      cover,
      removeCover: removeCoverRequested,
      images: referencedImages,
    };
    const manifest = submitted.images.map((image) => ({
      key: image.key,
      name: image.file.name,
      alt: image.alt,
    }));
    const form = new FormData();
    if (submitted.articleId !== undefined)
      form.append("articleId", String(submitted.articleId));
    form.append("title", submitted.title);
    form.append("slug", submitted.slug);
    form.append("content", submitted.content);
    form.append("category", submitted.category);
    form.append("tags", JSON.stringify(submitted.tags));
    form.append("published", String(published));
    form.append("removeCover", String(submitted.removeCover));
    if (submitted.cover && !submitted.cover.persistedId)
      form.append("cover", submitted.cover.file, submitted.cover.file.name);
    for (const image of submitted.images)
      form.append("inlineImages", image.file, image.file.name);
    form.append("inlineImageManifest", JSON.stringify(manifest));

    const submittedFingerprint = currentFingerprint;
    const request = new XMLHttpRequest();
    xhrRef.current = request;
    request.open("POST", "/api/articles");
    for (const [name, value] of Object.entries(authorHeaders(token, "article"))) request.setRequestHeader(name, value);
    request.setRequestHeader("Accept", "application/json");
    setCoverDragging(false);
    setPhase("uploading");
    setProgress(0);
    setMessage(
      submitted.articleId
        ? published
          ? "正在更新并发布文章…"
          : "正在更新草稿…"
        : published
          ? "正在上传并发布文章…"
          : "正在上传并保存草稿…",
    );

    request.upload.onprogress = (event) => {
      if (event.lengthComputable)
        setProgress(Math.round((event.loaded / event.total) * 100));
    };
    request.onload = () => {
      observeAuthorResponse(request.status, token);
      let payload: ArticleResponse = {};
      try {
        payload = request.responseText ? JSON.parse(request.responseText) : {};
      } catch {
        payload = {};
      }
      const responseArticle = payload.article;
      const validSuccess =
        request.status >= 200 &&
        request.status < 300 &&
        (payload.status === "ok" || (payload.status === "partial" && payload.archivePending === true)) &&
        responseArticle?.id !== undefined &&
        Boolean(responseArticle.slug);

      if (validSuccess && responseArticle) {
        const uploadedImages = payload.uploadedImages ?? [];
        const uploadedUrls = new Map(
          uploadedImages.flatMap((image) =>
            image.key && image.url ? [[image.key, image.url] as const] : [],
          ),
        );
        const missingUploads = submitted.images.filter(
          (image) => !uploadedUrls.has(image.key),
        );
        if (missingUploads.length > 0) {
          setPhase("error");
          setMessage("服务端未返回完整的正文图片结果，请检查文章库后再操作。");
          return;
        }

        const persistedContent = replaceArticleImageUrls(submitted.content, index.targets, uploadedUrls);
        const uploadedKeys = new Set(submitted.images.map((image) => image.key));
        const responseCover = responseArticle.coverImage;
        const persistedCover =
          submitted.cover && responseCover?.id
            ? { ...submitted.cover, persistedId: responseCover.id }
            : null;
        const noEditsSinceSubmit = editorFingerprintsEqual(
          latestFingerprintRef.current,
          submittedFingerprint,
        );
        const persistedFingerprint = editorFingerprint({
          title: submitted.title,
          slug: submitted.slug,
          category: submitted.category,
          tags: submitted.tags,
          tagInput: "",
          content: persistedContent,
          cover: persistedCover?.file,
          images: [],
        });

        for (const image of submitted.images) releasePreviewUrl(image.previewUrl);
        setContent(current => {
          if (current === submitted.content) return persistedContent;
          if (!uploadedUrls.size) return current;
          return replaceArticleImageUrls(current, parseMarkdownImages(current).targets, uploadedUrls);
        });
        setImages((current) => current.filter((image) => !uploadedKeys.has(image.key)));
        setCover((current) =>
          current === submitted.cover ? persistedCover : current,
        );
        if (noEditsSinceSubmit) {
          setTags(submitted.tags);
          setTagInput("");
        }
        setRemoveCoverRequested(false);
        setPhase("success");
        setProgress(100);
        setSavedFingerprint(persistedFingerprint);
        setLastArticle(responseArticle);
        if ((submitted.cover && !submitted.cover.persistedId) || submitted.images.length || submitted.removeCover) {
          window.dispatchEvent(new Event(IMAGE_LIBRARY_UPDATED));
        }
        setAttemptedAction(null);
        const imageMessage = imageUsageText(payload.imageUsage);
        if (payload.archivePending) {
          setMessage("文章已保存，OSS 归档正在等待重试，无需重新提交。" + imageMessage);
          return;
        }
        const savedMessage = responseArticle.published
          ? "文章已上传并发布，Directus 已完成资源处理。"
          : "草稿已上传，Directus 已完成资源处理。";
        setMessage(savedMessage + imageMessage);
        return;
      }
      if (request.status >= 200 && request.status < 300) {
        setPhase("error");
        setMessage("服务端返回了不完整的成功响应，请检查文章库后再重试。");
        return;
      }
      setPhase("error");
      setMessage(payload.error || payload.message || `保存失败（HTTP ${request.status}）`);
    };
    request.onerror = () => {
      setPhase("error");
      setMessage("网络连接失败；服务端可能仍在处理，请先检查文章库再重试。");
    };
    request.onabort = () => {
      setPhase("error");
      setMessage("请求已取消；若上传已完成，服务端可能仍在处理，请先检查文章库再重试。");
    };
    request.onloadend = () => {
      if (xhrRef.current === request) xhrRef.current = null;
    };
    request.send(form);
  }

  function cancelUpload() {
    xhrRef.current?.abort();
  }

  function handleFormKeyDown(event: ReactKeyboardEvent<HTMLFormElement>) {
    if (event.defaultPrevented) return;
    if (!(event.metaKey || event.ctrlKey)) {
      if (event.key === "Enter" && event.target instanceof HTMLInputElement)
        event.preventDefault();
      return;
    }
    if (event.key.toLowerCase() === "s") {
      event.preventDefault();
      submitArticle(lastArticle?.published ?? false);
    } else if (event.key === "Enter") {
      event.preventDefault();
      submitArticle(true);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (!submitter) return;
    submitArticle(true);
  }

  return (
    <ImageLibraryProvider scope="article" token={token}>
    <main className={styles.page}>
      <form
        className={styles.form}
        onSubmit={handleSubmit}
        onKeyDown={handleFormKeyDown}
        noValidate
        aria-busy={phase === "uploading"}
      >
        <header className={styles.hero}>
          <div>
            <p className={styles.eyebrow}>Editorial desk · 写文章</p>
            <h1>把想法写成一篇文章</h1>
            <p className={styles.heroSummary}>
              在这里完成 Markdown、封面与正文图片；保存后由 Directus 统一处理资源和文章记录。
            </p>
          </div>
          <div className={styles.heroActions}>
            <span className={styles.dirtyBadge} data-dirty={isDirty}>
              <span aria-hidden="true" />
              {isDirty ? "有未保存更改" : lastArticle ? "内容已保存" : "尚未开始"}
            </span>
            <Link href="/posts" className={styles.libraryLink}>
              查看文章库 <span aria-hidden="true">↗</span>
            </Link>
          </div>
        </header>

        <div className={styles.setupGrid}>
          <section className={styles.panel} aria-labelledby="article-details-title">
            <div className={styles.panelHeading}>
              <div>
                <p>01 / Article</p>
                <h2 id="article-details-title">文章信息</h2>
              </div>
              <span>必填项标有 *</span>
            </div>

            <div className={styles.fieldStack}>
              <label className={styles.field} htmlFor="article-title">
                <span>标题 *</span>
                <input
                  ref={titleRef}
                  id="article-title"
                  value={title}
                  onChange={(event) => handleTitle(event.target.value)}
                  maxLength={200}
                  placeholder="一篇值得读完的文章，从好标题开始"
                  autoComplete="off"
                  aria-invalid={attempted && !title.trim()}
                />
                {attempted && !title.trim() ? (
                  <small className={styles.fieldError}>请输入文章标题</small>
                ) : null}
              </label>

              <div className={styles.twoFields}>
                <label className={styles.field} htmlFor="article-slug">
                  <span>URL 标识 *</span>
                  <div className={styles.inputAction}>
                    <input
                      ref={slugRef}
                      id="article-slug"
                      value={slug}
                      onChange={(event) => {
                        setSlug(event.target.value.toLowerCase());
                        setSlugTouched(true);
                      }}
                      placeholder="my-article-title"
                      maxLength={200}
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={
                        attempted && (!slug.trim() || !SLUG_PATTERN.test(slug.trim()))
                      }
                    />
                    <button type="button" onClick={regenerateSlug}>
                      生成
                    </button>
                  </div>
                  <small
                    className={
                      attempted && (!slug.trim() || !SLUG_PATTERN.test(slug.trim()))
                        ? styles.fieldError
                        : styles.fieldHint
                    }
                  >
                    小写字母、数字与连字符
                  </small>
                </label>

                <label className={styles.field} htmlFor="article-category">
                  <span>分类</span>
                  <input
                    id="article-category"
                    value={category}
                    onChange={(event) => setCategory(event.target.value)}
                    maxLength={100}
                    placeholder="技术 / 随笔 / 影像"
                  />
                </label>
              </div>

              <div className={styles.field}>
                <label htmlFor="article-tags">标签</label>
                <div className={styles.tagEditor}>
                  {tags.map((tag, index) => (
                    <span className={styles.tag} key={`${tag}-${index}`}>
                      {tag}
                      <button
                        type="button"
                        onClick={() => removeTag(index)}
                        aria-label={`移除标签 ${tag}`}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <input
                    id="article-tags"
                    value={tagInput}
                    onChange={(event) => setTagInput(event.target.value)}
                    maxLength={MAX_TAG_LENGTH}
                    onKeyDown={handleTagKeyDown}
                    onBlur={() => tagInput.trim() && commitTag()}
                    placeholder={tags.length ? "继续添加" : "输入后按 Enter 添加"}
                  />
                </div>
                <small className={styles.fieldHint}>最多 12 个；支持逗号分隔</small>
              </div>
            </div>
          </section>

          <aside className={`${styles.panel} ${styles.assetsPanel}`}>
            <div className={styles.panelHeading}>
              <div>
                <p>02 / Assets</p>
                <h2>访问与封面</h2>
              </div>
            </div>

            <AuthorCredential scope="article" token={token}><label className={styles.field} htmlFor="article-token">
              <span>文章访问令牌 *</span>
              <div className={styles.inputAction}>
                <input
                  ref={tokenRef}
                  id="article-token"
                  type={showToken ? "text" : "password"}
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  placeholder="粘贴文章令牌"
                  autoComplete="off"
                  aria-invalid={attempted && !canAuthorize(token, "article")}
                />
                <button type="button" aria-pressed={showToken} aria-label={showToken ? "隐藏令牌" : "显示令牌"}
                  onClick={() => setShowToken((value) => !value)}>
                  {showToken ? "隐藏" : "显示"}
                </button>
              </div>
              <small className={styles.fieldHint}>仅随本次请求发送，不写入文章内容</small>
            </label></AuthorCredential>

            <div className={styles.field}>
              <span>封面图片</span>
              <input
                ref={coverInputRef}
                className={styles.visuallyHidden}
                type="file"
                disabled={isUploading}
                accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
                onChange={(event) => {
                  setCoverFile(event.target.files?.[0]);
                  event.currentTarget.value = "";
                }}
                tabIndex={-1}
              />
              <div
                className={styles.coverDrop}
                data-dragging={coverDragging}
                data-has-cover={Boolean(cover)}
                onDragEnter={(event) => {
                  event.preventDefault();
                  if (!isUploading) setCoverDragging(true);
                }}
                onDragOver={(event) => event.preventDefault()}
                onDragLeave={() => setCoverDragging(false)}
                onDrop={handleCoverDrop}
              >
                {cover ? (
                  <>
                    <Image src={cover.previewUrl} alt="所选文章封面预览" fill unoptimized loading="eager" />
                    <div className={styles.coverOverlay}>
                      <strong>{cover.file.name}</strong>
                      <span>{(cover.file.size / 1024 / 1024).toFixed(1)} MB</span>
                      <div>
                        <button type="button" disabled={isUploading} onClick={() => coverInputRef.current?.click()}>
                          替换
                        </button>
                        <button type="button" disabled={isUploading} onClick={removeCover}>
                          移除
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <button type="button" disabled={isUploading} onClick={() => coverInputRef.current?.click()}>
                    <span className={styles.coverMark} aria-hidden="true">＋</span>
                    <strong>{coverDragging ? "松开以选择封面" : "选择或拖入封面"}</strong>
                    <small>JPG、PNG、WebP、GIF、AVIF · 最大&nbsp;12&nbsp;MB</small>
                  </button>
                )}
              </div>
              {cover && !cover.persistedId && <ImageLibraryStatus file={cover.file} maxBytes={MAX_IMAGE_BYTES} />}
            </div>
            <RemoteImageGallery />
          </aside>
        </div>

        <section className={styles.editorSection} aria-labelledby="markdown-editor-title">
          <header className={styles.editorHeading}>
            <div>
              <p>03 / Manuscript</p>
              <h2 id="markdown-editor-title">Markdown 正文</h2>
            </div>
            <div className={styles.documentStats} aria-label="文章统计">
              <span><strong>{wordCount}</strong> 字词</span>
              <span><strong>{readingMinutes}</strong> 分钟阅读</span>
              <span><strong>{images.length}</strong> 附件</span>
            </div>
          </header>

          <div className={styles.editorControls}>
            <div className={styles.toolbar} role="toolbar" aria-label="Markdown 格式工具">
              <button className={styles.toolButton} type="button" disabled={isUploading}
                aria-haspopup="dialog" onClick={() => setImportPickerOpen(true)}>导入文件</button>
              <span className={styles.toolbarDivider} aria-hidden="true" />
              <ToolbarButton label="二级标题" mark="H₂" onClick={() => prefixLines("## ")} />
              <ToolbarButton label="三级标题" mark="H₃" onClick={() => prefixLines("### ", { placeholder: "标题" })} />
              <ToolbarButton label="粗体" mark="B" shortcut="Ctrl/⌘ B" onClick={() => wrapSelection("**", "**", "粗体文本")} />
              <ToolbarButton label="斜体" mark="I" shortcut="Ctrl/⌘ I" onClick={() => wrapSelection("*", "*", "斜体文本")} />
              <ToolbarButton label="删除线" mark="S̶" onClick={() => wrapSelection("~~", "~~", "删除线文本")} />
              <ToolbarButton label="引用" mark="❞" onClick={() => prefixLines("> ")} />
              <ToolbarButton label="无序列表" mark="•—" onClick={() => prefixLines("- ", { list: true })} />
              <ToolbarButton label="有序列表" mark="1." onClick={() => prefixLines(index => `${index + 1}. `, { list: true, placeholder: "列表项" })} />
              <ToolbarButton label="任务列表" mark="☐" onClick={() => prefixLines("- [ ] ", { list: true, placeholder: "待办事项" })} />
              <ToolbarButton label="行内代码" mark="</>" onClick={() => wrapSelection("`", "`", "code")} />
              <ToolbarButton label="代码块" mark="代码块" onClick={insertCodeBlock} />
              <span className={styles.toolbarDivider} aria-hidden="true" />
              <ToolbarButton label="插入链接" mark="链接" shortcut="Ctrl/⌘ K" onClick={openLinkEditor} />
              <ToolbarButton label="插入本地图片" mark="＋图片" onClick={openImagePicker} />
              <ImageLibraryLink className={styles.toolButton} />
              <input
                ref={imageInputRef}
                className={styles.visuallyHidden}
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
                multiple
                onChange={handleImageInput}
                tabIndex={-1}
              />
            </div>

            <div
              className={styles.viewSwitch}
              data-view={viewMode}
              role="group"
              aria-label="编辑器视图"
            >
              {(["write", "split", "preview"] as ViewMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  data-mode={mode}
                  className={viewMode === mode ? styles.activeView : undefined}
                  onClick={() => setViewMode(mode)}
                  aria-pressed={viewMode === mode}
                >
                  {mode === "write" ? "编辑" : mode === "split" ? "分栏" : "预览"}
                </button>
              ))}
            </div>
          </div>

          {linkOpen ? (
            <div
              className={styles.linkPanel}
              role="dialog"
              aria-label="插入链接"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  closeLinkEditor();
                }
              }}
            >
              <label>
                <span>显示文字</span>
                <input value={linkText} onChange={(event) => setLinkText(event.target.value)} placeholder="链接文字" />
              </label>
              <label>
                <span>链接地址</span>
                <input
                  value={linkUrl}
                  onChange={(event) => {
                    setLinkUrl(event.target.value);
                    setLinkError("");
                  }}
                  placeholder="https://example.com 或 /posts"
                  autoFocus
                  aria-invalid={Boolean(linkError)}
                  aria-describedby={linkError ? "article-link-error" : undefined}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.stopPropagation();
                      insertLink();
                    }
                  }}
                />
              </label>
              <div className={styles.linkActions}>
                {linkError ? <small id="article-link-error">{linkError}</small> : <span />}
                <button type="button" onClick={closeLinkEditor}>取消</button>
                <button type="button" onClick={insertLink}>插入</button>
              </div>
            </div>
          ) : null}

          <div className={styles.workspace} data-view={viewMode}>
            <div className={styles.writePane}>
              <div className={styles.paneLabel}>
                <span title={documentName}>{documentName}</span>
                <small>可拖入 Markdown 或粘贴、拖入图片</small>
              </div>
              <label className={styles.visuallyHidden} htmlFor="article-content">Markdown 正文</label>
              <textarea
                className="resize-none"
                ref={textareaRef}
                id="article-content"
                value={content}
                onChange={(event) => setContent(event.target.value)}
                onKeyDown={handleEditorKeyDown}
                onPaste={handleEditorPaste}
                onDragOver={event => {
                  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
                }}
                onDrop={handleEditorDrop}
                placeholder={"# 从这里开始\n\n写下正文，或从工具栏插入链接和图片。"}
                spellCheck
                aria-invalid={
                  attempted &&
                  ((attemptedAction === "publish" && !hasArticleBody(content)) ||
                    referencedKeys.size > referencedImageCount)
                }
                aria-describedby="article-content-hint"
              />
              <div className={styles.editorFoot} id="article-content-hint">
                <span>{content.length.toLocaleString()} 字符</span>
                <span>Tab 缩进 · Shift+Tab 离开正文 · Ctrl/⌘ S 保存草稿</span>
              </div>
            </div>

            <div
              className={styles.previewPane}
              data-stale={deferredContent !== content}
            >
              <div className={styles.paneLabel}>
                <span>实时预览</span>
                <label><input type="checkbox" checked={articleAsIs(content)}
                  onChange={event => setContent(setArticleAsIs(content, event.target.checked))} /> 原样显示</label>
                <small>{deferredContent !== content ? "正在排版…" : "GFM"}</small>
              </div>
              <div
                className={styles.previewScroller}
                ref={previewRef}
                role="region"
                aria-label="文章预览"
                tabIndex={0}
              >
                {/* CSS hiding alone still parses Markdown and creates image elements while typing. */}
                {viewMode !== "write" ? (
                  <div ref={previewContentRef}>
                    <ArticlePreview title={deferredTitle} content={deferredContent} images={images} token={previewToken}
                      indexImages={indexImages} onImageIndex={setImageSnapshot} onReportAction={onReportAction} />
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {images.length > 0 ? (
            <div className={styles.attachmentTray} role="region" aria-label="正文图片"
              onPointerEnter={refreshSourceTray} onFocusCapture={refreshSourceTray}>
              <div className={styles.trayHeading}>
                <div>
                  <strong>正文图片</strong>
                  <span>仅上传正文仍在引用的附件</span>
                </div>
                <span>{referencedImageCount} / {images.length} 已引用</span>
              </div>
              <div className={styles.attachmentList}>
                {images.map((image) => {
                  const used = referencedKeys.has(image.key);
                  return (
                    <article className={styles.attachment} key={image.key} data-used={used}>
                      <button
                        type="button"
                        className={styles.attachmentJump}
                        disabled={!used}
                        aria-label={`定位正文中的图片「${image.alt || image.file.name}」`}
                        onClick={() => setImageToLocate(image.key)}
                      >
                        <Image src={image.previewUrl} alt="" width={76} height={68} unoptimized loading="eager" />
                        {used && <span aria-hidden="true">定位正文</span>}
                      </button>
                      <div>
                        <strong title={image.file.name}>{image.file.name}</strong>
                        <ImageLibraryStatus file={image.file} maxBytes={MAX_IMAGE_BYTES} />
                        <label>
                          <span>替代文字</span>
                          <input
                            value={image.alt}
                            onChange={(event) => updateImageAlt(image.key, event.target.value)}
                            maxLength={300}
                            placeholder="描述图片内容"
                          />
                        </label>
                      </div>
                      <div className={styles.attachmentActions}>
                        <span>{used ? "正文已引用" : "未引用"}</span>
                        {!used ? (
                          <button type="button" onClick={() => reinsertInlineImage(image)}>插入</button>
                        ) : null}
                        <button type="button" onClick={() => removeInlineImage(image.key)}>移除</button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          ) : null}
        </section>

        <footer className={styles.actionBar}>
          <div className={styles.saveStatus} data-phase={phase} aria-live="polite">
            <span className={styles.statusDot} aria-hidden="true" />
            <div>
              <strong>{phase === "uploading" ? `${progress}%` : phase === "success" ? "已保存" : phase === "error" ? "需要处理" : "编辑中"}</strong>
              <p>{message}</p>
              {lastArticle?.published ? (
                <a href={lastArticle.url || `/posts/${lastArticle.slug}`}>
                  打开已发布文章 ↗
                </a>
              ) : null}
            </div>
          </div>

          {phase === "uploading" ? (
            <div
              className={styles.progressTrack}
              role="progressbar"
              aria-label="文章上传进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
            >
              <span style={{ width: `${progress}%` }} />
            </div>
          ) : null}

          <div className={styles.submitActions}>
            {phase === "uploading" ? (
              <button className={styles.cancelButton} type="button" onClick={cancelUpload}>取消上传</button>
            ) : null}
            {!lastArticle?.published ? (
              <button
                className={styles.draftButton}
                type="button"
                onClick={() => submitArticle(false)}
                disabled={phase === "uploading"}
                title="Ctrl/⌘ S"
              >
                {lastArticle ? "更新草稿" : "保存草稿"} <kbd>⌘S</kbd>
              </button>
            ) : null}
            <button
              className={styles.publishButton}
              type="submit"
              disabled={phase === "uploading"}
              title="Ctrl/⌘ Enter"
            >
              {lastArticle
                ? lastArticle.published
                  ? "更新已发布文章"
                  : "发布草稿"
                : "发布文章"} <kbd>⌘↵</kbd>
            </button>
          </div>
        </footer>
      </form>
      {importPickerOpen && (
        <SiteDialog title="导入文件" onRequestClose={() => setImportPickerOpen(false)}>
          <p>选择一篇 Markdown，可同时选取同目录的配图。配图分布在子目录时，选择包含文章和配图的文件夹。</p>
          <div className={styles.importChoices}>
            <MarkdownPickerButton label="选择 Markdown 文件" onSelect={importMarkdown} />
            <MarkdownPickerButton label="选择文件夹" folder onSelect={importMarkdown} />
          </div>
        </SiteDialog>
      )}
      {pendingImport && (
        <SiteDialog title={pendingImport.missing.length ? "未找到引用的本地图片" : "替换当前正文？"} closeLabel="取消"
          onRequestClose={() => { ++importSequence.current; setPendingImport(null); }}>
          <div className={styles.importConfirmBody}>
            {pendingImport.missing.length > 0 && <>
              <p>请选择包含「{pendingImport.document.name}」和配图的文件夹，以匹配以下相对路径。</p>
              <ul className={styles.missingPaths}>{pendingImport.missing.map(path => <li key={path}>{path}</li>)}</ul>
            </>}
            {(content || images.length > 0) && <p>导入「{pendingImport.document.name}」将替换当前正文。{pendingImport.images.length > 0 && "只保留新正文引用的图片附件。"}</p>}
            {importError && <p className={styles.importConfirmError} role="alert">{importError}</p>}
            <div className={styles.importConfirmActions}>
              {pendingImport.missing.length > 0 && <MarkdownPickerButton folder label="选择文章和图片所在文件夹"
                onSelect={files => void importMarkdown(files, pendingImport.document)} />}
              {/* album-action-button--primary reads album-page tokens that the editor does not define. */}
              <button type="button" className={`album-action-button ${styles.importConfirmButton}`}
                onClick={() => applyMarkdown(pendingImport)}>
                {pendingImport.missing.length ? "保留未匹配路径并导入" : "替换正文"}
              </button>
            </div>
          </div>
        </SiteDialog>
      )}
    </main>
    </ImageLibraryProvider>
  );
}
