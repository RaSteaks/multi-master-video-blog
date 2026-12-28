const assert = require("node:assert/strict");
const test = require("node:test");
const { createHomePortfolio } = require("../src/home-portfolio.cjs");

// A minimal Directus stand-in: one settings singleton, published album 1 and 2,
// and photos 11 (published) and 12 (draft) in album 1.
function fixture(homePortfolio) {
  const state = { home_portfolio: homePortfolio };
  const albums = [{ id: 1, title: "A", published: true }, { id: 2, title: "B", published: true }];
  const photos = [{ id: 11, album_id: 1, sdr_image: "f11", published: true }, { id: 12, album_id: 1, sdr_image: "f12", published: false }];
  const offsets = [];
  async function request(route, options = {}) {
    if (route.startsWith("/items/site_settings")) {
      if (options.method === "PATCH") state.home_portfolio = structuredClone(options.body.home_portfolio);
      return { data: structuredClone(state) };
    }
    const url = new URL(route, "http://cms");
    const filter = JSON.parse(url.searchParams.get("filter"));
    if (url.pathname === "/items/albums") {
      const ids = filter.id?._in ?? (filter.id?._eq ? [filter.id._eq] : null);
      return { data: albums.filter(album => !ids || ids.includes(album.id)) };
    }
    if (url.pathname === "/items/album_photos") {
      const albumId = filter.album_id?._eq;
      const start = Number(url.searchParams.get("offset"));
      offsets.push(start);
      return { data: photos.filter(photo => albumId === undefined || photo.album_id === albumId)
        .filter(photo => !filter.published || photo.published)
        .filter(photo => !filter.id || filter.id._in.includes(photo.id))
        .slice(start, start + Number(url.searchParams.get("limit"))) };
    }
    throw new Error(`unexpected route ${route}`);
  }
  return { state, photos, offsets, portfolio: createHomePortfolio(request) };
}

const base = { minSeconds: 8, maxSeconds: 15, focus: {} };

test("an album picked in the workspace joins albumIds, and an empty pick leaves it", async () => {
  const { state, portfolio } = fixture({ ...base, albumIds: [], albumSelections: {} });
  await portfolio.saveSelection(1, { photoIds: null });
  assert.deepEqual(state.home_portfolio.albumIds, [1]);
  await portfolio.saveSelection(1, { photoIds: [] });
  assert.deepEqual(state.home_portfolio.albumIds, []);
});

test("a draft photo can stay picked but is not shown to visitors", async () => {
  const { portfolio } = fixture({ ...base, albumIds: [1], albumSelections: {} });
  assert.deepEqual(await portfolio.saveSelection(1, { photoIds: [11, 12] }), { photoIds: [11, 12] });
  const feed = await portfolio.read(false, null);
  assert.deepEqual(feed.frames.map(frame => frame.id), [11]);
});

test("removing an album in the settings editor removes its photo choice", async () => {
  const { state, portfolio } = fixture({ ...base, albumIds: [1, 2], albumSelections: { 1: [11], 2: null } });
  await portfolio.save({ ...base, albumIds: [2] });
  assert.deepEqual(state.home_portfolio.albumSelections, { 2: null });
  assert.deepEqual((await portfolio.read(false, null)).frames, []);
});

test("an album newly added in the settings editor shows whole", async () => {
  const { state, portfolio } = fixture({ ...base, albumIds: [], albumSelections: { 1: [] } });
  await portfolio.save({ ...base, albumIds: [1] });
  assert.deepEqual(state.home_portfolio.albumSelections, {});
  assert.deepEqual((await portfolio.readSelection(1)).photoIds, null);
});

test("an independently saved gallery survives album edits and leaves the avatar feed unchanged", async () => {
  const { state, portfolio } = fixture({ ...base, albumIds: [1], albumSelections: { 1: [11] } });
  const { config: previous, revision } = await portfolio.editor();
  const config = { ...previous, photos: { mode: "manual", ids: [11] }, profile: { intro: "关于摄影" } };
  await Promise.all([portfolio.saveCuration(config, revision), portfolio.saveSelection(1, { photoIds: [] })]);
  assert.deepEqual(state.home_portfolio.albumSelections, { 1: [] });
  assert.deepEqual(state.home_portfolio.curation, config);
  assert.deepEqual((await portfolio.read(false, null)).frames, []);
  const gallery = await portfolio.read(false, null, true);
  assert.deepEqual(gallery.frames.map(frame => frame.id), [11]);
  assert.equal(gallery.allowAlbumCovers, false);
  assert.equal(gallery.curation, undefined);
  await portfolio.save({ ...base, albumIds: [2], minSeconds: 4 });
  assert.deepEqual((await portfolio.editor()).config, config);
  assert.deepEqual(state.home_portfolio.albumIds, [2]);
});

test("empty manual curation never fills from other public albums", async () => {
  const { portfolio } = fixture({ ...base, albumIds: [1] });
  const { config, revision } = await portfolio.editor();
  await portfolio.saveCuration({ ...config, photos: { mode: "manual", ids: [] } }, revision);
  const gallery = await portfolio.read(false, null, true);
  assert.deepEqual(gallery.frames, []);
  assert.equal(gallery.allowAlbumCovers, false);
  assert.deepEqual((await portfolio.read(false, null)).frames.map(frame => frame.id), [11]);
});

test("a stale profile edit cannot put a withdrawn automatic exhibit back on the homepage", async () => {
  const { portfolio } = fixture(base);
  const a = await portfolio.editor(), b = await portfolio.editor();
  const first = await portfolio.saveCuration({ ...a.config, videos: { mode: "manual", ids: [] } }, a.revision);
  const stale = { ...b.config, profile: { intro: "A new bio" } };
  await assert.rejects(portfolio.saveCuration(stale, b.revision), { statusCode: 412 });
  await assert.rejects(portfolio.saveCuration(stale), { statusCode: 428 });
  await portfolio.saveCuration({ ...first.config, profile: stale.profile }, first.revision);
  assert.deepEqual((await portfolio.editor()).config.videos, { mode: "manual", ids: [] });
});

test("gallery pages until twelve eligible works, while avatar playback keeps its full pool", async () => {
  const { portfolio, photos, offsets, state } = fixture({ ...base, albumIds: [1] });
  for (let id = 13; id <= 250; id++) photos.push({ id, album_id: 1, sdr_image: "f" + id, published: true });
  const gallery = await portfolio.read(false, null, true);
  assert.equal(gallery.frames.length, 12);
  assert.deepEqual(offsets, [0]);
  assert.equal((await portfolio.read(false, null)).frames.length, 239);
  offsets.length = 0;
  state.home_portfolio.albumSelections = { 1: [11, 180, 230] };
  assert.deepEqual((await portfolio.read(false, null, true)).frames.map(frame => frame.id), [11, 180, 230]);
  assert.deepEqual(offsets, [0, 100, 200]);
});
