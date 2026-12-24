const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");
const { home, rooms, widths, fileFor, plates, composite, seam } = require("./encode.cjs");

const manifest = path.join(home, "scenes.json");
const scenes = JSON.parse(fs.readFileSync(manifest, "utf8"));
const states = {
  gallery: ["closed", "center", "lit"], cinema: ["dark", "beam", "house"],
  journal: ["moon", "lamp"], lab: ["night", "signal"], studio: ["predawn", "morning"],
};
const foregrounds = { gallery: "bench", cinema: "projector", lab: "monitor", studio: "chair" };

function anchors(room, scene) {
  const a = scene.anchors;
  for (const value of Object.values(a).flat(2)) assert(Number.isFinite(value) && value >= 0 && value <= 1, room);
  for (const key of ["frame-1", "frame0", "frame1", "screen", "paper"]) {
    if (!a[key]) continue;
    const [x, y, w, h] = a[key];
    assert(w > 0 && h > 0 && x+w <= 1 && y+h <= 1, key);
  }
  if (room === "gallery") {
    assert(a["frame-1"][0] < a.frame0[0] && a.frame0[0] < a.frame1[0]);
    assert(Math.abs(a.frame0[0]+a.frame0[2]/2-.5) < .0001);
  }
  if (room === "cinema") {
    assert.equal(a.screen.length, 4);
    assert.equal(a.reels.length, 2);
    for (const [x, y, rx, ry] of a.reels) {
      assert(rx > 0 && ry > 0 && x-rx > 0 && x+rx < a.screen[0] && y-ry > 0 && y+ry < 1);
    }
  }
  if (room === "journal") {
    assert.equal(scene.camera.type, "orthographic");
    const [x, y, w, h] = a.paper;
    const [cx, cy, r] = a.lampPool;
    assert(x < cx && cx < x+w && y < cy && cy < y+h && r > 0);
    // For centered cover crops, intersect the sheet with the visible
    // source rectangle. Portrait crops need responsive DOM reflow.
    for (const aspect of [16/9, 4/3, 9/16, 9/19.5]) {
      const span = aspect * 9/16;
      const left = Math.max(x, .5-span/2), right = Math.min(x+w, .5+span/2);
      assert((right-left)/span >= .5999 && left < cx && cx < right);
    }
  }
  if (room === "lab") {
    assert.deepEqual(Object.keys(a), ["screen"]);
    const [x, y, width, height] = a.screen;
    assert(Math.abs(width * 16 / (9 * height) - 1.6) < .0001);
    assert(Math.abs(x + width/2 - .639) < .0001 && Math.abs(y + height/2 - .46) < .0001);
    assert(Math.abs(width * scene.camera.focus * scene.camera.sensor / scene.camera.lens - .56) < .0001);
    assert.equal(scene.camera.fStop, 4);
    assert.deepEqual(scene.camera.shift, [-.139, -.0225]);
    assert.equal(scene.seam.top, scenes.journal.seam.bottom);
    assert.equal(scene.seam.top, "#050914");
    assert(!("explodedX" in scene || "aperture" in scene));
  }
  if (room === "studio") assert(a.iris.length === 2 && a.iris.every(v => Math.abs(v-.5) < .001));
  if (foregrounds[room]) {
    assert.equal(scene.camera.lens, 35);
    assert.equal(scene.camera.sensor, 36);
    assert.equal(scene.camera.height, 1.55);
    assert(Math.abs(scene.camera.horizon-.46) <= .02);
    assert.equal(scene.camera.position[1], scene.camera.target[1]);
    assert.equal(scene.camera.position[0], scene.camera.target[0]);
  }
}

async function check() {
  assert.deepEqual(Object.keys(scenes), rooms);
  const fixed = fs.statSync(manifest).size + scenes.lab.model.bytes;
  const totals = { avif: {}, webp: {} };
  const model = path.join(home, "lab/monitor.glb");
  assert.equal(scenes.lab.model.path, "/home/lab/monitor.glb");
  assert.equal(fs.statSync(model).size, scenes.lab.model.bytes);
  assert(scenes.lab.model.bytes <= 160_000);
  execFileSync(process.execPath, [path.join(__dirname, "monitor.cjs"), "--verify"], { stdio: "inherit" });
  let count = 0;
  for (const room of rooms) {
    const scene = scenes[room];
    assert.deepEqual(scene.size, [2560, 1440]);
    assert.deepEqual(scene.states, states[room]);
    assert.deepEqual(scene.seam, await seam(scene));
    anchors(room, scene);
    const layer = scene.layers[foregrounds[room]];
    if (foregrounds[room]) assert.deepEqual(Object.keys(layer), scene.states);
    if (room === "cinema") assert(scene.layers.beam);
    if (["gallery", "cinema"].includes(room)) assert(scene.masks.bounce);
    const expected = new Set([...scene.states.flatMap(s => plates(scene, s)), ...Object.values(scene.masks)]);
    assert.deepEqual(new Set(Object.keys(scene.files)), expected);
    const bytes = {};
    for (const [format, sums] of Object.entries(totals)) {
      for (const width of widths) {
        let sum = 0;
        let reference;
        for (const stem of expected) {
          const entry = scene.files[stem][width][format];
          assert.equal(entry.path, "/home/" + room + "/" + stem + "-" + width + "." + format);
          const file = fileFor(scene, stem, width, format);
          assert.equal(fs.statSync(file).size, entry.bytes, file);
          assert(entry.bytes > 0);
          const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
          assert.equal(info.width, width);
          assert.equal(info.height, width*9/16);
          const back = Object.values(scene.layers.back).includes(stem);
          assert.equal(info.channels, back ? 3 : 4, file);
          if (room === "lab" && back) {
            assert(data.subarray(0, width*3*10).every((v,i) => Math.abs(v - [5, 9, 20][i%3]) <= 2), file + " seam");
          }
          if (!back) {
            if (room === "lab") {
              const [x, y, w, h] = scene.anchors.screen;
              // Both the screen and its metal lip must be opaque in each exposure.
              for (const u of [x, x+w]) for (const v of [y, y+h]) {
                assert(data[4*(Math.floor(v * info.height) * width + Math.floor(u * width)) + 3] > 250, file);
              }
            }
            let clear = 0, opaque = 0, different = 0;
            const foreground = layer && Object.values(layer).includes(stem);
            for (let i = 0; i < data.length; i += 4) {
              if (stem === scene.masks.bounce && (data[i] !== 255 || data[i+1] !== 255 || data[i+2] !== 255)) {
                throw new Error("Nonwhite bounce mask " + file);
              }
              const a = data[i+3];
              if (a < 3) clear++;
              if (a > 127) opaque++;
              if (foreground && reference && (a > 127) !== (reference[i+3] > 127)) different++;
            }
            assert(clear > width && opaque > 0, file);
            // OIDN and lossy edge quantization can move a few subpixels,
            // but a moving chair, reel or bench must fail the comparison.
            assert(different < width * .25, file + " alpha drift " + different);
            if (foreground && !reference) reference = data;
          }
          sum += entry.bytes;
          count++;
        }
        sums[width] = (sums[width] || fixed) + sum;
        bytes[format + width] = sum;
      }
    }
    const peak = Math.max(...scene.states.map(state => plates(scene, state)
      .reduce((sum, stem) => sum + scene.files[stem][1920].avif.bytes, 0)));
    assert(peak <= 250_000);
    let previous = -1;
    const means = [];
    for (const state of scene.states) {
      const rgba = await composite(scene, state, 1280).raw().toBuffer({ resolveWithObject: true });
      let sum = 0;
      for (let i = 0; i < rgba.data.length; i += rgba.info.channels) {
        sum += .2126*rgba.data[i] + .7152*rgba.data[i+1] + .0722*rgba.data[i+2];
      }
      const mean = sum / (1280*720);
      assert(mean > previous, room + " state order");
      previous = mean;
      means.push(mean.toFixed(2));
    }
    console.log(room, "peak", peak, "luma", means.join(" < "), "bytes", JSON.stringify(bytes));
  }
  for (const sums of Object.values(totals)) {
    assert(sums[1280] <= 700_000 && sums[1920] <= 1_600_000 && sums[2560] <= 1_600_000);
  }
  console.log(count, "images decoded. All states, layers and masks plus GLB and manifest", totals);
}

check().catch(error => { console.error(error); process.exitCode = 1; });
