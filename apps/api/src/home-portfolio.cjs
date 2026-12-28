const { createHash } = require("node:crypto");
const { createKeyedQueue } = require("./task-limiter.cjs");

const { createHomeCuration } = require("./home-curation.cjs");
const { HOME_LIMITS, readHomeCuration } = require("../../../shared/home-curation.cjs");

const defaults = { albumIds: [], minSeconds: 8, maxSeconds: 15, focus: {}, albumSelections: {}, curation: readHomeCuration(null) };
const validId = id => Number.isSafeInteger(id) && id > 0;

function settings(value) {
  if (value == null) return { ...defaults };
  const invalid = () => Object.assign(new Error("请选择有效相簿、1–3600 秒的停留范围及有效的构图焦点。"), { statusCode: 400 });
  const { albumIds, minSeconds, maxSeconds, focus } = value;
  if (!Array.isArray(albumIds) || albumIds.some(id => !Number.isSafeInteger(id) || id <= 0)
    || !Number.isInteger(minSeconds) || !Number.isInteger(maxSeconds)
    || minSeconds < 1 || maxSeconds > 3600 || minSeconds > maxSeconds
    || !focus || typeof focus !== "object" || Array.isArray(focus)) throw invalid();
  for (const [id, point] of Object.entries(focus)) {
    if (!/^[1-9]\d*$/.test(id) || !Array.isArray(point) || point.length !== 2
      || point.some(n => !Number.isFinite(n) || n < 0 || n > 100)) throw invalid();
  }
  return { albumIds: [...new Set(albumIds)], minSeconds, maxSeconds, focus };
}

// Reading never fails on a value edited by hand in the CMS: keep the valid parts,
// fall back to defaults for the rest, and let the author correct it in the editor.
function readable(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...defaults };
  const seconds = (n, fallback) => Number.isFinite(n) ? Math.min(3600, Math.max(1, Math.round(n))) : fallback;
  const minSeconds = seconds(value.minSeconds, defaults.minSeconds);
  const maxSeconds = Math.max(minSeconds, seconds(value.maxSeconds, Math.max(minSeconds, defaults.maxSeconds)));
  const albumIds = Array.isArray(value.albumIds) ? [...new Set(value.albumIds.filter(id => Number.isSafeInteger(id) && id > 0))] : [];
  const focus = {};
  if (value.focus && typeof value.focus === "object" && !Array.isArray(value.focus)) {
    for (const [id, point] of Object.entries(value.focus)) {
      if (/^[1-9]\d*$/.test(id) && Array.isArray(point) && point.length === 2
        && point.every(n => Number.isFinite(n) && n >= 0 && n <= 100)) focus[id] = point;
    }
  }
  // A scoped choice takes precedence over the original whole-album list.
  // null includes future publications; [] deliberately contributes no photos.
  const albumSelections = {};
  if (value.albumSelections && typeof value.albumSelections === "object" && !Array.isArray(value.albumSelections)) {
    for (const [id, ids] of Object.entries(value.albumSelections)) {
      if (!/^[1-9]\d*$/.test(id) || !validId(Number(id))) continue;
      if (ids === null) albumSelections[id] = null;
      else albumSelections[id] = Array.isArray(ids) ? [...new Set(ids.filter(validId))] : [];
    }
  }
  return { albumIds, minSeconds, maxSeconds, focus, albumSelections, curation: readHomeCuration(value.curation) };
}

function createHomePortfolio(request) {
  const exhibition = createHomeCuration(request);
  const singleton = "/items/site_settings?fields=home_portfolio";
  const serializeSettings = createKeyedQueue();
  async function configNow() {
    return readable((await request(singleton)).data?.home_portfolio);
  }
  async function rows(collection, fields, filter, include, maxRows = Infinity) {
    const all = [];
    const params = new URLSearchParams({ fields, filter: JSON.stringify(filter), sort: "id", limit: "100" });
    for (let offset = 0; ; offset += 100) {
      params.set("offset", String(offset));
      const { data } = await request(`/items/${collection}?${params}`);
      all.push(...(include ? data.filter(include) : data));
      if (all.length >= maxRows) return all.slice(0, maxRows);
      if (data.length < 100) return all;
    }
  }
  async function editor() {
    const config = (await configNow()).curation;
    return { config, revision: curationRevision(config), pinned: await exhibition.pinned(config) };
  }
  function curationRevision(config) {
    return '"' + createHash("sha256").update(JSON.stringify(config)).digest("hex") + '"';
  }
  async function saveCuration(input, expected) {
    const config = readHomeCuration(input, true);
    if (!expected) throw Object.assign(new Error("请重新读取首页策展后再保存。"), { statusCode: 428 });
    // Compare only curation inside the singleton lock. Independent album edits survive.
    await serializeSettings(singleton, async () => {
      const previous = await configNow();
      if (curationRevision(previous.curation) !== expected) {
        throw Object.assign(new Error("首页策展已在其他窗口更新。请重新读取并核对草稿。"), { statusCode: 412 });
      }
      await exhibition.pinned(config, true);
      await request(singleton, { method: "PATCH", body: { home_portfolio: { ...previous, curation: config } } });
    });
    return { config, revision: curationRevision(config) };
  }
  async function read(manage, previewAlbum, gallery = false) {
    const config = await configNow();
    if (manage && previewAlbum === null) {
      const albums = await rows("albums", "id,title", { published: { _eq: true } });
      return { config, albums };
    }
    const timing = { minSeconds: config.minSeconds, maxSeconds: config.maxSeconds };
    if (gallery && config.curation.photos.mode === "manual") {
      return { ...timing, ...await exhibition.gallery(config, []) };
    }
    const included = new Map(config.albumIds.map(id => [id, null]));
    for (const [key, picked] of Object.entries(config.albumSelections)) {
      const id = Number(key);
      if (picked?.length === 0) included.delete(id);
      else included.set(id, picked === null ? null : new Set(picked));
    }
    let ids = [...included.keys()];
    if (manage) {
      const id = Number(previewAlbum);
      if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error("无效的相簿。"), { statusCode: 400 });
      ids = [id];
    }
    // Load only selected photos for visitors, or one album being previewed by
    // the editor. Filtering both owners is required even when the API has CMS credentials.
    const selected = photo => {
      const picked = included.get(photo.album_id);
      return photo.sdr_image && (manage || picked === null || picked?.has(photo.id));
    };
    // Stop paging once the exhibition has enough eligible works, even for
    // a whole-album selection. The avatar still needs its full shuffle pool.
    const shown = ids.length ? await rows("album_photos", "id,album_id,sdr_image,caption", {
      album_id: { id: { _in: ids }, published: { _eq: true } }, published: { _eq: true },
    }, selected, gallery ? HOME_LIMITS.photos : Infinity) : [];
    // The showing state names each work's album beside the docked avatar.
    const albumIds = [...new Set(shown.map(photo => photo.album_id))];
    const albums = new Map(albumIds.length
      ? (await rows("albums", "id,title,slug", { id: { _in: albumIds }, published: { _eq: true } })).map(album => [album.id, album])
      : []);
    const frames = shown.map(photo => ({
      id: photo.id, albumId: photo.album_id, albumTitle: albums.get(photo.album_id)?.title || "", file: photo.sdr_image,
      ...(gallery ? { albumSlug: albums.get(photo.album_id)?.slug } : {}),
      caption: photo.caption || "", point: config.focus[photo.id] ?? [50, 50],
    }));
    if (gallery) return { ...timing, ...await exhibition.gallery(config, frames) };
    return { ...timing, frames };
  }
  async function save(input) {
    if (input == null) throw Object.assign(new Error("缺少首页设置。"), { statusCode: 400 });
    const config = settings(input);
    if (config.albumIds.length) {
      const eligible = await rows("albums", "id", { id: { _in: config.albumIds }, published: { _eq: true } });
      if (eligible.length !== config.albumIds.length) throw Object.assign(new Error("部分相簿已下架，请重新选择。"), { statusCode: 400 });
    }
    // Older settings clients only own the original fields. Serialize all
    // writes to this singleton so concurrent album edits survive that PATCH.
    await serializeSettings(singleton, async () => {
      const previous = await configNow();
      const kept = new Set(config.albumIds);
      const before = new Set(previous.albumIds);
      const albumSelections = {};
      for (const [id, picked] of Object.entries(previous.albumSelections)) {
        // An album the editor removed leaves the homepage with its photo choice;
        // one it newly added shows whole instead of keeping an empty choice.
        if (!kept.has(Number(id))) continue;
        if (picked?.length === 0 && !before.has(Number(id))) continue;
        albumSelections[id] = picked;
      }
      await request(singleton, { method: "PATCH", body: { home_portfolio: { ...config, albumSelections, curation: previous.curation } } });
    });
    return { config };
  }
  async function readSelection(albumId) {
    const { albumIds, albumSelections } = await configNow();
    if (Object.hasOwn(albumSelections, albumId)) return { photoIds: albumSelections[albumId] };
    return { photoIds: albumIds.includes(albumId) ? null : [] };
  }
  async function saveSelection(albumId, input) {
    const ids = input?.photoIds;
    if (ids !== null && (!Array.isArray(ids) || !ids.every(validId))) {
      throw Object.assign(new Error("选片名单无效，请重新选择。"), { statusCode: 400 });
    }
    const photoIds = ids === null ? null : [...new Set(ids)];
    const albums = await rows("albums", "id,published", { id: { _eq: albumId } });
    if (!albums.length) throw Object.assign(new Error("相簿不存在。"), { statusCode: 404 });
    if (!albums[0].published && (photoIds === null || photoIds.length)) {
      throw Object.assign(new Error("请先公开相簿，再选择首页作品。"), { statusCode: 400 });
    }
    if (photoIds?.length) {
      // A picked draft photo stays picked; visitors only see it once it is published.
      const photos = await rows("album_photos", "id", {
        album_id: { _eq: albumId }, sdr_image: { _nnull: true },
      });
      const eligible = new Set(photos.map(photo => photo.id));
      if (!photoIds.every(id => eligible.has(id))) {
        throw Object.assign(new Error("部分作品已不存在或不属于当前相簿，请核对选片。"), { statusCode: 400 });
      }
    }
    await serializeSettings(singleton, async () => {
      const config = await configNow();
      const albumSelections = { ...config.albumSelections, [albumId]: photoIds };
      // Keep the whole-album list in step, so a settings editor that only knows
      // albumIds shows this album as included exactly when it is.
      const others = config.albumIds.filter(id => id !== albumId);
      const albumIds = photoIds?.length === 0 ? others : [...others, albumId];
      await request(singleton, { method: "PATCH", body: { home_portfolio: { ...config, albumIds, albumSelections } } });
    });
    return { photoIds };
  }
  return { read, save, readSelection, saveSelection, editor, saveCuration, candidates: exhibition.candidates };
}
module.exports = { createHomePortfolio };
