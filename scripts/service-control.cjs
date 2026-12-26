const manager = require("./manager-dashboard.cjs");

function pullOptions() {
  const [commit, flag, previous, ...extra] = process.argv.slice(4);
  if (flag !== undefined && (flag !== "--supersede" || !previous || extra.length)) {
    throw new Error("Expected [COMMIT] or NEW --supersede PENDING with full commit IDs.");
  }
  return { target: manager.parseRepoTarget(commit, Boolean(flag)), supersedeTarget: manager.parseRepoTarget(previous) };
}

async function main() {
  const [id, action = "status"] = process.argv.slice(2);
  if (id === "processes") {
    const ids = process.argv.slice(4);
    if (!["start", "stop"].includes(action) || !ids.length || ids.some(id => manager.serviceMap.get(id)?.kind !== "process")) {
      throw new Error("Expected processes start|stop followed by process service IDs.");
    }
    return manager.withOperation("processes:" + action, () => manager.runStackActions(ids, action));
  }
  if (id === "repo") {
    // Without a commit ID, pull fast-forwards to the freshly fetched upstream.
    if (action === "status") return manager.repoStatus();
    if (action === "fetch") return manager.withOperation("repo:fetch", manager.handleRepoFetch);
    if (action === "pull") {
      const options = pullOptions();
      return manager.withOperation("repo:pull", () => manager.handleRepoPull(options.target, false, options.supersedeTarget));
    }
    throw new Error("Expected repo status|fetch|pull [COMMIT].");
  }
  if (id === "stack") {
    if (["status", "health"].includes(action)) {
      const status = await manager.allStatus();
      if (action === "health" && status.services.some(service => !service.healthy)) {
        throw new Error(status.services.filter(service => !service.healthy).map(service => service.name + ": " + (service.error || "not healthy")).join("; "));
      }
      return status;
    }
    const options = action === "pull-update" ? pullOptions() : {};
    return manager.withOperation(action, () => manager.handleStackAction(action, options));
  }
  const service = manager.serviceMap.get(id);
  if (!service) throw new Error("Unknown service: " + id);
  manager.requireService(id);
  if (action === "status") {
    return manager.getServiceStatus(service, id === "postgres" ? await manager.getDatabaseStatus() : null);
  }
  if (action === "health") {
    if (service.kind === "process" && id !== "worker") await manager.waitForProcessHealth(service);
    else {
      // Windows service state alone does not prove that the configured DB works.
      const status = await manager.getServiceStatus(service, id === "postgres" ? await manager.getDatabaseStatus() : null);
      if (!status.healthy) throw new Error(service.name + ": " + (status.error || "not healthy"));
    }
    return { message: service.name + " is healthy." };
  }
  return manager.withOperation(id + ":" + action, () => manager.handleAction(id, action));
}

main().then((result) => {
  console.log(JSON.stringify(result, null, 2));
}).catch((error) => {
  // Keep partial stack outcomes visible to the same operators who use the UI.
  if (error.results?.length) console.error(JSON.stringify({ results: error.results }, null, 2));
  console.error(manager.cleanPowerShellError(error));
  process.exitCode = 1;
});
