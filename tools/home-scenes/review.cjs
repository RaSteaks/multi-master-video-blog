// Assemble contact sheets from the published AVIFs, never from the drafts.
const fs = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");
const { home, rooms, composite, fileFor, plates } = require("./encode.cjs");

const scenes = JSON.parse(fs.readFileSync(path.join(home, "scenes.json"), "utf8"));
const out = path.join(__dirname, "review");
const width = 1960, gap = 20;
const backdrop = "#13171d";

function svg(w, h, content) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${content}</svg>`);
}

function text(label, size, color, w = width - gap*2) {
  return svg(w, size+10, `<text x="0" y="${size}" fill="${color}" font-family="Helvetica, sans-serif"
    font-size="${size}" letter-spacing="1.2">${label}</text>`);
}

function marks(scene) {
  const [w, h] = scene.size;
  const guides = [];
  if (scene.camera.horizon) {
    const y = h*scene.camera.horizon;
    guides.push(`<path d="M0 ${y}H${w}" stroke="#55cbe5" stroke-dasharray="18 12"/>`);
  }
  for (const [key, values] of Object.entries(scene.anchors)) {
    if (key === "reels") {
      for (const [cx, cy, rx, ry] of values) {
        guides.push(`<ellipse cx="${w*cx}" cy="${h*cy}" rx="${w*rx}" ry="${h*ry}"/>`);
      }
    } else {
      const [x, y, a, b] = values;
      if (values.length === 4) {
        guides.push(`<rect x="${x*w}" y="${y*h}" width="${a*w}" height="${b*h}"/>`);
      } else if (values.length === 3) {
        guides.push(`<circle cx="${x*w}" cy="${y*h}" r="${a*w}" stroke-dasharray="12 10"/>`);
      } else {
        guides.push(`<circle cx="${x*w}" cy="${y*h}" r="23"/><path d="M${x*w-35} ${y*h}h70 M${x*w} ${y*h-35}v70"/>`);
      }
    }
  }
  return svg(w, h, `<g stroke="#f3b04a" stroke-width="4" fill="none">${guides.join("")}</g>`);
}

async function sheet(room, number) {
  const scene = scenes[room];
  const layers = [];
  const cam = scene.camera;
  const optics = cam.lens ? cam.lens + " mm" : "Orthographic";
  const note = cam.horizon ? "46% horizon" : "70% clear of raised props";
  layers.push({ input: text(`0${number}    /    ${room.toUpperCase()}      ·      ${optics}      ·      ${note}      ·      2560 × 1440     /     Filmic`, 28, "#f2eee8"), left: gap, top: 18 });
  let y = 74;
  async function row(items, height, ratios = items.map(() => 16/9)) {
    const sizes = ratios.map(r => Math.round(height*r));
    let x = Math.round((width - sizes.reduce((a, b) => a+b) - gap*(items.length-1))/2);
    for (const [i, [name, source]] of items.entries()) {
      const w = sizes[i];
      const input = await sharp(source).resize(w, height, { fit: "cover", position: "centre" })
        .flatten({ background: "#3f464d" }).png().toBuffer();
      layers.push({ input, top: y+32, left: x });
      const label = await sharp(text(name, 18, "#c1c9d2")).extract({ left: 0, top: 0, width: w, height: 27 }).png().toBuffer();
      layers.push({ input: label, top: y, left: x });
      x += w + gap;
    }
    y += height + 60;
  }
  const states = [];
  for (const state of scene.states) {
    states.push([state + "   /   composite", await composite(scene, state).png().toBuffer()]);
  }
  await row(states, states.length === 3 ? 352 : 534);
  const last = scene.states.at(-1);
  const full = states.at(-1)[1];
  if (room === "cinema" || room === "journal") {
    for (const [index, state] of scene.states.entries()) {
      fs.writeFileSync(path.join(out, room + "-" + state + ".png"), states[index][1]);
    }
  }
  if (room === "cinema") {
    // Keep native-resolution inspection crops. Static AVIFs deliberately
    // omit the six moving spokes drawn in the browser.
    for (const [name, left, top, w, h] of [
      ["console", 632, 746, 1460, 288],
      ["projector", 0, 232, 798, 1208],
    ]) {
      const crop = await sharp(full).extract({ left, top, width: w, height: h }).png().toBuffer();
      fs.writeFileSync(path.join(out, "cinema-" + name + ".png"), crop);
      await sharp(crop).resize(w*2).png().toFile(path.join(out, "cinema-" + name + "-2x.png"));
    }
  }
  const parts = [];
  if (room === "journal") {
    const wood = await sharp(full).extract({ left: 493, top: 170, width: 920, height: 480 }).png().toBuffer();
    parts.push(["walnut   /   satin finish   ·   1:1", wood]);
    for (const [index, state] of scene.states.entries()) {
      const crop = await sharp(states[index][1]).extract({ left: 0, top: 920, width: 480, height: 480 }).png().toBuffer();
      parts.push([state + "   /   loupe   ·   1:1", crop]);
    }
  } else {
    parts.push(["back   /   camera rays off", fileFor(scene, scene.layers.back[last])]);
    for (const [name, layer] of Object.entries(scene.layers)) {
      if (name !== "back") parts.push([name + "   /   RGBA", fileFor(scene, name === "beam" ? layer : layer[last])]);
    }
    if (scene.masks.bounce) {
      const alpha = await sharp(fileFor(scene, scene.masks.bounce)).extractChannel("alpha").png().toBuffer();
      parts.push(["bounce   /   alpha", alpha]);
    }
  }
  if (room === "journal") await row(parts, 480, [920/480, 1, 1]);
  else await row(parts, Math.floor((width-(parts.length+1)*gap)/parts.length*9/16));
  const fades = [];
  for (let i = 1; i < states.length; i++) {
    const first = await sharp(states[i-1][1]).resize(1280).removeAlpha().raw().toBuffer();
    const next = await sharp(states[i][1]).resize(1280).removeAlpha().raw().toBuffer();
    for (let k = 0; k < first.length; k++) first[k] = (first[k] + next[k] + 1) >> 1;
    const mix = await sharp(first, { raw: { width: 1280, height: 720, channels: 3 } }).png().toBuffer();
    fades.push([scene.states[i-1] + "   /   50%   /   " + scene.states[i], mix]);
  }
  const marked = await sharp(full).composite([{ input: marks(scene) }]).png().toBuffer();
  fades.push(["registration   /   anchors", marked]);
  await row(fades, fades.length === 3 ? 352 : 534);
  const crop = room === "journal" ? marked : full;
  await row([["16:9   /   full", crop], ["4:3   /   cover", crop], ["9:19.5   /   cover", crop]], 526, [16/9, 4/3, 9/19.5]);
  await sharp({ create: { width, height: y, channels: 3, background: backdrop } }).composite(layers)
    .jpeg({ quality: 94, chromaSubsampling: "4:4:4" }).toFile(path.join(out, room + ".jpg"));
  console.log(room, width, y);
}

async function seamSheet() {
  // Put the actual exit and entry swatches side by side with no gutter.
  const layers = [];
  const w = (width - 2*gap)/2;
  for (const [i, room] of ["journal", "lab"].entries()) {
    const left = gap + i*w;
    const scene = scenes[room];
    const state = scene.states[0];
    const label = `0${i+3}    /    ${room.toUpperCase()}      ·      ${state}`;
    const heading = text(label, 28, "#f2eee8", w);
    // Composite the matching full-size foreground before downsizing the pair.
    const input = await sharp(await composite(scene, state).png().toBuffer()).resize(w).png().toBuffer();
    layers.push({ input: heading, left, top: 16 }, { input, left, top: 72 });
    for (const [index, edge] of ["top", "bottom"].entries()) {
      const value = scene.seam[edge];
      const swatch = svg(w/2, 118, `<rect width="100%" height="100%" fill="${value}"/>
        <text x="24" y="74" fill="#dce2ea" font-family="Helvetica, sans-serif" font-size="22"
          letter-spacing="1.2">${edge.toUpperCase()}    /    ${value}</text>`);
      layers.push({ input: swatch, top: 632, left: left + index*w/2 });
    }
  }
  layers.push({ input: text("03  BOTTOM   /   04  TOP         ·         sRGB means     /     29 rows per edge     /     2560w AVIF", 18, "#b8c2ce"),
    left: gap, top: 774 });
  await sharp({ create: { width, height: 824, channels: 3, background: backdrop } }).composite(layers)
    .jpeg({ quality: 98, chromaSubsampling: "4:4:4" }).toFile(path.join(out, "journal-lab-seam.jpg"));
  console.log("journal-lab-seam", width, 824);
}

// Coordinates in the unscaled 2560 plate. Use identical codecs on both
// sides, including the independent foreground and shaft alpha passes.
const details = {
  gallery: {
    P5: [837, 292, 530, 220],
    G1: [1490, 818, 248, 158], G2: [1110, 0, 338, 191], G3: [811, 311, 388, 287], G4: [2280, 195, 280, 947],
  },
  cinema: {
    P2: [1840, 388, 422, 821], P7: [417, 245, 809, 438], P10: [653, 896, 696, 404],
    C1: [1825, 384, 410, 785], C2: [0, 1090, 819, 350], C3: [0, 134, 417, 341],
    C4: [908, 606, 747, 244], C5: [490, 271, 615, 359], C6: [1937, 404, 465, 412],
    "C6-fuses": [0, 771, 293, 232], "C6-pivot": [325, 533, 317, 281], "C6-pen": [600, 839, 307, 188],
    C7: [373, 291, 339, 478], "C-curtain": [2090, 151, 300, 983],
  },
  journal: {
    P4: [60, 1024, 300, 300], P8: [0, 762, 442, 645],
    J1: [2086, 210, 437, 382], J2: [2073, 128, 454, 842], J3: [0, 948, 446, 457],
    J4: [2020, 875, 540, 565], J5: [2320, 378, 240, 581], J6: [0, 120, 410, 554],
  },
  lab: {
    P1: [716, 859, 575, 387],
    L1: [453, 927, 566, 295], L2: [426, 892, 765, 395], "L2-power": [1913, 897, 641, 409],
    L3: [909, 136, 492, 298],
  },
  studio: {
    P6: [1487, 0, 808, 541], P9: [611, 759, 551, 620],
    S1: [1262, 660, 672, 239], S2: [1777, 563, 432, 321], S3: [622, 755, 512, 614],
    "S3-desk": [1218, 710, 595, 247], S4: [891, 158, 544, 468], "S4-prints": [1264, 112, 740, 375],
    S5: [1245, 404, 737, 441], S6: [587, 433, 625, 439], S7: [1500, 791, 777, 636],
    "S7-lamp": [1995, 366, 565, 536], S8: [880, 101, 467, 522], S9: [791, 561, 430, 363],
  },
};

async function physicsPairs(room, index) {
  const scene = scenes[room];
  const dir = path.join(out, "physics", "0" + index + "-" + room);
  fs.mkdirSync(dir, { recursive: true });
  const source = path.resolve(__dirname, "../../apps/web/public");
  const format = "webp";
  const state = scene.states.at(-1);
  const [back, ...over] = plates(scene, state).map(key => path.join(source, scene.files[key][2560][format].path));
  const before = await sharp(back).composite(over.map(input => ({ input }))).png().toBuffer();
  const after = await composite(scene, state, 2560, format).png().toBuffer();
  fs.writeFileSync(path.join(dir, "before.png"), before);
  fs.writeFileSync(path.join(dir, "after.png"), after);

  async function pair(id, [x, y, w, h], sources, labels) {
    const panels = [];
    for (const [i, image] of sources.entries()) {
      const left = i * (2*w+6);
      const crop = await sharp(image).extract({ left: x, top: y, width: w, height: h }).resize(2*w).png().toBuffer();
      const title = id + "    /    " + labels[i] + "    /    2×";
      panels.push({ input: text(title, 20, i ? "#f6c27c" : "#d0d6de", 2*w-30), top: 13, left: left+15 });
      panels.push({ input: crop, left, top: 54 });
    }
    await sharp({ create: { width: w*4+6, height: h*2+54, channels: 3, background: backdrop } })
      .composite(panels).png().toFile(path.join(dir, id + ".png"));
  }
  for (const [id, rect] of Object.entries(details[room])) {
    await pair(id, rect, [before, after], ["BEFORE", "AFTER"]);
  }
  const trial = path.join(__dirname, "build/physics/insert");
  if (room === "journal" && fs.existsSync(trial)) {
    // Same settings and exposure on both sides of the paper insert trial.
    await pair("P3", details.journal.J2, ["bare.png", "paper.png"].map(name => path.join(trial, name)),
      ["BARE WOOD", "PAPER INSERT"]);
  }
}

async function run() {
  fs.mkdirSync(out, { recursive: true });
  const args = process.argv.slice(2);
  const physics = args.includes("--physics");
  if (physics && process.env.HOME_SCENES_STAGE !== "1") throw new Error("Use the staging tree for --physics");
  const requested = args.filter(arg => arg !== "--physics");
  const selected = requested.length ? requested : rooms;
  for (const room of selected) {
    if (!rooms.includes(room)) throw new Error("Unknown room " + room);
    await sheet(room, rooms.indexOf(room)+1);
    if (physics) await physicsPairs(room, rooms.indexOf(room)+1);
  }
  if (selected.includes("journal") || selected.includes("lab")) await seamSheet();
}

run().catch(error => { console.error(error); process.exitCode = 1; });
