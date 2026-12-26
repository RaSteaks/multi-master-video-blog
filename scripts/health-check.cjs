const { directusHealth } = require("./directus-health.cjs");
const { loadDirectusEnv } = require("./directus-db-utils.cjs");
const { managerStatus } = require("./manager-dashboard.cjs");
const { workerControl } = require("../apps/api/src/video-worker-control.cjs");
const path = require("node:path");

const checks = [
  ["frontend", "http://127.0.0.1:3000"],
  ["directus", "http://127.0.0.1:8055/server/health"],
  ["upload_api", "http://127.0.0.1:8060/health"],
  // Public media now requires an actual published owner; do not assume a fixture exists.
  ...(process.env.HEALTH_HLS_URL ? [["hls", process.env.HEALTH_HLS_URL]] : [])
];

async function check(name, url) {
  const started = Date.now();

  try {
    if (name === "directus") return { name, ...await directusHealth(loadDirectusEnv(), url.replace(/\/server\/health$/, "")), elapsed: Date.now() - started };
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    const elapsed = Date.now() - started;

    if (!response.ok) {
      return {
        name,
        ok: false,
        status: response.status,
        elapsed
      };
    }

    return {
      name,
      ok: true,
      status: response.status,
      elapsed
    };
  } catch (error) {
    return {
      name,
      ok: false,
      error: error.message,
      elapsed: Date.now() - started
    };
  }
}

async function main() {
  const role = managerStatus().role;
  const results = role === "worker" ? [] : await Promise.all(checks.map(([name, url]) => check(name, url)));
  if (role !== "primary") {
    const started = Date.now();
    const worker = await workerControl(path.resolve(__dirname, ".."));
    results.push({ name: "video_worker", ok: Boolean(worker?.ready), status: worker?.ready ? "ready" : null,
      error: "Worker not ready", elapsed: Date.now() - started });
  }

  for (const result of results) {
    const status = result.ok ? "ok" : "failed";
    const detail = result.status ? `status=${result.status}` : `error=${result.error}`;
    console.log(`${result.name}=${status} ${detail} elapsed=${result.elapsed}ms`);
  }

  if (results.some((result) => !result.ok)) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
