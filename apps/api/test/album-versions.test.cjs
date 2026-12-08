const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { normalizeHdrTransfer, validateHdrProbe, validateSdrProbe } = require("../src/album-utils.cjs");

// Exercise the route handler with a disposable photo and an in-memory CMS boundary.
function setup() {
  const source = readFileSync(path.join(__dirname, "../src/server.cjs"), "utf8");
  const photo = { id: 5, sdr_image: { id: "base" }, hdr_image: "hdr", renditions: [] };
  let response;
  const events = [];
  const api = vm.createContext({
    withAlbumMutation: async (_key, work) => { events.push("lock"); try { return await work(); } finally { events.push("unlock"); } },
    crypto: require("node:crypto"), normalizeHdrTransfer, validateHdrProbe, validateSdrProbe,
    httpError: (status, message) => Object.assign(new Error(message), { status }),
    directusLogin: async () => "fixture",
    getAlbumPhoto: async () => photo, readJsonBody: async req => req.body,
    serializeManagedPhoto: value => value, sendJson: (_res, _status, body) => { response = body; },
    imageLibrary: { batch: () => ({ created: new Set(), upload: async (_token,file) => { events.push("upload"); return file.id; }, release: async () => {} }) },
    parseAlbumMultipart: async req => ({ files: { sdrFiles: [req.file], hdrFiles: [] }, fields: { manifest: JSON.stringify(req.body) }, tempDir: "fixture" }),
    fsp: { rm: async () => {} },
    probeAlbumImage: async () => ({ width: 320, height: 200, codec_name: "mjpeg", nb_frames: "1" }),
    directusRequest: async (url, _token, init) => {
      if (url === "/items/album_photos/5") return {};
      if (url === "/items/album_photo_renditions" && init.method === "POST") {
        photo.renditions.push({ ...init.body, id: photo.renditions.length + 1 });
      } else {
        const row = photo.renditions.find(row => url === "/items/album_photo_renditions/" + row.id);
        assert.ok(row);
        Object.assign(row, init.body);
      }
      return {};
    }
  });
  vm.runInContext(source.match(/^const SDR_VERSION_COLOR = .*$/m)[0], api);
  for (const name of ["directusFileId","versionMetadata","versionColor","handlePhotoVersion"]) {
    const declaration = source.match(new RegExp("^(?:async )?function " + name + "\\([\\s\\S]*?^}", "m"));
    vm.runInContext(declaration[0], api);
  }
  const submit = async (method,body,file) => {
    await api.handlePhotoVersion({method,body,file}, {}, "1", "5");
    return response.photo;
  };
  return { submit, photo, events };
}

test("an author names legacy originals in place and adds independent versions with shared tags", async () => {
  const { submit, photo, events } = setup();
  await submit("PATCH", {fileId:"base",name:"基础版"});
  await submit("PATCH", {fileId:"base",name:"原始素材",tags:["Log"," Log "]});
  assert.equal(photo.renditions.length,1);
  assert.equal(photo.renditions[0].file,"base");
  assert.deepEqual([...photo.renditions[0].tags],["Log"]);
  for (const id of ["V1","V2"]) await submit("POST",{name:id,tags:["SDR"]},{id});
  assert.deepEqual(photo.renditions.map(row=>row.version_name),["原始素材","V1","V2"]);
  // Every version row records its colour encoding; these fixtures are SDR.
  assert.deepEqual(photo.renditions.map(row => row.transfer), ["srgb","srgb","srgb"]);
  // The upload finishes before the album's mutation lock is taken.
  assert.deepEqual(events.slice(-3), ["upload","lock","unlock"]);
  await assert.rejects(submit("PATCH",{fileId:"unrelated",name:"无关"}),{status:404});
  await assert.rejects(submit("POST",{name:"  "},{id:"V3"}),{status:400});
  await assert.rejects(submit("POST",{name:"重复"},{id:"V2"}),{status:409});
  assert.equal(photo.renditions.length,3);
});
