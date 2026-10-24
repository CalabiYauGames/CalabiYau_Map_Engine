/** Compile the shared UGC shader and measure its actual linear GPU stage outputs. */
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const port = Number(process.env.E2E_PORT ?? 5174);
const origin = `http://127.0.0.1:${port}`;
const output = resolve(dirname(fileURLToPath(import.meta.url)), "../.e2e-shots");
let browser;
let server;
const errors = [];
try {
  let available = false;
  try {
    available = (await fetch(origin, {
      method: "HEAD", signal: AbortSignal.timeout(15000),
    })).ok;
  } catch {
    // Start an isolated server only when no warm server owns this port.
  }
  if (!available) {
    const { createServer } = await import("vite");
    server = await createServer({
      root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
      server: { host: "127.0.0.1", port, strictPort: true, watch: { usePolling: true, interval: 500 } },
    });
    await server.listen();
  }
  browser = await chromium.launch({
    channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
    args: ["--use-angle=d3d11"],
  });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  page.on("console", (message) => {
    if (message.type() === "error" && /shader|glsl|program/i.test(message.text())) errors.push(message.text());
  });
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 120000 });
  const report = await page.evaluate(async () => {
    const THREE = await import("/node_modules/.vite/deps/three.js");
    const { createActorMaterial } = await import("/src/scene/actors/ActorMaterial.ts");
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
    renderer.setSize(96, 96);
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    const target = new THREE.WebGLRenderTarget(8, 8, {
      type: THREE.FloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
    });
    target.texture.colorSpace = THREE.LinearSRGBColorSpace;
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.z = 2;
    const surface = {
      assetKey: "gpu-proof", mode: "opaque", opacity: 1, alphaTest: 0,
      twoSided: false, diffuse: "diffuse", normal: "", orm: "orm", ormPacking: "ORM",
      tint: [1, 1, 1], unlit: false, characterSilhouette: false,
      uvTiling: [1, 1], uvPan: [0, 0],
      mask: "", maskChannel: "r", maskIntensity: 1, maskTiling: [1, 1],
      maskOffset: [0, 0], maskPan: [0, 0], maskClamp: [false, false], depthFade: 0,
      flame: null, water: null, rangeFade: null, animation: null,
    };
    function texture(values) {
      const result = new THREE.DataTexture(new Float32Array(values), 1, 1, THREE.RGBAFormat, THREE.FloatType);
      result.colorSpace = THREE.LinearSRGBColorSpace;
      result.needsUpdate = true;
      return result;
    }
    function render(base, mask, dye, emissive, tap) {
      const map = texture(base);
      const orm = texture([1, 1, 0, mask]);
      const material = createActorMaterial({
        ...surface,
        ugcBase: { dyeColor: [1, 1, 1], dyeMask: "orm-alpha", emissive, selectionColor: [0, 0, 0, 0] },
      }, { map, orm }, new THREE.Vector3(), false);
      const compile = material.onBeforeCompile;
      const key = material.customProgramCacheKey.bind(material);
      material.onBeforeCompile = (shader, renderer) => {
        compile(shader, renderer);
        const value = tap === "base" ? "diffuseColor.rgb" : "totalEmissiveRadiance";
        shader.fragmentShader = shader.fragmentShader.replace(
          "#include <dithering_fragment>",
          `#include <dithering_fragment>\ngl_FragColor = vec4( ${value}, 1.0 );`,
        );
      };
      material.customProgramCacheKey = () => `${key()}:gpu-proof-${tap}`;
      const geometry = new THREE.PlaneGeometry(2, 2);
      const mesh = new THREE.BatchedMesh(1, 4, 6, material);
      const id = mesh.addInstance(mesh.addGeometry(geometry));
      mesh.setColorAt(id, new THREE.Color().setRGB(...dye));
      const scene = new THREE.Scene();
      scene.add(mesh);
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(scene, camera);
      const pixel = new Float32Array(4);
      renderer.readRenderTargetPixels(target, 4, 4, 1, 1, pixel);
      const result = Array.from(pixel.slice(0, 3));
      geometry.dispose();
      mesh.dispose();
      material.dispose();
      map.dispose();
      orm.dispose();
      return result;
    }
    const base = [0.2, 0.4, 0.8, 0.75];
    const emissive = { color: [2, 1, 0.5, 1], intensity: 4 };
    const samples = [
      { name: "raw-white", actual: render(base, 1, [1, 1, 1], null, "base"), expected: base.slice(0, 3) },
      { name: "raw-black", actual: render(base, 1, [0, 0, 0], null, "base"), expected: [0, 0, 0] },
      { name: "large-red", actual: render(base, 1, [1000000, 0.5, -2], null, "base"), expected: [1, 0.2, 0] },
      { name: "large-all", actual: render(base, 1, [1000000, 1000000, 1000000], null, "base"), expected: [1, 1, 1] },
      { name: "mask-half", actual: render(base, 0.5, [0, 0, 0], null, "base"), expected: [0.1, 0.2, 0.4] },
      { name: "mask-zero", actual: render(base, 0, [1000000, -2, 0], null, "base"), expected: base.slice(0, 3) },
      { name: "emissive-black", actual: render(base, 1, [0, 0, 0], emissive, "emissive"), expected: [1.2, 1.2, 1.2] },
      { name: "emissive-large", actual: render(base, 1, [1000000, -2, 0.5], emissive, "emissive"), expected: [1.2, 1.2, 1.2] },
      { name: "disabled-emissive", actual: render(base, 1, [1000000, 1000000, 1000000], null, "emissive"), expected: [0, 0, 0] },
    ];
    const context = renderer.getContext();
    const debug = context.getExtension("WEBGL_debug_renderer_info");
    const gpu = debug ? context.getParameter(debug.UNMASKED_RENDERER_WEBGL) : context.getParameter(context.RENDERER);
    target.dispose();
    renderer.dispose();
    return { gpu, samples };
  });
  for (const sample of report.samples) {
    if (sample.actual.some((value, index) => !Number.isFinite(value) || Math.abs(value - sample.expected[index]) > 0.0001)) {
      throw new Error(`${sample.name}: ${JSON.stringify(sample.actual)} != ${JSON.stringify(sample.expected)}`);
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));
  mkdirSync(output, { recursive: true });
  writeFileSync(resolve(output, "ugc-material-gpu.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ verified: report.samples.length, gpu: report.gpu, samples: report.samples }, null, 2));
} finally {
  await browser?.close();
  await server?.close();
}
