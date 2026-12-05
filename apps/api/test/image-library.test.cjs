const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createImageLibrary } = require("../src/image-library.cjs");

// Exercise cleanup in the gap between obtaining a file ID and committing its
// next owner. The integration suite covers the actual CMS filters and storage.
test("a concurrent borrow defers rollback until its own write outcome is known", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "image-library-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from("immutable original");
  const file = { tempPath: path.join(dir, "original"), mimeType: "image/jpeg", size: bytes.length };
  await fs.writeFile(file.tempPath, bytes);
  const tag = "article-image:00000000-0000-4000-8000-000000000001";

  for (const [outcome, borrowerFirst] of [
    ["committed", false], ["committed", true], ["failed", false], ["failed", true], ["uncertain", false], ["uncertain", true],
  ]) {
    await t.test(outcome + (borrowerFirst ? " borrower releases first" : " creator rolls back first"), async () => {
      let stored, hasPost = false, uploads = 0, reads = 0, heads = 0;
      const library = createImageLibrary({
        publicAssetIds: new Set(),
        uploadFile: async () => {
          uploads++;
          stored = { id: "image", filesize: bytes.length, filename_disk: "image.jpg", description: tag,
            uploaded_on: "2026-01-01T10:00:00Z", modified_on: "2026-01-01T10:01:00Z" };
          return stored.id;
        },
        fetchOriginal: async (token, id, method) => {
          if (method === "HEAD") { heads++; return new Response(null); }
          reads++; return new Response(bytes);
        },
        request: async (route, token, options = {}) => {
          const url = new URL(route, "http://fixture.invalid");
          if (url.pathname === "/files") return { data: stored ? [stored] : [] };
          if (url.pathname === "/policies/me/globals") return { data: { admin_access: true } };
          if (url.pathname === "/relations") return { data: [{ collection: "directus_users", field: "avatar", related_collection: "directus_files" }] };
          if (url.pathname === "/files/image") {
            if (options.method === "PATCH") Object.assign(stored, options.body);
            if (options.method === "DELETE") stored = null;
            return { data: stored };
          }
          if (url.pathname === "/items/site_settings") return { data: {} };
          return { data: url.pathname === "/items/posts" && hasPost ? [{ id: 1 }] : [] };
        }
      });
      const first = library.batch(), second = library.batch();
      const options = { reconciliationTag: tag };
      const [id, borrowed] = await Promise.all([first.upload("token", file, "Cover", options), second.upload("token", file, "Album", { storageKind: "album" })]);
      assert.equal(borrowed, id);
      assert.equal(uploads, 1);
      assert.deepEqual([...first.created], [id]);
      assert.equal(second.created.size, 0);
      assert.equal(await second.upload("token", file, "Inline", options), id);
      assert.equal(reads, 1, "a verified stable original reuses its persisted fingerprint");
      assert.equal(heads, 1, "a cached match still checks the storage object");
      if (borrowerFirst) {
        hasPost = outcome === "committed";
        await second.release(outcome === "uncertain");
        // Even a cleanup resumed after release retains the creator's decision.
        await first.release();
        await first.discard("token", id);
      } else {
        await first.discard("token", id);
        await first.release();
        assert.ok(stored, "the pending writer still owns a claim");
        hasPost = outcome === "committed";
        await second.release(outcome === "uncertain");
      }
      assert.equal(Boolean(stored), outcome !== "failed");
    });
  }
});

test("a policy-filtered catalog cannot authorize physical deletion", async () => {
  const calls = [];
  const library = createImageLibrary({ publicAssetIds: new Set(), request: async (route, token, options) => {
    calls.push(options?.method || "GET");
    if (route.startsWith("/files?")) return { data: [{ filesize: 20 }] };
    if (route === "/policies/me/globals") return { data: { admin_access: false } };
    throw new Error("unexpected request");
  } });
  await assert.rejects(library.removeIfUnused("token", "sample"), /Cannot verify all CMS file references/);
  assert.deepEqual(calls, ["GET", "GET"]);
});

test("preflight pins a readable exact copy even when an older private copy matches first", async () => {
  const bytes = Buffer.from("the same image bytes");
  const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const uploaded = "2026-01-01T10:00:00Z";
  const files = ["private", "readable"].map(id => ({ id, filename_disk: id, article_upload: true, uploaded_on: uploaded }));
  files[0].image_fingerprint = `${uploaded}|${digest}`;
  const library = createImageLibrary({
    request: async () => ({ data: files }),
    fetchOriginal: async (_token, _id, method) => new Response(method === "HEAD" ? null : bytes),
  });
  const descriptor = { size: bytes.length, mimeType: "image/png", sha256: digest };
  assert.deepEqual(await library.check("test", descriptor, undefined, id => id === "readable"), { exists: true, previewId: "readable" });
  assert.deepEqual(await library.check("test", descriptor, undefined, () => false), { exists: true });
});

test("a Directus license lock fails the gallery page even on an optional collection", async () => {
  const lock = Object.assign(new Error("License locked"), { directusHttpStatus: 403, directusLicenseLocked: true });
  const library = createImageLibrary({ request: async route => {
    if (route.startsWith("/items/album_photo_renditions")) throw lock;
    return { data: [] };
  } });
  await assert.rejects(library.browse("test", null, ["image/png"], { article: true, media: true }), error => error === lock);
});

test("one cold page reads each owner source in bulk, including when optional sources deny access", async () => {
  const files = Array.from({ length: 8 }, (_, i) => ({
    id: `00000000-0000-4000-8000-00000000000${8 - i}`, uploaded_on: "2026-12-01T00:00:00.000Z",
  }));
  const calls = [];
  const library = createImageLibrary({ request: async route => {
    const params = new URL(route, "http://fixture.invalid").searchParams;
    calls.push(route);
    if (route.startsWith("/items/album_photo_renditions")) throw Object.assign(new Error("Restricted collection"), { directusHttpStatus: 403 });
    if (params.get("sort") === "-sdr_image.uploaded_on,-sdr_image.id") return { data: files.map(sdr_image => ({ sdr_image })) };
    return { data: [] };
  } });
  const page = await library.browse("test", null, ["image/png"], { article: true, media: true });
  assert.deepEqual(page, { ids: files.map(file => file.id), nextCursor: null });
  assert.ok(calls.length <= 9, `Cold page required ${calls.length} CMS reads`);
  assert.ok(calls.every(route => !route.startsWith("/files/")));
});
