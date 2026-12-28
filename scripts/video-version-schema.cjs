// Release readiness is read-only. Directus may return 200 for a field whose
// UI metadata or inverse relation still belongs to the previous schema.
async function verifyVideoVersionSchema(read) {
  const field = async (collection, name) => (await read(`/fields/${collection}/${name}`)).data;
  const storage = await field("video_masters", "storage_target");
  const manifest = await field("video_masters", "hls_url");
  const modes = await field("video_masters", "processing_mode");
  const inverse = await field("video_projects", "masters");
  const relation = (await read("/relations/video_masters/project_id")).data;
  if (storage?.field !== "storage_target" || manifest?.schema?.is_nullable !== true || manifest.meta?.required ||
      !modes?.meta?.options?.choices?.some(choice => choice.value === "bilibili") || inverse?.field !== "masters" ||
      relation?.related_collection !== "video_projects" || relation.meta?.one_field !== "masters") {
    throw new Error("Video version schema is incomplete. Apply the reviewed schema upgrade before starting API or Web.");
  }
}

module.exports = { verifyVideoVersionSchema };
