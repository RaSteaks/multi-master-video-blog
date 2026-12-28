const { isArticleUpload, articleAssetReference } = require("./asset-access.cjs");

const pageSize = 8;
const lookahead = pageSize + 1;
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const cursorPattern = new RegExp(`^(undated|\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z?)~(${uuid})$`, "i");

function parseGalleryCursor(value) {
  if (value === null) return null;
  const match = cursorPattern.exec(value);
  if (match?.[1] === "undated") return { uploaded_on: null, id: match[2].toLowerCase() };
  const second = match?.[1].slice(0, 19);
  const millis = Date.parse(second + "Z");
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 19) !== second) {
    throw Object.assign(new Error("图库分页位置无效。"), { statusCode: 400 });
  }
  return { uploaded_on: second + (match[1].endsWith("Z") ? "Z" : ""), id: match[2].toLowerCase() };
}

function compareFiles(a, b) {
  const left = a.uploaded_on?.slice(0, 19) || "";
  const right = b.uploaded_on?.slice(0, 19) || "";
  if (left !== right) return left < right ? 1 : -1;
  return a.id < b.id ? 1 : a.id === b.id ? 0 : -1;
}

function nextSecond(timestamp) {
  const utc = timestamp.endsWith("Z");
  const next = new Date(Date.parse(utc ? timestamp : timestamp + "Z") + 1000);
  return next.toISOString().slice(0, 19) + (utc ? "Z" : "");
}

function references(posts) {
  const ids = new Set();
  // Keep the same whole-ID boundary as the asset endpoint, including links with presets.
  const reference = articleAssetReference(`(${uuid})`, "g");
  for (const post of posts) for (const match of (post.content || "").matchAll(reference)) ids.add(match[1]);
  return ids;
}

/** Each source returns its newest distinct readable originals. The union can then be paged
 * without counting private candidates or paginating repeated usages of the same file. */
async function browseImageGallery({ request, token, types, storageLocations, publicAssetIds, access, cursor, signal, videoCovers }) {
  const eligible = { type: { _in: types }, filename_disk: { _nnull: true } };
  if (storageLocations) eligible.storage = { _in: storageLocations };
  const published = { published: { _eq: true } };
  const photo = access.media ? {} : { ...published, album_id: published };
  const best = new Map();
  let undated = cursor?.uploaded_on === null;

  await collect();
  if (!undated && best.size < lookahead) {
    // Imported CMS rows can have original bytes without an upload timestamp. Keep them
    // after dated files on both SQLite and PostgreSQL, which sort nulls differently.
    const legacy = await read("/files", { filter: JSON.stringify({ ...eligible, uploaded_on: { _null: true } }), fields: "id", limit: 1 });
    if (legacy?.length) { undated = true; await collect(); }
  }
  const sorted = [...best.values()].sort(compareFiles);
  const last = sorted[pageSize - 1];
  return { ids: sorted.slice(0, pageSize).map(file => file.id),
    nextCursor: sorted.length > pageSize ? (last.uploaded_on || "undated") + "~" + last.id : null };

  function retain(files) {
    for (const file of files) best.set(file.id, file);
    const sorted = [...best.values()].sort(compareFiles);
    for (const file of sorted.slice(lookahead)) best.delete(file.id);
  }

  // Read the owning collection with the service account's real field and row permissions.
  // A collection denial contributes no grant. An instance-wide license lock fails the whole page.
  async function read(route, params) {
    signal?.throwIfAborted();
    try { return (await request(route + "?" + new URLSearchParams(params), token, { signal })).data; }
    catch (error) {
      if (error.directusLicenseLocked) throw error;
      if ([403, 404].includes(error.directusHttpStatus || error.statusCode)) return null;
      throw error;
    }
  }

  async function source(route, field, owner, fileFilter = {}, markerField, limit = lookahead) {
    const prefix = field ? field + "." : "";
    const fields = ["id", "uploaded_on", ...(markerField ? [markerField] : [])].map(name => prefix + name).join(",");
    const found = new Map();
    const before = undated && cursor?.uploaded_on ? null : cursor;
    const floor = best.size === lookahead ? [...best.values()].sort(compareFiles)[pageSize] : null;
    const base = { ...eligible, uploaded_on: { _null: undated }, ...fileFilter };

    async function batch(conditions, sort, offset = 0) {
      const file = conditions.length ? { _and: [base, ...conditions] } : base;
      const rows = await read(route, { filter: JSON.stringify(field ? { ...owner, [field]: file } : file),
        fields, sort, limit, offset });
      const files = (field ? rows?.map(row => row[field]) : rows)?.filter(item => item?.id &&
        (undated ? item.uploaded_on === null : Number.isFinite(Date.parse(item.uploaded_on)))) ?? [];
      // Some Directus drivers store subsecond precision but expose only whole seconds.
      // Use the same second/UUID ordering for files returned by every owner collection.
      const distinct = new Map(files.map(item => [item.id, { ...item,
        uploaded_on: item.uploaded_on?.replace(/\.\d+(?=Z?$)/, "") ?? null }]));
      return { files: [...distinct.values()], rows: rows ?? [] };
    }

    function accept(files) {
      for (const item of files) {
        if ((!before || compareFiles(item, before) > 0) && (!floor || compareFiles(item, floor) < 0) &&
            (!markerField || isArticleUpload(item))) found.set(item.id, item);
      }
    }

    // UUID fields support sorting and exclusion in Directus, but not range filters.
    // Within one timestamp, sort by ID, skip IDs up to the cursor, and skip repeated
    // usages as a group. The local offset only handles masked rows or very large ties.
    async function readTie(second) {
      const range = second ? [{ uploaded_on: { _gte: second } }, { uploaded_on: { _lt: nextSecond(second) } }] : [];
      const omitted = new Set();
      let offset = 0;
      while (found.size < limit) {
        const filters = omitted.size ? [...range, { id: { _nin: [...omitted] } }] : range;
        const { files, rows } = await batch(filters, `-${prefix}id`, offset);
        accept(files);
        if (rows.length < limit || (floor && files.length && compareFiles(files.at(-1), floor) >= 0)) break;
        const skip = new Set(files.slice(0, 48 - omitted.size).map(item => item.id));
        for (const id of skip) omitted.add(id);
        offset += rows.filter(row => !skip.has((field ? row[field] : row)?.id)).length;
      }
    }

    if (undated) {
      await readTie(null);
    } else {
      let upper = before && nextSecond(before.uploaded_on);
      let offset = 0;
      while (found.size < limit) {
        const range = [];
        if (upper) range.push({ uploaded_on: { _lt: upper } });
        if (floor) range.push({ uploaded_on: { _gte: floor.uploaded_on } });
        const { files, rows } = await batch(range, `-${prefix}uploaded_on,-${prefix}id`, offset);
        if (rows.length < limit) { accept(files); break; }
        if (!files.length) { offset += rows.length; continue; }
        const second = files.at(-1).uploaded_on;
        accept(files.filter(item => item.uploaded_on !== second));
        await readTie(second);
        // All rows in that second have now been considered in a deterministic order.
        upper = second;
        offset = 0;
        if (floor && second === floor.uploaded_on) break;
      }
    }
    return [...found.values()].sort(compareFiles).slice(0, limit);
  }

  async function tagged(route, field, owner, fileFilter = {}, limit = lookahead) {
    // A service can read the legacy description but lack the newer provenance field.
    const parts = await Promise.all([
      source(route, field, owner, { ...fileFilter, article_upload: { _eq: true } }, "article_upload", limit),
      source(route, field, owner, { ...fileFilter, description: { _istarts_with: "article-image:" } }, "description", limit),
    ]);
    return [...new Map(parts.flat().map(file => [file.id, file])).values()].sort(compareFiles).slice(0, limit);
  }

  async function collect() {
    const post = access.article ? {} : published;
    const media = access.media ? {} : published;
    const sources = [
      source("/items/posts", "cover_image", post), source("/items/posts", "backgroundimage", post),
      source("/items/albums", "cover_image", media),
      source("/items/album_photos", "sdr_image", photo), source("/items/album_photos", "hdr_image", photo),
      source("/items/album_photo_renditions", "file", access.media ? {} : { photo_id: photo }),
    ];
    // Video uploads have a direct project relation and no article provenance tag.
    if (videoCovers) sources.push(source("/items/video_projects", "cover_image", media));
    if (access.article) sources.push(tagged("/files", null, {}));
    retain((await Promise.all(sources)).flat());

    if (!access.article) {
      // With separate author credentials, an article original also needs a currently readable
      // usage. Structured covers are cheap ordered sources even for very large photo catalogs.
      const settings = await read("/items/site_settings", { fields: "background_image,background_images.directus_files_id" });
      const explicit = new Set(publicAssetIds);
      if (settings?.background_image) explicit.add(settings.background_image);
      for (const row of settings?.background_images || []) if (row.directus_files_id) explicit.add(row.directus_files_id);
      const extra = [tagged("/items/external_projects", "cover_image", media)];
      if (!videoCovers) extra.push(tagged("/items/video_projects", "cover_image", media));
      retain((await Promise.all(extra)).flat());
      await includeTaggedIds([...explicit]);
      await includePublishedImages();
    }
  }


  async function includeTaggedIds(ids) {
    for (let start = 0; start < ids.length; start += 48) {
      retain(await tagged("/files", null, {}, { id: { _in: ids.slice(start, start + 48) } }));
    }
  }

  async function includePublishedImages() {
    // Markdown has no file FK. In a photo-only library this existence check avoids
    // inspecting private article uploads altogether.
    const filter = { ...published, content: { _contains: "/api/assets/" } };
    const posts = await read("/items/posts", { filter: JSON.stringify(filter), fields: "id", sort: "id", limit: 1 });
    if (!posts?.length) return;
    const sampleSize = 32;
    const sample = await tagged("/files", null, {}, {}, sampleSize);
    retain(await publishedMatches(sample));
    const floor = [...best.values()].sort(compareFiles)[pageSize];
    if (sample.length < sampleSize || (floor && compareFiles(sample.at(-1), floor) >= 0)) return;
    // Sparse matches: walk only currently published posts, not an arbitrarily long run
    // of private files. File ranges stay bounded by the best visible page found so far.
    let after = 0;
    for (;;) {
      const owners = await read("/items/posts", { filter: JSON.stringify({ ...filter, id: { _gt: after } }),
        fields: "id,content", sort: "id", limit: 4 });
      if (!owners?.length) return;
      await includeTaggedIds([...references(owners)]);
      if (owners.length < 4) return;
      after = owners.at(-1).id;
    }
  }

  async function publishedMatches(files) {
    const pending = new Set(files.map(file => file.id));
    let after = 0;
    while (pending.size) {
      const filter = { ...published, id: { _gt: after },
        _or: [...pending].map(id => ({ content: { _contains: `/api/assets/${id}` } })) };
      const posts = await read("/items/posts", { filter: JSON.stringify(filter), fields: "id,content", sort: "id", limit: 4 });
      if (!posts?.length) break;
      for (const id of references(posts)) pending.delete(id);
      if (posts.length < 4) break;
      after = posts.at(-1).id;
    }
    return files.filter(file => !pending.has(file.id));
  }
}

module.exports = { browseImageGallery, parseGalleryCursor };
