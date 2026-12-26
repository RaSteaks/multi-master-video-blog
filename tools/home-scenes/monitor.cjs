// Keep the Blender build dependencies out of the Next.js dependency graph.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const optimizer = createRequire(path.join(__dirname, "build/optimizer/package.json"));
const { NodeIO } = optimizer("@gltf-transform/core");
const { ALL_EXTENSIONS } = optimizer("@gltf-transform/extensions");
const { dequantize, meshopt, weld } = optimizer("@gltf-transform/functions");
const { MeshoptEncoder, MeshoptDecoder } = optimizer("meshoptimizer");

const input = path.join(__dirname, "build/final/lab/monitor.glb");
// Importing the image encoder here loads a second copy of libvips alongside
// the optimizer's own sharp. Keep their native runtimes in separate processes.
const output = path.resolve(__dirname, process.env.HOME_SCENES_STAGE === "1" ? "build/staging/home" : "../../apps/web/public/home",
  "lab/monitor.glb");

function inspect(document) {
  const root = document.getRoot();
  const groups = root.getDefaultScene().listChildren();
  assert.deepEqual(groups.map(group => group.getName()).sort(), ["Case", "Controls", "Handles"]);
  assert.equal(root.listNodes().length, 3);
  assert.equal(root.listMeshes().length, 3);
  for (const group of groups) {
    assert.equal(group.listChildren().length, 0);
    const parts = group.getMesh().listPrimitives();
    assert.equal(parts.length, 1);
    const positions = parts[0].getAttribute("POSITION");
    assert.deepEqual(parts[0].listSemantics(), ["POSITION"]);
    // Positions are local metres. The projecting shader needs the glass,
    // the control row in front of it, and the handles on both sides.
    const bounds = {
      Case: [[-.2975, -.218, -.072], [.2975, .19, .0061]],
      Controls: [[-.2085, -.2101, .0036], [.2113, -.1855, .018925]],
      Handles: [[-.3095, -.105, -.0155], [.3095, .108, .039923]],
    }[group.getName()];
    const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.getCount(); i++) {
      positions.getElement(i, []).forEach((v, axis) => {
        const value = v * group.getScale()[axis] + group.getTranslation()[axis];
        low[axis] = Math.min(low[axis], value);
        high[axis] = Math.max(high[axis], value);
      });
    }
    for (const [i, point] of [low, high].entries()) {
      assert(point.every((v, axis) => Math.abs(v - bounds[i][axis]) < .0001), group.getName());
    }
    for (const index of parts[0].getIndices().getArray()) assert(index < positions.getCount());
  }
}

async function run() {
  await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    "meshopt.encoder": MeshoptEncoder, "meshopt.decoder": MeshoptDecoder,
  });
  const verify = process.argv.includes("--verify");
  if (!verify) {
    const document = await io.read(input);
    inspect(document);
    await document.transform(weld(), meshopt({ encoder: MeshoptEncoder, level: "high", quantizePosition: 16 }));
    const glb = await io.writeBinary(document);
    assert(glb.length <= 160_000, glb.length + " bytes");
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, glb);
  }
  const decoded = await io.read(output);
  inspect(decoded);
  const extensions = decoded.getRoot().listExtensionsRequired().map(ext => ext.extensionName);
  assert(extensions.includes("EXT_meshopt_compression"));
  console.log("Monitor case, controls and handles, bounds and indices OK", extensions, fs.statSync(output).size, "bytes");
  if (verify) {
    await decoded.transform(dequantize());
    for (const extension of decoded.getRoot().listExtensionsUsed()) {
      if (extension.extensionName === "EXT_meshopt_compression") extension.dispose();
    }
    await io.write(path.join(__dirname, "build/monitor-decoded.glb"), decoded);
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
