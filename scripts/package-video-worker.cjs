const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { runningBuild } = require("../apps/api/src/video-worker-build.cjs");
const exec = promisify(execFile);
const root = path.resolve(__dirname, "..");

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "video-worker-bundle-"));
  const output = path.join(root, "dist", "video-blog-worker.tar.gz");
  try {
    // Keep npm's audited workspace lock and overrides. The other applications
    // have no runtime role on this host and their source is never packaged.
    const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    manifest.scripts = { start: "node --env-file=worker.env apps/api/src/server.cjs --video-worker" };
    await fs.writeFile(path.join(temp, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    const files = ["package-lock.json", "apps/api/package.json", "apps/web/package.json", "apps/cms/directus/package.json",
      "config/directus-asset-presets.json", "config/private-cms-collections.json", "config/directus-runtime.json",
      "config/resource-profile.cjs", "config/storage.cjs", "config/video-workers.cjs"];
    for (const [dir, pattern] of [["apps/api/src", /\.cjs$/], ["shared", /\.[cm]js$/]]) {
      for (const entry of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
        if (entry.isFile() && /^[a-z0-9-]+\.[a-z]+$/.test(entry.name) && pattern.test(entry.name)) files.push(dir + "/" + entry.name);
      }
    }
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(temp, file)), { recursive: true });
      await fs.copyFile(path.join(root, file), path.join(temp, file));
    }
    await fs.writeFile(path.join(temp, "apps/api/worker-build.json"), JSON.stringify(runningBuild) + "\n");
    for (const name of ["worker.env.example", "video-blog-worker.service", "nginx.conf.example", "start-worker.ps1", "README.md"]) {
      await fs.copyFile(path.join(root, "deployment/video-worker", name), path.join(temp, name));
    }
    await fs.mkdir(path.dirname(output), { recursive: true });
    await exec("tar", ["-czf", output, "-C", temp, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const digest = createHash("sha256").update(await fs.readFile(output)).digest("hex");
    await fs.writeFile(output + ".sha256", digest + "  " + path.basename(output) + "\n");
    console.log(output);
    console.log(output + ".sha256");
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
