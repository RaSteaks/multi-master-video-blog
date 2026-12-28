const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { isArticleUpload } = require("./asset-access.cjs");
const { browseImageGallery } = require("./image-gallery.cjs");
const { createKeyedQueue } = require("./task-limiter.cjs");

const uploadTag = /^(?:album-upload:[0-9a-f-]{36}:\d+:(?:sdr|hdr|pq|hlg)|album-hdr:\d+:\d+:[0-9a-f-]{36}|article-upload:[0-9a-f-]{36})$/i;

async function sha256(stream, size) {
  const hash = createHash("sha256");
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > size) break;
    hash.update(chunk);
  }
  return length === size ? hash.digest("hex") : null;
}

/** Share originals between article and album usages. Directus remains the durable catalog. */
function createImageLibrary({ request, uploadFile, fetchOriginal, publicAssetIds, storageLocations }) {
  const bySize = createKeyedQueue();
  const holders = new Map();

  async function lookup(token, file, readDigest, { uploadKind, signal, acceptMatch, videoCovers }) {
    const query = new URLSearchParams({
      "filter[filesize][_eq]": String(file.size), "filter[type][_eq]": file.mimeType,
      fields: "id,description,article_upload,image_fingerprint,uploaded_on,modified_on,filename_disk",
      sort: "uploaded_on,id", limit: "50"
    });
    // Read-only video previews can span local and OSS covers. Publishing through
    // articles or albums still reuses originals only in the configured locations.
    if (storageLocations && !videoCovers) query.set("filter[storage][_in]", storageLocations.join(","));
    let incoming;
    for (let offset = 0; ; offset += 50) {
      query.set("offset", String(offset));
      const { data } = await request(`/files?${query}`, token, { signal });
      for (const candidate of data) {
        signal?.throwIfAborted();
        if (!candidate.filename_disk) continue;
        // Older CMS selections and film scans can lack a pipeline tag. Adopt
        // those only from actual file relations, never from a hand-typed URL.
        const managed = isArticleUpload(candidate) || uploadTag.test(candidate.description) || candidate.image_fingerprint;
        if (!managed && !(await hasUploadOwner(token, candidate.id, signal, videoCovers))) continue;
        // A size-only probe can rule out a match. A candidate only means the
        // browser must supply a full digest before we can confirm existence.
        if (!readDigest) return candidate;
        incoming ??= await readDigest();
        if (!incoming) throw Object.assign(new Error("Image size changed while reading the upload."), { statusCode: 400 });
        // Directus renews uploaded_on on replacement, but SQLite exposes it to
        // the second. Only a digest observed *after* that second may be cached.
        const prefix = candidate.uploaded_on && `${candidate.uploaded_on}|`;
        let digest = prefix && candidate.image_fingerprint?.startsWith(prefix)
          ? candidate.image_fingerprint.slice(prefix.length) : null;
        if (/^[a-f0-9]{64}$/.test(digest || "")) {
          // A catalog revision can survive loss of the object. HEAD uses the same
          // authenticated original route as GET without downloading a verified hit.
          if (digest === incoming) {
            const original = await fetchOriginal(token, candidate.id, "HEAD", signal);
            const length = original?.headers.get("content-length");
            if (!original || (length != null && Number(length) !== file.size)) continue;
          }
        } else {
          const original = await fetchOriginal(token, candidate.id, "GET", signal);
          if (!original?.body) continue;
          digest = await sha256(original.body, file.size);
          if (!digest) continue;
          // A later CMS metadata timestamp proves the original upload's clock
          // tick has passed, independent of the API host's clock or time zone.
          // An unversioned digest gets rechecked on the next same-size upload.
          const stableRevision = Date.parse(candidate.modified_on) > Date.parse(candidate.uploaded_on);
          if (uploadKind) await request(`/files/${candidate.id}`, token, {
            method: "PATCH", body: { image_fingerprint: stableRevision ? prefix + digest : digest }
          });
        }
        if (digest === incoming && (!acceptMatch || await acceptMatch(candidate.id))) return candidate;
      }
      if (data.length < 50) return null;
    }
  }

  async function check(token, file, signal, canPreview, { videoCovers = false } = {}) {
    const readDigest = file.sha256 === undefined ? undefined : () => file.sha256;
    let found = false;
    const match = await lookup(token, file, readDigest, { signal, videoCovers, acceptMatch: canPreview && (id => {
      // A private duplicate confirms existence. Keep looking for a copy this author may see.
      found = true;
      return canPreview(id);
    }) });
    if (match && !readDigest) return { needsHash: true };
    return match && canPreview ? { exists: true, previewId: match.id } : { exists: found || Boolean(match) };
  }

  function browse(token, cursor, types, access, signal, { videoCovers = false } = {}) {
    return browseImageGallery({ request, token, types, storageLocations: videoCovers ? undefined : storageLocations,
      publicAssetIds, access, cursor, signal, videoCovers });
  }

  async function hasUploadOwner(token, id, signal, videoCovers) {
    const eq = { _eq: id };
    const owners = [
      ["album_photos", { _or: [{ sdr_image: eq }, { hdr_image: eq }] }],
      ["album_photo_renditions", { file: eq }],
      ["albums", { cover_image: eq }],
      ["posts", { _or: [{ cover_image: eq }, { backgroundimage: eq }] }]
    ];
    if (videoCovers) owners.unshift(["video_projects", { cover_image: eq }]);
    for (const [collection, filter] of owners) {
      const params = new URLSearchParams({ filter: JSON.stringify(filter), fields: "id", limit: "1" });
      try {
        if ((await request(`/items/${collection}?${params}`, token, { signal })).data.length) return true;
      } catch (error) {
        // An inaccessible collection cannot qualify a legacy file for adoption.
        if ([403, 404].includes(error.directusHttpStatus || error.statusCode)) continue;
        throw error;
      }
    }
    return false;
  }

  async function hasCmsReference(token, id) {
    // Directus filters both /relations and item reads by the caller's policies.
    // A partial catalog cannot prove absence, even when every query returns 200.
    const globals = (await request("/policies/me/globals", token)).data;
    if (globals?.admin_access !== true) throw new Error("Cannot verify all CMS file references with this service account.");
    const relations = (await request("/relations", token)).data;
    const owners = new Map();
    for (const relation of relations) {
      const discriminator = relation.meta?.one_collection_field;
      const allowed = relation.meta?.one_allowed_collections;
      if (relation.related_collection !== "directus_files" &&
          !(discriminator && (!allowed?.length || allowed.includes("directus_files")))) continue;
      const fields = owners.get(relation.collection) || [];
      fields.push({ name: relation.field, discriminator });
      owners.set(relation.collection, fields);
    }
    // The system catalog includes non-FK relations such as directus_users.avatar.
    if (!owners.get("directus_users")?.some(field => field.name === "avatar")) throw new Error("Incomplete CMS file relation catalog.");
    for (const [collection, fields] of owners) {
      const filters = fields.map(({ name, discriminator }) => discriminator
        ? { [discriminator]: { _eq: "directus_files" }, [name + ":directus_files"]: { id: { _eq: id } } }
        : { [name]: { _eq: id } });
      const params = new URLSearchParams({ filter: JSON.stringify({ _or: filters }), limit: "1",
        fields: fields.flatMap(field => [field.name, ...(field.discriminator ? [field.discriminator] : [])]).join(",") });
      const route = collection.startsWith("directus_") ? "/" + collection.slice(9) : "/items/" + encodeURIComponent(collection);
      const { data } = await request(`${route}?${params}`, token);
      if (Array.isArray(data)) {
        if (data.length) return true;
      } else {
        // A singleton with no matching record returns its defaults, omitting
        // nullable fields altogether. A matching row returns the selected IDs.
        if (!data || typeof data !== "object") throw new Error(`Incomplete CMS reference check for ${collection}.`);
        if (fields.some(field => data[field.name] === id && (!field.discriminator || data[field.discriminator] === "directus_files"))) return true;
      }
    }
    const markdown = new URLSearchParams({ filter: JSON.stringify({ content: { _icontains: `/assets/${id}` } }), fields: "id", limit: "1" });
    return (await request(`/items/posts?${markdown}`, token)).data.length > 0;
  }

  async function removeIfUnused(token, id, decision = holders.get(id)) {
    if (publicAssetIds.has(id) || decision?.preserve) return;
    const query = new URLSearchParams({ "filter[id][_eq]": id, fields: "filesize", limit: "1" });
    const { data } = await request(`/files?${query}`, token);
    if (!data.length) return;
    await bySize(Number(data[0].filesize), async () => {
      const holder = holders.get(id);
      if (holder) {
        // The next owner may still be between obtaining the ID and saving its row.
        holder.cleanupToken = token;
        return;
      }
      // Check drafts as well as published content. Failed ownership queries must
      // propagate to the caller's existing cleanup/retry path.
      if (decision?.preserve || await hasCmsReference(token, id)) return;
      await request(`/files/${id}`, token, { method: "DELETE" });
    });
  }

  function batch() {
    const claims = new Map();
    const created = new Set();
    const articleGrants = new Set();
    let reused = 0;
    async function upload(token, file, title, options) {
      return bySize(file.size, async () => {
        const match = await lookup(token, file, () => sha256(createReadStream(file.tempPath), file.size), {
          uploadKind: options.storageKind || "article"
        });
        let id = match?.id;
        if (id) {
          reused++;
        } else {
          id = await uploadFile(token, file, title, options);
          created.add(id);
        }
        if (options.storageKind !== "album" && !isArticleUpload(match)) articleGrants.add(id);
        if (!claims.has(id)) {
          const holder = holders.get(id) || { count: 0 };
          holder.count++;
          holders.set(id, holder);
          claims.set(id, { holder, active: true });
        }
        return id;
      });
    }
    async function finishClaim(id, claim) {
      claim.active = false;
      const holder = claim.holder;
      if (--holder.count > 0) return;
      holders.delete(id);
      if (holder.cleanupToken && !holder.preserve) await removeIfUnused(holder.cleanupToken, id, holder);
    }

    // Record the creator's cleanup decision before releasing its claim. Even
    // a later rollback still sees the outcome of overlapping borrowers.
    async function discard(token, id) {
      const claim = claims.get(id);
      if (!claim?.active) return removeIfUnused(token, id, claim?.holder);
      claim.holder.cleanupToken = token;
      await finishClaim(id, claim);
    }
    function retainUnconfirmed(ids = claims.keys()) {
      for (const id of ids) {
        const claim = claims.get(id);
        if (claim) claim.holder.preserve = true;
      }
    }
    async function release(preserve = false) {
      if (preserve) retainUnconfirmed();
      for (const [id, claim] of claims) {
        if (!claim.active) continue;
        try { await finishClaim(id, claim); }
        catch (error) { console.error(`[images] Could not clean up ${id}: ${error.message}`); }
      }
    }
    return { upload, created, release, discard, retainUnconfirmed, articleGrants, usage: () => ({ created: created.size, reused }) };
  }
  return { batch, check, browse, removeIfUnused };
}

module.exports = { createImageLibrary };
