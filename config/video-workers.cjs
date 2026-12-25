// Only the operator can authorize outbound destinations. The upload token is
// sufficient to pair a worker, never to turn the API into an arbitrary URL proxy.
function videoWorkerOrigin(value) {
  const url = typeof value === "string" && URL.parse(value.trim());
  const loopback = url && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(value.trim())) {
    throw new Error("处理服务器须使用 HTTPS 站点地址，不带路径、凭据或参数。本机隧道可用 http://127.0.0.1:端口。");
  }
  return url.origin;
}

function videoWorkerOrigins(value = "") {
  const entries = value.split(",").map(part => part.trim()).filter(Boolean);
  if (entries.length > 32) throw new Error("最多允许 32 个视频处理服务器地址。");
  return new Set(entries.map(videoWorkerOrigin));
}

module.exports = { videoWorkerOrigin, videoWorkerOrigins };
