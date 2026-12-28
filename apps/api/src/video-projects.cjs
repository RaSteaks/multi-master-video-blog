const { parseBilibiliVideo } = require("../../../shared/bilibili-video.cjs");
const { acceptsBilibiliLink, embeddedVideo, isPlayableMaster, readVideoVersions } = require("../../../shared/video-versions.cjs");
const { createKeyedQueue } = require("./task-limiter.cjs");

const PROJECT_FIELDS = "id,title,slug,description,tags,category,cover_image,published";
const VERSION_FIELDS = "id,project_id,label,type,processing_mode,status,verification_status,hls_url,file_url,is_default,sort_order";
const VIDEO_EDIT_FIELDS = ["title", "description", "category", "tags", "published", "removeCover", "versions", "defaultMasterId"];

function invalid(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function unconfirmed() {
  return invalid("未能确认作品和播放版本已正确保存。请重新读取此项目，核对版本和 CMS 读取权限后再操作。", 502);
}

function newVideoProject(metadata, coverId) {
  return {
    title: metadata.title, slug: metadata.slug, description: metadata.description,
    category: metadata.category, tags: metadata.tags, published: metadata.published, sort_order: 0,
    ...(coverId ? { cover_image: coverId } : {})
  };
}

function textField(value, name, required = false) {
  if (typeof value !== "string" || value.trim().length > 255 || (required && !value.trim())) {
    throw invalid(`请检查${name}，最多 255 个字符。`);
  }
  return value.trim();
}

function booleanField(value) {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  throw invalid("发布和移除封面选项必须为布尔值。");
}

function versionChanges(versions, edits, defaultMasterId) {
  const changes = new Map();
  if (typeof edits === "string") {
    try { edits = JSON.parse(edits); }
    catch { throw invalid("播放版本格式无效。"); }
  }
  if (!Array.isArray(edits)) throw invalid("播放版本格式无效。");
  for (const edit of edits) {
    if (!Number.isSafeInteger(edit?.id) || changes.has(edit.id) ||
        Object.keys(edit).some(key => !["id", "label", "url"].includes(key))) {
      throw invalid("播放版本编号或字段无效。");
    }
    // Never let a nested update attach a version from a different project.
    const row = versions.find(version => version.id === edit.id);
    if (!row) throw invalid("播放版本已变更，请重新读取此项目。", 409);
    const update = { id: row.id };
    if ("label" in edit) update.label = textField(edit.label, "版本名称", true);
    if ("url" in edit) {
      if (!acceptsBilibiliLink(row)) {
        throw invalid("只能替换可用的 Bilibili 版本链接。");
      }
      const link = parseBilibiliVideo(edit.url);
      if (!link) throw invalid("请输入有效的 Bilibili BV 视频链接。");
      update.file_url = link.url;
    }
    if (Object.keys(update).length === 1) throw invalid("缺少版本更改。");
    changes.set(row.id, update);
  }

  const next = versions.map(version => ({ ...version, ...changes.get(version.id) }));
  for (const row of next) {
    if (changes.get(row.id)?.label && next.some(other => other.id !== row.id && other.label === row.label)) {
      throw invalid("此作品已有同名版本，请更换版本名称。", 409);
    }
  }
  if (defaultMasterId !== undefined) {
    // Zero restores automatic selection. A version being repaired may become playable in this edit.
    const id = typeof defaultMasterId === "string" && /^(0|[1-9]\d*)$/.test(defaultMasterId)
      ? Number(defaultMasterId) : defaultMasterId;
    if (!Number.isSafeInteger(id) || id < 0) throw invalid("默认版本编号无效。");
    if (id && !next.some(row => row.id === id && isPlayableMaster(row))) {
      throw invalid("默认版本必须属于此作品且可以播放。");
    }
    for (const row of versions) {
      if (Boolean(row.is_default) === (row.id === id)) continue;
      changes.set(row.id, { ...changes.get(row.id), id: row.id, is_default: row.id === id });
    }
  }
  return [...changes.values()];
}

function editableProject(project, versions) {
  // Only BV page URLs are editable. Do not expose file locations, probes or source hashes.
  return { ...project, masters: versions.map(row => ({
    id: row.id, label: row.label, type: row.type, processing_mode: row.processing_mode,
    is_default: Boolean(row.is_default), playable: isPlayableMaster(row),
    // A malformed URL can be repaired. Archived or quarantined sources stay read-only.
    ...(acceptsBilibiliLink(row) ? { url: embeddedVideo(row)?.url || "" } : {})
  })) };
}

function createVideoProjects({ request, uploadCover, removeUploadedCover, parseTags }) {
  const serialize = createKeyedQueue();
  const versionsFor = ids => readVideoVersions(ids, VERSION_FIELDS, async route => (await request(route)).data);

  async function read(id) {
    const project = (await request(`/items/video_projects/${id}?fields=${PROJECT_FIELDS}`)).data;
    if (!project) throw invalid("视频作品不存在。", 404);
    const versions = (await versionsFor([id])).get(id);
    return { project, versions };
  }

  async function list({ id, search, page }) {
    if (id !== null) {
      if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw invalid("视频作品编号无效。");
      const { project, versions } = await read(Number(id));
      return { projects: [editableProject(project, versions)], hasMore: false };
    }
    const params = new URLSearchParams({ fields: PROJECT_FIELDS, limit: "21", offset: String((page - 1) * 20), sort: "-id" });
    if (search) params.set("search", search);
    const rows = (await request(`/items/video_projects?${params}`)).data;
    const projects = rows.slice(0, 20);
    const versions = await versionsFor(projects.map(project => project.id));
    return { projects: projects.map(project => editableProject(project, versions.get(Number(project.id)))), hasMore: rows.length > 20 };
  }

  async function withCover(file, title, write) {
    const uploaded = file ? await uploadCover(file, title) : null;
    try {
      return await write(uploaded);
    } catch (error) {
      // A timeout may hide a committed write. Only release a newly uploaded cover on a definite rejection.
      if (uploaded && error.directusHttpStatus >= 400 && error.directusHttpStatus < 500) await removeUploadedCover(uploaded);
      throw error;
    }
  }

  async function register(existing, metadata, link, cover) {
    const label = textField(metadata.label, "版本名称", true);
    const current = existing ? (await versionsFor([existing.id])).get(Number(existing.id)) : [];
    if (current.some(row => row.label === label)) throw invalid("此作品已有同名版本，请更换版本名称。", 409);
    const version = {
      type: "custom", processing_mode: "bilibili", label, file_url: link.url,
      hls_url: null, status: "ready", verification_status: null, is_default: metadata.isDefault ?? false,
      notes: metadata.notes, uploaded_at: new Date().toISOString()
    };
    const defaults = version.is_default ? current.filter(row => row.is_default).map(row => ({ id: row.id, is_default: false })) : [];
    const result = await withCover(existing ? null : cover, metadata.title, async coverId => {
      // Directus rolls back the parent and its nested children together. An initial
      // version rejected by the CMS must not leave an empty public project.
      const write = () => {
        if (!existing) return request(`/items/video_projects?fields=${PROJECT_FIELDS}`, {
          method: "POST", body: { ...newVideoProject(metadata, coverId), masters: [version] }
        });
        if (defaults.length) return request(`/items/video_projects/${existing.id}?fields=${PROJECT_FIELDS}`, {
          method: "PATCH", body: { masters: { create: [version], update: defaults } }
        });
        return request("/items/video_masters", { method: "POST", body: { ...version, project_id: existing.id } });
      };
      try { return await write(); }
      catch (error) {
        // Legacy NOT NULL manifests only. Never retry an ambiguous POST.
        if (error.directusValidation?.field !== "hls_url" || error.directusValidation.type !== "nnull") throw error;
        version.hls_url = "";
        return write();
      }
    });
    const project = existing || result.data;
    if (!project?.id || project.slug !== metadata.slug) throw unconfirmed();
    const saved = (await versionsFor([project.id])).get(Number(project.id));
    const master = saved.find(row => row.label === label && embeddedVideo(row)?.url === link.url);
    if (!master?.id || Boolean(master.is_default) !== version.is_default ||
        (version.is_default && saved.some(row => row.id !== master.id && row.is_default))) throw unconfirmed();
    return { status: "ok", sourceKind: "bilibili", project: editableProject(project, saved), master };
  }

  async function save(id, input, cover) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(key => !VIDEO_EDIT_FIELDS.includes(key))) throw invalid("视频资料字段无效。");
    const patch = {};
    if ("title" in input) patch.title = textField(input.title, "标题", true);
    if ("category" in input) patch.category = textField(input.category, "分类") || null;
    if ("description" in input) {
      if (typeof input.description !== "string") throw invalid("视频简介格式无效。");
      patch.description = input.description.trim();
    }
    if ("tags" in input) {
      if (typeof input.tags !== "string") throw invalid("视频标签格式无效。");
      patch.tags = parseTags(input.tags);
    }
    if ("published" in input) patch.published = booleanField(input.published);
    if ("removeCover" in input && booleanField(input.removeCover)) {
      if (cover) throw invalid("不能同时上传和移除封面。");
      patch.cover_image = null;
    }
    const current = await read(id);
    const changes = versionChanges(current.versions, input.versions === undefined ? [] : input.versions, input.defaultMasterId);
    if (!Object.keys(patch).length && !changes.length && !cover) throw invalid("没有需要保存的更改。");
    await withCover(cover, patch.title || current.project.title, coverId => {
      if (coverId) patch.cover_image = coverId;
      return request(`/items/video_projects/${id}?fields=id`, {
        method: "PATCH", body: { ...patch, updated_at: new Date().toISOString(),
          ...(changes.length ? { masters: { update: changes } } : {}) }
      });
    });

    const { project, versions } = await read(id);
    for (const [key, value] of Object.entries(patch)) {
      const stored = key === "published" ? Boolean(project[key]) : project[key];
      if (JSON.stringify(stored) !== JSON.stringify(value)) throw unconfirmed();
    }
    for (const change of changes) {
      const row = versions.find(version => version.id === change.id);
      if (!row || Object.entries(change).some(([key, value]) =>
        (key === "is_default" ? Boolean(row[key]) : row[key]) !== value)) throw unconfirmed();
    }
    return editableProject(project, versions);
  }

  return {
    list,
    // File uploads, link registration and editor changes share one default-version decision per project.
    mutate: serialize,
    register: (project, metadata, link, cover) => serialize(project?.id ?? metadata.slug, () => register(project, metadata, link, cover)),
    save: (id, input, cover) => serialize(id, () => save(id, input, cover))
  };
}

module.exports = { createVideoProjects, newVideoProject, VIDEO_EDIT_FIELDS };
