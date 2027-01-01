"use client";

import { FormEvent, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import Image from "next/image";
import { useDroppedFiles } from "@/lib/dropped-files";
import { withDeadline } from "@/lib/abort-deadline";
import { authorHeaders, canAuthorize, observeAuthorResponse, useAuthorSession } from "@/lib/author-session";
import { parseBilibiliVideo } from "../../../../shared/bilibili-video.cjs";
import { workerJobIssue, workerMessages, type WorkerIssue } from "../../../../shared/video-worker-compatibility.cjs";
import { dismissAuthorTask } from "@/lib/author-tasks";
import { AuthorCredential } from "@/components/AuthorCredential";
import { denyImageLibraryAccess, ImageLibraryProvider, RemoteImageGallery } from "./RemoteImageGallery";
import { ImageLibraryStatus } from "./ImageLibraryStatus";
import { MAX_IMAGE_BYTES } from "@/lib/markdown-import";
import { IMAGE_LIBRARY_UPDATED } from "@/lib/image-library";
import type { Lang, VideoFormMode } from "@/components/UploadPageClient";
import { VideoProjectEditor } from "./VideoProjectEditor";
import { VideoWorkerPicker, localWorkers, type VideoWorkers, type WorkerInspection } from "./VideoWorkerPicker";
import { SLUG_MAX_LENGTH, SLUG_PATTERN, sanitizeSlugInput, slugify, slugifyFileName, timestampSlug } from "@/lib/slug";
import { VideoProjectPicker, type UploadProject } from "./VideoProjectPicker";
import { VideoFormatInfo } from "./VideoFormatInfo";
import type { SourceFormat } from "@/lib/video-format";
import { VideoTaskActivity } from "./VideoTaskActivity";
import { nextVideoStatus, isRetryableVideoUploadError, matchUploadFiles, rememberedVideoUpload, rememberVideoUpload, transferVideoUpload,
  uploadDelay, uploadManifest, uploadRequest, VideoUploadError, type UploadProgress, type VideoUploadSession } from "@/lib/video-upload";

type UploadState = "idle" | "uploading" | "paused" | "queued" | "processing" | "canceling" | "reviewing" | "success" | "error";
type SourceKind = "embedded" | "master_package" | "hls_package" | "bilibili";
const storageNames = {
  zh: { local: "服务器本地磁盘", nas: "挂载的 NAS", oss: "阿里云 OSS" },
  en: { local: "Local disk", nas: "Mounted NAS", oss: "Alibaba Cloud OSS" }
};
type StorageTarget = keyof typeof storageNames.zh;

type UploadVerification = {
  status?: string;
  verifiedAt?: string;
  conversion?: { intent?: string; usesDolbyMetadata?: boolean };
  delivery?: { version: string; originals: number; outputs: number; bytes: number; reusedBytes: number; manifestSha256: string };
  content?: {
    video: { method: "reference" | "decoded-sha256"; frames: number }[];
    audio: { channels: number }[];
  };
};

type SdrUpload = {
  status: "ready" | "failed";
  hlsUrl?: string;
  error?: string;
  verification?: UploadVerification;
};

type UploadResponse = {
  status: string;
  workerIssue?: WorkerIssue;
  processingInterrupted?: boolean;
  sourceFormat?: SourceFormat | null;
  master?: { id?: number; type: string; project_id?: number; processing_mode?: string; file_url?: string };
  hlsUrl?: string;
  colorContract?: {
    displayGamutLabel?: string | null;
    colorPrimaries?: string | null;
    colorTransfer?: string | null;
    hlsVideoRange?: string | null;
  };
  verification?: UploadVerification;
  sourceKind?: SourceKind;
  masterPackage?: {
    fileCount: number;
    sourceFile: string;
    sidecarCount: number;
  } | null;
  project?: {
    id?: number;
    slug?: string;
    published?: boolean | number;
  };
  companionSdr?: SdrUpload | null;
  error?: string;
  sdrDerivative?: SdrUpload | null;
};

type DirectoryInputProps = {
  webkitdirectory: "";
  directory: "";
};

const masterTypes = [
  { label: "SDR", value: "sdr" },
  { label: "HDR10", value: "hdr10" },
  { label: "HLG", value: "hlg" },
  { label: "Dolby Vision", value: "dolby_vision" },
  { label: "Custom", value: "custom" },
];

const translations = {
  en: {
    link: "Bilibili video URL", linkInvalid: "Enter a bilibili.com/video/BV… link with a valid part and start time.",
    linkReady: "Recognized", linkSave: "Save version", linkSaving: "Saving version…", linkDone: "Video link saved.",
    linkDefault: "Standard", version: "Version", versionName: "Version name", defaultVersion: "Use as default version",
    storageTarget: "Video storage", targetLoading: "Checking storage…", targetFailed: "Check your credentials or retry.",
    targetAuth: "Sign in or enter your upload token", retry: "Retry", preview: "Preview", closePreview: "Close preview",
    imfConverted: "RGB IMF was converted to HDR10 for playback. The original package is retained; its Dolby Vision dynamic metadata is not applied to HDR10 or automatic SDR playback.",
    sourcePairNote: "Select or drop one master, or an HDR + SDR pair together. The server identifies the two formats from video metadata, regardless of file order.",
    autoHdrType: "HDR type will be detected from the two source videos.", tooMany: "Select at most two source videos: one HDR and one SDR.",
    removeSource: "Remove", selectedPair: "Two source masters selected",
    edit: "Edit an existing video", editLink: "Edit video", replace: "Replace file", cancelReplace: "Cancel replacement",
    replacing: "Replace one file, keeping its version name and default setting. Match the current master type.",
    single: "Select one replacement file.", unconfirmed: "Playback version not confirmed. Reload the project to check.",
    target: "Project", newProject: "Create a project", existingProject: "Add to an existing project",
    existingNote: "Project information is read from the server and will not be changed by this upload.",
    pairedSdr: "Include an SDR master", pairedNote: "Upload your matching BT.709 MP4/MOV export. Both masters share this project's information; no automatic SDR is generated.",
    pairedFile: "Matching SDR master", removeFile: "Remove SDR file", addMaster: "Add another master", addSdr: "Add SDR to this project",
    pairedComplete: "HDR and your SDR master are ready in the same project.",
    pairedPartial: "HDR was saved, but the supplied SDR could not be saved. Add SDR to this project to retry without uploading HDR again.",
    access: "Access",
    uploadToken: "Upload token",
    source: "Source",
    videoSourceType: "Video source type",
    sourceVideo: "Source video",
    completeHlsFolder: "Complete HLS package folder",
    completeMasterFolder: "Complete master package folder",
    xmlClipName: "XML clip name",
    xmlClipNamePlaceholder: "Optional clip/shot name inside Dolby XML",
    coverImage: "Cover image",
    coverPreview: "Cover preview", coverPreviewFailed: "Can't preview this image", removeCover: "Remove cover",
    emptyCover: "The cover file is empty. Choose another image or remove it.",
    coverTooLarge: (limit: string) => `The cover exceeds ${limit}. Choose a smaller image or remove it.`,
    sourceStreamNote: "Source stream metadata is preserved by default.",
    metadata: "Metadata",
    titleLabel: "Title",
    slug: "Slug",
    invalidSlug: "Use lowercase letters, numbers, and single hyphens, without a leading or trailing hyphen.",
    slugGenerate: "Generate",
    slugGenerateLabel: "Generate slug from title or file name",
    slugAddress: "Address",
    slugRulesTitle: "Slug rules",
    slugRules: [
      "Lowercase letters (a–z), numbers (0–9) and hyphens (-) only.",
      "No spaces, underscores or non-Latin text; use English or pinyin.",
      "No leading, trailing or repeated hyphens. Max 200 characters; ≤ 60 recommended.",
      "It becomes the page URL and media folder name and must be unique. Do not change it after publishing.",
    ],
    slugExample: "Good: black-hole-dolby-vision · Bad: Black_Hole 杜比",
    tags: "Tags",
    tagsPlaceholder: "dolby, hdr, test",
    description: "Description",
    master: "Master",
    masterType: "Master type",
    labelField: "Label",
    hlsMode: "HLS mode",
    copySourceStream: "Copy source stream",
    copyCompatibility: "Open-GOP HEVC in SDR keeps its original video and adds an H.264 stream for reliable seeking. This takes extra processing time and storage.",
    transcodeSdr: "Transcode SDR derivative",
    notes: "Notes",
    published: "Published",
    defaultMaster: "Default master",
    defaultSdrMaster: "Use generated SDR as default",
    automaticSdr: "For a new project, HDR without a supplied SDR creates an automatic SDR playback version. Existing projects are not backfilled.",
    processingDolby: "Upload received. Verifying and preparing the video masters…",
    dolbyComplete: "HDR and the automatic SDR are ready. You can switch versions on the video page.",
    dolbyPartial: "HDR was saved, but SDR generation failed. You can add an SDR master to this project.",
    overwriteHls: "Overwrite existing HLS",
    uploading: "Uploading...",
    uploadVideo: "Upload Video",
    uploadComplete: "Upload complete. Metadata was detected by the server.",
    uploadingMessage: "Uploading and scanning source metadata...",
    networkError: "Upload failed before the server responded.",
    openVideoPage: "Open video page",
    hlsSelectFolder: "Select the complete HLS package folder.",
    dvSelectFolder: "Select the complete HEVC or RGB IMF package folder.",
    filesSelected: (n: number) => `${n} files selected`,
    httpError: (status: number) => `Upload failed with HTTP ${status}.`,
    dropDrag: "Drag & drop, or",
    dropBrowse: "browse files",
    dropRelease: "Release to upload",
    sourceModes: [
      {
        value: "embedded" as SourceKind,
        title: "Embedded MP4 / MOV",
        detail:
          "Upload a browser-deliverable video. Dolby Vision is detected from embedded DOVI/RPU stream metadata.",
      },
      {
        value: "master_package" as SourceKind,
        title: "HEVC / RGB IMF package",
        detail:
          "Upload a playable HEVC master or a complete RGB/PQ IMF folder with CPL and ASSETMAP. RGB IMF is converted to HDR10; Dolby Vision dynamic metadata remains in the source archive. Playable Dolby Vision requires embedded RPU.",
      },
      {
        value: "hls_package" as SourceKind,
        title: "Verified HLS Package",
        detail:
          "Upload a complete HLS folder. The master playlist must include VIDEO-RANGE and all variants must share one color contract.",
      },
      { value: "bilibili" as SourceKind, title: "Bilibili link",
        detail: "Paste a BV video link to play it in the official player. No video file or transcoding required." },
    ],
  },
  zh: {
    link: "Bilibili 视频链接", linkInvalid: "请检查 bilibili.com/video/BV… 链接、分 P 和起播时间。",
    linkReady: "已识别", linkSave: "保存版本", linkSaving: "正在保存版本…", linkDone: "已保存视频链接。",
    linkDefault: "标准版", version: "播放版本", versionName: "版本名称", defaultVersion: "设为默认版本",
    storageTarget: "视频存储目标", targetLoading: "正在读取存储目标…", targetFailed: "请检查令牌或重试。",
    targetAuth: "请先登录或输入上传令牌", retry: "重试", preview: "预览", closePreview: "关闭预览",
    imfConverted: "RGB IMF 已转换为 HDR10 播放版，原始包已保留。包内的 Dolby Vision 动态元数据不应用于 HDR10 或自动生成的 SDR 播放版。",
    sourcePairNote: "可选择或拖入一份母版，也可一次加入 HDR 和 SDR 两份母版。服务器根据视频元数据识别类型，无需按顺序选择。",
    autoHdrType: "已选择两份源视频，HDR 类型将根据视频元数据自动识别。", tooMany: "最多选择两份源视频：一份 HDR 和一份 SDR。",
    removeSource: "移除", selectedPair: "已选择两份源视频母版",
    target: "所属项目", newProject: "新建项目", existingProject: "为已有项目添加版本",
    existingNote: "添加版本时会保留原作品的标题、简介、标签、封面和发布状态。",
    edit: "编辑已有视频", editLink: "编辑视频", replace: "更换文件", cancelReplace: "取消更换",
    replacing: "仅替换此版本的文件，保留版本名称与默认设置。新文件须与原母版类型一致。",
    single: "请选择一个文件替换此版本。", unconfirmed: "播放版本保存结果未确认，请重新读取此项目后核对。",
    pairedSdr: "同时上传 SDR 母版", pairedNote: "选择同一作品的 BT.709 MP4/MOV 导出。两份母版共用项目资料，不再自动生成 SDR。",
    pairedFile: "配对 SDR 母版", removeFile: "移除 SDR 文件", addMaster: "继续添加版本", addSdr: "为此项目补充 SDR",
    pairedComplete: "HDR 和你上传的 SDR 母版已保存到同一项目。",
    pairedPartial: "HDR 已保存，但配对 SDR 保存失败。可为此项目补充 SDR，无需重传 HDR。",
    access: "访问凭证",
    uploadToken: "上传令牌",
    source: "视频来源",
    videoSourceType: "视频源类型",
    sourceVideo: "源视频",
    completeHlsFolder: "完整 HLS 包文件夹",
    completeMasterFolder: "完整母版包文件夹",
    xmlClipName: "XML 片段名称",
    xmlClipNamePlaceholder: "Dolby XML 内的可选片段/镜头名称",
    coverImage: "封面图片",
    coverPreview: "封面预览", coverPreviewFailed: "无法预览此图片", removeCover: "移除封面",
    emptyCover: "封面文件为空，请更换图片或移除封面。",
    coverTooLarge: (limit: string) => `封面图片超过 ${limit} 限制，请更换较小的图片或移除封面。`,
    sourceStreamNote: "默认保留源流元数据。",
    metadata: "元数据",
    titleLabel: "标题",
    slug: "Slug",
    invalidSlug: "Slug 只能包含小写英文字母、数字和单个短横线，且不能以短横线开头或结尾。",
    slugGenerate: "生成",
    slugGenerateLabel: "根据标题或文件名生成 Slug",
    slugAddress: "访问地址",
    slugRulesTitle: "Slug 填写规范",
    slugRules: [
      "仅限小写英文字母（a–z）、数字（0–9）和短横线（-）。",
      "不要使用空格、下划线或中文；中文标题请写英文或拼音。",
      "不能以短横线开头或结尾，也不能连续出现；最长 200 字符，建议不超过 60。",
      "它会成为页面地址和媒体目录名，必须唯一，发布后请勿修改。",
    ],
    slugExample: "正确：black-hole-dolby-vision · 错误：Black_Hole 杜比",
    tags: "标签",
    tagsPlaceholder: "dolby, hdr, 测试",
    description: "描述",
    master: "母版",
    masterType: "母版类型",
    labelField: "标签名",
    hlsMode: "HLS 模式",
    copySourceStream: "拷贝源流",
    copyCompatibility: "遇到含前导帧的 SDR HEVC 视频，会保留原始视频流，并额外生成便于跳转的 H.264 兼容流，处理时间和存储占用会增加。",
    transcodeSdr: "转码 SDR 版本",
    notes: "备注",
    published: "发布",
    defaultMaster: "默认母版",
    defaultSdrMaster: "将自动生成的 SDR 设为默认",
    automaticSdr: "仅新项目上传 HDR 且未随附 SDR 时，自动生成 SDR 播放版本；已有项目不自动补生成。",
    processingDolby: "文件已上传，正在校验并处理视频母版…",
    dolbyComplete: "HDR 和自动生成的 SDR 均已就绪，可在播放页切换。",
    dolbyPartial: "HDR 已保存，但 SDR 生成失败。可为此项目补充 SDR 母版。",
    overwriteHls: "覆盖现有 HLS",
    uploading: "上传中...",
    uploadVideo: "上传视频",
    uploadComplete: "上传完成，服务器已检测到元数据。",
    uploadingMessage: "正在上传并扫描源元数据...",
    networkError: "服务器响应前上传失败。",
    openVideoPage: "打开视频页面",
    hlsSelectFolder: "请选择完整的 HLS 包文件夹。",
    dvSelectFolder: "请选择完整的 HEVC 或 RGB IMF 包文件夹。",
    filesSelected: (n: number) => `已选择 ${n} 个文件`,
    httpError: (status: number) => `上传失败，HTTP ${status}。`,
    dropDrag: "拖放文件，或",
    dropBrowse: "点击选择",
    dropRelease: "松开即可上传",
    sourceModes: [
      {
        value: "embedded" as SourceKind,
        title: "嵌入式 MP4 / MOV",
        detail:
          "上传可直接在浏览器中播放的视频，Dolby Vision 通过嵌入的 DOVI/RPU 流元数据自动检测。",
      },
      {
        value: "master_package" as SourceKind,
        title: "HEVC / RGB IMF 母版包",
        detail:
          "上传可播放 HEVC 母版，或含 CPL、ASSETMAP 的完整 RGB/PQ IMF 文件夹。RGB IMF 会转换为 HDR10，Dolby Vision 动态元数据保留在原包中。可播放 Dolby Vision 仍须内嵌 RPU。",
      },
      {
        value: "hls_package" as SourceKind,
        title: "已验证 HLS 包",
        detail:
          "上传完整 HLS 文件夹。主播放列表须包含 VIDEO-RANGE，所有变体必须共享同一色彩协议。",
      },
      { value: "bilibili" as SourceKind, title: "Bilibili 链接",
        detail: "粘贴 BV 视频链接，使用官方播放器在本站播放。无需上传视频或转码。" },
    ],
  },
};

// ── FileDropZone ──────────────────────────────────────────────────────────────

function CoverPreview({ file, lang }: { file: File; lang: Lang }) {
  const [preview, setPreview] = useState<{ file: File; url: string | null }>();
  useEffect(() => {
    // Local previews work before sign-in and never send the original to an image optimizer.
    const url = URL.createObjectURL(file);
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);

  if (preview?.file !== file) return null;
  if (!preview.url) return <span role="status" className="file-drop-zone-hint">{translations[lang].coverPreviewFailed}</span>;
  return <span className="upload-cover-preview">
    <Image src={preview.url} alt={translations[lang].coverPreview} fill
      unoptimized loading="eager" draggable={false} onError={() => setPreview({ file, url: null })} />
  </span>;
}

function FileDropZone({
  accept,
  fileName,
  preview,
  texts,
  onChange,
  multiple = false,
  onFilesChange,
}: {
  accept?: string;
  fileName: string;
  preview?: React.ReactNode;
  texts: { drag: string; browse: string; release: string };
  onChange: (file: File | null) => void;
  multiple?: boolean;
  onFilesChange?: (files: File[]) => void;
}) {
  const [isDragging, setIsDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  function handleDragOver(e: React.DragEvent) {
    e.preventDefault();
    setIsDragging(true);
  }

  function handleDragLeave(e: React.DragEvent) {
    e.preventDefault();
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragging(false);
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setIsDragging(false);
    // Disabled fieldsets block native inputs but do not suppress custom drop handlers.
    if (inputRef.current?.matches(":disabled")) return;
    if (onFilesChange) onFilesChange(Array.from(e.dataTransfer.files));
    else onChange(e.dataTransfer.files[0] ?? null);
  }

  function handleInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    if (onFilesChange) onFilesChange(Array.from(e.target.files || []));
    else onChange(e.target.files?.[0] ?? null);
    // Selection lives in React state, so removing a file must allow choosing the same pair again.
    e.target.value = "";
  }

  const hasFile = Boolean(fileName);

  return (
    <div
      className={[
        "file-drop-zone",
        isDragging && "drag-active",
        hasFile && "has-file",
      ]
        .filter(Boolean)
        .join(" ")}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={inputRef}
        type="file"
        multiple={multiple}
        accept={accept}
        onChange={handleInputChange}
      />

      {preview || <svg
        className="file-drop-zone-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
        <polyline points="17 8 12 3 7 8" />
        <line x1="12" y1="3" x2="12" y2="15" />
      </svg>}

      {hasFile ? (
        <span className="file-drop-zone-filename">{fileName}</span>
      ) : isDragging ? (
        <span className="file-drop-zone-release">{texts.release}</span>
      ) : (
        <span className="file-drop-zone-hint">
          {texts.drag}{" "}
          <span className="file-drop-zone-browse">{texts.browse}</span>
        </span>
      )}
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function coverSelectionError(file: File | null, maxBytes: number, lang: Lang) {
  if (!file) return "";
  if (!file.size) return translations[lang].emptyCover;
  if (file.size <= maxBytes) return "";
  const limit = maxBytes % 1024 ** 2 === 0 ? `${maxBytes / 1024 ** 2} MiB` : `${maxBytes} B`;
  return translations[lang].coverTooLarge(limit);
}

function defaultMasterLabel(sourceKind: SourceKind, masterType: string) {
  const baseLabel =
    masterTypes.find((item) => item.value === masterType)?.label || "Custom";
  if (sourceKind === "hls_package") return `${baseLabel} HLS`;
  return sourceKind === "master_package" ? `${baseLabel} Master` : baseLabel;
}

// ── UploadVideoForm ───────────────────────────────────────────────────────────

function DeliveryReview({ lang, projectId, disabled, release }: {
  lang: Lang; projectId?: number; disabled: boolean; release: () => void;
}) {
  const [checked, setChecked] = useState(false);
  const [archived, setArchived] = useState(false);
  const zh = lang === "zh";
  return <fieldset className="upload-review" disabled={disabled}>
    <legend>{zh ? "交付待核对" : "Review delivery"}</legend>
    <p>{zh ? "发布未完全确认。请先核对已有版本和存储副本，需要时补交缺失版本。"
      : "Publication was not fully confirmed. Check the saved versions and storage, then add any missing versions."}</p>
    <a href={projectId ? `/upload?projectId=${projectId}&edit=1` : "/upload?edit=1"} target="_blank" rel="noopener noreferrer">
      {zh ? "在新标签页核对作品 ↗" : "Check saved versions in a new tab ↗"}
    </a>
    <div className="upload-checks">
      <label><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />
        {zh ? "已核对作品和发布结果" : "I checked the project and publication status"}</label>
      <label><input type="checkbox" checked={archived} onChange={event => setArchived(event.target.checked)} />
        {zh ? "原片和需要的版本已另存，可独立恢复" : "I can recover all originals and required versions from separate copies"}</label>
    </div>
    <p>{zh ? "确认后会删除节点原片和主站交付暂存，释放上传额度。已发布的版本保持不变，不会重新发布。"
      : "Confirmation removes worker originals and delivery staging and frees the upload quota. Published versions stay unchanged."}</p>
    <button className="upload-secondary" type="button" disabled={!checked || !archived} onClick={release}>
      {zh ? "确认核对并释放暂存" : "Confirm review and release staging"}
    </button>
  </fieldset>;
}

export function UploadVideoForm({ lang = "zh", initialProjectId, initialSessionId, initialEdit, projectMode, onMode }: {
  lang?: Lang; initialProjectId?: string; initialSessionId?: string; initialEdit?: boolean;
  projectMode: VideoFormMode; onMode: (value: VideoFormMode) => void;
}) {
  const t = translations[lang];
  const author = useAuthorSession();

  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const appendProject = projectMode !== "new";
  const editing = projectMode === "edit";
  const [editorLocked, setEditorLocked] = useState(false);
  const [replacementId, setReplacementId] = useState<number>();
  const [selectedProject, setSelectedProject] = useState<UploadProject | null>(null);
  const replacement = selectedProject?.masters.find(item => item.id === replacementId);
  const [pairedSdr, setPairedSdr] = useState(false);
  const [sdrVideo, setSdrVideo] = useState<File | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const sourcesRef = useRef<File[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const linkedRead = useRef(false);
  const [session, setSession] = useState<VideoUploadSession<UploadResponse> | null>(null);
  const [resumeFiles, setResumeFiles] = useState<File[]>([]);
  const [transfer, setTransfer] = useState<UploadProgress | null>(null);
  const [storageWarning, setStorageWarning] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [sourceKind, setSourceKind] = useState<SourceKind>("embedded");
  const [link, setLink] = useState("");
  const [preview, setPreview] = useState(false);
  const linked = sourceKind === "bilibili";
  const parsedLink = linked ? parseBilibiliVideo(link) : null;
  const [targets, setTargets] = useState<StorageTarget[]>([]);
  const [target, setTarget] = useState<StorageTarget>();
  const [workers, setWorkers] = useState<VideoWorkers>(localWorkers);
  const [selectedWorker, setSelectedWorker] = useState<string>();
  const [relayWorker, setRelayWorker] = useState<string>();
  const [workerBusy, setWorkerBusy] = useState(false);
  const [inspection, setInspection] = useState<WorkerInspection>();
  const processorId = selectedWorker ?? workers.defaultId;
  const worker = workers.servers.find(item => item.id === processorId && item.enabled);
  const check = worker && inspection?.id === worker.id && inspection.check?.compatibility !== "incompatible"
    ? inspection.check : null;
  const processorAvailable = processorId === "local" || Boolean(check) ||
    (processorId === "auto" && workers.automatic && workers.servers.some(item => item.enabled));
  // The registry knows the ingress address, not whether this live process can
  // verify a delivery. Keep an explicit relay choice across credential changes.
  const supportsDirect = worker?.direct && check?.direct;
  const direct = supportsDirect && processorId !== relayWorker;
  const [targetFailed, setTargetFailed] = useState(false);
  const [targetRetry, setTargetRetry] = useState(0);
  const [masterType, setMasterType] = useState("sdr");
  const [label, setLabel] = useState("SDR");
  const [mode, setMode] = useState("copy");
  const [notes, setNotes] = useState("");
  const [published, setPublished] = useState(true);
  const [isDefault, setIsDefault] = useState(!initialProjectId);
  const [overwrite, setOverwrite] = useState(false);
  const [video, setVideo] = useState<File | null>(null);
  const [masterPackageFiles, setMasterPackageFiles] = useState<File[]>([]);
  const [cover, setCover] = useState<File | null>(null);
  const [maxCoverBytes, setMaxCoverBytes] = useState(MAX_IMAGE_BYTES);
  const coverError = coverSelectionError(cover, maxCoverBytes, lang);
  const [dolbyXmlClipName, setDolbyXmlClipName] = useState("");
  const [state, setState] = useState<UploadState>("idle");
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState("");
  const [cancelError, setCancelError] = useState("");
  const [confirmDirectCancel, setConfirmDirectCancel] = useState(false);
  const [result, setResult] = useState<UploadResponse | null>(null);
  const [sourceError, setSourceError] = useState("");
  useDroppedFiles("video", selectSourceFiles);
  const embeddedPair = sourceKind === "embedded" && Boolean(video && sdrVideo);
  const isHdr = ["hdr10", "hlg", "dolby_vision"].includes(masterType);
  // Check exactly the inputs that will be submitted, including both members
  // of an embedded pair. Covers stay on the primary and use a separate limit.
  const mediaFiles: { field: string; file: File; name: string; size: number }[] = [];
  if (sdrVideo && (embeddedPair || (sourceKind !== "embedded" && isHdr && pairedSdr))) {
    mediaFiles.push({ field: embeddedPair ? "video" : "sdrVideo", file: sdrVideo, name: sdrVideo.name, size: sdrVideo.size });
  }
  if (sourceKind === "embedded" && video) mediaFiles.push({ field: "video", file: video, name: video.name, size: video.size });
  if (sourceKind === "master_package" || sourceKind === "hls_package") {
    for (const file of masterPackageFiles) {
      mediaFiles.push({ field: "masterPackage", file, name: file.webkitRelativePath || file.name, size: file.size });
    }
  }
  const issue = check && workerJobIssue(check, {
    sourceKind, masterType, mode, uploadPath: direct ? "direct" : undefined
  }, mediaFiles, !appendProject);
  const storageTarget = target && targets.includes(target) ? target : targets[0];
  const credential = token.trim() || (author.author ? author.csrf : "");
  const actualWorker = session?.assigned || session?.fields.processingServerId;
  const recoveryWorker = actualWorker !== "local" && actualWorker !== "auto" && session?.phase !== "storing" &&
    (session?.canRetryProcessing || session?.offsetsUnavailable) ? actualWorker : undefined;
  const needsUploadSettings = sessionId ? Boolean(recoveryWorker) : (!editing && !linked) || Boolean(cover);
  const observeUploadResponse = useCallback((status: number) => {
    observeAuthorResponse(status, token);
    if (status === 401 || status === 403) denyImageLibraryAccess("video", credential);
  }, [credential, token]);

  useEffect(() => {
    setSelectedWorker(undefined);
    setInspection(undefined);
    setWorkers(localWorkers);
  }, [credential]);

  useEffect(() => {
    setTargets([]);
    setTargetFailed(false);
    if (!credential || !needsUploadSettings) return;
    const controller = new AbortController();
    // Avoid sending a request for every keystroke of a manual token.
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("/api/uploads/video-targets", {
          headers: authorHeaders(token), cache: "no-store",
          signal: withDeadline(controller.signal, 15000)
        });
        if (controller.signal.aborted) return;
        observeUploadResponse(response.status);
        if (!response.ok) throw new Error("Video storage unavailable");
        const data: { targets: unknown; maxCoverBytes?: unknown; workers?: VideoWorkers } = await response.json();
        if (!Array.isArray(data.targets) || !data.targets.length ||
            !data.targets.every((id: unknown): id is StorageTarget => typeof id === "string" && Object.hasOwn(storageNames.en, id))) {
          throw new Error("Invalid video storage configuration");
        }
        if (controller.signal.aborted) return;
        // Links and file uploads share the CMS cover limit. Older APIs only return targets.
        const limit = data.maxCoverBytes;
        setMaxCoverBytes(typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : MAX_IMAGE_BYTES);
        setWorkers(data.workers ?? localWorkers);
        setTargets(data.targets);
      } catch {
        if (!controller.signal.aborted) setTargetFailed(true);
      }
    }, token ? 300 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [credential, token, targetRetry, needsUploadSettings, observeUploadResponse]);

  // Until the user edits the slug by hand, derive it from the title, then from the source file name.
  useEffect(() => {
    if (appendProject || slugTouched) return;
    setSlug(slugify(title) || (video ? slugifyFileName(video.name) : ""));
  }, [title, video, appendProject, slugTouched]);

  useEffect(() => {
    if (!appendProject) return;
    // A credential change clears the picker. Clear draft details and any
    // replacement target from the previous author at the same time.
    if (!selectedProject) setReplacementId(undefined);
    setTitle(selectedProject?.title ?? ""); setSlug(selectedProject?.slug ?? "");
    setDescription(selectedProject?.description || ""); setTags((selectedProject?.tags || []).join(", "));
    setPublished(Boolean(selectedProject?.published)); setIsDefault(false); setCover(null);
  }, [appendProject, selectedProject]);

  useEffect(() => {
    // File selections cannot be restored after navigation; warn before losing a queued upload.
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    if (["success", "queued", "processing"].includes(state) || !(video || sdrVideo || masterPackageFiles.length)) return;
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [video, sdrVideo, masterPackageFiles.length, state]);

  useEffect(() => {
    // A review may open the editor in a second tab before a project ID
    // is known. Leave the recovery bookmark in the original tab.
    setSessionId(initialSessionId || (initialProjectId || initialEdit ? null : rememberedVideoUpload()));
    // Keep SSR inputs inert until React owns changes and the recovery bookmark has loaded.
    setHydrated(true);
    return () => { requestRef.current?.abort(); };
  }, [initialSessionId, initialProjectId, initialEdit]);

  const readLinkedSession = useEffectEvent(() => {
    if (linkedRead.current || !canAuthorize(token)) return;
    linkedRead.current = true;
    void runUpload();
  });

  useEffect(() => {
    // Read the linked task once it is restored and the author session is ready.
    if (hydrated && initialSessionId && sessionId === initialSessionId && author.author) readLinkedSession();
  }, [hydrated, initialSessionId, sessionId, author.author]);

  const copy = lang === "zh" ? {
    recover: "恢复上传 / 刷新状态", saved: "有可恢复的视频上传。输入上传令牌后读取进度。",
    pause: "暂停上传", resume: "继续上传", paused: "上传已暂停，已确认的数据保留。",
    select: "重新选择原文件", folder: "重新选择原文件夹", selected: "已选择待核对文件",
    reselect: "请选择原来的所有文件（含配对母版和封面），再继续上传。已上传部分会核对后跳过。",
    queued: "上传已完成，等待服务器处理。可以离开页面后回来查询。",
    processing: "上传已完成，正在校验、打包及处理视频。可以稍后回来查询。",
    interrupted: "主母版已保存，但后续处理被中断。请先检查已有母版，需要时为此项目补充 SDR。",
    uncertain: "发布过程被中断，结果待确认。请检查项目中已有的母版，避免重复上传。",
    verifying: "正在核对已上传数据…", retrying: "连接暂时中断，正在重试…", uploading: "正在上传…",
    restart: "重新上传", resolved: "已确认，移除此任务", forget: "移除此设备的恢复记录", forgetNote: "仅移除本机记录，服务器上的任务仍会继续；未完成文件将在保留期后清理。",
    cancel: "取消此上传", canceling: "正在确认取消请求…", cancelFailed: "取消未获确认。", canceled: "上传已取消。", storage: "浏览器无法保存恢复记录，请保留此任务 ID：",
    expires: "恢复记录至少保留至", confirmed: "已确认", speed: "速度", remaining: "预计剩余", minutes: "分钟",
    error: "连接失败。已确认的数据保留，请检查网络或令牌后恢复。", title: "上传任务",
  } : {
    recover: "Recover upload / refresh status", saved: "A video upload can be recovered. Enter your upload token to check it.",
    pause: "Pause upload", resume: "Resume upload", paused: "Upload paused. Confirmed data is retained.",
    select: "Reselect original files", folder: "Reselect original folder", selected: "Files selected for verification",
    reselect: "Reselect all original files, including paired masters and the cover. Confirmed bytes will be verified and skipped.",
    queued: "Upload received. Waiting for processing. You can return later to check it.",
    processing: "Upload received. Verifying and preparing the video. You can return later to check it.",
    interrupted: "The primary master was saved, but later processing was interrupted. Check existing masters before adding SDR.",
    uncertain: "Publication was interrupted and its result needs checking. Check existing masters before another upload.",
    verifying: "Verifying confirmed data…", retrying: "Connection interrupted. Retrying…", uploading: "Uploading…",
    restart: "Upload again", resolved: "Checked, remove this task", forget: "Remove recovery record from this device", forgetNote: "This only removes the local record. Server jobs continue; unfinished files expire after the retention period.",
    cancel: "Cancel this upload", canceling: "Confirming cancellation…", cancelFailed: "Cancellation was not confirmed.", canceled: "Upload canceled.", storage: "The browser could not save recovery information. Keep this task ID:",
    expires: "Recovery available at least until", confirmed: "Confirmed", speed: "Speed", remaining: "Estimated remaining", minutes: "min",
    error: "Connection failed. Confirmed data is retained; check your network or token, then recover.", title: "Upload task",
  };
  const busy = ["uploading", "queued", "processing", "canceling", "reviewing"].includes(state);

  function successMessage(payload: UploadResponse | null) {
    if (payload?.sourceKind === "bilibili") return t.linkDone;
    return payload?.processingInterrupted ? copy.interrupted
      : payload?.companionSdr?.status === "ready" ? t.pairedComplete
      : payload?.companionSdr?.status === "failed" ? t.pairedPartial
      : payload?.sdrDerivative?.status === "ready" ? t.dolbyComplete
      : payload?.sdrDerivative?.status === "failed" ? t.dolbyPartial : t.uploadComplete;
  }
  // Derive completed and active phase copy from the current locale, even during a language switch.
  const directSession = session?.fields.uploadPath === "direct";
  const review = session?.deliveryReview;
  const unknownProgress = session?.offsetsUnavailable && state !== "uploading";
  const processingLabels: Record<string, string> = lang === "zh" ? {
    waiting_worker: "节点忙或暂时离线，原片已保存在主站，恢复后将自动继续。", sending: "主站正在向处理服务器传送素材…", remote_processing: "处理服务器正在处理视频…",
    retrieving: "正在取回并核验播放文件…", publishing: "正在发布播放版本…",
    verifying_delivery: "主站正在验收原片、播放列表和校验报告…", storing: "正在向 OSS 交付已验证的文件…",
    ...(directSession && { waiting_worker: "节点忙或暂时离线。主站将继续同一任务，无需重传。",
      remote_processing: "节点正在处理并逐帧校验视频…", retrieving: "节点正在向主站交付原片和播放版本…" })
  } : {
    waiting_worker: "The worker is busy or offline. Your source is stored and processing will resume automatically.", sending: "Sending media to the worker…", remote_processing: "Processing on the video worker…",
    retrieving: "Retrieving and checking renditions…", publishing: "Publishing playback versions…",
    verifying_delivery: "Checking the returned originals, playlists and verification report…", storing: "Delivering verified files to OSS…",
    ...(directSession && { waiting_worker: "The worker is busy or offline. This job will resume without another upload.",
      remote_processing: "Processing and checking frames on the worker…", retrieving: "Returning originals and renditions to the primary…" })
  };
  const phaseMessage = session && (state === "queued" || state === "processing") && processingLabels[session.phase];
  const delivery = result?.verification?.delivery;
  const checkLabels = lang === "zh" ? { reference: "转换参考画面", "decoded-sha256": "解码像素与时间轴" }
    : { reference: "Converted reference", "decoded-sha256": "Decoded pixels and timing" };
  const reports = [
    { name: lang === "zh" ? "主版本" : "Primary", content: result?.verification?.content },
    { name: lang === "zh" ? "配对 SDR" : "Paired SDR", content: result?.companionSdr?.verification?.content },
    { name: lang === "zh" ? "自动生成的 SDR" : "Automatic SDR", content: result?.sdrDerivative?.verification?.content },
  ];
  const statusMessage = phaseMessage || (state === "success" ? successMessage(result)
    : state === "queued" || state === "processing" ? copy[state]
    : state === "uploading" && transfer ? copy[transfer.activity] : message);

  function acceptSession(current: VideoUploadSession<UploadResponse>) {
    setSession(current);
    if (current.deliveryReview === "released") dismissAuthorTask(`video:${current.id}`);
    if ((current.deliveryReview === "released" || (current.state === "completed" && !current.deliveryReview)) &&
        rememberedVideoUpload() === current.id) rememberVideoUpload(null);
    const total = current.files.reduce((sum, file) => sum + file.size, 0);
    setProgress(total ? Math.floor(current.files.reduce((sum, file) => sum + file.offset, 0) / total * 100) : 0);
    if (current.state === "completed") {
      const payload = current.result;
      setState("success"); setResult(payload);
      setMessage(successMessage(payload));
    } else if (current.state === "failed" || current.state === "interrupted") {
      setState("error"); setResult(current.result);
      const issue = current.result?.workerIssue;
      const reason = issue && workerMessages[lang][issue];
      setMessage(current.state === "interrupted" ? copy.uncertain : reason || current.error || copy.error);
    } else if (current.state === "canceled") { setState("paused"); setMessage(copy.canceled); }
    else if (current.state === "receiving") { setState("paused"); setMessage(copy.reselect); }
    else { setState(current.state); setMessage(copy[current.state]); }
  }

  async function runUpload(form?: FormData, action: "recover" | "resume" | "retry" | "cancel" | "review" = "recover") {
    if (!canAuthorize(token)) return;
    if (requestRef.current) {
      if (action !== "cancel" || state !== "queued") return;
      requestRef.current.abort();
    }
    const controller = new AbortController(); requestRef.current = controller;
    const credential = token.trim();
    setCancelError("");
    setConfirmDirectCancel(false);
    if (action === "review") {
      setState("reviewing");
      setMessage(lang === "zh" ? "正在记录核对结果…" : "Recording your review…");
    } else {
      setState(action === "cancel" ? "canceling" : "uploading");
      setMessage(action === "cancel" ? copy.canceling : copy.verifying);
    }
    try {
      let current: VideoUploadSession<UploadResponse>;
      if (form) {
        const manifest = await uploadManifest(form, controller.signal);
        sourcesRef.current = manifest.sources;
        const id = crypto.randomUUID();
        setSessionId(id); setStorageWarning(!rememberVideoUpload(id));
        // A stable client ID makes a lost creation response recoverable without duplicate jobs.
        for (let attempt = 0; ; attempt++) {
          try { current = await uploadRequest(id, credential, controller.signal, "PUT", "", manifest.body); break; }
          catch (error) {
            if (controller.signal.aborted) throw error;
            const retryable = isRetryableVideoUploadError(error);
            // Only a definite refusal of the initial PUT proves no session exists.
            // After a lost reply even a rejected retry can refer to an existing job.
            if (attempt === 0 && !retryable && error instanceof VideoUploadError &&
                ((error.status >= 400 && error.status < 500) || error.status === 507)) {
              if (rememberedVideoUpload() === id) rememberVideoUpload(null);
              sourcesRef.current = [];
              setSessionId(null); setStorageWarning(false);
              setState("error"); setMessage(error.message);
              return;
            }
            if (!retryable || attempt >= 4) throw error;
            setMessage(copy.retrying);
            await uploadDelay(Math.min(16_000, 1000 * 2 ** attempt), controller.signal);
          }
        }
      } else {
        if (!sessionId) return;
        if (action === "cancel") {
          try { current = await uploadRequest(sessionId, credential, controller.signal, "POST", "/cancel"); }
          catch (error) {
            // Admission may have won the race, or the response may have been
            // lost. Read the authoritative state and resume normal polling.
            controller.signal.throwIfAborted();
            current = await uploadRequest(sessionId, credential, controller.signal);
            if (current.state !== "canceled") setCancelError(error instanceof Error ? error.message : copy.error);
          }
        } else if (action === "review") {
          try {
            current = await uploadRequest(sessionId, credential, controller.signal, "POST", "/review-delivery",
              { checkedPublication: true, archivedOriginals: true });
          } catch (error) {
            // A lost reply can follow a durable decision. Read it before
            // inviting the operator to confirm the same release again.
            if (!isRetryableVideoUploadError(error)) throw error;
            current = await uploadRequest(sessionId, credential, controller.signal);
            if (current.deliveryReview === "required") throw error;
          }
        } else if (action === "retry") {
          const command = { messageId: crypto.randomUUID() };
          try {
            current = await uploadRequest(sessionId, credential, controller.signal, "POST", "/retry-processing", command);
          } catch (error) {
            if (!isRetryableVideoUploadError(error)) throw error;
            controller.signal.throwIfAborted();
            // Legacy servers do not deduplicate retry commands.
            current = session?.events ? await uploadRequest(sessionId, credential, controller.signal, "POST", "/retry-processing", command)
              : await uploadRequest(sessionId, credential, controller.signal);
          }
        } else current = await uploadRequest(sessionId, credential, controller.signal);
      }
      acceptSession(current);
      if (current.state === "receiving") {
        if (!form && action !== "resume") return;
        if (!sourcesRef.current.length) sourcesRef.current = await matchUploadFiles(current.files, resumeFiles, controller.signal);
        setState("uploading");
        current = await transferVideoUpload(current, sourcesRef.current, credential, controller.signal, value => {
          setTransfer(value); setProgress(Math.floor(value.confirmed / value.total * 100)); setMessage(copy[value.activity]);
        });
        acceptSession(current);
      }
      let failures = 0;
      while (["queued", "processing"].includes(current.state)) {
        if (failures) await uploadDelay(Math.min(1000 * 2 ** failures, 15000), controller.signal);
        try {
          current = await nextVideoStatus(current, credential, controller.signal);
          controller.signal.throwIfAborted();
          failures = 0; acceptSession(current);
        } catch (error) {
          if (controller.signal.aborted || ++failures >= 5 || (error as { status?: number }).status === 401) throw error;
          setMessage(copy.retrying);
        }
      }
    } catch (error) {
      // A cancellation takes ownership of the session from the old poll.
      if (requestRef.current !== controller) return;
      if (controller.signal.aborted) { setState("paused"); setMessage(copy.paused); }
      else {
        // A mismatching selection must be replaceable on the next resume attempt.
        if ([400, 422].includes((error as { status?: number }).status || 0)) {
          sourcesRef.current = []; setResumeFiles([]);
        }
        setState("error");
        const detail = error instanceof Error ? error.message : "";
        setMessage([400, 422].includes((error as { status?: number }).status || 0) ? detail : `${copy.error} ${detail}`);
      }
    } finally { if (requestRef.current === controller) requestRef.current = null; }
  }

  const ended = session?.state === "failed" || session?.state === "interrupted";
  const forgetLabel = !review && ended ? (session?.state === "failed" ? copy.restart : copy.resolved) : copy.forget;
  const canCancelUpload = state === "queued" || (!busy && (session?.state === "receiving" ||
    session?.canRetryProcessing || session?.state === "queued"));
  const confirmingRemoval = canCancelUpload && directSession && confirmDirectCancel;

  function forgetUpload() {
    // This removes a device bookmark only; it must not delete sources or cancel a remote job.
    if (rememberedVideoUpload() === sessionId) rememberVideoUpload(null);
    if (ended && sessionId && !review) dismissAuthorTask(`video:${sessionId}`);
    if (initialSessionId) window.history.replaceState(null, "", "/upload");
    setSessionId(null); setSession(null); sourcesRef.current = [];
    setResumeFiles([]); setTransfer(null); setState("idle"); setMessage(""); setResult(null); setProgress(0);
  }

  const selectedSourceMode =
    sourceKind !== "embedded"
      ? t.sourceModes.find((item) => item.value === sourceKind) ||
        t.sourceModes[1]
      : null;
  const hasFile = sourceKind === "embedded" ? Boolean(video) : masterPackageFiles.length > 0;
  const sourceReady = linked ? Boolean(parsedLink && label.trim()) : Boolean(hasFile && storageTarget && processorAvailable && !workerBusy && !issue);
  // A link needs no storage target. Use the default cover limit if settings are unavailable.
  const checkingCoverLimit = cover && !targets.length && !targetFailed;
  const slugInvalid = Boolean(slug.trim() && !SLUG_PATTERN.test(slug.trim()));
  const generateSlug = () => {
    setSlug(slugify(title) || (video ? slugifyFileName(video.name) : "") || timestampSlug());
    setSlugTouched(true);
  };
  const canSubmit = Boolean(
    !editing && (replacementId === undefined || replacement) &&
      canAuthorize(token, "upload", author) &&
      title.trim() &&
      slug.trim() &&
      !slugInvalid &&
      sourceReady &&
      !sourceError &&
      !coverError && !checkingCoverLimit &&
      (!appendProject || selectedProject) &&
      (!pairedSdr || !isHdr || sdrVideo) &&
      !sessionId && state !== "uploading" && state !== "success"
  );

  const dropTexts = {
    drag: t.dropDrag,
    browse: t.dropBrowse,
    release: t.dropRelease,
  };

  function switchProjectMode(next: VideoFormMode) {
    onMode(next);
    setState("idle"); setMessage(""); setResult(null); setProgress(0);
    setReplacementId(undefined); setOverwrite(false); setIsDefault(next === "new");
    setCover(null);
    if (editing || next === "edit" || replacement) {
      setLink(""); setNotes(""); setVideo(null); updateSourceKind("embedded", true);
    }
    if (next === "new") {
      setSelectedProject(null); setTitle(""); setSlug(""); setSlugTouched(false);
      setDescription(""); setTags(""); setPublished(true);
    }
  }

  function updateSourceKind(value: SourceKind, reset = false) {
    setSourceKind(value);
    setPreview(false);
    setProgress(0);
    setMessage("");
    setResult(null);
    setPairedSdr(false); setSdrVideo(null); setSourceError("");
    if (!reset && replacement && value !== "bilibili") {
      setVideo(null); setMasterPackageFiles([]);
      setMasterType(replacement.type); setLabel(replacement.label); setMode("copy");
      return;
    }
    if (value === "bilibili") {
      setVideo(null);
      setMasterPackageFiles([]);
      setMasterType("custom");
      setLabel(t.linkDefault);
      setOverwrite(false);
      return;
    }
    if (value === "embedded") {
      setMasterPackageFiles([]);
      setMasterType("sdr");
      setLabel(defaultMasterLabel(value, "sdr"));
      setMode("copy");
      return;
    }

    setVideo(null);
    const nextMasterType = value === "hls_package" ? "hdr10" : "dolby_vision";
    setMasterType(nextMasterType);
    setLabel(defaultMasterLabel(value, nextMasterType));
    setMode("copy");
  }

  function updateMasterType(value: string) {
    setMasterType(value);
    setLabel(defaultMasterLabel(sourceKind, value));
    setMode("copy");
    if (!["hdr10", "hlg", "dolby_vision"].includes(value)) { setPairedSdr(false); setSdrVideo(null); }
  }

  function selectSourceFiles(files: File[]) {
    if (replacement && files.length > 1) { setSourceError(t.single); return; }
    if (files.length > 2) { setSourceError(t.tooMany); return; }
    setSourceError("");
    setVideo(files[0] || null); setSdrVideo(files[1] || null);
    setPairedSdr(files.length === 2);
    if (files.length === 2) { setMode("copy"); setLabel("HDR"); }
    else setLabel(replacement?.label ?? defaultMasterLabel(sourceKind, masterType));
  }

  async function saveLink(form: FormData) {
    const controller = new AbortController();
    requestRef.current = controller;
    setMessage(t.linkSaving);
    try {
      const response = await fetch("/api/uploads/video-links", {
        method: "POST", headers: authorHeaders(token), body: form, signal: withDeadline(controller.signal, 120000)
      });
      observeUploadResponse(response.status);
      const payload: UploadResponse & { project?: UploadProject } = await response.json();
      if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
      if (!payload.project?.id || payload.project.slug !== slug.trim() || (selectedProject && selectedProject.id !== payload.project.id) ||
          payload.sourceKind !== "bilibili" || !payload.master?.id || payload.master.project_id !== payload.project.id ||
          payload.master.processing_mode !== "bilibili" || payload.master.file_url !== parsedLink?.url ||
          !payload.project.masters?.some(item => item.id === payload.master?.id && item.playable && item.url === parsedLink?.url)) {
        throw new Error(t.unconfirmed);
      }
      if (cover) window.dispatchEvent(new Event(IMAGE_LIBRARY_UPDATED));
      if (selectedProject) setSelectedProject(payload.project);
      setResult(payload);
      setProgress(100);
      setState("success");
    } catch (error) {
      if (controller.signal.aborted) return;
      setState("error");
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      requestRef.current = null;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || requestRef.current) return;

    setState("uploading");
    setProgress(0);
    setMessage(t.uploadingMessage);
    setResult(null);

    const form = new FormData();
    if (appendProject && selectedProject) form.append("projectId", String(selectedProject.id));
    if (cover) form.append("cover", cover);
    form.append("title", title.trim());
    form.append("slug", slug.trim());
    form.append("description", description.trim());
    form.append("tags", tags.trim());
    form.append("label", label.trim() || defaultMasterLabel(sourceKind, masterType));
    form.append("notes", notes.trim());
    form.append("published", String(published));
    if (replacement) form.append("replaceMasterId", String(replacement.id));
    else form.append("isDefault", String(isDefault));
    if (parsedLink) {
      form.append("url", parsedLink.url);
      void saveLink(form);
      return;
    }
    form.append("storageTargetId", storageTarget);
    // Only the ID is resumable. Neither the worker address nor its credentials belong in the upload journal.
    if (workers.configured || workers.servers.length) form.append("processingServerId", processorId);
    if (direct) form.append("uploadPath", "direct");
    form.append("sourceKind", sourceKind);
    for (const item of mediaFiles) form.append(item.field, item.file, item.name);

    form.append("dolbyXmlClipName", dolbyXmlClipName.trim());
    form.append("masterType", masterType);
    form.append("mode", mode);
    form.append("overwrite", String(overwrite));

    void runUpload(form);
  }

  const projectHref = result?.project?.slug && result.project.published !== false && result.project.published !== 0
    ? `/videos/${result.project.slug}`
    : null;
  const packageSummary =
    masterPackageFiles.length > 0
      ? t.filesSelected(masterPackageFiles.length)
      : sourceKind === "hls_package"
        ? t.hlsSelectFolder
        : t.dvSelectFolder;

  const coverInput = <ImageLibraryProvider scope="video" token={token} lang={lang}>
    <div className="upload-cover">
      <label>
        {t.coverImage}
        <FileDropZone
          accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
          fileName={cover?.name || ""}
          preview={cover && !coverError && <CoverPreview file={cover} lang={lang} />}
          texts={dropTexts}
          onChange={setCover}
        />
      </label>
      {cover && <div className="upload-source-file">
        {coverError ? <span className="slug-error" role="alert">{coverError}</span>
          : <ImageLibraryStatus file={cover} maxBytes={maxCoverBytes} />}
        <button type="button" onClick={() => setCover(null)}>{t.removeCover}</button>
      </div>}
    </div>
    <RemoteImageGallery />
  </ImageLibraryProvider>;

  const fileAction = replacement ? t.replace : t.uploadVideo;
  const submitLabel = linked ? t.linkSave : fileAction;

  return <>
    <form className={editing && !sessionId ? "upload-form video-edit-target" : "upload-form"} noValidate onSubmit={submit}>
      {/* ── Access ── */}
      <section className="upload-panel">
        <h2>{t.access}</h2>
        <AuthorCredential token={token}><div className="upload-grid">
          <div className="upload-wide upload-token-field">
            <label htmlFor="upload-token">{t.uploadToken}</label>
            <div className="token-field">
              <input
                id="upload-token"
                type={showToken ? "text" : "password"}
                value={token}
                onChange={(event) => setToken(event.target.value)}
                autoComplete="off"
                disabled={!hydrated}
                placeholder={lang === "zh" ? "粘贴上传令牌" : "Paste the upload token"}
                required={!author.author}
              />
              <button className="token-field-toggle" type="button" disabled={!hydrated}
                aria-pressed={showToken}
                aria-label={lang === "zh" ? (showToken ? "隐藏令牌" : "显示令牌") : (showToken ? "Hide token" : "Show token")}
                onClick={() => setShowToken(value => !value)}>
                {lang === "zh" ? (showToken ? "隐藏" : "显示") : (showToken ? "Hide" : "Show")}
              </button>
            </div>
          </div>
        </div></AuthorCredential>
      </section>

      {sessionId ? <section className="upload-panel upload-recovery" aria-labelledby="upload-task-heading">
        <h2 id="upload-task-heading">{copy.title}</h2>
        <p className="field-note">{session ? session.fields.title || session.fields.projectId : copy.saved}</p>
        {session?.fields.storageTargetId ? <p className="field-note">{t.storageTarget} · {storageNames[lang][session.fields.storageTargetId as StorageTarget]}</p> : null}
        {session?.fields.processingServerId && session.fields.processingServerId !== "local" && <p className="field-note">
          {lang === "zh" ? "视频处理服务器" : "Video processing server"} · {actualWorker === "auto"
            ? (lang === "zh" ? "自动分配" : "Automatic") : workers.servers.find(item => item.id === actualWorker)?.name || actualWorker}
          {directSession && (lang === "zh" ? " · 节点直收" : " · Direct upload")}
        </p>}
        {recoveryWorker && !busy && targets.length > 0 && <VideoWorkerPicker token={token} lang={lang} workers={workers}
          selected={recoveryWorker} onSettings={setWorkers} onBusy={setWorkerBusy} />}
        {recoveryWorker && targetFailed && <button type="button" onClick={() => setTargetRetry(count => count + 1)}>{t.retry}</button>}
        <code>{sessionId}</code>
        {cancelError && state !== "success" && session?.state !== "canceled" ? <p role="alert">{copy.cancelFailed} {cancelError}</p> : null}
        {storageWarning ? <p role="alert">{copy.storage} {sessionId}</p> : null}
        {session ? <>
          <p className="field-note">{copy.expires}: {new Date(session.expiresAt).toLocaleString(lang === "zh" ? "zh-CN" : "en-US")}</p>
          <ul className="upload-file-status">{session.files.map((file, index) => <li key={index}>
            <span>{file.name}</span><span>{unknownProgress && file.field !== "cover" ? "—" : `${Math.floor(file.offset / file.size * 100)}%`}</span>
          </li>)}</ul>
        </> : null}
        {unknownProgress ? <p role="status">{lang === "zh"
          ? "暂时无法读取节点进度。检查连接后继续，浏览器会先核对已上传的分块。"
          : "Worker progress unavailable. Check the connection and resume to verify the stored chunks."}</p> : <>
          <div className="upload-progress" role="progressbar" aria-label={copy.confirmed}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
            <span style={{ width: `${progress}%` }} />
          </div>
          <p className="field-note upload-transfer-details">{copy.confirmed}: {progress}%
            {state === "uploading" && transfer?.bytesPerSecond ? <> · {copy.speed}: {(transfer.bytesPerSecond / 1024).toFixed(0)} KiB/s
              · {copy.remaining}: {Math.ceil((transfer.total - transfer.confirmed) / transfer.bytesPerSecond / 60)} {copy.minutes}</> : null}
          </p>
        </>}
        {session && <VideoTaskActivity session={session} lang={lang} />}
        {session?.state === "canceled" && session.relayReleasePending && <p className="field-note">
          {lang === "zh" ? "主站已取消任务，正在等待节点释放中转文件。可稍后刷新状态。"
            : "Canceled on the primary. Worker cleanup is pending. Refresh later to check."}
        </p>}
        {session?.state === "receiving" && !busy && !sourcesRef.current.length ? <>
          <p className="field-note">{copy.reselect}</p>
          <label>{copy.select}<input type="file" multiple onChange={event => setResumeFiles(files => [...files, ...Array.from(event.target.files || [])])} /></label>
          <label>{copy.folder}<input type="file" multiple {...({ webkitdirectory: "", directory: "" } as DirectoryInputProps)}
            onChange={event => setResumeFiles(files => [...files, ...Array.from(event.target.files || [])])} /></label>
          <p className="field-note">{copy.selected}: {resumeFiles.length}</p>
        </> : null}
        {review === "required" && <DeliveryReview key={sessionId} lang={lang} projectId={session?.result?.project?.id}
          disabled={busy || !canAuthorize(token)} release={() => void runUpload(undefined, "review")} />}
        {review === "releasing" && <p role="status">{lang === "zh"
          ? "已保存核对结果。主站会自动重试清理，节点确认后释放额度。"
          : "Review saved. Cleanup retries automatically until the worker confirms release."}</p>}
        {review === "released" && <p role="status">{lang === "zh"
          ? "已完成核对并释放暂存。下方保留当时的发布结果。"
          : "Review complete. Staging released. The original publication result is shown below."}</p>}
        <div className="upload-actions">
          {state === "uploading" ? <button type="button" onClick={() => requestRef.current?.abort()}>{copy.pause}</button> : null}
          {!busy && session?.canRetryProcessing ? <button type="button" disabled={workerBusy || !canAuthorize(token)}
            onClick={() => void runUpload(undefined, "retry")}>{session.phase === "storing"
              ? (lang === "zh" ? "重试 OSS 交付" : "Retry OSS delivery")
              : (lang === "zh" ? "重试远程处理（无需重新上传）" : "Retry processing without uploading again")}</button> : null}
          {!busy && (review === "releasing" || (!review && state !== "success" && !session?.canRetryProcessing)) ? <button type="button" disabled={!canAuthorize(token)}
            onClick={() => void runUpload(undefined, session?.state === "receiving" ? "resume" : "recover")}>{session?.state === "receiving" ? copy.resume : copy.recover}</button> : null}
          {canCancelUpload && !confirmingRemoval && <button className="upload-secondary" type="button" disabled={!canAuthorize(token)}
            onClick={() => directSession ? setConfirmDirectCancel(true) : void runUpload(undefined, "cancel")}>{copy.cancel}</button>}
          {confirmingRemoval && <>
            <button type="button" disabled={!canAuthorize(token)} onClick={() => void runUpload(undefined, "cancel")}>
              {lang === "zh" ? "确认取消并清理节点原片" : "Confirm cancellation and remove worker originals"}
            </button>
            <button className="upload-secondary" type="button" onClick={() => setConfirmDirectCancel(false)}>
              {lang === "zh" ? "保留任务" : "Keep job"}
            </button>
          </>}
          {!busy && !session?.canRetryProcessing ? <button className={session?.state === "failed" ? undefined : "upload-secondary"} type="button" onClick={forgetUpload}>
            {forgetLabel}</button> : null}
        </div>
        {confirmingRemoval && <p role="alert">
          {lang === "zh" ? "节点可能保存着唯一的服务器端原片。请确认本地仍有副本，取消后无法续传。" :
            "The worker may hold the only server copy. Keep your local originals. Cancellation ends recovery."}
        </p>}
        {!busy && !ended && !review && <p className="field-note">{directSession && session?.state === "receiving"
          ? (lang === "zh" ? "移除本机记录不会清理节点原片。请保留任务 ID，或明确取消上传。" :
            "Removing the local record leaves files on the worker. Keep the task ID or cancel explicitly.")
          : copy.forgetNote}</p>}
      </section> : null}
      <fieldset className="upload-form upload-fields" disabled={!hydrated || busy || editorLocked || Boolean(sessionId)} hidden={Boolean(sessionId)}>
      <section className="upload-panel">
        <h2>{t.target}</h2>
        <div className="upload-checks">
          <label><input type="radio" name="projectTarget" checked={!appendProject}
            onChange={() => switchProjectMode("new")} />{t.newProject}</label>
          <label><input type="radio" name="projectTarget" checked={projectMode === "append"}
            onChange={() => switchProjectMode("append")} />{t.existingProject}</label>
          <label><input type="radio" name="projectTarget" checked={editing}
            onChange={() => switchProjectMode("edit")} />{t.edit}</label>
        </div>
        {appendProject ? <div hidden={Boolean(replacement)}>
          {!editing && <p className="field-note">{t.existingNote}</p>}
          <VideoProjectPicker token={token} lang={lang} initialProjectId={initialProjectId} editing={editing}
            selected={selectedProject} onSelect={setSelectedProject} />
        </div> : null}
        {replacement && <div className="upload-source-file">
          <strong>{replacement.label} · {replacement.type.toUpperCase()}</strong>
          <button type="button" onClick={() => switchProjectMode("edit")}>{t.cancelReplace}</button>
          <p className="field-note upload-wide">{t.replacing}</p>
        </div>}
      </section>

      {!editing && <>
      {/* ── Source ── */}
      <section className="upload-panel">
        <h2>{t.source}</h2>
        <div
          className="upload-source-grid"
          role="radiogroup"
          aria-label={t.videoSourceType}
        >
          {t.sourceModes.filter(item => !replacement || item.value !== "bilibili").map(item => (
            <label
              className={
                item.value === sourceKind ? "source-mode active" : "source-mode"
              }
              key={item.value}
            >
              <input
                type="radio"
                name="sourceKind"
                value={item.value}
                checked={item.value === sourceKind}
                onChange={() => updateSourceKind(item.value)}
              />
              <span>{item.title}</span>
              <small>{item.detail}</small>
            </label>
          ))}
        </div>

        {!linked ? <div className="upload-grid">
          <label className="upload-wide">{t.storageTarget}
            <select value={storageTarget ?? ""} disabled={!targets.length}
              onChange={event => setTarget(event.target.value as StorageTarget)}>
              {!targets.length ? <option value="">{!credential ? t.targetAuth : targetFailed ? t.targetFailed : t.targetLoading}</option> : null}
              {targets.map(id => <option key={id} value={id}>{storageNames[lang][id]}</option>)}
            </select>
          </label>
          {targetFailed ? <button type="button" onClick={() => setTargetRetry(count => count + 1)}>{t.retry}</button> : null}
        </div> : null}
        {!linked && targets.length > 0 && !sessionId && <VideoWorkerPicker token={token} lang={lang} workers={workers}
          selected={processorId} onSelect={id => {
            // Token rotation reselects the same ID. Keep the author's route.
            if (id !== processorId) {
              setRelayWorker(undefined);
              setInspection(undefined);
            }
            setSelectedWorker(id);
          }}
          onSettings={setWorkers} onBusy={setWorkerBusy} onCheck={setInspection} />}
        {!linked && !sessionId && check && <>
          {worker?.direct && !supportsDirect && !issue && <p className="field-note">{lang === "zh"
            ? "节点未确认支持直收及内容校验，本次由主服务器中转。"
            : "Verified direct upload is unavailable. The primary will relay the files."}</p>}
          {issue ? <p className="slug-error" role="alert">{workerMessages[lang][issue]}</p>
            : !check.features.multiAudio && sourceKind === "embedded" && <p className="field-note">{lang === "zh"
              ? "主站将在中转前核对音轨。多音轨素材请先升级节点。"
              : "The primary will check audio tracks before forwarding. Update the worker for multi-track files."}</p>}
        </>}
        {!linked && !sessionId && supportsDirect && <div className="upload-grid">
          <label className="upload-wide">{lang === "zh" ? "素材上传路径" : "Media upload route"}
            <select aria-label={lang === "zh" ? "素材上传路径" : "Media upload route"} value={direct ? "direct" : "relay"}
              onChange={event => setRelayWorker(event.target.value === "relay" ? processorId : undefined)}>
              <option value="direct">{lang === "zh" ? "节点直收" : "Direct to worker"}</option>
              <option value="relay">{lang === "zh" ? "主服务器中转" : "Relay through primary"}</option>
            </select>
          </label>
          <p className="upload-wide field-note">{direct
            ? (lang === "zh" ? "原片直传节点，节点完成处理和内容校验后回传原片与成片。封面、存储和发布由主站负责。" :
              "Upload originals to the worker for processing and content checks. The primary receives the originals and renditions, manages covers, stores and publishes.")
            : (lang === "zh" ? "主站接收原片，再发送至节点处理。适用于浏览器无法直连节点时。" :
              "The primary receives and forwards the files. Use this when your browser cannot reach the worker.")}</p>
        </div>}
        <div className="upload-assets-grid">
          {linked ? (
            <div className={appendProject ? "upload-wide" : undefined}>
              <label>{t.link}
                <input value={link} inputMode="url" autoComplete="off" spellCheck={false}
                  placeholder="https://www.bilibili.com/video/BV…"
                  onChange={event => { setLink(event.target.value); setPreview(false); }} />
              </label>
              {link && !parsedLink ? <p className="slug-error" role="alert">{t.linkInvalid}</p> : null}
              {parsedLink ? <div className="upload-source-file">
                <p className="field-note">{t.linkReady} · {parsedLink.bvid}</p>
                <button type="button" aria-expanded={preview} onClick={() => setPreview(value => !value)}>
                  {preview ? t.closePreview : t.preview}
                </button>
              </div> : null}
            </div>
          ) : sourceKind === "embedded" ? (
            <div className={appendProject ? "upload-wide" : undefined}>
            <label>
              {t.sourceVideo}
              <FileDropZone
                accept="video/*,.mov,.mkv,.mp4,.m4v"
                multiple={!replacement}
                fileName={embeddedPair ? t.selectedPair : video?.name || ""}
                texts={dropTexts}
                onChange={setVideo}
                onFilesChange={selectSourceFiles}
              />
            </label>
            {!replacement && <p className="field-note">{t.sourcePairNote}</p>}
            {sourceError ? <p role="alert">{sourceError}</p> : null}
            {[video, sdrVideo].filter((file): file is File => Boolean(file)).map((file, index, files) =>
              <div className="upload-source-file" key={`${index}-${file.name}`}>
                <span>{file.name} · {(file.size / 1024 / 1024).toFixed(2)} MiB</span>
                <button type="button" aria-label={`${t.removeSource} ${file.name}`}
                  onClick={() => selectSourceFiles(files.filter((_, position) => position !== index))}>{t.removeSource}</button>
              </div>)}
            </div>
          ) : (
            <>
              <label className="upload-wide">
                {sourceKind === "hls_package"
                  ? t.completeHlsFolder
                  : t.completeMasterFolder}
                <input
                  type="file"
                  multiple
                  {...({ webkitdirectory: "", directory: "" } as DirectoryInputProps)}
                  onChange={(event) =>
                    setMasterPackageFiles(
                      Array.from(event.target.files || [])
                    )
                  }
                  required
                />
              </label>
              {sourceKind === "master_package" ? (
                <label className="upload-wide">
                  {t.xmlClipName}
                  <input
                    value={dolbyXmlClipName}
                    onChange={(event) =>
                      setDolbyXmlClipName(event.target.value)
                    }
                    placeholder={t.xmlClipNamePlaceholder}
                  />
                </label>
              ) : null}
            </>
          )}

          {!appendProject && !sessionId ? coverInput : null}

          {preview && parsedLink ? <iframe className="upload-wide video-embed" src={parsedLink.embedUrl}
            title={t.preview} allowFullScreen /> : null}
          {!linked && selectedSourceMode ? (
            <div className={`upload-source-note${appendProject ? " upload-wide" : ""}`}>
              <strong>{selectedSourceMode.title}</strong>
              <span>{packageSummary}</span>
            </div>
          ) : null}
        </div>
        {/* Keep the optional SDR controls together instead of distributing them across the field grid. */}
        {!replacement && isHdr && sourceKind !== "embedded" ? (
          <div className="upload-companion">
            <div className="upload-checks">
              <label>
                <input
                  type="checkbox"
                  checked={pairedSdr}
                  aria-controls="paired-sdr-fields"
                  aria-describedby="paired-sdr-note"
                  onChange={event => {
                    setPairedSdr(event.target.checked);
                    if (!event.target.checked) setSdrVideo(null);
                  }}
                />
                {t.pairedSdr}
              </label>
            </div>
            <p id="paired-sdr-note" className="field-note">{t.pairedNote}</p>
            <div id="paired-sdr-fields" hidden={!pairedSdr}>
              {pairedSdr ? <>
                <label>
                  {t.pairedFile}
                  <input
                    type="file"
                    accept="video/mp4,video/quicktime,.mp4,.mov,.m4v"
                    onChange={event => setSdrVideo(event.target.files?.[0] || null)}
                  />
                </label>
                {sdrVideo ? <p className="field-note upload-companion-file">
                  {sdrVideo.name} · {(sdrVideo.size / 1024 / 1024).toFixed(1)} MiB
                </p> : null}
              </> : null}
            </div>
          </div>
        ) : null}

      </section>

      {/* ── Metadata ── */}
      {!replacement && <section className="upload-panel">
        <h2>{t.metadata}</h2>
        <div className="upload-grid">
          <label>
            {t.titleLabel}
            <input
              value={title}
              readOnly={appendProject}
              onChange={(event) => setTitle(event.target.value)}
              required
            />
          </label>
          <div className="slug-field upload-wide">
            <label htmlFor="video-slug">{t.slug}</label>
            <div className="slug-input">
              <input
                id="video-slug"
                value={slug}
                readOnly={appendProject}
                onChange={(event) => {
                  setSlug(sanitizeSlugInput(event.target.value));
                  setSlugTouched(true);
                }}
                onBlur={() => setSlug((value) => value.replace(/-+$/, ""))}
                maxLength={SLUG_MAX_LENGTH}
                pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={slugInvalid}
                aria-describedby={slugInvalid ? "video-slug-error video-slug-rules" : "video-slug-rules"}
                placeholder="black-hole-dolby-vision"
                required
              />
              {appendProject ? null : (
                <button type="button" onClick={generateSlug} aria-label={t.slugGenerateLabel}>
                  {t.slugGenerate}
                </button>
              )}
            </div>
            <p className="slug-preview">
              {t.slugAddress} <code>/videos/<strong>{slug || "…"}</strong></code>
            </p>
            {slugInvalid ? <p className="slug-error" id="video-slug-error" role="alert">{t.invalidSlug}</p> : null}
            {appendProject ? null : (
              <div className="slug-rules" id="video-slug-rules">
                <p>{t.slugRulesTitle}</p>
                <ul>{t.slugRules.map((rule) => <li key={rule}>{rule}</li>)}</ul>
                <p className="slug-example">{t.slugExample}</p>
              </div>
            )}
          </div>
          <label>
            {t.tags}
            <input
              value={tags}
              readOnly={appendProject}
              onChange={(event) => setTags(event.target.value)}
              placeholder={t.tagsPlaceholder}
            />
          </label>
          <label className="upload-wide">
            {t.description}
            <textarea
              value={description}
              readOnly={appendProject}
              style={{ resize: "none" }}
              onChange={(event) => setDescription(event.target.value)}
              rows={4}
            />
          </label>
        </div>
      </section>}

      {/* ── Master ── */}
      <section className="upload-panel">
        <h2>{linked ? t.version : t.master}</h2>
        <div className="upload-grid">
          {!linked ? <label>
            {t.masterType}
            {embeddedPair ? <p className="field-note">{t.autoHdrType}</p> : <select
              value={masterType}
              disabled={Boolean(replacement)}
              onChange={(event) => updateMasterType(event.target.value)}
            >
              {masterTypes.map((type) => (
                <option key={type.value} value={type.value}>
                  {type.label}
                </option>
              ))}
            </select>}
          </label> : null}
          <label className={linked ? "upload-wide" : undefined}>
            {linked ? t.versionName : t.labelField}
            <input
              value={label}
              maxLength={255}
              readOnly={Boolean(replacement)}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          {!linked ? <label>
            {t.hlsMode}
            <select
              value={mode}
              onChange={(event) => setMode(event.target.value)}
              disabled={embeddedPair || (masterType !== "sdr" && masterType !== "custom")}
            >
              <option value="copy">{t.copySourceStream}</option>
              <option value="transcode">{t.transcodeSdr}</option>
            </select>
          </label> : null}
          {!linked && mode === "copy" && sourceKind !== "hls_package" && (!isHdr || embeddedPair) ? (
            <p className="field-note upload-wide">{t.copyCompatibility}</p>
          ) : null}
          {!replacement && <label className="upload-wide">
            {t.notes}
            <textarea
              value={notes}
              style={{ resize: "none" }}
              onChange={(event) => setNotes(event.target.value)}
              rows={4}
            />
          </label>}
        </div>

        {!replacement && <div className="upload-checks">
          <label>
            <input
              type="checkbox"
              checked={published}
              disabled={appendProject}
              onChange={(event) => setPublished(event.target.checked)}
            />
            {t.published}
          </label>
          <label>
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(event) => setIsDefault(event.target.checked)}
            />
            {linked ? t.defaultVersion : isHdr && !appendProject && !pairedSdr ? t.defaultSdrMaster : t.defaultMaster}
          </label>
          {!linked ? <label>
            <input
              type="checkbox"
              checked={overwrite}
              onChange={(event) => setOverwrite(event.target.checked)}
            />
            {t.overwriteHls}
          </label> : null}
        </div>}
      </section>

      {/* ── Actions ── */}
      {isHdr && !pairedSdr && !embeddedPair ? <p className="field-note">{t.automaticSdr}</p> : null}
      <div className="upload-actions">
        <button type="submit" disabled={!canSubmit}>
          {state === "uploading" && !linked ? t.uploading : submitLabel}
        </button>
        <div className="upload-progress" aria-live="polite">
          <span style={{ width: `${progress}%` }} />
        </div>
      </div>
      </>}
      </fieldset>

      {/* ── Status / Result ── */}
      {statusMessage ? (
        <div
          className={
            state === "error" || result?.processingInterrupted || result?.sdrDerivative?.status === "failed" || result?.companionSdr?.status === "failed"
              ? "upload-status error" : "upload-status"
          }
          role="status"
        >
          {/* Drawn once, only when upload and processing both finished without a partial failure. */}
          {state === "success" && !result?.processingInterrupted && result?.sdrDerivative?.status !== "failed" && result?.companionSdr?.status !== "failed" ? (
            <p className="upload-status-done">
              <svg className="upload-done-mark" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="10" pathLength={1} />
                <path d="m7.5 12.5 3 3 6-6.5" pathLength={1} />
              </svg>
              <span>{statusMessage}</span>
            </p>
          ) : <p>{statusMessage}</p>}
          {delivery && <details className="upload-delivery">
            <summary>{lang === "zh" ? "主站已验收节点交付包" : "Worker delivery verified by primary"}</summary>
            <p>{lang === "zh"
              ? `已核对 ${delivery.originals} 个原始文件、${delivery.outputs} 个输出文件，共 ${(delivery.bytes / 1024 ** 2).toFixed(2)} MiB。`
              : `Checked ${delivery.originals} source files and ${delivery.outputs} output files, ${(delivery.bytes / 1024 ** 2).toFixed(2)} MiB total.`}</p>
            {delivery.reusedBytes > 0 && <p>{lang === "zh" ? "相同内容免重复回传" : "Duplicate transfer avoided"} · {(delivery.reusedBytes / 1024 ** 2).toFixed(2)} MiB</p>}
            {reports.map(report => report.content && <div key={report.name}>
              <strong>{report.name}</strong>
              {report.content.video.map((check, i) => <p key={i}>
                {checkLabels[check.method]}
                <span>{check.frames} {lang === "zh" ? "帧" : "frames"}</span>
              </p>)}
              {report.content.audio.length > 0 && <p>{lang === "zh" ? "音频内容检查" : "Audio checks"}
                <span>{report.content.audio.length} {lang === "zh" ? "项" : ""}</span>
              </p>}
            </div>)}
            <code>{lang === "zh" ? "文件清单" : "File manifest"} SHA-256 · {delivery.manifestSha256}</code>
          </details>}
          {result?.sourceFormat ? <VideoFormatInfo source={result.sourceFormat} lang={lang}
            playback={state === "success" ? ({ hdr10: "HDR10", sdr: "SDR", hlg: "HLG", dolby_vision: "Dolby Vision" } as Record<string, string>)[result.master?.type || ""] || result.colorContract?.hlsVideoRange : null} /> : null}
          {/* Name the actual delivery format even when the uploaded archive contains Dolby metadata. */}
          {result?.verification?.conversion?.intent === "imf_rgb_to_hdr10" ? <p>{t.imfConverted}</p> : null}
          {result?.companionSdr?.error ? <p>{result.companionSdr.error}</p> : null}
          {result?.project?.id ? <p><a href={`/upload?projectId=${result.project.id}&edit=1`}>{t.editLink}</a></p> : null}
          {result?.project?.id ? <p><a href={`/upload?projectId=${result.project.id}`}>
            {result.companionSdr?.status === "failed" || result.sdrDerivative?.status === "failed" ? t.addSdr : t.addMaster}
          </a></p> : null}
          {result?.sdrDerivative?.error ? <p>{result.sdrDerivative.error}</p> : null}
          {result?.sdrDerivative?.hlsUrl ? <code>{result.sdrDerivative.hlsUrl}</code> : null}
          {result?.masterPackage ? (
            <code>
              package={result.masterPackage.fileCount} files, sidecars=
              {result.masterPackage.sidecarCount}, source=
              {result.masterPackage.sourceFile}
            </code>
          ) : null}
          {result?.hlsUrl ? <code>{result.hlsUrl}</code> : null}
          {result?.colorContract ? (
            <code>
              gamut={result.colorContract.displayGamutLabel || "N/A"},
              primaries={result.colorContract.colorPrimaries || "N/A"},
              transfer={result.colorContract.colorTransfer || "N/A"},
              video-range={result.colorContract.hlsVideoRange || "N/A"}
            </code>
          ) : null}
          {result?.verification?.status ? (
            <code>
              verification={result.verification.status}
              {result.verification.verifiedAt
                ? ` at ${result.verification.verifiedAt}`
                : ""}
            </code>
          ) : null}
          {projectHref ? (
            <a href={projectHref}>{t.openVideoPage}</a>
          ) : null}
        </div>
      ) : null}
    </form>
    {editing && selectedProject && !sessionId && <VideoProjectEditor key={selectedProject.id}
      project={selectedProject} token={token} lang={lang} cover={cover} coverInput={coverInput}
      coverBlocked={Boolean(coverError || checkingCoverLimit)} onClearCover={() => setCover(null)}
      onSaved={setSelectedProject} onLock={setEditorLocked} onResponse={observeUploadResponse}
      onAdd={isLink => {
        switchProjectMode("append");
        if (isLink) updateSourceKind("bilibili");
        setIsDefault(!selectedProject.masters.length);
      }}
      onReplace={version => {
        switchProjectMode("append");
        setReplacementId(version.id);
        setMasterType(version.type); setLabel(version.label);
      }}
    />}
  </>;
}
