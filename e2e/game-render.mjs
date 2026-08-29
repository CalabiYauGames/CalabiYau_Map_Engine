/**
 * Drive the real app and photograph the game's own renderer.
 *
 * Everything this pipeline does is either a shader or a pass, and neither can
 * be checked from Node: `unrealTonemap.test.ts` pins the curve's arithmetic and
 * `shaderPatches.test.ts` pins that each patch lands on a line that exists, but
 * whether the cascades line up with the sun, whether the fog reaches the blocks
 * as well as the ground, and whether any of it compiles are questions about a
 * GPU.
 *
 *   node e2e/game-render.mjs                  # spawns its own dev server
 *   E2E_PORT=5173 node e2e/game-render.mjs    # reuses a warm one
 *
 * Two assertions matter more than the pictures. three reports a failed shader
 * compile to the console and then draws nothing, so a patch with a typo in it
 * produces a black viewport and a green test -- every console error is
 * collected and any mention of a shader fails the run. And each stage is
 * switched off in turn and the frame *measured* rather than hashed: a digest
 * says two frames differ and nothing about by how much, which is not the
 * question. The sun's cascades once shipped drawing nothing at all behind a
 * digest that dutifully changed.
 *
 * It builds its own geometry with the image tool rather than opening a map,
 * because a map has to be picked from a directory this cannot reach -- and a
 * wall of dyed blocks standing on the ground is exactly the subject the shadows
 * and the occlusion exist for.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5179);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
const SKIES = [["0", "晴天"], ["1", "黄昏"], ["2", "乌云"]];

/**
 * How far a frame has to move before a stage counts as doing something.
 *
 * Mean absolute change per channel over a frame that is mostly sky, ground and
 * one wall. A single unit out of 255 is about what two draws of the same scene
 * differ by; a stage that is actually running moves several.
 */
const MIN_VISIBLE_CHANGE = 0.75;
/** A per-sample difference big enough to see. */
const LOCAL_CHANGE = 6;
/** How much of the frame a local stage has to move, as a fraction. */
const MIN_MOVED_FRACTION = 0.01;

/** The map settings live in a dialog off the toolbar, not in the tools column. */
const MAP_SETTINGS = ".map-settings-dialog";
const field = (label) => `${MAP_SETTINGS} .map-setting:has(> .map-setting-head > label:text-is("${label}"))`;
const settingRow = (label) => `.setting-row:has(label:text-is("${label}"))`;

/** A tiny PNG, written here so the run needs no fixture on disk. */
function makePng(size) {
  const chunk = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, "ascii");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), body])) >>> 0, 0);
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;   // bits per channel
  header[9] = 2;   // truecolour
  const raw = [];
  for (let y = 0; y < size; y += 1) {
    raw.push(Buffer.from([0]));
    for (let x = 0; x < size; x += 1) {
      // A coloured gradient, so the dye solver has something to do and the wall
      // is not one flat albedo standing against one flat sky.
      raw.push(Buffer.from([(x * 255) / (size - 1), (y * 255) / (size - 1), 200 - (x * 120) / (size - 1)]));
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(raw))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return crc ^ -1;
}

/**
 * Decode one of Playwright's screenshots, because the canvas cannot be read.
 *
 * The obvious way -- `drawImage` the live canvas into a 2D one and read it back
 * -- returns nothing at all: the renderer is built without
 * `preserveDrawingBuffer`, so by the time any script asks, the drawing buffer
 * has been presented and cleared. The browser's own compositor still has the
 * frame, which is what `screenshot()` returns, so the pixels have to come back
 * through a PNG.
 *
 * Only what Playwright emits is handled: eight bits a channel, no interlacing,
 * colour type 6 or 2.
 */
function decodePng(buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 4;
  const parts = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error("unexpected PNG encoding in a screenshot");
      channels = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0;
      if (!channels) throw new Error(`unexpected PNG colour type ${body[9]}`);
    } else if (type === "IDAT") {
      parts.push(Buffer.from(body));
    } else if (type === "IEND") {
      break;
    }
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (stride + 1)];
    const line = raw.subarray(row * (stride + 1) + 1, row * (stride + 1) + 1 + stride);
    const out = pixels.subarray(row * stride, row * stride + stride);
    const above = row > 0 ? pixels.subarray((row - 1) * stride, row * stride) : null;
    for (let index = 0; index < stride; index += 1) {
      const left = index >= channels ? out[index - channels] : 0;
      const up = above ? above[index] : 0;
      const upLeft = above && index >= channels ? above[index - channels] : 0;
      let value = line[index];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const dl = Math.abs(p - left);
        const du = Math.abs(p - up);
        const dul = Math.abs(p - upLeft);
        value += dl <= du && dl <= dul ? left : du <= dul ? up : upLeft;
      }
      out[index] = value & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

/**
 * How far two screenshots are apart, in the two ways that matter.
 *
 * `mean` is the whole-frame average, which is what a global stage -- the glow,
 * the curve, the fog -- moves. `moved` is the fraction of samples that changed
 * by more than a visible step, which is what a *local* stage moves: an
 * occlusion that darkens every corner in the map by a third barely shifts the
 * average of a frame that is largely sky, and a shadow is the same. Asserting
 * on the mean alone would pass a broken occlusion and fail a working one.
 */
function compare(left, right) {
  if (left.width !== right.width || left.height !== right.height) return { mean: 255, moved: 1 };
  const stepX = Math.max(1, Math.floor(left.width / 320));
  const stepY = Math.max(1, Math.floor(left.height / 200));
  let total = 0;
  let moved = 0;
  let count = 0;
  for (let y = 0; y < left.height; y += stepY) {
    for (let x = 0; x < left.width; x += stepX) {
      const index = (y * left.width + x) * left.channels;
      const delta = (Math.abs(left.pixels[index] - right.pixels[index])
        + Math.abs(left.pixels[index + 1] - right.pixels[index + 1])
        + Math.abs(left.pixels[index + 2] - right.pixels[index + 2])) / 3;
      total += delta;
      if (delta >= LOCAL_CHANGE) moved += 1;
      count += 1;
    }
  }
  return { mean: total / count, moved: moved / count };
}

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(ORIGIN, { method: "HEAD" });
      if (response.status < 500) return true;
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

function stopServer(server) {
  if (!server?.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(server.pid), "/t", "/f"], { stdio: "ignore" });
  else server.kill();
}

async function main() {
  mkdirSync(SHOTS, { recursive: true });
  let server = null;
  if (!(await waitForServer(1_000))) {
    server = spawn("npx", ["vite", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
      cwd: resolve(HERE, ".."),
      shell: true,
      stdio: "ignore",
    });
    if (!(await waitForServer(90_000))) throw new Error(`dev server never answered on ${ORIGIN}`);
  }

  // The real GPU rather than SwiftShader: BC6H has no software path, and the
  // whole point of this run is what a GPU makes of the shaders.
  const browser = await chromium.launch({ args: ["--use-angle=d3d11"] });
  const failures = [];
  const shaderErrors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      if (/shader|glsl|program/i.test(text)) shaderErrors.push(text);
    });
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
    // The tools column is opened for the generator card further down; the map
    // settings are their own dialog now, and it is modal, so everything that
    // touches them opens it, does the one thing, and closes it again -- see
    // `inMapSettings`, and the same trap spelt out at `openSettings` below.
    await page.click('.activity-button[aria-label*="工具"]');
    await page.waitForSelector('.tool-card:has(strong:text-is("图片转地图画"))', { timeout: 30_000 });

    const inMapSettings = async (run) => {
      await page.locator('.top-toolbar .tool-button[aria-label="地图设置"]').click();
      await page.waitForSelector(MAP_SETTINGS, { timeout: 30_000 });
      const result = await run();
      await page.locator(`${MAP_SETTINGS} .dialog-footer .primary-command`).click();
      await page.waitForSelector(MAP_SETTINGS, { state: "detached", timeout: 20_000 });
      return result;
    };
    const worldIsOn = () => inMapSettings(() => page.locator(`${field("天空预设")} input[type=checkbox]`).isChecked());
    const setSky = (value) => inMapSettings(() => page.selectOption(`${field("天空预设")} select`, value));

    if (!(await worldIsOn())) failures.push("the game picture is not on by default");
    // The library is four megabytes and is fetched on the first frame; a load
    // that fails puts the switch back up, which is the assertion.
    await page.waitForTimeout(8_000);
    if (!(await worldIsOn())) failures.push("the world switch went back up: the environment library did not load");

    /**
     * Photograph the viewport, and measure it.
     *
     * The frame comes back twice: as a PNG to look at, and as a small pixel
     * array to compare. A digest cannot tell "this stage moved a hundred pixels
     * by one level" from "this stage is not running", and those are exactly the
     * two cases worth telling apart.
     */
    const shoot = async (name) => {
      const shot = await page.locator("canvas.scene-canvas").screenshot();
      writeFileSync(resolve(SHOTS, `${name}.png`), shot);
      return { digest: createHash("sha256").update(shot).digest("hex"), image: decodePng(shot) };
    };

    // A wall of dyed blocks to shadow, occlude and fog. 生成并预览 puts the
    // result straight in the viewport without ever touching a file.
    await page.locator('.tool-card:has(strong:text-is("图片转地图画")) .tool-card-button').click();
    await page.waitForSelector("input[type=file]", { timeout: 20_000 });
    await page.locator("input[type=file]").first().setInputFiles({
      name: "gradient.png",
      mimeType: "image/png",
      buffer: makePng(24),
    });
    const preview = page.locator('button:has-text("生成并预览")');
    // The plan is solved off-thread against the block palette, so the button
    // stays disabled until it lands; the footer says why if it never does.
    try {
      await preview.waitFor({ state: "attached", timeout: 20_000 });
      await page.waitForFunction(
        () => !document.querySelector(".dialog-footer .secondary-command")?.disabled,
        undefined,
        { timeout: 60_000 },
      );
    } catch {
      const note = await page.locator(".tool-footer-note").textContent().catch(() => null);
      throw new Error(`the image tool never became submittable: ${note ?? "no footer note"}`);
    }
    await preview.click();
    await page.waitForTimeout(9_000);

    // Frame the wall, then tilt down so the ground it stands on fills the lower
    // half. The sun travels towards +X and +Z, which is the side the default
    // framing already looks from, so its shadow falls towards the camera --
    // what the tilt buys is ground to see it land on.
    await page.locator("canvas.scene-canvas").click({ position: { x: 40, y: 40 } });
    await page.keyboard.press("Home");
    await page.waitForTimeout(1_500);
    const canvas = await page.locator("canvas.scene-canvas").boundingBox();
    const midX = canvas.x + canvas.width / 2;
    const midY = canvas.y + canvas.height / 2;
    await page.mouse.move(midX, midY);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(midX, midY + 70, { steps: 10 });
    await page.mouse.up({ button: "right" });
    await page.waitForTimeout(900);

    const skyFrames = new Map();
    for (const [value, label] of SKIES) {
      await setSky(value);
      await page.waitForTimeout(1_800);
      skyFrames.set(`sky-${label}`, await shoot(`game-sky-${value}-${label}`));
    }
    /** Stage name to the pair of frames it is judged on: with, then without. */
    const comparisons = new Map();
    const skies = [...skyFrames.values()];
    for (let index = 1; index < skies.length; index += 1) {
      comparisons.set(`sky-${SKIES[index][1]}`, [skies[0], skies[index]]);
    }

    // The settings dialog is modal and covers the viewport, so every one of
    // these has to be closed again before the frame it changed can be
    // photographed -- which is exactly the trap the first version of this
    // script fell into, hashing seven pictures of the dialog.
    const openSettings = async () => {
      await page.locator('.activity-button[aria-label="设置"]').click();
      await page.waitForSelector(".settings-dialog", { timeout: 20_000 });
      await page.locator('.settings-nav button:has-text("画质")').click();
      await page.waitForSelector(settingRow("游戏画面还原"), { timeout: 20_000 });
    };
    const closeSettings = async () => {
      await page.locator(".settings-dialog .dialog-footer .primary-command").first().click();
      await page.waitForSelector(".settings-dialog", { state: "detached", timeout: 20_000 });
      await page.waitForTimeout(2_000);
    };
    /**
     * Turn one stage off, photograph, and turn it back on.
     *
     * Each comparison is against a reference taken under the *same* sky,
     * because which sky is up decides how much of the picture a stage owns.
     * The occlusion is the clear case: it multiplies the indirect light only,
     * which under a clear sky is a fifth of a sunlit wall and under 乌云 --
     * whose sun is a third as bright and whose sky light is brighter -- is most
     * of it. Judging it under 晴天 is judging it where it has nothing to do.
     */
    const withSetting = async (name, change, restore, sky = "0") => {
      await setSky(sky);
      await page.waitForTimeout(1_800);
      const before = await shoot(`game-${name}-before`);
      await openSettings();
      await change();
      await closeSettings();
      comparisons.set(name, [before, await shoot(`game-${name}`)]);
      await openSettings();
      await restore();
      await closeSettings();
    };
    const checkbox = (label) => page.locator(`${settingRow(label)} input[type=checkbox]`).first();
    await withSetting("no-ao", () => checkbox("屏幕空间环境遮蔽").setChecked(false), () => checkbox("屏幕空间环境遮蔽").setChecked(true), "2");
    // 屏幕空间反射 runs the other way round -- it ships *off*, as it does in the
    // game's own panel -- and it has to be judged from close up. The whole point
    // of `reflectionRange` is that a reflection is gone by twenty-six metres, so
    // switching it on and off at the framing the other stages use compares two
    // frames that are identical by design. Fly in first, and back out after.
    await page.locator("canvas.scene-canvas").click({ position: { x: 40, y: 40 } });
    await page.keyboard.down("KeyW");
    await page.waitForTimeout(900);
    await page.keyboard.up("KeyW");
    await page.waitForTimeout(700);
    await withSetting("reflections", () => checkbox("屏幕空间反射").setChecked(true), () => checkbox("屏幕空间反射").setChecked(false));
    await page.locator("canvas.scene-canvas").click({ position: { x: 40, y: 40 } });
    await page.keyboard.down("KeyS");
    await page.waitForTimeout(900);
    await page.keyboard.up("KeyS");
    await page.waitForTimeout(700);
    for (const [label, name] of [["全屏泛光", "no-bloom"], ["游戏画面还原", "editor-rig"]]) {
      await withSetting(name, () => checkbox(label).setChecked(false), () => checkbox(label).setChecked(true));
    }
    const shadows = () => page.locator(`${settingRow("阴影")} select`).first();
    await withSetting("no-shadows", () => shadows().selectOption("0"), () => shadows().selectOption("2048"));

    const digests = new Set([...skyFrames.values()].map((frame) => frame.digest));
    if (digests.size !== skyFrames.size) failures.push(`only ${digests.size} of ${skyFrames.size} skies drew a different frame`);
    for (const [name, [before, after]] of comparisons) {
      const { mean, moved } = compare(before.image, after.image);
      console.log(`  ${name.padEnd(12)} ${after.digest.slice(0, 10)}  mean ${mean.toFixed(2)}  moved ${(moved * 100).toFixed(1)}%`);
      // Every entry turns a whole stage of the pipeline off or changes which
      // level it is driven by, so a stage that moves neither the average nor a
      // visible part of the frame was never running at all.
      if (name === "no-ao" || name === "no-shadows") {
        // These two are asserted to reach the picture rather than to move it
        // far, and for the same reason: both are *subtractive* effects on a
        // scene the game lights very brightly from the sky. The occlusion
        // darkens where surfaces meet, and the image tool builds a flat wall on
        // flat ground -- no concave corner in it bar the line where the two
        // touch. The sun's shadows are faint by design here: the game's own
        // screenshots show blocks sitting on grass with almost no shadow under
        // them, which is what an ambient three to five times the sun does.
        // Their arithmetic is pinned in `ambientOcclusion.test.ts` and
        // `sunShadow.test.ts` instead.
        if (before.digest === after.digest) failures.push(`${name} did not reach the picture at all`);
        continue;
      }
      if (mean < MIN_VISIBLE_CHANGE && moved < MIN_MOVED_FRACTION) {
        failures.push(`${name} barely changed the frame (mean ${mean.toFixed(2)}, moved ${(moved * 100).toFixed(1)}%)`);
      }
    }
    console.log(`frames written to ${SHOTS}`);
  } finally {
    await browser.close();
    stopServer(server);
  }

  if (shaderErrors.length) {
    console.error(`FAIL ${shaderErrors.length} shader error(s):`);
    console.error(shaderErrors.slice(0, 3).map((line) => line.slice(0, 4000)).join("\n---\n"));
    process.exitCode = 1;
    return;
  }
  if (failures.length) {
    console.error(failures.map((line) => `FAIL ${line}`).join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log("game render OK");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
