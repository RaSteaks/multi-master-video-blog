const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID, createHash } = require("node:crypto");
const { startS3Fixture } = require("./s3-fixture.cjs");
const { createOssObjects } = require("../../apps/api/src/object-storage.cjs");
const busboy = require("busboy");
const sharp = require("sharp");
const repoRoot = path.resolve(__dirname, "../..");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Real Next rewrites/API with a disposable CMS, ports and media tree. */
async function startFixture({ root = repoRoot, name = "create-menu", cmsPort = 18057, apiPort = 18062, webPort = 13002, production = false, turbopack = false, showDrafts = false, oss = false, beforeCmsRead } = {}) {
  const output = path.join(root, "test-results", name);
  const cmsUrl = `http://127.0.0.1:${cmsPort}`;
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const webUrl = `http://127.0.0.1:${webPort}`;
  await fsp.mkdir(output, { recursive: true });
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), "create-menu-"));
  await fsp.writeFile(path.join(output, "tsconfig.json"), JSON.stringify({
    extends: "../../apps/web/tsconfig.json",
    include: ["../../apps/web/src/**/*.ts", "../../apps/web/src/**/*.tsx", "../../apps/web/next-env.d.ts"],
  }));
  const token = "isolated-author-session-fixture";
  const unavailableCollections = new Set();
  const unmigratedCollections = new Set();
  const failedReads = new Map();
  const collections = {
    analytics_items: [], analytics_events: [],
    site_settings: [{ id: 1, project_layout: null, background_image: null }],
    albums: [{ id: 1, title: "验收相簿", slug: "fixture-album", description: "隔离测试数据", published: true, photos: [] }],
    album_photos: [], album_photo_renditions: [], video_projects: [], video_masters: [], external_projects: [], files: [], film_scan_jobs: [], film_scan_sources: [], film_scan_frames: [],
    posts: [{ id: 1, title: "验收文章", slug: "fixture-post", published: true,
      content: "## 第一节\n\n" + "阅读段落。\n\n".repeat(80) + "## 第二节\n\n结束。" }],
  };
  const children = [];
  const fileBytes = new Map();
  const servers = [];
  let cloud, cloudWriter;
  const json = (res, data, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
  const cms = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://fixture");
      if (beforeCmsRead && req.method === "GET") {
        await beforeCmsRead(url, res);
        if (res.writableEnded) return;
      }
      if (url.pathname === "/auth/login") return json(res, { data: { access_token: "fixture-cms", expires: 3600000 } });
      if (url.pathname === "/policies/me/globals") return json(res, { data: { admin_access: true } });
      if (url.pathname === "/relations") {
        const refs = { directus_users: ["avatar"], directus_settings: ["project_logo"], posts: ["cover_image", "backgroundimage"],
          site_settings: ["background_image"], site_settings_files: ["directus_files_id"], albums: ["cover_image"],
          album_photos: ["sdr_image", "hdr_image"], album_photo_renditions: ["file"], external_projects: ["cover_image"], video_projects: ["cover_image"] };
        return json(res, { data: Object.entries(refs).flatMap(([collection, fields]) =>
          fields.map(field => ({ collection, field, related_collection: "directus_files" }))) });
      }
      if (url.pathname === "/users") return json(res, { data: [] });
      if (url.pathname === "/settings") return json(res, { data: { project_logo: null } });
      if (url.pathname === "/files" && req.method === "POST") {
        const fields = {}; let bytes = Buffer.alloc(0); let info;
        const parser = busboy({ headers: req.headers });
        parser.on("field", (name, value) => { fields[name] = value; });
        parser.on("file", (name, stream, metadata) => { info = metadata; stream.on("data", chunk => { bytes = Buffer.concat([bytes, chunk]); }); });
        await new Promise((resolve, reject) => { parser.on("close", resolve); parser.on("error", reject); req.pipe(parser); });
        const dimensions = await sharp(bytes).metadata();
        const file = { ...fields, id: randomUUID(), uploaded_on: new Date().toISOString(), filename_download: info.filename, type: info.mimeType,
          width: dimensions.width, height: dimensions.height, filesize: bytes.length, storage: fields.storage || "local" };
        file.filename_disk = `${file.id}${path.extname(info.filename)}`;
        if (cloud) {
          const prefix = { oss_article: "article", oss_album: "album", oss_video: "videos" }[file.storage];
          if (!prefix) throw new Error("Unified uploads must select a category storage location.");
          await cloudWriter.write({ key: `blog_all/${prefix}/assets/${file.filename_disk}`, bytes,
            sha256: createHash("sha256").update(bytes).digest("hex"), contentType: file.type });
        }
        collections.files.push(file); fileBytes.set(file.id, bytes); return json(res, { data: file });
      }
      if (url.pathname.startsWith("/assets/")) {
        const id = url.pathname.split("/")[2];
        const bytes = fileBytes.get(id);
        if (!bytes) return json(res, {}, 404);
        const transformed = url.searchParams.has("key") ? await sharp(bytes).webp().toBuffer() : bytes;
        res.writeHead(200, { "Content-Type": url.searchParams.has("key") ? "image/webp" : "image/png" }); res.end(transformed); return;
      }
      const parts = url.pathname.split("/");
      const collection = parts[1] === "files" ? "files" : parts[2];
      const id = parts[1] === "files" ? parts[2] : parts[3];
      if (unavailableCollections.has(collection)) {
        failedReads.set(collection, (failedReads.get(collection) || 0) + 1);
        return json(res, { error: "Fixture CMS unavailable" }, 503);
      }
      if (collection === "site_settings") {
        if (unmigratedCollections.has(collection) && url.searchParams.get("fields")?.includes("project_layout")) {
          return json(res, { errors: [{ message: "project_layout does not exist" }] }, 403);
        }
        if (req.method === "PATCH") {
          let body = ""; for await (const chunk of req) body += chunk;
          Object.assign(collections.site_settings[0], JSON.parse(body));
        }
        return json(res, { data: collections.site_settings[0] });
      }
      const rows = collections[collection] || [];
      const comparable = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : value;
      function matches(row, filter) {
        return Object.entries(filter).every(([key, value]) => {
          if (key === "_or") return value.some(part => matches(row, part));
          if (key === "_and") return value.every(part => matches(row, part));
          if (key === "_eq") return String(row) === String(value);
          if (key === "_neq") return String(row) !== String(value);
          if (key === "_lt") return row != null && comparable(row) < comparable(value);
          if (key === "_gt") return row != null && comparable(row) > comparable(value);
          if (key === "_lte") return row != null && comparable(row) <= comparable(value);
          if (key === "_gte") return row != null && comparable(row) >= comparable(value);
          if (key === "_in") return value.map(String).includes(String(row));
          if (key === "_nin") return !value.map(String).includes(String(row));
          if (key === "_contains") return String(row || "").includes(value);
          if (key === "_icontains") return String(row || "").toLowerCase().includes(String(value).toLowerCase());
          if (key === "_istarts_with") return String(row || "").toLowerCase().startsWith(value.toLowerCase());
          if (key === "_null") return (row == null) === value;
          if (key === "_nnull") return (row != null) === value;
          const related = { album_id: collections.albums, photo_id: collections.album_photos }[key];
          const child = related && !Object.keys(value).some(key => key.startsWith("_"))
            ? related.find(item => item.id === row?.[key]) : row?.[key];
          return matches(child, value);
        });
      }
      if (req.method === "GET") {
        let selected = rows.filter(row => !id || String(row.id) === id);
        const sort = url.searchParams.get("sort") || "";
        const fileField = /^-(\w+)\.(?:uploaded_on,-\1\.)?id$/.exec(sort)?.[1];
        if (fileField) selected = selected.map(row => ({ ...row,
          [fileField]: collections.files.find(file => file.id === row[fileField]) ?? null }));
        if (url.searchParams.has("filter")) selected = selected.filter(row => matches(row, JSON.parse(url.searchParams.get("filter"))));
        // The analytics recorder only folds events beyond its persisted cursor.
        if (url.searchParams.has("filter[id][_gt]")) {
          const cursor = Number(url.searchParams.get("filter[id][_gt]"));
          selected = selected.filter(row => row.id > cursor);
        }
        for (const [key, value] of url.searchParams) {
          const match = key.match(/^filter\[(\w+)\]\[_(eq|in|neq)\]$/);
          if (match) selected = selected.filter(row => match[2] === "in" ? value.split(",").includes(String(row[match[1]]))
            : match[2] === "neq" ? String(row[match[1]]) !== value : String(row[match[1]]) === value);
        }
        if (url.searchParams.has("aggregate[count]")) {
          if (url.searchParams.get("aggregate[count]") === "*") return json(res, { data: [{ count: String(selected.length) }] });
          const groups = new Map();
          for (const row of selected) {
            const key = `${row.album_id}:${row.published}`;
            const group = groups.get(key) || { album_id: row.album_id, published: row.published, count: { id: 0, hdr_image: 0 } };
            group.count.id++; if (row.hdr_image) group.count.hdr_image++; groups.set(key, group);
          }
          return json(res, { data: [...groups.values()] });
        }
        if (collection === "albums") selected = selected.map(row => ({ ...row, photos: collections.album_photos.filter(photo => photo.album_id === row.id) }));
        // Directus answers 403 for a field it does not have, sort included.
        if (!id && unmigratedCollections.has(collection) && sort.includes("sort_order")) {
          return json(res, { errors: [{ message: `You don't have permission to access field "sort_order" in collection "${collection}" or it does not exist.` }] }, 403);
        }
        if (!id && (sort.startsWith("sort_order,") || sort === "-uploaded_on,-id" || (collection === "files" && sort === "-id") || fileField ||
            (sort === "id" && url.searchParams.get("fields") === "id,content"))) {
          const keys = sort.split(",").map(key => (key.startsWith("-") ? [key.slice(1), -1] : [key, 1]));
          selected.sort((a, b) => {
            for (const [key, direction] of keys) {
              const readKey = row => key.split(".").reduce((item, part) => item?.[part], row) ?? 0;
              const [left, right] = [readKey(a), readKey(b)];
              if (left !== right) return (left < right ? -1 : 1) * direction;
            }
            return 0;
          });
          const offset = Number(url.searchParams.get("offset") || 0);
          selected = selected.slice(offset, offset + Number(url.searchParams.get("limit") || 100));
        } else if (!id && url.searchParams.get("sort") === "-created_at,-id") {
          selected.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")) || b.id - a.id);
          const offset = Number(url.searchParams.get("offset") || 0);
          selected = selected.slice(offset, offset + Number(url.searchParams.get("limit") || 100));
        } else if (!id && (collection === "external_projects" || url.searchParams.get("fields") === "id,created_at")) {
          selected.sort(url.searchParams.get("sort") === "id"
            ? (a, b) => a.id - b.id
            : (a, b) => (a.sort_order || 0) - (b.sort_order || 0) || b.id - a.id);
          const offset = Number(url.searchParams.get("offset") || 0);
          selected = selected.slice(offset, offset + Number(url.searchParams.get("limit") || 100));
        }
        return json(res, { data: id ? selected[0] : selected });
      }
      let body = ""; for await (const chunk of req) body += chunk;
      const data = body ? JSON.parse(body) : {};
      if (collection === "posts" && data.verified_uploads) {
        const parent = id ? Number(id) : rows.length + 1;
        for (const patch of data.verified_uploads.update) {
          Object.assign(collections.files.find(file => file.id === patch.id), patch, { article_origin: parent });
        }
        delete data.verified_uploads;
      }
      if (req.method === "POST") { const row = { ...data, id: rows.length + 1 }; rows.push(row); return json(res, { data: row }); }
      if (req.method === "PATCH" && !id && data.query?.filter) {
        return json(res, { data: rows.filter(row => matches(row, data.query.filter)).map(row => Object.assign(row, data.data)) });
      }
      if (req.method === "PATCH" && Array.isArray(data)) {
        return json(res, { data: data.flatMap(({ id: key, ...patch }) => {
          const target = rows.find(item => item.id === key);
          return target ? [Object.assign(target, patch)] : [];
        }) });
      }
      const row = rows.find(item => String(item.id) === id);
      if (req.method === "DELETE") { if (row) rows.splice(rows.indexOf(row), 1); fileBytes.delete(id); return json(res, { data: null }); }
      if (row) Object.assign(row, data);
      json(res, { data: row || null });
    } catch (error) { json(res, { errors: [{ message: error.message }] }, 500); }
  });
  async function listen(server, port) {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    servers.push(server);
  }
  function start(name, args, env) {
    const log = fs.openSync(path.join(output, `${name}.log`), "a");
    const childEnv = { ...process.env, ...env };
    if (name === "api" && oss) {
      // Exercise the CMS file as the only storage source, without inheriting a real bucket.
      for (const key of Object.keys(childEnv)) if (key === "CONTENT_STORAGE" || key.startsWith("STORAGE_") || key.startsWith("OSS_")) delete childEnv[key];
    }
    const child = spawn(process.execPath, args, { cwd: root, env: childEnv, stdio: ["ignore", log, log] });
    fs.closeSync(log); children.push(child); return child;
  }
  async function ready(url) {
    for (let i = 0; i < 120; i++) {
      try { if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return; } catch { /* The isolated server is still starting. */ }
      await delay(500);
    }
    throw new Error(`Fixture failed to start: ${url}`);
  }
  async function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([new Promise(resolve => child.once("exit", resolve)), delay(3000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise(resolve => child.once("exit", resolve)); }
  }
  async function close() {
    for (const child of children.toReversed()) await stop(child);
    for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    cloudWriter?.close();
    await cloud?.close();
    await fsp.rm(temp, { recursive: true, force: true });
  }
  let api;
  const apiEnv = { HOST: "127.0.0.1", PORT: String(apiPort), DIRECTUS_URL: cmsUrl,
    DIRECTUS_EMAIL: "fixture@example.invalid", DIRECTUS_PASSWORD: "fixture-only", UPLOAD_API_TOKEN: token,
    ARTICLE_API_TOKEN: "", TRUST_PROXY: "true", MEDIA_ROOT: path.join(temp, "media"),
    FILM_SCAN_ROOT: path.join(temp, "film"), VIDEO_UPLOAD_ROOT: path.join(temp, "video"), RESOURCE_PROFILE: "low-2gb",
    ...(oss ? { CMS_ENV_FILE: path.join(temp, "cms.env") } : { STORAGE_LOCATIONS: "local", VIDEO_STORAGE: "local" }) };
  const envFile = path.join(temp, "album-test.env");
  await fsp.writeFile(envFile, Object.entries({ ...apiEnv, API_URL: apiUrl, WEB_URL: webUrl })
    .map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
  async function restartApi(overrides = {}) {
    Object.assign(apiEnv, overrides);
    if (api) await stop(api);
    api = start("api", ["apps/api/src/server.cjs"], apiEnv);
    await ready(`${apiUrl}/health`);
  }
  try {
    if (oss) {
      cloud = await startS3Fixture();
      const storage = { STORAGE_LOCATIONS: "oss,local", STORAGE_OSS_DRIVER: "s3", STORAGE_OSS_BUCKET: "fixture-bucket", STORAGE_OSS_REGION: "cn-hangzhou", STORAGE_OSS_ENDPOINT: cloud.endpoint,
        STORAGE_OSS_ROOT: "blog_all", STORAGE_OSS_KEY: "fixture-key", STORAGE_OSS_SECRET: "fixture-secret" };
      await fsp.writeFile(apiEnv.CMS_ENV_FILE, Object.entries(storage).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
      cloudWriter = createOssObjects({ bucket: "fixture-bucket", region: "cn-hangzhou", endpoint: cloud.endpoint,
        key: "fixture-key", secret: "fixture-secret" });
    }
    await listen(cms, cmsPort);
    await restartApi();
    const webEnv = {
      DIRECTUS_SHOW_DRAFTS: String(showDrafts),
      NEXT_DIST_DIR: `../../test-results/${name}/next`, API_INTERNAL_URL: apiUrl,
      NEXT_TSCONFIG_PATH: `../../test-results/${name}/tsconfig.json`,
      DIRECTUS_URL: cmsUrl, NEXT_PUBLIC_DIRECTUS_URL: cmsUrl,
      DIRECTUS_EMAIL: "", DIRECTUS_PASSWORD: "", CMS_RUNTIME_ONLY: "true", RESOURCE_PROFILE: "low-2gb",
    };
    if (production) {
      const build = start("build", ["node_modules/next/dist/bin/next", "build", "apps/web"], webEnv);
      const code = await new Promise(resolve => build.once("exit", resolve));
      if (code !== 0) throw new Error(`Production fixture build failed (${code}); see ${path.join(output, "build.log")}`);
    }
    start("web", ["node_modules/next/dist/bin/next", ...(production ? ["start"] : ["dev", turbopack ? "--turbopack" : "--webpack"]), "-H", "127.0.0.1", "-p", String(webPort), "apps/web"], webEnv);
    await ready(`${webUrl}/albums`);
    // Compile navigation targets before opening a browser so dev HMR does not
    // interrupt the workflow while an unrelated optional viewer bundle builds.
    await ready(`${webUrl}/posts/fixture-post`);
    await ready(`${webUrl}/upload`);
    await ready(`${webUrl}/write`);
    await ready(`${webUrl}/albums/fixture-album`);
    for (const route of ["/", "/studio", "/project", "/posts", "/videos"]) await ready(`${webUrl}${route}`);
    return { output, temp, token, collections, cloud, unavailableCollections, unmigratedCollections, failedReads, close, restartApi, envFile, url: webUrl, apiUrl, cmsUrl };
  } catch (error) { await close(); throw error; }
}

module.exports = { startFixture };
