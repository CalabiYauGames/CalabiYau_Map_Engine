/**
 * GPU regression for the four character-shaped spawn/checkpoint markers.
 *
 *   node e2e/character-silhouette.mjs
 *   E2E_PORT=5173 node e2e/character-silhouette.mjs
 *
 * The cooked diffuse maps are single team colours. These actors therefore
 * need to be solid, unlit silhouettes: lighting or translucent self-overdraw
 * must not reveal the character's face, clothes, or internal mesh layers.
 * Each actor is photographed after leaving edit mode, and adjacent frames are
 * differenced so the colour test sees that actor rather than a guessed ROI.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5182);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
const MAP_CELLS = 64;
const DIFF_THRESHOLD = 4;
const READY_TEAM_PIXELS = 1_000;
const settingRow = (label) => `.setting-row:has(label:text-is("${label}"))`;

const ITEMS = [
  { id: "13", name: "出生点守方", team: "blue" },
  { id: "14", name: "出生点攻方", team: "red" },
  { id: "93", name: "追击子组件：复活点", team: "red" },
  { id: "154", name: "跑酷中间复活点", team: "red" },
];

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return crc ^ -1;
}

/** A deterministic neutral floor, generated without a fixture map. */
function makeFloorPng(size) {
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
  header[8] = 8;
  header[9] = 2;
  const raw = [];
  for (let y = 0; y < size; y += 1) {
    raw.push(Buffer.from([0]));
    for (let x = 0; x < size; x += 1) {
      const checker = (Math.floor(x / 5) + Math.floor(y / 5)) % 2;
      raw.push(Buffer.from(checker ? [88, 104, 94] : [102, 116, 106]));
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(raw))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Decode the non-interlaced RGB/RGBA PNG emitted by Playwright. */
function decodePng(buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const compressed = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error("unexpected screenshot PNG encoding");
      channels = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0;
      if (!channels) throw new Error(`unexpected screenshot PNG colour type ${body[9]}`);
    } else if (type === "IDAT") compressed.push(Buffer.from(body));
    else if (type === "IEND") break;
    offset += length + 12;
  }

  const raw = inflateSync(Buffer.concat(compressed));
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
        const estimate = left + up - upLeft;
        const fromLeft = Math.abs(estimate - left);
        const fromUp = Math.abs(estimate - up);
        const fromUpLeft = Math.abs(estimate - upLeft);
        value += fromLeft <= fromUp && fromLeft <= fromUpLeft ? left : fromUp <= fromUpLeft ? up : upLeft;
      }
      out[index] = value & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

function rgbAt(image, x, y) {
  const offset = (y * image.width + x) * image.channels;
  return [image.pixels[offset], image.pixels[offset + 1], image.pixels[offset + 2]];
}

function changedAt(before, after, x, y) {
  const left = rgbAt(before, x, y);
  const right = rgbAt(after, x, y);
  return (Math.abs(left[0] - right[0]) + Math.abs(left[1] - right[1]) + Math.abs(left[2] - right[2])) / 3 >= DIFF_THRESHOLD;
}

function teamPixel(rgb, team) {
  const [red, green, blue] = rgb;
  return team === "red"
    ? red >= 130 && red >= green + 65 && red >= blue + 65
    : blue >= 130 && blue >= red + 65 && blue >= green + 45;
}

function percentile(sorted, fraction) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * fraction)))];
}

/**
 * Measure the actor introduced between two final, non-editing frames.
 * Team-colour pixels are eroded by two device pixels before measuring colour,
 * so normal edge antialiasing cannot masquerade as lighting variation.
 */
function inspectActor(before, after, item, region) {
  if (before.width !== after.width || before.height !== after.height) throw new Error("canvas dimensions changed between final frames");
  const minX = Math.max(0, Math.floor(region.minX));
  const maxX = Math.min(after.width - 1, Math.ceil(region.maxX));
  const minY = Math.max(0, Math.floor(region.minY));
  const maxY = Math.min(after.height - 1, Math.ceil(region.maxY));
  const mask = new Uint8Array(after.width * after.height);
  let changed = 0;
  let team = 0;
  let lowX = after.width;
  let highX = -1;
  let lowY = after.height;
  let highY = -1;
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      if (!changedAt(before, after, x, y)) continue;
      changed += 1;
      lowX = Math.min(lowX, x);
      highX = Math.max(highX, x);
      lowY = Math.min(lowY, y);
      highY = Math.max(highY, y);
      if (!teamPixel(rgbAt(after, x, y), item.team)) continue;
      mask[y * after.width + x] = 1;
      team += 1;
    }
  }

  const channels = [[], [], []];
  for (let y = minY + 2; y <= maxY - 2; y += 1) {
    for (let x = minX + 2; x <= maxX - 2; x += 1) {
      let interior = true;
      for (let oy = -2; oy <= 2 && interior; oy += 1) {
        for (let ox = -2; ox <= 2; ox += 1) {
          if (!mask[(y + oy) * after.width + x + ox]) {
            interior = false;
            break;
          }
        }
      }
      if (!interior) continue;
      const rgb = rgbAt(after, x, y);
      for (let channel = 0; channel < 3; channel += 1) channels[channel].push(rgb[channel]);
    }
  }
  for (const values of channels) values.sort((left, right) => left - right);
  const median = channels.map((values) => percentile(values, 0.5));
  const p05 = channels.map((values) => percentile(values, 0.05));
  const p95 = channels.map((values) => percentile(values, 0.95));
  const spread = p95.map((high, index) => high - p05[index]);
  let tight = 0;
  for (let index = 0; index < channels[0].length; index += 1) {
    if (channels.every((values, channel) => Math.abs(values[index] - median[channel]) <= 4)) tight += 1;
  }
  return {
    changed,
    team,
    interior: channels[0].length,
    median,
    spread,
    tightFraction: tight / Math.max(1, channels[0].length),
    width: highX >= lowX ? highX - lowX + 1 : 0,
    height: highY >= lowY ? highY - lowY + 1 : 0,
  };
}

function teamPixelsInRegion(image, item, region) {
  const minX = Math.max(0, Math.floor(region.minX));
  const maxX = Math.min(image.width - 1, Math.ceil(region.maxX));
  const minY = Math.max(0, Math.floor(region.minY));
  const maxY = Math.min(image.height - 1, Math.ceil(region.maxY));
  let pixels = 0;
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      if (teamPixel(rgbAt(image, x, y), item.team)) pixels += 1;
    }
  }
  return pixels;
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

  const browser = await chromium.launch({
    args: ["--use-angle=d3d11", "--ignore-gpu-blocklist", "--enable-webgl-developer-extensions"],
  });
  const failures = [];
  const consoleErrors = [];
  const shaderErrors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    await page.addInitScript(() => {
      window.__characterSilhouetteContextLost = 0;
      document.addEventListener("webglcontextlost", () => { window.__characterSilhouetteContextLost += 1; }, true);
    });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      consoleErrors.push(text);
      if (/shader|glsl|webgl|program|context\s+lost|validation/i.test(text)) shaderErrors.push(text);
    });

    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    // Build a real floor through the authoring path, with no external map file.
    await page.locator('.activity-button[aria-label*="工具"]').click();
    const imageTool = page.locator('.tool-card:has(strong:text-is("图片转地图画"))');
    await imageTool.waitFor({ state: "visible", timeout: 30_000 });
    await imageTool.locator(".tool-card-button").click();
    await page.waitForSelector("input[type=file]", { timeout: 20_000 });
    await page.locator(`${settingRow("地图大小")} select`).selectOption("0");
    await page.locator(`${settingRow("朝向")} select`).selectOption("floor-xy");
    await page.locator("input[type=file]").first().setInputFiles({
      name: "character-silhouette-floor.png",
      mimeType: "image/png",
      buffer: makeFloorPng(40),
    });
    await page.waitForFunction(
      () => !document.querySelector(".dialog-footer .secondary-command")?.disabled,
      undefined,
      { timeout: 60_000 },
    );
    await page.locator('button:has-text("生成并预览")').click();
    const canvas = page.locator("canvas.scene-canvas");
    await canvas.waitFor({ state: "visible", timeout: NAVIGATION_MS });
    await page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    await page.waitForTimeout(8_000);

    // Remove the environment, film pipeline, and bloom from a colour test.
    const MAP_SETTINGS = ".map-settings-dialog";
    await page.locator('.top-toolbar .tool-button[aria-label="地图设置"]').click();
    await page.waitForSelector(MAP_SETTINGS, { timeout: 20_000 });
    const worldSwitch = `${MAP_SETTINGS} .map-setting:has(> .map-setting-head > label:text-is("天空预设")) input[type=checkbox]`;
    await page.locator(worldSwitch).setChecked(false);
    await page.locator(`${MAP_SETTINGS} .dialog-footer .primary-command`).click();
    await page.waitForSelector(MAP_SETTINGS, { state: "detached", timeout: 20_000 });

    const openQuality = async () => {
      await page.locator('.activity-button[aria-label="设置"]').click();
      await page.waitForSelector(".settings-dialog", { timeout: 20_000 });
      await page.locator('.settings-nav button:has-text("画质")').click();
      await page.waitForSelector(settingRow("游戏画面还原"), { timeout: 20_000 });
    };
    await openQuality();
    const toggle = (label) => page.locator(`${settingRow(label)} input[type=checkbox]`).first();
    if (!(await toggle("游戏画面还原").isEnabled()) || !(await toggle("全屏泛光").isEnabled())) {
      throw new Error("GPU acceleration is unavailable; this regression requires the hardware path");
    }
    await toggle("游戏画面还原").setChecked(false);
    await toggle("全屏泛光").setChecked(false);
    await page.locator(".settings-dialog .dialog-footer .primary-command").first().click();
    await page.waitForSelector(".settings-dialog", { state: "detached", timeout: 20_000 });
    await page.waitForTimeout(2_000);

    const gpu = await canvas.evaluate((element) => {
      const gl = element.getContext("webgl2") ?? element.getContext("webgl");
      if (!gl) return { renderer: "", vendor: "", version: "", context: "none" };
      const debug = gl.getExtension("WEBGL_debug_renderer_info");
      return {
        renderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        vendor: debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        version: gl.getParameter(gl.VERSION),
        context: typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext ? "webgl2" : "webgl",
      };
    });
    console.log(`  GPU ${gpu.renderer} (${gpu.context}, ${gpu.version})`);
    if (!gpu.renderer) failures.push("the scene canvas has no WebGL renderer");
    else if (!/direct3d11|d3d11/i.test(gpu.renderer)) failures.push(`renderer is not D3D11: ${gpu.renderer}`);

    // Move into the floor before taking the invariant camera pose used below.
    await canvas.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press("Home");
    await page.keyboard.down("KeyW");
    await page.waitForTimeout(650);
    await page.keyboard.up("KeyW");
    await page.waitForTimeout(1_000);

    const editorPanel = page.locator('.workspace-panel[aria-label="编辑器"]');
    const enterEditing = async () => {
      await page.locator('.top-toolbar button[title^="编辑模式"]').click();
      await editorPanel.waitFor({ state: "visible", timeout: 10_000 });
      await editorPanel.locator('button:has-text("退出编辑")').waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(700);
    };
    const exitEditing = async () => {
      await editorPanel.locator('button:has-text("退出编辑")').click();
      await page.locator('.workspace-panel[aria-label="工作区"]').waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(700);
    };
    const shootCanvas = async (name) => {
      const bytes = await canvas.screenshot();
      writeFileSync(resolve(SHOTS, `${name}.png`), bytes);
      return decodePng(bytes);
    };

    // Make the empty reference in the exact same non-editing UI state as every
    // later frame; editor entry/exit can otherwise move the canvas by a pixel.
    await enterEditing();
    await exitEditing();
    let previous = await shootCanvas("character-silhouette-empty");

    await enterEditing();
    const search = page.locator('input[aria-label="搜索物品"]');
    const panelBox = await search.boundingBox();
    if (!panelBox) throw new Error("the item search field had no bounds");
    const hideGhost = async () => {
      await page.mouse.move(panelBox.x + panelBox.width / 2, panelBox.y + panelBox.height / 2);
      await page.waitForTimeout(500);
    };
    const pick = async (itemId) => {
      await search.fill(itemId);
      await page.waitForTimeout(350);
      // Search also matches blueprint paths and descriptions, so a numeric
      // query can legitimately return other rows that merely contain the id.
      const row = page.locator(`.palette-row:has(.palette-row-id:text-is("${itemId}"))`);
      if ((await row.count()) !== 1) throw new Error(`ItemID ${itemId} did not resolve to one exact palette row`);
      await row.click();
      await page.locator('.top-toolbar .tool-button[aria-label^="放置"]').click();
      await page.waitForTimeout(350);
    };
    await pick(ITEMS[0].id);

    const status = async () => ((await page.locator(".status-edit").textContent()) ?? "").replace(/\s+/g, " ").trim();
    const cellAt = async (box, fx, fy) => {
      await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
      await page.waitForTimeout(80);
      const match = (await status()).match(/格\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)/);
      return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
    };
    const desired = [[0.22, 0.76], [0.42, 0.72], [0.62, 0.72], [0.82, 0.76]];
    const targets = [];
    const usedCells = new Set();
    const regionFor = (image, target) => {
      const scaleX = image.width / target.box.width;
      const scaleY = image.height / target.box.height;
      const localX = target.x - target.box.x;
      const localY = target.y - target.box.y;
      return {
        minX: (localX - 105) * scaleX,
        maxX: (localX + 105) * scaleX,
        minY: (localY - 270) * scaleY,
        maxY: (localY + 35) * scaleY,
      };
    };
    const findFloorTarget = async (wantX, wantY) => {
      const box = await canvas.boundingBox();
      if (!box) throw new Error("the scene canvas had no bounds in edit mode");
      const samples = [];
      for (let dy = -0.14; dy <= 0.14; dy += 0.02) {
        for (let dx = -0.14; dx <= 0.14; dx += 0.02) {
          const fx = wantX + dx;
          const fy = wantY + dy;
          if (fx < 0.1 || fx > 0.92 || fy < 0.38 || fy > 0.92) continue;
          samples.push({ fx, fy, distance: Math.hypot(dx, dy) });
        }
      }
      samples.sort((left, right) => left.distance - right.distance);
      for (const sample of samples) {
        const x = box.x + box.width * sample.fx;
        const y = box.y + box.height * sample.fy;
        if (targets.some((target) => Math.hypot(x - target.x, y - target.y) < 145)) continue;
        const cell = await cellAt(box, sample.fx, sample.fy);
        // The generated floor occupies Z=0. Its top face must therefore offer
        // Z=1; any other height came from a character or empty scene helper.
        if (!cell || cell[2] !== 1 || cell[0] < 0 || cell[0] >= MAP_CELLS || cell[1] < 0 || cell[1] >= MAP_CELLS) continue;
        if (usedCells.has(cell.join(":"))) continue;
        return { ...sample, x, y, cell, box };
      }
      throw new Error(`no current floor-top cell was available near ${wantX.toFixed(2)},${wantY.toFixed(2)}`);
    };

    const waitForStableCharacters = async (name, placements) => {
      const deadline = Date.now() + 30_000;
      let readyFrames = 0;
      let lastBytes = null;
      let lastImage = null;
      let lastCounts = [];
      while (Date.now() < deadline) {
        lastBytes = await canvas.screenshot();
        lastImage = decodePng(lastBytes);
        lastCounts = placements.map(({ item, target }) => teamPixelsInRegion(lastImage, item, regionFor(lastImage, target)));
        // A real character contributes 8k-12k team-colour pixels at this
        // framing. The pink placeholder cage can accidentally pass the loose
        // hue predicate in a few hundred pixels, so keep a wide gap between
        // "asset is ready" and "fallback geometry is on screen".
        if (lastCounts.every((count) => count >= READY_TEAM_PIXELS)) {
          readyFrames += 1;
          if (readyFrames >= 2) {
            writeFileSync(resolve(SHOTS, `${name}.png`), lastBytes);
            return lastImage;
          }
        } else {
          readyFrames = 0;
        }
        await page.waitForTimeout(650);
      }
      if (lastBytes) writeFileSync(resolve(SHOTS, `${name}-not-ready.png`), lastBytes);
      throw new Error(`${name}: character assets did not settle (team pixels ${lastCounts.join(", ")})`);
    };

    const reports = [];
    for (let index = 0; index < ITEMS.length; index += 1) {
      const item = ITEMS[index];
      if (index > 0) await pick(item.id);
      // Re-read the current scene after every editor round trip. A screen point
      // cached before earlier characters existed can later raycast into one of
      // them instead of the floor it originally named.
      const target = await findFloorTarget(...desired[index]);
      await page.mouse.move(target.x, target.y);
      await page.waitForTimeout(250);
      const hover = await status();
      const currentCell = hover.match(/格\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)/)?.slice(1).map(Number);
      if (!currentCell || currentCell.join(":") !== target.cell.join(":") || currentCell[2] !== 1) {
        throw new Error(`${item.name}: floor target changed before click (${hover})`);
      }
      await page.mouse.click(target.x, target.y);
      await page.waitForTimeout(1_000);
      await hideGhost();
      const added = Number(await editorPanel.locator('.editor-counts div:has(dt:text-is("新增")) dd').textContent());
      if (added !== index + 1) throw new Error(`${item.name}: edit model retained ${added}, expected ${index + 1} actors`);
      targets.push(target);
      usedCells.add(target.cell.join(":"));
      await exitEditing();

      const frameName = index === ITEMS.length - 1 ? "character-silhouette" : `character-silhouette-${item.id}`;
      const placements = targets.map((placedTarget, placedIndex) => ({ item: ITEMS[placedIndex], target: placedTarget }));
      const current = await waitForStableCharacters(frameName, placements);
      const region = regionFor(current, target);
      const report = inspectActor(previous, current, item, region);
      reports.push({ item, ...report });
      console.log(
        `  ${item.id.padStart(3)} ${item.name.padEnd(10)} diff ${String(report.changed).padStart(5)} px`
        + ` team ${String(report.team).padStart(5)} interior ${String(report.interior).padStart(5)}`
        + ` median ${report.median.join(",")} spread ${report.spread.join(",")}`
        + ` tight ${(report.tightFraction * 100).toFixed(1)}% size ${report.width}x${report.height}`,
      );
      if (report.changed < 120 || report.width < 14 || report.height < 28) {
        failures.push(`${item.name}: final actor is empty or too small (${report.changed} px, ${report.width}x${report.height})`);
      }
      if (report.team < 80 || report.team / Math.max(1, report.changed) < 0.55) {
        failures.push(`${item.name}: only ${report.team} of ${report.changed} changed pixels carry its ${item.team} team colour`);
      }
      if (report.interior < 25) failures.push(`${item.name}: only ${report.interior} interior team-colour pixels survived edge erosion`);
      if (report.spread.some((value) => value > 8) || report.tightFraction < 0.94) {
        failures.push(`${item.name}: interior is shaded rather than flat (spread ${report.spread.join(",")}, tight ${(report.tightFraction * 100).toFixed(1)}%)`);
      }
      previous = current;
      if (index < ITEMS.length - 1) await enterEditing();
    }

    await page.screenshot({ path: resolve(SHOTS, "character-silhouette-page.png") });
    const contextLost = await page.evaluate(() => window.__characterSilhouetteContextLost ?? 0);
    if (contextLost) failures.push(`WebGL context was lost ${contextLost} time(s)`);
  } finally {
    await browser.close();
    stopServer(server);
  }

  if (consoleErrors.length) failures.push(`${consoleErrors.length} console.error message(s): ${consoleErrors.slice(0, 3).join(" | ").slice(0, 3000)}`);
  if (shaderErrors.length) failures.push(`${shaderErrors.length} shader/WebGL error(s): ${shaderErrors.slice(0, 3).join(" | ").slice(0, 3000)}`);
  if (failures.length) {
    console.error("\nFAILED:");
    for (const failure of failures) console.error(`  - ${failure}`);
    console.error(`frames retained in ${SHOTS}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nOK: four flat character silhouettes rendered through D3D11 (${SHOTS}).`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
