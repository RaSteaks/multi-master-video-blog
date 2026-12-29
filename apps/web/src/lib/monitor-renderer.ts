import type { MonitorFrame } from "./monitor-geometry";
import scenes from "../../public/home/scenes.json";

type Vec3 = [number, number, number];
type MonitorFile = {
  nodes: { name: string; mesh: number; translation: Vec3; scale: Vec3 }[];
  meshes: { primitives: { attributes: { POSITION: number }; indices: number }[] }[];
  accessors: { bufferView: number; byteOffset?: number; count: number; componentType: number }[];
  bufferViews: { byteLength: number; extensions: { EXT_meshopt_compression: {
    byteOffset?: number; byteLength: number; count: number; byteStride: number; mode: string; filter?: string;
  } } }[];
};

// This is the fixed three-mesh format checked by tools/home-scenes/monitor.cjs.
// Keep the quantized attributes on the GPU, including the 8-byte position stride.
async function readModel(signal: AbortSignal) {
  const { MeshoptDecoder } = await import("meshoptimizer/decoder");
  const response = await fetch(scenes.lab.model.path, { signal });
  if (!response.ok) throw new Error("Monitor unavailable");
  const bytes = await response.arrayBuffer();
  const view = new DataView(bytes);
  const end = 20 + view.getUint32(12, true);
  const file: MonitorFile = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, end - 20)));
  await MeshoptDecoder.ready;
  const buffers = file.bufferViews.map(entry => {
    const ext = entry.extensions.EXT_meshopt_compression;
    const data = new Uint8Array(entry.byteLength);
    const source = new Uint8Array(bytes, end + 8 + (ext.byteOffset ?? 0), ext.byteLength);
    MeshoptDecoder.decodeGltfBuffer(data, ext.count, ext.byteStride, source, ext.mode, ext.filter);
    return data;
  });
  return { file, buffers };
}

const vertex = `#version 300 es
precision highp float;
layout(location=0) in vec3 position;
uniform vec3 uScale, uOrigin;
uniform vec2 uSize, uCenter, uAnchor;
uniform float uPlane, uZoom, uFocus, uLens;
out vec3 reference;
void main() {
  // The saved GLB is right-handed, with Y up and positive Z towards the
  // visitor. Project twice: once through the moving camera, once back into
  // the fixed Cycles camera. Keep depth until after interpolation.
  vec3 p = uOrigin + position*uScale;
  vec2 offset = vec2(p.x, -p.y) * uLens;
  float depth = uFocus / uZoom - p.z;
  vec2 pixel = uCenter + offset * uPlane / depth;
  gl_Position = vec4((pixel/uSize*2.-1.)*vec2(1.,-1.), -p.z*8., 1.) * depth;
  float original = uFocus - p.z;
  reference = vec3(uAnchor * original + offset * vec2(1.,16./9.), original);
}`;

const fragment = `#version 300 es
precision highp float;
uniform sampler2D plate;
in vec3 reference;
out vec4 color;
void main() {
  color = textureProj(plate, reference);
}`;

function program(gl: WebGL2RenderingContext) {
  const result = gl.createProgram()!;
  for (const [type, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error("Failed to compile: " + gl.getShaderInfoLog(shader));
    gl.attachShader(result, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(result);
  if (!gl.getProgramParameter(result, gl.LINK_STATUS)) throw new Error("Failed to link: " + gl.getProgramInfoLog(result));
  gl.useProgram(result);
  return result;
}

export async function mountMonitor(canvas: HTMLCanvasElement, signal: AbortSignal, ready: (live: boolean) => void) {
  const context = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: true });
  if (!context) return null;
  const gl = context;
  const model = await readModel(signal);
  if (signal.aborted) return null;

  function setup() {
    const shader = program(gl);
    const uniforms = new Map<string, WebGLUniformLocation>();
    const uniform = (name: string) => {
      if (!uniforms.has(name)) uniforms.set(name, gl.getUniformLocation(shader, name)!);
      return uniforms.get(name)!;
    };
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    const camera = scenes.lab.camera;
    const [x, y, width, height] = scenes.lab.anchors.screen;
    gl.uniform2f(uniform("uAnchor"), x + width/2, y + height/2);
    gl.uniform1f(uniform("uFocus"), camera.focus);
    gl.uniform1f(uniform("uLens"), camera.lens / camera.sensor);
    const buffers = model.buffers.map((data, i) => {
      const target = model.file.bufferViews[i].extensions.EXT_meshopt_compression.mode === "ATTRIBUTES"
        ? gl.ARRAY_BUFFER : gl.ELEMENT_ARRAY_BUFFER;
      const buffer = gl.createBuffer();
      gl.bindBuffer(target, buffer);
      gl.bufferData(target, data, gl.STATIC_DRAW);
      return buffer;
    });
    return { shader, uniform, texture, buffers, url: "" };
  }
  let gpu = setup();
  canvas.addEventListener("webglcontextlost", event => { event.preventDefault(); ready(false); }, { signal });
  canvas.addEventListener("webglcontextrestored", () => { gpu = setup(); ready(true); }, { signal });
  signal.addEventListener("abort", () => {
    gl.deleteTexture(gpu.texture);
    gpu.buffers.forEach(item => gl.deleteBuffer(item));
    gl.deleteProgram(gpu.shader);
  }, { once: true });

  // Decoding a plate and uploading it takes longer than a frame. Do both while
  // the page is at rest, the decoding on another thread, and then draw once so
  // that the shaders are compiled too.
  let pending = "";
  async function prime(frame: MonitorFrame, image: HTMLImageElement) {
    const url = image.currentSrc;
    if (gpu.url === url || pending === url) return;
    pending = url;
    try {
      const file = await fetch(url, { signal, cache: "force-cache" });
      const plate = await createImageBitmap(await file.blob(), { premultiplyAlpha: "premultiply", colorSpaceConversion: "none" });
      // The trip may have begun meanwhile. Then it has uploaded the plate, and
      // drawing the resting view now would show for a frame.
      if (!signal.aborted && !gl.isContextLost() && image.currentSrc === url && gpu.url !== url) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, plate);
        gpu.url = url;
        draw(frame, image);
      }
      plate.close();
    } catch { /* The first frame of the trip uploads the plate itself. */
    } finally { pending = ""; }
  }

  function draw(frame: MonitorFrame, image: HTMLImageElement) {
    if (gl.isContextLost()) return;
    const { width, height } = frame;
    const limit = width < 800 ? 1.4e6 : 2.6e6;
    const density = Math.min(devicePixelRatio, Math.sqrt(limit / (width * height)));
    const w = Math.floor(width * density), h = Math.floor(height * density);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (gpu.url !== image.currentSrc) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gpu.url = image.currentSrc;
    }
    const u = gpu.uniform;
    gl.uniform2f(u("uSize"), width, height);
    gl.uniform2f(u("uCenter"), frame.cx, frame.cy);
    gl.uniform1f(u("uPlane"), frame.plane);
    gl.uniform1f(u("uZoom"), frame.zoom);
    gl.enable(gl.DEPTH_TEST);
    gl.enableVertexAttribArray(0);
    for (const group of model.file.nodes) {
      const primitive = model.file.meshes[group.mesh].primitives[0];
      const position = model.file.accessors[primitive.attributes.POSITION];
      const indices = model.file.accessors[primitive.indices];
      gl.uniform3fv(u("uScale"), group.scale);
      gl.uniform3fv(u("uOrigin"), group.translation);
      gl.bindBuffer(gl.ARRAY_BUFFER, gpu.buffers[position.bufferView]);
      gl.vertexAttribPointer(0, 3, position.componentType, true, 8, position.byteOffset ?? 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.buffers[indices.bufferView]);
      gl.drawElements(gl.TRIANGLES, indices.count, indices.componentType, indices.byteOffset ?? 0);
    }
    gl.disableVertexAttribArray(0);
    gl.disable(gl.DEPTH_TEST);
  }
  return { draw, prime };
}

export type MonitorRenderer = NonNullable<Awaited<ReturnType<typeof mountMonitor>>>;
