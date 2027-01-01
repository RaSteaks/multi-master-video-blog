const { buildNegativeDensityFilter } = require("./film-negative.cjs");
const crypto = require("node:crypto");
const { createAuthorSessions } = require("./author-session.cjs");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { AsyncLocalStorage } = require("node:async_hooks");
const { resolveResourceProfile } = require("../../../config/resource-profile.cjs");
const { loadStorageEnvironment, contentStorageConfig, fileStorageLocations, videoUploadRoot } = require("../../../config/storage.cjs");
const { mediaInputArgs, mediaThreadArgs, downloadToFile, moveUploadFile } = require("./resource-io.cjs");
const { configureFilmResources } = require("./film-scan-utils.cjs");
const zlib = require("node:zlib");
const { createMultipartParser } = require("./multipart-utils.cjs");
const {
  acceptsEncoding,
  fileEtag,
  ifRangeMatches,
  parseByteRange,
  requestIsFresh
} = require("./http-utils.cjs");
const {
  HDR_IMAGE_MIME_EXTENSIONS,
  SDR_IMAGE_MIME_EXTENSIONS,
  detectImageMime,
  manifestPhotoPairKey,
  pairAlbumFiles,
  normalizeHdrTransfer,
  reconcileAlbumBatchResources,
  rollbackAlbumBatch,
  validateAlbumBatchLimits,
  validateHdrProbe,
  validateImageMetadata,
  validatePairedAspectRatio,
  validateSdrProbe
} = require("./album-utils.cjs");
const {
  FILM_SCAN_JOB_STATES,
  aggregateFilmBaseEstimates,
  assessFilmFrameDynamicRange,
  createAnalysisImage,
  detectFilmFrames,
  detectFilmScanSignature,
  estimateFilmBase,
  inspectFilmScanSource,
  mergeFrameAdjustments,
  normalizeAdjustments,
  normalizeCrop,
  normalizeFilmScanMetadata,
  renderFilmFrame,
  renderFilmRawFrame,
  renderFilmSourceContact,
  sampleFilmBaseAtPoint,
  sha256File: sha256FilmScanFile,
  validateFilmScanUpload
} = require("./film-scan-utils.cjs");
const { createDirectusClient } = require("./directus-client.cjs");
const { createTaskLimiter, createKeyedQueue, waitForShared } = require("./task-limiter.cjs");
const { createVideoUploadStore } = require("./video-upload-store.cjs");
const { trackFfmpeg } = require("./video-task-events.cjs");
const { createVideoWorkers } = require("./video-workers.cjs");
const { startVideoWorker, workerEnvironment } = require("./video-worker.cjs");
const { createVideoStorage } = require("./video-storage.cjs");
const { createVideoProjects, newVideoProject, VIDEO_EDIT_FIELDS } = require("./video-projects.cjs");
const { parseBilibiliVideo } = require("../../../shared/bilibili-video.cjs");
const { createContentArchive } = require("./content-archive.cjs");
const { createCachedProbe } = require("./cached-probe.cjs");
const { createAssetAuthorizer } = require("./asset-access.cjs");
const { createAssetCache } = require("./asset-cache.cjs");
const { createImageLibrary } = require("./image-library.cjs");
const { parseGalleryCursor } = require("./image-gallery.cjs");
const { createExternalProjects, EXTERNAL_PROJECT_FIELDS } = require("./external-projects.cjs");
const { createContentOrder } = require("./content-order.cjs");
const { canReadMedia } = require("./media-access.cjs");
const { createRequestBudget, requestAddress } = require("./request-budget.cjs");
const { createAnalyticsRecorder } = require("./analytics-recorder.cjs");
const { prepareCachedPreview } = require("./preview-cache.cjs");
const { filmScanPath, filmScanStoredPath, prepareFilmScanStorage,
  publicMediaPath, assetSafetyHeaders } = require("./media-security.cjs");
const {
  AUTO_SDR_CONVERSION,
  buildDolbySdrConversion,
  buildSdrEncodeArgs,
  buildSdrTranscodeFilter,
  validateSdrDerivative
} = require("./video-sdr.cjs");
const { hashDolbyRpu, compareHdrMetadata } = require("./video-integrity.cjs");
const { checkMediaContent, checkCopiedDisplay } = require("./video-content-check.cjs");
const { normalizeGeneratedHls, alignTargetDurations } = require("./hls-timing.cjs");
const { verifyReport } = require("./video-delivery.cjs");
const { validateHlsPaths, supportedFeatures, WORKER_FEATURES, workerFailure } = require("./video-worker-protocol.cjs");
const { readVideoSampleEntries, videoBitDepth, probeElementaryColor, colorEvidence } = require("./video-color-evidence.cjs");
const { audioCodecFromProbe, hlsAttributesFromProbe, hlsResourceType, videoCodecFromProbe } = require("./hls-metadata.cjs");
const { inspectImfPackage, imfPackageRelativePath, hashImfPackage, applyImfColor, buildImfEncode, validateImfOutput } = require("./imf.cjs");
const { sanitizeSourceFormat, sourceFormatFromProbe, sourceFormatForPlayback } = require("../../../shared/video-source-format.cjs");
const { hasArticleBody } = require("../../../shared/article-reading-directive.cjs");

const ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(ROOT, "..", "..");
const workerMode = process.argv[2] === "--video-worker";
const probeMode = process.argv[2] === "--video-worker-probe";
function serviceEnvironment() {
  if (probeMode) return { FFMPEG_PATH: process.env.FFMPEG_PATH, FFPROBE_PATH: process.env.FFPROBE_PATH };
  if (!workerMode) return loadEnv(path.join(ROOT, ".env"));
  if (!process.argv.includes("--worker-config")) return workerEnvironment(process.env);
  // Read only the worker's own fields. In particular this editable file cannot
  // inject runtime flags via NODE_OPTIONS or import site credentials.
  const filename = path.join(REPO_ROOT, "deployment/video-worker/worker.env");
  const settings = require("node:util").parseEnv(fs.readFileSync(filename, "utf8"));
  return workerEnvironment({ ...settings, ...process.env });
}
const env = serviceEnvironment();
const resourceLimits = resolveResourceProfile(env);
configureFilmResources(resourceLimits);
// Context carries cancellation into nested FFmpeg calls without reacquiring a slot.
const mediaContext = new AsyncLocalStorage();
let maintenanceMode = false;
let activeWriteRequests = 0;
const mediaProcessingSlots = createTaskLimiter({
  concurrency: resourceLimits.mediaConcurrency,
  maxPending: resourceLimits.maxPending,
  waitMs: resourceLimits.queueTimeoutMs
});

const HOST = env.HOST || "127.0.0.1";
const PORT = Number(env.PORT || 8060);
const DIRECTUS_URL = stripTrailingSlash(env.DIRECTUS_URL || "http://127.0.0.1:8055");
const DIRECTUS_EMAIL = env.DIRECTUS_EMAIL || "admin@example.com";
const DIRECTUS_PASSWORD = env.DIRECTUS_PASSWORD || "change-this-local-password";
const sharedStorageConfig = contentStorageConfig(env);
// Keep CMS transport separate from routing so it can be exercised without starting services.
const {
  directusLogin,
  directusRequest,
  directusUploadFile,
  findDirectusFileByUploadTag,
  fetchDirectusAsset
} = createDirectusClient({
  url: DIRECTUS_URL,
  email: DIRECTUS_EMAIL,
  password: DIRECTUS_PASSWORD,
  fileStorage: sharedStorageConfig ? fileStorageLocations : undefined,
  // Callbacks run after startup, once the archive below owns its durable outbox.
  mutations: sharedStorageConfig ? {
    before: mutation => contentArchive.before(mutation),
    after: (mutation, data) => contentArchive.after(mutation, data)
  } : undefined
});
const UPLOAD_API_TOKEN_PLACEHOLDER = "__REPLACE_WITH_RANDOM_UPLOAD_TOKEN__";
const configuredUploadApiToken = String(env.UPLOAD_API_TOKEN || "").trim();
const UPLOAD_API_TOKEN =
  configuredUploadApiToken === UPLOAD_API_TOKEN_PLACEHOLDER
    ? ""
    : configuredUploadApiToken;
const ARTICLE_API_TOKEN_PLACEHOLDER = "__REPLACE_WITH_RANDOM_ARTICLE_TOKEN__";
const configuredArticleApiToken = String(env.ARTICLE_API_TOKEN || "").trim();
const ARTICLE_API_TOKEN =
  configuredArticleApiToken === ARTICLE_API_TOKEN_PLACEHOLDER
    ? ""
    : configuredArticleApiToken || UPLOAD_API_TOKEN;
// An explicitly configured article token (even the same literal value) keeps its
// separate authority. Placeholder values disable publication rather than inherit.
const ARTICLE_USES_UPLOAD_TOKEN = !configuredArticleApiToken && Boolean(UPLOAD_API_TOKEN);
const MEDIA_ROOT = path.resolve(ROOT, env.MEDIA_ROOT || "../../media");
const VIDEO_UPLOAD_ROOT = videoUploadRoot(ROOT, env, process.cwd());
const videoWorkers = createVideoWorkers({ env, root: VIDEO_UPLOAD_ROOT,
  canProbeAudio: () => commandAvailable(FFPROBE_PATH), probeAudio: countRelayAudioTracks });
const contentArchive = createContentArchive({ config: sharedStorageConfig,
  journalRoot: path.join(VIDEO_UPLOAD_ROOT, "..", "content-archive"),
  request: async route => directusRequest(route, await directusLogin()) });
const MAX_UPLOAD_BYTES = Number(env.MAX_UPLOAD_BYTES || 2 * 1024 * 1024 * 1024);
const MAX_ARTICLE_UPLOAD_BYTES = positiveInteger(
  env.MAX_ARTICLE_UPLOAD_BYTES,
  64 * 1024 * 1024
);
const MAX_ARTICLE_IMAGE_BYTES = positiveInteger(
  env.MAX_ARTICLE_IMAGE_BYTES,
  12 * 1024 * 1024
);
const MAX_ARTICLE_MARKDOWN_BYTES = positiveInteger(
  env.MAX_ARTICLE_MARKDOWN_BYTES,
  2 * 1024 * 1024
);
const MAX_ARTICLE_IMAGES = positiveInteger(env.MAX_ARTICLE_IMAGES, 24);
const MAX_ALBUM_IMAGE_BYTES = positiveInteger(
  env.MAX_ALBUM_IMAGE_BYTES,
  256 * 1024 * 1024
);
const MAX_ALBUM_PHOTOS = positiveInteger(env.MAX_ALBUM_PHOTOS, 24);
const MAX_FILM_SCAN_SOURCE_BYTES = positiveInteger(
  env.MAX_FILM_SCAN_SOURCE_BYTES,
  2 * 1024 * 1024 * 1024
);
const MAX_FILM_SCAN_JOB_BYTES = positiveInteger(
  env.MAX_FILM_SCAN_JOB_BYTES,
  4 * 1024 * 1024 * 1024
);
const MAX_FILM_SCAN_SOURCES = positiveInteger(env.MAX_FILM_SCAN_SOURCES, 48);
const FILM_SCAN_PROCESS_TIMEOUT_MS = positiveInteger(
  env.FILM_SCAN_PROCESS_TIMEOUT_MS,
  30 * 60 * 1000
);
// Private work lives beside, never inside, the public media tree (same volume by default).
const FILM_SCAN_ROOT = path.resolve(ROOT, env.FILM_SCAN_ROOT ||
  path.join(MEDIA_ROOT, "..", ".private-media", "film-scans"));
const videoStorage = createVideoStorage({ mediaRoot: MEDIA_ROOT, privateRoots: [FILM_SCAN_ROOT, VIDEO_UPLOAD_ROOT],
  journalRoot: path.join(VIDEO_UPLOAD_ROOT, "..", "video-oss"), env });
const FFMPEG_PATH = env.FFMPEG_PATH || resolveOptionalPackage("ffmpeg-static") || "ffmpeg";
const FFPROBE_PATH =
  env.FFPROBE_PATH || resolveOptionalPackage("ffprobe-static", "path") || "ffprobe";
const VIDEO_SDR_PROCESS_TIMEOUT_MS = positiveInteger(
  env.VIDEO_SDR_PROCESS_TIMEOUT_MS, 60 * 60 * 1000
);
const VIDEO_PROCESS_TIMEOUT_MS = positiveInteger(env.VIDEO_PROCESS_TIMEOUT_MS, 60 * 60 * 1000);
// The slot covers probing, HLS packaging and optional SDR conversion as one upload.
const videoProcessingSlots = createTaskLimiter({
  concurrency: positiveInteger(env.VIDEO_PROCESS_CONCURRENCY, 1),
  maxPending: positiveInteger(env.VIDEO_PROCESS_MAX_PENDING, 4),
  waitMs: positiveInteger(env.VIDEO_PROCESS_QUEUE_TIMEOUT_MS, 60000)
});
// Reception has its own bound; slow clients do not hold an encoder slot.
const legacyUploadSlots = createTaskLimiter({ concurrency: 2, maxPending: 0 });
const MAX_LEGACY_UPLOAD_BYTES = positiveInteger(env.VIDEO_UPLOAD_MAX_BYTES, 8 * 1024 ** 3);
let videoSdrFiltersPromise = null;

const MASTER_TYPES = new Set(["sdr", "hdr10", "hlg", "dolby_vision", "custom"]);
const SOURCE_KINDS = new Set(["embedded", "master_package", "hls_package"]);
const TRANSCODE_TYPES = new Set(["sdr", "hdr10", "hlg", "custom"]);
const HDR_MASTER_TYPES = new Set(["hdr10", "hlg", "dolby_vision"]);
const ANALYTICS_ITEM_TYPES = new Set(["post", "video"]);
const ANALYTICS_EVENT_TYPES = new Set(["view", "play"]);
const ARTICLE_IMAGE_MIME_EXTENSIONS = new Map([
  ["image/jpeg", new Set([".jpg", ".jpeg"])],
  ["image/png", new Set([".png"])],
  ["image/webp", new Set([".webp"])],
  ["image/gif", new Set([".gif"])],
  ["image/avif", new Set([".avif"])]
]);
const LIBRARY_IMAGE_TYPES = [...new Set([...ARTICLE_IMAGE_MIME_EXTENSIONS.keys(), ...SDR_IMAGE_MIME_EXTENSIONS.keys()])];
// Accept exactly the named presets installed by the schema setup script.
const ASSET_PRESETS = new Set(
  require("../../../config/directus-asset-presets.json").map((preset) => preset.key)
);
const assetTransformSlots = createTaskLimiter({
  concurrency: resourceLimits.assetConcurrency, maxPending: 24, waitMs: 30_000
});
const assetCache = createAssetCache({
  request: directusRequest,
  fetchAsset: async (fileId, preset, token, headers, method, signal) => {
    const url = new URL(`${DIRECTUS_URL}/assets/${encodeURIComponent(fileId)}`);
    if (preset) url.searchParams.set("key", preset);
    // CMS finishes a cold transform before returning headers. Queue those
    // requests instead of flooding Sharp and getting "Server too busy" errors;
    // original downloads and API cache hits need no transform slot.
    const release = preset ? await assetTransformSlots.acquire({ signal }) : null;
    try {
      return await fetchDirectusAsset(url, token, headers, method, false, signal);
    } finally {
      release?.();
    }
  },
  presets: require("../../../config/directus-asset-presets.json"),
  maxBytes: env.ASSET_CACHE_ENABLED === "false" ? 0
    : positiveInteger(env.ASSET_CACHE_MAX_BYTES, (resourceLimits.enabled ? 8 : 16) * 1024 ** 2),
  maxEntryBytes: positiveInteger(env.ASSET_CACHE_MAX_ENTRY_BYTES, 2 * 1024 ** 2),
  ttlMs: positiveInteger(env.ASSET_CACHE_TTL_MS, 300_000)
});
const PUBLIC_ASSET_IDS = new Set(String(env.PUBLIC_ASSET_IDS || "")
  .split(",").map(value => value.trim()).filter(Boolean));
const imageLibrary = createImageLibrary({
  request: directusRequest, uploadFile: directusUploadFile, publicAssetIds: PUBLIC_ASSET_IDS,
  storageLocations: sharedStorageConfig ? [fileStorageLocations.album, fileStorageLocations.article, "oss"] : undefined,
  async fetchOriginal(token, id, method, signal) {
    const timeout = AbortSignal.timeout(120_000);
    const response = await fetchDirectusAsset(`${DIRECTUS_URL}/assets/${encodeURIComponent(id)}`,
      token, {}, method, false, signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (response.ok) return response;
    await response.body?.cancel();
    // Directus 12 also returns 403 when the row survives a missing storage
    // object. An unreadable candidate cannot be reused; other candidates can.
    if ([403, 404].includes(response.status)) return null;
    throw httpError(502, `Could not read original CMS image ${id} (HTTP ${response.status}).`);
  }
});
const imageCheckSlots = createTaskLimiter({ concurrency: 2, maxPending: 12, waitMs: 15_000 });
const withAlbumMutation = createKeyedQueue();
// Limits are process-wide as well as per client; spoofed visitor IDs cannot evade them.
const TRUST_PROXY = env.TRUST_PROXY === "true";
const authorSessions = createAuthorSessions({ token: UPLOAD_API_TOKEN, trustProxy: TRUST_PROXY });
const assetBudget = createRequestBudget({ limit: 1200, perClient: 600 });
const assetSlots = createTaskLimiter({ concurrency: 8, maxPending: 24, waitMs: 5000 });
const analyticsBudget = createRequestBudget({ limit: 120, perClient: 30 });
const analyticsRecorder = createAnalyticsRecorder({
  maxEvents: positiveInteger(env.ANALYTICS_MAX_EVENTS, 1_000_000),
  request: async (route, options) => directusRequest(route, await directusLogin(), options)
});
const PUBLIC_MEDIA_FILES = new Set(String(env.PUBLIC_MEDIA_FILES || "").split(",").map(v => v.trim()).filter(Boolean));
const authorizeAsset = createAssetAuthorizer({
  publicAssetIds: PUBLIC_ASSET_IDS,
  request: async (route, signal) => directusRequest(route, await directusLogin(),
    { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
});
const homePortfolio = require("./home-portfolio.cjs").createHomePortfolio(
  async (route, options) => directusRequest(route, await directusLogin(), options)
);
const videoProjects = createVideoProjects({
  request: async (route, options) => directusRequest(route, await directusLogin(), options),
  uploadCover: async (file, title) => directusUploadFile(await directusLogin(), file, `${title} cover`, { storageKind: "video" }),
  removeUploadedCover: async id => rollbackDirectusFiles(await directusLogin(), [id]),
  parseTags
});
const externalProjects = createExternalProjects({
  request: async (route, options) => directusRequest(route, await directusLogin(), options),
  uploadCover: async (file, title) => directusUploadFile(await directusLogin(), file, title),
  removeUploadedCover: async id => rollbackDirectusFiles(await directusLogin(), [id]),
  allowLocal: env.NODE_ENV !== "production",
});
const contentOrder = createContentOrder({
  request: async (route, options) => directusRequest(route, await directusLogin(), options),
});
const JSON_COMPRESSION_MIN_BYTES = 1024;
const COLOR_REQUIRED_FIELDS = [
  "colorPrimaries",
  "colorTransfer",
  "matrixCoefficients",
  "colorRange",
  "pixelFormat",
  "bitDepth",
  "chromaLocation"
];

function loadEnv(filePath) {
  return loadStorageEnvironment(filePath);
}

// Acquire before parsing uploads; waiting requests retain only bounded socket buffers.
async function withMediaRequest(req, res, operation) {
  if (maintenanceMode) throw httpError(503, "Server is in maintenance mode. Please retry later.");
  const controller = new AbortController();
  const abort = () => controller.abort(httpError(499, "Processing was canceled."));
  res.once("close", abort);
  let release;
  try {
    if (res.destroyed) abort();
    release = await mediaProcessingSlots.acquire({ signal: controller.signal });
    if (controller.signal.aborted) throw controller.signal.reason;
    if (maintenanceMode) throw httpError(503, "Server is in maintenance mode. Please retry later.");
    return await mediaContext.run({ signal: controller.signal }, operation);
  } finally {
    release?.();
    res.removeListener("close", abort);
  }
}

function resolveOptionalPackage(packageName, property) {
  try {
    const resolved = require(packageName);
    return property ? resolved[property] : resolved;
  } catch {
    return null;
  }
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/, "");
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function sendJson(res, statusCode, payload) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  if ([429, 503].includes(statusCode) && !res.hasHeader("Retry-After")) res.setHeader("Retry-After", "60");
  const body = JSON.stringify(payload);
  const bodyBuffer = Buffer.from(body);
  const acceptsGzip = acceptsEncoding(
    res.req?.headers["accept-encoding"],
    "gzip"
  );

  if (acceptsGzip && bodyBuffer.length >= JSON_COMPRESSION_MIN_BYTES) {
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
      Vary: "Accept-Encoding"
    });
    Readable.from([bodyBuffer])
      .pipe(zlib.createGzip({ level: 5 }))
      .pipe(res);
    return;
  }

  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": bodyBuffer.length,
    Vary: "Accept-Encoding"
  });
  res.end(bodyBuffer);
}

function requireUploadAuth(req, allowSession = true) {
  if (!UPLOAD_API_TOKEN) {
    throw httpError(503, "Video uploading is disabled until UPLOAD_API_TOKEN is configured.");
  }

  const authorization = req.headers.authorization || "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const uploadToken = req.headers["x-upload-token"] || "";

  // Use the same constant-time credential comparison as album/article access.
  if (tokenMatches(bearer, UPLOAD_API_TOKEN) || tokenMatches(uploadToken, UPLOAD_API_TOKEN)) {
    return;
  }

  if (allowSession && !authorization && !uploadToken && req.headers.cookie) {
    authorSessions.requireSession(req);
    return;
  }

  throw httpError(401, "Missing or invalid upload API token.");
}

function tokenMatches(actual, expected) {
  const actualBuffer = Buffer.from(String(actual || ""));
  const expectedBuffer = Buffer.from(String(expected || ""));

  return (
    actualBuffer.length === expectedBuffer.length &&
    actualBuffer.length > 0 &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

function requireArticleAuth(req) {
  if (!ARTICLE_API_TOKEN) {
    throw httpError(503, "Article publishing is disabled until ARTICLE_API_TOKEN is configured.");
  }

  const authorization = String(req.headers.authorization || "");
  const bearerMatch = authorization.match(/^Bearer\s+(.+)$/i);
  const bearer = bearerMatch ? bearerMatch[1].trim() : "";
  const articleToken = String(req.headers["x-article-token"] || "").trim();
  const compatibleUploadToken = String(req.headers["x-upload-token"] || "").trim();

  if (!authorization && !articleToken && !compatibleUploadToken && req.headers.cookie && ARTICLE_USES_UPLOAD_TOKEN) {
    authorSessions.requireSession(req);
    return;
  }

  if (
    tokenMatches(bearer, ARTICLE_API_TOKEN) ||
    tokenMatches(articleToken, ARTICLE_API_TOKEN) ||
    tokenMatches(compatibleUploadToken, ARTICLE_API_TOKEN)
  ) {
    return;
  }

  throw httpError(401, "Missing or invalid article API token.");
}

function requireAlbumAuth(req) {
  if (!UPLOAD_API_TOKEN) {
    throw httpError(
      503,
      "Album management is disabled until UPLOAD_API_TOKEN is configured."
    );
  }

  const authorization = String(req.headers.authorization || "");
  const bearerMatch = authorization.match(/^Bearer\s+(.+)$/i);
  const bearer = bearerMatch ? bearerMatch[1].trim() : "";
  const uploadToken = String(req.headers["x-upload-token"] || "").trim();

  if (!authorization && !uploadToken && req.headers.cookie) {
    authorSessions.requireSession(req);
    return;
  }

  if (
    tokenMatches(bearer, UPLOAD_API_TOKEN) ||
    tokenMatches(uploadToken, UPLOAD_API_TOKEN)
  ) {
    return;
  }

  throw httpError(401, "Missing or invalid album management token.");
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function parseInteger(value) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseDecimal(value) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseNullableInteger(value) {
  const parsed = parseInteger(value);
  return parsed === undefined ? null : parsed;
}

function parseTags(value) {
  if (!value) return [];
  // The append path serializes existing tags as a JSON array. A single typed
  // tag such as "2026" is plain text even though it also happens to be JSON.
  const text = String(value).trim();
  if (text.startsWith("[")) {
    try {
      const tags = JSON.parse(text);
      if (Array.isArray(tags)) return tags.map(String);
    } catch {
      // Brackets are also valid text in comma-separated labels.
    }
  }
  return text.split(/[,，]/).map(item => item.trim()).filter(Boolean);
}

function validateSlug(slug) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw httpError(400, "slug must use lowercase letters, numbers, and hyphens only.");
  }
}

function safeFileName(filename) {
  const parsed = path.parse(filename || "upload.bin");
  const name = parsed.name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "upload";
  const ext = parsed.ext.replace(/[^a-zA-Z0-9.]+/g, "") || ".bin";
  return `${name}${ext}`;
}

function safePathSegment(value, fallback = "item") {
  return (
    String(value || fallback)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || fallback
  );
}

function safeRelativePath(filename) {
  const rawParts = String(filename || "upload.bin").split(/[\\/]+/);
  const parts = rawParts
    .map((part) => safeFileName(part))
    .filter((part) => part && part !== "." && part !== "..");

  return parts.length ? path.join(...parts) : "upload.bin";
}

function assertInside(parent, target) {
  const relative = path.relative(parent, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw httpError(400, "Resolved file path is outside the media root.");
  }
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

// Directus answers 403 both for a missing field and for a denied one. Tell the
// author which repair applies instead of a generic authorization failure.
const CMS_SCHEMA_MESSAGE = "CMS 缺少所需字段或服务账号无权访问。请在仓库根目录运行 npm run setup:cms-schema，并核对 Directus 服务账号权限。";
function isCmsSchemaError(error) {
  return error?.directusHttpStatus === 403 && /does not exist/i.test(error.message || "");
}
function cmsAccessError(error) {
  if (isCmsSchemaError(error)) return Object.assign(httpError(503, CMS_SCHEMA_MESSAGE), { code: "cms_schema" });
  if ([401, 403].includes(error?.directusHttpStatus || 0)) {
    return Object.assign(httpError(502, "CMS 服务账号无权执行此操作，请核对 Directus 权限配置。"), { code: "cms_auth" });
  }
  return error;
}

async function runProcess(command, args, options = {}) {
  // Only file-producing invocations opt in. Probes and binary stdout pipes
  // must never receive a progress stream mixed into their payload.
  const reporter = options.stage && mediaContext.getStore()?.reporter;
  if (reporter) {
    await reporter.stage(options.stage);
    args = ["-nostats", "-progress", "pipe:1", ...args];
  }
  options = { ...options, signal: options.signal || mediaContext.getStore()?.signal };
  args = mediaThreadArgs(args, resourceLimits.ffmpegThreads, command === FFPROBE_PATH);
  const worker = Boolean(mediaContext.getStore()?.workerRoot);
  if (command === FFPROBE_PATH) args = [...mediaInputArgs(args.at(-1), worker), ...args];
  else args = args.flatMap((arg, index) => arg === "-i" ? [...mediaInputArgs(args[index + 1], worker), arg] : [arg]);
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason || httpError(499, "Processing was canceled."));
      return;
    }
    const child = spawn(command, args, {
      cwd: options.cwd || REPO_ROOT,
      windowsHide: true
    });

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = Buffer.alloc(0);
    let failure;
    let settled = false;
    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      if (settled) return;
      failure ||= options.signal?.reason || httpError(499, "Processing was canceled.");
      child.kill("SIGKILL");
      // Keep the admission slot until the OS reports that the child has exited.
    };
    // Apply a deadline to ordinary probes/packaging too; specialized jobs can override it.
    const timeoutMs = options.timeoutMs ?? VIDEO_PROCESS_TIMEOUT_MS;
    const timeout =
      Number(timeoutMs) > 0
        ? setTimeout(() => {
            if (settled) return;
            failure ||= httpError(504, `${path.basename(command)} exceeded the processing timeout.`);
            child.kill("SIGKILL");
          }, Number(timeoutMs))
        : null;
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();

    if (reporter) trackFfmpeg(child.stdout, reporter, options.stage, Number(options.duration));
    else child.stdout.on("data", (chunk) => {
      if (failure) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > resourceLimits.processOutputBytes) {
        failure = httpError(502, "Media process output exceeded PROCESS_MAX_OUTPUT_BYTES.");
        child.kill("SIGKILL");
        return;
      }
      stdoutChunks.push(Buffer.from(chunk));
    });

    child.stderr.on("data", (chunk) => {
      stderrBytes = Buffer.concat([stderrBytes, Buffer.from(chunk)]).subarray(-resourceLimits.processLogBytes);
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (failure) { reject(failure); return; }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = stderrBytes.toString("utf8");
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      const error = new Error(`${command} exited with code ${code}: ${stderr || stdout}`);
      error.code = code;
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    });
  });
}

async function commandAvailable(command) {
  try {
    await runProcess(command, ["-version"], { timeoutMs: 5000 });
    return true;
  } catch {
    return false;
  }
}

// Only older relays need a primary-side probe. Do not trust file extensions,
// browser metadata or the old node's first-track-only HLS output.
async function countRelayAudioTracks(source) {
  try {
    const { stdout } = await runProcess(FFPROBE_PATH, ["-v", "error", "-protocol_whitelist", "file,pipe",
      "-show_entries", "stream=codec_type", "-of", "json", source], { timeoutMs: 30000 });
    const { streams } = JSON.parse(stdout);
    if (streams?.some(stream => stream.codec_type === "video")) {
      return streams.filter(stream => stream.codec_type === "audio").length;
    }
  } catch (error) {
    if (mediaContext.getStore()?.signal?.aborted) throw error;
    // Neither the local path nor FFprobe stderr belongs in a public task.
    throw workerFailure("audioProbe");
  }
  throw workerFailure("audioProbe");
}

async function parseMultipart(req) {
  const declaredBytes = Number(req.headers["content-length"] || 0);
  if (declaredBytes > MAX_LEGACY_UPLOAD_BYTES) throw httpError(413, "Video upload exceeds the request size limit.");
  const uploadId = crypto.randomUUID();
  const tempDir = path.join(ROOT, "tmp", uploadId);
  await fsp.mkdir(tempDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const fields = {};
    const pendingWrites = [];
    const activeWrites = new Set();
    const pendingCloses = [];
    let fileInfo = null;
    let uploadBytes = 0;
    let requestBytes = 0;
    const onData = chunk => {
      requestBytes += chunk.length;
      if (requestBytes > MAX_LEGACY_UPLOAD_BYTES) rejectOnce(httpError(413, "Video upload exceeds the request size limit."));
    };
    let rejected = false;
    const interrupted = () => rejectOnce(httpError(400, "Video upload was interrupted."));
    const removeRequestListeners = () => {
      req.removeListener("aborted", interrupted);
      req.removeListener("data", onData);
      req.removeListener("error", rejectOnce);
    };

    const files = {};
    let busboy;
    try { busboy = createMultipartParser({
      headers: req.headers,
      // Folder-upload references must survive multipart parsing for IMF/HLS.
      // Paths are validated/sanitized separately before touching the filesystem.
      preservePath: true,
      limits: {
        files: 500,
        fields: 64,
        fileSize: MAX_UPLOAD_BYTES, parts: 564
      }
    }); } catch (error) {
      // Even malformed boundaries own a newly-created temporary directory.
      fsp.rm(tempDir, { recursive: true, force: true }).then(() => reject(error), reject);
      return;
    }

    function rejectOnce(error) {
      if (rejected) {
        return;
      }

      rejected = true;
      // An aborted IncomingMessage can emit its error after "aborted"; keep that listener until close.
      req.removeListener("aborted", interrupted);
      req.removeListener("data", onData);
      req.unpipe(busboy);
      // Busboy may still parse the current chunk. Keep its error listener and
      // drain rejected parts; wait for file handles to close before deleting on Windows.
      for (const stream of activeWrites) stream.destroy(error);
      req.resume();
      Promise.allSettled([...pendingWrites, ...pendingCloses])
        .then(() => fsp.rm(tempDir, { recursive: true, force: true }))
        .then(() => reject(error), cleanupError => {
          error.cleanupError = cleanupError;
          reject(error);
        });
    }

    busboy.on("field", (name, value) => {
      if (rejected) return;
      fields[name] = value;
    });

    busboy.on("file", (name, file, info) => {
      if (rejected) { file.resume(); return; }
      if (!["video", "sdrVideo", "cover", "masterPackage"].includes(name)) {
        file.resume();
        return;
      }

      // Video covers share the same image-only contract as article attachments.
      if (name === "cover") {
        try { validateArticleImageMetadata(info); }
        catch (error) { file.resume(); rejectOnce(error); return; }
      }

      const filename = name === "masterPackage" ? safeRelativePath(info.filename) : safeFileName(info.filename);
      // Paired exports often share a basename; isolate fields so they cannot overwrite each other.
      if ((name === "video" && (files.videos?.length || 0) >= 2) ||
          (name !== "video" && name !== "masterPackage" && files[name])) {
        file.resume();
        rejectOnce(httpError(400, name === "video" ? "Select at most two source videos." : `Only one ${name} file is allowed.`));
        return;
      }
      // Package paths may normalize to the same name; keep each multipart part
      // isolated until CPL/ASSETMAP validation resolves its original relative path.
      const tempPath = path.join(tempDir, name, ["video", "masterPackage"].includes(name)
        ? `${crypto.randomUUID()}-${path.basename(filename)}` : filename);
      assertInside(tempDir, tempPath);
      fs.mkdirSync(path.dirname(tempPath), { recursive: true });
      const writeStream = fs.createWriteStream(tempPath);
      activeWrites.add(writeStream);
      writeStream.once("close", () => activeWrites.delete(writeStream));
      pendingCloses.push(new Promise(resolveClose => writeStream.once("close", resolveClose)));

      const currentFile = {
        field: name,
        filename,
        originalName: info.filename,
        size: 0,
        mimeType: info.mimeType,
        tempPath,
        tempDir
      };

      if (name === "masterPackage") {
        files.masterPackage = files.masterPackage || [];
        files.masterPackage.push(currentFile);
      } else if (name === "video") {
        files.videos = files.videos || [];
        files.videos.push(currentFile);
        files.video = files.video || currentFile;
      } else {
        files[name] = currentFile;
      }

      if (name === "video") {
        fileInfo = fileInfo || currentFile;
      }

      file.on("data", (chunk) => {
        uploadBytes += chunk.length;
        currentFile.size += chunk.length;
        if (name === "cover" && currentFile.size > MAX_ARTICLE_IMAGE_BYTES) {
          rejectOnce(httpError(413, "Video cover exceeds the image size limit."));
        }
      });

      file.on("limit", () => {
        rejectOnce(httpError(413, `Upload exceeds MAX_UPLOAD_BYTES=${MAX_UPLOAD_BYTES}.`));
      });

      file.on("error", rejectOnce);
      writeStream.on("error", rejectOnce);

      pendingWrites.push(
        new Promise((resolveWrite, rejectWrite) => {
          writeStream.on("finish", resolveWrite);
          writeStream.on("error", rejectWrite);
        })
      );

      file.pipe(writeStream);
    });

    busboy.on("filesLimit", () => rejectOnce(httpError(413, "Too many video files.")));
    busboy.on("fieldsLimit", () => rejectOnce(httpError(413, "Too many metadata fields.")));
    busboy.on("partsLimit", () => rejectOnce(httpError(413, "Too many multipart parts.")));
    busboy.on("error", rejectOnce);
    busboy.on("finish", async () => {
      if (rejected) {
        return;
      }

      try {
        await Promise.all(pendingWrites);

        if (files.cover) await assertArticleImageContents(files.cover);

        removeRequestListeners();
        resolve({
          fields,
          files,
          tempDir,
          file: fileInfo
            ? {
                ...fileInfo,
                size: uploadBytes
              }
            : null
        });
      } catch (error) {
        rejectOnce(error);
      }
    });

    // Disconnects must close file handles and remove legacy multipart temporary files.
    req.on("data", onData);
    req.once("aborted", interrupted);
    req.once("error", rejectOnce);
    req.once("close", removeRequestListeners);
    req.pipe(busboy);
  });
}

// Website covers share the existing bounded image parser and signature checks.
// Additional text fields are opt-in; the article endpoint retains its field set.
async function parseArticleMultipart(req, extraFields = []) {
  const contentTypeHeader = String(req.headers["content-type"] || "");
  if (!contentTypeHeader.toLowerCase().startsWith("multipart/form-data")) {
    throw httpError(415, "Article requests must use multipart/form-data.");
  }

  const declaredLength = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ARTICLE_UPLOAD_BYTES) {
    throw httpError(413, `Article upload exceeds ${MAX_ARTICLE_UPLOAD_BYTES} bytes.`);
  }

  const tempDir = path.join(ROOT, "tmp", `article-${crypto.randomUUID()}`);
  await fsp.mkdir(tempDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const fields = Object.create(null);
    const files = { cover: null, inlineImages: [] };
    const pendingWrites = [];
    const activeWrites = new Set();
    let fileSequence = 0;
    let requestBytes = 0;
    let settled = false;
    let busboy;

    try {
      busboy = createMultipartParser({
        headers: req.headers,
        limits: {
          files: MAX_ARTICLE_IMAGES + 1,
          fields: 16,
          fileSize: MAX_ARTICLE_IMAGE_BYTES,
          fieldSize: MAX_ARTICLE_MARKDOWN_BYTES,
          parts: MAX_ARTICLE_IMAGES + 17
        }
      });
    } catch (error) {
      fsp.rm(tempDir, { recursive: true, force: true }).finally(() => {
        reject(httpError(400, `Invalid multipart request: ${error.message}`));
      });
      return;
    }

    const removeRequestListeners = () => {
      req.off("data", onRequestData);
      req.off("aborted", onRequestAborted);
    };

    const rejectOnce = (error) => {
      if (settled) {
        return;
      }

      settled = true;
      req.unpipe(busboy);
      removeRequestListeners();
      for (const writeStream of activeWrites) {
        writeStream.destroy(error);
      }
      if (!req.complete) {
        req.resume();
      }

      Promise.allSettled(pendingWrites)
        .then(() => fsp.rm(tempDir, { recursive: true, force: true }))
        .finally(() => reject(error));
    };

    function onRequestData(chunk) {
      requestBytes += chunk.length;
      if (requestBytes > MAX_ARTICLE_UPLOAD_BYTES) {
        rejectOnce(httpError(413, `Article upload exceeds ${MAX_ARTICLE_UPLOAD_BYTES} bytes.`));
      }
    }

    function onRequestAborted() {
      rejectOnce(httpError(400, "Article upload was interrupted."));
    }

    busboy.on("field", (name, value, info) => {
      if (info.valueTruncated) {
        rejectOnce(httpError(413, `Article field ${name} is too large.`));
        return;
      }

      if (
        [
          "title",
          "slug",
          "content",
          "category",
          "tags",
          "published",
          "inlineImageManifest",
          "articleId",
          "removeCover",
          ...extraFields
        ].includes(name)
      ) {
        fields[name] = value;
      }
    });

    busboy.on("file", (name, file, info) => {
      if (settled) {
        file.resume();
        return;
      }

      if (name !== "cover" && name !== "inlineImages") {
        file.resume();
        return;
      }

      if (name === "cover" && files.cover) {
        file.resume();
        rejectOnce(httpError(400, "Only one cover image is allowed."));
        return;
      }

      if (name === "inlineImages" && files.inlineImages.length >= MAX_ARTICLE_IMAGES) {
        file.resume();
        rejectOnce(httpError(413, `At most ${MAX_ARTICLE_IMAGES} inline images are allowed.`));
        return;
      }

      try {
        validateArticleImageMetadata(info);
      } catch (error) {
        file.resume();
        rejectOnce(error);
        return;
      }

      fileSequence += 1;
      const originalName = path.basename(String(info.filename || "image"));
      const filename = safeFileName(originalName);
      const tempPath = path.join(tempDir, `${fileSequence}-${filename}`);
      assertInside(tempDir, tempPath);
      const writeStream = fs.createWriteStream(tempPath);
      activeWrites.add(writeStream);

      const currentFile = {
        field: name,
        filename,
        originalName,
        mimeType: String(info.mimeType || "").toLowerCase(),
        tempPath,
        tempDir,
        size: 0
      };

      if (name === "cover") {
        files.cover = currentFile;
      } else {
        files.inlineImages.push(currentFile);
      }

      file.on("data", (chunk) => {
        currentFile.size += chunk.length;
      });
      file.on("limit", () => {
        rejectOnce(httpError(413, `Image ${originalName} exceeds ${MAX_ARTICLE_IMAGE_BYTES} bytes.`));
      });
      file.on("error", rejectOnce);
      writeStream.on("error", rejectOnce);
      writeStream.on("close", () => activeWrites.delete(writeStream));

      pendingWrites.push(
        new Promise((resolveWrite, rejectWrite) => {
          writeStream.on("finish", resolveWrite);
          writeStream.on("error", rejectWrite);
        })
      );

      file.pipe(writeStream);
    });

    busboy.on("filesLimit", () => {
      rejectOnce(httpError(413, `At most ${MAX_ARTICLE_IMAGES} inline images and one cover are allowed.`));
    });
    busboy.on("fieldsLimit", () => rejectOnce(httpError(413, "Too many article fields.")));
    busboy.on("partsLimit", () => rejectOnce(httpError(413, "Too many multipart parts.")));
    busboy.on("error", (error) => {
      rejectOnce(httpError(400, `Invalid multipart request: ${error.message}`));
    });
    busboy.on("finish", async () => {
      if (settled) {
        return;
      }

      try {
        await Promise.all(pendingWrites);
        const articleFiles = [files.cover, ...files.inlineImages].filter(Boolean);
        await Promise.all(articleFiles.map(assertArticleImageContents));
        settled = true;
        removeRequestListeners();
        resolve({ fields, files, tempDir });
      } catch (error) {
        rejectOnce(error);
      }
    });

    req.on("data", onRequestData);
    req.once("aborted", onRequestAborted);
    req.pipe(busboy);
  });
}

function validateArticleImageMetadata(info) {
  const mimeType = String(info.mimeType || "").toLowerCase();
  const extension = path.extname(String(info.filename || "")).toLowerCase();
  const allowedExtensions = ARTICLE_IMAGE_MIME_EXTENSIONS.get(mimeType);

  if (!allowedExtensions || !allowedExtensions.has(extension)) {
    throw httpError(
      415,
      `Unsupported article image ${info.filename || "upload"}. Use JPEG, PNG, WebP, GIF, or AVIF.`
    );
  }
}

async function assertArticleImageContents(file) {
  if (!file.size) {
    throw httpError(400, `Image ${file.originalName} is empty.`);
  }

  const handle = await fsp.open(file.tempPath, "r");
  const signature = Buffer.alloc(64);
  let bytesRead = 0;
  try {
    ({ bytesRead } = await handle.read(signature, 0, signature.length, 0));
  } finally {
    await handle.close();
  }

  const detectedMimeType = detectArticleImageMime(signature.subarray(0, bytesRead));
  if (detectedMimeType !== file.mimeType) {
    throw httpError(415, `Image ${file.originalName} does not match its declared MIME type.`);
  }
}

function detectArticleImageMime(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }

  const ascii = buffer.toString("ascii");
  if (ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a")) {
    return "image/gif";
  }
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") {
    return "image/webp";
  }
  if (ascii.slice(4, 8) === "ftyp" && /(?:avif|avis)/.test(ascii.slice(8))) {
    return "image/avif";
  }

  return null;
}

async function parseFilmScanMultipart(req) {
  const contentTypeHeader = String(req.headers["content-type"] || "");
  if (!contentTypeHeader.toLowerCase().startsWith("multipart/form-data")) {
    throw httpError(415, "胶片扫描导入必须使用 multipart/form-data。");
  }
  const declaredLength = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_FILM_SCAN_JOB_BYTES) {
    throw httpError(413, "单个胶片扫描任务不能超过 4 GiB。");
  }

  await fsp.mkdir(path.join(ROOT, "tmp"), { recursive: true });
  const tempDir = path.join(ROOT, "tmp", `film-scan-${crypto.randomUUID()}`);
  await fsp.mkdir(tempDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const fields = Object.create(null);
    const files = [];
    const pendingWrites = [];
    const activeWrites = new Set();
    let requestBytes = 0;
    let fileSequence = 0;
    let settled = false;
    let busboy;

    const finishWithError = (error) => {
      if (settled) return;
      settled = true;
      if (busboy) req.unpipe(busboy);
      for (const stream of activeWrites) stream.destroy(error);
      if (!req.complete) req.resume();
      Promise.allSettled(pendingWrites)
        .then(() => fsp.rm(tempDir, { recursive: true, force: true }))
        .finally(() => reject(error));
    };

    try {
      busboy = createMultipartParser({
        headers: req.headers,
        limits: {
          files: MAX_FILM_SCAN_SOURCES,
          fields: 2,
          fileSize: MAX_FILM_SCAN_SOURCE_BYTES,
          fieldSize: 1024 * 1024,
          parts: MAX_FILM_SCAN_SOURCES + 2
        }
      });
    } catch (error) {
      finishWithError(httpError(400, `无效的胶片扫描上传请求：${error.message}`));
      return;
    }

    req.on("data", (chunk) => {
      requestBytes += chunk.length;
      if (requestBytes > MAX_FILM_SCAN_JOB_BYTES) {
        finishWithError(httpError(413, "单个胶片扫描任务不能超过 4 GiB。"));
      }
    });
    req.once("aborted", () => {
      finishWithError(httpError(400, "胶片扫描上传已中断。"));
    });

    busboy.on("field", (name, value, info) => {
      if (info.valueTruncated) {
        finishWithError(httpError(413, `字段 ${name} 过大。`));
        return;
      }
      if (name === "metadata") fields.metadata = value;
    });

    busboy.on("file", (name, file, info) => {
      if (settled) {
        file.resume();
        return;
      }
      if (name !== "sources") {
        file.resume();
        return;
      }
      fileSequence += 1;
      const originalName = path.basename(String(info.filename || "scan.tif"));
      const filename = `${String(fileSequence).padStart(3, "0")}-${safeFileName(originalName)}`;
      const tempPath = path.join(tempDir, filename);
      assertInside(tempDir, tempPath);
      const writeStream = fs.createWriteStream(tempPath, { flags: "wx" });
      activeWrites.add(writeStream);
      const current = {
        filename,
        originalName,
        mimeType: String(info.mimeType || "application/octet-stream").toLowerCase(),
        tempPath,
        tempDir,
        size: 0,
        truncated: false
      };
      files.push(current);
      file.on("data", (chunk) => {
        current.size += chunk.length;
      });
      file.on("limit", () => {
        current.truncated = true;
        finishWithError(
          httpError(413, `原档“${originalName}”超过单文件 2 GiB 限制。`)
        );
      });
      const writePromise = new Promise((resolveWrite, rejectWrite) => {
        writeStream.on("finish", resolveWrite);
        writeStream.on("error", rejectWrite);
      }).finally(() => activeWrites.delete(writeStream));
      pendingWrites.push(writePromise);
      file.pipe(writeStream);
    });

    busboy.on("filesLimit", () =>
      finishWithError(httpError(413, `单任务最多上传 ${MAX_FILM_SCAN_SOURCES} 个原档。`))
    );
    busboy.on("fieldsLimit", () =>
      finishWithError(httpError(413, "胶片扫描字段过多。"))
    );
    busboy.on("partsLimit", () =>
      finishWithError(httpError(413, "胶片扫描 multipart 部件过多。"))
    );
    busboy.on("error", (error) =>
      finishWithError(httpError(400, `无效的胶片扫描上传请求：${error.message}`))
    );
    busboy.on("finish", async () => {
      if (settled) return;
      try {
        await Promise.all(pendingWrites);
        if (!files.length) throw httpError(400, "请至少上传一个胶片扫描原档。");
        if (!fields.metadata) throw httpError(400, "metadata 字段不能为空。");
        const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
        if (totalBytes > MAX_FILM_SCAN_JOB_BYTES) {
          throw httpError(413, "单个胶片扫描任务不能超过 4 GiB。");
        }
        const stat = await fsp.statfs(MEDIA_ROOT).catch(() => null);
        if (stat) {
          const available = Number(stat.bavail) * Number(stat.bsize);
          const reserve = Math.max(2 * 1024 * 1024 * 1024, totalBytes);
          if (available < totalBytes + reserve) {
            throw httpError(507, "媒体磁盘余量不足，无法安全保留原档。");
          }
        }
        for (const file of files) {
          const handle = await fsp.open(file.tempPath, "r");
          const signatureBuffer = Buffer.alloc(64);
          let bytesRead;
          try {
            ({ bytesRead } = await handle.read(signatureBuffer, 0, 64, 0));
          } finally {
            await handle.close();
          }
          const signature = detectFilmScanSignature(
            signatureBuffer.subarray(0, bytesRead)
          );
          try {
            Object.assign(
              file,
              validateFilmScanUpload({
                filename: file.originalName,
                declaredMime: file.mimeType,
                signature
              })
            );
          } catch (error) {
            throw httpError(415, `原档“${file.originalName}”：${error.message}`);
          }
          file.sha256 = await sha256FilmScanFile(file.tempPath);
        }
        const duplicate = files.find(
          (file, index) => files.findIndex((candidate) => candidate.sha256 === file.sha256) !== index
        );
        if (duplicate) {
          throw httpError(409, `原档“${duplicate.originalName}”在本任务中重复。`);
        }
        settled = true;
        resolve({ fields, files, tempDir, totalBytes });
      } catch (error) {
        finishWithError(error);
      }
    });

    req.pipe(busboy);
  });
}

async function parseAlbumMultipart(req) {
  const contentTypeHeader = String(req.headers["content-type"] || "");
  if (!contentTypeHeader.toLowerCase().startsWith("multipart/form-data")) {
    throw httpError(415, "Album photo uploads must use multipart/form-data.");
  }

  const tempDir = path.join(ROOT, "tmp", `album-${crypto.randomUUID()}`);
  await fsp.mkdir(tempDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const fields = Object.create(null);
    const files = { sdrFiles: [], hdrFiles: [] };
    const pendingWrites = [];
    const activeWrites = new Set();
    let fileSequence = 0;
    let settled = false;
    let busboy;

    try {
      busboy = createMultipartParser({
        headers: req.headers,
        limits: {
          files: MAX_ALBUM_PHOTOS * 2,
          fields: 2,
          // Busboy emits "limit" at equality; accept exactly the advertised cap.
          // File/field/part caps bound storage without a separate batch byte cap.
          fileSize: MAX_ALBUM_IMAGE_BYTES + 1,
          fieldSize: 512 * 1024,
          parts: MAX_ALBUM_PHOTOS * 2 + 2
        }
      });
    } catch (error) {
      fsp.rm(tempDir, { recursive: true, force: true }).finally(() => {
        reject(httpError(400, `Invalid multipart request: ${error.message}`));
      });
      return;
    }

    const removeRequestListeners = () => {
      req.off("aborted", onRequestAborted);
    };

    const rejectOnce = (error) => {
      if (settled) {
        return;
      }

      settled = true;
      req.unpipe(busboy);
      removeRequestListeners();
      for (const writeStream of activeWrites) {
        writeStream.destroy(error);
      }
      if (!req.complete) {
        req.resume();
      }

      Promise.allSettled(pendingWrites)
        .then(() => fsp.rm(tempDir, { recursive: true, force: true }))
        .finally(() => reject(error));
    };

    function onRequestAborted() {
      rejectOnce(httpError(400, "Album photo upload was interrupted."));
    }

    busboy.on("field", (name, value, info) => {
      if (info.valueTruncated) {
        rejectOnce(httpError(413, `Album field ${name} is too large.`));
        return;
      }
      if (name === "manifest") {
        fields.manifest = value;
      }
    });

    busboy.on("file", (name, file, info) => {
      if (settled) {
        file.resume();
        return;
      }

      if (name !== "sdrFiles" && name !== "hdrFiles") {
        file.resume();
        return;
      }

      const targetFiles = files[name];
      if (targetFiles.length >= MAX_ALBUM_PHOTOS) {
        file.resume();
        rejectOnce(
          httpError(
            413,
            `At most ${MAX_ALBUM_PHOTOS} ${name === "sdrFiles" ? "SDR" : "HDR"} photos are allowed.`
          )
        );
        return;
      }

      try {
        validateImageMetadata(
          info,
          name === "sdrFiles"
            ? SDR_IMAGE_MIME_EXTENSIONS
            : HDR_IMAGE_MIME_EXTENSIONS,
          name === "sdrFiles" ? "SDR" : "HDR"
        );
      } catch (error) {
        file.resume();
        rejectOnce(httpError(415, error.message));
        return;
      }

      fileSequence += 1;
      const originalName = path.basename(String(info.filename || "image"));
      const filename = safeFileName(originalName);
      const tempPath = path.join(tempDir, `${fileSequence}-${filename}`);
      assertInside(tempDir, tempPath);
      const writeStream = fs.createWriteStream(tempPath);
      activeWrites.add(writeStream);

      const currentFile = {
        field: name,
        filename,
        originalName,
        mimeType: String(info.mimeType || "").toLowerCase(),
        tempPath,
        tempDir,
        size: 0
      };
      targetFiles.push(currentFile);

      file.on("data", (chunk) => {
        currentFile.size += chunk.length;
      });
      file.on("limit", () => {
        rejectOnce(
          httpError(
            413,
            `Image ${originalName} exceeds ${MAX_ALBUM_IMAGE_BYTES} bytes.`
          )
        );
      });
      file.on("error", rejectOnce);
      writeStream.on("error", rejectOnce);
      writeStream.on("close", () => activeWrites.delete(writeStream));

      pendingWrites.push(
        new Promise((resolveWrite, rejectWrite) => {
          writeStream.on("finish", resolveWrite);
          writeStream.on("error", rejectWrite);
        })
      );

      file.pipe(writeStream);
    });

    busboy.on("filesLimit", () => {
      rejectOnce(
        httpError(
          413,
          `At most ${MAX_ALBUM_PHOTOS} SDR/HDR photo pairs are allowed.`
        )
      );
    });
    busboy.on("fieldsLimit", () =>
      rejectOnce(httpError(413, "Too many album upload fields."))
    );
    busboy.on("partsLimit", () =>
      rejectOnce(httpError(413, "Too many album upload parts."))
    );
    busboy.on("error", (error) => {
      rejectOnce(httpError(400, `Invalid multipart request: ${error.message}`));
    });
    busboy.on("finish", async () => {
      if (settled) {
        return;
      }

      try {
        await Promise.all(pendingWrites);
        for (const file of [...files.sdrFiles, ...files.hdrFiles]) {
          await assertAlbumImageContents(file);
        }
        settled = true;
        removeRequestListeners();
        resolve({ fields, files, tempDir });
      } catch (error) {
        rejectOnce(error);
      }
    });

    req.once("aborted", onRequestAborted);
    req.pipe(busboy);
  });
}

async function assertAlbumImageContents(file) {
  if (!file.size) {
    throw httpError(400, `Image ${file.originalName} is empty.`);
  }

  const handle = await fsp.open(file.tempPath, "r");
  const signature = Buffer.alloc(64);
  let bytesRead = 0;
  try {
    ({ bytesRead } = await handle.read(signature, 0, signature.length, 0));
  } finally {
    await handle.close();
  }

  const detectedMimeType = detectImageMime(
    signature.subarray(0, bytesRead)
  );
  if (detectedMimeType !== file.mimeType) {
    throw httpError(
      415,
      `Image ${file.originalName} does not match its declared MIME type.`
    );
  }
}

function normalizeArticleUpload(fields, files) {
  const title = String(fields.title || "").trim();
  const slug = String(fields.slug || "").trim();
  const content = String(fields.content || "");
  const category = String(fields.category || "").trim() || null;
  const published = parseArticlePublished(fields.published);
  const articleId = parseArticleId(fields.articleId);
  const removeCover = parseArticleFlag(fields.removeCover, "removeCover");

  if (!title) {
    throw httpError(400, "title is required.");
  }
  if (title.length > 200) {
    throw httpError(400, "title must be 200 characters or fewer.");
  }
  if (!slug) {
    throw httpError(400, "slug is required.");
  }
  if (slug.length > 200) {
    throw httpError(400, "slug must be 200 characters or fewer.");
  }
  validateSlug(slug);
  if (Buffer.byteLength(content, "utf8") > MAX_ARTICLE_MARKDOWN_BYTES) {
    throw httpError(413, `Markdown exceeds ${MAX_ARTICLE_MARKDOWN_BYTES} bytes.`);
  }
  if (published && !hasArticleBody(content)) {
    throw httpError(400, "content is required when publishing an article.");
  }
  if (category && category.length > 100) {
    throw httpError(400, "category must be 100 characters or fewer.");
  }
  if (files.cover && removeCover) {
    throw httpError(400, "cover and removeCover cannot be submitted together.");
  }

  const tags = parseArticleTags(fields.tags);
  const inlineImages = normalizeInlineImageManifest(
    fields.inlineImageManifest,
    files.inlineImages,
    content
  );

  return {
    title,
    slug,
    content,
    category,
    tags,
    published,
    articleId,
    removeCover,
    cover: files.cover,
    inlineImages: inlineImages.files,
    imageTargets: inlineImages.targets
  };
}

function parseArticleId(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const normalized = String(value).trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    throw httpError(400, "articleId must be a positive integer.");
  }

  const articleId = Number(normalized);
  if (!Number.isSafeInteger(articleId)) {
    throw httpError(400, "articleId is outside the supported range.");
  }

  return articleId;
}

function parseArticleFlag(value, fieldName) {
  if (value === undefined || value === null || value === "") {
    return false;
  }

  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }

  throw httpError(400, `${fieldName} must be true or false.`);
}

function parseArticlePublished(value) {
  if (value === undefined || value === null || value === "") {
    return false;
  }

  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on", "published"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off", "draft"].includes(normalized)) {
    return false;
  }

  throw httpError(400, "published must be true or false.");
}

function parseArticleTags(value) {
  if (!value) {
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw httpError(400, "tags must be a JSON array of strings.");
  }

  if (!Array.isArray(parsed)) {
    throw httpError(400, "tags must be a JSON array of strings.");
  }
  if (parsed.length > 30) {
    throw httpError(400, "At most 30 tags are allowed.");
  }

  const tags = [];
  const seen = new Set();
  for (const valueItem of parsed) {
    if (typeof valueItem !== "string") {
      throw httpError(400, "Every tag must be a string.");
    }
    const tag = valueItem.trim();
    if (!tag) {
      continue;
    }
    if (tag.length > 64) {
      throw httpError(400, "Each tag must be 64 characters or fewer.");
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
  }

  return tags;
}

function normalizeInlineImageManifest(rawManifest, inlineFiles, content) {
  let manifest = [];
  if (rawManifest) {
    try {
      manifest = JSON.parse(rawManifest);
    } catch {
      throw httpError(400, "inlineImageManifest must be valid JSON.");
    }
  }

  if (!Array.isArray(manifest)) {
    throw httpError(400, "inlineImageManifest must be a JSON array.");
  }
  if (manifest.length !== inlineFiles.length) {
    throw httpError(400, "inlineImageManifest must contain one entry per inlineImages file.");
  }

  const normalized = [];
  const manifestKeys = new Set();
  for (const [index, item] of manifest.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw httpError(400, `inlineImageManifest entry ${index + 1} is invalid.`);
    }

    const key = String(item.key || "").trim();
    const name = String(item.name || inlineFiles[index].originalName).trim();
    const alt = String(item.alt || "").trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(key)) {
      throw httpError(400, `inline image key ${key || index + 1} is invalid.`);
    }
    if (manifestKeys.has(key)) {
      throw httpError(400, `inline image key ${key} is duplicated.`);
    }
    if (name.length > 255 || alt.length > 300) {
      throw httpError(400, `inline image metadata for ${key} is too long.`);
    }

    manifestKeys.add(key);
    normalized.push({ key, name, alt, file: inlineFiles[index] });
  }

  // Keep the spans parsed from the multipart body: its CRLF offsets also apply
  // after the uploads complete. The editor uses the same Markdown grammar.
  const { parseMarkdownImages, hasMisplacedImageTarget } = require("../../../shared/markdown-images.mjs");
  const index = parseMarkdownImages(content);
  for (const key of index.byKey.keys()) {
    if (!manifestKeys.has(key)) throw httpError(400, `Markdown references unknown inline image key ${key}.`);
  }
  if (hasMisplacedImageTarget(content, index)) {
    throw httpError(400, "article-image placeholders must be image destinations or definitions used by an image.");
  }
  for (const key of manifestKeys) {
    if (!index.byKey.has(key)) throw httpError(400, `Inline image ${key} is not referenced by the Markdown content.`);
  }
  return { files: normalized, targets: index.targets };
}

function replaceInlineImagePlaceholders(content, uploadedImages, targets) {
  if (!targets.length) return content;
  const { replaceArticleImageUrls } = require("../../../shared/markdown-images.mjs");
  const urls = new Map(uploadedImages.map(image => [image.key, image.url]));
  for (const target of targets) {
    if (!urls.get(target.key)) throw httpError(400, `Inline image ${target.key} could not be resolved.`);
  }
  return replaceArticleImageUrls(content, targets, urls);
}

function normalizeUpload(fields) {
  const title = String(fields.title || "").trim();
  const slug = String(fields.slug || "").trim();
  const masterType = String(fields.masterType || fields.type || "sdr").trim();
  const sourceKind = String(fields.sourceKind || fields.source_kind || "embedded").trim();

  if (!title) {
    throw httpError(400, "title is required.");
  }

  if (!slug) {
    throw httpError(400, "slug is required.");
  }

  validateSlug(slug);

  if (!MASTER_TYPES.has(masterType)) {
    throw httpError(400, `masterType must be one of: ${Array.from(MASTER_TYPES).join(", ")}.`);
  }

  if (!SOURCE_KINDS.has(sourceKind)) {
    throw httpError(400, `sourceKind must be one of: ${Array.from(SOURCE_KINDS).join(", ")}.`);
  }

  const mode = fields.mode === "transcode" ? "transcode" : "copy";
  if (!["copy", "transcode"].includes(mode)) {
    throw httpError(400, "mode must be copy or transcode.");
  }

  return {
    title,
    slug,
    description: fields.description || "",
    category: fields.category || null,
    tags: parseTags(fields.tags),
    published: parseBoolean(fields.published, false),
    sourceKind,
    masterType,
    label: fields.label || defaultLabel(masterType),
    isDefault: parseBoolean(fields.isDefault, masterType === "sdr"),
    overwrite: parseBoolean(fields.overwrite, false),
    mode,
    processingMode: mode,
    isDerivative: parseBoolean(fields.isDerivative || fields.is_derivative, false),
    derivedFromMasterId: parseNullableInteger(
      fields.derivedFromMasterId || fields.derived_from_master_id
    ),
    conversionIntent: fields.conversionIntent || fields.conversion_intent || null,
    conversionLutOrFilter:
      fields.conversionLutOrFilter || fields.conversion_lut_or_filter || null,
    codec: fields.codec || null,
    colorSpace: fields.colorSpace || fields.color_space || null,
    transferFunction:
      fields.transferFunction || fields.transfer_function || null,
    bitDepth: parseInteger(fields.bitDepth || fields.bit_depth),
    resolutionWidth: parseInteger(fields.resolutionWidth || fields.resolution_width),
    resolutionHeight: parseInteger(fields.resolutionHeight || fields.resolution_height),
    bitrateMbps: parseDecimal(fields.bitrateMbps || fields.bitrate_mbps),
    notes: fields.notes || null
  };
}

function defaultLabel(masterType) {
  return {
    sdr: "SDR",
    hdr10: "HDR10",
    hlg: "HLG",
    dolby_vision: "Dolby Vision",
    custom: "Custom"
  }[masterType];
}

function defaultCodec(masterType, mode) {
  if (mode === "copy" || masterType !== "sdr") {
    return "HEVC / H.265";
  }

  return "H.264 / AVC";
}

function defaultColorSpace(masterType) {
  return masterType === "sdr" ? "BT.709" : "BT.2020";
}

function defaultTransferFunction(masterType) {
  if (masterType === "hlg") {
    return "HLG";
  }

  return masterType === "sdr" ? "BT.709" : "PQ / ST2084";
}

async function moveSourceFile(file, metadata, pendingImports) {
  if (!file) {
    throw httpError(400, "Missing source video file.");
  }

  const root = videoStorage.workingRoot(metadata.storageTargetId);
  const sourceDir = path.join(root, metadata.slug, "source");
  const sourcePath = path.join(sourceDir, `${Date.now()}-${crypto.randomUUID()}-${file.filename}`);

  assertInside(root, sourceDir);
  assertInside(root, sourcePath);

  await fsp.mkdir(sourceDir, { recursive: true });
  await moveUploadFile(file.tempPath, sourcePath);
  pendingImports?.push(sourcePath);

  return sourcePath;
}

async function inspectUploadedPackage(files, metadata) {
  if (!files?.length) throw httpError(400, "Missing Dolby Vision master package files.");
  if (metadata.sourceKind !== "master_package") return null;
  return inspectImfPackage(files.map(file => ({
    ...file, filename: file.originalName || file.filename, packagePath: file.tempPath
  })));
}

async function moveMasterPackageFiles(files, metadata, { sourceImf, pendingImports } = {}) {
  if (sourceImf === undefined) sourceImf = await inspectUploadedPackage(files, metadata);
  // Multipart staging uses sanitized temporary names. The package archive
  // must retain the original names referenced by the playlists, including
  // extensionless directories such as "720p" and Unicode paths.
  const hls = metadata.sourceKind === "hls_package";
  const names = files.map(file => (file.originalName || file.filename).replaceAll("\\", "/"));
  if (hls) validateHlsPaths(names);
  // Each source archive is immutable, including when replacing its playback rendition.
  const root = videoStorage.workingRoot(metadata.storageTargetId);
  const packageDir = path.join(root, metadata.slug, "source-package", crypto.randomUUID());
  assertInside(root, packageDir);

  await fsp.mkdir(packageDir, { recursive: true });
  // Register the directory before the first move, including partial archives.
  pendingImports?.push(packageDir);

  const movedFiles = [];
  const destinations = new Set();
  for (const [index, file] of files.entries()) {
    let relative = names[index];
    if (sourceImf) relative = imfPackageRelativePath(relative);
    else if (!hls) relative = safeRelativePath(file.filename);
    // Reject case aliases too: deployments may use a case-insensitive filesystem.
    const collisionKey = relative.normalize("NFC").toLowerCase();
    if (destinations.has(collisionKey)) throw httpError(422, "Package filenames collide after normalization.");
    destinations.add(collisionKey);
    const targetPath = path.join(packageDir, relative);
    assertInside(packageDir, targetPath);
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await moveUploadFile(file.tempPath, targetPath);
    movedFiles.push({
      ...file,
      filename: sourceImf || hls ? names[index] : file.filename,
      packagePath: targetPath,
      packageRelativePath: relative
    });
  }

  const imf = sourceImf ? await inspectImfPackage(movedFiles) : null;
  const primary = imf ? movedFiles.find(file => file.packagePath === imf.video.path) :
    metadata.sourceKind === "hls_package"
      ? selectHlsPackagePrimary(movedFiles)
      : selectMasterPackagePrimary(movedFiles);
  if (!primary) {
    throw httpError(
      400,
      metadata.sourceKind === "hls_package"
        ? "No HLS playlist was found in the package. Include a master.m3u8 multivariant playlist."
        : "No primary video essence was found in the master package. Include MP4, MOV, MXF, MKV, HEVC, H265, or 265 files."
    );
  }

  return {
    sourcePath: primary.packagePath,
    packageDir,
    files: movedFiles,
    imf,
    sidecars: movedFiles.filter((file) => isDolbySidecar(file.packagePath))
  };
}

function selectMasterPackagePrimary(files) {
  const priorities = [".mp4", ".mov", ".mkv", ".hevc", ".h265", ".265", ".mxf"];
  return [...files]
    .filter((file) => priorities.includes(path.extname(file.packagePath).toLowerCase()))
    .sort((a, b) => {
      const scoreA = masterPackagePrimaryScore(a, priorities);
      const scoreB = masterPackagePrimaryScore(b, priorities);
      if (scoreA !== scoreB) {
        return scoreA - scoreB;
      }

      return a.packageRelativePath.localeCompare(b.packageRelativePath);
    })[0];
}

function selectHlsPackagePrimary(files) {
  const playlists = [...files]
    .filter((file) => path.extname(file.packagePath).toLowerCase() === ".m3u8")
    .sort((a, b) => hlsPlaylistScore(a) - hlsPlaylistScore(b));

  return playlists[0] || null;
}

function hlsPlaylistScore(file) {
  const relative = file.packageRelativePath.replace(/\\/g, "/").toLowerCase();
  const basename = path.basename(relative);
  let score = relative.split("/").length * 20;

  if (basename === "master.m3u8") {
    score -= 100;
  }

  if (basename.includes("media") || basename.includes("stream")) {
    score -= 20;
  }

  return score;
}

function masterPackagePrimaryScore(file, priorities) {
  const ext = path.extname(file.packagePath).toLowerCase();
  const basename = path.basename(file.packagePath).toLowerCase();
  let score = priorities.indexOf(ext) * 100;

  if (ext === ".mxf") {
    if (basename.startsWith("video_") || basename.includes("mainimage")) {
      score -= 40;
    }

    if (basename.startsWith("audio_") || basename.includes("audio")) {
      score += 80;
    }

    if (basename.startsWith("dolby_") || basename.includes("isxd")) {
      score += 120;
    }
  }

  return score;
}

function isDolbySidecar(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const basename = path.basename(filePath).toLowerCase();
  return (
    [".xml", ".json", ".txt", ".rpu", ".bin"].includes(ext) ||
    (ext === ".mxf" && (basename.startsWith("dolby_") || basename.includes("isxd")))
  );
}

async function prepareOutputDir(metadata) {
  const typeSegment = metadata.masterType.replace("_", "-");
  const labelSegment = safePathSegment(metadata.label || defaultLabel(metadata.masterType), "master");
  const versionSegment = `${Date.now()}-${labelSegment}`;
  const root = videoStorage.workingRoot(metadata.storageTargetId);
  const outputDir = path.join(root, metadata.slug, typeSegment, versionSegment);
  assertInside(root, outputDir);

  if (fs.existsSync(outputDir)) {
    const entries = await fsp.readdir(outputDir);
    if (entries.length > 0) {
      throw httpError(409, `HLS output directory already exists and is not empty: ${outputDir}`);
    }
  }

  await fsp.mkdir(outputDir, { recursive: true });
  return outputDir;
}

async function probeMediaStreams(sourcePath) {
  return withLocalHlsInput(sourcePath, readMediaStreams);
}

async function readMediaStreams(inputPath) {
  const localHls = path.extname(inputPath).toLowerCase() === ".m3u8";
  const { stdout } = await runProcess(FFPROBE_PATH, [
    "-v", "error", "-show_streams", "-show_data", "-show_entries", "stream:format=format_name", "-of", "json",
    localHls ? path.basename(inputPath) : inputPath
  ], localHls ? { cwd: path.dirname(inputPath) } : {});
  const result = JSON.parse(stdout);
  return (result.streams || []).map(stream => ({ ...stream, container_format: result.format?.format_name }));
}

async function withLocalHlsInput(sourcePath, processInput) {
  if (path.extname(sourcePath).toLowerCase() !== ".m3u8") return processInput(sourcePath);
  const root = mediaContext.getStore()?.workerRoot || videoStorage.rootForFile(sourcePath);
  const copies = new Map();
  const created = [];
  async function copyPlaylist(playlistPath) {
    assertInside(root, playlistPath);
    if (copies.has(playlistPath)) return copies.get(playlistPath);
    const text = await fsp.readFile(playlistPath, "utf8");
    const copyPath = path.join(path.dirname(playlistPath), `.hls-read-${crypto.randomUUID()}.m3u8`);
    copies.set(playlistPath, copyPath);
    async function localUri(uri) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(uri)) {
        if (mediaContext.getStore()?.workerRoot) throw httpError(422, "Worker HLS inputs must use local files.");
        return uri;
      }
      const filePath = localHlsPath(playlistPath, uri, root);
      const inputPath = path.extname(filePath).toLowerCase() === ".m3u8" ? await copyPlaylist(filePath) : filePath;
      // Local file protocols treat ?v=... as part of the filename. HTTP URIs stay intact.
      return path.relative(path.dirname(copyPath), inputPath).replace(/\\/g, "/");
    }
    const lines = [];
    for (const rawLine of text.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (line && !line.startsWith("#")) line = await localUri(line);
      else {
        for (const match of [...line.matchAll(/URI="([^"]+)"/g)]) {
          line = line.replace(match[0], `URI="${await localUri(match[1])}"`);
        }
      }
      lines.push(line);
    }
    await fsp.writeFile(copyPath, lines.join("\n"), { encoding: "utf8", flag: "wx" });
    created.push(copyPath);
    return copyPath;
  }
  try {
    return await processInput(await copyPlaylist(path.resolve(sourcePath)));
  } finally {
    await Promise.all(created.map(filePath => fsp.unlink(filePath).catch(() => {})));
  }
}

async function probeContainerColor(sourcePath, video) {
  if (path.extname(sourcePath).toLowerCase() !== ".m3u8") {
    if (!video.container_format?.split(",").includes("mov")) return [];
    return readVideoSampleEntries(sourcePath, Number(video.id));
  }
  const root = videoStorage.rootForFile(sourcePath);
  const playlist = await primaryMediaPlaylistPath(sourcePath, root);
  const text = await fsp.readFile(playlist, "utf8");
  if (!text.includes("#EXT-X-MAP:")) return [];
  const lines = text.split(/\r?\n/);
  const descriptions = [];
  const inspected = new Set();
  let previousSegmentRange;
  let segmentRange;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("#EXT-X-BYTERANGE:")) segmentRange = line.slice(17);
    const map = line.startsWith("#EXT-X-MAP:") ? parseHlsAttributeList(line.slice(11)) : null;
    if (!line || (!map && line.startsWith("#"))) continue;
    if (map && !map.URI) throw httpError(422, "HLS initialization map is missing its URI.");
    const file = localHlsPath(playlist, map ? map.URI : line, root);
    const bounds = map ? map.BYTERANGE : segmentRange;
    let range;
    if (bounds) {
      const [count, offset] = bounds.split("@");
      const start = offset === undefined && previousSegmentRange?.file === file ? previousSegmentRange.end : Number(offset);
      const length = Number(count);
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length <= 0) {
        throw httpError(422, "Invalid HLS byte range while reading video color metadata.");
      }
      range = { start, length };
    }
    if (!map) {
      // An implicit offset follows the previous media segment, even across an EXT-X-MAP.
      previousSegmentRange = range ? { file, end: range.start + range.length } : undefined;
      segmentRange = undefined;
      continue;
    }
    const key = JSON.stringify([file, range]);
    if (inspected.has(key)) continue;
    inspected.add(key);
    for (const entry of await readVideoSampleEntries(file, 0, range)) {
      descriptions.push({ ...entry, initialization: map.URI, byteRange: range ?? null });
    }
  }
  return descriptions;
}

async function probeVideo(sourcePath, masterType) {
  // All probes of this input share one normalized, private HLS playlist.
  // Container metadata still refers to the original map and byte ranges.
  return withLocalHlsInput(sourcePath, async inputPath => {
    const streams = await readMediaStreams(inputPath);
    const video = streams.find(stream => stream.codec_type === "video");
    if (!video) return {};
    const localHls = path.extname(inputPath).toLowerCase() === ".m3u8";
    const input = localHls ? path.basename(inputPath) : inputPath;
    const options = localHls ? { cwd: path.dirname(inputPath) } : {};
    // HDR SEI is commonly attached to decoded frames rather than stream metadata.
    const dovi = extractDolbyVisionMetadata(video);
    if (HDR_MASTER_TYPES.has(masterType) || dovi.profile || ["smpte2084", "arib-std-b67"].includes(video.color_transfer)) {
      const { stdout } = await runProcess(FFPROBE_PATH, [
        "-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#32",
        "-show_frames", "-show_entries", "frame=side_data_list,color_primaries,color_transfer,color_space,color_range,chroma_location,pix_fmt", "-of", "json",
        input
      ], options);
      const frameData = JSON.parse(stdout).frames || [];
      const elementary = await probeElementaryColor(input, video.codec_name, runProcess, FFMPEG_PATH, FFPROBE_PATH, options);
      const container = await probeContainerColor(sourcePath, video);
      video.color_evidence = colorEvidence(video, frameData, container, elementary);
      const sideData = [...(video.side_data_list || [])];
      video.dovi_frame_metadata_present = frameData.some(frame => (frame.side_data_list || [])
        .some(item => item.side_data_type === "Dolby Vision Metadata"));
      for (const frame of frameData) {
        for (const item of frame.side_data_list || []) {
          if (/mastering display|content light/i.test(item.side_data_type || "") &&
              !sideData.some(existing => existing.side_data_type === item.side_data_type)) sideData.push(item);
        }
      }
      video.side_data_list = sideData;
    }
    if (dovi.profile && isHevcCodec(video.codec_name)) {
      // Hash actual RPU payloads across the entire stream, including local HLS.
      video.dovi_rpu_integrity = await hashDolbyRpu(FFMPEG_PATH, input, {
        ...options, inputOptions: mediaInputArgs(inputPath, Boolean(mediaContext.getStore()?.workerRoot)),
        signal: mediaContext.getStore()?.signal, timeoutMs: VIDEO_SDR_PROCESS_TIMEOUT_MS
      });
    }
    return { ...video, audio_streams: streams.filter(stream => stream.codec_type === "audio") };
  });
}

async function generateHls(sourcePath, outputDir, metadata, probe = {}, videoOnly = false) {
  const masterPlaylistPath = path.join(outputDir, "master.m3u8");
  const tracks = videoOnly ? [] : probe.audio_streams || [];
  const separate = tracks.length > 1;
  const timing = { ffprobe: FFPROBE_PATH, threads: resourceLimits.ffmpegThreads,
    signal: mediaContext.getStore()?.signal, timeout: VIDEO_SDR_PROCESS_TIMEOUT_MS };
  // At low rates a single AAC priming frame can exceed the sync budget.
  // Resample only affected tracks, preserving all channel layouts and ordering.
  const sampleRates = tracks.flatMap((track, i) =>
    Number(track.sample_rate) < 24000 ? ["-ar:a:" + i, "48000"] : []);
  const videoName = separate ? "media_0.m3u8" : "media.m3u8";
  const mediaPlaylistPath = path.join(outputDir, videoName);
  const output = { masterPlaylistPath, mediaPlaylistPath, sourcePath };
  const mux = [];
  if (separate) {
    // One mux operation keeps all streams on the same clock. HLS clients
    // select alternate renditions via EXT-X-MEDIA, not by track order in TS.
    const selected = Math.max(0, tracks.findIndex(track => track.disposition?.default));
    const audioPlaylists = tracks.map((_, i) => "media_" + (i + 1) + ".m3u8");
    output.audioPlaylists = audioPlaylists;
    output.variants = [{ uri: videoName, attributes: { AUDIO: "audio" } }];
    output.masterTags = ["#EXTM3U", "#EXT-X-VERSION:7"];
    tracks.forEach((track, i) => {
      const code = track.tags?.language;
      const language = code && code !== "und" && /^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(code) ? ',LANGUAGE="' + code + '"' : "";
      const flags = i === selected ? "DEFAULT=YES,AUTOSELECT=YES" : "DEFAULT=NO,AUTOSELECT=NO";
      output.masterTags.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio ${i+1}"${language},${flags},URI="${audioPlaylists[i]}"`);
    });
    mux.push("-var_stream_map", ["v:0", ...tracks.map((_, i) => "a:" + i)].join(" "), "-avoid_negative_ts", "disabled");
  }
  if (videoOnly) mux.push("-avoid_negative_ts", "disabled");
  const fragmented = metadata.mode === "copy" || separate || videoOnly;
  if (fragmented) {
    // Older FFmpeg builds sometimes substitute a single tick for a video
    // sample's duration. At a fragment cut this changes the following DTS/PTS.
    // Keep both timestamps and use the decode interval, even for VFR.
    mux.push("-bsf:v", "setts=pts=PTS:dts=DTS:duration='if(gt(NEXT_DTS,DTS),NEXT_DTS-DTS,if(eq(DURATION,1)*gt(N,0),DTS-PREV_INDTS,DURATION))'",
      "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", separate ? "init_%v.mp4" : "init.mp4");
  }
  const stem = separate ? "segment_%v_%03d" : "segment_%03d";
  mux.push("-hls_time", "4", "-hls_playlist_type", "vod", "-hls_flags", "independent_segments",
    "-hls_segment_filename", path.join(outputDir, stem + (fragmented ? ".m4s" : ".ts")),
    separate ? path.join(outputDir, "media_%v.m3u8") : mediaPlaylistPath);

  if (metadata.mode === "copy") {
    const args = [
      "-y",
      "-i",
      sourcePath,
      "-map",
      "0:v:0",
      "-map",
      "0:a?",
      "-c:v",
      "copy"
    ];

    const dovi = extractDolbyVisionMetadata(probe);
    if (isHevcCodec(probe.codec_name)) {
      args.push("-tag:v", Number(dovi.profile) === 5 && dovi.rpuPresent ? "dvh1" : "hvc1");
    }

    const isHdr = HDR_MASTER_TYPES.has(metadata.masterType) || Boolean(dovi.profile) ||
      ["arib-std-b67", "smpte2084"].includes(probe.color_transfer);
    // movenc otherwise omits an explicit P5 colr when its CICP values are all 2.
    const writeColr = isHdr && probe.color_evidence?.container.some(entry => entry.colr);
    // The HLS playlist indexes the fragments. A local DASH sidx can rewrite
    // the first PTS of an open GOP in both SDR and HDR copies.
    args.push("-hls_segment_options", `movflags=+skip_sidx${writeColr ? "+write_colr" : ""}`);
    if (isHdr && !separate) args.push("-avoid_negative_ts", "disabled");

    args.push("-c:a", "aac", "-b:a", "192k", ...sampleRates, "-strict", "unofficial", ...mux);
    await runProcess(FFMPEG_PATH, args, { cwd: outputDir, stage: "packaging", duration: probe.duration });
    const timeline = await normalizeGeneratedHls(output, sourcePath, probe, timing);
    if (timeline.leading && !isHdr && isHevcCodec(probe.codec_name)) {
      // A seek into HEVC leading pictures can reset the decoder even when
      // sequential playback is perfect. Retain the bit-exact copy as the first
      // variant and supply a closed-GOP AVC option, sharing alternate audio.
      const dir = path.join(outputDir, "avc");
      await fsp.mkdir(dir, { recursive: true });
      const avc = await generateHls(sourcePath, dir, { ...metadata, mode: "transcode" }, probe, separate);
      output.variants ??= [{ uri: videoName, attributes: {} }];
      output.variants.push({ uri: "avc/media.m3u8", attributes: separate ? { AUDIO: "audio" } : {},
        conversion: avc.conversion });
    }
    await alignTargetDurations(output);
    return output;
  }

  if (HDR_MASTER_TYPES.has(metadata.masterType)) {
    throw httpError(
      422,
      `${metadata.masterType} masters must use mode=copy. Create HDR/SDR compatibility versions as separate derivative masters with an explicit conversion pipeline.`
    );
  }

  const transcodeFilter = buildSdrTranscodeFilter(buildColorContract(probe, metadata));
  const transcodeEngine = transcodeFilter.startsWith("libplacebo=") ? "libplacebo" : "zscale";
  if (!(await availableVideoSdrFilters()).has(transcodeEngine)) {
    throw httpError(422, `SDR conversion requires FFmpeg with ${transcodeEngine}${transcodeEngine === "libplacebo" ? " and working Vulkan" : ""}.`);
  }
  const args = [
    "-y",
    ...(transcodeEngine === "libplacebo" ? ["-init_hw_device", "vulkan"] : []),
    "-i",
    sourcePath,
    "-map",
    "0:v:0",
    ...(videoOnly ? ["-an"] : ["-map", "0:a?"]),
    "-vf",
    transcodeFilter,
    // Use a 90 kHz clock for variable frame intervals. Numeric ratios
    // work across FFmpeg versions and leave the audio time base untouched.
    "-fps_mode", "passthrough", "-enc_time_base:v", "1:90000",
    "-c:v",
    "libx264",
    "-x264-params", "open-gop=0",
    "-preset",
    "medium",
    "-crf",
    "20",
    "-pix_fmt",
    "yuv420p",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-colorspace",
    "bt709",
    "-color_range",
    "tv",
    "-chroma_sample_location", "left",
    "-force_key_frames",
    "expr:gte(t,n_forced*4)",
    "-sc_threshold",
    "0",
    ...(videoOnly ? [] : ["-c:a", "aac", "-b:a", "128k", ...sampleRates]),
    ...mux
  ];

  if (TRANSCODE_TYPES.has(metadata.masterType)) {
    await runProcess(FFMPEG_PATH, args, { cwd: outputDir, stage: "transcoding", duration: probe.duration });
    await normalizeGeneratedHls(output, null, probe, timing);
    await alignTargetDurations(output);
    return { ...output, conversion: { engine: transcodeEngine, intent: "sdr_to_bt709", filter: transcodeFilter } };
  }

  throw httpError(400, `Unsupported transcode masterType: ${metadata.masterType}`);
}

function isHevcCodec(codecName) {
  const value = String(codecName || "").toLowerCase();
  return value === "hevc" || value === "h265";
}

async function availableVideoSdrFilters() {
  if (!videoSdrFiltersPromise) {
    videoSdrFiltersPromise = runProcess(FFMPEG_PATH, ["-hide_banner", "-filters"])
      .then(({ stdout }) => new Set(
        // Newer libplacebo supports multiple inputs and is listed as N->V.
        [...stdout.matchAll(/\b(zscale|tonemap|libplacebo)\s+[VN]->V\b/g)]
          .map((match) => match[1])
      ))
      .catch((error) => { videoSdrFiltersPromise = null; throw error; });
  }
  return videoSdrFiltersPromise;
}

async function quarantineStaleSdrMasters(token, metadata, records, beforeWrite) {
  // A replaced source must never fall back to an SDR derived from its previous contents.
  const conversionIntent = metadata.masterType === "dolby_vision" ? AUTO_SDR_CONVERSION : "hdr_to_sdr";
  const previous = await findMastersByIdentity(token, records.project.id, {
    masterType: "sdr", isDerivative: true,
    derivedFromMasterId: records.master.id, conversionIntent
  });
  for (const master of previous) {
    if (master.source_sha256 !== records.master.source_sha256) {
      await beforeWrite?.();
      await directusRequest(`/items/video_masters/${master.id}`, token, {
        method: "PATCH", body: {
          verification_status: "quarantine", is_default: false,
          verification_errors: ["The source HDR master changed; regenerate this SDR version."]
        }
      });
    }
  }
}

function derivativeMetadata(metadata, conversion, parentId) {
  const conversionIntent = metadata.masterType === "dolby_vision" ? AUTO_SDR_CONVERSION : "hdr_to_sdr";
  return {
    ...metadata,
    masterType: "sdr",
    label: `SDR (${metadata.label})`,
    mode: "transcode",
    processingMode: "transcode",
    isDerivative: true,
    derivedFromMasterId: parentId,
    conversionIntent,
    conversionLutOrFilter: conversion.filter,
    overwrite: true,
    resolutionWidth: null,
    resolutionHeight: null,
    bitrateMbps: null,
    notes: conversion.usesDolbyMetadata
      ? "Automatically mapped from Dolby Vision using embedded RPU metadata."
      : "Automatically tone-mapped from the compatible HDR base layer; Dolby Vision RPU metadata is not applied."
  };
}

async function prepareSdrRendition(metadata, sourcePath, probe, sourceContract, parentId) {
  const conversion = buildDolbySdrConversion(sourceContract, await availableVideoSdrFilters());
  const sdrMetadata = derivativeMetadata(metadata, conversion, parentId);
  const conversionIntent = sdrMetadata.conversionIntent;
  const outputDir = await prepareOutputDir(sdrMetadata);
  const sdrPath = path.join(outputDir, "sdr.mp4");
  try {
    await withLocalHlsInput(sourcePath, inputPath => {
      const localHls = path.extname(inputPath).toLowerCase() === ".m3u8";
      return runProcess(FFMPEG_PATH, buildSdrEncodeArgs(localHls ? path.basename(inputPath) : inputPath, sdrPath, conversion), {
        stage: "converting_sdr", duration: probe.duration,
        timeoutMs: VIDEO_SDR_PROCESS_TIMEOUT_MS,
        ...(localHls ? { cwd: path.dirname(inputPath) } : {})
      });
    });
    const sdrProbe = await probeVideo(sdrPath);
    const sdrContract = buildColorContract(sdrProbe, sdrMetadata);
    const errors = [
      ...validateColorContract(sdrMetadata, sdrContract, "SDR conversion"),
      ...validateSdrDerivative(sdrContract, sourceContract, probe)
    ];
    if (errors.length) throwColorContractError(errors);

    const hlsOutput = await generateHls(sdrPath, outputDir, { ...sdrMetadata, mode: "copy" }, sdrProbe);
    const before = path.extname(sourcePath).toLowerCase() === ".m3u8" ? await probeVideo(sourcePath) : probe;
    const finalized = await finalizeHlsOutput(hlsOutput, sdrMetadata, sdrContract, {}, sdrProbe, {
      reference: { path: sourcePath, probe: before, conversion }
    });
    finalized.verification.conversion = {
      intent: conversionIntent,
      engine: conversion.engine,
      filter: conversion.filter,
      usesDolbyMetadata: conversion.usesDolbyMetadata,
      derivedFromMasterId: parentId
    };
    await writeVerificationReport(outputDir, {
      verification: finalized.verification,
      sourceContract,
      convertedContract: sdrContract,
      outputContract: finalized.outputContract
    });

    return { sdrPath, sdrProbe, sdrContract, finalized };
  } catch (error) {
    await fsp.rm(outputDir, { recursive: true, force: true });
    throw error;
  }
}

async function createDolbySdrMaster(metadata, sourcePath, probe, sourceContract, records, onPublished = () => {}, remote) {
  const token = await directusLogin();
  await videoProjects.mutate(records.project.id, () => quarantineStaleSdrMasters(token, metadata, records));
  if (remote?.error) throw httpError(422, remote.error);
  const { sdrPath, sdrProbe, sdrContract, finalized } = remote ||
    await prepareSdrRendition(metadata, sourcePath, probe, sourceContract, records.master.id);
  const sdrMetadata = derivativeMetadata(metadata, finalized.verification.conversion, records.master.id);
  const outputDir = path.dirname(sdrPath);
  let registrationStarted = false;
  try {
    if (remote) {
      // The worker cannot know a CMS ID until the primary has actually been published.
      finalized.verification.conversion.derivedFromMasterId = records.master.id;
      await writeVerificationReport(outputDir, { verification: finalized.verification,
        sourceContract, convertedContract: sdrContract, outputContract: finalized.outputContract });
    }
    // Register only verified SDR output. Reuse the project without uploading its cover again.
    registrationStarted = true;
    const sdrRecords = await createOrUpdateDirectusRecords(
      sdrMetadata, sdrPath, finalized.playlistPath, sdrProbe, {}, {}, {
        project: records.project,
        defaultIfNone: !sdrMetadata.isDefault,
        // Keep the archival source identity when SDR is generated from an IMF's HDR10 intermediate.
        sourceFormat: records.master.source_format,
        sourceHash: records.master.source_sha256,
        sourceContract,
        outputContract: finalized.outputContract,
        sourceProbe: probe,
        outputProbe: finalized.outputProbe,
        verification: finalized.verification
      }
    );
    onPublished(sdrRecords.publication);
    return {
      status: "ready",
      master: sdrRecords.master,
      hlsUrl: mediaUrlFromPath(finalized.playlistPath),
      fileUrl: mediaUrlFromPath(sdrPath),
      colorContract: finalized.outputContract,
      verification: finalized.verification
    };
  } catch (error) {
    // An uncertain CMS write may already reference these files; preserve them for recovery.
    if (!registrationStarted) {
      assertInside(videoStorage.workingRoot(metadata.storageTargetId), outputDir);
      await fsp.rm(outputDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

async function prepareHlsPackageOutput(packageInfo, outputDir, sourceProbes) {
  const sourceRoot = packageInfo.packageDir;
  const sourcePlaylistPath = packageInfo.sourcePath;
  const sourceRelative = path.relative(sourceRoot, sourcePlaylistPath);
  // Playlists are rewritten in the copy. Copy-on-write can share large
  // segments without letting edits propagate into the archived package.
  await fsp.cp(sourceRoot, outputDir, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });

  const copiedSourcePlaylistPath = path.join(outputDir, sourceRelative);
  assertInside(outputDir, copiedSourcePlaylistPath);

  const mediaPlaylistPath = await primaryMediaPlaylistPath(copiedSourcePlaylistPath, outputDir);
  const masterPlaylistPath = path.join(outputDir, "master.m3u8");
  const variants = await copiedHlsVariants(copiedSourcePlaylistPath, outputDir);
  for (const variant of variants) {
    // Retain each input variant's contract so copy verification is not limited to the first rendition.
    const originalPath = localHlsPath(path.join(sourceRoot, "master.m3u8"), variant.uri, sourceRoot);
    const probe = sourceProbes?.get(originalPath) ?? await probeVideo(originalPath);
    variant.sourceContract = buildColorContract(probe, {}, {}, {
      hlsVideoRange: normalizeHlsVideoRange(variant.attributes["VIDEO-RANGE"])
    });
  }
  const masterTags = variants.length ? await copiedHlsMasterTags(copiedSourcePlaylistPath, outputDir) : undefined;

  if (path.resolve(mediaPlaylistPath) === path.resolve(masterPlaylistPath)) {
    const fallbackMediaPath = path.join(outputDir, "media.m3u8");
    await fsp.copyFile(mediaPlaylistPath, fallbackMediaPath);
    return {
      sourcePath: sourcePlaylistPath,
      masterPlaylistPath,
      mediaPlaylistPath: fallbackMediaPath,
      variants,
      masterTags
    };
  }

  return {
    sourcePath: sourcePlaylistPath,
    masterPlaylistPath,
    mediaPlaylistPath,
    variants,
    masterTags
  };
}

async function copiedHlsVariants(masterPlaylistPath, outputDir) {
  const text = await fsp.readFile(masterPlaylistPath, "utf8");
  return parseStreamInfoVariants(text).map((variant) => {
    if (!variant.uri) {
      return null;
    }

    return {
      attributes: variant.attributes,
      uri: rebaseHlsUri(masterPlaylistPath, variant.uri, outputDir)
    };
  }).filter(Boolean);
}

function localHlsPath(playlistPath, uri, rootDir) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(uri) || path.isAbsolute(uri)) {
    throw httpError(422, `HLS packages must contain local media references: ${uri}`);
  }
  let decoded;
  try { decoded = decodeURIComponent(stripUriQuery(uri)); }
  catch { throw httpError(422, `Invalid HLS media URI: ${uri}`); }
  const filePath = path.resolve(path.dirname(playlistPath), decoded);
  assertInside(rootDir, filePath);
  if (!hlsResourceType(filePath)) throw httpError(422, `Unsupported HLS resource extension: ${uri}`);
  return filePath;
}

function rebaseHlsUri(playlistPath, uri, outputDir) {
  // Remote session keys may be retained; media references are checked separately.
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(uri)) return uri;
  const filePath = localHlsPath(playlistPath, uri, outputDir);
  const suffix = uri.slice(stripUriQuery(uri).length);
  return path.relative(outputDir, filePath).split(path.sep).map(encodeURIComponent).join("/") + suffix;
}

async function copiedHlsMasterTags(masterPlaylistPath, outputDir) {
  const text = await fsp.readFile(masterPlaylistPath, "utf8");
  return text.split(/\r?\n/).map(line => line.trim())
    .filter(line => line.startsWith("#") && !line.startsWith("#EXT-X-STREAM-INF:"))
    .map(line => line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${rebaseHlsUri(masterPlaylistPath, uri, outputDir)}"`));
}

async function primaryMediaPlaylistPath(playlistPath, rootDir) {
  const text = await fsp.readFile(playlistPath, "utf8");
  const variantUris = parseVariantUris(text);
  if (!variantUris.length) {
    return playlistPath;
  }

  const variantPath = localHlsPath(playlistPath, variantUris[0], rootDir);
  return variantPath;
}

function parseVariantUris(playlistText) {
  return parseStreamInfoVariants(playlistText).map(variant => variant.uri).filter(Boolean);
}

function parseStreamInfoVariants(playlistText) {
  const lines = playlistText.split(/\r?\n/);
  const variants = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) {
      continue;
    }

    let uri = null;
    for (const candidate of lines.slice(index + 1)) {
      const next = candidate.trim();
      if (next.startsWith("#EXT-X-STREAM-INF:")) break;
      if (next && !next.startsWith("#")) {
        uri = next;
        break;
      }
    }
    variants.push({
      attributes: parseHlsAttributeList(line.slice("#EXT-X-STREAM-INF:".length)),
      uri
    });
  }

  return variants;
}

function parseHlsAttributeList(text) {
  const attributes = {};
  let current = "";
  let quoted = false;
  const parts = [];

  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
    }

    if (char === "," && !quoted) {
      parts.push(current);
      current = "";
      continue;
    }

    current += char;
  }

  if (current) {
    parts.push(current);
  }

  for (const part of parts) {
    const separator = part.indexOf("=");
    if (separator === -1) {
      continue;
    }

    const key = part.slice(0, separator).trim().toUpperCase();
    const value = part.slice(separator + 1).trim().replace(/^"|"$/g, "");
    attributes[key] = value;
  }

  return attributes;
}

function stripUriQuery(uri) {
  return uri.split("?")[0].split("#")[0];
}

function normalizeHlsVideoRange(value) {
  const text = String(value ?? "").trim().toUpperCase();
  return ["SDR", "PQ", "HLG"].includes(text) ? text : null;
}

async function inspectHlsPackage(packageInfo, metadata, sidecar = {}) {
  const playlistPath = packageInfo.sourcePath;
  const playlistText = await fsp.readFile(playlistPath, "utf8");
  const variants = parseStreamInfoVariants(playlistText);

  if (!variants.length) {
    throwColorContractError([
      "hls_package: master.m3u8 must be a multivariant playlist with EXT-X-STREAM-INF and VIDEO-RANGE."
    ]);
  }

  const inspected = [];
  const probes = new Map();
  const errors = [];

  for (const variant of variants) {
    if (!variant.uri) {
      errors.push("hls_package: EXT-X-STREAM-INF is missing its media playlist URI.");
      continue;
    }

    const videoRange = normalizeHlsVideoRange(variant.attributes["VIDEO-RANGE"]);
    if (!videoRange) {
      errors.push(`hls_package: ${variant.uri} is missing VIDEO-RANGE.`);
    }

    const variantPath = localHlsPath(playlistPath, variant.uri, packageInfo.packageDir);
    // Multiple stream entries can share one video and differ only by audio
    // group. Keep this cache local to the immutable source of this upload.
    const probe = probes.get(variantPath) ?? await probeVideo(variantPath, metadata.masterType);
    probes.set(variantPath, probe);
    const contract = buildColorContract(probe, metadata, sidecar, {
      hlsVideoRange: videoRange
    });
    errors.push(...validateColorContract(metadata, contract, `hls_package ${variant.uri}`));
    inspected.push({
      uri: variant.uri,
      path: variantPath,
      attributes: variant.attributes,
      probe,
      contract
    });
  }

  const primary = inspected[0];
  if (!primary) {
    errors.push("hls_package: no probeable media playlist was found.");
  }

  if (primary) {
    for (const item of inspected.slice(1)) {
      errors.push(
        ...compareHlsVariantContracts(primary.contract, item.contract).map(
          (message) => `hls_package ${item.uri}: ${message}`
        )
      );
    }
  }

  if (errors.length) {
    throwColorContractError(errors);
  }

  return {
    playlistPath,
    primaryMediaPlaylistPath: primary.path,
    probes,
    probe: primary.probe,
    contract: primary.contract,
    variants: inspected.map((item) => ({
      uri: item.uri,
      videoRange: item.contract.hlsVideoRange,
      colorPrimaries: item.contract.colorPrimaries,
      colorTransfer: item.contract.colorTransfer,
      matrixCoefficients: item.contract.matrixCoefficients,
      colorRange: item.contract.colorRange,
      bitDepth: item.contract.bitDepth,
      displayGamut: item.contract.displayGamut
    }))
  };
}

function compareHlsVariantContracts(base, next) {
  const fields = [
    "bitDepth",
    "colorPrimaries",
    "displayGamut",
    "colorTransfer",
    "matrixCoefficients",
    "colorRange",
    "hlsVideoRange"
  ];
  const errors = [];

  for (const field of fields) {
    if ((base[field] ?? null) !== (next[field] ?? null)) {
      errors.push(`${field} differs across HLS variants.`);
    }
  }

  return errors;
}

async function stampHlsPlaylist(playlistPath) {
  const version = Date.now();
  const text = await fsp.readFile(playlistPath, "utf8");
  const stamped = text
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith("#EXT-X-MAP:")) {
        return line.replace(/URI="([^"?]+)"/, `URI="$1?v=${version}"`);
      }

      if (!line.startsWith("#") && /\.(?:ts|m4s)$/.test(line)) {
        return `${line}?v=${version}`;
      }

      return line;
    })
    .join("\n");

  await fsp.writeFile(playlistPath, stamped);
}

async function finalizeHlsOutput(output, metadata, sourceContract, sidecar = {}, sourceProbe = {}, checks = {}) {
  await mediaContext.getStore()?.reporter?.stage("checking_media");
  const outputProbe = await probeVideo(output.mediaPlaylistPath, metadata.masterType);
  if (metadata.mode === "copy" && sourceProbe.codec_name) checkCopiedDisplay(sourceProbe, outputProbe);
  const outputContract = buildColorContract(outputProbe, metadata, sidecar, {
    hlsVideoRange: metadata.mode === "transcode" ? "SDR" : sourceContract.hlsVideoRange
  });
  const errors = [
    ...validateColorContract(metadata, outputContract, "output"),
    // Transcodes normalize display rotation, while copy mode preserves encoded dimensions.
    ...(metadata.mode === "transcode" ? validateSdrDerivative(outputContract, sourceContract, sourceProbe)
      : compareColorContracts(sourceContract, outputContract))
  ];

  if (errors.length) {
    throwColorContractError(errors);
  }

  const hlsVariants = await writeMultivariantPlaylist(
    output.masterPlaylistPath, output.mediaPlaylistPath, outputContract, outputProbe,
    output.variants, output.masterTags
  );
  await stampHlsPlaylist(output.mediaPlaylistPath);
  for (const variant of output.variants || []) {
    if (variant.conversion) await stampHlsPlaylist(path.join(path.dirname(output.masterPlaylistPath), variant.uri));
  }
  await stampHlsPlaylist(output.masterPlaylistPath);

  const verification = {
    status: "ready",
    errors: [],
    verifiedAt: new Date().toISOString(),
    playlistUrl: mediaUrlFromPath(output.masterPlaylistPath),
    playlistSha256: await sha256File(output.masterPlaylistPath),
    sourceProbeSummary: summarizeProbe(sourceProbe),
    outputProbeSummary: summarizeProbe(outputProbe),
    hlsVariants
  };
  // Report the filter actually executed, separately from user-supplied provenance notes.
  if (output.conversion) verification.conversion = output.conversion;

  const finalized = {
    playlistPath: output.masterPlaylistPath,
    outputProbe,
    outputContract,
    audioPlaylists: output.audioPlaylists,
    verification
  };
  // Every local, relay and direct rendition crosses this boundary before a
  // ready report is written. A converted intermediate also needs its reference.
  await verifyDirectRendition(output.sourcePath, sourceProbe, finalized, {
    ...checks, transcode: metadata.mode === "transcode" ? output.conversion : undefined
  });
  if (!checks.reference) {
    await writeVerificationReport(path.dirname(output.masterPlaylistPath), { verification, sourceContract, outputContract });
  }
  return finalized;
}

async function inspectHlsMediaFiles(playlistPath, rootDir) {
  const text = await fsp.readFile(playlistPath, "utf8");
  let duration = 0;
  let byteLength = null;
  let totalDuration = 0;
  let totalBytes = 0;
  let peakBandwidth = 0;
  let segmentCount = 0;
  let previousPath, previousSize;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) duration = Number(line.slice(8).split(",")[0]);
    if (line.startsWith("#EXT-X-BYTERANGE:")) byteLength = Number(line.slice(17).split("@")[0]);
    const uri = line.startsWith("#EXT-X-MAP:")
      ? parseHlsAttributeList(line.slice(11)).URI
      : !line.startsWith("#") ? line : null;
    if (!uri) continue;
    const filePath = localHlsPath(playlistPath, uri, rootDir);
    // Byte-range playlists can reference one large object thousands of
    // times. Keep only the last stat within this inspection, never between
    // uploads or across source and delivery verification.
    if (filePath !== previousPath) {
      const stat = await fsp.stat(filePath).catch(() => null);
      if (!stat?.isFile() || stat.size === 0) throw httpError(422, `HLS media file is missing or empty: ${uri}`);
      previousPath = filePath;
      previousSize = stat.size;
    }
    if (line.startsWith("#")) continue;
    if (!(duration > 0) || (byteLength !== null && !(byteLength > 0 && byteLength <= previousSize))) {
      throw httpError(422, `HLS segment has an invalid duration or byte range: ${uri}`);
    }
    const size = byteLength ?? previousSize;
    totalDuration += duration;
    totalBytes += size;
    peakBandwidth = Math.max(peakBandwidth, size * 8 / duration);
    segmentCount += 1;
    duration = 0;
    byteLength = null;
  }
  if (!segmentCount) throw httpError(422, "HLS media playlist contains no segments.");
  return {
    segmentCount,
    bandwidth: Math.ceil(peakBandwidth),
    averageBandwidth: Math.ceil(totalBytes * 8 / totalDuration)
  };
}

async function writeMultivariantPlaylist(masterPlaylistPath, mediaPlaylistPath, contract, probe, variants = [], masterTags) {
  const rootDir = path.dirname(masterPlaylistPath);
  const copied = variants.length > 0;
  const lines = masterTags ? [...masterTags] : ["#EXTM3U", "#EXT-X-VERSION:7"];
  if (lines[0] !== "#EXTM3U") throw httpError(422, "HLS master playlist is missing its EXTM3U header.");
  const renditions = lines.filter(line => line.startsWith("#EXT-X-MEDIA:"))
    .map(line => parseHlsAttributeList(line.slice(13)));
  const renditionCache = new Map();
  const inspections = [];
  const entries = copied ? variants : [{
    uri: path.relative(rootDir, mediaPlaylistPath).split(path.sep).map(encodeURIComponent).join("/"),
    attributes: {}
  }];
  for (const variant of entries) {
    const variantPath = localHlsPath(masterPlaylistPath, variant.uri, rootDir);
    const variantProbe = path.resolve(variantPath) === path.resolve(mediaPlaylistPath) ? probe : await probeVideo(variantPath);
    if (variant.conversion) {
      const converted = buildColorContract(variantProbe, { masterType: "sdr" }, {}, { hlsVideoRange: "SDR" });
      const errors = validateSdrDerivative(converted, contract, probe);
      if (errors.length) throwColorContractError(errors);
    }
    if (variant.sourceContract) {
      const actual = buildColorContract(variantProbe, {}, {}, { hlsVideoRange: contract.hlsVideoRange });
      const errors = [...(actual.colorEvidence?.conflicts || []), ...compareColorContracts(variant.sourceContract, actual)];
      if (errors.length) throwColorContractError(errors.map(message => `${variant.uri}: ${message}`));
    }
    const media = await inspectHlsMediaFiles(variantPath, rootDir);
    const additionalAudio = [];
    const additionalVideoCodecs = [];
    let audioPeak = 0;
    let audioAverage = 0;
    for (const type of ["AUDIO", "VIDEO", "SUBTITLES", "CLOSED-CAPTIONS"]) {
      const group = variant.attributes[type];
      if (!group || (type === "CLOSED-CAPTIONS" && group === "NONE")) continue;
      const members = renditions.filter(item => item.TYPE === type && item["GROUP-ID"] === group);
      if (!members.length) throw httpError(422, `HLS ${type} group is missing: ${group}`);
      for (const member of members) {
        if (!member.URI) {
          if (type === "AUDIO" && !variantProbe.audio_streams?.length) {
            throw httpError(422, `HLS in-band audio group has no audio stream: ${group}`);
          }
          continue;
        }
        const memberPath = localHlsPath(masterPlaylistPath, member.URI, rootDir);
        const cacheKey = `${type}:${memberPath}`;
        if (!renditionCache.has(cacheKey)) {
          const files = await inspectHlsMediaFiles(memberPath, rootDir);
          const streams = ["AUDIO", "VIDEO"].includes(type) ? await probeMediaStreams(memberPath) : [];
          const audio = streams.filter(stream => stream.codec_type === "audio");
          const video = streams.filter(stream => stream.codec_type === "video");
          if (type === "AUDIO" && !audio.length) throw httpError(422, `HLS audio rendition has no audio stream: ${member.URI}`);
          if (type === "VIDEO" && !video.length) throw httpError(422, `HLS video rendition has no video stream: ${member.URI}`);
          audio.forEach(audioCodecFromProbe);
          const videoCodecs = video.map(videoCodecFromProbe);
          renditionCache.set(cacheKey, { files, audio, videoCodecs });
        }
        const rendition = renditionCache.get(cacheKey);
        additionalAudio.push(...rendition.audio);
        additionalVideoCodecs.push(...rendition.videoCodecs);
        if (type === "AUDIO") {
          audioPeak = Math.max(audioPeak, rendition.files.bandwidth);
          audioAverage = Math.max(audioAverage, rendition.files.averageBandwidth);
        }
      }
    }
    // Discard obsolete supplemental declarations before deriving the actual configuration.
    const attributes = { ...variant.attributes };
    delete attributes["SUPPLEMENTAL-CODECS"];
    delete attributes["FRAME-RATE"];
    Object.assign(attributes, hlsAttributesFromProbe(variantProbe, contract, additionalAudio));
    attributes.CODECS = [...new Set([...attributes.CODECS.split(","), ...additionalVideoCodecs])].join(",");
    if (attributes.SUBTITLES) {
      const textCodecs = String(variant.attributes.CODECS || "").split(",").filter(codec => /^(?:wvtt|stpp(?:\.|$))/.test(codec));
      attributes.CODECS = [...new Set([...attributes.CODECS.split(","), ...textCodecs])].join(",");
    }
    const measuredPeak = media.bandwidth + audioPeak;
    const measuredAverage = media.averageBandwidth + audioAverage;
    attributes.BANDWIDTH = Math.max(Number(attributes.BANDWIDTH) || 0, measuredPeak, 1);
    attributes["AVERAGE-BANDWIDTH"] = measuredAverage;
    lines.push(`#EXT-X-STREAM-INF:${serializeHlsAttributeList(attributes)}`, variant.uri);
    inspections.push({ uri: variant.uri, attributes, segmentCount: media.segmentCount,
      ...(variant.conversion && { conversion: variant.conversion }),
      ...(variantProbe.color_evidence ? { colorEvidence: variantProbe.color_evidence } : {}) });
  }
  await fsp.writeFile(masterPlaylistPath, [...lines, ""].join("\n"), "utf8");
  return inspections;
}

function serializeHlsAttributeList(attributes) {
  return Object.entries(attributes)
    .map(([key, value]) => {
      if (value === null || value === undefined || value === "") {
        return null;
      }

      const needsQuotes = /[,"]/.test(String(value)) ||
        ["CODECS", "SUPPLEMENTAL-CODECS", "AUDIO", "VIDEO", "SUBTITLES"].includes(key) ||
        (key === "CLOSED-CAPTIONS" && value !== "NONE");
      const escaped = String(value).replace(/"/g, '\\"');
      return `${key}=${needsQuotes ? `"${escaped}"` : escaped}`;
    })
    .filter(Boolean)
    .join(",");
}

async function writeVerificationReport(outputDir, report) {
  await fsp.writeFile(
    path.join(outputDir, "color-verification.json"),
    JSON.stringify(report, null, 2),
    "utf8"
  );
}

function summarizeProbe(probe) {
  return {
    codec_name: probe.codec_name || null,
    profile: probe.profile || null,
    level: probe.level ?? null,
    codec_tag_string: probe.codec_tag_string || null,
    audio_streams: (probe.audio_streams || []).map(stream => ({ codec_name: stream.codec_name, profile: stream.profile || null })),
    pix_fmt: probe.pix_fmt || null,
    color_primaries: probe.color_primaries || null,
    color_transfer: probe.color_transfer || null,
    color_space: probe.color_space || null,
    color_range: probe.color_range || null,
    chroma_location: probe.chroma_location || null,
    width: probe.width || null,
    height: probe.height || null,
    bits_per_raw_sample: probe.bits_per_raw_sample || null
  };
}

function mediaUrlFromPath(filePath) {
  const root = videoStorage.rootForFile(filePath);
  assertInside(root, filePath);
  const relative = path.relative(root, filePath).replace(/\\/g, "/");
  return `/media/${root === MEDIA_ROOT ? "" : "_nas/"}${relative}`;
}

async function sha256File(filePath, signal) {
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024, signal });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

function extractDolbyVisionMetadata(probe) {
  const sideDataList = Array.isArray(probe.side_data_list) ? probe.side_data_list : [];
  const dovi = sideDataList.find((item) =>
    String(item.side_data_type || "").toLowerCase().includes("dovi")
  );

  if (!dovi) {
    return {};
  }

  return {
    profile: firstDefined(dovi.dv_profile, dovi.profile),
    level: firstDefined(dovi.dv_level, dovi.level),
    compatibilityId: firstDefined(
      dovi.dv_bl_signal_compatibility_id,
      dovi.bl_signal_compatibility_id,
      dovi.compatibility_id
    ),
    rpuPresent: firstDefined(dovi.rpu_present_flag, dovi.rpu_present),
    elPresent: firstDefined(dovi.el_present_flag, dovi.el_present),
    blPresent: firstDefined(dovi.bl_present_flag, dovi.bl_present)
  };
}

function extractHdrStaticMetadata(probe) {
  const sideDataList = Array.isArray(probe.side_data_list) ? probe.side_data_list : [];
  const masteringDisplay = sideDataList.find((item) =>
    String(item.side_data_type || "").toLowerCase().includes("mastering display")
  );
  const contentLightLevel = sideDataList.find((item) =>
    String(item.side_data_type || "").toLowerCase().includes("content light")
  );

  return {
    masteringDisplay: masteringDisplay || null,
    contentLightLevel: contentLightLevel || null,
    masteringDisplayPresent: Boolean(masteringDisplay),
    contentLightLevelPresent: Boolean(contentLightLevel)
  };
}

function normalizeColorToken(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text || ["unknown", "unspecified", "reserved", "n/a", "na"].includes(text)) {
    return null;
  }

  return text.replace(/[^a-z0-9]+/g, "");
}

function normalizePrimaries(value) {
  const token = normalizeColorToken(value);
  if (!token) {
    return { code: null, displayGamut: null, label: null };
  }

  if (token === "bt709") {
    return { code: "bt709", displayGamut: "bt709", label: "BT.709" };
  }

  if (token === "bt2020" || token === "bt2020cl" || token === "bt2020nc") {
    return { code: "bt2020", displayGamut: "bt2020", label: "BT.2020" };
  }

  if (token === "smpte432" || token === "p3d65" || token === "displayp3") {
    return { code: "smpte432", displayGamut: "p3_d65", label: "P3-D65(smpte432)" };
  }

  if (token === "smpte431" || token === "dcip3") {
    return { code: "smpte431", displayGamut: "dci_p3", label: "DCI-P3(smpte431)" };
  }

  return { code: token, displayGamut: "custom", label: value ? String(value) : "Custom" };
}

function normalizeTransfer(value) {
  const token = normalizeColorToken(value);
  if (!token) {
    return { code: null, label: null, hlsVideoRange: null };
  }

  if (token === "smpte2084" || token === "pq" || token === "st2084") {
    return { code: "smpte2084", label: "PQ / ST2084", hlsVideoRange: "PQ" };
  }

  if (token === "aribstdb67" || token === "hlg") {
    return { code: "arib-std-b67", label: "HLG", hlsVideoRange: "HLG" };
  }

  if (token === "bt709") {
    return { code: "bt709", label: "BT.709", hlsVideoRange: "SDR" };
  }

  if (["bt470m", "bt470bg", "smpte170m", "iec6196621"].includes(token)) {
    return { code: token === "iec6196621" ? "iec61966-2-1" : token, label: value, hlsVideoRange: "SDR" };
  }

  return { code: token, label: value ? String(value) : "Custom", hlsVideoRange: null };
}

function normalizeMatrix(value) {
  const token = normalizeColorToken(value);
  if (!token) {
    return null;
  }

  if (token === "iptc2" || token === "iptpqc2") return "ipt-pq-c2";

  if (token === "bt2020nc" || token === "bt2020ncl") {
    return "bt2020nc";
  }

  if (token === "bt2020cl") {
    return "bt2020cl";
  }

  if (token === "bt709") {
    return "bt709";
  }

  if (token === "smpte170m" || token === "bt470bg") {
    return "smpte170m";
  }

  return token;
}

function normalizeRange(value) {
  const token = normalizeColorToken(value);
  if (!token) {
    return null;
  }

  if (token === "tv" || token === "mpeg" || token === "limited") {
    return "limited";
  }

  if (token === "pc" || token === "jpeg" || token === "full") {
    return "full";
  }

  return token;
}

function expectedVideoRange(metadata, contract = null) {
  if (metadata.masterType === "hdr10") {
    return "PQ";
  }

  if (metadata.masterType === "hlg") {
    return "HLG";
  }

  if (metadata.masterType === "sdr") {
    return "SDR";
  }

  return contract?.transferVideoRange || null;
}

function buildColorContract(probe, metadata, sidecar = {}, options = {}) {
  const hdrStaticMetadata = extractHdrStaticMetadata(probe);
  const dovi = extractDolbyVisionMetadata(probe);
  // In P5/CCID 0 the HEVC VUI can explicitly say "unspecified". Only a
  // verified BL+RPU supplies the corresponding Dolby signal interpretation.
  const p5 = Number(dovi.profile) === 5 && Number(dovi.compatibilityId) === 0 && dovi.blPresent &&
    !dovi.elPresent && dovi.rpuPresent && probe.dovi_frame_metadata_present && probe.dovi_rpu_integrity?.count > 0;
  const primaries = normalizePrimaries(p5 && !normalizeColorToken(probe.color_primaries) ? "bt2020" : probe.color_primaries);
  const transfer = normalizeTransfer(p5 && !normalizeColorToken(probe.color_transfer) ? "smpte2084" : probe.color_transfer);
  const dolbyCompatibilityId = stringOrNull(dovi.compatibilityId);
  const dolbyProfile = normalizeDolbyProfileVersion(
    stringOrNull(dovi.profile),
    dolbyCompatibilityId
  );
  const bitDepth = videoBitDepth(probe);
  const hlsVideoRange =
    normalizeHlsVideoRange(options.hlsVideoRange) ||
    expectedVideoRange(metadata, { transferVideoRange: transfer.hlsVideoRange });

  return {
    codecName: stringOrNull(probe.codec_name),
    codecProfile: stringOrNull(probe.profile),
    width: probe.width || null,
    height: probe.height || null,
    bitRate: probe.bit_rate ? Number(probe.bit_rate) : null,
    pixelFormat: stringOrNull(probe.pix_fmt),
    bitDepth,
    colorEvidence: probe.color_evidence ?? null,
    colorPrimaries: primaries.code,
    colorPrimariesLabel: primaries.label,
    displayGamut: primaries.displayGamut,
    displayGamutLabel: primaries.label,
    colorTransfer: transfer.code,
    transferFunctionLabel: transfer.label,
    transferVideoRange: transfer.hlsVideoRange,
    matrixCoefficients: normalizeMatrix(probe.color_space) ?? (p5 ? "ipt-pq-c2" : null),
    colorRange: normalizeRange(probe.color_range) ?? (p5 ? "full" : null),
    chromaLocation: stringOrNull(probe.chroma_location),
    hlsVideoRange,
    hdrStaticMetadata,
    dolbyMetadata: {
      profile: dolbyProfile,
      signalModel: p5 ? "IPT-PQ-C2" : null,
      level: stringOrNull(dovi.level),
      compatibilityId: dolbyCompatibilityId,
      rpuPresent: booleanOrFalse(dovi.rpuPresent),
      elPresent: booleanOrFalse(dovi.elPresent),
      blPresent: booleanOrFalse(dovi.blPresent),
      rpuCount: probe.dovi_rpu_integrity?.count || 0,
      rpuSha256: probe.dovi_rpu_integrity?.sha256 || null,
      decodedMetadataPresent: Boolean(probe.dovi_frame_metadata_present),
      sidecar: sidecar.sourceFile
        ? {
            sourceFile: sidecar.sourceFile,
            rawKind: sidecar.rawKind,
            matchedClipName: sidecar.matchedClipName || null
          }
        : null
    }
  };
}

function validateProcessingPolicy(metadata) {
  const errors = [];

  if (metadata.sourceKind === "hls_package" && metadata.mode !== "copy") {
    errors.push("Prepackaged HLS uploads must use mode=copy.");
  }

  if (HDR_MASTER_TYPES.has(metadata.masterType) && metadata.mode !== "copy") {
    errors.push(`${metadata.masterType} masters must use mode=copy to preserve HDR color metadata.`);
  }

  if (metadata.masterType === "dolby_vision" && metadata.mode !== "copy") {
    errors.push("Dolby Vision masters cannot be transcoded.");
  }

  if (metadata.isDerivative && !metadata.derivedFromMasterId) {
    errors.push("Derivative masters must include derivedFromMasterId.");
  }

  if ((metadata.conversionIntent || metadata.conversionLutOrFilter) && !metadata.isDerivative) {
    errors.push("Conversion metadata can only be attached to derivative masters.");
  }

  if (errors.length) {
    throwColorContractError(errors);
  }
}

function validateColorContract(metadata, contract, context = "source") {
  const errors = (contract.colorEvidence?.conflicts || []).map(message => `${context}: ${message}`);
  const embeddedDolby = Boolean(contract.dolbyMetadata?.profile);
  if (metadata.masterType && !["custom", "dolby_vision"].includes(metadata.masterType) && embeddedDolby) {
    errors.push(`${context}: embedded Dolby Vision configuration requires the Dolby Vision master type. A custom label may still be used.`);
  }

  for (const field of COLOR_REQUIRED_FIELDS) {
    // RGB has no subsampled Cb/Cr location. Range must still be explicit; an RGB
    // matrix is supplied only by the verified CPL path, never guessed for YUV.
    if (field === "chromaLocation" && /^(rgb|gbr)/.test(contract.pixelFormat || "")) continue;
    if (contract[field] === undefined || contract[field] === null || contract[field] === "") {
      errors.push(`${context}: missing ${field}.`);
    }
  }

  const expectedRange = expectedVideoRange(metadata, contract);
  if (expectedRange && contract.hlsVideoRange !== expectedRange) {
    errors.push(`${context}: HLS VIDEO-RANGE must be ${expectedRange}, got ${contract.hlsVideoRange || "missing"}.`);
  }

  const sdrTranscodeSource = context === "source" && metadata.mode === "transcode" && TRANSCODE_TYPES.has(metadata.masterType);
  if (sdrTranscodeSource) {
    try { buildSdrTranscodeFilter(contract); } catch (error) { errors.push(`${context}: ${error.message}`); }
  }
  if (metadata.masterType === "sdr" && !sdrTranscodeSource) {
    if (contract.colorPrimaries !== "bt709") {
      errors.push(`${context}: SDR masters must use BT.709 primaries.`);
    }
    if (contract.colorTransfer !== "bt709") {
      errors.push(`${context}: SDR masters must use BT.709 transfer.`);
    }
  }

  if (metadata.masterType === "hdr10") {
    validateHdrGamut(contract, context, errors);
    if (contract.colorTransfer !== "smpte2084") {
      errors.push(`${context}: HDR10 masters must use smpte2084/PQ transfer.`);
    }
    if (!contract.bitDepth || contract.bitDepth < 10) {
      errors.push(`${context}: HDR10 masters must be 10-bit or higher.`);
    }
    if (!contract.hdrStaticMetadata.masteringDisplayPresent) {
      errors.push(`${context}: HDR10 mastering display metadata is missing.`);
    }
    if (!contract.hdrStaticMetadata.contentLightLevelPresent) {
      errors.push(`${context}: HDR10 MaxCLL/MaxFALL metadata is missing.`);
    }
  }

  if (metadata.masterType === "hlg") {
    validateHdrGamut(contract, context, errors);
    if (contract.colorTransfer !== "arib-std-b67") {
      errors.push(`${context}: HLG masters must use arib-std-b67/HLG transfer.`);
    }
    if (!contract.bitDepth || contract.bitDepth < 10) {
      errors.push(`${context}: HLG masters must be 10-bit or higher.`);
    }
  }

  if (metadata.masterType === "dolby_vision" || (metadata.masterType === "custom" && embeddedDolby)) {
    validateHdrGamut(contract, context, errors);
    if (!contract.bitDepth || contract.bitDepth < 10) {
      errors.push(`${context}: Dolby Vision masters must be 10-bit or higher.`);
    }
    errors.push(...validateDolbyContract(contract).map(error => `${context}: ${error}`));
    if (!contract.hlsVideoRange) {
      errors.push(`${context}: Dolby Vision VIDEO-RANGE could not be inferred from the base layer transfer.`);
    }
  }

  return errors;
}

function validateHdrGamut(contract, context, errors) {
  if (!["bt2020", "smpte432", "smpte431"].includes(contract.colorPrimaries)) {
    errors.push(
      `${context}: HDR primaries must be bt2020, smpte432/P3-D65, or smpte431/DCI-P3.`
    );
  }

  if (contract.colorPrimaries === "smpte432" && contract.displayGamut !== "p3_d65") {
    errors.push(`${context}: smpte432 must be stored as P3-D65(smpte432).`);
  }

  if (contract.colorPrimaries === "smpte431" && contract.displayGamut !== "dci_p3") {
    errors.push(`${context}: smpte431 must be stored as DCI-P3(smpte431).`);
  }
}

function compareColorContracts(sourceContract, outputContract) {
  const fields = [
    "codecName",
    "width",
    "height",
    "pixelFormat",
    "bitDepth",
    "colorPrimaries",
    "displayGamut",
    "colorTransfer",
    "matrixCoefficients",
    "colorRange",
    "chromaLocation",
    "hlsVideoRange"
  ];
  const errors = [];

  for (const field of fields) {
    const sourceValue = sourceContract[field] ?? null;
    const outputValue = outputContract[field] ?? null;
    if (sourceValue !== outputValue) {
      errors.push(`output: ${field} changed from ${sourceValue || "missing"} to ${outputValue || "missing"}.`);
    }
  }

  return [...errors, ...compareHdrMetadata(sourceContract, outputContract)];
}

function validateDolbyContract(contract) {
  const d = contract.dolbyMetadata || {};
  const profile = Number.parseInt(d.profile, 10);
  const errors = [];
  if (contract.codecName !== "hevc" || ![5, 8].includes(profile) || d.elPresent || !d.blPresent) {
    errors.push("Browser Dolby Vision delivery requires single-layer HEVC Profile 5 or 8 with a base layer.");
  }
  if (!Number.isInteger(Number(d.level)) || Number(d.level) < 1 || Number(d.level) > 13) {
    errors.push("Dolby Vision requires a valid embedded level for HLS codec signaling.");
  }
  if (!d.rpuPresent || !(d.rpuCount > 0) || !d.rpuSha256 || !d.decodedMetadataPresent) {
    errors.push("Dolby Vision requires embedded configuration, decodable RPU metadata and a verified RPU bitstream; sidecars alone are not playable Dolby Vision.");
  }
  const compatibility = Number(d.compatibilityId);
  if (profile === 5) {
    const evidence = contract.colorEvidence;
    if (compatibility !== 0) errors.push("Dolby Vision Profile 5 must have compatibility ID 0.");
    if (evidence?.container.some(entry => !["dvh1", "dvhe"].includes(entry.sampleEntry))) {
      errors.push("Dolby Vision Profile 5 requires a Dolby video sample entry.");
    }
    if (contract.colorTransfer !== "smpte2084" || contract.colorRange !== "full") {
      errors.push("Dolby Vision Profile 5 requires a full-range Dolby PQ signal.");
    }
    // P5 permits unspecified matrices, but any explicit declaration must agree with IPT-PQ-C2.
    const wrongColr = evidence?.container.find(entry => entry.colr && ![2, 15].includes(entry.colr.matrix));
    const wrongMatrix = [contract.matrixCoefficients, evidence?.elementary?.matrix,
      ...(evidence?.decodedFrames ?? []).map(frame => frame.matrix)].map(normalizeMatrix)
      .find(matrix => matrix && matrix !== "ipt-pq-c2");
    const conflictingMatrix = wrongColr ? `colr matrix=${wrongColr.colr.matrix}` : wrongMatrix;
    if (conflictingMatrix) errors.push(`Dolby Vision Profile 5 requires an IPT-PQ-C2 matrix (found ${conflictingMatrix}).`);
  }
  if (profile === 8 && !([1, 4].includes(compatibility) &&
      contract.colorTransfer === (compatibility === 4 ? "arib-std-b67" : "smpte2084"))) {
    errors.push("Dolby Vision Profile 8 requires matching PQ/ID 1 or HLG/ID 4 base-layer signaling.");
  }
  return errors;
}

function throwColorContractError(errors) {
  const error = httpError(422, `Color contract verification failed: ${errors.join(" ")}`);
  error.verificationErrors = errors;
  throw error;
}

async function parseDolbyProfileFile(file, clipName = "") {
  if (!file) {
    return {};
  }

  const sidecarPath = file.packagePath || file.tempPath;
  if ((await fsp.stat(sidecarPath)).size > resourceLimits.processOutputBytes) {
    throw httpError(413, "Dolby sidecar exceeds PROCESS_MAX_OUTPUT_BYTES.");
  }
  const buffer = await fsp.readFile(sidecarPath);
  const text = decodeTextBuffer(buffer);
  const normalized = text.replace(/\u0000/g, " ");
  const lowerName = file.filename.toLowerCase();
  const targetText = clipName ? extractDolbyXmlClipBlock(normalized, clipName) || normalized : normalized;

  return {
    profile: matchFirst(targetText, [
      /dolby\s*vision\s*profile\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i,
      /\bdv[_-]?profile\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i,
      /\bdovi[_-]?profile\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i,
      /dvmd-fw\/([0-9]+)_([0-9]+)(?:_[0-9]+)?/i,
      /\bprofile(?:number|id|version)?\s*[:=]\s*["']?\s*([0-9]+(?:\.[0-9]+)?)/i,
      /\bprofile(?:number|id|version)?\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)/i,
      /<[^>]*profile[^>]*>\s*([0-9]+(?:\.[0-9]+)?)\s*<\/[^>]*profile[^>]*>/i,
      /<[^>]*(?:profileversion|profilenumber|profileid)[^>]*>\s*([0-9]+(?:\.[0-9]+)?)\s*<\/[^>]*>/i,
      /\bprofile\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/i,
      /dvhe\.([0-9]{2})\./i,
      /dvh[ei]\.([0-9]{2})\./i,
      /\bp([0-9]+(?:\.[0-9]+)?)\b/i
    ]),
    level: matchFirst(targetText, [
      /\bdv[_-]?level\s*[:=]\s*([0-9]+)/i,
      /\bdovi[_-]?level\s*[:=]\s*([0-9]+)/i,
      /\blevel(?:id|number)?\s*[:=]\s*["']?\s*([0-9]+)/i,
      /\blevel(?:id|number)?\s*=\s*["']\s*([0-9]+)/i,
      /<[^>]*level[^>]*>\s*([0-9]+)\s*<\/[^>]*level[^>]*>/i,
      /<[^>]*(?:levelid|levelnumber)[^>]*>\s*([0-9]+)\s*<\/[^>]*>/i,
      /\blevel\s*[:=]\s*([0-9]+)/i,
      /dvhe\.[0-9]{2}\.([0-9]{2})/i
    ]),
    compatibilityId: matchFirst(targetText, [
      /\bcompatibility(?:\s*id)?\s*[:=]\s*([A-Za-z0-9_.-]+)/i,
      /\bcompatibility(?:id)?\s*=\s*["']\s*([A-Za-z0-9_.-]+)/i,
      /<[^>]*compatibility[^>]*>\s*([A-Za-z0-9_.-]+)\s*<\/[^>]*compatibility[^>]*>/i,
      /\bbl[_-]?signal[_-]?compatibility[_-]?id\s*[:=]\s*([A-Za-z0-9_.-]+)/i,
      /<[^>]*bl[^>]*signal[^>]*compatibility[^>]*>\s*([A-Za-z0-9_.-]+)\s*<\/[^>]*>/i
    ]),
    matchedClipName: clipName && targetText !== normalized ? clipName : null,
    rawKind: lowerName.endsWith(".xml") ? "xml" : path.extname(lowerName).replace(".", "") || "unknown",
    sourceFile: file.filename
  };
}

async function parseDolbyProfileFiles(files = [], clipName = "") {
  for (const file of files) {
    try {
      const parsed = await parseDolbyProfileFile(file, clipName);
      if (parsed.profile || parsed.level || parsed.compatibilityId) {
        return parsed;
      }
    } catch {
      // Ignore non-text sidecars here; the embedded stream probe remains authoritative.
    }
  }

  return {};
}

function extractDolbyXmlClipBlock(text, clipName) {
  const target = clipName.trim();
  if (!target) {
    return null;
  }

  const index = text.toLowerCase().indexOf(target.toLowerCase());
  if (index === -1) {
    return null;
  }

  const starts = [
    text.lastIndexOf("<Shot", index),
    text.lastIndexOf("<Clip", index),
    text.lastIndexOf("<Segment", index),
    text.lastIndexOf("<Asset", index),
    text.lastIndexOf("<Event", index)
  ].filter((value) => value >= 0);
  const start = starts.length ? Math.max(...starts) : Math.max(0, index - 8000);

  const tail = text.slice(index);
  const endCandidates = ["</Shot>", "</Clip>", "</Segment>", "</Asset>", "</Event>"]
    .map((tag) => {
      const found = tail.indexOf(tag);
      return found >= 0 ? index + found + tag.length : -1;
    })
    .filter((value) => value >= 0);
  const end = endCandidates.length ? Math.min(...endCandidates) : Math.min(text.length, index + 8000);

  return text.slice(start, end);
}

function decodeTextBuffer(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }

  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return swapUtf16Be(buffer.subarray(2)).toString("utf16le");
  }

  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString("utf8");
  }

  return buffer.toString("utf8");
}

function swapUtf16Be(buffer) {
  const output = Buffer.from(buffer);
  for (let index = 0; index + 1 < output.length; index += 2) {
    const byte = output[index];
    output[index] = output[index + 1];
    output[index + 1] = byte;
  }
  return output;
}

function matchFirst(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1] && match?.[2] && pattern.source.includes("dvmd-fw")) {
      return `${Number(match[1])}.${Number(match[2])}`;
    }

    if (match?.[1]) {
      const value = match[1].replace(/^0+(\d)/, "$1");
      return pattern.source.includes("dvhe") ? String(Number(value)) : value;
    }
  }

  return null;
}

function normalizeDolbyProfileVersion(profile, compatibilityId) {
  const normalizedProfile = normalizeNumberLabel(profile);
  if (!normalizedProfile) {
    return null;
  }

  if (normalizedProfile.includes(".")) {
    return normalizedProfile;
  }

  if (normalizedProfile === "8") {
    const normalizedCompatibility = normalizeNumberLabel(compatibilityId);
    if (normalizedCompatibility === "1") return "8.1";
    if (normalizedCompatibility === "2") return "8.2";
    if (normalizedCompatibility === "4") return "8.4";
  }

  return normalizedProfile;
}

function normalizeNumberLabel(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";

  const match = text.match(/[0-9]+(?:\.[0-9]+)?/);
  if (!match) return text;

  return match[0]
    .split(".")
    .map((part) => String(Number(part)))
    .join(".");
}

function validateDolbyVisionUpload(metadata, probe, sidecar) {
  if (metadata.masterType !== "dolby_vision") {
    return;
  }

  const contract = buildColorContract(probe, metadata, sidecar);
  const errors = validateDolbyContract(contract);
  const claimed = normalizeDolbyProfileVersion(sidecar.profile, sidecar.compatibilityId);
  if (["5", "8", "8.1", "8.4"].includes(claimed) &&
      (claimed.includes(".") ? claimed !== contract.dolbyMetadata.profile
        : Number.parseInt(claimed, 10) !== Number.parseInt(contract.dolbyMetadata.profile, 10))) {
    errors.push("Sidecar Dolby profile disagrees with the embedded stream configuration.");
  }
  if (errors.length) throwColorContractError(errors);
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== "");
}

function stringOrNull(value) {
  return value === undefined || value === null || value === "" ? null : String(value);
}

function booleanOrFalse(value) {
  if (value === undefined || value === null || value === "") {
    return false;
  }

  return value === true || value === 1 || value === "1" || value === "true";
}

function prettyCodec(codecName, masterType) {
  const value = String(codecName || "").toLowerCase();
  if (value === "hevc" || value === "h265") {
    return "HEVC / H.265";
  }

  if (value === "h264") {
    return "H.264 / AVC";
  }

  if (value.startsWith("prores")) {
    return "Apple ProRes";
  }

  if (value === "jpeg2000") {
    return "JPEG 2000";
  }

  return defaultCodec(masterType, masterType === "dolby_vision" ? "copy" : "transcode");
}

function prettyColorSpace(probe, masterType) {
  const primaries = normalizePrimaries(probe.color_primaries);
  return primaries.label || defaultColorSpace(masterType);
}

function prettyTransferFunction(probe, masterType) {
  const transfer = normalizeTransfer(probe.color_transfer);
  return transfer.label || defaultTransferFunction(masterType);
}

async function findPostBySlug(token, slug) {
  const params = new URLSearchParams({
    "filter[slug][_eq]": slug,
    fields: "id,title,slug,content,cover_image,tags,category,published,created_at,updated_at",
    limit: "1"
  });
  const data = await directusRequest(`/items/posts?${params.toString()}`, token);
  return data.data?.[0] || null;
}

async function getPostById(token, articleId) {
  const fields = [
    "id",
    "title",
    "slug",
    "content",
    "cover_image",
    "tags",
    "category",
    "published",
    "created_at",
    "updated_at"
  ].join(",");
  const data = await directusRequest(
    `/items/posts/${encodeURIComponent(articleId)}?fields=${fields}`,
    token
  );
  return data.data;
}

function directusFileId(value) {
  if (value && typeof value === "object") {
    return value.id ? String(value.id) : null;
  }
  return value === undefined || value === null || value === "" ? null : String(value);
}

function normalizedDirectusTags(value) {
  if (Array.isArray(value)) {
    return value.map(String);
  }
  if (typeof value === "string" && value) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function postMatchesMutation(record, payload, articleId) {
  if (!record || (articleId && String(record.id) !== String(articleId))) {
    return false;
  }

  return (
    String(record.title || "") === String(payload.title || "") &&
    String(record.slug || "") === String(payload.slug || "") &&
    String(record.content || "") === String(payload.content || "") &&
    directusFileId(record.cover_image) === directusFileId(payload.cover_image) &&
    String(record.category || "") === String(payload.category || "") &&
    JSON.stringify(normalizedDirectusTags(record.tags)) ===
      JSON.stringify(normalizedDirectusTags(payload.tags)) &&
    parseBoolean(record.published, false) === Boolean(payload.published) &&
    Number.isFinite(Date.parse(record.updated_at)) &&
    Date.parse(record.updated_at) === Date.parse(payload.updated_at)
  );
}

async function reconcilePostMutation(token, article, payload) {
  try {
    const record = article.articleId
      ? await getPostById(token, article.articleId)
      : await findPostBySlug(token, article.slug);
    return postMatchesMutation(record, payload, article.articleId) ? record : null;
  } catch (error) {
    console.warn(`[articles] Could not reconcile an ambiguous Directus write: ${error.message}`);
    return null;
  }
}

async function normalizePostMutationError(error, token, article) {
  const directusStatus = error.directusHttpStatus || error.statusCode;
  if (![400, 409, 422].includes(directusStatus)) {
    return error;
  }

  let conflictingPost = null;
  try {
    conflictingPost = await findPostBySlug(token, article.slug);
  } catch {
    // Keep the original Directus error if the conflict lookup is unavailable.
  }

  const conflictsWithAnotherPost =
    conflictingPost &&
    (!article.articleId || String(conflictingPost.id) !== String(article.articleId));
  const reportsUniqueConstraint = /(?:unique|duplicate)/i.test(error.message || "");

  if (conflictsWithAnotherPost || reportsUniqueConstraint) {
    return httpError(409, `An article with slug ${article.slug} already exists.`);
  }

  return error;
}

function ambiguousPostMutationError(cause) {
  const error = httpError(
    502,
    "Directus did not return a verifiable article write result; uploaded files were retained for safety."
  );
  error.preserveUploadedFiles = true;
  error.cause = cause;
  return error;
}

async function rollbackDirectusFiles(token, fileIds, remove = imageLibrary.removeIfUnused) {
  for (const fileId of [...fileIds].reverse()) {
    try {
      await remove(token, fileId);
    } catch (error) {
      console.error(`[articles] Could not roll back Directus file ${fileId}: ${error.message}`);
    }
  }
}

async function readImageCheck(req, maxBytes, types) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw httpError(415, "图片核对请求需要 JSON。");
  }
  const file = await readJsonBody(req, 1024);
  if (!Number.isSafeInteger(file?.size) || file.size < 1 ||
      (file.sha256 !== undefined && (typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)))) {
    throw httpError(400, "图片大小或 SHA-256 无效。");
  }
  if (file.size > maxBytes) throw httpError(413, "图片超过上传大小限制。");
  if (!types.has(file.mimeType)) {
    throw httpError(415, "此上传入口不支持该图片格式。");
  }
  if (file.preview !== undefined && typeof file.preview !== "boolean") throw httpError(400, "预览参数无效。");
  return file;
}

async function handleImageLibrary(req, res, url) {
  res.setHeader("Cache-Control", "private, no-store");
  const videoCovers = url.pathname.startsWith("/uploads/");
  const forAlbum = url.pathname.startsWith("/albums/");
  if (videoCovers) requireUploadAuth(req);
  else if (forAlbum) requireAlbumAuth(req);
  else requireArticleAuth(req);
  const access = assetAccess(req);
  // Video covers use upload credentials but share the article image format and size limits.
  const types = forAlbum ? SDR_IMAGE_MIME_EXTENSIONS : ARTICLE_IMAGE_MIME_EXTENSIONS;
  const maxBytes = forAlbum ? MAX_ALBUM_IMAGE_BYTES : MAX_ARTICLE_IMAGE_BYTES;
  const file = req.method === "POST" ? await readImageCheck(req, maxBytes, types) : null;
  if (!file && url.searchParams.has("offset")) throw httpError(400, "请使用图库游标翻页。");
  const cursor = file ? null : parseGalleryCursor(url.searchParams.get("cursor"));
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
  const disconnect = () => controller.abort();
  res.once("close", disconnect);
  let release;
  try {
    release = await imageCheckSlots.acquire({ signal });
    const token = await waitForShared(directusLogin(), signal);
    // Browsing can encounter private duplicates just before saving grants the author access.
    // Keep those incidental denials out of the thumbnail endpoint's negative cache.
    const canPreview = id => authorizeAsset(id, access, { cacheMiss: false, signal });
    const result = file
      ? await imageLibrary.check(token, file, signal, file.preview ? canPreview : undefined, { videoCovers })
      : await imageLibrary.browse(token, cursor, LIBRARY_IMAGE_TYPES, access, signal, { videoCovers });
    sendJson(res, 200, result);
  } catch (error) {
    // The author was already verified. A denied CMS field, e.g. during schema
    // rollout, is a service failure and must not invalidate their session.
    if ([401, 403].includes(error.directusHttpStatus)) throw httpError(502, "CMS 暂时无法核对图库。");
    throw error;
  } finally {
    res.off("close", disconnect);
    controller.abort();
    release?.();
  }
}

async function handleArticleCreate(req, res) {
  let parsed = null;
  let directusToken = null;
  let articleCommitted = false;
  let preserveUploadedFiles = false;
  const images = imageLibrary.batch();

  try {
    requireArticleAuth(req);
    parsed = await parseArticleMultipart(req);
    const article = normalizeArticleUpload(parsed.fields, parsed.files);
    directusToken = await directusLogin();

    let existingPost = null;
    if (article.articleId) {
      try {
        existingPost = await getPostById(directusToken, article.articleId);
      } catch (error) {
        if ((error.directusHttpStatus || error.statusCode) === 404) {
          throw httpError(404, `Article ${article.articleId} was not found.`);
        }
        throw error;
      }
    }

    const slugOwner = await findPostBySlug(directusToken, article.slug);
    if (
      slugOwner &&
      (!existingPost || String(slugOwner.id) !== String(existingPost.id))
    ) {
      throw httpError(409, `An article with slug ${article.slug} already exists.`);
    }

    let coverImageId = directusFileId(existingPost?.cover_image);
    if (article.cover) {
      coverImageId = await images.upload(
        directusToken,
        article.cover,
        `${article.title} cover`,
        { reconciliationTag: `article-upload:${crypto.randomUUID()}` }
      );
    } else if (article.removeCover) {
      coverImageId = null;
    }

    const uploadedImages = [];
    for (const inlineImage of article.inlineImages) {
      const fileId = await images.upload(
        directusToken,
        inlineImage.file,
        inlineImage.alt || inlineImage.name || `${article.title} image`,
        { reconciliationTag: `article-upload:${crypto.randomUUID()}` }
      );
      uploadedImages.push({
        key: inlineImage.key,
        name: inlineImage.name,
        alt: inlineImage.alt,
        id: fileId,
        url: `/api/assets/${fileId}`
      });
    }

    const now = new Date().toISOString();
    const storedContent = replaceInlineImagePlaceholders(article.content, uploadedImages, article.imageTargets);
    const postPayload = {
      title: article.title,
      slug: article.slug,
      content: storedContent,
      cover_image: coverImageId,
      tags: article.tags,
      category: article.category,
      published: article.published,
      updated_at: now,
      // Directus applies this nested file update in the same transaction as
      // the article. A rejected post cannot grant access to an album original.
      ...(images.articleGrants.size ? { verified_uploads: {
        update: [...images.articleGrants].map(id => ({ id, article_upload: true }))
      } } : {}),
      ...(!article.articleId ? { created_at: now } : {})
    };
    const mutationPath = article.articleId
      ? `/items/posts/${encodeURIComponent(article.articleId)}`
      : "/items/posts";
    const mutationMethod = article.articleId ? "PATCH" : "POST";
    let savedPost;
    let archivePending = false;

    try {
      const mutationResponse = await directusRequest(mutationPath, directusToken, {
        method: mutationMethod,
        body: postPayload
      });
      if (!mutationResponse?.data?.id) {
        const missingResultError = httpError(
          502,
          "Directus article write response did not include the saved item."
        );
        missingResultError.directusAmbiguous = true;
        throw missingResultError;
      }
      savedPost = mutationResponse.data;
    } catch (error) {
      if (error.committedRecord?.id) {
        savedPost = error.committedRecord;
        archivePending = true;
      } else if (error.directusAmbiguous) {
        preserveUploadedFiles = true;
        const reconciledPost = await reconcilePostMutation(
          directusToken,
          article,
          postPayload
        );
        if (!reconciledPost) {
          throw ambiguousPostMutationError(error);
        }
        savedPost = reconciledPost;
        // A lost CMS response bypassed the successful-response archive hook.
        try { await contentArchive.after({ collection: "posts", method: mutationMethod }, savedPost); }
        catch (cause) {
          archivePending = true;
          console.error(`[content-archive] Could not queue reconciled article: ${cause.message}`);
        }
      } else {
        throw await normalizePostMutationError(error, directusToken, article);
      }
    }

    articleCommitted = true;
    const currentCoverImageId = directusFileId(
      Object.prototype.hasOwnProperty.call(savedPost, "cover_image")
        ? savedPost.cover_image
        : postPayload.cover_image
    );
    const savedSlug = savedPost.slug || article.slug;

    sendJson(res, archivePending ? 202 : (article.articleId ? 200 : 201), {
      status: archivePending ? "partial" : "ok",
      ...(archivePending ? { archivePending: true } : {}),
      operation: article.articleId ? "updated" : "created",
      imageUsage: images.usage(),
      article: {
        id: savedPost.id || article.articleId,
        title: savedPost.title || article.title,
        slug: savedSlug,
        published: parseBoolean(savedPost.published, article.published),
        url: `/posts/${savedSlug}`,
        coverImage: currentCoverImageId
          ? { id: currentCoverImageId, url: `/api/assets/${currentCoverImageId}` }
          : null
      },
      uploadedImages
    });
  } catch (error) {
    preserveUploadedFiles = preserveUploadedFiles || Boolean(error.preserveUploadedFiles);
    if (
      directusToken &&
      !articleCommitted &&
      !preserveUploadedFiles &&
      images.created.size
    ) {
      await rollbackDirectusFiles(directusToken, images.created, images.discard);
    }

    if (!res.headersSent) {
      const clientError = directusToken ? cmsAccessError(error) : error;
      sendJson(res, clientError.statusCode || 500, {
        status: "error",
        error: clientError.message,
        ...(clientError.code ? { code: clientError.code } : {})
      });
    }
  } finally {
    await images.release(preserveUploadedFiles && !articleCommitted);
    if (parsed?.tempDir) {
      await fsp.rm(parsed.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

const ALBUM_ITEM_FIELDS = [
  "id",
  "title",
  "slug",
  "description",
  "cover_image",
  "published",
  "created_at",
  "updated_at"
].join(",");

const ALBUM_PHOTO_FIELDS = [
  "id",
  "album_id",
  // Expand the SDR relation so management responses retain image geometry after mutations.
  "sdr_image.id",
  "sdr_image.width",
  "sdr_image.height",
  "hdr_image",
  "caption",
  "alt_text",
  "hdr_transfer",
  "hdr_primaries",
  "hdr_bit_depth",
  "film_scan_frame_id",
  "film_stock",
  "film_process",
  "film_scanner",
  "film_frame_format",
  "renditions.id",
  "renditions.kind",
  "renditions.version_name",
  "renditions.tags",
  "renditions.file",
  "renditions.transfer",
  "renditions.primaries",
  "renditions.bit_depth",
  "renditions.is_default",
  "published",
  "sort_order",
  "created_at",
  "updated_at"
].join(",");

function normalizeAlbumId(value, label = "album id") {
  const text = String(value ?? "").trim();
  if (!/^[1-9]\d*$/.test(text)) {
    throw httpError(400, `${label} must be a positive integer.`);
  }
  return text;
}

function normalizeAlbumText(value, field, maxLength, options = {}) {
  const text = String(value ?? "").trim();
  if (options.required && !text) {
    throw httpError(400, `${field} is required.`);
  }
  if (text.length > maxLength) {
    throw httpError(400, `${field} must be ${maxLength} characters or fewer.`);
  }
  return text || null;
}

function parseAlbumBoolean(value, fallback, field = "published") {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  if (typeof value === "boolean") {
    return value;
  }

  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  throw httpError(400, `${field} must be a boolean.`);
}

function slugifyAlbumTitle(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 200)
    .replace(/-+$/g, "");
}

function fallbackAlbumSlug() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `album-${date}-${crypto.randomBytes(4).toString("hex")}`;
}

async function findAlbumBySlug(token, slug) {
  const params = new URLSearchParams({
    "filter[slug][_eq]": slug,
    fields: ALBUM_ITEM_FIELDS,
    limit: "1"
  });
  const data = await directusRequest(`/items/albums?${params.toString()}`, token);
  return data.data?.[0] || null;
}

async function getAlbumById(token, albumId) {
  try {
    const data = await directusRequest(
      `/items/albums/${encodeURIComponent(albumId)}?fields=${encodeURIComponent(ALBUM_ITEM_FIELDS)}`,
      token
    );
    return data.data;
  } catch (error) {
    if ((error.directusHttpStatus || error.statusCode) === 404) {
      throw httpError(404, `Album ${albumId} was not found.`);
    }
    throw error;
  }
}

// A PATCH must return the same expanded files and renditions as a management read.
function managedPhotoPath(photoId) {
  return `/items/album_photos/${encodeURIComponent(photoId)}?fields=${encodeURIComponent(ALBUM_PHOTO_FIELDS)}&deep[renditions][_limit]=-1`;
}

async function getAlbumPhoto(token, albumId, photoId) {
  let photo;
  try {
    const data = await directusRequest(managedPhotoPath(photoId), token);
    photo = data.data;
  } catch (error) {
    if ((error.directusHttpStatus || error.statusCode) === 404) {
      throw httpError(404, `Album photo ${photoId} was not found.`);
    }
    throw error;
  }

  if (String(directusRelationId(photo.album_id)) !== String(albumId)) {
    throw httpError(404, `Album photo ${photoId} was not found in album ${albumId}.`);
  }
  return photo;
}

async function listAlbumPhotos(token, albumId) {
  // Page only the selected album instead of expanding every album's entire gallery.
  const params = new URLSearchParams({ "filter[album_id][_eq]": albumId,
    fields: ALBUM_PHOTO_FIELDS, "deep[renditions][_limit]": "-1", sort: "sort_order,id", limit: "100" });
  const photos = [];
  for (let offset = 0; ; offset += 100) {
    params.set("offset", String(offset));
    const rows = (await directusRequest(`/items/album_photos?${params}`, token)).data || [];
    photos.push(...rows);
    if (rows.length < 100) return photos;
  }
}

function albumUploadTag(batchId, index, rendition) {
  return `album-upload:${batchId}:${index}:${rendition}`;
}

async function findAlbumPhotosByUploadKeys(token, albumId, keys) {
  if (!keys.length) return [];
  // A photo is a usage. Several rows in this album can share one original.
  const params = new URLSearchParams({
    "filter[album_id][_eq]": albumId,
    "filter[upload_key][_in]": keys.join(","),
    fields: ALBUM_PHOTO_FIELDS,
    limit: "-1"
  });
  const data = await directusRequest(
    `/items/album_photos?${params.toString()}`,
    token
  );
  return Array.isArray(data.data) ? data.data : [];
}

function directusRelationId(value) {
  if (value && typeof value === "object") {
    return value.id ?? null;
  }
  return value ?? null;
}

function serializeManagedAlbum(album) {
  const photos = Array.isArray(album.photos)
    ? [...album.photos].sort((left, right) => {
        const orderDifference =
          Number(left?.sort_order || 0) - Number(right?.sort_order || 0);
        return orderDifference || Number(left?.id || 0) - Number(right?.id || 0);
      })
    : [];
  const publishedPhotos = photos.filter((photo) =>
    parseBoolean(photo?.published, false)
  );
  return {
    id: album.id,
    title: album.title || "",
    slug: album.slug || "",
    description: album.description || "",
    coverImage: directusFileId(album.cover_image),
    published: parseBoolean(album.published, false),
    photoCount: photos.length,
    publishedPhotoCount: publishedPhotos.length,
    hdrPhotoCount: photos.filter((photo) => directusFileId(photo?.hdr_image)).length,
    photos: photos.map(serializeManagedPhoto),
    createdAt: album.created_at || null,
    updatedAt: album.updated_at || null,
    url: `/albums/${album.slug}`
  };
}

async function handleAlbumManageList(res, url) {
  const token = await directusLogin();
  const page = Math.max(1, Math.min(100000, parseInteger(url?.searchParams.get("page")) || 1));
  const params = new URLSearchParams({ fields: ALBUM_ITEM_FIELDS, sort: "-created_at,-id",
    limit: "21", offset: String((page - 1) * 20) });
  const rows = (await directusRequest(`/items/albums?${params}`, token)).data || [];
  const albums = rows.slice(0, 20).map(serializeManagedAlbum);
  if (albums.length) {
    // Two groups per album replace every expanded photo/rendition in a picker response.
    const counts = new URLSearchParams({ "filter[album_id][_in]": albums.map(a => a.id).join(","),
      "aggregate[count]": "id,hdr_image", "groupBy[]": "album_id,published", limit: "-1" });
    const groups = (await directusRequest(`/items/album_photos?${counts}`, token)).data || [];
    for (const album of albums) for (const group of groups.filter(g => Number(g.album_id) === Number(album.id))) {
      album.photoCount += Number(group.count?.id || 0);
      album.hdrPhotoCount += Number(group.count?.hdr_image || 0);
      if (parseBoolean(group.published)) album.publishedPhotoCount += Number(group.count?.id || 0);
    }
  }
  sendJson(res, 200, { status: "ok", albums, hasMore: rows.length > 20 });
}

// The workspace reads its album, photos and homepage choice in one response. A
// CMS without the homepage field still manages the album; only that control is off.
async function sendManagedAlbum(res, token, album) {
  album.photos = await listAlbumPhotos(token, album.id);
  // home: null shows the whole album, a list shows those photos, [] shows none.
  let home = [];
  let homeError = "";
  try {
    home = (await homePortfolio.readSelection(Number(album.id))).photoIds;
  } catch (error) {
    if (!isCmsSchemaError(error)) throw error;
    homeError = CMS_SCHEMA_MESSAGE;
  }
  sendJson(res, 200, { status: "ok", album: serializeManagedAlbum(album), home, homeError });
}

async function handleAlbumManageGet(res, albumId) {
  const token = await directusLogin();
  await sendManagedAlbum(res, token, await getAlbumById(token, albumId));
}

/** Draft albums have no public page; the author opens them by their address. */
async function handleAlbumManageBySlug(res, slug) {
  const text = String(slug || "").trim().toLowerCase();
  if (!text || text.length > 200) throw httpError(400, "相簿地址无效。");
  const token = await directusLogin();
  const album = await findAlbumBySlug(token, text);
  if (!album) throw httpError(404, "没有找到这本相簿。");
  await sendManagedAlbum(res, token, album);
}

async function createUniqueAlbumSlug(token, title, requestedSlug) {
  const explicitSlug = String(requestedSlug ?? "").trim().toLowerCase();
  if (explicitSlug) {
    if (explicitSlug.length > 200) {
      throw httpError(400, "slug must be 200 characters or fewer.");
    }
    validateSlug(explicitSlug);
    if (await findAlbumBySlug(token, explicitSlug)) {
      throw httpError(409, `An album with slug ${explicitSlug} already exists.`);
    }
    return explicitSlug;
  }

  const base = slugifyAlbumTitle(title) || fallbackAlbumSlug();
  if (!(await findAlbumBySlug(token, base))) {
    return base;
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const suffix = crypto.randomBytes(3).toString("hex");
    const candidate = `${base.slice(0, 193).replace(/-+$/g, "")}-${suffix}`;
    if (!(await findAlbumBySlug(token, candidate))) {
      return candidate;
    }
  }
  throw httpError(409, "Could not generate a unique album slug.");
}

async function handleAlbumCreate(req, res) {
  const body = await readJsonBody(req);
  const title = normalizeAlbumText(body.title, "title", 200, { required: true });
  const description = normalizeAlbumText(body.description, "description", 5000);
  const published = parseAlbumBoolean(body.published, true);
  const token = await directusLogin();
  const slug = await createUniqueAlbumSlug(token, title, body.slug);
  const now = new Date().toISOString();

  try {
    const result = await directusRequest("/items/albums", token, {
      method: "POST",
      body: {
        title,
        slug,
        description,
        published,
        cover_image: null,
        created_at: now,
        updated_at: now
      }
    });
    const album = result.data;
    sendJson(res, 201, {
      status: "ok",
      album: serializeManagedAlbum({ ...album, photos: [] })
    });
  } catch (error) {
    if (
      [400, 409, 422].includes(error.directusHttpStatus || error.statusCode) &&
      /(?:unique|duplicate)/i.test(error.message || "")
    ) {
      throw httpError(409, `An album with slug ${slug} already exists.`);
    }
    throw error;
  }
}

function pickAlbumPatch(body) {
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(body, "title")) {
    patch.title = normalizeAlbumText(body.title, "title", 200, { required: true });
  }
  if (Object.prototype.hasOwnProperty.call(body, "description")) {
    patch.description = normalizeAlbumText(body.description, "description", 5000);
  }
  if (Object.prototype.hasOwnProperty.call(body, "published")) {
    patch.published = parseAlbumBoolean(body.published, false);
  }
  if (Object.prototype.hasOwnProperty.call(body, "slug")) {
    throw httpError(400, "Album slugs cannot be changed after creation.");
  }
  if (!Object.keys(patch).length) {
    throw httpError(400, "No editable album fields were provided.");
  }
  return patch;
}

async function handleAlbumPatch(req, res, albumId) {
  const body = await readJsonBody(req);
  const patch = pickAlbumPatch(body);
  const token = await directusLogin();
  await getAlbumById(token, albumId);
  const result = await directusRequest(
    `/items/albums/${encodeURIComponent(albumId)}`,
    token,
    {
      method: "PATCH",
      body: { ...patch, updated_at: new Date().toISOString() }
    }
  );
  const photos = await listAlbumPhotos(token, albumId);
  sendJson(res, 200, {
    status: "ok",
    album: serializeManagedAlbum({ ...result.data, photos })
  });
}

function parseAlbumUploadManifest(rawManifest, pairs) {
  if (!rawManifest) {
    throw httpError(400, "manifest is required.");
  }

  let parsed;
  try {
    parsed = JSON.parse(rawManifest);
  } catch {
    throw httpError(400, "manifest must be valid JSON.");
  }

  const entries = Array.isArray(parsed) ? parsed : parsed?.photos;
  if (!Array.isArray(entries)) {
    throw httpError(400, "manifest must be an array or contain a photos array.");
  }

  const entryByKey = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw httpError(400, "Each manifest photo must be an object.");
    }

    let key;
    try {
      key = manifestPhotoPairKey(entry);
    } catch (error) {
      throw httpError(400, error.message);
    }
    if (entryByKey.has(key)) {
      throw httpError(400, `Manifest photo basename "${key}" is duplicated.`);
    }

    entryByKey.set(key, {
      key,
      caption: normalizeAlbumText(entry.caption, "caption", 2000),
      altText: normalizeAlbumText(entry.altText ?? entry.alt_text, "altText", 500),
      published: parseAlbumBoolean(entry.published, true, "photo published")
    });
  }

  const pairKeys = new Set(pairs.map((pair) => pair.key));
  for (const key of entryByKey.keys()) {
    if (!pairKeys.has(key)) {
      throw httpError(400, `Manifest photo "${key}" has no matching SDR upload.`);
    }
  }
  for (const pair of pairs) {
    if (!entryByKey.has(pair.key)) {
      throw httpError(400, `SDR photo "${pair.key}" is missing from the manifest.`);
    }
  }

  return pairs.map((pair) => ({
    ...pair,
    ...entryByKey.get(pair.key)
  }));
}

async function validateAlbumUpload(parsed) {
  try {
    validateAlbumBatchLimits(
      parsed.files.sdrFiles,
      parsed.files.hdrFiles,
      {
        maxPhotos: MAX_ALBUM_PHOTOS,
        maxFileBytes: MAX_ALBUM_IMAGE_BYTES
      }
    );
  } catch (error) {
    throw httpError(413, error.message);
  }

  let pairs;
  try {
    pairs = pairAlbumFiles(parsed.files.sdrFiles, parsed.files.hdrFiles);
  } catch (error) {
    throw httpError(400, error.message);
  }

  if (!pairs.length) {
    throw httpError(400, "At least one SDR photo is required.");
  }
  if (pairs.length > MAX_ALBUM_PHOTOS) {
    throw httpError(413, `At most ${MAX_ALBUM_PHOTOS} photos are allowed per batch.`);
  }

  const normalizedPairs = parseAlbumUploadManifest(parsed.fields.manifest, pairs);
  const validated = [];
  for (const pair of normalizedPairs) {
    let sdrMetadata;
    let hdrMetadata = null;
    try {
      sdrMetadata = validateSdrProbe(
        await probeAlbumImage(pair.sdr.tempPath)
      );
      if (pair.hdr) {
        hdrMetadata = validateHdrProbe(
          await probeAlbumImage(pair.hdr.tempPath)
        );
        validatePairedAspectRatio(sdrMetadata, hdrMetadata);
      }
    } catch (error) {
      throw httpError(
        422,
        `Photo "${pair.key}" failed validation: ${error.message}`
      );
    }

    validated.push({
      ...pair,
      sdrMetadata,
      hdrMetadata
    });
  }
  return validated;
}

async function probeAlbumImage(sourcePath) {
  const { stdout } = await runProcess(FFPROBE_PATH, [
    "-v",
    "error",
    "-count_frames",
    "-select_streams",
    "v:0",
    "-show_streams",
    "-of",
    "json",
    sourcePath
  ]);
  const parsed = JSON.parse(stdout);
  const stream = parsed.streams?.[0];
  if (!stream) {
    throw new Error("No image stream was detected.");
  }
  return stream;
}

async function downloadDirectusAssetToFile(token, fileId, targetPath) {
  const assetUrl = new URL(
    `${DIRECTUS_URL}/assets/${encodeURIComponent(fileId)}`
  );
  const response = await fetchDirectusAsset(assetUrl, token);
  if (!response.ok) {
    throw httpError(
      response.status,
      `Could not read the existing SDR photo: ${response.statusText}.`
    );
  }

  await downloadToFile(response, targetPath, MAX_ALBUM_IMAGE_BYTES);
}

async function deleteDirectusFileSafely(token, fileId, context = "file", remove = imageLibrary.removeIfUnused) {
  try {
    await remove(token, fileId);
    return null;
  } catch (error) {
    console.error(
      `[albums] Could not remove ${context} ${fileId}: ${error.message}`
    );
    return { fileId: String(fileId), error };
  }
}

async function rollbackAlbumUpload(
  token,
  albumId,
  photoIds,
  fileIds,
  reconciliationTags,
  removeFile
) {
  const reconciled = await reconcileAlbumBatchResources({
    photoIds,
    fileIds,
    reconciliationTags,
    findFileByTag: (tag) =>
      findDirectusFileByUploadTag(token, tag),
    findPhotosByUploadKeys: (keys) =>
      findAlbumPhotosByUploadKeys(token, albumId, keys)
  });

  const errors = await rollbackAlbumBatch({
    photoIds: reconciled.photoIds,
    fileIds: reconciled.fileIds,
    deletePhoto: (photoId) =>
      directusRequest(
        `/items/album_photos/${encodeURIComponent(photoId)}`,
        token,
        { method: "DELETE" }
      ),
    deleteFile: (fileId) => removeFile(token, fileId)
  });
  const failures = [...reconciled.errors, ...errors];
  for (const failure of failures) {
    console.error(
      `[albums] Could not roll back ${failure.kind} ${failure.id}: ${failure.error.message}`
    );
  }
  return failures;
}

function serializeManagedPhoto(photo) {
  const renditions = Array.isArray(photo.renditions)
    ? photo.renditions.map((rendition) => ({
        id: Number(rendition.id),
        kind: rendition.kind,
        versionName: rendition.version_name || null,
        tags: rendition.tags || [],
        file: directusFileId(rendition.file),
        transfer: rendition.transfer || null,
        primaries: rendition.primaries || null,
        bitDepth: Number(rendition.bit_depth || 0) || null,
        isDefault: parseBoolean(rendition.is_default, false)
      }))
    : [];
  const hlgRendition = renditions.find((rendition) => rendition.kind === "hlg");
  // Directus has already corrected these dimensions for EXIF rotation.
  const width = Number(photo.sdr_image?.width);
  const height = Number(photo.sdr_image?.height);
  const hasDimensions = Number.isInteger(width) && width > 0 &&
    Number.isInteger(height) && height > 0;
  return {
    id: photo.id,
    albumId: directusRelationId(photo.album_id),
    sdrImage: directusFileId(photo.sdr_image),
    width: hasDimensions ? width : null,
    height: hasDimensions ? height : null,
    hdrImage: directusFileId(photo.hdr_image),
    caption: photo.caption || "",
    altText: photo.alt_text || "",
    hdrTransfer: photo.hdr_transfer || null,
    hdrPrimaries: photo.hdr_primaries || null,
    hdrBitDepth: photo.hdr_bit_depth ?? null,
    hlgImage: hlgRendition?.file || null,
    filmScanFrameId: directusRelationId(photo.film_scan_frame_id),
    filmStock: photo.film_stock || null,
    filmProcess: photo.film_process || null,
    filmScanner: photo.film_scanner || null,
    filmFrameFormat: photo.film_frame_format || null,
    renditions,
    published: parseBoolean(photo.published, false),
    sortOrder: Number(photo.sort_order || 0),
    createdAt: photo.created_at || null,
    updatedAt: photo.updated_at || null
  };
}

async function createAlbumPhotoWithReconciliation(
  token,
  albumId,
  payload,
  uploadKey,
  images
) {
  try {
    const response = await directusRequest("/items/album_photos", token, {
      method: "POST",
      body: payload
    });
    if (response.data?.id) {
      return response.data;
    }

    const error = httpError(
      502,
      `Directus did not return the saved photo "${uploadKey}".`
    );
    error.directusAmbiguous = true;
    throw error;
  } catch (error) {
    if (error.committedRecord?.id) return error.committedRecord;
    if (error.directusAmbiguous) {
      try {
        const [reconciledPhoto] = await findAlbumPhotosByUploadKeys(token, albumId, [payload.upload_key]);
        if (reconciledPhoto) {
          return reconciledPhoto;
        }
      } catch (reconciliationError) {
        error.reconciliationError = reconciliationError;
      }
      images.retainUnconfirmed([payload.sdr_image, payload.hdr_image]);
    }
    throw error;
  }
}

async function handleAlbumPhotoUpload(req, res, albumId) {
  let parsed = null;
  let token = null;
  const batchId = crypto.randomUUID();
  const createdPhotoIds = [];
  const images = imageLibrary.batch();
  const reconciliationTags = [];
  let coverChange;

  try {
    parsed = await parseAlbumMultipart(req);
    const uploads = await validateAlbumUpload(parsed);
    token = await directusLogin();
    await getAlbumById(token, albumId);
    const existingPhotos = await listAlbumPhotos(token, albumId);
    const maxSortOrder = existingPhotos.reduce(
      (maximum, photo) =>
        Math.max(maximum, Number.parseInt(photo.sort_order, 10) || 0),
      -1
    );
    const now = new Date().toISOString();
    const createdPhotos = [];

    for (let index = 0; index < uploads.length; index += 1) {
      const upload = uploads[index];
      const sdrUploadTag = albumUploadTag(batchId, index, "sdr");
      reconciliationTags.push(sdrUploadTag);
      const sdrFileId = await images.upload(
        token,
        upload.sdr,
        upload.caption || upload.altText || upload.sdr.originalName,
        { reconciliationTag: sdrUploadTag, storageKind: "album" }
      );

      let hdrFileId = null;
      if (upload.hdr) {
        const hdrUploadTag = albumUploadTag(batchId, index, "hdr");
        reconciliationTags.push(hdrUploadTag);
        hdrFileId = await images.upload(
          token,
          upload.hdr,
          `${upload.caption || upload.altText || upload.hdr.originalName} HDR`,
          { reconciliationTag: hdrUploadTag, storageKind: "album" }
        );
      }

      const savedPhoto = await createAlbumPhotoWithReconciliation(
        token,
        albumId,
        {
          album_id: Number(albumId),
          upload_key: sdrUploadTag,
          sdr_image: sdrFileId,
          hdr_image: hdrFileId,
          caption: upload.caption,
          alt_text: upload.altText,
          hdr_transfer: upload.hdrMetadata?.transfer || null,
          hdr_primaries: upload.hdrMetadata?.primaries || null,
          hdr_bit_depth: upload.hdrMetadata?.bitDepth || null,
          published: upload.published,
          sort_order: maxSortOrder + index + 1,
          created_at: now,
          updated_at: now
        },
        upload.key,
        images
      );
      createdPhotoIds.push(savedPhoto.id);
      createdPhotos.push(savedPhoto);
    }

    await assignBatchCover(token, albumId, createdPhotoIds, change => { coverChange = change; });

    sendJson(res, 201, {
      status: "ok",
      albumId: Number(albumId),
      imageUsage: images.usage(),
      photos: createdPhotos.map(serializeManagedPhoto)
    });
  } catch (error) {
    if (
      token &&
      (createdPhotoIds.length ||
        images.created.size ||
        reconciliationTags.length)
    ) {
      const cleanupFailures = await withAlbumMutation(albumId, async () => {
        if (coverChange) await restoreBatchCover(token, coverChange, createdPhotoIds);
        return rollbackAlbumUpload(token, albumId, createdPhotoIds, [...images.created], reconciliationTags, images.discard);
      });
      if (cleanupFailures.length) {
        error.cleanupFailures = cleanupFailures;
      }
    }
    throw error;
  } finally {
    await images.release();
    if (parsed?.tempDir) {
      await fsp
        .rm(parsed.tempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
}

function pickAlbumPhotoPatch(body) {
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(body, "caption")) {
    patch.caption = normalizeAlbumText(body.caption, "caption", 2000);
  }
  if (
    Object.prototype.hasOwnProperty.call(body, "altText") ||
    Object.prototype.hasOwnProperty.call(body, "alt_text")
  ) {
    patch.alt_text = normalizeAlbumText(
      body.altText ?? body.alt_text,
      "altText",
      500
    );
  }
  if (Object.prototype.hasOwnProperty.call(body, "published")) {
    patch.published = parseAlbumBoolean(
      body.published,
      false,
      "photo published"
    );
  }
  if (!Object.keys(patch).length) {
    throw httpError(400, "No editable photo fields were provided.");
  }
  return patch;
}

function remainingAlbumCover(photos, excludedPhotoId, currentCover) {
  let first = null;
  for (const photo of photos) {
    if (String(photo.id) === String(excludedPhotoId) || !parseBoolean(photo.published, false)) continue;
    const file = directusFileId(photo.sdr_image);
    if (!file) continue;
    // Another published photo can still supply this exact cover.
    if (file === currentCover) return file;
    first ??= file;
  }
  return first;
}

// File transfer and rendering run outside the album queue. Re-read both the
// cover and eligible photos inside it before publishing any automatic cover.
async function assignBatchCover(token, albumId, photoIds, recordChange) {
  if (!photoIds.length) return;
  await withAlbumMutation(String(albumId), async () => {
    const previous = directusFileId((await getAlbumById(token, albumId)).cover_image);
    if (previous) return;
    const query = new URLSearchParams({ "filter[album_id][_eq]": albumId, "filter[id][_in]": photoIds.join(","),
      "filter[published][_eq]": "true", fields: "sdr_image", sort: "sort_order,id", limit: "1" });
    const [photo] = (await directusRequest(`/items/album_photos?${query}`, token)).data;
    const assigned = directusFileId(photo?.sdr_image);
    if (!assigned) return;
    await recordChange({ albumId: String(albumId), previous, assigned });
    await setAlbumCoverFile(token, albumId, assigned, previous);
  });
}

// Called under the same album queue as manual cover edits and photo removals.
async function restoreBatchCover(token, change, removedPhotoIds) {
  const current = directusFileId((await getAlbumById(token, change.albumId)).cover_image);
  if (current !== change.assigned) return;
  const removed = new Set(removedPhotoIds.map(String));
  const remaining = await listAlbumPhotos(token, change.albumId);
  if (remaining.some(photo => !removed.has(String(photo.id)) && parseBoolean(photo.published, false) &&
      directusFileId(photo.sdr_image) === current)) return;
  await setAlbumCoverFile(token, change.albumId, change.previous, change.assigned);
}

async function setAlbumCoverFile(token, albumId, fileId, expected) {
  const patch = { cover_image: fileId, updated_at: new Date().toISOString() };
  try {
    if (expected !== undefined) {
      // Send the expected value to the CMS too, so an intervening Data Studio
      // edit is respected when applying or undoing an automatic assignment.
      const filter = { id: { _eq: albumId }, cover_image: expected === null ? { _null: true } : { _eq: expected } };
      const { data } = await directusRequest("/items/albums?fields=id,cover_image", token, {
        method: "PATCH", body: { query: { filter }, data: patch }
      });
      return data.length > 0;
    }
    await directusRequest(`/items/albums/${encodeURIComponent(albumId)}`, token, {
      method: "PATCH", body: patch
    });
    return true;
  } catch (error) {
    // A lost cover response can follow a committed photo batch. Confirm the
    // assignment before rolling back photos that now supply the album cover.
    if (!error.directusAmbiguous) throw error;
    const saved = Array.isArray(error.committedRecord) ? error.committedRecord[0] : error.committedRecord;
    const album = saved || await getAlbumById(token, albumId);
    const current = directusFileId(album.cover_image);
    if (current !== fileId) {
      if (expected !== undefined && current !== expected) return false;
      throw error;
    }
    // A lost response bypassed the successful-write archive hook.
    await contentArchive.after({ collection: "albums", method: "PATCH" }, album);
    return true;
  }
}

async function handleAlbumPhotoPatch(req, res, albumId, photoId) {
  const body = await readJsonBody(req);
  const patch = pickAlbumPhotoPatch(body);
  const token = await directusLogin();
  const [album, photo] = await Promise.all([
    getAlbumById(token, albumId),
    getAlbumPhoto(token, albumId, photoId)
  ]);
  const wasPublished = parseBoolean(photo.published, false);
  const nextPublished =
    Object.prototype.hasOwnProperty.call(patch, "published")
      ? patch.published
      : wasPublished;

  const response = await directusRequest(
    managedPhotoPath(photoId),
    token,
    {
      method: "PATCH",
      body: { ...patch, updated_at: new Date().toISOString() }
    }
  );

  const currentCover = directusFileId(album.cover_image);
  let coverImage = currentCover;
  try {
    const photoSdr = directusFileId(photo.sdr_image);
    if (!nextPublished && currentCover === photoSdr) {
      const photos = await listAlbumPhotos(token, albumId);
      coverImage = remainingAlbumCover(photos, photoId, currentCover);
    } else if (nextPublished && !currentCover) {
      coverImage = photoSdr;
    }
    if (coverImage !== currentCover && !(await setAlbumCoverFile(token, albumId, coverImage, currentCover))) {
      // A concurrent CMS edit won the conditional write. Return its actual cover.
      coverImage = directusFileId((await getAlbumById(token, albumId)).cover_image);
    }
  } catch (error) {
    if (
      Object.prototype.hasOwnProperty.call(patch, "published") &&
      patch.published !== wasPublished
    ) {
      await directusRequest(
        `/items/album_photos/${encodeURIComponent(photoId)}`,
        token,
        {
          method: "PATCH",
          body: {
            published: wasPublished,
            updated_at: new Date().toISOString()
          }
        }
      ).catch((rollbackError) => {
        console.error(
          `[albums] Could not roll back photo ${photoId} publication state: ${rollbackError.message}`
        );
      });
    }
    throw error;
  }

  sendJson(res, 200, {
    status: "ok",
    photo: serializeManagedPhoto(response.data),
    coverImage
  });
}

function versionMetadata(body) {
  const name = body?.name;
  const tags = body?.tags ?? [];
  if (typeof name !== "string" || !name.trim() || name.trim().length > 160) {
    throw httpError(400, "请填写不超过 160 个字符的版本名。");
  }
  if (!Array.isArray(tags) || tags.some(tag => typeof tag !== "string")) {
    throw httpError(400, "版本标签应为文本列表。");
  }
  return { version_name: name.trim(), tags: [...new Set(tags.map(tag => tag.trim()).filter(Boolean))] };
}

// A version's rendition row carries its colour encoding, so an HDR version is
// shown as HDR rather than as an untagged SDR file.
const SDR_VERSION_COLOR = { transfer: "srgb", primaries: "bt709", bit_depth: 8 };
function versionColor(hdr) {
  return hdr ? { transfer: hdr.transfer, primaries: hdr.primaries, bit_depth: hdr.bitDepth } : SDR_VERSION_COLOR;
}

async function handlePhotoVersion(req, res, albumId, photoId) {
  const token = await directusLogin();
  const touchPhoto = () => directusRequest(`/items/album_photos/${photoId}`, token, {
    // Existing photo update hooks invalidate the public album detail.
    method: "PATCH", body: { updated_at: new Date().toISOString() }
  });
  if (req.method === "PATCH") {
    const body = await readJsonBody(req);
    const metadata = versionMetadata(body);
    await withAlbumMutation(albumId, async () => {
      const photo = await getAlbumPhoto(token, albumId, photoId);
      const existing = (photo.renditions || []).find(row => directusFileId(row.file) === body.fileId);
      if (existing) {
        await directusRequest(`/items/album_photo_renditions/${existing.id}`, token, { method: "PATCH", body: metadata });
      } else {
        // Older photos may point straight to an asset without a rendition row.
        const sdr = directusFileId(photo.sdr_image);
        const hdr = directusFileId(photo.hdr_image);
        if (!body.fileId || ![sdr, hdr].includes(body.fileId)) throw httpError(404, "未找到此照片的版本。");
        const color = body.fileId === hdr && body.fileId !== sdr
          ? { transfer: photo.hdr_transfer || null, primaries: photo.hdr_primaries || null, bit_depth: photo.hdr_bit_depth || null }
          : SDR_VERSION_COLOR;
        await directusRequest("/items/album_photo_renditions", token, { method: "POST", body: {
          photo_id: Number(photoId), file: body.fileId, kind: "custom", ...color, ...metadata, created_at: new Date().toISOString()
        } });
      }
      await touchPhoto();
    });
  } else {
    // Parsing, probing and uploading run outside the album's mutation lock,
    // which only covers the CMS writes, so other edits are not held for minutes.
    await getAlbumPhoto(token, albumId, photoId);
    const parsed = await parseAlbumMultipart(req);
    const images = imageLibrary.batch();
    let fileId;
    let keepFile = false;
    let ambiguousWrite = false;
    try {
      const file = parsed.files.sdrFiles[0];
      if (!file || parsed.files.sdrFiles.length !== 1 || parsed.files.hdrFiles.length) {
        throw httpError(400, "每次请选择一份版本文件。");
      }
      let manifest;
      try { manifest = JSON.parse(parsed.fields.manifest || "{}"); }
      catch { throw httpError(400, "版本信息无效。"); }
      const metadata = versionMetadata(manifest);
      let color;
      try {
        const probe = await probeAlbumImage(file.tempPath);
        if (normalizeHdrTransfer(probe.color_transfer)) color = versionColor(validateHdrProbe(probe));
        else {
          validateSdrProbe(probe);
          color = versionColor(null);
        }
      } catch (error) { throw httpError(422, error.message); }
      fileId = await images.upload(token, file, metadata.version_name, {
        reconciliationTag: `album-version:${albumId}:${photoId}:${crypto.randomUUID()}`, storageKind: "album"
      });
      await withAlbumMutation(albumId, async () => {
        const photo = await getAlbumPhoto(token, albumId, photoId);
        const owned = [photo.sdr_image, photo.hdr_image, ...(photo.renditions || []).map(row => row.file)];
        if (owned.some(value => directusFileId(value) === fileId)) {
          throw httpError(409, "这份原图已属于当前照片，请直接编辑它的版本名。");
        }
        try {
          await directusRequest("/items/album_photo_renditions", token, { method: "POST", body: {
            photo_id: Number(photoId), file: fileId, kind: "custom", ...color, ...metadata, created_at: new Date().toISOString()
          } });
          keepFile = true;
        } catch (error) {
          // A lost CMS response can follow a successful write; retain its original.
          ambiguousWrite = Boolean(error.directusAmbiguous);
          keepFile = ambiguousWrite || Boolean(error.committedRecord);
          throw error;
        }
        await touchPhoto();
      });
    } finally {
      if (fileId && !keepFile && images.created.has(fileId)) {
        await deleteDirectusFileSafely(token, fileId, "uncommitted album version", images.discard);
      }
      await images.release(ambiguousWrite);
      await fsp.rm(parsed.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  sendJson(res, 200, { photo: serializeManagedPhoto(await getAlbumPhoto(token, albumId, photoId)) });
}

async function handleAlbumPhotoHdrUpload(req, res, albumId, photoId) {
  let parsed = null;
  let token = null;
  const images = imageLibrary.batch();
  let uploadedHdrFileId = null;
  let hdrCommitted = false;
  let preserveUploadedFile = false;

  try {
    parsed = await parseAlbumMultipart(req);
    if (parsed.files.sdrFiles.length) {
      throw httpError(
        400,
        "Manual HDR upload accepts only one HDR AVIF file."
      );
    }
    if (parsed.files.hdrFiles.length !== 1) {
      throw httpError(
        400,
        "Manual HDR upload requires exactly one HDR AVIF file."
      );
    }

    const hdrUpload = parsed.files.hdrFiles[0];
    try {
      validateAlbumBatchLimits([], [hdrUpload], {
        maxPhotos: 1,
        maxFileBytes: MAX_ALBUM_IMAGE_BYTES
      });
    } catch (error) {
      throw httpError(413, error.message);
    }

    let hdrMetadata;
    try {
      hdrMetadata = validateHdrProbe(
        await probeAlbumImage(hdrUpload.tempPath)
      );
    } catch (error) {
      throw httpError(422, `HDR photo failed validation: ${error.message}`);
    }

    token = await directusLogin();
    let photo = await getAlbumPhoto(token, albumId, photoId);
    const sdrFileId = directusFileId(photo.sdr_image);
    if (!sdrFileId) {
      throw httpError(422, "The selected photo does not have an SDR image.");
    }

    const sdrValidationPath = path.join(
      parsed.tempDir,
      `existing-sdr-${photoId}`
    );
    assertInside(parsed.tempDir, sdrValidationPath);
    await downloadDirectusAssetToFile(
      token,
      sdrFileId,
      sdrValidationPath
    );
    try {
      const sdrMetadata = validateSdrProbe(
        await probeAlbumImage(sdrValidationPath)
      );
      validatePairedAspectRatio(sdrMetadata, hdrMetadata);
    } catch (error) {
      throw httpError(
        422,
        `HDR photo does not match the selected SDR photo: ${error.message}`
      );
    }

    const assertReplaceable = current => {
      const replacing = current.renditions?.find(row => row.kind === hdrMetadata.transfer);
      const replacedFiles = [directusFileId(replacing?.file)];
      if (hdrMetadata.transfer === "pq") replacedFiles.push(directusFileId(current.hdr_image));
      if (current.renditions?.some(row => row.version_name && replacedFiles.includes(directusFileId(row.file)))) {
        throw httpError(409, "原图已有版本名，请使用「新增版本」保留现有版本。");
      }
    };
    assertReplaceable(photo);

    const reconciliationTag =
      `album-hdr:${albumId}:${photoId}:${crypto.randomUUID()}`;
    uploadedHdrFileId = await images.upload(
      token,
      hdrUpload,
      `${photo.caption || photo.alt_text || hdrUpload.originalName} HDR`,
      { reconciliationTag, storageKind: "album" }
    );

    // Validation and the upload above can take minutes; hold the album's
    // mutation lock only for the CMS writes, on a fresh read of the photo.
    const renditionKind = hdrMetadata.transfer;
    let savedPhoto;
    let existingRendition = null;
    await withAlbumMutation(albumId, async () => {
      photo = await getAlbumPhoto(token, albumId, photoId);
      if (directusFileId(photo.sdr_image) !== sdrFileId) {
        throw httpError(409, "照片的 SDR 原图已被修改，请重新上传 HDR。");
      }
      assertReplaceable(photo);
      existingRendition = Array.isArray(photo.renditions)
        ? photo.renditions.find((rendition) => rendition.kind === renditionKind)
        : null;
      const patch =
        renditionKind === "pq"
          ? {
              hdr_image: uploadedHdrFileId,
              hdr_transfer: hdrMetadata.transfer,
              hdr_primaries: hdrMetadata.primaries,
              hdr_bit_depth: hdrMetadata.bitDepth,
              updated_at: new Date().toISOString()
            }
          : { updated_at: new Date().toISOString() };
      try {
        const response = await directusRequest(
          `/items/album_photos/${encodeURIComponent(photoId)}`,
          token,
          {
            method: "PATCH",
            body: patch
          }
        );
        savedPhoto = { ...photo, ...response.data };
      } catch (error) {
        if (!error.directusAmbiguous) {
          throw error;
        }
        preserveUploadedFile = true;
        const reconciledPhoto = await getAlbumPhoto(token, albumId, photoId);
        if (
          renditionKind === "pq" &&
          String(directusFileId(reconciledPhoto.hdr_image)) !==
          String(uploadedHdrFileId)
        ) {
          throw error;
        }
        savedPhoto = reconciledPhoto;
      }
      const renditionPayload = {
        photo_id: Number(photoId),
        film_scan_frame_id: directusRelationId(photo.film_scan_frame_id),
        kind: renditionKind,
        file: uploadedHdrFileId,
        transfer: hdrMetadata.transfer,
        primaries: hdrMetadata.primaries,
        bit_depth: hdrMetadata.bitDepth,
        is_default: renditionKind === "pq" || !directusFileId(photo.hdr_image),
        created_at: existingRendition?.created_at || new Date().toISOString()
      };
      try {
        if (existingRendition?.id) {
          await directusRequest(
            `/items/album_photo_renditions/${existingRendition.id}`,
            token,
            { method: "PATCH", body: renditionPayload }
          );
        } else {
          await directusRequest("/items/album_photo_renditions", token, {
            method: "POST",
            body: renditionPayload
          });
        }
      } catch (error) {
        if (error.directusAmbiguous && !error.committedRecord) preserveUploadedFile = true;
        if (renditionKind === "pq") {
          await directusRequest(`/items/album_photos/${photoId}`, token, {
            method: "PATCH",
            body: {
              hdr_image: directusFileId(photo.hdr_image),
              hdr_transfer: photo.hdr_transfer,
              hdr_primaries: photo.hdr_primaries,
              hdr_bit_depth: photo.hdr_bit_depth,
              updated_at: new Date().toISOString()
            }
          }).catch(() => {});
        }
        throw error;
      }
      savedPhoto = await getAlbumPhoto(token, albumId, photoId);
      hdrCommitted = true;
    });

    const previousHdrFileId =
      directusFileId(existingRendition?.file) ||
      (renditionKind === "pq" ? directusFileId(photo.hdr_image) : null);
    let cleanupFailure = null;
    if (
      previousHdrFileId &&
      String(previousHdrFileId) !== String(uploadedHdrFileId)
    ) {
      cleanupFailure = await deleteDirectusFileSafely(
        token,
        previousHdrFileId,
        "replaced HDR photo"
      );
    }

    sendJson(res, cleanupFailure ? 202 : 200, {
      status: cleanupFailure ? "partial" : "ok",
      imageUsage: images.usage(),
      photo: serializeManagedPhoto(savedPhoto),
      cleanupRequired: Boolean(cleanupFailure),
      orphanFileIds: cleanupFailure ? [cleanupFailure.fileId] : []
    });
  } catch (error) {
    if (
      token &&
      images.created.has(uploadedHdrFileId) &&
      !hdrCommitted &&
      !preserveUploadedFile
    ) {
      await deleteDirectusFileSafely(
        token,
        uploadedHdrFileId,
        "uncommitted manual HDR upload", images.discard
      );
    }
    throw error;
  } finally {
    await images.release(preserveUploadedFile && !hdrCommitted);
    if (parsed?.tempDir) {
      await fsp
        .rm(parsed.tempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
}

async function handleAlbumPhotoDelete(res, albumId, photoId) {
  const token = await directusLogin();
  const [album, photo, photos] = await Promise.all([
    getAlbumById(token, albumId),
    getAlbumPhoto(token, albumId, photoId),
    listAlbumPhotos(token, albumId)
  ]);
  const originalCover = directusFileId(album.cover_image);
  const photoSdr = directusFileId(photo.sdr_image);
  let replacement = originalCover;
  let coverChanged = false;

  if (originalCover === photoSdr) {
    replacement = remainingAlbumCover(photos, photoId, originalCover);
    if (replacement !== originalCover) {
      coverChanged = await setAlbumCoverFile(token, albumId, replacement, originalCover);
    }
  }

  try {
    await directusRequest(
      `/items/album_photos/${encodeURIComponent(photoId)}`,
      token,
      { method: "DELETE" }
    );
  } catch (error) {
    if (coverChanged) {
      try {
        // A missing DELETE response can follow an actual deletion. Restore
        // only when the photo still exists and the replacement is still ours.
        const surviving = await listAlbumPhotos(token, albumId);
        if (surviving.some(row => String(row.id) === String(photoId) && parseBoolean(row.published, false))) {
          await setAlbumCoverFile(token, albumId, originalCover, replacement);
        }
      } catch (rollbackError) {
        console.error(`[albums] Could not restore album ${albumId} cover: ${rollbackError.message}`);
      }
    }
    throw error;
  }

  const fileIds = [
    ...new Set(
      [
        directusFileId(photo.hdr_image),
        directusFileId(photo.sdr_image),
        ...(Array.isArray(photo.renditions)
          ? photo.renditions.map((rendition) => directusFileId(rendition.file))
          : [])
      ].filter(Boolean)
    )
  ];
  const cleanupFailures = [];
  for (const fileId of fileIds) {
    const failure = await deleteDirectusFileSafely(
      token,
      fileId,
      "photo file"
    );
    if (failure) {
      cleanupFailures.push(failure);
    }
  }

  if (cleanupFailures.length) {
    sendJson(res, 202, {
      status: "partial",
      deletedPhotoId: Number(photoId),
      cleanupRequired: true,
      orphanFileIds: cleanupFailures.map((failure) => failure.fileId),
      message:
        "The photo was deleted. Verify the remaining files' CMS references before manual cleanup."
    });
    return;
  }

  sendJson(res, 200, {
    status: "ok",
    deletedPhotoId: Number(photoId),
    cleanupRequired: false,
    orphanFileIds: []
  });
}

function normalizeReorderIds(value) {
  if (!Array.isArray(value)) {
    throw httpError(400, "photoIds must be an array.");
  }

  const ids = value.map((id) => normalizeAlbumId(id, "photo id"));
  if (new Set(ids).size !== ids.length) {
    throw httpError(400, "photoIds must not contain duplicates.");
  }
  return ids;
}

async function handleAlbumPhotoReorder(req, res, albumId) {
  const body = await readJsonBody(req, 256 * 1024);
  const orderedIds = normalizeReorderIds(body.photoIds);
  const token = await directusLogin();
  await getAlbumById(token, albumId);
  const photos = await listAlbumPhotos(token, albumId);
  const existingIds = photos.map((photo) => String(photo.id));

  if (
    orderedIds.length !== existingIds.length ||
    orderedIds.some((id) => !existingIds.includes(id))
  ) {
    throw httpError(
      400,
      "photoIds must contain every photo in this album exactly once."
    );
  }

  const originalOrder = new Map(
    photos.map((photo) => [String(photo.id), Number(photo.sort_order || 0)])
  );
  const updatedIds = [];
  try {
    for (let index = 0; index < orderedIds.length; index += 1) {
      const photoId = orderedIds[index];
      // Each drop saves at once, so leave photos that kept their place untouched.
      if (originalOrder.get(photoId) === index) continue;
      await directusRequest(
        `/items/album_photos/${encodeURIComponent(photoId)}`,
        token,
        {
          method: "PATCH",
          body: {
            sort_order: index,
            updated_at: new Date().toISOString()
          }
        }
      );
      updatedIds.push(photoId);
    }
  } catch (error) {
    for (const photoId of updatedIds.reverse()) {
      await directusRequest(
        `/items/album_photos/${encodeURIComponent(photoId)}`,
        token,
        {
          method: "PATCH",
          body: {
            sort_order: originalOrder.get(photoId),
            updated_at: new Date().toISOString()
          }
        }
      ).catch((rollbackError) => {
        console.error(
          `[albums] Could not restore photo ${photoId} order: ${rollbackError.message}`
        );
      });
    }
    throw error;
  }

  sendJson(res, 200, {
    status: "ok",
    albumId: Number(albumId),
    photoIds: orderedIds.map(Number)
  });
}

async function handleAlbumCover(req, res, albumId) {
  const body = await readJsonBody(req);
  const photoId = normalizeAlbumId(body.photoId, "photo id");
  const token = await directusLogin();
  await getAlbumById(token, albumId);
  const photo = await getAlbumPhoto(token, albumId, photoId);
  if (!parseBoolean(photo.published, false)) {
    throw httpError(400, "Only a published photo can be used as the album cover.");
  }
  const sdrFileId = directusFileId(photo.sdr_image);
  if (!sdrFileId) {
    throw httpError(422, "The selected photo does not have an SDR image.");
  }

  await setAlbumCoverFile(token, albumId, sdrFileId);
  sendJson(res, 200, {
    status: "ok",
    albumId: Number(albumId),
    coverPhotoId: Number(photoId),
    coverImage: sdrFileId
  });
}

const FILM_SCAN_JOB_FIELDS = [
  "id",
  "album_id",
  "status",
  "scanner",
  "frame_format",
  "film_type",
  "film_stock",
  "iso",
  "process",
  "push_pull",
  "roll_adjustments",
  "progress",
  "warnings",
  "error_message",
  "experimental_compatibility",
  "started_at",
  "completed_at",
  "created_at",
  "updated_at"
].join(",");

const FILM_SCAN_SOURCE_FIELDS = [
  "id",
  "job_id",
  "original_name",
  "relative_path",
  "format",
  "mime_type",
  "size_bytes",
  "sha256",
  "width",
  "height",
  "bit_depth",
  "icc_description",
  "has_icc",
  "decode_status",
  "decode_error",
  "created_at",
  "updated_at"
].join(",");

const FILM_SCAN_FRAME_FIELDS = [
  "id",
  "job_id",
  "source_id",
  "album_photo_id",
  "crop_x",
  "crop_y",
  "crop_width",
  "crop_height",
  "rotation",
  "sort_order",
  "confidence",
  "review_status",
  "accepted",
  "published",
  "adjustment_overrides",
  "preview_path",
  "created_at",
  "updated_at"
].join(",");

const filmScanQueue = [];
let activeFilmScanJobId = null;
const filmScanJobControllers = new Map();
let filmScanPreviewTail = Promise.resolve();

function enqueueFilmScanPreview(operation) {
  const result = filmScanPreviewTail.then(operation, operation);
  filmScanPreviewTail = result.catch(() => {});
  return result;
}

function filmScanCanceledError(message = "胶片扫描任务已取消。") {
  const error = httpError(409, message);
  error.filmScanCanceled = true;
  return error;
}

function filmScanTimeoutError(label) {
  const error = httpError(504, `${label}处理超时。`);
  error.filmScanTimedOut = true;
  return error;
}

function throwIfFilmScanAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason || filmScanCanceledError();
  }
}

function registerFilmScanController(jobId) {
  const key = String(jobId);
  if (filmScanJobControllers.has(key)) {
    throw httpError(409, `胶片扫描任务 ${jobId} 正在处理中。`);
  }
  const controller = new AbortController();
  filmScanJobControllers.set(key, controller);
  return controller;
}

function releaseFilmScanController(jobId, controller) {
  const key = String(jobId);
  if (filmScanJobControllers.get(key) === controller) {
    filmScanJobControllers.delete(key);
  }
}

function jsonObject(value, fallback = {}) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function jsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function serializeFilmScanSource(source) {
  return {
    id: Number(source.id),
    jobId: Number(directusRelationId(source.job_id)),
    originalName: source.original_name,
    format: source.format,
    mimeType: source.mime_type,
    sizeBytes: Number(source.size_bytes || 0),
    sha256: source.sha256,
    width: Number(source.width || 0) || null,
    height: Number(source.height || 0) || null,
    bitDepth: Number(source.bit_depth || 0) || null,
    hasIcc: parseBoolean(source.has_icc, false),
    iccDescription: source.icc_description || null,
    decodeStatus: source.decode_status,
    decodeError: source.decode_error || null
  };
}

function serializeFilmScanFrame(frame) {
  return {
    id: Number(frame.id),
    jobId: Number(directusRelationId(frame.job_id)),
    sourceId: Number(directusRelationId(frame.source_id)),
    albumPhotoId: directusRelationId(frame.album_photo_id)
      ? Number(directusRelationId(frame.album_photo_id))
      : null,
    crop: normalizeCrop({
      x: Number(frame.crop_x),
      y: Number(frame.crop_y),
      width: Number(frame.crop_width),
      height: Number(frame.crop_height)
    }),
    rotation: Number(frame.rotation || 0),
    sortOrder: Number(frame.sort_order || 0),
    confidence: Number(frame.confidence || 0),
    reviewStatus: frame.review_status || "pending",
    accepted: parseBoolean(frame.accepted, true),
    published: parseBoolean(frame.published, true),
    adjustmentOverrides: jsonObject(frame.adjustment_overrides),
    previewAvailable: Boolean(frame.preview_path)
  };
}

function serializeFilmScanJob(job, sources = [], frames = []) {
  return {
    id: Number(job.id),
    albumId: Number(directusRelationId(job.album_id)),
    status: job.status,
    scanner: job.scanner,
    frameFormat: job.frame_format,
    filmType: job.film_type,
    filmStock: job.film_stock,
    iso: Number(job.iso || 0),
    process: job.process,
    pushPull: Number(job.push_pull || 0),
    rollAdjustments: normalizeAdjustments(jsonObject(job.roll_adjustments)),
    progress: Number(job.progress || 0),
    warnings: jsonArray(job.warnings).filter(
      (warning) => !String(warning).includes("增强 TIFF 方式解码")
    ),
    error: job.error_message || null,
    experimentalCompatibility: parseBoolean(job.experimental_compatibility, true),
    startedAt: job.started_at || null,
    completedAt: job.completed_at || null,
    createdAt: job.created_at || null,
    updatedAt: job.updated_at || null,
    sources: sources.map(serializeFilmScanSource),
    frames: [...frames]
      .sort(
        (left, right) =>
          Number(left.sort_order || 0) - Number(right.sort_order || 0) ||
          Number(left.id) - Number(right.id)
      )
      .map(serializeFilmScanFrame)
  };
}

async function getFilmScanJobRecord(token, albumId, jobId) {
  let job;
  try {
    const response = await directusRequest(
      `/items/film_scan_jobs/${encodeURIComponent(jobId)}?fields=${encodeURIComponent(
        FILM_SCAN_JOB_FIELDS
      )}`,
      token
    );
    job = response.data;
  } catch (error) {
    if ((error.directusHttpStatus || error.statusCode) === 404) {
      throw httpError(404, `胶片扫描任务 ${jobId} 不存在。`);
    }
    throw error;
  }
  if (String(directusRelationId(job.album_id)) !== String(albumId)) {
    throw httpError(404, `胶片扫描任务 ${jobId} 不属于相簿 ${albumId}。`);
  }
  return job;
}

async function listFilmScanSources(token, jobId) {
  const params = new URLSearchParams({
    "filter[job_id][_eq]": String(jobId),
    fields: FILM_SCAN_SOURCE_FIELDS,
    sort: "id",
    limit: "-1"
  });
  const result = await directusRequest(
    `/items/film_scan_sources?${params.toString()}`,
    token
  );
  return Array.isArray(result.data) ? result.data : [];
}

async function listFilmScanFrames(token, jobId) {
  const params = new URLSearchParams({
    "filter[job_id][_eq]": String(jobId),
    fields: FILM_SCAN_FRAME_FIELDS,
    sort: "sort_order,id",
    limit: "-1"
  });
  const result = await directusRequest(
    `/items/film_scan_frames?${params.toString()}`,
    token
  );
  return Array.isArray(result.data) ? result.data : [];
}

async function getFilmScanFrameRecord(token, albumId, jobId, frameId) {
  const job = await getFilmScanJobRecord(token, albumId, jobId);
  const frames = await listFilmScanFrames(token, jobId);
  const frame = frames.find((candidate) => String(candidate.id) === String(frameId));
  if (!frame) throw httpError(404, `任务中不存在帧 ${frameId}。`);
  return { job, frame };
}

async function handleFilmStockPresets(req, res) {
  const token = await directusLogin();
  if (req.method === "GET") {
    const params = new URLSearchParams({
      fields:
        "id,manufacturer,model,film_type,nominal_iso,recommended_process,scanner,parameters,built_in,created_at,updated_at",
      sort: "-built_in,manufacturer,model",
      limit: "-1"
    });
    const result = await directusRequest(
      `/items/film_stock_presets?${params.toString()}`,
      token
    );
    sendJson(res, 200, {
      status: "ok",
      presets: Array.isArray(result.data) ? result.data : []
    });
    return;
  }
  const body = await readJsonBody(req, 256 * 1024);
  const manufacturer = normalizeAlbumText(
    body.manufacturer,
    "manufacturer",
    100,
    { required: true }
  );
  const model = normalizeAlbumText(body.model, "model", 160, { required: true });
  const filmType = String(body.filmType || "").trim();
  if (!["color-negative", "bw-negative", "slide"].includes(filmType)) {
    throw httpError(400, "filmType 无效。");
  }
  const scanner = body.scanner ? String(body.scanner).trim() : null;
  if (
    scanner &&
    !["hasselblad-x5", "fujifilm-sp3000", "noritsu-hs1800"].includes(scanner)
  ) {
    throw httpError(400, "scanner 无效。");
  }
  const nominalIso = Math.max(1, Math.min(25600, Number(body.nominalIso || 100)));
  const recommendedProcess = String(body.recommendedProcess || "").trim();
  if (
    recommendedProcess &&
    !["c41", "e6", "ecn2", "bw", "other"].includes(recommendedProcess)
  ) {
    throw httpError(400, "recommendedProcess 无效。");
  }
  const existingParams = new URLSearchParams({
    "filter[manufacturer][_eq]": manufacturer,
    "filter[model][_eq]": model,
    "filter[built_in][_eq]": "false",
    fields: "id",
    limit: "1"
  });
  const existing = (
    await directusRequest(
      `/items/film_stock_presets?${existingParams.toString()}`,
      token
    )
  ).data?.[0];
  const payload = {
    manufacturer,
    model,
    film_type: filmType,
    nominal_iso: nominalIso,
    recommended_process: recommendedProcess || null,
    scanner,
    parameters: normalizeAdjustments(jsonObject(body.parameters)),
    built_in: false,
    updated_at: new Date().toISOString()
  };
  const saved = existing
    ? (
        await directusRequest(`/items/film_stock_presets/${existing.id}`, token, {
          method: "PATCH",
          body: payload
        })
      ).data
    : (
        await directusRequest("/items/film_stock_presets", token, {
          method: "POST",
          body: { ...payload, created_at: new Date().toISOString() }
        })
      ).data;
  sendJson(res, existing ? 200 : 201, { status: "ok", preset: saved });
}

function filmScanSourcePath(relativePath) {
  return filmScanPath(FILM_SCAN_ROOT, relativePath);
}

function filmScanJobDirectory(jobId) {
  const normalizedJobId = String(jobId || "");
  if (!/^[1-9]\d*$/.test(normalizedJobId)) {
    throw new Error("胶片扫描任务编号无效，拒绝清理文件。");
  }
  const jobDir = path.resolve(FILM_SCAN_ROOT, normalizedJobId);
  assertInside(FILM_SCAN_ROOT, jobDir);
  return jobDir;
}

function cleanupFilmScanJobAssets(token, jobId, context, removeFile) {
  return enqueueFilmScanPreview(() => cleanupFilmScanJobAssetsNow(token, jobId, context, removeFile));
}

async function cleanupFilmScanJobAssetsNow(token, jobId, context, removeFile) {
  if (!token) {
    try {
      await fsp.access(path.join(filmScanJobDirectory(jobId), "rollback.json"));
      return { filesDeleted: false, metadataDeleted: false };
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (token) {
    try { await cleanupFilmScanPartialCommit(token, { id: jobId }, null, removeFile); }
    catch (error) {
      console.error(`[film-scan] Rollback for job ${jobId} retained for retry: ${error.message}`);
      return { filesDeleted: false, metadataDeleted: false };
    }
  }
  const failures = [];
  let filesDeleted = false;
  try {
    await fsp.rm(filmScanJobDirectory(jobId), {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 150
    });
    filesDeleted = true;
  } catch (error) {
    failures.push(`文件目录清理失败：${error.message}`);
  }

  if (token) {
    let frames = [];
    let sources = [];
    try {
      frames = await listFilmScanFrames(token, jobId);
    } catch (error) {
      failures.push(`帧记录读取失败：${error.message}`);
    }
    for (const frame of frames) {
      try {
        await directusRequest(`/items/film_scan_frames/${frame.id}`, token, {
          method: "DELETE"
        });
      } catch (error) {
        failures.push(`帧 ${frame.id} 清理失败：${error.message}`);
      }
    }
    try {
      sources = await listFilmScanSources(token, jobId);
    } catch (error) {
      failures.push(`原档记录读取失败：${error.message}`);
    }
    for (const source of sources) {
      try {
        await directusRequest(`/items/film_scan_sources/${source.id}`, token, {
          method: "DELETE"
        });
      } catch (error) {
        failures.push(`原档 ${source.id} 清理失败：${error.message}`);
      }
    }
  }

  if (failures.length) {
    console.error(
      `[film-scan] Cleanup for job ${jobId} (${context}) was partial: ${failures.join(
        " "
      )}`
    );
  }
  return {
    filesDeleted,
    metadataDeleted: Boolean(token) && failures.length === 0
  };
}

function filmScanFrameCrop(frame) {
  return normalizeCrop({
    x: Number(frame.crop_x),
    y: Number(frame.crop_y),
    width: Number(frame.crop_width),
    height: Number(frame.crop_height)
  });
}

async function updateFilmScanJob(token, jobId, patch) {
  return (
    await directusRequest(`/items/film_scan_jobs/${encodeURIComponent(jobId)}`, token, {
      method: "PATCH",
      body: { ...patch, updated_at: new Date().toISOString() }
    })
  ).data;
}

function enqueueFilmScanJob(jobId) {
  const normalized = String(jobId);
  if (
    normalized === String(activeFilmScanJobId) ||
    filmScanQueue.some((queued) => String(queued) === normalized)
  ) {
    return;
  }
  filmScanQueue.push(normalized);
  void drainFilmScanQueue();
}

async function withFilmScanTimeout(operation, label, controller) {
  let timeout;
  const work = Promise.resolve().then(() => operation(controller.signal));
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => {
            const error = filmScanTimeoutError(label);
            controller.abort(error);
            reject(error);
          },
          FILM_SCAN_PROCESS_TIMEOUT_MS
        );
      })
    ]);
  } catch (error) {
    if (error.filmScanTimedOut) {
      await work.catch(() => {});
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function drainFilmScanQueue() {
  if (maintenanceMode || activeFilmScanJobId || !filmScanQueue.length) return;
  activeFilmScanJobId = filmScanQueue.shift();
  const jobId = activeFilmScanJobId;
  let controller;
  let release;
  try {
    controller = registerFilmScanController(jobId);
    // Durable work waits without a request deadline; cancellation still removes it.
    if (resourceLimits.enabled) release = await mediaProcessingSlots.acquire({
      background: true, signal: controller.signal
    });
    await withFilmScanTimeout(
      (signal) => mediaContext.run({ signal }, () => analyzeFilmScanJob(jobId, signal)),
      `胶片扫描任务 ${jobId}`,
      controller
    );
  } catch (error) {
    console.error(`[film-scan] Job ${jobId} failed: ${error.stack || error.message}`);
    let cleanupToken = null;
    // A host budget change is recoverable, not a corrupt upload. Preserve even if
    // persisting the blocked state fails; startup can inspect the original again.
    const resourceBlocked = error.code === "FILM_SCAN_PIXEL_LIMIT";
    let preserveSources = resourceBlocked;
    try {
      cleanupToken = await directusLogin();
      const current = (
        await directusRequest(
          `/items/film_scan_jobs/${jobId}?fields=status`,
          cleanupToken
        )
      ).data;
      if (error.filmScanCanceled || controller?.signal.reason?.filmScanCanceled || current?.status === "canceled") {
        preserveSources = false;
        await updateFilmScanJob(cleanupToken, jobId, {
          status: "canceled",
          error_message: null
        });
      } else if (current?.status !== "canceled") {
        await updateFilmScanJob(cleanupToken, jobId, {
          status: resourceBlocked ? "resource_blocked" : "failed",
          error_message: error.message
        });
      }
    } catch (updateError) {
      console.error(
        `[film-scan] Could not persist failure for ${jobId}: ${updateError.message}`
      );
    } finally {
      if (!preserveSources) {
        await cleanupFilmScanJobAssets(
          cleanupToken,
          jobId,
          error.filmScanCanceled ? "analysis canceled" : "analysis failed"
        );
      }
    }
  } finally {
    release?.();
    if (controller) releaseFilmScanController(jobId, controller);
    activeFilmScanJobId = null;
    if (filmScanQueue.length) setImmediate(() => void drainFilmScanQueue());
  }
}

async function analyzeFilmScanJob(jobId, signal) {
  throwIfFilmScanAborted(signal);
  const token = await directusLogin();
  const response = await directusRequest(
    `/items/film_scan_jobs/${encodeURIComponent(jobId)}?fields=${encodeURIComponent(
      FILM_SCAN_JOB_FIELDS
    )}`,
    token
  );
  const job = response.data;
  if (!job || ["canceled", "committed"].includes(job.status)) return;
  throwIfFilmScanAborted(signal);
  for (const source of await listFilmScanSources(token, jobId)) {
    await inspectFilmScanSource(filmScanSourcePath(source.relative_path));
  }
  await updateFilmScanJob(token, jobId, {
    status: "analyzing",
    progress: 1,
    error_message: null,
    started_at: job.started_at || new Date().toISOString()
  });

  const existingFrames = await listFilmScanFrames(token, jobId);
  for (const frame of existingFrames) {
    throwIfFilmScanAborted(signal);
    await directusRequest(`/items/film_scan_frames/${frame.id}`, token, {
      method: "DELETE"
    });
  }
  const sources = await listFilmScanSources(token, jobId);
  const warnings = [];
  let order = 0;
  let rollMask = null;
  const rollBaseEstimates = [];
  const previewRenders = [];

  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    throwIfFilmScanAborted(signal);
    const currentJob = (
      await directusRequest(`/items/film_scan_jobs/${jobId}?fields=status`, token)
    ).data;
    if (currentJob.status === "canceled") return;

    const source = sources[sourceIndex];
    const sourcePath = filmScanSourcePath(source.relative_path);
    try {
      const metadata = await inspectFilmScanSource(sourcePath);
      throwIfFilmScanAborted(signal);
      await directusRequest(`/items/film_scan_sources/${source.id}`, token, {
        method: "PATCH",
        body: {
          width: metadata.width,
          height: metadata.height,
          bit_depth: metadata.bitDepth,
          has_icc: metadata.hasIcc,
          icc_description: metadata.hasIcc
            ? `${metadata.space || "embedded"} ICC (${metadata.iccBytes} bytes)`
            : null,
          decode_status: "decoded",
          decode_error: null,
          updated_at: new Date().toISOString()
        }
      });
      const analysis = await createAnalysisImage(sourcePath);
      throwIfFilmScanAborted(signal);
      const detections = detectFilmFrames(analysis, {
        frameFormat: job.frame_format
      });
      const sourceDir = path.dirname(sourcePath);
      const previewDir = path.join(sourceDir, "previews");
      await fsp.mkdir(previewDir, { recursive: true });
      await renderFilmSourceContact(
        sourcePath,
        path.join(previewDir, `source-${source.id}-contact.jpg`)
      );
      throwIfFilmScanAborted(signal);

      for (const detection of detections) {
        throwIfFilmScanAborted(signal);
        const base = estimateFilmBase(analysis, detection.crop);
        if (
          job.film_type === "color-negative" &&
          base.confidence >= 0.85
        ) {
          // The first good estimate only primes interim previews; the final
          // roll mask is the per-channel median of every confident frame.
          rollBaseEstimates.push(base.rgb);
          if (!rollMask) rollMask = base.rgb;
        }
        const frameCreated = (
          await directusRequest("/items/film_scan_frames", token, {
            method: "POST",
            body: {
              job_id: Number(jobId),
              source_id: Number(source.id),
              crop_x: detection.crop.x,
              crop_y: detection.crop.y,
              crop_width: detection.crop.width,
              crop_height: detection.crop.height,
              rotation: 0,
              sort_order: order,
              confidence: detection.confidence,
              review_status: detection.requiresConfirmation
                ? "confirmation_required"
                : "auto",
              accepted: true,
              published: true,
              adjustment_overrides: {},
              preview_path: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            }
          })
        ).data;
        const previewPath = path.join(previewDir, `${frameCreated.id}.jpg`);
        const adjustments = normalizeAdjustments(jsonObject(job.roll_adjustments));
        const previewOptions = {
          sourcePath,
          outputPath: previewPath,
          crop: detection.crop,
          rotation: 0,
          filmType: job.film_type,
          adjustments,
          maskRgb: adjustments.maskRgb || rollMask,
          tempDir: previewDir,
          key: `preview-${frameCreated.id}`,
          maximumDimension: 1400,
          quality: 88,
          signal
        };
        await renderReviewedFilmFrame(previewOptions);
        previewRenders.push(previewOptions);
        throwIfFilmScanAborted(signal);
        const previewRelative = filmScanStoredPath(FILM_SCAN_ROOT, previewPath);
        await directusRequest(`/items/film_scan_frames/${frameCreated.id}`, token, {
          method: "PATCH",
          body: {
            preview_path: previewRelative,
            updated_at: new Date().toISOString()
          }
        });
        if (detection.requiresConfirmation) {
          warnings.push(
            `帧 ${order + 1} 的自动裁切置信度为 ${detection.confidence.toFixed(
              2
            )}，提交前必须手动确认。`
          );
        }
        order += 1;
      }
    } catch (error) {
      if (signal?.aborted || error.filmScanCanceled || error.filmScanTimedOut) {
        throw signal?.reason || error;
      }
      await directusRequest(`/items/film_scan_sources/${source.id}`, token, {
        method: "PATCH",
        body: {
          decode_status: "failed",
          decode_error: error.message,
          updated_at: new Date().toISOString()
        }
      });
      throw new Error(`原档“${source.original_name}”解码失败：${error.message}`);
    }

    await updateFilmScanJob(token, jobId, {
      progress: Math.round(((sourceIndex + 1) / sources.length) * 85)
    });
  }

  if (!order) throw new Error("未能从原档中识别出任何帧。");
  throwIfFilmScanAborted(signal);
  const resolved = await resolveFilmScanRollAdjustments(token, job, undefined, {
    automaticMask: aggregateFilmBaseEstimates(rollBaseEstimates)
  });
  const adjustments = resolved.roll;
  warnings.push(...resolved.warnings);
  throwIfFilmScanAborted(signal);
  // A later frame may provide the first reliable film base. Refresh earlier
  // previews with the final roll mask so review and commit use the same basis.
  for (const preview of previewRenders) {
    if (job.film_type === "color-negative" &&
        JSON.stringify(preview.maskRgb) !== JSON.stringify(adjustments.maskRgb)) {
      throwIfFilmScanAborted(signal);
      await renderReviewedFilmFrame({ ...preview, adjustments, maskRgb: adjustments.maskRgb });
    }
  }
  const finalState = (
    await directusRequest(`/items/film_scan_jobs/${jobId}?fields=status`, token)
  ).data?.status;
  if (finalState === "canceled") throw filmScanCanceledError();
  throwIfFilmScanAborted(signal);
  await updateFilmScanJob(token, jobId, {
    status: "review_required",
    progress: 100,
    roll_adjustments: adjustments,
    warnings
  });
  throwIfFilmScanAborted(signal);
}

async function findFilmStockPresetMask(token, job) {
  const params = new URLSearchParams({
    fields: "manufacturer,model,scanner,parameters,built_in",
    limit: "-1"
  });
  const presets = (
    await directusRequest(`/items/film_stock_presets?${params.toString()}`, token)
  ).data;
  const requested = String(job.film_stock || "").trim().toLowerCase();
  const matches = (Array.isArray(presets) ? presets : []).filter((preset) => {
    const fullName = `${preset.manufacturer || ""} ${preset.model || ""}`
      .trim()
      .toLowerCase();
    return fullName === requested || String(preset.model || "").toLowerCase() === requested;
  });
  const selected =
    matches.find((preset) => preset.scanner === job.scanner) ||
    matches.find((preset) => !preset.scanner) ||
    null;
  const maskRgb = jsonObject(selected?.parameters).maskRgb;
  return Array.isArray(maskRgb) && maskRgb.length === 3
    ? maskRgb.map((channel) => Math.max(0, Math.min(1, Number(channel))))
    : null;
}

async function handleFilmScanCreate(req, res, albumId) {
  let parsed;
  let token;
  let job = null;
  let finalDir = null;
  try {
    parsed = await parseFilmScanMultipart(req);
    let rawMetadata;
    try {
      rawMetadata = JSON.parse(parsed.fields.metadata);
    } catch {
      throw httpError(400, "metadata 必须是有效 JSON。");
    }
    let metadata;
    try {
      metadata = normalizeFilmScanMetadata(rawMetadata);
    } catch (error) {
      throw httpError(400, error.message);
    }
    const unsupportedSource = parsed.files.find((file) => {
      if (metadata.scanner === "hasselblad-x5") return file.format === "jpeg";
      return file.format === "fff";
    });
    if (unsupportedSource) {
      throw httpError(
        415,
        metadata.scanner === "hasselblad-x5"
          ? `Hasselblad X5 原档“${unsupportedSource.originalName}”应使用 FFF/3F 或 TIFF。`
          : `FFF/3F 仅用于 Hasselblad X5；“${unsupportedSource.originalName}”请改用 TIFF 或 JPEG。`
      );
    }
    // Validate dimensions from headers before creating a job or decoding pixels.
    for (const file of parsed.files) await inspectFilmScanSource(file.tempPath);
    token = await directusLogin();
    await getAlbumById(token, albumId);

    const duplicateParams = new URLSearchParams({
      "filter[sha256][_in]": parsed.files.map((file) => file.sha256).join(","),
      fields: "id,original_name,sha256",
      limit: "1"
    });
    const duplicate = (
      await directusRequest(
        `/items/film_scan_sources?${duplicateParams.toString()}`,
        token
      )
    ).data?.[0];
    if (duplicate) {
      throw httpError(
        409,
        `原档与已导入的“${duplicate.original_name}”内容重复（SHA-256 相同）。`
      );
    }

    const now = new Date().toISOString();
    job = (
      await directusRequest("/items/film_scan_jobs", token, {
        method: "POST",
        body: {
          album_id: Number(albumId),
          status: "uploaded",
          scanner: metadata.scanner,
          frame_format: metadata.frameFormat,
          film_type: metadata.filmType,
          film_stock: metadata.filmStock,
          iso: metadata.iso,
          process: metadata.process,
          push_pull: metadata.pushPull,
          roll_adjustments: metadata.adjustments,
          progress: 0,
          warnings: [],
          error_message: null,
          experimental_compatibility: true,
          created_at: now,
          updated_at: now
        }
      })
    ).data;

    finalDir = path.join(FILM_SCAN_ROOT, String(job.id));
    assertInside(FILM_SCAN_ROOT, finalDir);
    const sourceDir = path.join(finalDir, "sources");
    await fsp.mkdir(sourceDir, { recursive: true });
    const createdSources = [];
    for (const file of parsed.files) {
      const targetPath = path.join(sourceDir, file.filename);
      assertInside(finalDir, targetPath);
      await fsp.rename(file.tempPath, targetPath);
      const relativePath = filmScanStoredPath(FILM_SCAN_ROOT, targetPath);
      const source = (
        await directusRequest("/items/film_scan_sources", token, {
          method: "POST",
          body: {
            job_id: Number(job.id),
            original_name: file.originalName,
            relative_path: relativePath,
            format: file.format,
            mime_type: file.mimeType,
            size_bytes: file.size,
            sha256: file.sha256,
            decode_status: "queued",
            created_at: now,
            updated_at: now
          }
        })
      ).data;
      createdSources.push(source);
    }

    const responseJob = serializeFilmScanJob(job, createdSources, []);
    sendJson(res, 202, { status: "ok", job: responseJob });
    enqueueFilmScanJob(job.id);
  } catch (error) {
    let cleanup = { filesDeleted: !finalDir, metadataDeleted: false };
    if (job?.id && token) {
      await updateFilmScanJob(token, job.id, {
        status: "failed",
        error_message: error.message
      }).catch(() => {});
      cleanup = await cleanupFilmScanJobAssets(
        token,
        job.id,
        "upload failed"
      );
    } else if (finalDir) {
      try {
        await fsp.rm(finalDir, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 150
        });
        cleanup.filesDeleted = true;
      } catch {
        cleanup.filesDeleted = false;
      }
    }
    if (!res.headersSent) {
      sendJson(res, error.statusCode || 500, {
        status: "error",
        error: error.message,
        failedJobId: job?.id || null,
        filesDeleted: cleanup.filesDeleted
      });
    }
  } finally {
    if (parsed?.tempDir) {
      await fsp.rm(parsed.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function handleFilmScanGet(res, albumId, jobId, progressOnly = false) {
  const token = await directusLogin();
  const job = await getFilmScanJobRecord(token, albumId, jobId);
  // Progress polling does not need full source/frame lists on every tick.
  if (progressOnly) {
    const summary = serializeFilmScanJob(job);
    delete summary.frames; delete summary.sources;
    sendJson(res, 200, { status: "ok", job: summary });
    return;
  }
  const [sources, frames] = await Promise.all([
    listFilmScanSources(token, jobId),
    listFilmScanFrames(token, jobId)
  ]);
  sendJson(res, 200, {
    status: "ok",
    job: serializeFilmScanJob(job, sources, frames)
  });
}

function pickFilmScanJobPatch(body) {
  const patch = {};
  if (Object.hasOwn(body, "rollAdjustments")) {
    patch.roll_adjustments = normalizeAdjustments(body.rollAdjustments);
  }
  if (Object.hasOwn(body, "filmStock")) {
    const filmStock = String(body.filmStock || "").trim();
    if (!filmStock) throw httpError(400, "胶卷型号不能为空。");
    patch.film_stock = filmStock.slice(0, 160);
  }
  if (Object.hasOwn(body, "iso")) patch.iso = Math.max(1, Math.min(25600, Number(body.iso)));
  if (Object.hasOwn(body, "pushPull")) {
    patch.push_pull = Math.max(-5, Math.min(5, Number(body.pushPull)));
  }
  return patch;
}

async function renderOpticalDensityNegative(inputPath, outputPath, maskRgb, signal) {
  throwIfFilmScanAborted(signal);
  const filter = buildNegativeDensityFilter(maskRgb);
  await runProcess(
    FFMPEG_PATH,
    [
      "-y",
      "-v",
      "error",
      "-i",
      inputPath,
      "-frames:v",
      "1",
      "-vf",
      filter,
      "-c:v",
      "tiff",
      "-pix_fmt",
      "rgb48le",
      outputPath
    ],
    { timeoutMs: FILM_SCAN_PROCESS_TIMEOUT_MS, signal }
  );
}

async function prepareFilmFrameForRendering(options) {
  if (options.filmType !== "color-negative") {
    return {
      sourcePath: options.sourcePath,
      crop: options.crop,
      rotation: options.rotation,
      filmType: options.filmType,
      temporaryPaths: []
    };
  }
  const key = options.key || crypto.randomUUID();
  const rawPath = path.join(options.tempDir, `${key}-managed-raw.tif`);
  const densityPath = path.join(options.tempDir, `${key}-density.tif`);
  assertInside(options.tempDir, rawPath);
  assertInside(options.tempDir, densityPath);
  await fsp.mkdir(options.tempDir, { recursive: true });
  await renderFilmRawFrame({
    sourcePath: options.sourcePath,
    outputPath: rawPath,
    crop: options.crop,
    rotation: options.rotation
  });
  throwIfFilmScanAborted(options.signal);
  await renderOpticalDensityNegative(
    rawPath,
    densityPath,
    options.adjustments?.maskRgb,
    options.signal
  );
  return {
    sourcePath: densityPath,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    rotation: 0,
    filmType: "slide",
    temporaryPaths: [rawPath, densityPath]
  };
}

async function renderReviewedFilmFrame(options) {
  const adjustments = normalizeAdjustments({
    ...options.adjustments,
    maskRgb: options.maskRgb || options.adjustments?.maskRgb || null
  });
  // Interactive adjustments reuse only a private, fingerprinted density intermediate.
  const prepare = options.previewCache && options.filmType === "color-negative"
    ? value => prepareCachedPreview(value, prepareFilmFrameForRendering) : prepareFilmFrameForRendering;
  const prepared = await prepare({
    sourcePath: options.sourcePath,
    crop: options.crop,
    rotation: options.rotation,
    filmType: options.filmType,
    adjustments,
    tempDir: options.tempDir || path.dirname(options.outputPath),
    key: options.key,
    signal: options.signal
  });
  try {
    throwIfFilmScanAborted(options.signal);
    return await renderFilmFrame({
      ...options,
      sourcePath: prepared.sourcePath,
      crop: prepared.crop,
      rotation: prepared.rotation,
      filmType: prepared.filmType,
      adjustments
    });
  } finally {
    for (const temporaryPath of prepared.temporaryPaths) {
      await fsp.unlink(temporaryPath).catch(() => {});
    }
  }
}

async function resolveFilmScanRollAdjustments(token, job, rollAdjustments, options = {}) {
  const roll = normalizeAdjustments(rollAdjustments ?? jsonObject(job.roll_adjustments));
  const warnings = [];
  if (job.film_type !== "color-negative") return { roll, warnings };

  if (roll.maskMode === "auto") {
    // Never treat an RGB value left over from another mode as an automatic sample.
    let mask = options.automaticMask;
    const saved = normalizeAdjustments(jsonObject(job.roll_adjustments));
    if (mask === undefined && saved.maskMode === "auto" && roll.maskRgb &&
        JSON.stringify(roll.maskRgb) === JSON.stringify(saved.maskRgb)) {
      // Tone-only edits can reuse the saved automatic sample. Mode switches
      // clear maskRgb in the client, so they still trigger fresh analysis.
      mask = saved.maskRgb;
    }
    if (mask === undefined) {
      // Aggregate every confident frame instead of stopping at the first:
      // a per-channel median keeps one misread frame from fixing the mask.
      const estimates = [];
      const sources = await listFilmScanSources(token, job.id);
      for (const source of sources) {
        const analysis = await createAnalysisImage(filmScanSourcePath(source.relative_path));
        const detections = detectFilmFrames(analysis, { frameFormat: job.frame_format });
        for (const detection of detections) {
          const base = estimateFilmBase(analysis, detection.crop);
          if (base.confidence >= 0.85) estimates.push(base.rgb);
        }
      }
      mask = aggregateFilmBaseEstimates(estimates);
    }
    roll.maskRgb = mask;
    roll.filmBaseSample = null;
    if (!mask) {
      roll.maskMode = "preset";
      roll.maskRgb = await findFilmStockPresetMask(token, job);
      warnings.push(roll.maskRgb
        ? "未找到可靠片基区域，已回退到扫描仪与胶卷型号预设，并标记为低置信度。"
        : "未找到可靠片基区域或匹配预设，已使用通用彩负基准并标记为低置信度。");
    }
  } else if (roll.maskMode === "preset") {
    roll.maskRgb = await findFilmStockPresetMask(token, job);
    roll.filmBaseSample = null;
    if (!roll.maskRgb) {
      warnings.push("未找到匹配的扫描仪与胶卷预设，已使用通用彩负基准。");
    }
  } else if (roll.filmBaseSample) {
    const sample = roll.filmBaseSample;
    const sources = await listFilmScanSources(token, job.id);
    const source = sources.find(candidate => String(candidate.id) === String(sample.sourceId || "")) ||
      sources.find(candidate => String(candidate.id) === String(directusRelationId(options.frame?.source_id))) ||
      sources[0];
    if (!source) throw httpError(409, "任务中没有可供片基取样的原档。");
    roll.maskRgb = await sampleFilmBaseAtPoint(filmScanSourcePath(source.relative_path), sample);
    roll.filmBaseSample = { x: sample.x, y: sample.y, sourceId: Number(source.id) };
  }
  return { roll, warnings };
}

function replaceFilmScanMaskWarnings(job, warnings) {
  return [...new Set([...jsonArray(job.warnings).filter(warning =>
    !String(warning).startsWith("未找到可靠片基区域") &&
    !String(warning).startsWith("未找到匹配的扫描仪与胶卷预设")
  ), ...warnings])];
}

async function resolveFilmScanPreviewAdjustments(
  token,
  job,
  frame,
  rollAdjustments,
  frameOverrides
) {
  // Saved previews and export must use the same snapshot, even if presets change.
  const resolved = rollAdjustments == null
    ? { roll: normalizeAdjustments(jsonObject(job.roll_adjustments)), warnings: jsonArray(job.warnings) }
    : await resolveFilmScanRollAdjustments(token, job, rollAdjustments, { frame });
  return {
    ...resolved,
    adjustments: mergeFrameAdjustments(
      resolved.roll,
      frameOverrides ?? jsonObject(frame.adjustment_overrides)
    )
  };
}

async function renderFilmScanFramePreviewNow(token, job, frame, options = {}) {
  const sources = await listFilmScanSources(token, job.id);
  const source = sources.find(
    (candidate) => String(candidate.id) === String(directusRelationId(frame.source_id))
  );
  if (!source) throw httpError(404, "帧对应的原档不存在。");
  const previewPath = filmScanSourcePath(frame.preview_path);
  await fsp.mkdir(path.dirname(previewPath), { recursive: true });
  const preview = await resolveFilmScanPreviewAdjustments(
    token,
    job,
    frame,
    options.rollAdjustments,
    options.frameOverrides
  );
  await renderReviewedFilmFrame({
    sourcePath: filmScanSourcePath(source.relative_path),
    outputPath: previewPath,
    crop: filmScanFrameCrop(frame),
    rotation: Number(frame.rotation || 0),
    filmType: job.film_type,
    adjustments: preview.adjustments,
    maskRgb: preview.adjustments.maskRgb,
    tempDir: path.dirname(previewPath),
    key: `preview-${frame.id}`,
    previewCache: true,
    maximumDimension: 1400,
    quality: 88
  });
  return preview;
}

function rerenderFilmScanFrame(token, job, frame, options) {
  return enqueueFilmScanPreview(async () => {
    const current = (await directusRequest(`/items/film_scan_jobs/${job.id}?fields=status`, token)).data;
    if (current?.status !== "review_required") throw filmScanCanceledError();
    return renderFilmScanFramePreviewNow(token, job, frame, options);
  });
}

async function handleFilmScanJobPatch(req, res, albumId, jobId) {
  const body = await readJsonBody(req, 512 * 1024);
  const token = await directusLogin();
  const job = await getFilmScanJobRecord(token, albumId, jobId);
  if (!["review_required", "failed"].includes(job.status)) {
    throw httpError(409, "仅待审核或失败任务可修改整卷参数。");
  }
  // Existing jobs may predate this host's pixel budget; check before any patch writes.
  for (const source of await listFilmScanSources(token, jobId)) {
    await inspectFilmScanSource(filmScanSourcePath(source.relative_path));
  }
  const patch = pickFilmScanJobPatch(body);
  if (!Object.keys(patch).length && !Array.isArray(body.frameOrder)) {
    throw httpError(400, "未提供可修改的任务字段。");
  }
  if (Array.isArray(body.frameOrder)) {
    const frames = await listFilmScanFrames(token, jobId);
    const expected = new Set(frames.map((frame) => String(frame.id)));
    const received = body.frameOrder.map(String);
    if (
      received.length !== expected.size ||
      new Set(received).size !== received.length ||
      received.some((id) => !expected.has(id))
    ) {
      throw httpError(400, "frameOrder 必须完整且不能重复。");
    }
    for (let index = 0; index < received.length; index += 1) {
      await directusRequest(`/items/film_scan_frames/${received[index]}`, token, {
        method: "PATCH",
        body: { sort_order: index, updated_at: new Date().toISOString() }
      });
    }
  }
  if (patch.roll_adjustments || (patch.film_stock && normalizeAdjustments(jsonObject(job.roll_adjustments)).maskMode === "preset")) {
    const resolved = await resolveFilmScanRollAdjustments(
      token,
      { ...job, ...patch, roll_adjustments: job.roll_adjustments },
      patch.roll_adjustments ?? jsonObject(job.roll_adjustments)
    );
    patch.roll_adjustments = resolved.roll;
    patch.warnings = replaceFilmScanMaskWarnings(job, resolved.warnings);
  }
  if (Object.keys(patch).length) await updateFilmScanJob(token, jobId, patch);
  const currentJob = await getFilmScanJobRecord(token, albumId, jobId);
  const [sources, frames] = await Promise.all([
    listFilmScanSources(token, jobId),
    listFilmScanFrames(token, jobId)
  ]);
  sendJson(res, 200, {
    status: "ok",
    job: serializeFilmScanJob(currentJob, sources, frames)
  });
}

async function handleFilmScanFramePatch(req, res, albumId, jobId, frameId) {
  const body = await readJsonBody(req, 512 * 1024);
  const token = await directusLogin();
  const { job, frame } = await getFilmScanFrameRecord(
    token,
    albumId,
    jobId,
    frameId
  );
  if (job.status !== "review_required") {
    throw httpError(409, "仅待审核任务可修改帧。");
  }
  const frameSources = await listFilmScanSources(token, jobId);
  const frameSource = frameSources.find(candidate => String(candidate.id) === String(directusRelationId(frame.source_id)));
  if (!frameSource) throw httpError(404, "帧对应的原档不存在。");
  // Do not persist a split/crop that this host cannot safely render afterwards.
  await inspectFilmScanSource(filmScanSourcePath(frameSource.relative_path));
  if (body.action === "split") {
    const source = frameSources.find(
      (candidate) =>
        String(candidate.id) === String(directusRelationId(frame.source_id))
    );
    if (!source) throw httpError(404, "帧对应的原档不存在。");
    const crop = filmScanFrameCrop(frame);
    const horizontal =
      crop.width * Number(source.width || 1) >=
      crop.height * Number(source.height || 1);
    const splitAt = Math.max(0.15, Math.min(0.85, Number(body.splitAt || 0.5)));
    const firstCrop = horizontal
      ? { ...crop, width: crop.width * splitAt }
      : { ...crop, height: crop.height * splitAt };
    const secondCrop = horizontal
      ? {
          ...crop,
          x: crop.x + crop.width * splitAt,
          width: crop.width * (1 - splitAt)
        }
      : {
          ...crop,
          y: crop.y + crop.height * splitAt,
          height: crop.height * (1 - splitAt)
        };
    const frames = await listFilmScanFrames(token, jobId);
    for (const candidate of frames.filter(
      (candidate) => Number(candidate.sort_order) > Number(frame.sort_order)
    )) {
      await directusRequest(`/items/film_scan_frames/${candidate.id}`, token, {
        method: "PATCH",
        body: {
          sort_order: Number(candidate.sort_order) + 1,
          updated_at: new Date().toISOString()
        }
      });
    }
    const updated = (
      await directusRequest(`/items/film_scan_frames/${frameId}`, token, {
        method: "PATCH",
        body: {
          crop_x: firstCrop.x,
          crop_y: firstCrop.y,
          crop_width: firstCrop.width,
          crop_height: firstCrop.height,
          review_status: "confirmation_required",
          updated_at: new Date().toISOString()
        }
      })
    ).data;
    const created = (
      await directusRequest("/items/film_scan_frames", token, {
        method: "POST",
        body: {
          job_id: Number(jobId),
          source_id: Number(directusRelationId(frame.source_id)),
          crop_x: secondCrop.x,
          crop_y: secondCrop.y,
          crop_width: secondCrop.width,
          crop_height: secondCrop.height,
          rotation: Number(frame.rotation || 0),
          sort_order: Number(frame.sort_order) + 1,
          confidence: Math.min(0.84, Number(frame.confidence || 0.5)),
          review_status: "confirmation_required",
          accepted: true,
          published: parseBoolean(frame.published, true),
          adjustment_overrides: jsonObject(frame.adjustment_overrides),
          preview_path: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
      })
    ).data;
    // Resolve old Windows separators before deriving a newly persisted frame path.
    const previewRelative = filmScanStoredPath(FILM_SCAN_ROOT, path.join(
      path.dirname(filmScanSourcePath(frame.preview_path)), `${created.id}.jpg`
    ));
    const createdWithPreview = (
      await directusRequest(`/items/film_scan_frames/${created.id}`, token, {
        method: "PATCH",
        body: { preview_path: previewRelative, updated_at: new Date().toISOString() }
      })
    ).data;
    await Promise.all([
      rerenderFilmScanFrame(token, job, { ...frame, ...updated }),
      rerenderFilmScanFrame(token, job, { ...created, ...createdWithPreview })
    ]);
    sendJson(res, 201, {
      status: "ok",
      frames: [
        serializeFilmScanFrame({ ...frame, ...updated }),
        serializeFilmScanFrame({ ...created, ...createdWithPreview })
      ]
    });
    return;
  }
  if (body.action === "merge-next") {
    const frames = await listFilmScanFrames(token, jobId);
    const currentIndex = frames.findIndex(
      (candidate) => String(candidate.id) === String(frameId)
    );
    const next = frames[currentIndex + 1];
    if (!next) throw httpError(409, "当前帧后没有可合并的帧。");
    if (
      String(directusRelationId(next.source_id)) !==
      String(directusRelationId(frame.source_id))
    ) {
      throw httpError(409, "只能合并同一原档中的相邻帧。");
    }
    const left = filmScanFrameCrop(frame);
    const right = filmScanFrameCrop(next);
    const x = Math.min(left.x, right.x);
    const y = Math.min(left.y, right.y);
    const crop = normalizeCrop({
      x,
      y,
      width: Math.max(left.x + left.width, right.x + right.width) - x,
      height: Math.max(left.y + left.height, right.y + right.height) - y
    });
    const updated = (
      await directusRequest(`/items/film_scan_frames/${frameId}`, token, {
        method: "PATCH",
        body: {
          crop_x: crop.x,
          crop_y: crop.y,
          crop_width: crop.width,
          crop_height: crop.height,
          confidence: Math.min(0.84, Number(frame.confidence || 0.5)),
          review_status: "confirmation_required",
          updated_at: new Date().toISOString()
        }
      })
    ).data;
    await directusRequest(`/items/film_scan_frames/${next.id}`, token, {
      method: "DELETE"
    });
    if (next.preview_path) {
      await fsp.unlink(filmScanSourcePath(next.preview_path)).catch(() => {});
    }
    for (let index = currentIndex + 2; index < frames.length; index += 1) {
      await directusRequest(`/items/film_scan_frames/${frames[index].id}`, token, {
        method: "PATCH",
        body: {
          sort_order: index - 1,
          updated_at: new Date().toISOString()
        }
      });
    }
    await rerenderFilmScanFrame(token, job, { ...frame, ...updated });
    sendJson(res, 200, {
      status: "ok",
      frame: serializeFilmScanFrame({ ...frame, ...updated }),
      removedFrameId: Number(next.id)
    });
    return;
  }
  const patch = {};
  if (body.crop) {
    const crop = normalizeCrop(body.crop);
    Object.assign(patch, {
      crop_x: crop.x,
      crop_y: crop.y,
      crop_width: crop.width,
      crop_height: crop.height
    });
  }
  if (Object.hasOwn(body, "rotation")) {
    const rotation = Number(body.rotation);
    if (![0, 90, 180, 270].includes(rotation)) {
      throw httpError(400, "旋转角度只能是 0、90、180 或 270。");
    }
    patch.rotation = rotation;
  }
  if (Object.hasOwn(body, "accepted")) patch.accepted = parseAlbumBoolean(body.accepted, true);
  if (Object.hasOwn(body, "published")) patch.published = parseAlbumBoolean(body.published, true);
  if (Object.hasOwn(body, "adjustmentOverrides")) {
    patch.adjustment_overrides = jsonObject(body.adjustmentOverrides);
  }
  if (Object.hasOwn(body, "confirmed") && parseAlbumBoolean(body.confirmed, false)) {
    patch.review_status = "confirmed";
  }
  if (!Object.keys(patch).length) throw httpError(400, "未提供可修改的帧字段。");
  const updated = (
    await directusRequest(`/items/film_scan_frames/${frameId}`, token, {
      method: "PATCH",
      body: { ...patch, updated_at: new Date().toISOString() }
    })
  ).data;
  await rerenderFilmScanFrame(token, job, { ...frame, ...updated });
  sendJson(res, 200, {
    status: "ok",
    frame: serializeFilmScanFrame({ ...frame, ...updated })
  });
}

async function handleFilmScanPreview(req, res, albumId, jobId) {
  const body = await readJsonBody(req, 64 * 1024);
  const frameId = normalizeAlbumId(body.frameId, "frame id");
  const token = await directusLogin();
  const { job, frame } = await getFilmScanFrameRecord(
    token,
    albumId,
    jobId,
    frameId
  );
  if (job.status !== "review_required") {
    throw httpError(409, "仅待审核任务可刷新预览。");
  }
  const preview = await rerenderFilmScanFrame(token, job, frame, {
    rollAdjustments: Object.hasOwn(body, "rollAdjustments")
      ? body.rollAdjustments
      : undefined,
    frameOverrides: Object.hasOwn(body, "frameOverrides")
      ? jsonObject(body.frameOverrides)
      : undefined
  });
  sendJson(res, 200, {
    status: "ok",
    frameId: Number(frameId),
    rollAdjustments: preview.roll,
    warnings: replaceFilmScanMaskWarnings(job, preview.warnings),
    previewEndpoint: `/api/albums/${albumId}/film-scans/${jobId}/frames/${frameId}/preview`
  });
}

async function handleFilmScanPreviewAsset(res, albumId, jobId, frameId) {
  const token = await directusLogin();
  const { frame } = await getFilmScanFrameRecord(
    token,
    albumId,
    jobId,
    frameId
  );
  if (!frame.preview_path) throw httpError(404, "该帧尚无审核预览。");
  const previewPath = filmScanSourcePath(frame.preview_path);
  const stat = await fsp.stat(previewPath);
  res.writeHead(200, {
    "Content-Type": "image/jpeg",
    "Content-Length": stat.size,
    "Cache-Control": "private, no-store"
  });
  fs.createReadStream(previewPath).pipe(res);
}

async function handleFilmScanSourcePreviewAsset(
  res,
  albumId,
  jobId,
  sourceId
) {
  const token = await directusLogin();
  await getFilmScanJobRecord(token, albumId, jobId);
  const sources = await listFilmScanSources(token, jobId);
  const source = sources.find((candidate) => String(candidate.id) === String(sourceId));
  if (!source) throw httpError(404, "任务中不存在该原档。");
  const previewPath = path.join(
    path.dirname(filmScanSourcePath(source.relative_path)),
    "previews",
    `source-${source.id}-contact.jpg`
  );
  assertInside(FILM_SCAN_ROOT, previewPath);
  const stat = await fsp.stat(previewPath);
  res.writeHead(200, {
    "Content-Type": "image/jpeg",
    "Content-Length": stat.size,
    "Cache-Control": "private, no-store"
  });
  fs.createReadStream(previewPath).pipe(res);
}

async function renderFilmHdrRendition(
  inputPath,
  outputPath,
  kind,
  signal,
  highlightRolloff = 0.25
) {
  throwIfFilmScanAborted(signal);
  const transfer = kind === "pq" ? "smpte2084" : "arib-std-b67";
  const rolloff = Math.max(0, Math.min(1, Number(highlightRolloff || 0)));
  const shoulder = 0.68 + rolloff * 0.17;
  const shoulderOutput = 0.43 + rolloff * 0.09;
  const filter = [
    "setparams=color_primaries=bt709:color_trc=iec61966-2-1:colorspace=bt709",
    `curves=all='0/0 0.5/0.35 ${shoulder.toFixed(4)}/${shoulderOutput.toFixed(
      4
    )} 0.92/0.78 1/1'`,
    "zscale=transfer=linear:npl=1000",
    "format=gbrpf32le",
    `zscale=primaries=bt2020:transfer=${transfer}:matrix=bt2020nc:npl=1000`,
    "format=yuv444p10le"
  ].join(",");
  await runProcess(
    FFMPEG_PATH,
    [
      "-y",
      "-v",
      "error",
      "-i",
      inputPath,
      "-frames:v",
      "1",
      "-vf",
      filter,
      "-c:v",
      "libaom-av1",
      "-still-picture",
      "1",
      "-cpu-used",
      "4",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv444p10le",
      "-color_primaries",
      "bt2020",
      "-color_trc",
      transfer,
      "-colorspace",
      "bt2020nc",
      "-f",
      "avif",
      outputPath
    ],
    { timeoutMs: FILM_SCAN_PROCESS_TIMEOUT_MS, signal }
  );
  throwIfFilmScanAborted(signal);
  const probe = await probeAlbumImage(outputPath);
  const pixelFormat = String(probe.pix_fmt || "");
  const bitDepth = Number(probe.bits_per_raw_sample || (pixelFormat.match(/10/) ? 10 : 0));
  if (
    !pixelFormat.includes("10") ||
    bitDepth < 10 ||
    String(probe.color_primaries || "") !== "bt2020" ||
    String(probe.color_transfer || "") !== transfer
  ) {
    throw new Error(`${kind.toUpperCase()} AVIF 的 FFprobe 色彩标记校验失败。`);
  }
  return {
    transfer: kind,
    primaries: "bt2020",
    bitDepth: 10,
    probe
  };
}

async function handleFilmScanCommit(req, res, albumId, jobId) {
  const body = await readJsonBody(req, 64 * 1024);
  const token = await directusLogin();
  let job = await getFilmScanJobRecord(token, albumId, jobId);
  if (job.status !== "review_required") {
    throw httpError(409, "仅待审核任务可以提交。");
  }
  const frames = (await listFilmScanFrames(token, jobId)).filter((frame) =>
    parseBoolean(frame.accepted, true)
  );
  if (!frames.length) throw httpError(400, "请至少保留一帧再提交。");
  const unconfirmed = frames.find(
    (frame) =>
      Number(frame.confidence || 0) < 0.85 && frame.review_status !== "confirmed"
  );
  if (unconfirmed) {
    throw httpError(409, `帧 ${unconfirmed.id} 的低置信度裁切尚未手动确认。`);
  }
  const publishDefault = parseAlbumBoolean(body.published, true);
  const sources = await listFilmScanSources(token, jobId);
  for (const source of sources) await inspectFilmScanSource(filmScanSourcePath(source.relative_path));
  const sourceById = new Map(sources.map((source) => [String(source.id), source]));
  const existingPhotos = await listAlbumPhotos(token, albumId);
  const maxSortOrder = existingPhotos.reduce(
    (maximum, photo) => Math.max(maximum, Number(photo.sort_order || 0)),
    -1
  );
  const workDir = path.join(FILM_SCAN_ROOT, String(jobId), "render");
  await fsp.mkdir(workDir, { recursive: true });

  const createdPhotoIds = [];
  const createdRenditionIds = [];
  const images = imageLibrary.batch();
  const batchId = crypto.randomUUID();
  const saveRollback = () => saveFilmScanRollback(jobId, {
    photos: createdPhotoIds, renditions: createdRenditionIds, files: [...images.created], cover: null
  });
  const warnings = jsonArray(job.warnings);
  const analysisBySource = new Map();
  const controller = registerFilmScanController(jobId);
  try {
    const signal = controller.signal;
    throwIfFilmScanAborted(signal);
    const stateBeforeRendering = (
      await directusRequest(`/items/film_scan_jobs/${jobId}?fields=status`, token)
    ).data?.status;
    if (stateBeforeRendering === "canceled") throw filmScanCanceledError();
    if (stateBeforeRendering !== "review_required") {
      throw httpError(409, "任务状态已变化，请刷新后重试。");
    }
    throwIfFilmScanAborted(signal);
    await updateFilmScanJob(token, jobId, {
      status: "rendering",
      progress: 0,
      error_message: null
    });
    throwIfFilmScanAborted(signal);
    for (let index = 0; index < frames.length; index += 1) {
      throwIfFilmScanAborted(signal);
      const currentState = (
        await directusRequest(`/items/film_scan_jobs/${jobId}?fields=status`, token)
      ).data?.status;
      if (currentState === "canceled") {
        throw filmScanCanceledError();
      }
      const frame = frames[index];
      const source = sourceById.get(String(directusRelationId(frame.source_id)));
      if (!source) throw new Error(`帧 ${frame.id} 的原档不存在。`);
      const adjustments = mergeFrameAdjustments(
        jsonObject(job.roll_adjustments),
        jsonObject(frame.adjustment_overrides)
      );
      const prefix = `frame-${String(index + 1).padStart(3, "0")}`;
      const sdrPath = path.join(workDir, `${prefix}-sdr.jpg`);
      const linearPath = path.join(workDir, `${prefix}-linear.tif`);
      const prepared = await prepareFilmFrameForRendering({
        sourcePath: filmScanSourcePath(source.relative_path),
        crop: filmScanFrameCrop(frame),
        rotation: Number(frame.rotation || 0),
        filmType: job.film_type,
        adjustments,
        tempDir: workDir,
        key: prefix,
        signal
      });
      let dynamicRange = null;
      if (Number(source.bit_depth || 0) >= 16) {
        const sourceKey = String(source.id);
        if (!analysisBySource.has(sourceKey)) {
          analysisBySource.clear();
          analysisBySource.set(
            sourceKey,
            await createAnalysisImage(filmScanSourcePath(source.relative_path))
          );
        }
        dynamicRange = assessFilmFrameDynamicRange(
          analysisBySource.get(sourceKey),
          filmScanFrameCrop(frame)
        );
      }
      const canRenderHdr =
        Number(source.bit_depth || 0) >= 16 && Boolean(dynamicRange?.eligible);
      let pqPath = null;
      let hlgPath = null;
      let pqMetadata = null;
      let hlgMetadata = null;
      try {
        await renderFilmFrame({
          sourcePath: prepared.sourcePath,
          outputPath: sdrPath,
          crop: prepared.crop,
          rotation: prepared.rotation,
          filmType: prepared.filmType,
          adjustments,
          maskRgb: adjustments.maskRgb,
          outputFormat: "jpeg",
          quality: 94
        });
        throwIfFilmScanAborted(signal);
        if (canRenderHdr) {
          await renderFilmFrame({
            sourcePath: prepared.sourcePath,
            outputPath: linearPath,
            crop: prepared.crop,
            rotation: prepared.rotation,
            filmType: prepared.filmType,
            adjustments,
            maskRgb: adjustments.maskRgb,
            outputFormat: "tiff16"
          });
          throwIfFilmScanAborted(signal);
          pqPath = path.join(workDir, `${prefix}-pq.avif`);
          hlgPath = path.join(workDir, `${prefix}-hlg.avif`);
          try {
            pqMetadata = await renderFilmHdrRendition(
              linearPath,
              pqPath,
              "pq",
              signal,
              adjustments.highlightRolloff
            );
          } catch (error) {
            pqPath = null;
            warnings.push(`帧 ${index + 1} 的 PQ 渲染失败：${error.message}`);
          }
          try {
            hlgMetadata = await renderFilmHdrRendition(
              linearPath,
              hlgPath,
              "hlg",
              signal,
              adjustments.highlightRolloff
            );
          } catch (error) {
            hlgPath = null;
            warnings.push(`帧 ${index + 1} 的 HLG 渲染失败：${error.message}`);
          }
        } else if (Number(source.bit_depth || 0) < 16) {
          warnings.push(`帧 ${index + 1} 来源为 8-bit，仅生成 SDR，未伪造 HDR。`);
        } else {
          warnings.push(
            `帧 ${index + 1} 的有效动态范围不足（${Number(
              dynamicRange?.effectiveStops || 0
            ).toFixed(1)} stops），仅生成 SDR。`
          );
        }
      } finally {
        for (const temporaryPath of prepared.temporaryPaths) {
          await fsp.unlink(temporaryPath).catch(() => {});
        }
      }

      const title = `${job.film_stock} ${prefix}`;
      async function saveRendition(tempPath, filename, mimeType, label, kind) {
        const id = await images.upload(token, { tempPath, filename, mimeType, size: (await fsp.stat(tempPath)).size },
          label, { storageKind: "album", reconciliationTag: albumUploadTag(batchId, index, kind) });
        await saveRollback();
        return id;
      }
      const sdrFileId = await saveRendition(sdrPath, `${prefix}.jpg`, "image/jpeg", title, "sdr");
      const pqFileId = pqPath ? await saveRendition(pqPath, `${prefix}-pq.avif`, "image/avif", `${title} PQ`, "pq") : null;
      const hlgFileId = hlgPath ? await saveRendition(hlgPath, `${prefix}-hlg.avif`, "image/avif", `${title} HLG`, "hlg") : null;

      const now = new Date().toISOString();
      const published = Object.hasOwn(body, "published")
        ? publishDefault
        : parseBoolean(frame.published, true);
      const photo = (
        await directusRequest("/items/album_photos", token, {
          method: "POST",
          body: {
            album_id: Number(albumId),
            sdr_image: sdrFileId,
            hdr_image: pqFileId,
            upload_key: albumUploadTag(batchId, index, "sdr"),
            caption: `${job.film_stock} · ${job.process.toUpperCase()}`,
            alt_text: `${job.film_stock} 胶片扫描`,
            hdr_transfer: pqFileId ? "pq" : null,
            hdr_primaries: pqFileId ? "bt2020" : null,
            hdr_bit_depth: pqFileId ? 10 : null,
            film_scan_frame_id: Number(frame.id),
            film_stock: job.film_stock,
            film_process: job.process,
            film_scanner: job.scanner,
            film_frame_format: job.frame_format,
            published,
            sort_order: maxSortOrder + index + 1,
            created_at: now,
            updated_at: now
          }
        })
      ).data;
      createdPhotoIds.push(photo.id);
      await saveRollback();
      const renditions = [
        {
          kind: "sdr",
          file: sdrFileId,
          transfer: "srgb",
          primaries: "bt709",
          bitDepth: 8,
          isDefault: true
        },
        pqFileId
          ? {
              kind: "pq",
              file: pqFileId,
              transfer: pqMetadata.transfer,
              primaries: pqMetadata.primaries,
              bitDepth: pqMetadata.bitDepth,
              isDefault: true
            }
          : null,
        hlgFileId
          ? {
              kind: "hlg",
              file: hlgFileId,
              transfer: hlgMetadata.transfer,
              primaries: hlgMetadata.primaries,
              bitDepth: hlgMetadata.bitDepth,
              isDefault: !pqFileId
            }
          : null
      ].filter(Boolean);
      for (const rendition of renditions) {
        const created = (
          await directusRequest("/items/album_photo_renditions", token, {
            method: "POST",
            body: {
              photo_id: Number(photo.id),
              film_scan_frame_id: Number(frame.id),
              kind: rendition.kind,
              file: rendition.file,
              transfer: rendition.transfer,
              primaries: rendition.primaries,
              bit_depth: rendition.bitDepth,
              is_default: rendition.isDefault,
              created_at: now
            }
          })
        ).data;
        createdRenditionIds.push(created.id);
        await saveRollback();
      }
      await directusRequest(`/items/film_scan_frames/${frame.id}`, token, {
        method: "PATCH",
        body: {
          album_photo_id: Number(photo.id),
          review_status: "committed",
          updated_at: now
        }
      });
      await updateFilmScanJob(token, jobId, {
        progress: Math.round(((index + 1) / frames.length) * 100),
        warnings
      });
    }

    throwIfFilmScanAborted(signal);
    const stateBeforeCommit = (
      await directusRequest(`/items/film_scan_jobs/${jobId}?fields=status`, token)
    ).data?.status;
    if (stateBeforeCommit === "canceled") throw filmScanCanceledError();
    throwIfFilmScanAborted(signal);
    // Write ahead of the CMS mutation so restart recovery can also undo it.
    await assignBatchCover(token, albumId, createdPhotoIds, cover => saveFilmScanRollback(jobId, { cover }));
    throwIfFilmScanAborted(signal);
    job = await updateFilmScanJob(token, jobId, {
      status: "committed",
      progress: 100,
      warnings,
      completed_at: new Date().toISOString()
    });
    throwIfFilmScanAborted(signal);
    sendJson(res, 201, {
      status: "ok",
      job: serializeFilmScanJob(job, sources, await listFilmScanFrames(token, jobId)),
      createdPhotoIds: createdPhotoIds.map(Number)
    });
  } catch (error) {
    if (error.directusAmbiguous && !error.committedRecord) images.retainUnconfirmed();
    await saveRollback();
    await updateFilmScanJob(
      token,
      jobId,
      error.filmScanCanceled
        ? { status: "canceled", error_message: null, warnings }
        : { status: "failed", error_message: error.message, warnings }
    ).catch(() => {});
    await cleanupFilmScanJobAssets(
      token,
      jobId,
      error.filmScanCanceled ? "rendering canceled" : "rendering failed",
      images.discard
    );
    throw error;
  } finally {
    await images.release();
    releaseFilmScanController(jobId, controller);
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function handleFilmScanRetry(res, albumId, jobId) {
  const token = await directusLogin();
  const job = await getFilmScanJobRecord(token, albumId, jobId);
  if (job.status !== "failed") throw httpError(409, "仅失败任务可以重试。");
  await cleanupFilmScanJobAssets(token, jobId, "legacy retry request");
  throw httpError(410, "失败任务的服务器原档已清理，请重新上传原片。");
}

async function saveFilmScanRollback(jobId, resources) {
  const directory = filmScanJobDirectory(jobId);
  await fsp.mkdir(directory, { recursive: true });
  const filename = path.join(directory, "rollback.json");
  let previous = {};
  try { previous = JSON.parse(await fsp.readFile(filename, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const ledger = {};
  if (Object.hasOwn(previous, "cover") || Object.hasOwn(resources, "cover")) {
    ledger.cover = resources.cover ?? previous.cover ?? null;
  }
  for (const kind of ["photos", "renditions", "files"]) {
    ledger[kind] = [...new Set([...(previous[kind] || []), ...(resources[kind] || [])].map(String))];
  }
  await fsp.writeFile(filename + ".tmp", JSON.stringify(ledger));
  await fsp.rename(filename + ".tmp", filename);
  return ledger;
}

async function cleanupFilmScanPartialCommit(token, job, providedFrames = null, removeFile = imageLibrary.removeIfUnused) {
  const frames = providedFrames || (await listFilmScanFrames(token, job.id));
  const resources = { photos: [], renditions: [], files: [] };
  let albumId = directusRelationId(job.album_id);
  const frameOriginals = new Set();
  if (frames.length) {
    const params = new URLSearchParams({
      "filter[film_scan_frame_id][_in]": frames.map(frame => String(frame.id)).join(","),
      fields: ALBUM_PHOTO_FIELDS + ",upload_key", limit: "-1"
    });
    const photos = (await directusRequest(`/items/album_photos?${params}`, token)).data;
    for (const photo of Array.isArray(photos) ? photos : []) {
      albumId ??= directusRelationId(photo.album_id);
      frameOriginals.add(directusFileId(photo.sdr_image));
      resources.photos.push(photo.id);
      // New jobs journal each allocation before creating its photo. Only legacy
      // photos need file discovery; a new photo may have borrowed its originals.
      if (photo.upload_key) continue;
      resources.files.push(...[
        directusFileId(photo.sdr_image), directusFileId(photo.hdr_image),
        ...(Array.isArray(photo.renditions) ? photo.renditions.map(r => directusFileId(r.file)) : [])
      ].filter(Boolean));
    }
  }
  // Persist file IDs before deleting their owning records; retain this ledger on any failure.
  const ledger = await saveFilmScanRollback(job.id, resources);
  const filename = path.join(filmScanJobDirectory(job.id), "rollback.json");
  // Pre-upgrade journals tracked allocated files but no cover. Only an ID
  // allocated by this job could not have been the album's pre-job cover.
  if (!Object.hasOwn(ledger, "cover") && albumId && frameOriginals.size && ledger.files.length) {
    await withAlbumMutation(String(albumId), async () => {
      const assigned = directusFileId((await getAlbumById(token, albumId)).cover_image);
      if (!frameOriginals.has(assigned) || !ledger.files.includes(assigned)) return;
      ledger.cover = { albumId: String(albumId), previous: null, assigned };
      await saveFilmScanRollback(job.id, { cover: ledger.cover });
    });
  }
  for (const [kind, prefix] of [
    ["renditions", "/items/album_photo_renditions/"],
    ["photos", "/items/album_photos/"],
    ["files", "/files/"]
  ]) {
    if (kind === "files" && ledger.cover) {
      const change = ledger.cover;
      await withAlbumMutation(change.albumId, () => restoreBatchCover(token, change, []));
      ledger.cover = null;
      await fsp.writeFile(filename + ".tmp", JSON.stringify(ledger));
      await fsp.rename(filename + ".tmp", filename);
    }
    for (const id of [...ledger[kind]].reverse()) {
      try {
        if (kind === "files") await removeFile(token, id);
        else await directusRequest(prefix + encodeURIComponent(id), token, { method: "DELETE" });
      } catch (error) { if (error.directusHttpStatus !== 404) throw error; }
      ledger[kind] = ledger[kind].filter(value => value !== id);
      await fsp.writeFile(filename + ".tmp", JSON.stringify(ledger));
      await fsp.rename(filename + ".tmp", filename);
    }
  }
  for (const frame of frames.filter(candidate => directusRelationId(candidate.album_photo_id))) {
    await directusRequest(`/items/film_scan_frames/${frame.id}`, token, {
      method: "PATCH", body: {
        album_photo_id: null,
        review_status: Number(frame.confidence || 0) < 0.85 ? "confirmed" : "auto",
        updated_at: new Date().toISOString()
      }
    });
  }
  await fsp.rm(filename, { force: true });
}

async function handleFilmScanCancel(res, albumId, jobId) {
  const token = await directusLogin();
  const job = await getFilmScanJobRecord(token, albumId, jobId);
  if (job.status === "committed") {
      throw httpError(409, "已提交任务不能取消。");
  }
  const controller = filmScanJobControllers.get(String(jobId));
  if (controller && !controller.signal.aborted) {
    controller.abort(filmScanCanceledError());
  }
  await updateFilmScanJob(token, jobId, {
    status: "canceled",
    error_message: null
  });
  const index = filmScanQueue.findIndex((queued) => String(queued) === String(jobId));
  if (index >= 0) filmScanQueue.splice(index, 1);
  // An active worker owns rollback and cleanup after it observes the abort.
  const cleanup = controller
    ? { filesDeleted: false, metadataDeleted: false }
    : await cleanupFilmScanJobAssets(token, jobId, "job canceled");
  const complete = cleanup.filesDeleted && cleanup.metadataDeleted;
  sendJson(res, complete ? 200 : 202, {
    status: complete ? "ok" : "partial",
    jobId: Number(jobId),
    state: "canceled",
    filesDeleted: cleanup.filesDeleted,
    metadataDeleted: cleanup.metadataDeleted
  });
}

async function recoverFilmScanQueue() {
  try {
    await fsp.mkdir(FILM_SCAN_ROOT, { recursive: true });
    const token = await directusLogin();
    const params = new URLSearchParams({
      // Recheck blocked work once per restart after the operator changes the budget.
      "filter[status][_in]": "uploaded,analyzing,rendering,resource_blocked",
      fields: "id,status",
      sort: "created_at,id",
      limit: "-1"
    });
    const jobs = (
      await directusRequest(`/items/film_scan_jobs?${params.toString()}`, token)
    ).data;
    for (const job of Array.isArray(jobs) ? jobs : []) {
      if (job.status === "rendering") {
        const fullJob = (
          await directusRequest(
            `/items/film_scan_jobs/${job.id}?fields=${encodeURIComponent(
              FILM_SCAN_JOB_FIELDS
            )}`,
            token
          )
        ).data;
        await cleanupFilmScanPartialCommit(token, fullJob);
        await updateFilmScanJob(token, job.id, {
          status: "review_required",
          progress: 100,
          error_message: "API 重启中断了成片生成；已回滚部分提交，请重新审核并提交。"
        });
        continue;
      }
      if (job.status === "analyzing") {
        await updateFilmScanJob(token, job.id, { status: "uploaded", progress: 0 });
      }
      enqueueFilmScanJob(job.id);
    }
    const terminalParams = new URLSearchParams({
      "filter[status][_in]": "failed,canceled",
      fields: "id,status",
      sort: "created_at,id",
      limit: "-1"
    });
    const terminalJobs = (
      await directusRequest(
        `/items/film_scan_jobs?${terminalParams.toString()}`,
        token
      )
    ).data;
    for (const job of Array.isArray(terminalJobs) ? terminalJobs : []) {
      await cleanupFilmScanJobAssets(
        token,
        job.id,
        `startup cleanup for ${job.status} job`
      );
    }
  } catch (error) {
    console.error(`[film-scan] Queue recovery skipped: ${error.message}`);
  }
}

async function handleAlbumRoute(req, res, url) {
  const expensive = ["POST", "PATCH"].includes(req.method) &&
    /\/(film-scans|photos)(\/|$)/.test(url.pathname) && !/\/(cancel|retry)$/.test(url.pathname);
  if (!resourceLimits.enabled || !expensive) return handleAlbumRouteNow(req, res, url);
  try {
    requireAlbumAuth(req);
    await withMediaRequest(req, res, () => handleAlbumRouteNow(req, res, url));
  } catch (error) {
    sendJson(res, error.statusCode || 500, { status: "error", error: error.message });
  }
}

async function handleAlbumRouteNow(req, res, url) {
  try {
    requireAlbumAuth(req);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/albums/manage") {
      if (url.searchParams.has("slug")) await handleAlbumManageBySlug(res, url.searchParams.get("slug"));
      else await handleAlbumManageList(res, url);
      return;
    }
    const homeSelection = pathname.match(/^\/albums\/([1-9]\d*)\/home-portfolio$/);
    if (homeSelection) {
      res.setHeader("Cache-Control", "no-store");
      const id = Number(homeSelection[1]);
      if (!Number.isSafeInteger(id)) throw httpError(400, "相簿编号无效。");
      if (req.method === "GET") sendJson(res, 200, await homePortfolio.readSelection(id));
      else if (req.method === "PUT") sendJson(res, 200, await homePortfolio.saveSelection(id, await readJsonBody(req, 256 * 1024)));
      else throw httpError(405, "不支持此请求方法。");
      return;
    }
    if (req.method === "POST" && pathname === "/albums") {
      await handleAlbumCreate(req, res);
      return;
    }
    if (
      pathname === "/albums/film-stock-presets" &&
      ["GET", "POST"].includes(req.method)
    ) {
      await handleFilmStockPresets(req, res);
      return;
    }

    const managed = pathname.match(/^\/albums\/([^/]+)\/manage$/);
    if (req.method === "GET" && managed) {
      await handleAlbumManageGet(res, normalizeAlbumId(managed[1]));
      return;
    }
    let match = pathname.match(/^\/albums\/([^/]+)$/);
    if (req.method === "PATCH" && match) {
      await handleAlbumPatch(
        req,
        res,
        normalizeAlbumId(decodeURIComponent(match[1]))
      );
      return;
    }

    match = pathname.match(/^\/albums\/([^/]+)\/film-scans$/);
    if (req.method === "POST" && match) {
      await handleFilmScanCreate(
        req,
        res,
        normalizeAlbumId(decodeURIComponent(match[1]))
      );
      return;
    }

    match = pathname.match(
      /^\/albums\/([^/]+)\/film-scans\/([^/]+)\/frames\/([^/]+)\/preview$/
    );
    if (req.method === "GET" && match) {
      await handleFilmScanPreviewAsset(
        res,
        normalizeAlbumId(decodeURIComponent(match[1])),
        normalizeAlbumId(decodeURIComponent(match[2]), "job id"),
        normalizeAlbumId(decodeURIComponent(match[3]), "frame id")
      );
      return;
    }

    match = pathname.match(
      /^\/albums\/([^/]+)\/film-scans\/([^/]+)\/sources\/([^/]+)\/preview$/
    );
    if (req.method === "GET" && match) {
      await handleFilmScanSourcePreviewAsset(
        res,
        normalizeAlbumId(decodeURIComponent(match[1])),
        normalizeAlbumId(decodeURIComponent(match[2]), "job id"),
        normalizeAlbumId(decodeURIComponent(match[3]), "source id")
      );
      return;
    }

    match = pathname.match(
      /^\/albums\/([^/]+)\/film-scans\/([^/]+)\/frames\/([^/]+)$/
    );
    if (req.method === "PATCH" && match) {
      await handleFilmScanFramePatch(
        req,
        res,
        normalizeAlbumId(decodeURIComponent(match[1])),
        normalizeAlbumId(decodeURIComponent(match[2]), "job id"),
        normalizeAlbumId(decodeURIComponent(match[3]), "frame id")
      );
      return;
    }

    match = pathname.match(
      /^\/albums\/([^/]+)\/film-scans\/([^/]+)\/(preview|commit|retry|cancel)$/
    );
    if (req.method === "POST" && match) {
      const albumId = normalizeAlbumId(decodeURIComponent(match[1]));
      const jobId = normalizeAlbumId(decodeURIComponent(match[2]), "job id");
      if (match[3] === "preview") {
        await handleFilmScanPreview(req, res, albumId, jobId);
      } else if (match[3] === "commit") {
        await handleFilmScanCommit(req, res, albumId, jobId);
      } else if (match[3] === "retry") {
        await handleFilmScanRetry(res, albumId, jobId);
      } else {
        await handleFilmScanCancel(res, albumId, jobId);
      }
      return;
    }

    match = pathname.match(
      /^\/albums\/([^/]+)\/film-scans\/(?:jobs\/)?([^/]+)$/
    );
    if (match && ["GET", "PATCH"].includes(req.method)) {
      const albumId = normalizeAlbumId(decodeURIComponent(match[1]));
      const jobId = normalizeAlbumId(decodeURIComponent(match[2]), "job id");
      if (req.method === "GET") {
        await handleFilmScanGet(res, albumId, jobId, url.searchParams.get("progressOnly") === "true");
      } else {
        await handleFilmScanJobPatch(req, res, albumId, jobId);
      }
      return;
    }

    match = pathname.match(/^\/albums\/([^/]+)\/photos$/);
    if (req.method === "POST" && match) {
      await handleAlbumPhotoUpload(
        req,
        res,
        normalizeAlbumId(decodeURIComponent(match[1]))
      );
      return;
    }

    match = pathname.match(/^\/albums\/([^/]+)\/photos\/reorder$/);
    if (req.method === "POST" && match) {
      const albumId = normalizeAlbumId(decodeURIComponent(match[1]));
      await withAlbumMutation(albumId, () => handleAlbumPhotoReorder(req, res, albumId));
      return;
    }

    match = pathname.match(/^\/albums\/([^/]+)\/photos\/([^/]+)\/versions$/);
    if (match && ["POST", "PATCH"].includes(req.method)) {
      const albumId = normalizeAlbumId(decodeURIComponent(match[1]));
      const photoId = normalizeAlbumId(decodeURIComponent(match[2]), "photo id");
      await handlePhotoVersion(req, res, albumId, photoId);
      return;
    }

    match = pathname.match(
      /^\/albums\/([^/]+)\/photos\/([^/]+)\/hdr$/
    );
    if (req.method === "POST" && match) {
      const albumId = normalizeAlbumId(decodeURIComponent(match[1]));
      const photoId = normalizeAlbumId(decodeURIComponent(match[2]), "photo id");
      await handleAlbumPhotoHdrUpload(req, res, albumId, photoId);
      return;
    }

    match = pathname.match(/^\/albums\/([^/]+)\/photos\/([^/]+)$/);
    if (match && ["PATCH", "DELETE"].includes(req.method)) {
      const albumId = normalizeAlbumId(decodeURIComponent(match[1]));
      const photoId = normalizeAlbumId(
        decodeURIComponent(match[2]),
        "photo id"
      );
      if (req.method === "PATCH") {
        await withAlbumMutation(albumId, () => handleAlbumPhotoPatch(req, res, albumId, photoId));
      } else {
        await withAlbumMutation(albumId, () => handleAlbumPhotoDelete(res, albumId, photoId));
      }
      return;
    }

    match = pathname.match(/^\/albums\/([^/]+)\/cover$/);
    if (req.method === "PUT" && match) {
      const albumId = normalizeAlbumId(decodeURIComponent(match[1]));
      await withAlbumMutation(albumId, () => handleAlbumCover(req, res, albumId));
      return;
    }

    throw httpError(404, "Album management endpoint not found.");
  } catch (error) {
    const clientError = cmsAccessError(error);
    if (!res.headersSent) {
      sendJson(res, clientError.statusCode || 500, {
        status: "error",
        error: clientError.message,
        ...(clientError.code ? { code: clientError.code } : {})
      });
    }
  }
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw httpError(413, "Request body is too large.");
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw httpError(400, "Request body must be valid JSON.");
  }
}

function hashAnalyticsValue(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function clientAddress(req) {
  // Ignore user-supplied X-Forwarded-For; Nginx overwrites X-Real-IP when trusted.
  return requestAddress(req, TRUST_PROXY);
}

function truncateText(value, maxLength) {
  const text = String(value || "").trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function normalizeAnalyticsEvent(body, req) {
  const eventType = truncateText(body.eventType || body.event_type, 24);
  const itemType = truncateText(body.itemType || body.item_type, 24);
  const itemId = parseInteger(body.itemId || body.item_id);
  const masterId = parseInteger(body.masterId || body.master_id);

  if (!ANALYTICS_EVENT_TYPES.has(eventType)) {
    throw httpError(400, "eventType must be view or play.");
  }

  if (!ANALYTICS_ITEM_TYPES.has(itemType)) {
    throw httpError(400, "itemType must be post or video.");
  }

  if (!itemId) {
    throw httpError(400, "itemId is required.");
  }

  if (eventType === "play" && itemType !== "video") {
    throw httpError(400, "play events are only supported for videos.");
  }

  const userAgent = truncateText(req.headers["user-agent"] || "", 500);
  const rawVisitor =
    truncateText(body.visitorId || body.visitor_id, 120) ||
    `${clientAddress(req)}|${userAgent}`;

  return {
    eventType,
    itemType,
    itemId,
    masterId,
    visitorHash: hashAnalyticsValue(rawVisitor),
    path: truncateText(body.path, 500),
    referrer: truncateText(body.referrer, 500),
    userAgent
  };
}

async function getAnalyticsItemRecord(token, event) {
  const collection = event.itemType === "post" ? "posts" : "video_projects";
  const item = (await directusRequest(`/items/${collection}/${event.itemId}?fields=id,title,slug,published`, token)).data;
  if (!item || !parseBoolean(item.published)) throw httpError(404, "Published analytics item not found.");
  if (event.masterId) {
    if (event.itemType !== "video" || event.eventType !== "play") throw httpError(400, "A master belongs to a video play event.");
    const master = (await directusRequest(`/items/video_masters/${event.masterId}?fields=project_id,status,verification_status`, token)).data;
    if (Number(master?.project_id) !== Number(item.id) || master?.status !== "ready" || master?.verification_status !== "ready") {
      throw httpError(400, "Analytics master does not belong to this published video.");
    }
  }
  return item;
}

async function handleAnalyticsEvent(req, res) {
  try {
    // Admission occurs before parsing or any service-account CMS query.
    analyticsBudget.consume(requestAddress(req, TRUST_PROXY));
    const event = normalizeAnalyticsEvent(await readJsonBody(req), req);
    const item = await getAnalyticsItemRecord(await directusLogin(), event);
    const recorded = await analyticsRecorder.record(event, item);
    sendJson(res, 202, { status: "ok", event: recorded.id, duplicate: recorded.duplicate,
      ...(event.itemType === "post" && event.eventType === "view" ? { views: recorded.views } : {}) });
  } catch (error) {
    sendJson(res, error.statusCode || 500, { status: "error", error: error.message });
  }
}

async function findProjectBySlug(token, slug) {
  const params = new URLSearchParams({
    "filter[slug][_eq]": slug,
    limit: "1"
  });
  const data = await directusRequest(`/items/video_projects?${params.toString()}`, token);
  return data.data[0] || null;
}

async function saveVideoProject(token, metadata, files, beforeWrite) {
  // A link or another upload can create this slug during media processing.
  const existingProject = await findProjectBySlug(token, metadata.slug);
  if (existingProject) return existingProject;
  await beforeWrite?.();
  const coverImageId = await directusUploadFile(token, files.cover, `${metadata.title} cover`, { storageKind: "video" });
  const projectPayload = newVideoProject(metadata, coverImageId);
  return (await directusRequest("/items/video_projects", token, {
    method: "POST", body: projectPayload
  })).data;
}

async function registerVideoLink(req, res) {
  requireUploadAuth(req);
  res.setHeader("Cache-Control", "no-store");
  const parsed = await parseArticleMultipart(req, ["projectId", "url", "description", "label", "notes", "isDefault"]);
  try {
    const link = parseBilibiliVideo(parsed.fields.url);
    if (!link) throw httpError(400, "请输入有效的 Bilibili BV 视频链接。");
    if (parsed.files.inlineImages.length) throw httpError(400, "视频链接仅接受封面图片。");
    if (parsed.files.cover) await assertArticleImageContents(parsed.files.cover);
    const { metadata, project: existing } = await resolveVideoUploadProject({
      ...parsed.fields, masterType: "custom", label: parsed.fields.label?.trim() || "标准版"
    });
    sendJson(res, 201, await videoProjects.register(existing, metadata, link, parsed.files.cover));
  } catch (error) {
    // A denied CMS write is a service error. Only the author's own 401/403
    // should invalidate the authenticated thumbnails on the upload page.
    throw cmsAccessError(error);
  } finally {
    await fsp.rm(parsed.tempDir, { recursive: true, force: true });
  }
}

async function createOrUpdateDirectusRecords(
  metadata,
  sourcePath,
  playlistPath,
  probe,
  files,
  sidecar = {},
  verificationResult = {}
) {
  // A paired or derived version inherits the same destination as the primary.
  const publication = verificationResult.publication ?? (videoStorage.target(metadata.storageTargetId) === "oss"
    ? await videoStorage.publish({ sourcePath, playlistPath, archiveDir: verificationResult.archiveDir })
    : null);
  const token = await directusLogin();
  const project = verificationResult.project || await videoProjects.mutate(metadata.slug,
    () => saveVideoProject(token, metadata, files, verificationResult.beforeWrite));
  const master = await videoProjects.mutate(project.id, () =>
    saveFileMaster(token, project, metadata, sourcePath, playlistPath, probe, sidecar, verificationResult));
  return { project, master, publication };
}

async function saveFileMaster(token, project, metadata, sourcePath, playlistPath, probe, sidecar, verificationResult) {
  const dovi = extractDolbyVisionMetadata(probe);
  const dolbyCompatibilityId = stringOrNull(dovi.compatibilityId);
  const dolbyProfileVersion = normalizeDolbyProfileVersion(
    stringOrNull(dovi.profile),
    dolbyCompatibilityId
  );
  const sourceContract = verificationResult.sourceContract || buildColorContract(probe, metadata, sidecar);
  const outputContract = verificationResult.outputContract || sourceContract;
  const verification = verificationResult.verification || {
    status: "ready",
    errors: [],
    verifiedAt: new Date().toISOString()
  };
  const sourceHash = verificationResult.sourceHash || (fs.existsSync(sourcePath) && fs.statSync(sourcePath).isFile()
    ? await sha256File(sourcePath)
    : null);

  const masterPayload = {
    project_id: project.id,
    label: metadata.label,
    type: metadata.masterType,
    storage_target: metadata.storageTargetId,
    hls_url: mediaUrlFromPath(playlistPath),
    file_url: mediaUrlFromPath(sourcePath),
    codec: prettyCodec(outputContract.codecName || probe.codec_name, metadata.masterType),
    resolution_width: metadata.resolutionWidth || outputContract.width || probe.width,
    resolution_height: metadata.resolutionHeight || outputContract.height || probe.height,
    color_space: outputContract.displayGamutLabel || prettyColorSpace(probe, metadata.masterType),
    transfer_function: outputContract.transferFunctionLabel || prettyTransferFunction(probe, metadata.masterType),
    bit_depth: outputContract.bitDepth ?? videoBitDepth(probe),
    bitrate_mbps: metadata.bitrateMbps,
    dolby_profile: dolbyProfileVersion,
    dolby_level: stringOrNull(dovi.level),
    dolby_compatibility_id: dolbyCompatibilityId,
    dolby_rpu_present: booleanOrFalse(dovi.rpuPresent),
    dolby_el_present: booleanOrFalse(dovi.elPresent),
    dolby_bl_present: booleanOrFalse(dovi.blPresent),
    is_default: metadata.isDefault,
    sort_order: 0,
    status: "ready",
    processing_mode: metadata.processingMode,
    is_derivative: metadata.isDerivative,
    derived_from_master_id: metadata.derivedFromMasterId,
    source_sha256: sourceHash,
    display_gamut: outputContract.displayGamut,
    color_primaries: outputContract.colorPrimaries,
    color_transfer: outputContract.colorTransfer,
    matrix_coefficients: outputContract.matrixCoefficients,
    color_range: outputContract.colorRange,
    pixel_format: outputContract.pixelFormat,
    chroma_location: outputContract.chromaLocation,
    hls_video_range: outputContract.hlsVideoRange,
    hdr_static_metadata: outputContract.hdrStaticMetadata,
    dolby_metadata: outputContract.dolbyMetadata,
    source_probe_json: verificationResult.sourceProbe || probe,
    source_format: sourceFormatForPlayback(
      verificationResult.sourceFormat || sourceFormatFromProbe(verificationResult.sourceProbe || probe),
      outputContract, verification.conversion
    ),
    output_probe_json: verificationResult.outputProbe || probe,
    verification_status: verification.status,
    verification_errors: verification.errors,
    verified_at: verification.verifiedAt,
    conversion_intent: metadata.conversionIntent,
    conversion_lut_or_filter: metadata.conversionLutOrFilter,
    uploaded_at: new Date().toISOString(),
    notes: metadata.notes
  };

  let existingMasters = [];
  if (metadata.replaceMasterId) {
    // A resumable upload may finish long after the edit started. Recheck ownership
    // and keep the latest display settings instead of matching (or deleting) by label.
    const target = await replacementMaster(token, project.id, metadata);
    existingMasters = [target];
    masterPayload.label = target.label;
    masterPayload.sort_order = target.sort_order;
    masterPayload.notes = target.notes;
  } else if (metadata.overwrite) {
    existingMasters = (await findMastersByIdentity(token, project.id, metadata)).filter(master => master.processing_mode !== "bilibili");
  }
  // Omission preserves an overwritten master's default; a newly appended master defaults to false.
  masterPayload.is_default = metadata.isDefault ?? existingMasters[0]?.is_default ?? false;
  if (HDR_MASTER_TYPES.has(metadata.masterType)) {
    // Invalidate old fallbacks before publishing a replacement, even when conversion is skipped.
    for (const existingMaster of existingMasters) {
      await quarantineStaleSdrMasters(token, metadata, {
        project, master: { ...existingMaster, source_sha256: sourceHash }
      }, verificationResult.beforeWrite);
    }
  }
  const replaced = existingMasters[0];
  const params = new URLSearchParams({ fields: "id", "filter[project_id][_eq]": String(project.id),
    "filter[is_default][_eq]": "true", limit: "-1" });
  const defaults = masterPayload.is_default || verificationResult.defaultIfNone
    ? (await directusRequest("/items/video_masters?" + params, token)).data : [];
  if (verificationResult.defaultIfNone) masterPayload.is_default = defaults.length === 0;
  const clear = defaults.filter(row => row.id !== replaced?.id).map(row => ({ id: row.id, is_default: false }));
  await verificationResult.beforeWrite?.();
  let master;
  if (masterPayload.is_default && clear.length) {
    // Directus applies a nested relation mutation in one transaction. A
    // rejected new version must not clear the previously playable default.
    const masters = replaced ? { update: [...clear, { id: replaced.id, ...masterPayload }] }
      : { create: [masterPayload], update: clear };
    await directusRequest(`/items/video_projects/${project.id}?fields=id`, token, { method: "PATCH", body: { masters } });
    const lookup = new URLSearchParams({ "filter[project_id][_eq]": String(project.id),
      "filter[hls_url][_eq]": masterPayload.hls_url, limit: "1" });
    if (replaced) lookup.set("filter[id][_eq]", String(replaced.id));
    [master] = (await directusRequest("/items/video_masters?" + lookup, token)).data;
    if (!master?.id || !master.is_default) throw httpError(502, "无法确认默认版本，请重新读取作品。");
  } else {
    const route = replaced ? `/items/video_masters/${replaced.id}` : "/items/video_masters";
    master = (await directusRequest(route, token, { method: replaced ? "PATCH" : "POST", body: masterPayload })).data;
  }

  for (const staleMaster of existingMasters.slice(1)) {
    await directusRequest(`/items/video_masters/${staleMaster.id}`, token, {
      method: "DELETE"
    });
  }

  return master;
}

async function findMastersByIdentity(token, projectId, metadata) {
  const params = new URLSearchParams({
    "filter[project_id][_eq]": String(projectId),
    "filter[type][_eq]": metadata.masterType,
    "filter[label][_eq]": metadata.label,
    sort: "id",
    limit: "-1"
  });
  if (metadata.isDerivative && [AUTO_SDR_CONVERSION, "hdr_to_sdr"].includes(metadata.conversionIntent)) {
    params.delete("filter[label][_eq]");
    params.set("filter[is_derivative][_eq]", "true");
    params.set("filter[derived_from_master_id][_eq]", String(metadata.derivedFromMasterId));
    params.set("filter[conversion_intent][_eq]", metadata.conversionIntent);
  }
  const data = await directusRequest(`/items/video_masters?${params.toString()}`, token);
  return data.data || [];
}

async function replacementMaster(token, projectId, metadata) {
  const params = new URLSearchParams({
    fields: "id,project_id,processing_mode,type,is_default,sort_order,label,notes",
    "filter[project_id][_eq]": String(projectId), "filter[id][_eq]": String(metadata.replaceMasterId), limit: "1"
  });
  const [row] = (await directusRequest(`/items/video_masters?${params}`, token)).data;
  if (!row || row.processing_mode === "bilibili" || row.type !== metadata.masterType) {
    throw httpError(409, "要替换的文件版本已变更或类型不匹配，请重新读取此项目。");
  }
  return row;
}

async function resolveVideoUploadProject(fields) {
  const token = await directusLogin();
  let project;
  if (fields.projectId) {
    const id = String(fields.projectId);
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw httpError(400, "Invalid projectId.");
    project = (await directusRequest(`/items/video_projects/${id}`, token)).data;
    if (!project) throw httpError(404, "Video project no longer exists.");
  } else {
    project = await findProjectBySlug(token, String(fields.slug || "").trim());
  }
  // The CMS is authoritative on append, even if a stale client submits old metadata.
  const metadata = normalizeUpload(project ? {
    ...fields, title: project.title, slug: project.slug, description: project.description || "",
    category: project.category || "", tags: JSON.stringify(project.tags || []),
    published: String(Boolean(project.published)), isDefault: fields.isDefault ?? "false"
  } : fields);
  // Preserve omission until registration can distinguish an append from an overwrite.
  if (project && fields.isDefault == null) metadata.isDefault = undefined;
  if (fields.replaceMasterId !== undefined) {
    if (!fields.projectId || !/^[1-9]\d*$/.test(fields.replaceMasterId) || !Number.isSafeInteger(Number(fields.replaceMasterId))) {
      throw httpError(400, "替换文件需要有效的作品和版本编号。");
    }
    metadata.replaceMasterId = Number(fields.replaceMasterId);
    metadata.isDefault = undefined;
    metadata.label = (await replacementMaster(token, project.id, metadata)).label;
  }
  return { project, metadata };
}

async function handleVideoUploadProjects(req, res, url) {
  requireUploadAuth(req);
  res.setHeader("Cache-Control", "private, no-store");
  let parsed;
  try {
    if (url.pathname === "/uploads/video-projects" && req.method === "GET") {
      const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get("page"), 10) || 1));
      const search = (url.searchParams.get("search") || "").trim().slice(0, 200);
      sendJson(res, 200, await videoProjects.list({ id: url.searchParams.get("id"), page, search }));
      return;
    }
    const match = url.pathname.match(/^\/uploads\/video-projects\/([1-9]\d*)$/);
    if (!match || !Number.isSafeInteger(Number(match[1]))) throw httpError(404, "视频作品编号无效。");
    if (req.method !== "PATCH") throw httpError(405, "不支持此请求方法。");
    const multipart = String(req.headers["content-type"] || "").startsWith("multipart/form-data");
    parsed = multipart ? await parseArticleMultipart(req, VIDEO_EDIT_FIELDS) : null;
    if (parsed?.files.inlineImages.length) throw httpError(400, "视频资料仅接受一张封面。");
    if (parsed?.files.cover) await assertArticleImageContents(parsed.files.cover);
    const input = parsed?.fields ?? await readJsonBody(req, 128 * 1024);
    const project = await videoProjects.save(Number(match[1]), input, parsed?.files.cover);
    sendJson(res, 200, { project });
  } catch (error) {
    throw cmsAccessError(error);
  } finally {
    if (parsed) await fsp.rm(parsed.tempDir, { recursive: true, force: true });
  }
}

async function identifyPairedSources(parsed, metadata) {
  const videos = parsed.files.videos || [];
  if (videos.length !== 2) return;
  if (metadata.sourceKind !== "embedded" || parsed.files.sdrVideo) {
    throw httpError(400, "Two source videos cannot be combined with a package or a separate SDR file.");
  }
  if (metadata.mode !== "copy") throw httpError(400, "Paired HDR/SDR uploads must use copy mode.");
  const probes = [];
  for (const file of videos) probes.push(await probeVideo(file.tempPath));
  const isHdr = probe => ["arib-std-b67", "smpte2084"].includes(probe.color_transfer) ||
    Boolean(extractDolbyVisionMetadata(probe).profile);
  if (probes.filter(isHdr).length !== 1) {
    throw httpError(422, "Select exactly one HDR and one SDR master. Their color metadata must identify the formats.");
  }
  const index = probes.findIndex(isHdr);
  const dovi = extractDolbyVisionMetadata(probes[index]);
  const type = dovi.profile ? "dolby_vision"
    : probes[index].color_transfer === "arib-std-b67" ? "hlg" : "hdr10";
  assignPairedSources(parsed, metadata, index, type);
  // Identification has already inspected the actual HDR frames and RPU.
  // Only these two original files may reuse the result, never their outputs.
  return { primary: probes[index], companion: probes[1 - index] };
}

function assignPairedSources(parsed, metadata, index, type) {
  if (metadata.label === defaultLabel(metadata.masterType) || metadata.label === "HDR") metadata.label = defaultLabel(type);
  metadata.masterType = type;
  // File order and filenames never determine HDR/SDR roles; downstream validation remains mandatory.
  parsed.file = parsed.files.videos[index];
  parsed.files.sdrVideo = parsed.files.videos[1 - index];
}

function companionMetadata(metadata) {
  return {
    ...metadata, sourceKind: "embedded", masterType: "sdr", label: "SDR", mode: "copy", processingMode: "copy",
    isDefault: false, overwrite: false, isDerivative: false, derivedFromMasterId: null,
    conversionIntent: null, conversionLutOrFilter: null, notes: ""
  };
}

async function inspectCompanionSdr(file, metadata, sourceProbe) {
  if (!file) return null;
  if (!HDR_MASTER_TYPES.has(metadata.masterType)) throw httpError(400, "A paired SDR requires an HDR primary master.");
  const sdrMetadata = companionMetadata(metadata);
  const probe = sourceProbe ?? await probeVideo(file.tempPath);
  const contract = buildColorContract(probe, sdrMetadata);
  const errors = validateColorContract(sdrMetadata, contract, "paired SDR");
  if (contract.dolbyMetadata.profile || contract.dolbyMetadata.rpuPresent) {
    errors.push("paired SDR: Dolby Vision metadata is not allowed on an SDR master.");
  }
  if (errors.length) throwColorContractError(errors);
  // Video is copied, but generateHls converts source audio (including PCM) to AAC before verification.
  videoCodecFromProbe(probe);
  return { file, metadata: sdrMetadata, probe, contract };
}

async function prepareCompanion(input) {
  const { metadata, probe, contract } = input;
  const sourcePath = await moveSourceFile(input.file, metadata);
  const outputDir = await prepareOutputDir(metadata);
  const output = await generateHls(sourcePath, outputDir, metadata, probe);
  const finalized = await finalizeHlsOutput(output, metadata, contract, {}, probe);
  return { sourcePath, finalized };
}

async function saveCompanionSdr(input, project, onPublished = () => {}) {
  if (input.error) throw httpError(422, input.error);
  const { metadata, probe, contract } = input;
  const { sourcePath, finalized } = input.prepared || await prepareCompanion(input);
  const records = await createOrUpdateDirectusRecords(metadata, sourcePath, finalized.playlistPath, probe, {}, {}, {
    project, sourceContract: contract, outputContract: finalized.outputContract,
    sourceProbe: probe, outputProbe: finalized.outputProbe, verification: finalized.verification
  });
  onPublished(records.publication);
  return { status: "ready", master: records.master, hlsUrl: mediaUrlFromPath(finalized.playlistPath),
    ...(finalized.verification.content && { verification: finalized.verification }) };
}

async function prepareImfPlayback(imf, metadata, sourceProbe, outputDir) {
  if (!(await availableVideoSdrFilters()).has("zscale")) {
    throw httpError(422, "RGB IMF conversion requires FFmpeg with zscale and libx265. The source package has been retained.");
  }
  const playbackPath = path.join(outputDir, "hdr10.mp4");
  const conversion = buildImfEncode(imf, playbackPath);
  try {
    await runProcess(FFMPEG_PATH, conversion.args, { stage: "converting_imf", duration: imf.video.seconds });
    const probe = await probeVideo(playbackPath);
    const contract = buildColorContract(probe, metadata);
    const sourceContract = buildColorContract(sourceProbe, metadata);
    const errors = [...validateColorContract(metadata, contract, "IMF conversion"),
      ...validateImfOutput(imf, probe, contract), ...compareHdrMetadata(sourceContract, contract)];
    if (errors.length) throwColorContractError(errors);
    const output = await generateHls(playbackPath, outputDir, { ...metadata, mode: "copy" }, probe);
    output.conversion = {
      intent: conversion.intent, engine: conversion.engine, filter: conversion.filter,
      cplId: imf.cplId, displayWindow: imf.crop, usesDolbyMetadata: false,
      dolbyMetadataPreservedInSource: imf.hasDolbyMetadata,
      notice: "RGB IMF was converted to HDR10. Dolby Vision dynamic metadata remains in the source package and is not applied to playback."
    };
    // HLS must preserve the encoded delivery contract, not match the RGB archive.
    const finalized = await finalizeHlsOutput(output, { ...metadata, mode: "copy" }, contract, {}, probe, {
      reference: { path: imf.video.path, probe: sourceProbe, imf, conversion: { ...output.conversion, clip: imf.video } }
    });
    finalized.verification.sourceProbeSummary = summarizeProbe(sourceProbe);
    await writeVerificationReport(outputDir, {
      verification: finalized.verification, sourceContract, convertedContract: contract,
      outputContract: finalized.outputContract
    });
    return { finalized, playbackPath, probe, contract };
  } catch (error) {
    // Partial encodes are never registered, while the original package stays intact.
    await fsp.rm(outputDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function handleUpload(req, res) {
  let parsed, releaseReception, releaseReservation;
  try {
    requireUploadAuth(req);
    // Bound reception and reserve disk independently of later FFmpeg admission.
    releaseReception = await legacyUploadSlots.acquire();
    const declared = Number(req.headers["content-length"] || 0);
    releaseReservation = await videoUploads.reserveLegacy(declared || MAX_LEGACY_UPLOAD_BYTES, path.join(ROOT, "tmp"));
    parsed = await parseMultipart(req);
    parsed.fields.processingServerId = videoWorkers.resolve(parsed.fields.processingServerId)?.id || "local";
    if (resourceLimits.enabled) {
      await withMediaRequest(req, res, () => handleUploadNow(req, res, { parsedInput: parsed }));
    } else await handleUploadNow(req, res, { parsedInput: parsed });
  } catch (error) {
    sendJson(res, error.statusCode || 500, { status: "error", error: error.message });
  } finally {
    if (parsed?.tempDir) await fsp.rm(parsed.tempDir, { recursive: true, force: true }).catch(() => {});
    releaseReservation?.();
    releaseReception?.();
  }
}

function applyImfDelivery(metadata) {
  // IMF is an archival source, not an embedded browser Dolby Vision stream.
  // The server owns the delivery type regardless of the form's selected type.
  metadata.masterType = "hdr10";
  metadata.label = /^(?:SDR|HDR10|HLG|Dolby Vision|Custom)(?: Master)?$/i.test(metadata.label)
    ? "HDR10 (IMF)" : `${metadata.label} · HDR10 (IMF)`;
  metadata.mode = "copy";
  metadata.processingMode = "transcode";
  metadata.resolutionWidth = null;
  metadata.resolutionHeight = null;
  metadata.bitrateMbps = null;
  metadata.notes = [metadata.notes, "IMF RGB → HDR10 playback; Dolby Vision dynamic metadata is retained only in the source package."].filter(Boolean).join("\n");
}

async function prepareVideoPrimary(parsed, metadata, { onFormat = () => {}, tools, requireSdr } = {}) {
  await mediaContext.getStore()?.reporter?.stage("probing");
  const paired = await identifyPairedSources(parsed, metadata);
  if (metadata.sourceKind !== "master_package") validateProcessingPolicy(metadata);
  const packageInfo =
    metadata.sourceKind === "master_package" || metadata.sourceKind === "hls_package"
      ? await moveMasterPackageFiles(parsed.files.masterPackage, metadata)
      : null;
  const imf = packageInfo?.imf;
  onFormat(sanitizeSourceFormat(imf?.sourceFormat));
  if (imf) applyImfDelivery(metadata);
  validateProcessingPolicy(metadata);
  const companionInput = await inspectCompanionSdr(parsed.files.sdrVideo, metadata, paired?.companion);
  const sourcePath = packageInfo
    ? packageInfo.sourcePath
    : await moveSourceFile(parsed.file, metadata);
  const dolbySidecar = imf ? {} : await parseDolbyProfileFiles(
    packageInfo?.sidecars || [],
    parsed.fields.dolbyXmlClipName || parsed.fields.dolby_xml_clip_name || ""
  );
  const hlsInspection =
    metadata.sourceKind === "hls_package"
      ? await inspectHlsPackage(packageInfo, metadata, dolbySidecar)
      : null;
  const rawProbe = hlsInspection?.probe ?? paired?.primary ?? await probeVideo(sourcePath, metadata.masterType);
  const audioProbe = imf?.audio ? (await probeMediaStreams(imf.audio.path)).find(stream => stream.codec_type === "audio") : null;
  const probe = imf ? applyImfColor(imf, rawProbe, audioProbe) : rawProbe;
  validateDolbyVisionUpload(metadata, probe, dolbySidecar);
  const sourceContract =
    hlsInspection?.contract ||
    buildColorContract(probe, metadata, dolbySidecar, {
      hlsVideoRange: expectedVideoRange(metadata)
    });
  const sourceErrors = validateColorContract(metadata, sourceContract, "source");
  if (sourceErrors.length) {
    throwColorContractError(sourceErrors);
  }

  // Pair order, IMF, gamut and audio streams are only authoritative after
  // probing. Reject a missing tool before generating even the first rendition.
  if (tools) {
    const features = supportedFeatures(WORKER_FEATURES, tools);
    const needsSdr = requireSdr && !companionInput && HDR_MASTER_TYPES.has(metadata.masterType);
    const needsAudio = ((!hlsInspection || needsSdr) && probe.audio_streams?.length) || companionInput?.probe.audio_streams?.length;
    if ((imf && !features.imf) || (metadata.masterType === "dolby_vision" && !features.dolbyVision) ||
        (needsSdr && !features.hdrToSdr) || (needsAudio && !tools.aac)) throw workerFailure("encoder");
    if (metadata.mode === "transcode") {
      const gpu = buildSdrTranscodeFilter(sourceContract).startsWith("libplacebo=");
      if (!tools.libx264 || (gpu ? !tools.libplacebo || !tools.vulkan : !tools.zscale)) throw workerFailure("encoder");
    }
  }
  const outputDir = await prepareOutputDir(metadata);
  const imfPlayback = imf ? await prepareImfPlayback(imf, metadata, probe, outputDir) : null;
  const hlsOutput = imfPlayback ? null :
    metadata.sourceKind === "hls_package"
      ? await prepareHlsPackageOutput(packageInfo, outputDir, hlsInspection.probes)
      : await generateHls(sourcePath, outputDir, metadata, probe);
  const finalized = imfPlayback?.finalized || await finalizeHlsOutput(
    hlsOutput,
    metadata,
    sourceContract,
    dolbySidecar,
    probe,
    hlsInspection ? { packageDir: packageInfo.packageDir, probes: hlsInspection.probes } : {}
  );
  return { packageInfo, imf, imfPlayback, hlsInspection, sourcePath, rawProbe, probe,
    sourceContract, dolbySidecar, finalized, companionInput };
}

// Only the dedicated worker runs these probes. Test a real tone-map filter:
// listing a compiled Vulkan backend alone says nothing about the installed driver.
async function workerCapabilities() {
  async function toolVersion(command) {
    try {
      const { stdout } = await runProcess(command, ["-version"], { timeoutMs: 5000 });
      // Build banners can contain private paths. Only advertise numeric releases.
      return /^(?:ffmpeg|ffprobe) version n?(\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)/.exec(stdout)?.[1] || "";
    } catch { return null; }
  }
  const [ffmpegVersion, ffprobeVersion] = await Promise.all([toolVersion(FFMPEG_PATH), toolVersion(FFPROBE_PATH)]);
  const ffmpeg = ffmpegVersion !== null, ffprobe = ffprobeVersion !== null;
  // An operator may have replaced FFmpeg before requesting another probe.
  videoSdrFiltersPromise = null;
  const filters = ffmpeg ? await availableVideoSdrFilters() : new Set();
  const codecs = {};
  if (ffmpeg) {
    for (const [option, names] of [["-encoders", ["libx264", "libx265", "aac"]], ["-decoders", ["hevc", "jpeg2000"]]]) {
      const { stdout } = await runProcess(FFMPEG_PATH, ["-hide_banner", option], { timeoutMs: 5000 });
      const available = new Set(Array.from(stdout.matchAll(/^\s*[VA][A-Z.]{5}\s+(\w+)\s/gm), match => match[1]));
      for (const name of names) codecs[name] = available.has(name);
    }
  }
  let vulkan = false, device = "", software = false;
  if (filters.has("libplacebo")) {
    try {
      const { stderr } = await runProcess(FFMPEG_PATH, ["-hide_banner", "-nostdin", "-v", "verbose", "-init_hw_device", "vulkan",
        "-f", "lavfi", "-i", "color=size=64x64", "-vf", "libplacebo=format=yuv420p,format=yuv420p",
        "-frames:v", "1", "-f", "null", "-"], { timeoutMs: 15000 });
      vulkan = true;
      device = (stderr.match(/(?:Device Name|Using device):\s*([^\r\n]+)/i)?.[1] || "").trim().slice(0, 160);
      software = /llvmpipe|lavapipe|swiftshader|software rasterizer/i.test(device) || /Device \d+ selected: [^\r\n]+\(cpu\)/i.test(stderr);
    } catch (error) { console.warn("[worker] Vulkan/libplacebo unavailable:", error.message.slice(0, 500)); }
  }
  let hlsTiming = null;
  if (ffmpeg && ffprobe && codecs.libx264) {
    const folder = await fsp.mkdtemp(path.join(os.tmpdir(), "worker-fmp4-"));
    try {
      // Cross a real four-second cut with a coarse source clock. Listing
      // setts or checking a version number cannot prove the packaged PTS.
      await mediaContext.run({ workerRoot: folder, signal: AbortSignal.timeout(10000) }, async () => {
        const source = path.join(folder, "clock.mp4");
        await runProcess(FFMPEG_PATH, ["-v", "error", "-nostdin", "-f", "lavfi", "-i",
          "testsrc2=size=96x64:rate=24:duration=4.25", "-c:v", "libx264", "-preset", "veryfast",
          "-g", "96", "-sc_threshold", "0", "-video_track_timescale", "600", source]);
        const probe = await probeVideo(source);
        hlsTiming = false;
        const result = await generateHls(source, folder, { masterType: "sdr", mode: "copy" }, probe);
        hlsTiming = (await inspectHlsMediaFiles(result.mediaPlaylistPath, folder)).segmentCount > 1;
      });
    } catch (error) {
      console.warn("[worker] fMP4 timing probe:", error.message.slice(0, 300));
    } finally { await fsp.rm(folder, { recursive: true, force: true }); }
  }
  return { ffmpeg, ffprobe, ffmpegVersion, ffprobeVersion, hlsTiming, ...codecs,
    vulkan, device, software, libplacebo: filters.has("libplacebo"), zscale: filters.has("zscale") };
}

function workerRendition(probe, sourceContract, finalized) {
  return {
    directory: path.dirname(finalized.playlistPath), probe, sourceContract,
    outputContract: finalized.outputContract, outputProbe: finalized.outputProbe,
    verification: finalized.verification
  };
}

async function verifyDirectRendition(source, probe, finalized, options = {}) {
  await mediaContext.getStore()?.reporter?.stage("checking_media");
  const report = { status: "passed", video: [], audio: [] };
  const signal = mediaContext.getStore()?.signal || AbortSignal.timeout(VIDEO_SDR_PROCESS_TIMEOUT_MS);
  async function compare(from, to, before, after, conversion, imf, alternate, variant) {
    const result = await withLocalHlsInput(from, input => withLocalHlsInput(to, target =>
      checkMediaContent({ ffmpeg: FFMPEG_PATH, threads: resourceLimits.ffmpegThreads, signal,
        source: input, output: target, before, after, conversion, audioOnly: alternate?.TYPE === "AUDIO",
        sourceTrack: alternate?.sourceTrack,
        audioSource: imf?.audio?.path, audioClip: imf?.audio })));
    const member = { alternate: alternate?.URI, uri: variant?.uri };
    if (result.video) report.video.push({ ...result.video, ...member });
    for (const track of result.audio) report.audio.push({ ...track, ...member });
    if (variant) variant.audioTracks = result.audio.length;
  }

  // A conversion has two distinct boundaries: controlled reference versus
  // the encoded MP4, then exact decoded MP4 frames versus the HLS stream.
  if (options.reference) {
    const ref = options.reference;
    await compare(ref.path, source, ref.probe, probe, ref.conversion, ref.imf);
  }
  const root = path.dirname(finalized.playlistPath);
  const variants = finalized.verification.hlsVariants;
  for (const [index, variant] of variants.entries()) {
    const output = localHlsPath(finalized.playlistPath, variant.uri, root);
    const input = options.packageDir ? localHlsPath(path.join(options.packageDir, "master.m3u8"), variant.uri, options.packageDir) : source;
    const before = options.probes?.get(input) ?? probe;
    const after = index ? await probeVideo(output) : finalized.outputProbe;
    const videoInput = finalized.audioPlaylists ? { ...before, audio_streams: [] } : before;
    await compare(input, output, videoInput, after, variant.conversion || options.transcode, null, null, variant);
  }
  // Generated alternate playlists contain one audio stream each. Match
  // each with its own source index and the main video presentation clock.
  for (const [sourceTrack, uri] of (finalized.audioPlaylists || []).entries()) {
    const target = localHlsPath(finalized.playlistPath, uri, root);
    const audio = (await probeMediaStreams(target)).filter(s => s.codec_type === "audio");
    await compare(source, target, { start_time: probe.start_time, audio_streams: [probe.audio_streams[sourceTrack]] },
      { start_time: finalized.outputProbe.start_time, audio_streams: audio },
      null, null, { TYPE: "AUDIO", URI: uri, sourceTrack });
  }
  if (options.packageDir) {
    // An external audio group is absent from the video playlist. Check each
    // referenced audio/video rendition once, even when variants share it.
    const text = await fsp.readFile(finalized.playlistPath, "utf8");
    const checked = new Set();
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("#EXT-X-MEDIA:")) continue;
      const member = parseHlsAttributeList(line.slice(13));
      if (!member.URI || !["AUDIO", "VIDEO"].includes(member.TYPE)) continue;
      const input = localHlsPath(path.join(options.packageDir, "master.m3u8"), member.URI, options.packageDir);
      const output = localHlsPath(finalized.playlistPath, member.URI, root);
      const key = member.TYPE + ":" + member.URI;
      if (checked.has(key)) continue;
      checked.add(key);
      if (member.TYPE === "AUDIO") {
        const before = (await probeMediaStreams(input)).filter(s => s.codec_type === "audio");
        const after = (await probeMediaStreams(output)).filter(s => s.codec_type === "audio");
        await compare(input, output, { audio_streams: before }, { audio_streams: after }, null, null, member);
      } else await compare(input, output, await probeVideo(input), await probeVideo(output), null, null, member);
    }
  }
  finalized.verification.content = report;
}

async function computeVideoJob(job, tools) {
  const files = { videos: [], masterPackage: [] };
  for (const file of job.files) {
    file.filename = file.field === "masterPackage" ? file.originalName : safeFileName(file.originalName);
    if (file.field === "video") files.videos.push(file);
    else if (file.field === "masterPackage") files.masterPackage.push(file);
    else files.sdrVideo = file;
  }
  // The remote peer never names a destination directory or submits FFmpeg arguments.
  const parsed = { fields: job.fields, files, file: files.videos[0] };
  const metadata = normalizeUpload({ ...job.fields, title: "Worker", slug: job.id });
  // Use the same private subtree for the encoder's files and the local HLS
  // path guard. Durable relay originals live above this disposable directory.
  if (job.durable) metadata.slug = job.id + "/work";
  metadata.storageTargetId = "local";
  const main = await prepareVideoPrimary(parsed, metadata, { tools, requireSdr: job.direct && job.generateSdr });
  const primary = {
    ...workerRendition(main.probe, main.sourceContract, main.finalized),
    type: metadata.masterType, videoIndex: files.videos.indexOf(parsed.file),
    rawProbe: main.imf ? main.rawProbe : undefined, imfProbe: main.imfPlayback?.probe, dolbySidecar: main.dolbySidecar
  };
  let secondary;
  try {
    if (main.companionInput) {
      const input = main.companionInput;
      const output = await prepareCompanion(input);
      secondary = { ...workerRendition(input.probe, input.contract, output.finalized), kind: "companion" };
    } else if (job.generateSdr && HDR_MASTER_TYPES.has(metadata.masterType)) {
      const input = main.imfPlayback?.playbackPath || main.hlsInspection?.playlistPath || main.sourcePath;
      const sdr = await prepareSdrRendition(metadata, input,
        main.imfPlayback?.probe || main.probe, main.imfPlayback?.contract || main.sourceContract, null);
      secondary = { ...workerRendition(sdr.sdrProbe, sdr.sdrContract, sdr.finalized), kind: "derivative" };
    }
  } catch (error) {
    if (job.direct) throw error;
    // Preserve the established partial-success contract for independently failing SDR work.
    console.error(`[worker] ${job.id} SDR: ${error.message.slice(0, 1500)}`);
    secondary = { kind: main.companionInput ? "companion" : "derivative", failed: true };
  }
  return { primary, secondary };
}

// All output bytes land in private staging first. Recheck the contract and
// every local playlist reference before promoting them into a fresh version.
async function importWorkerRendition(folder, part, metadata, pendingImports, imf) {
  const { probe, sourceContract, outputContract, outputProbe, verification } = part;
  const master = path.join(folder, "master.m3u8");
  if (!probe || !sourceContract || !outputContract || !outputProbe || verification?.status !== "ready" ||
      !Array.isArray(verification.errors) || verification.errors.length ||
      verification.playlistSha256 !== await sha256File(master)) {
    throw httpError(502, "节点未返回完整的媒体校验结果。");
  }
  const errors = [
    ...validateColorContract(metadata, sourceContract, "source"),
    ...validateColorContract(metadata, outputContract, "output")
  ];
  let convertedContract;
  if (imf) {
    // The CPL describes the intermediate MP4. HLS demuxers do not always
    // expose per-track duration, so validate timing before comparing the remux.
    if (!part.imfProbe) throw httpError(502, "节点未返回 IMF 转换检查结果。");
    convertedContract = buildColorContract(part.imfProbe, metadata);
    errors.push(...validateImfOutput(imf, part.imfProbe, convertedContract),
      ...compareHdrMetadata(sourceContract, convertedContract), ...compareColorContracts(convertedContract, outputContract));
  } else if (metadata.mode === "transcode") errors.push(...validateSdrDerivative(outputContract, sourceContract, probe));
  else errors.push(...compareColorContracts(sourceContract, outputContract));
  if (errors.length) throwColorContractError(errors);

  for (const filename of await fsp.readdir(folder, { recursive: true })) {
    if (!/\.m3u8$/i.test(filename)) continue;
    const playlist = path.join(folder, filename);
    const text = await fsp.readFile(playlist, "utf8");
    if (!text.startsWith("#EXTM3U")) throw httpError(502, "节点返回了无效的 HLS 播放列表。");
    for (const line of text.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
      const uris = line.startsWith("#") ? [...line.matchAll(/URI="([^"]+)"/g)].map(match => match[1]) : [line];
      for (const uri of uris) {
        const target = localHlsPath(playlist, uri, folder);
        if (!(await fsp.stat(target)).isFile()) throw httpError(502, "节点返回的 HLS 引用不完整。");
      }
    }
  }
  const masterText = await fsp.readFile(master, "utf8");
  const variants = parseStreamInfoVariants(masterText);
  if (!variants.length) throw httpError(502, "节点未返回可播放的 HLS 版本。");
  const inputProbe = part.imfProbe || probe;
  if (metadata.mode === "copy") checkCopiedDisplay(inputProbe, outputProbe);
  // A relay has no direct delivery envelope. Require equivalent frame and
  // audio evidence before admitting any rendition to the publication tree.
  verifyReport(part, metadata.mode === "transcode");
  const report = verification.content;
  const members = masterText.split(/\r?\n/).map(line => line.trim())
    .filter(line => line.startsWith("#EXT-X-MEDIA:")).map(line => parseHlsAttributeList(line.slice(13)));
  if (metadata.sourceKind !== "hls_package" || part.kind === "derivative") {
    const group = variants[0].attributes.AUDIO;
    const external = members.filter(m => group && m.TYPE === "AUDIO" && m["GROUP-ID"] === group && m.URI);
    if ((inputProbe.audio_streams?.length || 0) !== (outputProbe.audio_streams?.length || 0) + external.length ||
        new Set(external.map(member => member.URI)).size !== external.length ||
        external.some((member, index) => !report.audio.some(item => item.alternate === member.URI && item.track === index))) {
      throw httpError(502, "节点回传的音轨与原片不一致，请检查节点版本和音轨配置。");
    }
  }
  if (variants.length !== verification.hlsVariants.length) throw httpError(502, "播放列表与节点校验版本数不符。");
  for (const member of members) {
    if (!member.URI || !["AUDIO", "VIDEO"].includes(member.TYPE)) continue;
    const tracks = member.TYPE === "AUDIO" ? report.audio : report.video;
    if (!tracks.some(check => check.alternate === member.URI)) throw httpError(502, "缺少外部音视频轨道的校验记录。");
  }
  for (const [index, variant] of variants.entries()) {
    const media = await inspectHlsMediaFiles(localHlsPath(master, variant.uri, folder), folder);
    const checked = verification.hlsVariants?.[index];
    if (checked?.uri !== variant.uri || checked.segmentCount !== media.segmentCount) {
      throw httpError(502, "播放列表路径或分片数量与节点校验报告不符。");
    }
  }

  const outputDir = await prepareOutputDir(metadata);
  pendingImports.push(outputDir);
  // Reuse the cross-volume move path for NAS. Renames avoid a second full
  // copy of the renditions when the private spool shares the media volume.
  for (const file of await fsp.readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const source = path.join(file.parentPath, file.name);
    const target = path.join(outputDir, path.relative(folder, source));
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await moveUploadFile(source, target);
  }
  const playlistPath = path.join(outputDir, "master.m3u8");
  verification.playlistUrl = mediaUrlFromPath(playlistPath);
  await writeVerificationReport(outputDir, { verification, sourceContract, convertedContract, outputContract });
  return { playlistPath, outputContract, outputProbe, verification, convertedContract };
}

async function receiveWorkerVideo(id, parsed, metadata, { generateSdr, checkpoint, pendingImports, onFormat }) {
  const videos = parsed.files.videos || (parsed.file ? [parsed.file] : []);
  const files = [...videos, ...(parsed.files.masterPackage || [])];
  if (parsed.files.sdrVideo) files.push(parsed.files.sdrVideo);
  // Relay inputs are already on disk. Direct inputs are inspected only after
  // the archive has been matched to the browser's confirmed chunk roots.
  let sourceImf = parsed.direct || metadata.sourceKind === "embedded" ? null : await inspectUploadedPackage(parsed.files.masterPackage, metadata);
  onFormat(sanitizeSourceFormat(sourceImf?.sourceFormat));
  const folder = await fsp.mkdtemp(path.join(parsed.tempDir, "returned-"));
  const { primary, secondary } = await videoWorkers.process(id, {
    files: parsed.direct?.originals ?? files, direct: parsed.direct, metadata, folder, checkpoint, generateSdr,
    messages: parsed.messages, reporter: parsed.reporter,
    signal: mediaContext.getStore()?.signal,
    clip: parsed.fields.dolbyXmlClipName || parsed.fields.dolby_xml_clip_name
  });
  if (parsed.direct && metadata.sourceKind !== "embedded") {
    sourceImf = await inspectUploadedPackage(parsed.files.masterPackage, metadata);
    onFormat(sanitizeSourceFormat(sourceImf?.sourceFormat));
  }
  if (!primary || !MASTER_TYPES.has(primary.type)) throw httpError(502, "节点返回的母版类型无效。");
  if (videos.length === 2) {
    if (![0, 1].includes(primary.videoIndex) || !HDR_MASTER_TYPES.has(primary.type)) throw httpError(502, "节点未识别配对视频。");
    assignPairedSources(parsed, metadata, primary.videoIndex, primary.type);
  }

  // The share can disappear during a long remote encode. Check again before
  // any mkdir could accidentally recreate its subdirectory on the system disk.
  if (metadata.storageTargetId === "nas") await videoStorage.checkNas();
  // Archive only verified originals under primary-selected paths. The worker
  // has no control over the project, storage destination or publication.
  const packageInfo = metadata.sourceKind === "embedded" ? null
    : await moveMasterPackageFiles(parsed.files.masterPackage, metadata, { sourceImf, pendingImports });
  const imf = packageInfo?.imf;
  if (imf) applyImfDelivery(metadata);
  if (primary.type !== metadata.masterType) throw httpError(502, "节点返回的母版类型与上传不符。");
  validateProcessingPolicy(metadata);
  const expectsDerivative = generateSdr && !parsed.files.sdrVideo && HDR_MASTER_TYPES.has(metadata.masterType);
  if ((parsed.files.sdrVideo && secondary?.kind !== "companion") ||
      (expectsDerivative && secondary?.kind !== "derivative") || (!parsed.files.sdrVideo && !expectsDerivative && secondary)) {
    throw httpError(502, "节点返回的 SDR 版本与任务不符。");
  }
  const finalized = await importWorkerRendition(path.join(folder, "primary"), primary, metadata, pendingImports, imf);
  const sourcePath = packageInfo ? packageInfo.sourcePath : await moveSourceFile(parsed.file, metadata, pendingImports);
  const imfPlayback = imf ? { probe: primary.imfProbe, contract: finalized.convertedContract } : null;
  let companionInput, remoteSdr;
  if (secondary) {
    const error = `节点未能生成 SDR 版本，请检查处理服务器的 FFmpeg 和 Vulkan 配置。`;
    if (secondary.kind === "companion") {
      if (secondary.failed) companionInput = { error };
      else {
        const info = companionMetadata(metadata);
        const converted = await importWorkerRendition(path.join(folder, "secondary"), secondary, info, pendingImports);
        companionInput = { metadata: info, probe: secondary.probe, contract: secondary.sourceContract,
          prepared: { sourcePath: await moveSourceFile(parsed.files.sdrVideo, info, pendingImports), finalized: converted } };
      }
    } else if (secondary.failed) remoteSdr = { error };
    else {
      const errors = validateSdrDerivative(secondary.sourceContract, imfPlayback?.contract || primary.sourceContract,
        imfPlayback?.probe || primary.probe);
      if (errors.length) throwColorContractError(errors);
      const conversion = secondary.verification?.conversion;
      if (conversion?.engine !== "libplacebo") throw httpError(502, "节点未提供 SDR 转换记录。");
      const info = derivativeMetadata(metadata, conversion, null);
      const converted = await importWorkerRendition(path.join(folder, "secondary"), secondary, { ...info, mode: "copy" }, pendingImports);
      const sdrPath = path.join(path.dirname(converted.playlistPath), "sdr.mp4");
      if (!(await fsp.stat(sdrPath)).isFile()) throw httpError(502, "缺少 SDR 文件。");
      remoteSdr = { sdrPath, sdrProbe: secondary.probe, sdrContract: secondary.sourceContract, finalized: converted };
    }
  }
  return { packageInfo, imf, imfPlayback, sourcePath, probe: primary.probe, rawProbe: primary.rawProbe,
    sourceContract: primary.sourceContract, dolbySidecar: primary.dolbySidecar, finalized, companionInput, remoteSdr };
}

async function prepareVideoPublication(parsed, metadata, project, processor, context) {
  const prepared = processor === "local"
    ? await prepareVideoPrimary(parsed, metadata, { onFormat: context.onFormat })
    : await receiveWorkerVideo(processor, parsed, metadata, { ...context, generateSdr: !project });
  const { packageInfo, imf, imfPlayback, hlsInspection, sourcePath, rawProbe, probe,
    sourceContract, dolbySidecar, finalized, companionInput, remoteSdr } = prepared;
  // A resumed local pair recreates its working links under the current spool.
  // The original input ordinal survives a directory move and reversed HDR/SDR order.
  const videoIndex = companionInput?.file ? parsed.files.videos?.indexOf(companionInput.file) : undefined;
  return {
    metadata, projectId: project?.id ?? null, sourcePath, probe, sourceContract, dolbySidecar, finalized, remoteSdr,
    companionInput: companionInput && { ...companionInput, file: undefined, videoIndex },
    sourceHash: imf ? await hashImfPackage(packageInfo.files) : undefined,
    sourceProbe: imf ? { ...probe, rawProbe } : undefined,
    sdrSource: imfPlayback?.playbackPath || hlsInspection?.playlistPath,
    sdrProbe: imfPlayback?.probe, sdrContract: imfPlayback?.contract,
    archiveDir: packageInfo?.packageDir,
    masterPackage: packageInfo ? { fileCount: packageInfo.files.length,
      sourceFile: path.relative(packageInfo.packageDir, packageInfo.sourcePath).split(path.sep).join("/"),
      sidecarCount: packageInfo.sidecars.length } : null
  };
}

async function handleUploadNow(req, res, { parsedInput, background = false, checkpoint = async () => {} } = {}) {
  let parsed = null;
  let releaseProcessingSlot;
  let uploadSourceFormat = null;
  const onFormat = format => { uploadSourceFormat = format; };
  const pendingImports = [];
  const publications = [];
  const onPublished = publication => { if (publication) publications.push(publication); };

  try {
    if (!background) requireUploadAuth(req);
    parsed = parsedInput || await parseMultipart(req);
    if (background) {
      // Match the legacy parser's normalized disk names while retaining original package references.
      for (const file of [...(parsed.files.videos || []), ...(parsed.files.masterPackage || []),
        parsed.files.sdrVideo, parsed.files.cover].filter(Boolean)) {
        file.filename = file.field === "masterPackage" ? file.originalName : safeFileName(file.originalName);
      }
    }
    if (background && parsed.files.cover) {
      validateArticleImageMetadata({ filename: parsed.files.cover.originalName, mimeType: parsed.files.cover.mimeType });
      await assertArticleImageContents(parsed.files.cover);
    }
    // Low-resource admission already owns the shared slot.
    if (!resourceLimits.enabled && !background) releaseProcessingSlot = await videoProcessingSlots.acquire();
    // A caller that left while queued must not start a costly conversion.
    if (!background && res.destroyed) return;
    const { metadata: requested, project: existingProject } = await resolveVideoUploadProject(parsed.fields);
    if (requested.replaceMasterId && (parsed.files.sdrVideo || parsed.files.videos?.length > 1)) {
      throw httpError(400, "一次只能替换一个播放版本。");
    }
    requested.storageTargetId = videoStorage.target(parsed.fields.storageTargetId);
    if (requested.storageTargetId === "nas") await videoStorage.checkNas();
    const processor = parsed.fields.processingServerId || "local";
    const staged = parsed.prepared || await prepareVideoPublication(parsed, requested, existingProject, processor,
      { checkpoint, pendingImports, onFormat });
    if (staged.projectId !== (existingProject?.id ?? null)) {
      throw httpError(409, "作品已发生变化，请核对目标后重新提交。");
    }
    const { metadata, sourcePath, probe, sourceContract, finalized, remoteSdr } = staged;
    if (background && metadata.storageTargetId === "oss") {
      // Persist the verified files and their immutable OSS keys before the
      // first PUT. A retry or restart can finish a partial transfer in place.
      await checkpoint("storing", staged);
      pendingImports.length = 0;
    }
    const publication = metadata.storageTargetId === "oss"
      ? await videoStorage.publish({ sourcePath, playlistPath: finalized.playlistPath, archiveDir: staged.archiveDir })
      : null;
    let publishing = false;
    async function beforeWrite() {
      if (publishing) return;
      // Reads and OSS transfers can be replayed. The first CMS mutation
      // (including a cover, new parent or quarantine) may commit without a reply.
      await checkpoint("publishing");
      publishing = true;
      pendingImports.length = 0;
    }
    const records = await createOrUpdateDirectusRecords(
      metadata, sourcePath, finalized.playlistPath, probe, parsed.files, staged.dolbySidecar, {
        project: existingProject || undefined, beforeWrite, publication, sourceHash: staged.sourceHash, sourceContract,
        outputContract: finalized.outputContract, sourceProbe: staged.sourceProbe || probe,
        outputProbe: finalized.outputProbe, verification: finalized.verification
      }
    );
    onPublished(records.publication);

    const response = {
      status: "ok",
      project: records.project,
      master: records.master,
      masters: [records.master],
      storage: metadata.storageTargetId,
      processingServerId: processor,
      companionSdr: null,
      sdrDerivative: null,
      sourceKind: metadata.sourceKind,
      masterPackage: staged.masterPackage,
      sourceUrl: mediaUrlFromPath(sourcePath),
      hlsUrl: mediaUrlFromPath(finalized.playlistPath),
      probe,
      colorContract: finalized.outputContract,
      sourceFormat: records.master.source_format,
      verification: finalized.verification,
      derivativeOf: metadata.isDerivative ? metadata.derivedFromMasterId : null
    };
    // The primary publication already owns these OSS objects. A restart
    // during secondary registration must not lose its cleanup receipt.
    await checkpoint("derivatives", response, publications.length ? publications.slice() : undefined);

    const companionInput = staged.companionInput && { ...staged.companionInput,
      file: parsed.files.videos?.[staged.companionInput.videoIndex] || parsed.files.sdrVideo };
    let companionSdr = null;
    if (companionInput) {
      try {
        companionSdr = await saveCompanionSdr(companionInput, records.project, onPublished);
      } catch (error) {
        // The HDR is already saved. Report partial success; never generate over a supplied SDR.
        companionSdr = { status: "failed", error: error.message.slice(0, 2000) };
      }
    }
    let sdrDerivative = null;
    if (!existingProject && !companionInput && HDR_MASTER_TYPES.has(metadata.masterType)) {
      try {
        sdrDerivative = await createDolbySdrMaster(
          metadata, staged.sdrSource || sourcePath, staged.sdrProbe || probe, staged.sdrContract || sourceContract,
          records, onPublished, remoteSdr
        );
        if (sdrDerivative.master.is_default) records.master.is_default = false;
      } catch (error) {
        sdrDerivative = {
          status: "failed",
          error: error.message.slice(0, 2000),
          verificationErrors: error.verificationErrors || null
        };
      }
    }

    response.companionSdr = companionSdr;
    response.sdrDerivative = sdrDerivative;
    response.masters.push(...(companionSdr?.status === "ready" ? [companionSdr.master] : []),
      ...(sdrDerivative?.status === "ready" ? [sdrDerivative.master] : []));
    if (metadata.storageTargetId !== "local") {
      response.sourcesRetained = companionSdr?.status === "failed" || sdrDerivative?.status === "failed";
    }
    if (metadata.storageTargetId === "oss") {
      response.localCleanupPending = true;
      // One atomic session write saves both the publication result and its cleanup work.
      await checkpoint("stored", response, publications);
      if (!background) {
        try { response.localCleanupPending = await videoStorage.complete(publications); }
        catch (error) {
          response.localCleanupWarning = "Video was published. Local cleanup could not be confirmed; see the API log.";
          console.error(`[video-oss] Could not queue local cleanup: ${error.message}`);
        }
      }
    }
    if (!background) sendJson(res, 201, response);
    return response;
  } catch (error) {
    for (const target of pendingImports) {
      try { await fsp.rm(target, { recursive: true, force: true, maxRetries: 3 }); }
      catch (cleanupError) { console.error("[video-worker] Import rollback failed:", cleanupError.message); }
    }
    const payload = {
      status: "error",
      error: error.message,
      ...(error.workerIssue && { workerIssue: error.workerIssue }),
      sourceFormat: sanitizeSourceFormat(error.sourceFormat) || uploadSourceFormat,
      verificationErrors: error.verificationErrors || null
    };
    if (background) { error.uploadResult = payload; throw error; }
    sendJson(res, error.statusCode || 500, payload);
  } finally {
    releaseProcessingSlot?.();
    if (parsed?.tempDir) {
      await fsp.rm(parsed.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

const getMediaHealth = createCachedProbe(() => Promise.all([
    commandAvailable(FFMPEG_PATH),
    commandAvailable(FFPROBE_PATH)
  ]));

async function handleHealth(res, detailed = false) {
  // Public health checks do not disclose storage paths, credentials or topology.
  res.setHeader?.("Cache-Control", "no-store");
  if (!detailed) { sendJson(res, 200, { status: "ok" }); return; }
  const [ffmpegAvailable, ffprobeAvailable] = await getMediaHealth();

  sendJson(res, 200, {
    status: "ok",
    resources: {
      ...resourceLimits,
      maintenance: maintenanceMode,
      activeWrites: activeWriteRequests,
      filmControllers: filmScanJobControllers.size,
      queue: mediaProcessingSlots.snapshot(),
      videoQueue: videoProcessingSlots.snapshot(),
      videoUploads: videoUploads.snapshot(),
      contentArchive: await contentArchive.status(),
      filmQueue: { active: activeFilmScanJobId !== null, pending: filmScanQueue.length }
    },
    mediaRoot: MEDIA_ROOT,
    directusUrl: DIRECTUS_URL,
    uploadAuthRequired: Boolean(UPLOAD_API_TOKEN),
    articlePublishingEnabled: Boolean(ARTICLE_API_TOKEN),
    articleLimits: {
      requestBytes: MAX_ARTICLE_UPLOAD_BYTES,
      imageBytes: MAX_ARTICLE_IMAGE_BYTES,
      markdownBytes: MAX_ARTICLE_MARKDOWN_BYTES,
      inlineImages: MAX_ARTICLE_IMAGES
    },
    albumPublishingEnabled: Boolean(UPLOAD_API_TOKEN),
    albumLimits: {
      requestBytes: null, // No aggregate byte cap; file and photo limits still apply.
      imageBytes: MAX_ALBUM_IMAGE_BYTES,
      photosPerBatch: MAX_ALBUM_PHOTOS,
      assetPresets: [...ASSET_PRESETS]
    },
    filmScan: {
      enabled: true,
      sourceBytes: MAX_FILM_SCAN_SOURCE_BYTES,
      jobBytes: MAX_FILM_SCAN_JOB_BYTES,
      sourcesPerJob: MAX_FILM_SCAN_SOURCES,
      maxPixels: resourceLimits.maxPixels,
      queueConcurrency: 1,
      formats: ["fff", "3f", "tiff", "jpeg"],
      experimentalScanners: [
        "hasselblad-x5",
        "fujifilm-sp3000",
        "noritsu-hs1800"
      ]
    },
    ffmpeg: {
      path: FFMPEG_PATH,
      available: ffmpegAvailable
    },
    ffprobe: {
      path: FFPROBE_PATH,
      available: ffprobeAvailable
    }
  });
}

// Count handler completion, not response/socket close: writes and rollback can
// continue after the client disconnects or after a 202 response has been sent.
async function dispatchRequest(req, res) {
  let tracked = false;
  try {
    // Bound idle body reads independently from the much longer total upload deadline.
    req.setTimeout(120_000, () => req.destroy());
    req.once("end", () => req.setTimeout(0));
    const pathname = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`).pathname;
    tracked = !["GET", "HEAD", "OPTIONS"].includes(req.method) && pathname !== "/maintenance";
    if (tracked) activeWriteRequests++;
    await handleRequest(req, res);
  } catch (error) {
    sendJson(res, error.statusCode || 500, { status: "error", error: error.message });
  } finally {
    if (tracked) activeWriteRequests--;
  }
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);

  if (url.pathname === "/author/tasks") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET") throw httpError(405, "不支持此请求方法。");
    authorSessions.requireReadSession(req);
    const token = await directusLogin();
    const params = new URLSearchParams({ fields: "id,status,progress,film_stock", sort: "-created_at,-id", limit: "16" });
    const response = await directusRequest(`/items/film_scan_jobs?${params}`, token);
    const films = (response.data || []).map(job => ({ id: `film:${job.id}`, kind: "film",
      label: job.film_stock || "胶片扫描", state: job.status,
      progress: Math.min(100, Math.max(0, Number(job.progress) || 0)) }));
    sendJson(res, 200, { tasks: [...videoUploads.taskSummaries(), ...films] });
    return;
  }

  // Authentication stays available during maintenance; these responses, including
  // failures, carry private session state and must never enter a shared cache.
  if (url.pathname === "/author/session") {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET") {
      const status = authorSessions.status(req, res);
      sendJson(res, 200, status.author ? { ...status, article: ARTICLE_USES_UPLOAD_TOKEN } : status);
    }
    else if (req.method === "DELETE") sendJson(res, 200, authorSessions.signOut(req, res, url.searchParams.get("forget") === "1"));
    else if (req.method === "POST") {
      authorSessions.requireOrigin(req);
      if (String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        throw httpError(415, "请使用 JSON 提交登录令牌。");
      }
      const payload = await readJsonBody(req, 4096).catch(error => {
        if (error.statusCode === 400) throw httpError(400, "登录请求必须是有效的 JSON。");
        if (error.statusCode === 413) throw httpError(413, "登录请求不能超过 4 KiB。");
        throw error;
      });
      sendJson(res, 200, { ...authorSessions.signIn(req, res, payload), article: ARTICLE_USES_UPLOAD_TOKEN });
    } else { res.setHeader("Allow", "GET, POST, DELETE"); throw httpError(405, "不支持此请求方法。"); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/maintenance") {
    try {
      requireUploadAuth(req, false);
      const body = await readJsonBody(req, 1024);
      if (typeof body.enabled !== "boolean") throw httpError(400, "enabled must be a boolean.");
      maintenanceMode = body.enabled;
      if (!maintenanceMode) { void drainFilmScanQueue(); void videoUploads.drain(); }
      sendJson(res, 200, { status: "ok", enabled: maintenanceMode });
    } catch (error) { sendJson(res, error.statusCode || 500, { status: "error", error: error.message }); }
    return;
  }

  if (maintenanceMode && !["GET", "HEAD"].includes(req.method) && !url.pathname.endsWith("/cancel")) {
    sendJson(res, 503, { status: "error", error: "Server is in maintenance mode. Please retry later." });
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    // A normal health response only proves liveness. After rotating credentials
    // Manager must verify both scopes separately, including explicit vs shared
    // article access when the two configured strings happen to be identical.
    if (req.headers["x-verify-publishing"]) {
      res.setHeader("Cache-Control", "private, no-store");
      const mode = ARTICLE_USES_UPLOAD_TOKEN ? "shared" : "separate";
      const uploadMatches = UPLOAD_API_TOKEN
        ? tokenMatches(req.headers["x-upload-token"], UPLOAD_API_TOKEN) : !req.headers["x-upload-token"];
      const articleMatches = ARTICLE_API_TOKEN
        ? tokenMatches(req.headers["x-article-token"], ARTICLE_API_TOKEN) : !req.headers["x-article-token"];
      if (!(UPLOAD_API_TOKEN || ARTICLE_API_TOKEN) || !uploadMatches || !articleMatches
        || req.headers["x-verify-publishing"] !== mode) {
        throw httpError(401, "Publishing configuration could not be confirmed.");
      }
      sendJson(res, 200, { publishingVerified: true });
      return;
    }
    const detailed = assetAccess(req).media;
    await handleHealth(res, detailed);
    return;
  }

  if (["GET", "HEAD"].includes(req.method) && url.pathname.startsWith("/media/")) {
    await handleMedia(req, url.pathname, res);
    return;
  }

  if (["GET", "HEAD"].includes(req.method) && url.pathname.startsWith("/assets/")) {
    await handleAsset(req, url, res);
    return;
  }

  if (url.pathname === "/home-curation") {
    res.setHeader("Cache-Control", "private, no-store");
    requireUploadAuth(req);
    try {
      if (req.method === "GET") {
        const data = url.searchParams.has("section")
          ? await homePortfolio.candidates(url.searchParams)
          : await homePortfolio.editor();
        if (data.revision) res.setHeader("ETag", data.revision);
        sendJson(res, 200, data);
      } else if (req.method === "PATCH") {
        const data = await homePortfolio.saveCuration(await readJsonBody(req, 24 * 1024), req.headers["if-match"]);
        res.setHeader("ETag", data.revision);
        sendJson(res, 200, data);
      } else throw httpError(405, "不支持此请求方法。");
    } catch (error) { throw cmsAccessError(error); }
    return;
  }

  if (url.pathname === "/home-portfolio" || url.pathname === "/home-portfolio/settings") {
    res.setHeader("Cache-Control", "no-store");
    const manage = url.pathname.endsWith("/settings");
    if (manage) requireUploadAuth(req);
    if (req.method === "GET" && !manage) {
      // Visitors get a plain notice; the CMS route and its error stay in the server log.
      let feed;
      try { feed = await homePortfolio.read(false, null, url.searchParams.get("gallery") === "1"); }
      catch (error) {
        console.error(`[home-portfolio] ${error.message}`);
        throw httpError(503, "作品暂时无法加载。");
      }
      sendJson(res, 200, feed);
    } else if (req.method === "GET") {
      try { sendJson(res, 200, await homePortfolio.read(true, url.searchParams.get("album"))); }
      catch (error) { throw cmsAccessError(error); }
    } else if (manage && req.method === "PATCH") {
      try { sendJson(res, 200, await homePortfolio.save(await readJsonBody(req, 256 * 1024))); }
      catch (error) { throw cmsAccessError(error); }
    } else throw httpError(405, "不支持此请求方法。");
    return;
  }

  const orderRoute = url.pathname.match(/^\/content-order\/(videos|posts|albums|projects)$/);
  if (orderRoute) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "PATCH") throw httpError(405, "不支持此请求方法。");
    // Ordering arranges a list; it publishes nothing, so articles need no article token.
    requireUploadAuth(req);
    const body = await readJsonBody(req, 16 * 1024);
    sendJson(res, 200, await contentOrder.save(orderRoute[1], body?.ids));
    return;
  }

  if (url.pathname === "/external-projects" || url.pathname.startsWith("/external-projects/")) {
    res.setHeader("Cache-Control", "no-store");
    if (url.pathname === "/external-projects/layout") {
      if (req.method === "GET") {
        sendJson(res, 200, await externalProjects.getLayout());
        return;
      }
      requireUploadAuth(req);
      if (req.method !== "PATCH") throw httpError(405, "不支持此请求方法。");
      sendJson(res, 200, await externalProjects.saveLayout(await readJsonBody(req, 1024)));
      return;
    }
    const managed = url.pathname === "/external-projects/manage";
    if (req.method === "GET" && (managed || url.pathname === "/external-projects")) {
      if (managed) requireUploadAuth(req);
      sendJson(res, 200, await externalProjects.list({ page: Number(url.searchParams.get("page") || 1), managed }));
      return;
    }
    requireUploadAuth(req);
    const match = url.pathname.match(/^\/external-projects(?:\/([1-9]\d*))?$/);
    if (!match) throw httpError(404, "网站接口不存在。");
    const id = match[1] ? Number(match[1]) : null;
    if (id !== null && req.method === "DELETE") {
      sendJson(res, 200, await externalProjects.remove(id));
      return;
    }
    if ((id === null && req.method !== "POST") || (id !== null && req.method !== "PATCH")) throw httpError(405, "不支持此请求方法。");
    let parsed;
    try {
      const multipart = String(req.headers["content-type"] || "").startsWith("multipart/form-data");
      parsed = multipart ? await parseArticleMultipart(req, EXTERNAL_PROJECT_FIELDS) : null;
      if (parsed?.files.inlineImages.length) throw httpError(400, "网站仅接受一张封面图片。");
      const body = parsed ? parsed.fields : await readJsonBody(req, 16 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "网站信息必须为对象。");
      const { removeCover = false, ...input } = body;
      const project = await externalProjects.save(id, input, { cover: parsed?.files.cover, removeCover });
      sendJson(res, id === null ? 201 : 200, { project });
    } finally {
      if (parsed) await fsp.rm(parsed.tempDir, { recursive: true, force: true });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/uploads/video-links") {
    await registerVideoLink(req, res);
    return;
  }

  if (req.method === "GET" && url.pathname === "/uploads/video-targets") {
    requireUploadAuth(req);
    res.setHeader("Cache-Control", "no-store");
    const workers = videoWorkers.list();
    sendJson(res, 200, { targets: videoStorage.targets, maxCoverBytes: MAX_ARTICLE_IMAGE_BYTES,
      ...(workers.configured || workers.servers.length ? { workers } : {}) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/uploads/video-workers/monitor") {
    requireUploadAuth(req, false);
    res.setHeader("Cache-Control", "private, no-store");
    sendJson(res, 200, videoUploads.monitor());
    return;
  }

  if (url.pathname === "/uploads/video-workers" || url.pathname.startsWith("/uploads/video-workers/")) {
    const action = url.pathname.slice("/uploads/video-workers/".length);
    requireUploadAuth(req, action !== "connections" && action !== "connect");
    res.setHeader("Cache-Control", "private, no-store");
    const input = ["POST", "PUT"].includes(req.method) ? await readJsonBody(req, 4096) : null;
    if (input?.token && (tokenMatches(input.token, UPLOAD_API_TOKEN) || tokenMatches(input.token, ARTICLE_API_TOKEN))) {
      throw httpError(400, "请使用独立的节点令牌，不能使用博客上传令牌。");
    }
    const result = await videoWorkers.manage(req.method, action, input, videoUploads.workerInUse);
    sendJson(res, 200, result);
    // A successful re-pair or manual check can wake a waiting upload
    // immediately. The normal queue still owns admission and project locks.
    if (!input?.diagnose && result.capabilities && !result.capabilities.busy) void videoUploads.drain();
    return;
  }

  if (url.pathname.startsWith("/uploads/video-sessions/")) {
    requireUploadAuth(req);
    res.setHeader("Cache-Control", "no-store");
    const match = url.pathname.match(/^\/uploads\/video-sessions\/([^/]+)(?:\/(events|direct|complete|cancel|retry-processing|review-delivery|files\/(\d+)))?$/);
    if (!match) throw httpError(404, "Upload route not found.");
    const [, id, action, fileIndex] = match;
    if (req.method === "PUT" && !action) {
      const body = await readJsonBody(req, 1024 * 1024);
      // Reject malformed project metadata before receiving large file bodies.
      if (!body.fields?.projectId) normalizeUpload(body.fields || {});
      // Pin the server default in the durable manifest too, including for older clients.
      body.fields.storageTargetId = videoStorage.target(body.fields.storageTargetId);
      if (body.fields.storageTargetId === "nas") await videoStorage.checkNas();
      const processorId = body.fields.processingServerId ?? videoUploads.previousProcessor(id);
      const automatic = processorId === "auto";
      const worker = automatic ? null : videoWorkers.resolve(processorId);
      // Pin the actual worker, not its mutable display name or the current default.
      if (automatic) body.fields.processingServerId = "auto";
      else if (worker) body.fields.processingServerId = worker.id;
      sendJson(res, 201, await videoUploads.create(id, body, async manifest => {
        // A bookmarked editor may refer to a deleted project or retired master.
        // Recheck again at publication since a large transfer can take hours.
        if (manifest.fields.projectId || manifest.fields.replaceMasterId) {
          await resolveVideoUploadProject(manifest.fields).catch(error => {
            // A retired target is a definite refusal of this new manifest.
            // Reserve 409 for concurrent session operations the browser can retry.
            if (error.statusCode === 409 && !error.directusHttpStatus) throw httpError(422, error.message);
            throw cmsAccessError(error);
          });
          if (manifest.fields.replaceMasterId && (manifest.files.some(file => file.field === "sdrVideo") ||
              manifest.files.filter(file => file.field === "video").length > 1)) {
            throw httpError(400, "一次只能替换一个播放版本。");
          }
        }
        if (!worker && !automatic) return;
        const check = automatic ? videoWorkers.candidates(manifest.fields, manifest.files)
          : videoWorkers.preflight(worker, manifest.fields, manifest.files);
        const status = await check.catch(error => {
          throw httpError(error.statusCode === 413 ? 413 : 422, error.message);
        });
        if (manifest.fields.uploadPath === "direct") return status.directChunkBytes;
      }));
    } else if (req.method === "GET" && action === "events") {
      const delta = await videoUploads.events(id, url.searchParams, res);
      if (!res.destroyed) sendJson(res, 200, delta);
    } else if (req.method === "GET" && !action) sendJson(res, 200, await videoUploads.progress(id));
    else if (req.method === "GET" && fileIndex !== undefined) sendJson(res, 200, videoUploads.receipts(id, Number(fileIndex)));
    else if (req.method === "PATCH" && fileIndex !== undefined) sendJson(res, 200, await videoUploads.append(id, Number(fileIndex), req));
    else if (req.method === "POST" && action === "direct") {
      sendJson(res, 200, await videoUploads.directGrant(id, req.headers.origin));
    } else if (req.method === "POST" && action === "complete") {
      const body = await readJsonBody(req, 64 * 1024);
      sendJson(res, 202, await videoUploads.complete(id, body?.roots));
    }
    else if (req.method === "POST" && action === "retry-processing") {
      const command = await readJsonBody(req, 1024);
      sendJson(res, 202, await videoUploads.retryProcessing(id, command?.messageId));
    }
    else if (req.method === "POST" && action === "review-delivery") {
      const result = await videoUploads.reviewDelivery(id, await readJsonBody(req, 1024));
      sendJson(res, result.deliveryReview === "releasing" ? 202 : 200, result);
    }
    else if (req.method === "POST" && action === "cancel") sendJson(res, 200, await videoUploads.cancel(id));
    else throw httpError(405, "Method not allowed.");
    return;
  }

  if (req.method === "POST" && url.pathname === "/uploads/videos") {
    await handleUpload(req, res);
    return;
  }

  if (url.pathname === "/uploads/video-projects" || url.pathname.startsWith("/uploads/video-projects/")) {
    await handleVideoUploadProjects(req, res, url);
    return;
  }

  if ((req.method === "POST" && ["/articles/image-check", "/albums/image-check", "/uploads/image-check"].includes(url.pathname)) ||
      (req.method === "GET" && ["/articles/image-library", "/albums/image-library", "/uploads/image-library"].includes(url.pathname))) {
    await handleImageLibrary(req, res, url);
    return;
  }

  if (req.method === "POST" && url.pathname === "/articles") {
    await handleArticleCreate(req, res);
    return;
  }

  if (url.pathname === "/albums" || url.pathname.startsWith("/albums/")) {
    await handleAlbumRoute(req, res, url);
    return;
  }

  if (req.method === "POST" && url.pathname === "/analytics/events") {
    await handleAnalyticsEvent(req, res);
    return;
  }

  sendJson(res, 404, {
    status: "error",
    error: "Not found"
  });
}

const videoUploads = createVideoUploadStore({
  root: VIDEO_UPLOAD_ROOT,
  directUploads: videoWorkers.directUploads,
  candidates: videoWorkers.candidates, discardRelay: videoWorkers.discardRelay,
  completeStorage: videoStorage.enabled ? videoStorage.complete : undefined,
  mediaRoot: MEDIA_ROOT, maxFileBytes: MAX_UPLOAD_BYTES, maxCoverBytes: MAX_ARTICLE_IMAGE_BYTES,
  maxTotalBytes: positiveInteger(env.VIDEO_UPLOAD_MAX_BYTES, 8 * 1024 ** 3),
  quotaBytes: positiveInteger(env.VIDEO_UPLOAD_QUOTA_BYTES, 20 * 1024 ** 3),
  maxSessions: positiveInteger(env.VIDEO_UPLOAD_MAX_SESSIONS, 32),
  remoteConcurrency: positiveInteger(env.VIDEO_REMOTE_CONCURRENCY, 2),
  checkWorker: videoWorkers.checkWaiting,
  ttlMs: positiveInteger(env.VIDEO_UPLOAD_TTL_HOURS, 168) * 3600_000,
  canProcess: () => !maintenanceMode,
  async processUpload(parsed, checkpoint) {
    const remote = parsed.fields.processingServerId && parsed.fields.processingServerId !== "local";
    const limiter = resourceLimits.enabled ? mediaProcessingSlots : videoProcessingSlots;
    // The upload store already bounds remote work by node and transfer count.
    const release = remote ? null : await limiter.acquire();
    try {
      if (maintenanceMode) throw httpError(503, "Server is in maintenance mode.");
      activeWriteRequests++;
      try {
        if (!parsed.prepared) await checkpoint("processing");
        return await mediaContext.run({ reporter: parsed.reporter }, () =>
          handleUploadNow(null, null, { parsedInput: parsed, background: true, checkpoint }));
      } finally { activeWriteRequests--; }
    } finally { release?.(); }
  }
});
const server = http.createServer({
  // Covers legacy multipart clients; resumable browser requests are at most 4 MiB.
  requestTimeout: positiveInteger(env.UPLOAD_REQUEST_TIMEOUT_MS, 24 * 3600_000),
  headersTimeout: 60000, keepAliveTimeout: 65000
}, dispatchRequest);
// Migrate every legacy task, including completed/review tasks, before any public listener starts.
async function verifyApiSchema() {
  // Refuse a partial rollout instead of silently accepting traffic with old counter fields.
  const token = await directusLogin();
  for (const route of [
    "/items/analytics_events?fields=id,dedupe_key,first_visitor&limit=1",
    "/items/analytics_items?fields=id,last_event_id&limit=1"
  ]) await directusRequest(route, token);
}
if (probeMode) {
  workerCapabilities().then(result => console.log(JSON.stringify(result))).catch(() => {
    console.error("Video Worker media tool check failed.");
    process.exitCode = 1;
  });
} else if (workerMode) {
  // Child media tools do not need the service credential in their environment.
  delete process.env.VIDEO_WORKER_TOKEN;
  startVideoWorker({ env, readJsonBody, sendJson, sha256File, probe: workerCapabilities,
    managerRoot: process.argv.includes("--managed") ? REPO_ROOT : undefined,
    compute: (job, signal, tools) => mediaContext.run({ signal, workerRoot: job.folder, reporter: job.reporter }, () => computeVideoJob(job, tools))
  }).catch(error => {
    console.error("[worker] Startup failed:", error.message);
    process.exitCode = 1;
  });
} else verifyApiSchema().then(() => prepareFilmScanStorage(MEDIA_ROOT, FILM_SCAN_ROOT))
  .then(() => videoStorage.init()).then(() => videoWorkers.init()).then(() => videoUploads.init()).then(() => contentArchive.init()).then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`Upload API listening on http://${HOST}:${PORT}`);
    void recoverFilmScanQueue();
    void videoUploads.drain();
  });
}).catch(error => {
  if (error.code === "ELOCKED") console.error(`API upload storage is locked: ${error.message}`);
  else if (error.directusLicenseLocked || error.cause?.directusLicenseLocked) {
    console.error("Directus license status is locked. Sign in to Directus as an administrator, open Settings > License, resolve the lock, and restart the API.");
  } else console.error(`API storage/schema is not ready; run npm run setup:cms-schema from the repository root and verify service permissions: ${error.message}`);
  process.exitCode = 1;
});

async function handleMedia(req, pathname, res) {
  res.setHeader("Cache-Control", "private, no-store");
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    // _nas cannot collide with a legal project slug. Never fall through to OSS
    // when a mount is disconnected or a file is absent on that volume.
    const nas = pathname.startsWith("/media/_nas/");
    if (nas) await videoStorage.checkNas();
    const root = nas ? videoStorage.nasRoot : MEDIA_ROOT;
    const allowMissing = !nas && videoStorage.enabled;
    const filePath = await publicMediaPath(root, FILM_SCAN_ROOT,
      pathname.slice(nas ? "/media/_nas/".length : "/media/".length), { allowMissing });

    // Authorization precedes validators so unpublishing also revokes conditional/range reads.
    const canonical = path.relative(await fsp.realpath(root), filePath).split(path.sep).join("/");
    if (!nas && canonical.startsWith("_nas/")) throw httpError(404, "Media file not found.");
    const relative = nas ? `_nas/${canonical}` : canonical;
    const access = assetAccess(req);
    assetBudget.consume(requestAddress(req, TRUST_PROXY));
    const release = await assetSlots.acquire();
    try {
      if (res.destroyed) return;
      if (!await canReadMedia(relative, access, async route => directusRequest(route, await directusLogin()), PUBLIC_MEDIA_FILES)) {
        throw httpError(404, "Media file not found.");
      }
    } finally { release(); }
    // Existing local videos keep working during rollout. Only a missing file
    // falls back to OSS, after the same CMS publication/author checks above.
    const stat = await fsp.stat(filePath).catch(error => {
      if (allowMissing && error.code === "ENOENT") return null;
      throw error;
    });
    if (stat && !stat.isFile()) {
      throw httpError(404, "Media file not found.");
    }
    const object = stat ? null : await videoStorage.stat(relative,
      AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
    const size = stat?.size ?? object.size;
    const modified = stat?.mtime ?? object.modified;
    const etag = stat ? fileEtag(stat) : object.etag;
    const lastModified = modified.toUTCString();
    const responseHeaders = {
      "Content-Type": contentType(filePath),
      "Accept-Ranges": "bytes",
      "Cache-Control": access.media ? "private, no-store" : cacheControl(filePath),
      Vary: "Authorization, X-Upload-Token, X-Article-Token",
      "X-Content-Type-Options": "nosniff",
      ETag: etag,
      "Last-Modified": lastModified
    };

    if (requestIsFresh(req.headers, etag, modified.getTime())) {
      res.writeHead(304, responseHeaders);
      res.end();
      return;
    }

    const requestedRange = ifRangeMatches(
      req.headers["if-range"],
      etag,
      modified.getTime()
    )
      ? parseByteRange(req.headers.range, size)
      : null;
    if (requestedRange?.error) {
      res.writeHead(416, {
        ...responseHeaders,
        "Content-Range": `bytes */${size}`
      });
      res.end();
      return;
    }

    const range = requestedRange || null;
    const bodyHeaders = {
      ...responseHeaders,
      "Content-Length": range ? range.length : size,
      ...(range
        ? { "Content-Range": `bytes ${range.start}-${range.end}/${size}` }
        : {})
    };
    if (req.method === "HEAD") {
      res.writeHead(range ? 206 : 200, bodyHeaders);
      res.end();
      return;
    }

    const rangeOptions = range ? { start: range.start, end: range.end } : undefined;
    const stream = stat ? fs.createReadStream(filePath, rangeOptions)
      : await videoStorage.read(relative, range, controller.signal);
    // Resolve the remote GET before committing success headers, so a failed
    // upstream request can still return a proper retryable error response.
    res.writeHead(range ? 206 : 200, bodyHeaders);
    // Pipeline closes the local descriptor or remote stream when the client cancels.
    await pipeline(stream, res);
  } catch (error) {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    sendJson(res, error.statusCode || 404, {
      status: "error",
      // Filesystem errors can contain private absolute paths; never expose them here.
      error: (error.statusCode || 404) === 404 ? "Media file not found." : "Media is temporarily unavailable."
    });
  }
}

function assetAccess(req) {
  const bearer = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const credentials = [bearer, req.headers["x-upload-token"], req.headers["x-article-token"]].filter(Boolean);
  if (!req.headers.authorization && !credentials.length && req.headers["x-author-csrf"]) {
    authorSessions.requireSession(req);
    return { media: true, article: ARTICLE_USES_UPLOAD_TOKEN };
  }
  const media = credentials.some(value => tokenMatches(value, UPLOAD_API_TOKEN));
  const article = credentials.some(value => tokenMatches(value, ARTICLE_API_TOKEN));
  if ((req.headers.authorization || credentials.length) && !media && !article) {
    throw httpError(401, "Invalid asset preview token.");
  }
  return { media, article };
}

async function handleAsset(req, url, res) {
  let release;
  // Denials and authenticated previews must never be cached as public media.
  res.setHeader("Cache-Control", "private, no-store");
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  res.once("close", disconnect);
  try {
    const pathname = url.pathname;
    const fileId = decodeURIComponent(pathname.replace(/^\/assets\//, "")).split("/")[0];
    if (!/^[a-zA-Z0-9-]+$/.test(fileId)) {
      throw httpError(400, "Invalid asset id.");
    }

    const requestedKeys = url.searchParams.getAll("key");
    if (requestedKeys.length > 1) {
      throw httpError(400, "Only one asset preset may be requested.");
    }
    const preset = requestedKeys[0] || null;
    if (preset && !ASSET_PRESETS.has(preset)) {
      throw httpError(400, "Unsupported asset preset.");
    }
    for (const parameter of url.searchParams.keys()) {
      if (parameter !== "key") {
        throw httpError(400, "Arbitrary asset transformations are not allowed.");
      }
    }

    const access = assetAccess(req);
    assetBudget.consume(requestAddress(req, TRUST_PROXY));
    release = await assetSlots.acquire({ signal: controller.signal });
    const token = await directusLogin();
    // A publishing operation may have just granted access to a previously private image.
    if (!await authorizeAsset(fileId, access, { cacheMiss: !access.media && !access.article, signal: controller.signal })) {
      throw httpError(404, "Asset not found.");
    }
    // Cache bytes only after current ownership is authorized. The cache separately
    // checks CMS file versions, so replacement/deletion cannot reuse an old image.
    const { response, cacheStatus } = await assetCache.get({
      fileId, preset, token, headers: req.headers, method: req.method,
      privateRequest: access.media || access.article,
      onWait: () => { release?.(); release = null; },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    });
    // Bound authorization/upstream setup, not the client's download speed.
    // A slow reader must not occupy every slot needed by other images or HLS checks.
    release?.();
    release = null;

    // Even a conditional request must recheck publication before emitting 304.
    const cacheHeader = access.media || access.article
      ? "private, no-store" : "public, no-cache, must-revalidate";
    const validatorHeaders = {
      "Cache-Control": cacheHeader,
      Vary: "Authorization, X-Upload-Token, X-Article-Token, X-Author-CSRF",
      "X-Asset-Cache": cacheStatus,
      ...assetSafetyHeaders(response.headers.get("content-type")),
      ...(response.headers.get("etag")
        ? { ETag: response.headers.get("etag") }
        : {}),
      ...(response.headers.get("last-modified")
        ? { "Last-Modified": response.headers.get("last-modified") }
        : {})
    };
    const responseEtag = response.headers.get("etag");
    const responseModifiedAt = Date.parse(
      response.headers.get("last-modified") || ""
    );
    if (
      response.status === 304 ||
      (response.ok && responseEtag &&
        requestIsFresh(req.headers, responseEtag, responseModifiedAt))
    ) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      res.writeHead(304, validatorHeaders);
      res.end();
      return;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      // The caller was authorized above. Directus also returns 403 for a missing
      // storage object. One broken thumbnail must not revoke the author's session.
      if (response.status === 403) throw httpError(404, "Asset not found.");
      if (response.status === 401) throw httpError(502, "CMS asset service unavailable.");
      throw httpError(response.status, `Directus asset request failed: ${response.statusText}`);
    }

    res.writeHead(response.status, {
      "Content-Type": response.headers.get("content-type") || "application/octet-stream",
      ...(response.headers.get("content-length")
        ? { "Content-Length": response.headers.get("content-length") }
        : {}),
      ...validatorHeaders
    });

    if (req.method === "HEAD") {
      await response.body?.cancel().catch(() => {});
      res.end();
      return;
    }

    if (response.body) {
      await pipeline(Readable.fromWeb(response.body), res);
      return;
    }

    res.end();
  } catch (error) {
    sendJson(res, error.statusCode || 404, {
      status: "error",
      error: error.message
    });
  } finally {
    release?.();
    res.removeListener("close", disconnect);
  }
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();

  return (
    hlsResourceType(filePath) || {
      ".mov": "video/quicktime",
      ".sog": "application/octet-stream",
      ".ply": "application/octet-stream",
      ".json": "application/json; charset=utf-8",
      ".webp": "image/webp",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg"
    }[ext] || "application/octet-stream"
  );
}

function cacheControl() {
  // Revalidate every public media read so an owner can revoke publication immediately.
  return "public, no-cache, must-revalidate";
}
