const assert = require("node:assert/strict");
const test = require("node:test");
const { createHomePortfolio } = require("../src/home-portfolio.cjs");

// A minimal Directus stand-in: one settings singleton, published album 1 and 2,
// and photos 11 (published) and 12 (draft) in album 1.
function fixture(homePortfolio) {
  const state = { home_portfolio: homePortfolio };
  const albums = [{ id: 1, title: "A", published: true }, { id: 2, title: "B", published: true }];
  const photos = [{ id: 11, album_id: 1, sdr_image: "f11", published: true }, { id: 12, album_id: 1, sdr_image: "f12", published: false }];
  async function request(route, options = {}) {
    if (route.startsWith("/items/site_settings")) {
      if (options.method === "PATCH") state.home_portfolio = structuredClone(options.body.home_portfolio);
      return { data: structuredClone(state) };
    }
    const url = new URL(route, "http://cms");
    const filter = JSON.parse(url.searchParams.get("filter"));
    if (Number(url.searchParams.get("offset")) > 0) return { data: [] };
    if (url.pathname === "/items/albums") {
      const ids = filter.id?._in ?? (filter.id?._eq ? [filter.id._eq] : null);
      return { data: albums.filter(album => !ids || ids.includes(album.id)) };
    }
    if (url.pathname === "/items/album_photos") {
      const albumId = filter.album_id?._eq;
      return { data: photos.filter(photo => albumId === undefined || photo.album_id === albumId)
        .filter(photo => !filter.published || photo.published) };
    }
    throw new Error(`unexpected route ${route}`);
  }
  return { state, portfolio: createHomePortfolio(request) };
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
