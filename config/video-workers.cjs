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

// The browser may reach the same worker at a different address from an
// API using a private tunnel. Only the operator can declare that mapping.
function directUploadOrigins(value = "") {
  const result = new Map();
  for (const entry of value.split(",").map(item => item.trim()).filter(Boolean)) {
    const parts = entry.split("=");
    if (parts.length > 2) throw new Error("直收地址使用 控制地址=浏览器地址 格式。");
    const control = videoWorkerOrigin(parts[0]);
    if (result.has(control)) throw new Error("同一处理节点只能设置一个直收地址。");
    result.set(control, videoWorkerOrigin(parts[1] ?? parts[0]));
  }
  if (result.size > 32) throw new Error("最多允许 32 个节点直收地址。");
  return result;
}

module.exports = { videoWorkerOrigin, videoWorkerOrigins, directUploadOrigins };
