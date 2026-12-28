const { parseBilibiliVideo } = require("./bilibili-video.cjs");

function acceptsBilibiliLink(master) {
  return master.processing_mode === "bilibili" && master.status === "ready" &&
    master.verification_status == null && master.type === "custom";
}

function embeddedVideo(master) {
  if (!acceptsBilibiliLink(master)) return null;
  // CMS editors can also change links. Never pass a stored URL straight to an iframe.
  return parseBilibiliVideo(master.file_url);
}

function isPlayableMaster(master) {
  if (master.processing_mode === "bilibili") return Boolean(embeddedVideo(master));
  return master.verification_status === "ready" && Boolean(master.hls_url?.trim());
}

// Use the persisted foreign key on both sides of an upload. A reverse "masters"
// alias may be missing or empty on an older CMS, even when the child row exists.
// Only group rows for projects already visible to this reader.
async function readVideoVersions(projectIds, fields, read) {
  const versions = new Map(projectIds.map(id => [Number(id), []]));
  if (!versions.size) return versions;
  const params = new URLSearchParams({
    fields, "filter[project_id][_in]": [...versions.keys()].join(","),
    sort: "id", limit: "100"
  });
  for (let offset = 0; ; offset += 100) {
    params.set("offset", String(offset));
    const rows = await read(`/items/video_masters?${params}`);
    for (const master of rows) versions.get(Number(master.project_id))?.push(master);
    if (rows.length < 100) break;
  }
  // Legacy null sort orders mean zero, independent of the database's NULL order.
  for (const rows of versions.values()) {
    rows.sort((left, right) => (left.sort_order ?? 0) - (right.sort_order ?? 0) || left.id - right.id);
  }
  return versions;
}

module.exports = { acceptsBilibiliLink, embeddedVideo, isPlayableMaster, readVideoVersions };
