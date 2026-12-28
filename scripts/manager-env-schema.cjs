const path = require("node:path");
const { resolveResourceProfile } = require("../config/resource-profile.cjs");
const { videoWorkerOrigins, directUploadOrigins } = require("../config/video-workers.cjs");
const { tunnelAddress } = require("../apps/api/src/video-worker-tunnel.cjs");
const { validToken } = require("../apps/api/src/video-worker-protocol.cjs");
const { isIP } = require("node:net");
const { contentStorageConfig } = require("../config/storage.cjs");
const { invalid } = require("./manager-env-store.cjs");

const MiB = 1024 ** 2, GiB = 1024 ** 3;
const units = {
  bytes: { B: 1, MiB, GiB },
  ms: { ms: 1, s: 1000, min: 60000, h: 3600000 },
  s: { s: 1, min: 60, h: 3600 },
  h: { s: "1/3600", min: "1/60", h: 1 }
};

// Also embedded in the dashboard. Conversion must not silently round a byte
// count or turn a fractional TTL into the service's fallback integer.
function convertUnits(value, factor, display = false) {
  const text = String(value).trim();
  const invalid = new Error("换算后必须是整数 / Use whole base units.");
  if (text.length > 64 || !/^(?:\d+\.?\d*|\.\d+)$/.test(text)) throw invalid;
  const [whole, fraction = ""] = text.split(".");
  const [scale, divisor = 1n] = String(factor).split("/").map(BigInt);
  const numerator = BigInt(whole + fraction) * (display ? divisor : scale);
  const denominator = 10n ** BigInt(fraction.length) * (display ? scale : divisor);
  const integer = numerator / denominator;
  let remainder = numerator % denominator;
  if (!display && (remainder || integer > BigInt(Number.MAX_SAFE_INTEGER))) throw invalid;
  // A GiB can require 30 decimal places. Repeating fractions (1 s in
  // minutes) cannot be edited losslessly, so keep the previous unit.
  if (!remainder) return String(integer);
  let digits = "";
  while (remainder && digits.length < 30) {
    remainder *= 10n;
    digits += String(remainder / denominator);
    remainder %= denominator;
  }
  if (remainder) throw new Error("当前值无法用此单位精确表示，请保留原单位。");
  return integer + "." + digits;
}

const catalog = { api: [], cms: [], web: [], resources: [], manager: [], worker: [] };
const port = { max: 65535 };
const required = { clearable: false };
const build = { rebuild: true };
const zero = { min: 0 };

function group(files, group, rows) {
  for (const file of files) {
    for (const [key, type, fallback, label, options] of rows) {
      const entry = { key, file, group, type, default: fallback, label, clearable: true, ...options };
      if (["integer", "bytes", "duration"].includes(type)) {
        entry.min ??= 1;
        entry.max ??= Number.MAX_SAFE_INTEGER;
      }
      if (type === "bytes") entry.units = units.bytes;
      if (type === "duration") entry.units = units[entry.unit || "ms"];
      entry.services = [file];
      if (file === "resources") entry.services = ["cms", "api", "web"];
      if (file === "cms" && key.startsWith("STORAGE_")) entry.services.push("api");
      entry.rebuild ??= key.startsWith("NEXT_PUBLIC_") || key.startsWith("SITE_") ||
        (key === "RESOURCE_PROFILE" && entry.services.includes("web"));
      catalog[file].push(entry);
    }
  }
}

// Values below are code defaults, not the credentials or sample deployment
// paths from .env.example. Empty/dynamic defaults are explained in the label.
for (const [file, defaultPort] of [["api", 8060], ["cms", 8055], ["web", 3000]]) {
  group([file], "服务 / Service", [
    ["HOST", "string", file === "cms" ? "0.0.0.0" : "127.0.0.1", "监听地址 / Bind address"],
    ["PORT", "integer", defaultPort, "监听端口 / Listener port", port],
    ["DIRECTUS_URL", "url", "http://127.0.0.1:8055", "内容服务地址 / Directus origin", { rebuild: file === "web" }],
    ["DIRECTUS_EMAIL", "string", file === "api" ? "admin@example.com" : "", "服务账号 / Service email"],
    ["DIRECTUS_PASSWORD", "secret", "", "服务密码 / Service password", file === "cms" ? {} : required]
  ]);
}

group(["api"], "安全 / Security", [
  ["UPLOAD_API_TOKEN", "secret", "", "上传令牌 / Upload token", required],
  ["ARTICLE_API_TOKEN", "secret", "", "留空继承上传令牌 / Blank shares upload token"],
  ["TRUST_PROXY", "boolean", false, "信任前置代理 / Trust reverse proxy"],
  ["ANALYTICS_MAX_EVENTS", "integer", 1000000, "统计事件上限 / Analytics events"],
  ["PUBLIC_ASSET_IDS", "string", "", "公开文件 ID，逗号分隔 / Public asset IDs"],
  ["PUBLIC_MEDIA_FILES", "string", "", "公开媒体相对路径 / Public media paths"]
]);
const storage = "存储 / Storage";
group(["api"], storage, [
  ["MEDIA_ROOT", "path", "../../media", "公共媒体目录 / Public media"],
  ["FILM_SCAN_ROOT", "path", "", "私有扫描目录 / Private film scans"],
  ["VIDEO_UPLOAD_ROOT", "path", "", "私有续传目录 / Resumable uploads"],
  ["VIDEO_NAS_ROOT", "path", "", "NAS 绝对目录 / Absolute NAS directory"],
  ["CMS_ENV_FILE", "path", "", "仅导入 CMS 存储字段 / Shared CMS storage settings"],
  ["VIDEO_STORAGE", "enum", "local", "视频归档 / Video archive", { choices: ["local", "oss"] }]
]);
group(["cms"], storage, [
  ["STORAGE_LOCATIONS", "string", "local", "首项为默认存储 / First location is default"],
  ["STORAGE_LOCAL_DRIVER", "enum", "local", "本地驱动 / Local driver", { choices: ["local"] }],
  ["STORAGE_LOCAL_ROOT", "path", "./uploads", "上传目录 / Upload directory"],
  ["STORAGE_OSS_DRIVER", "enum", "", "对象存储驱动 / OSS driver", { choices: ["s3"] }]
]);
for (const [file, prefix] of [["cms", "STORAGE_OSS_"], ["api", "VIDEO_OSS_"]]) {
  group([file], storage, [
    [prefix + "BUCKET", "string", "", "存储桶 / Bucket"],
    [prefix + "REGION", "string", "", "区域 / Region"],
    [prefix + "ENDPOINT", "url", "", "服务地址 / OSS origin"],
    [prefix + "ROOT", "path", file === "cms" ? "" : "blog_all/videos", "对象前缀 / Object prefix"],
    [prefix + "KEY", "secret", "", "访问标识 / Access key ID"],
    [prefix + "SECRET", "secret", "", "访问密钥 / Access key secret"]
  ]);
}
group(["worker"], "视频处理节点 / Video Worker", [
  ["VIDEO_WORKER_TOKEN", "secret", "", "节点专用令牌 / Worker token", required],
  ["VIDEO_WORKER_ROOT", "path", "", "工作目录（绝对路径） / Worker directory", required],
  ["FFMPEG_PATH", "path", "", "FFmpeg 可执行文件 / FFmpeg path", required],
  ["FFPROBE_PATH", "path", "", "FFprobe 可执行文件 / FFprobe path", required]
]);
group(["worker"], "监听地址与 HTTPS / Network", [
  ["VIDEO_WORKER_HOST", "string", "127.0.0.1", "监听地址 / Bind address"],
  ["VIDEO_WORKER_PORT", "integer", 8061, "节点端口 / Worker port", port],
  ["VIDEO_WORKER_TLS_CERT", "path", "", "HTTPS 证书路径 / TLS certificate"],
  ["VIDEO_WORKER_TLS_KEY", "path", "", "HTTPS 私钥路径 / TLS key path"],
  ["VIDEO_WORKER_SSH_TARGET", "string", "", "主动连接 SSH 主机别名或 user@host，留空关闭 / SSH target"],
  ["VIDEO_WORKER_SSH_PORT", "integer", 18061, "主站回环转发端口 / Forwarded port", { min: 1024, max: 65535 }]
]);
group(["worker"], "处理限制 / Worker limits", [
  ["VIDEO_WORKER_CONCURRENCY", "integer", 1, "并行任务数 / Concurrent jobs", { max: 32 }],
  ["VIDEO_WORKER_MAX_BYTES", "bytes", 8 * GiB, "单任务接收上限 / Input limit"],
  ["VIDEO_WORKER_MAX_OUTPUT_BYTES", "bytes", 24 * GiB, "单任务回传上限 / Output limit"],
  ["VIDEO_WORKER_TIMEOUT_MS", "duration", 21600000, "任务总时限 / Job timeout", { min: 1000, max: 2147483647 }],
  ["VIDEO_PROCESS_TIMEOUT_MS", "duration", 3600000, "单次处理时限 / FFmpeg timeout", { max: 2147483647 }],
  ["VIDEO_SDR_PROCESS_TIMEOUT_MS", "duration", 3600000, "SDR 处理时限 / SDR timeout", { max: 2147483647 }],
  ["FFMPEG_THREADS", "integer", 0, "编解码线程，0 自动 / Codec threads", zero]
]);
group(["api"], "视频处理服务器 / Video workers", [
  ["VIDEO_WORKER_ORIGINS", "string", "", "允许的处理服务器地址，逗号分隔 / Allowed worker origins"],
  ["VIDEO_WORKER_DIRECT_ORIGINS", "string", "", "节点直收，控制地址=浏览器地址，逗号分隔 / Direct upload origins"],
  ["VIDEO_REMOTE_CONCURRENCY", "integer", 2, "主站同时处理的远程任务 / Concurrent remote jobs", { max: 32 }],
  ["VIDEO_WORKER_TIMEOUT_MS", "duration", 21600000, "远程处理总时限 / Worker timeout", { min: 1000, max: 2147483647 }],
  ["VIDEO_WORKER_MAX_OUTPUT_BYTES", "bytes", 24 * GiB, "单任务回传上限 / Worker output per job"]
]);
group(["api"], "上传限制 / Upload limits", [
  ["VIDEO_UPLOAD_MAX_BYTES", "bytes", 8 * GiB, "单次视频续传 / Resumable video"],
  ["VIDEO_UPLOAD_QUOTA_BYTES", "bytes", 20 * GiB, "续传总配额 / Total quota"],
  ["VIDEO_UPLOAD_MAX_SESSIONS", "integer", 32, "续传会话数 / Upload sessions"],
  ["VIDEO_UPLOAD_TTL_HOURS", "duration", 168, "续传保留时间 / Session lifetime", { unit: "h" }],
  ["UPLOAD_REQUEST_TIMEOUT_MS", "duration", 86400000, "整包接收时限 / Request deadline"],
  ["MAX_UPLOAD_BYTES", "bytes", 2 * GiB, "常规上传 / Upload size"],
  ["MAX_ARTICLE_UPLOAD_BYTES", "bytes", 64 * MiB, "整篇文章 / Article request"],
  ["MAX_ARTICLE_IMAGE_BYTES", "bytes", 12 * MiB, "文章单图 / Article image"],
  ["MAX_ARTICLE_MARKDOWN_BYTES", "bytes", 2 * MiB, "文章正文 / Markdown"],
  ["MAX_ARTICLE_IMAGES", "integer", 24, "文章图片数 / Article images"],
  ["MAX_ALBUM_IMAGE_BYTES", "bytes", 256 * MiB, "相簿单图 / Album image"],
  ["MAX_ALBUM_PHOTOS", "integer", 24, "相簿照片数 / Album photos"],
  ["MAX_FILM_SCAN_SOURCE_BYTES", "bytes", 2 * GiB, "单张扫描 / Film source"],
  ["MAX_FILM_SCAN_JOB_BYTES", "bytes", 4 * GiB, "整批扫描 / Film job"],
  ["MAX_FILM_SCAN_SOURCES", "integer", 48, "扫描原片数 / Film sources"]
]);
group(["api"], "媒体 / Media", [
  ["FFMPEG_PATH", "path", "", "编码器路径 / FFmpeg binary"],
  ["FFPROBE_PATH", "path", "", "探测器路径 / FFprobe binary"],
  ["VIDEO_PROCESS_CONCURRENCY", "integer", 1, "视频并发 / Video workers"],
  ["VIDEO_PROCESS_MAX_PENDING", "integer", 4, "视频排队上限 / Video queue"],
  ["VIDEO_PROCESS_QUEUE_TIMEOUT_MS", "duration", 60000, "视频排队时限 / Queue timeout"],
  ["VIDEO_PROCESS_TIMEOUT_MS", "duration", 3600000, "视频处理时限 / Video timeout"],
  ["VIDEO_SDR_PROCESS_TIMEOUT_MS", "duration", 3600000, "SDR 转换时限 / SDR timeout"],
  ["FILM_SCAN_PROCESS_TIMEOUT_MS", "duration", 1800000, "扫描处理时限 / Film timeout"],
  ["ASSET_CACHE_ENABLED", "boolean", true, "图片缓存 / Image cache"],
  ["ASSET_CACHE_MAX_BYTES", "bytes", 16 * MiB, "缓存总量 / Cache budget"],
  ["ASSET_CACHE_MAX_ENTRY_BYTES", "bytes", 2 * MiB, "缓存单图 / Cache entry"],
  ["ASSET_CACHE_TTL_MS", "duration", 300000, "缓存有效期 / Cache lifetime"]
]);

group(["cms"], "内容管理 / Directus", [
  ["PUBLIC_URL", "url", "/", "对外地址 / Public URL"],
  ["KEY", "secret", "", "项目密钥 / Project key", required],
  ["SECRET", "secret", "", "签名密钥 / Signing secret", required],
  ["ADMIN_EMAIL", "string", "", "管理员账号 / Admin email"],
  ["ADMIN_PASSWORD", "secret", "", "管理员初始化密码 / Bootstrap password", required],
  ["DIRECTUS_HEALTH_EMAIL", "string", "", "检查账号 / Health email"],
  ["DIRECTUS_HEALTH_PASSWORD", "secret", "", "检查密码 / Health password"],
  ["EXTENSIONS_PATH", "path", "./extensions", "扩展目录 / Extensions"],
  ["CONFIG_PATH", "path", "", "Directus 配置路径 / Config path"]
]);
group(["cms"], "数据库 / Database", [
  ["DB_CLIENT", "enum", "", "数据库类型 / Database client", { ...required, choices: ["pg", "postgres", "postgresql", "sqlite", "sqlite3"] }],
  ["DB_HOST", "string", "", "主机 / Host"],
  ["DB_PORT", "integer", "", "数据库端口 / DB port", port],
  ["DB_DATABASE", "string", "", "库名 / Database name"],
  ["DB_USER", "string", "", "账号 / User"],
  ["DB_PASSWORD", "secret", "", "密码 / Password", required],
  ["DB_SSL", "boolean", false, "连接加密 / SSL"],
  ["DB_SSL_REJECT_UNAUTHORIZED", "boolean", true, "验证证书 / Verify certificate"],
  ["DB_FILENAME", "path", "", "SQLite 文件 / SQLite file"],
  ["DB_SCHEMA", "string", "public", "模式 / Schema"],
  ["DB_SEARCH_PATH", "string", "public", "搜索路径 / Search path"],
  ["DB_CONNECTION_STRING", "secret", "", "连接串 / Connection string"],
  ["DATABASE_URL", "secret", "", "备用连接串 / Fallback connection string"]
]);

const resources = "资源 / Resources";
// The launcher reads these paths from the process before loading local files.
group(["api", "cms", "web"], "启动器 / Launcher", [
  ["SERVICE_CWD", "path", "", "服务工作目录 / Working directory", { systemOnly: true }]
]);
group(["cms"], "启动器 / Launcher", [
  ["DIRECTUS_CLI", "path", "", "启动脚本 / Directus entry point", { systemOnly: true }]
]);
group(["api", "cms"], "启动器 / Launcher", [
  ["NODE_ENV", "enum", "production", "运行环境 / Runtime mode", { choices: ["development", "production", "test"] }]
]);
group(["api", "cms", "web", "resources"], resources, [
  ["RESOURCE_PROFILE", "enum", "default", "资源档位 / Resource profile", { choices: ["default", "low-2gb", "low-4gb"] }],
  ["UV_THREADPOOL_SIZE", "integer", 4, "线程池 / libuv pool"],
  ["MALLOC_ARENA_MAX", "integer", "", "内存分配区 / glibc arenas", zero]
]);
group(["api", "resources"], resources, [
  ["MEDIA_PROCESS_CONCURRENCY", "integer", 1, "媒体并发 / Media workers"],
  ["MEDIA_PROCESS_MAX_PENDING", "integer", 4, "媒体排队上限 / Pending media", zero],
  ["MEDIA_PROCESS_QUEUE_TIMEOUT_MS", "duration", 60000, "媒体排队时限 / Media queue timeout"],
  ["FFMPEG_THREADS", "integer", 0, "编解码线程，0 自动 / Codec threads, 0 auto", zero],
  ["LP_NUM_THREADS", "integer", "", "软件 Vulkan 线程 / Mesa threads"],
  ["SHARP_CONCURRENCY", "integer", 0, "图片处理并发 / Sharp workers", zero],
  ["SHARP_CACHE_MIB", "integer", 50, "图片缓存 MiB / Sharp cache MiB", zero],
  ["VIPS_CONCURRENCY", "integer", "", "图像库并发 / libvips workers"],
  ["FILM_SCAN_MAX_PIXELS", "integer", 800000000, "扫描像素上限 / Film pixels"],
  ["PROCESS_MAX_OUTPUT_BYTES", "bytes", 16 * MiB, "子进程输出上限 / Process output"],
  ["PROCESS_MAX_LOG_BYTES", "bytes", 65536, "子进程日志上限 / Process logs"]
]);
group(["cms", "resources"], resources, [
  ["DB_POOL__MIN", "integer", 2, "最小连接数 / Pool minimum", zero],
  ["DB_POOL__MAX", "integer", 10, "最大连接数 / Pool maximum"],
  ["ASSETS_TRANSFORM_MAX_CONCURRENT", "integer", 1, "图片转换并发 / Asset workers"],
  ["ASSETS_TRANSFORM_IMAGE_MAX_DIMENSION", "integer", 8192, "输入最大边长 / Input pixels"],
  ["ASSETS_TRANSFORM_IMAGE_MAX_OUTPUT_DIMENSION", "integer", 8192, "输出最大边长 / Output pixels"]
]);
for (const file of ["api", "cms", "web"]) {
  group([file, "resources"], resources, [
    [file.toUpperCase() + "_HEAP_MIB", "integer", 0, file.toUpperCase() + " 堆上限 MiB / Heap MiB", zero]
  ]);
}
group(["web", "resources"], resources, [
  ["CMS_RUNTIME_ONLY", "boolean", false, "仅运行时读取 CMS / Runtime CMS only", build],
  ["BUILD_HEAP_MIB", "integer", 0, "构建堆 MiB / Build heap MiB", { ...zero, ...build }],
  ["BUILD_WORKERS", "integer", 2, "构建并发 / Build workers", build]
]);
group(["web"], "前端 / Web", [
  ["API_INTERNAL_URL", "url", "http://127.0.0.1:8060", "重写目标 / API rewrite", build],
  ["NEXT_PUBLIC_DIRECTUS_URL", "url", "http://127.0.0.1:8055", "公开 CMS 地址 / Public CMS URL"],
  ["NEXT_PUBLIC_SITE_URL", "url", "http://localhost:3000", "站点地址 / Site origin"],
  ["NEXT_ALLOWED_DEV_ORIGINS", "string", "", "开发来源 / Dev origins", build],
  ["NEXT_DIST_DIR", "path", ".next", "构建目录 / Output directory", build],
  ["NEXT_TSCONFIG_PATH", "path", "tsconfig.build.json", "类型检查配置 / TypeScript config", build],
  ["STANDALONE_BUILD", "boolean", false, "独立构建 / Standalone output", build],
  ["DIRECTUS_SHOW_DRAFTS", "boolean", false, "显示草稿 / Show drafts", build],
  ["DIRECTUS_REVALIDATE", "duration", 30, "生产缓存，0 禁用 / Production cache, 0 off", { unit: "s", ...zero, ...build }],
  ["REVALIDATE_SECRET", "secret", "", "刷新密钥 / Revalidation secret"]
]);
group(["web"], "站点 / Site", [
  ["SITE_TITLE", "string", "Multi Master Video Blog", "站点名称 / Title"],
  ["SITE_DESCRIPTION", "string", "自托管的影像博客：技术文章、可切换多个母版的视频，以及 SDR / HDR 相簿。", "站点简介 / Description"],
  ["SITE_ARTICLE_TOC_LABEL", "string", "目录", "目录 / Contents label"],
  ["SITE_HOME_SUMMARY", "string", "A cinema-grade media platform for articles, HLS video playback, HDR metadata, and seamless switching between SDR, HDR10, HLG, and Dolby Vision masters.", "首页摘要 / Summary"],
  ["SITE_HOME_PROFILE_NAME", "string", "创作者", "姓名 / Profile name"],
  ["SITE_HOME_PROFILE_ROLE", "string", "影像 · 写作 · 网页", "身份 / Role"],
  ["SITE_HOME_PROFILE_BIO", "string", "视频项目、技术笔记与网页影像实验的个人档案。", "简介（\\n 换行）/ Bio"],
  ["SITE_HOME_PROFILE_INITIALS", "string", "MM", "缩写 / Initials"],
  ["SITE_HOME_AVATAR_URL", "string", "", "头像路径 / Avatar URL or path"],
  ["SITE_GITHUB_URL", "url", "https://github.com/RaSteaks", "代码主页 / GitHub"],
  ["SITE_BILIBILI_URL", "url", "https://space.bilibili.com/", "视频主页 / Bilibili"],
  ["SITE_HOME_COLLECTION_TITLE", "string", "站内栏目", "栏目 / Collections"],
  ["SITE_HOME_COLLECTION_SUMMARY", "string", "视频、文章、相簿与本站说明。", "栏目说明 / Collection summary"],
  ["SITE_HOME_COLLECTION_BLOG_LABEL", "string", "视频", "视频栏目 / Video label"],
  ["SITE_HOME_COLLECTION_POST_LABEL", "string", "文章", "文章栏目 / Article label"],
  ["SITE_HOME_COLLECTION_ALBUM_LABEL", "string", "相簿", "相簿栏目 / Album label"],
  ["SITE_HOME_COLLECTION_ABOUT_LABEL", "string", "关于", "关于栏目 / About label"],
  ["SITE_HOME_COLLECTION_ABOUT_VALUE", "string", "", "关于链接文字 / About link"],
  ["SITE_ABOUT_TITLE", "string", "关于本站", "关于标题 / About heading"],
  ["SITE_ABOUT_SUMMARY", "string", "一个自托管的影像博客，写给在意画面质量的创作者：发布文章、视频项目与相簿，并在浏览器里切换对比同一作品的多个母版。", "关于摘要 / About summary"],
  ["SITE_ABOUT_WHAT_TITLE", "string", "这是什么", "介绍标题 / Intro heading"],
  ["SITE_ABOUT_WHAT_BODY", "string", "Multi Master Video Blog 运行在作者自己的服务器上，支持文章发布、HLS 自适应播放，以及在 SDR、HDR10、HLG 和杜比视界之间切换对比同一作品的不同母版。", "介绍 / Introduction"],
  ["SITE_ABOUT_TECH_TITLE", "string", "技术栈", "技术标题 / Tech heading"],
  ["SITE_ABOUT_TECH_STACK", "string", "前端：Next.js 与 React|内容管理：Directus CMS|上传与转码：Node.js API 调用 FFmpeg|浏览器播放：Shaka Player（HLS）|反向代理：Nginx 提供 HTTPS", "技术列表，竖线分隔 / Stack list"],
  ["SITE_ABOUT_CONTACT_TITLE", "string", "联系", "联系标题 / Contact heading"],
  ["SITE_ABOUT_CONTACT_BODY", "string", "这是一个个人项目，欢迎通过首页的 GitHub 或哔哩哔哩联系我。", "联系正文 / Contact text"]
]);

group(["manager"], "管理器 / Manager", [
  ["MANAGER_HOST", "enum", "127.0.0.1", "本机监听 / Loopback", { choices: ["127.0.0.1", "::1", "localhost"] }],
  ["MANAGER_PORT", "integer", 8070, "管理端口 / Port", port],
  ["MANAGER_BASE_PATH", "path", "/manager", "访问前缀 / Base path"],
  ["MANAGER_WAIT_MS", "duration", 90000, "启动时限 / Startup deadline"],
  ["MANAGER_AUTH_USERNAME", "string", "admin", "登录账号 / Username", required],
  ["MANAGER_AUTH_PASSWORD", "secret", "", "登录密码 / Password", required],
  ["MANAGER_USER", "string", "admin", "旧版账号 / Legacy username"],
  ["MANAGER_PASSWORD", "secret", "", "旧版密码 / Legacy password", required],
  ["MANAGER_WEB_MODE", "enum", "development", "Windows 前端模式 / Web mode", { choices: ["development", "production"] }],
  ["MANAGER_SERVER_ROLE", "enum", "primary", "服务器角色（在服务面板切换） / Server role",
    { choices: ["primary", "worker", "combined"], readOnly: true }],
  ["WEB_MODE", "enum", "development", "旧版前端模式 / Legacy mode", { choices: ["development", "production"] }],
  ["MANAGER_POSTGRES_UNIT", "string", "postgresql@17-main.service", "数据库单元 / PostgreSQL unit"],
  ["MANAGER_SYSTEMD_UNIT", "string", "video-blog-manager.service", "管理器单元 / Manager unit"],
  ["MANAGER_RELEASE_LINK", "path", "/opt/video-blog/current", "发布目录 / Release link"],
  ["MANAGER_GIT_PATH", "path", "git", "Git 可执行文件 / Git executable", { readOnly: true }],
  ["POSTGRES_SERVICE_NAME", "string", "postgresql-x64-17", "Windows 服务名 / PostgreSQL service"],
  ["API_ENV_FILE", "path", "/etc/video-blog/api.env", "发布令牌来源 / API token source"]
]);

function impact(file, keys, consumers = ["cms", "api", "web"]) {
  const entries = catalog[file];
  const services = new Set();
  let rebuild = false;
  for (const key of keys) {
    const entry = entries.find(field => field.key === key);
    const targets = file === "resources" ? consumers : entry?.services;
    for (const service of targets || [file]) services.add(service);
    if (file === "cms" && key.startsWith("STORAGE_")) services.add("api");
    // Existing unmanaged entries in the shared file can also be build inputs.
    if (key.startsWith("NEXT_PUBLIC_") || entry?.rebuild ||
        (file === "resources" && catalog.web.some(field => field.key === key && field.rebuild))) rebuild = true;
  }
  return { services: [...services], rebuild: services.has("web") && rebuild };
}

// A profile changes several defaults at once. Take them from the launcher
// rather than maintaining a second set of 2 GiB and 4 GiB budgets here.
function profileDefaults(profile) {
  if (!["low-2gb", "low-4gb"].includes(profile)) return {};
  const limits = resolveResourceProfile({ RESOURCE_PROFILE: profile });
  return {
    FFMPEG_THREADS: limits.ffmpegThreads, SHARP_CACHE_MIB: limits.sharpCacheMiB,
    SHARP_CONCURRENCY: limits.sharpConcurrency, FILM_SCAN_MAX_PIXELS: limits.maxPixels,
    BUILD_WORKERS: limits.buildWorkers, BUILD_HEAP_MIB: limits.heap.build,
    WEB_HEAP_MIB: limits.heap.web, API_HEAP_MIB: limits.heap.api, CMS_HEAP_MIB: limits.heap.cms,
    DB_POOL__MIN: limits.dbPoolMin, DB_POOL__MAX: limits.dbPoolMax, ASSET_CACHE_MAX_BYTES: 8 * MiB,
    UV_THREADPOOL_SIZE: 2, MALLOC_ARENA_MAX: 2, VIPS_CONCURRENCY: limits.sharpConcurrency, LP_NUM_THREADS: limits.ffmpegThreads
  };
}

function validate(file, values, keys, shared = {}) {
  const env = { ...shared, ...Object.fromEntries(values) };
  for (const key of keys) {
    const field = catalog[file].find(entry => entry.key === key);
    const value = values.get(key);
    if (!field) continue;
    if (!value?.trim()) {
      if (file === "worker" && !field.clearable) {
        const action = key === "VIDEO_WORKER_TOKEN" ? "生成或填写节点专用令牌" : "填写对应的绝对路径";
        throw invalid(key + " 不能留空。请在 Video Worker → 快速配置中" + action + "。");
      }
      if (!field.clearable || value || (file === "manager" && value !== undefined && key !== "MANAGER_BASE_PATH")) {
        throw invalid(key + " 不能留空，请填写有效值或移除此项。");
      }
      continue;
    }
    if (field.min !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < field.min || Number(value) > field.max)) {
      throw invalid(key + " 必须是 " + field.min + " 到 " + field.max + " 的整数。");
    }
    if (field.choices && !field.choices.includes(value)) throw invalid(key + " 不在可选范围内。");
    if (field.type === "boolean" && !["true", "false"].includes(value)) throw invalid(key + " 必须是 true 或 false。");
    if (field.type === "url" && !(key === "PUBLIC_URL" && value === "/")) {
      const url = URL.parse(value);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw invalid(key + " 请填写不含账号密码的 HTTP(S) 地址。");
    }
    if (key === "VIDEO_WORKER_ORIGINS") {
      try { videoWorkerOrigins(value); } catch (error) { throw invalid(error.message); }
    }
    if (key === "VIDEO_WORKER_DIRECT_ORIGINS") {
      try { directUploadOrigins(value); } catch (error) { throw invalid(error.message); }
    }
    if (key === "VIDEO_NAS_ROOT" && !path.isAbsolute(value)) throw invalid(key + " 必须为绝对路径。");
    if (key === "MANAGER_BASE_PATH" && !/^\/[a-zA-Z0-9_/-]*$/.test(value)) throw invalid(key + " 必须为站内路径。");
    if (key.endsWith("_UNIT") && !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service$/.test(value)) throw invalid(key + " 必须为 service 单元名。");
    if (/^MANAGER_(AUTH_)?PASSWORD$/.test(key) && value.length > 512) throw invalid(key + " 最多 512 个字符。");
    if (/^MANAGER_(AUTH_USERNAME|USER)$/.test(key) && value.length > 128) throw invalid(key + " 最多 128 个字符。");
    if (key === "UPLOAD_API_TOKEN" || key === "ARTICLE_API_TOKEN") {
      if (!/^[A-Za-z0-9_-]{24,256}$/.test(value) || /^__REPLACE_WITH_RANDOM_/.test(value)) throw invalid(key + " 请使用 24–256 位字母、数字、短横线或下划线。");
    }
  }
  if (file === "manager") return;
  if (file === "worker") {
    try { tunnelAddress(env); } catch (error) { throw invalid(error.message); }
    if (!validToken(env.VIDEO_WORKER_TOKEN)) throw invalid("请填写 32–256 位独立节点令牌，仅限字母、数字、下划线和短横线。");
    for (const key of ["VIDEO_WORKER_ROOT", "FFMPEG_PATH", "FFPROBE_PATH", "VIDEO_WORKER_TLS_CERT", "VIDEO_WORKER_TLS_KEY"]) {
      if (!env[key] && key.startsWith("VIDEO_WORKER_TLS_")) continue;
      if (!env[key] || !path.isAbsolute(env[key])) throw invalid(key + " 必须使用绝对路径。");
    }
    const host = env.VIDEO_WORKER_HOST || "127.0.0.1";
    if (!isIP(host) && host !== "localhost") throw invalid("请使用本机 IP 地址或 localhost。");
    if (Boolean(env.VIDEO_WORKER_TLS_CERT) !== Boolean(env.VIDEO_WORKER_TLS_KEY)
        || (!["127.0.0.1", "::1", "localhost"].includes(host) && !env.VIDEO_WORKER_TLS_CERT)) {
      throw invalid("请配对填写 HTTPS 证书和私钥路径。非回环地址必须使用 HTTPS。");
    }
    if ([3000, 8055, 8060, 8070].includes(Number(env.VIDEO_WORKER_PORT))) throw invalid("节点端口与主站或 Manager 的默认端口冲突。");
    return;
  }
  // Directus itself checks for these settings before opening its connection.
  // The Manager's own database probe supplies defaults that Directus doesn't.
  if (file === "cms" && env.DB_CLIENT && keys.some(key => /^DB_(CLIENT|FILENAME|HOST|PORT|DATABASE|USER|CONNECTION_STRING)$/.test(key))) {
    const required = [];
    if (env.DB_CLIENT === "sqlite3") required.push("DB_FILENAME");
    else if (env.DB_CLIENT !== "pg" || !env.DB_CONNECTION_STRING) {
      required.push("DB_HOST", "DB_PORT", "DB_DATABASE", "DB_USER");
      if (env.DB_CLIENT !== "pg") required.push("DB_PASSWORD");
      if (env.DB_CLIENT === "sqlite") required.push("DB_FILENAME");
    }
    const missing = required.filter(key => !env[key]?.trim());
    if (missing.length) throw invalid("数据库配置缺少 " + missing.join(", ") + "。");
  }
  // Use the launcher's own coupled constraints. Its diagnostics can include
  // arbitrary input (unknown profile, malformed URI), so never forward those.
  try { resolveResourceProfile(env); }
  catch (error) {
    if (/^([A-Z_]+ must be an integer|DB_POOL__MIN must not exceed)/.test(error.message)) throw invalid(error.message);
    throw invalid("请检查 RESOURCE_PROFILE 和资源限制。");
  }
  if (file === "cms" || file === "api") {
    try {
      contentStorageConfig(env);
      if (file === "api" && env.VIDEO_STORAGE === "oss") {
        const video = Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("VIDEO_OSS_"))
          .map(([key, value]) => [key.replace("VIDEO_", "STORAGE_"), value]));
        contentStorageConfig({ ...video, STORAGE_LOCATIONS: "oss", STORAGE_OSS_DRIVER: "s3" });
        if (/^\/+$/.test(video.STORAGE_OSS_ROOT)) throw invalid("VIDEO_OSS_ROOT");
      }
    } catch { throw invalid("请检查 OSS 驱动、存储桶、区域、服务地址、对象前缀和访问密钥。"); }
  }
}

module.exports = { catalog, validate, impact, convertUnits, profileDefaults };
