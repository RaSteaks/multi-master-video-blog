const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// Only report build identifiers, never a checkout path, branch or Git remote.
function publicBuild(value) {
  return {
    commit: typeof value?.commit === "string" && commitId.test(value.commit) ? value.commit : null,
    modified: typeof value?.modified === "boolean" ? value.modified : null,
    version: typeof value?.version === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value.version) ? value.version : null
  };
}

function readBuild(root) {
  const packaged = path.join(root, "apps/api/worker-build.json");
  if (fs.existsSync(packaged)) return publicBuild(JSON.parse(fs.readFileSync(packaged, "utf8")));
  const manifest = path.join(root, "apps/api/package.json");
  const version = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")).version : null;
  const archive = "$Format:%H$";
  if (commitId.test(archive)) return publicBuild({ commit: archive, modified: false, version });
  // A standalone installation can be under an unrelated parent repository.
  // Missing Git or a checkout unavailable to the service user is non-fatal.
  if (!fs.existsSync(path.join(root, ".git"))) return publicBuild({ version });
  const result = spawnSync("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-ahead-behind",
    "--", "apps/api/src", "apps/api/package.json", "config", "shared", "package.json", "package-lock.json"],
    { cwd: root, windowsHide: true, encoding: "utf8", timeout: 2500 });
  if (result.status !== 0) return publicBuild({ version });
  return publicBuild({ version, commit: /^# branch\.oid (\w+)$/m.exec(result.stdout)?.[1],
    modified: /^[12u?] /m.test(result.stdout) });
}

// Snapshot at module load. Pull-only updates must not relabel a live process.
const runningBuild = readBuild(path.resolve(__dirname, "../../.."));

module.exports = { runningBuild, publicBuild };
