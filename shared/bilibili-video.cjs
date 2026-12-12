// Accept video pages only. Build the player origin here, never from pasted iframe HTML
// or a URL returned by the CMS. No server-side redirects or platform cookies are needed.
function parseBilibiliVideo(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  const address = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let page;
  try { page = new URL(address); }
  catch { return null; }
  if (!["www.bilibili.com", "m.bilibili.com", "bilibili.com"].includes(page.hostname) ||
      page.username || page.password || page.port) return null;
  const match = page.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10})\/?$/);
  if (!match) return null;

  const bvid = match[1];
  const canonical = new URL(`https://www.bilibili.com/video/${bvid}/`);
  // cid identifies a specific part and takes precedence over p. Drop share tracking.
  const part = page.searchParams.has("cid") ? "cid" : "p";
  const number = page.searchParams.get(part);
  if (number !== null) {
    if (!/^[1-9]\d{0,19}$/.test(number)) return null;
    canonical.searchParams.set(part, number);
  }
  const time = page.searchParams.get("t");
  if (time !== null) {
    if (!/^\d{1,9}(?:\.\d+)?$/.test(time)) return null;
    canonical.searchParams.set("t", String(Math.floor(Number(time))));
  }
  const player = new URL("https://player.bilibili.com/player.html");
  player.searchParams.set("bvid", bvid);
  for (const [key, value] of canonical.searchParams) player.searchParams.set(key, value);
  player.searchParams.set("autoplay", "0");
  player.searchParams.set("danmaku", "0");
  return { bvid, url: canonical.href, embedUrl: player.href };
}

module.exports = { parseBilibiliVideo };
