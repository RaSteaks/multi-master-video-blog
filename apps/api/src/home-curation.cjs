const { HOME_LIMITS, homeSelection } = require("../../../shared/home-curation.cjs");

const collections = { photos: "album_photos", videos: "video_projects", posts: "posts", projects: "external_projects" };
const titles = { photos: "摄影", videos: "放映厅", posts: "影像手记", projects: "实验室" };
const pageSize = 36;

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function createHomeCuration(request) {
  // Only public media can be pinned. A previously pinned photo also disappears
  // when its parent album is withdrawn, without waiting for an editor save.
  async function items(section, { ids, page = 1, query = "" } = {}) {
    if (!Object.hasOwn(collections, section) || !Number.isSafeInteger(page) || page < 1 || page > 100000 || query.length > 120) {
      throw badRequest("请选择有效栏目、页码和搜索词。");
    }
    if (ids && !ids.length) return [];
    const photo = section === "photos";
    const filter = { published: { _eq: true } };
    if (ids) filter.id = { _in: ids };
    if (section === "posts") filter.slug = { _neq: "about" };
    if (photo) {
      filter.album_id = { published: { _eq: true } };
      filter.sdr_image = { _nnull: true };
    }
    if (query) {
      const title = { _icontains: query };
      if (photo) filter._or = [{ caption: title }, { album_id: { title } }];
      else filter.title = title;
    }
    const params = new URLSearchParams({
      fields: photo ? "id,caption,sdr_image,album_id" : "id,title,cover_image",
      filter: JSON.stringify(filter), sort: "-created_at,-id",
      limit: String(ids?.length ?? pageSize + 1), offset: String((page - 1) * pageSize),
    });
    const { data } = await request(`/items/${collections[section]}?${params}`);
    if (!photo || !data.length) return data.map(row => ({ id: row.id, title: row.title, cover: row.cover_image || null }));
    const albumIds = [...new Set(data.map(row => row.album_id))];
    const albums = await request("/items/albums?" + new URLSearchParams({
      fields: "id,title,slug", limit: String(albumIds.length),
      filter: JSON.stringify({ id: { _in: albumIds }, published: { _eq: true } }),
    }));
    const byId = new Map(albums.data.map(album => [album.id, album]));
    return data.flatMap(row => {
      const album = byId.get(row.album_id);
      if (!album) return [];
      return [{ id: row.id, title: row.caption || album.title, cover: row.sdr_image,
        albumId: album.id, albumTitle: album.title, albumSlug: album.slug, caption: row.caption || "" }];
    });
  }

  async function candidates(search) {
    const page = Number(search.get("page") ?? "1");
    const list = await items(search.get("section"), { page, query: (search.get("q") || "").trim() });
    return { items: list.slice(0, pageSize), hasMore: list.length > pageSize };
  }

  async function pinned(config, validate = false) {
    const result = {};
    // No reads for empty groups, and no four-way request burst on small hosts.
    for (const section of Object.keys(HOME_LIMITS)) {
      const ids = config[section].ids;
      const found = await items(section, { ids });
      if (validate && found.length !== ids.length) {
        const missing = ids.filter(id => !found.some(item => item.id === id));
        throw badRequest(`「${titles[section]}」的作品 #${missing.join("、#")} 已下架或不存在，请移除后再保存。`);
      }
      result[section] = found;
    }
    return result;
  }

  async function gallery(config, automatic) {
    const rule = config.curation.photos;
    const entries = rule.mode === "auto" ? [] : await items("photos", { ids: rule.ids });
    const selected = entries.map(photo => ({
      id: photo.id, albumId: photo.albumId, albumTitle: photo.albumTitle, albumSlug: photo.albumSlug,
      file: photo.cover, caption: photo.caption, point: config.focus[photo.id] ?? [50, 50],
    }));
    return { frames: homeSelection("photos", rule, selected, automatic), allowAlbumCovers: rule.mode !== "manual" && automatic.length === 0 };
  }

  return { candidates, pinned, gallery };
}

module.exports = { createHomeCuration };
