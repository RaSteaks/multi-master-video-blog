const { isProjectLayout, readProjectLayout } = require("../../../shared/project-layouts.cjs");
const { CARD_COLUMNS, CARD_ROWS, isCardSpan } = require("../../../shared/project-card-size.cjs");
const FIELDS = "id,title,description,group_name,url,preview_url,preview_enabled,open_mode,cover_image,published,sort_order,card_columns,card_rows,created_at,updated_at";
// Reads fall back through these while a CMS has not added the newer fields yet.
const READ_FIELDS = [FIELDS, FIELDS.replace(",card_columns,card_rows", ""), FIELDS.replace(",card_columns,card_rows", "").replace(",group_name", "")];
const PAGE_SIZE = 24;
const EXTERNAL_PROJECT_FIELDS = ["title", "description", "group_name", "url", "preview_url", "preview_enabled", "open_mode", "published", "sort_order", "card_columns", "card_rows"];
const CARD_SPANS = { card_columns: CARD_COLUMNS, card_rows: CARD_ROWS };

function invalid(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function websiteUrl(value, label, allowLocal) {
  if (typeof value !== "string" || value.length > 2048) throw invalid(`${label}必须是有效的网址（最多 2048 字符）。`);
  let url;
  try { url = new URL(value.trim()); } catch { throw invalid(`${label}必须包含完整的 https:// 地址。`); }
  const local = allowLocal && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username || url.password) {
    throw invalid(`${label}须使用 HTTPS，且不能包含账号密码。`);
  }
  return url.href;
}

function booleanValue(value, label) {
  if (value === true || value === "true" || value === 1) return true;
  if (value === false || value === "false" || value === 0) return false;
  throw invalid(`${label}必须为布尔值。`);
}

/** Validate once at the write boundary. URLs are stored, never fetched by the API. */
function normalizeProject(input, { partial = false, allowLocal = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("网站信息必须为对象。");
  const result = partial ? {} : { description: "", preview_url: null, preview_enabled: true, open_mode: "iframe", published: false, sort_order: 0 };
  for (const field of Object.keys(input)) {
    if (!EXTERNAL_PROJECT_FIELDS.includes(field)) throw invalid(`不支持的网站字段：${field}`);
    const value = input[field];
    if (field === "title" || field === "description" || field === "group_name") {
      const limit = { title: 120, description: 300, group_name: 60 }[field];
      if (typeof value !== "string" || value.trim().length > limit || (field === "title" && !value.trim())) {
        throw invalid({ title: "请填写网站名称，最多 120 字符。", description: "简介最多 300 字符。", group_name: "展示分组最多 60 字符。" }[field]);
      }
      result[field] = value.trim();
    } else if (field === "url") result.url = websiteUrl(value, "网站地址", allowLocal);
    else if (field === "preview_url") result.preview_url = value === null || value === "" ? null : websiteUrl(value, "预览地址", allowLocal);
    else if (field === "published" || field === "preview_enabled") result[field] = booleanValue(value, field);
    else if (field === "open_mode") {
      if (!["iframe", "external"].includes(value)) throw invalid("请选择全屏查看或独立打开。");
      result.open_mode = value;
    } else if (field in CARD_SPANS) {
      // Null returns the card to its initial size.
      const range = CARD_SPANS[field];
      const span = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
      if (span !== null && !isCardSpan(span, range)) {
        throw invalid(`卡片${field === "card_columns" ? "宽度" : "高度"}必须是 ${range.min} 至 ${range.max} 之间的整数。`);
      }
      result[field] = span;
    } else {
      const order = typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
      if (!Number.isSafeInteger(order) || Math.abs(order) > 1_000_000) throw invalid("排序必须是 -1000000 至 1000000 之间的整数。");
      result.sort_order = order;
    }
  }
  if (!partial && (!result.title || !result.url)) throw invalid("请填写网站名称和网站地址。");
  return result;
}

function createExternalProjects({ request, uploadCover, removeUploadedCover, allowLocal = false }) {
  async function list({ page = 1, managed = false } = {}) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw invalid("页码无效。");
    const params = new URLSearchParams({ fields: FIELDS, sort: "sort_order,-id", limit: String(PAGE_SIZE + 1), offset: String((page - 1) * PAGE_SIZE) });
    if (!managed) params.set("filter[published][_eq]", "true");
    let response;
    for (const [index, fields] of READ_FIELDS.entries()) {
      params.set("fields", fields);
      try { response = await request(`/items/external_projects?${params}`); break; }
      catch (error) {
        // An additive rollout must keep old public projects readable before migration.
        if (error.directusHttpStatus !== 403 || index === READ_FIELDS.length - 1) throw error;
      }
    }
    return { projects: response.data.slice(0, PAGE_SIZE), hasMore: response.data.length > PAGE_SIZE };
  }

  async function save(id, input, { cover = null, removeCover = false } = {}) {
    const patch = normalizeProject(input, { partial: id !== null, allowLocal });
    const remove = booleanValue(removeCover, "移除封面");
    if (cover && remove) throw invalid("不能同时上传和移除封面。");
    if (!Object.keys(patch).length && !cover && !remove) throw invalid("没有需要保存的更改。");
    if (id !== null) {
      if (!Number.isSafeInteger(id) || id < 1) throw invalid("网站编号无效。");
      const existing = await request(`/items/external_projects/${id}?fields=id`);
      if (!existing.data) throw invalid("网站不存在。", 404);
    }
    const uploaded = cover ? await uploadCover(cover, patch.title || "网站封面") : null;
    const now = new Date().toISOString();
    const body = { ...patch, updated_at: now, ...(id === null ? { created_at: now } : {}),
      ...(uploaded || remove ? { cover_image: uploaded || null } : {}) };
    try {
      const response = await request(`/items/external_projects${id === null ? "" : `/${id}`}?fields=${FIELDS}`, {
        method: id === null ? "POST" : "PATCH", body,
      });
      if (!response.data?.id) throw Object.assign(invalid("保存结果尚未确认，请刷新项目列表核对后再操作。", 502), { directusAmbiguous: true });
      return response.data;
    } catch (error) {
      // An uncertain CMS write may already reference the new cover. Keep it;
      // only a confirmed rejection permits cleanup, never delete an old cover.
      if (uploaded && !error.directusAmbiguous) await removeUploadedCover(uploaded);
      throw error;
    }
  }
  /**
   * Deletes the CMS row: its card, copy, group, order and cover link. The website
   * itself lives elsewhere and is untouched. The cover file stays in the file
   * library like a replaced cover; with no row naming it, it is no longer public.
   */
  async function remove(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw invalid("网站编号无效。");
    // Directus answers a single-item read of an absent id with 403, so look it up
    // through the collection: an empty result is a definite "already gone".
    const params = new URLSearchParams({ fields: "id", "filter[id][_eq]": String(id), limit: "1" });
    const [existing] = (await request(`/items/external_projects?${params}`)).data || [];
    if (!existing) throw invalid("网站不存在。", 404);
    try {
      await request(`/items/external_projects/${id}`, { method: "DELETE" });
    } catch (error) {
      // A service account set up before deletion existed may lack the right. That is
      // a CMS setup gap, not the author's session, so it must not read as a 403.
      if (error.directusHttpStatus === 403) {
        throw Object.assign(invalid("CMS 服务账号没有删除网站的权限，请为 API 账号开放 external_projects 的删除权限。", 502), { cause: error });
      }
      throw error;
    }
    return { deleted: id };
  }

  async function getLayout() {
    const response = await request("/items/site_settings?fields=project_layout");
    return { layout: readProjectLayout(response.data?.project_layout) };
  }

  async function saveLayout(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => key !== "layout") || !isProjectLayout(input.layout)) {
      throw invalid("请选择有效的实验室布局。");
    }
    const response = await request("/items/site_settings?fields=project_layout", {
      method: "PATCH", body: { project_layout: input.layout },
    });
    if (response.data?.project_layout !== input.layout) throw invalid("布局保存结果未确认，请刷新后核对。", 502);
    return { layout: input.layout };
  }
  return { list, save, remove, getLayout, saveLayout };
}

module.exports = { createExternalProjects, normalizeProject, EXTERNAL_PROJECT_FIELDS, FIELDS, PAGE_SIZE };
