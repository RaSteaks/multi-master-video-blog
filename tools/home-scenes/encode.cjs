const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");

const build = path.join(__dirname, "build/final");
const home = path.resolve(__dirname, "../../apps/web/public/home");
const rooms = ["gallery", "cinema", "journal", "lab", "studio"];
const widths = [1280, 1920, 2560];

function asset(file) {
  return { path: "/home/" + path.relative(home, file).split(path.sep).join("/"), bytes: fs.statSync(file).size };
}

async function prepareImage(file, kind) {
  if (kind === "back") return sharp(file).removeAlpha();
  if (kind === "foreground") return sharp(file);
  const { width, height } = await sharp(file).metadata();
  if (kind === "bounce") {
    // Raw monochrome Cycles pass. Use the same robust white-point rule for
    // both masks so that one tiny specular reflection can't set the scale.
    const raw = await sharp(file).toColourspace("grey16").raw({ depth: "ushort" }).toBuffer();
    const light = new Uint16Array(raw.buffer, raw.byteOffset, width * height);
    const white = light.slice().sort()[Math.floor(light.length * .995)];
    assert(white > 0);
    const alpha = Buffer.alloc(light.length);
    for (let i = 0; i < light.length; i++) alpha[i] = Math.min(255, Math.round(255 * light[i] / white));
    return sharp(alpha, { raw: { width, height, channels: 1 } });
  }
  // The cone was rendered on black. Recover straight RGB and alpha so
  // the volume can fade independently with ordinary source-over blending.
  const rgba = Buffer.alloc(width * height * 4, 255);
  const rgb = await sharp(file).removeAlpha().raw().toBuffer();
  for (let i = 0; i < width * height; i++) {
    const alpha = Math.max(rgb[i*3], rgb[i*3+1], rgb[i*3+2]);
    rgba[4*i+3] = alpha > 1 ? alpha : 0;
    if (alpha > 1) {
      for (let c = 0; c < 3; c++) rgba[4*i+c] = Math.round(255 * rgb[3*i+c] / alpha);
    }
  }
  return sharp(rgba, { raw: { width, height, channels: 4 } });
}

async function whiteMask(image, width) {
  // Resize alpha alone. Resizing premultiplied RGBA would turn the white
  // pixels around zero-alpha areas black, even before the codec runs.
  const height = width * 9 / 16;
  const alpha = await image.clone().resize(width).greyscale().raw().toBuffer();
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let i = 0; i < alpha.length; i++) rgba[4*i+3] = alpha[i];
  return sharp(rgba, { raw: { width, height, channels: 4 } });
}

// The mobile composition shows the entire depth of the desk, with type
// below it. Bring both exposures back to the journal seam at the edges so
// the plate can end in the page colour on tall and ultrawide screens.
async function labPlate(source) {
  const { data, info } = await sharp(source).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const target = [5, 9, 20];
  const falloff = v => .5 - .5 * Math.cos(Math.PI * Math.max(0, Math.min(1, v)));
  for (let y = 0; y < info.height; y++) {
    const vertical = falloff((y - 48) / 224) * falloff((info.height - y - 44) / 192);
    for (let x = 0; x < info.width; x++) {
      const mix = vertical * falloff((Math.min(x, info.width - x) - 16) / 144);
      if (mix === 1) continue;
      const i = (y * info.width + x) * 3;
      for (let c = 0; c < 3; c++) data[i+c] = Math.round(target[c] + (data[i+c] - target[c]) * mix);
    }
  }
  return sharp(data, { raw: info });
}

async function encode(room, stem, kind) {
  const source = path.join(build, room, stem + ".png");
  const raw = await sharp(source).metadata();
  assert.equal(raw.width, 2560);
  assert.equal(raw.height, 1440);
  const image = room === "lab" && kind === "back" ? await labPlate(source) : await prepareImage(source, kind);
  // Lanczos rings around the dark stems against the bright blinds. Use
  // Mitchell for this plate and reserve a little more precision to keep
  // the decoded window highlights within the sRGB headroom.
  const morning = room === "studio" && stem === "morning";
  const avifQuality = morning ? { 1280: 60, 1920: 68, 2560: 70 } : { 1280: 56, 1920: 64, 2560: 70 };
  const webpQuality = morning ? { 1280: 79, 1920: 84, 2560: 86 } : { 1280: 79, 1920: 83, 2560: 83 };
  // Chroma subsampling on the narrow signal plates otherwise shifts the
  // shared dark blue seam. Test the decoded result, including WebP fallback.
  const labQuality = { night: [84, 84, 84], signal: [91, 91, 83] };
  const files = {};
  for (const width of widths) {
    const base = path.join(home, room, stem + "-" + width);
    // The site can be serving the old set during a retake. Finish both
    // codecs outside public/ before replacing either file.
    const output = path.join(build, room, stem + "-" + width);
    const mask = kind === "bounce";
    const kernel = morning ? sharp.kernel.mitchell : sharp.kernel.lanczos3;
    const resized = mask ? await whiteMask(image, width) : image.clone().resize({ width, kernel });
    await Promise.all([
      resized.clone().avif({ quality: avifQuality[width], effort: 5, chromaSubsampling: "4:2:0" }).toFile(output + ".avif"),
      resized.clone().webp({ quality: labQuality[stem]?.[widths.indexOf(width)] ?? webpQuality[width], alphaQuality: mask ? 70 : 90,
        exact: mask, effort: 5 }).toFile(output + ".webp"),
    ]);
    for (const ext of [".avif", ".webp"]) fs.renameSync(output + ext, base + ext);
    files[width] = { avif: asset(base + ".avif"), webp: asset(base + ".webp") };
  }
  console.log(room, stem, ...widths.map(w => files[w].avif.bytes));
  return files;
}

function fileFor(scene, stem, width = 2560, format = "avif") {
  return path.join(home, "..", scene.files[stem][width][format].path);
}

function plates(scene, state) {
  const stems = [scene.layers.back[state]];
  if (scene.layers.beam && state !== scene.states[0]) stems.push(scene.layers.beam);
  for (const [name, layer] of Object.entries(scene.layers)) {
    if (name !== "back" && name !== "beam") stems.push(layer[state]);
  }
  return stems;
}

function composite(scene, state, width = 2560, format = "avif") {
  const [back, ...over] = plates(scene, state).map(stem => fileFor(scene, stem, width, format));
  return sharp(back).composite(over.map(input => ({ input })));
}

async function seam(scene) {
  const { data, info } = await composite(scene, scene.states[0]).raw().toBuffer({ resolveWithObject: true });
  const count = Math.round(info.height * .02) * info.width;
  function average(start) {
    const rgb = [0, 0, 0];
    for (let i = start; i < start + count; i++) {
      for (let c = 0; c < 3; c++) rgb[c] += data[info.channels*i+c];
    }
    return "#" + rgb.map(sum => Math.round(sum / count).toString(16).padStart(2, "0")).join("");
  }
  return { top: average(0), bottom: average(info.width * info.height - count) };
}

async function run() {
  const selected = new Set(process.argv.slice(2));
  const labOnly = selected.size === 1 && selected.has("lab");
  const target = path.join(home, "scenes.json");
  const manifest = selected.size ? JSON.parse(fs.readFileSync(target, "utf8")) : {};
  if (selected.size && !labOnly) {
    const known = new Set(rooms.flatMap(room => Object.keys(manifest[room].files).map(stem => room + "/" + stem)));
    for (const key of selected) assert(known.has(key), "Unknown room/layer " + key);
  } else {
    execFileSync(process.execPath, [path.join(__dirname, "monitor.cjs")], { stdio: "inherit" });
  }
  for (const room of rooms) {
    if (labOnly && room !== "lab") continue;
    const partial = selected.size && !labOnly;
    if (partial && !Object.keys(manifest[room].files).some(stem => selected.has(room + "/" + stem))) continue;
    fs.mkdirSync(path.join(home, room), { recursive: true });
    const record = JSON.parse(fs.readFileSync(path.join(build, room, "scene.json"), "utf8"));
    const scene = partial ? manifest[room] : record;
    if (partial) {
      // Compare the published representation: Blender's -0.0 is written
      // as 0 by JSON.stringify. Retain the existing keys and model metadata.
      for (const [key, value] of Object.entries(record)) {
        assert.equal(JSON.stringify(scene[key]), JSON.stringify(value), room + "." + key);
      }
    }
    const jobs = [];
    for (const [name, layer] of Object.entries(scene.layers)) {
      if (name === "beam") jobs.push([layer, "beam"]);
      else for (const state of scene.states) jobs.push([layer[state], name === "back" ? "back" : "foreground"]);
    }
    if (scene.masks.bounce) jobs.push([scene.masks.bounce, "bounce"]);
    if (!partial) scene.files = {};
    for (const [stem, kind] of jobs) {
      if (partial && !selected.has(room + "/" + stem)) continue;
      scene.files[stem] = await encode(room, stem, kind);
    }
    if (!partial && room === "lab") {
      scene.model = { ...asset(path.join(home, room, "monitor.glb")),
        extensionsRequired: ["EXT_meshopt_compression", "KHR_mesh_quantization"] };
    }
    scene.seam = await seam(scene);
    manifest[room] = scene;
  }
  const pending = path.join(build, "scenes.json");
  fs.writeFileSync(pending, JSON.stringify(manifest, null, 2) + "\n");
  fs.renameSync(pending, target);
}

module.exports = { home, rooms, widths, fileFor, plates, composite, seam };
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
