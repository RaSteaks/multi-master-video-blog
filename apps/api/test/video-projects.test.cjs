const assert = require("node:assert/strict");
const test = require("node:test");
const { createVideoProjects } = require("../src/video-projects.cjs");
const { parseBilibiliVideo } = require("../../../shared/bilibili-video.cjs");
const { readVideoVersions } = require("../../../shared/video-versions.cjs");

const metadata = { title: "Only link", slug: "only-link", published: true, label: "Main", isDefault: true };
const link = parseBilibiliVideo("https://www.bilibili.com/video/BV1B7411m7LV/?p=2&t=65");
const version = { id: 8, project_id: 25, label: "Main", type: "custom", processing_mode: "bilibili",
  status: "ready", is_default: true, verification_status: null, file_url: link.url };

test("a successful project POST cannot report success without the exact playable version on readback", async () => {
  for (const rows of [[], [{ ...version, project_id: 26 }], [{ ...version, status: "archived" }],
    [{ ...version, verification_status: "quarantine" }], [{ ...version, is_default: false }],
    [{ ...version, file_url: link.url.replace("p=2", "p=1") }]]) {
    let writes = 0;
    const api = createVideoProjects({
      request: async (path, options) => {
        if (options?.method === "POST") {
          writes++;
          return { data: { id: 25, slug: metadata.slug, masters: [version] } };
        }
        assert.equal(new URL(path, "http://fixture").pathname, "/items/video_masters");
        return { data: rows };
      }
    });
    await assert.rejects(api.register(null, metadata, link), { statusCode: 502 });
    assert.equal(writes, 1);
  }
});

test("an uncertain creation never retries or discards a possibly referenced cover", async () => {
  const errors = [Object.assign(new Error("response lost"), { directusAmbiguous: true }),
    Object.assign(new Error("label rejected"), { directusHttpStatus: 400 })];
  for (const error of errors) {
    const removed = [];
    let writes = 0;
    const api = createVideoProjects({
      request: async () => { writes++; throw error; },
      uploadCover: async () => "fresh-cover",
      removeUploadedCover: async id => removed.push(id)
    });
    await assert.rejects(api.register(null, metadata, link, {}), error);
    assert.equal(writes, 1);
    assert.deepEqual(removed, error.directusAmbiguous ? [] : ["fresh-cover"]);
  }
});

test("version reads batch visible project IDs, cross a CMS page boundary and ignore unrelated rows", async () => {
  const calls = [];
  const first = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, project_id: 25 }));
  const map = await readVideoVersions([25, 31, 42], "id,project_id", async path => {
    const params = new URL(path, "http://fixture").searchParams;
    calls.push([params.get("filter[project_id][_in]"), params.get("offset")]);
    if (calls.length === 1) return first;
    return [{ id: 101, project_id: "31" }, { id: 102, project_id: 200 }];
  });
  assert.deepEqual(calls, [["25,31,42", "0"], ["25,31,42", "100"]]);
  assert.equal(map.get(25).length, 100);
  assert.deepEqual(map.get(31), [{ id: 101, project_id: "31" }]);
  assert.deepEqual(map.get(42), []);
  assert.equal(map.has(200), false);
  assert.equal((await readVideoVersions([], "id", assert.fail)).size, 0);
});
