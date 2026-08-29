/**
 * Put the blocks with hand-written shaders in front of a GPU and photograph them.
 *
 *   node e2e/volume-blocks.mjs                  # spawns its own dev server
 *   E2E_PORT=5173 node e2e/volume-blocks.mjs    # reuses a warm one
 *
 * 必杀区域, 伤害区 and 禁弦块 are the three blocks this viewer draws with a patch
 * of its own, and between them they are one question this repo cannot answer
 * anywhere else. `flameVolume.test.ts` and `waterVolume.test.ts` pin the
 * arithmetic and that each patch lands on a line that exists, and
 * `test_ugc_asset_map.py` pins what the baker read off the cooked instances --
 * but whether the shaders *compile*, and whether the batch builds a layer per
 * family at all, are questions about a driver. `game-render.mjs` asks them of
 * every other surface in the map and cannot ask them of these: it builds its
 * scene with the image tool, whose palette is paintable blocks, and none of
 * these three ever enters the frame.
 *
 * So this one builds the same wall and then drops the blocks on it through the
 * editor, which is the only path in the app that places an arbitrary ItemID.
 * Three things are asserted, none of them a digest:
 *
 * - No console error mentions a shader. three reports a failed compile and then
 *   draws nothing, so a typo in a patch is a green test and an empty viewport.
 * - The batch gains a layer per surface: a skirt and a cube for each hazard
 *   volume, one for 禁弦块. Fewer would mean two families sharing a batch, and
 *   a shared batch is a shared material -- every block the first one's colour.
 * - Each click reaches a distinct edit-model record, and the rendered batch
 *   gains the expected material layers. A net triangle delta cannot prove that:
 *   the place tool replaces the wall block already occupying the target cell.
 *
 * The picture it writes is for looking at: the flame's ramp and falloff, and
 * whether 禁弦块 is mint rather than the near-black its own caustics map is,
 * are judged by eye against the game's own screenshots.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5180);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;

/**
 * The blocks to place, and how many batch layers each is worth.
 *
 * A hazard volume is a two-mesh prefab -- an additive skirt around a
 * translucent cube -- so it batches as two. 禁弦块 is one cube.
 */
const VOLUMES = [
  { id: "87", name: "必杀区域", layers: 2 },
  { id: "10", name: "伤害区", layers: 2 },
  { id: "5", name: "禁弦块", layers: 1 },
];
const BLOCKS_EACH = 3;

/** A tiny PNG, so the run needs no fixture on disk. Same as `game-render.mjs`. */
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
  header[8] = 8;
  header[9] = 2;
  const raw = [];
  for (let y = 0; y < size; y += 1) {
    raw.push(Buffer.from([0]));
    for (let x = 0; x < size; x += 1) {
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

  const browser = await chromium.launch({ args: ["--use-angle=d3d11"] });
  const failures = [];
  const shaderErrors = [];
  try {
    // Three times the pixels, because the blocks are metre cubes across a
    // twenty-four metre wall and the thing being looked at is a gradient.
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 3 });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      if (/shader|glsl|program/i.test(text)) shaderErrors.push(text);
    });

    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    // A wall to stand the blocks against, built without touching a file.
    await page.click('.activity-button[aria-label*="工具"]');
    await page.waitForSelector('.tool-card:has(strong:text-is("图片转地图画"))', { timeout: 30_000 });
    await page.locator('.tool-card:has(strong:text-is("图片转地图画")) .tool-card-button').click();
    await page.waitForSelector("input[type=file]", { timeout: 20_000 });
    await page.locator("input[type=file]").first().setInputFiles({
      name: "gradient.png",
      mimeType: "image/png",
      buffer: makePng(24),
    });
    await page.waitForFunction(
      () => !document.querySelector(".dialog-footer .secondary-command")?.disabled,
      undefined,
      { timeout: 60_000 },
    );
    // Home looks at the wall's outer Y face. Keep that face one cell inside the
    // map so placement lands at Y=0 instead of the rejected Y=-1 boundary.
    await page.locator('input[aria-label="起点 Y"]').fill("1");
    await page.locator('button:has-text("生成并预览")').click();
    const canvas = page.locator("canvas.scene-canvas");
    await page.locator('.tool-dialog[aria-label="图片转地图画"]').waitFor({ state: "detached", timeout: NAVIGATION_MS });
    await canvas.waitFor({ state: "visible", timeout: NAVIGATION_MS });
    await page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );

    /** Draw calls and triangles, off the status bar, which is where they live. */
    const metrics = async () => {
      const text = ((await page.locator(".status-bar").textContent()) ?? "").replace(/\s+/g, " ");
      const draws = text.match(/draw ([\d,]+)/);
      const triangles = text.match(/tris ([\d,]+)/);
      return {
        draws: draws ? Number(draws[1].replace(/,/g, "")) : -1,
        triangles: triangles ? Number(triangles[1].replace(/,/g, "")) : -1,
      };
    };
    const before = await metrics();

    // Enter from the toolbar while the tools panel is selected. Editing must
    // automatically reveal its panel before the viewport is framed and swept.
    await page.locator('.top-toolbar button[title^="编辑模式"]').click();
    const editorPanel = page.locator('.workspace-panel[aria-label="编辑器"]');
    await editorPanel.waitFor({ state: "visible", timeout: 10_000 });
    await editorPanel.locator('button:has-text("退出编辑")').waitFor({ state: "visible", timeout: 10_000 });
    await canvas.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press("Home");
    await page.waitForTimeout(1_500);

    // Searched by ItemID rather than by name: the palette matches the raw id,
    // and a display name is a string in the cooked table that can be re-worded.
    const pick = async (itemId) => {
      await page.locator('input[aria-label="搜索物品"]').fill(itemId);
      await page.waitForTimeout(500);
      if ((await page.locator(".palette-row").count()) === 0) throw new Error(`item ${itemId} is not in the palette`);
      await page.locator(".palette-row").first().click();
      await page.waitForTimeout(400);
    };
    await pick(VOLUMES[0].id);
    await page.locator('.top-toolbar .tool-button[aria-label^="放置"]').click();
    await page.waitForTimeout(400);

    const box = await canvas.boundingBox();
    if (!box) throw new Error("the scene canvas had no bounds after entering edit mode");
    /**
     * Where on screen a cell of the map actually is.
     *
     * The place tool refuses anything outside the map, and most of this framing
     * is ground plane -- which reads as the cell one below the floor. So the
     * screen is swept for points whose hover cell is inside the 24x24 painting,
     * and the blocks are dropped on those rather than on guessed coordinates.
     */
    let lastStatus = "";
    const cellAt = async (fx, fy) => {
      await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
      await page.waitForTimeout(120);
      const text = ((await page.locator(".status-edit").textContent()) ?? "").replace(/\s+/g, " ").trim();
      lastStatus = text;
      const cell = text.match(/格\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)/);
      return cell ? [Number(cell[1]), Number(cell[2]), Number(cell[3])] : null;
    };
    const spotsByCell = new Map();
    for (let fy = 0.3; fy <= 0.88 && spotsByCell.size < 40; fy += 0.03) {
      for (let fx = 0.25; fx <= 0.85; fx += 0.03) {
        const cell = await cellAt(fx, fy);
        if (cell && cell[0] >= 0 && cell[0] <= 23 && cell[1] >= 0 && cell[1] <= 23) {
          const key = cell.join(",");
          if (!spotsByCell.has(key)) spotsByCell.set(key, [fx, fy]);
        }
      }
    }
    const wanted = VOLUMES.length * BLOCKS_EACH;
    const spots = [...spotsByCell.values()];
    if (spots.length < wanted) {
      throw new Error(
        `only ${spots.length} of the ${wanted} distinct placement cells were on screen; `
        + `last status=${JSON.stringify(lastStatus)}, canvas=${JSON.stringify(box)}`,
      );
    }
    const spread = spots.filter((_, index) => index % Math.max(1, Math.floor(spots.length / wanted)) === 0).slice(0, wanted);

    const place = async (fx, fy) => {
      await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
      await page.waitForTimeout(200);
      await page.mouse.down();
      await page.mouse.up();
      await page.waitForTimeout(500);
    };
    for (let index = 0; index < VOLUMES.length; index += 1) {
      if (index > 0) await pick(VOLUMES[index].id);
      for (const [fx, fy] of spread.slice(index * BLOCKS_EACH, (index + 1) * BLOCKS_EACH)) {
        await place(fx, fy);
      }
    }
    await page.waitForTimeout(1_500);

    // Every chosen screen point represents a different map cell, so the edit
    // model must retain one new record per click rather than silently replacing
    // an earlier volume placement.
    const countFor = async (label) => Number(await editorPanel.locator(`.editor-counts div:has(dt:text-is("${label}")) dd`).textContent());
    const added = await countFor("新增");
    if (added !== wanted) failures.push(`the edit model retained ${added} of ${wanted} placed volume records`);

    // Back out of edit mode before measuring: the editor's overlay batch is a
    // draw call of its own and the selection outline is another, and neither is
    // the thing being counted.
    await editorPanel.locator('button:has-text("退出编辑")').click();
    await page.locator('.workspace-panel[aria-label="工作区"]').waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(2_000);
    const after = await metrics();

    const gainedDraws = after.draws - before.draws;
    const expectedLayers = VOLUMES.reduce((total, volume) => total + volume.layers, 0);
    console.log(`  draws ${before.draws} -> ${after.draws}   triangles ${before.triangles} -> ${after.triangles}`);
    if (after.triangles <= 0) failures.push("the completed scene rendered no triangles");
    if (gainedDraws < expectedLayers) {
      failures.push(`the batch gained ${gainedDraws} layers, not the ${expectedLayers} these ${VOLUMES.length} families need`);
    }

    // The game's own picture, because the ramp is authored against it.
    const MAP_SETTINGS = ".map-settings-dialog";
    await page.locator('.top-toolbar .tool-button[aria-label="地图设置"]').click();
    await page.waitForSelector(MAP_SETTINGS, { timeout: 30_000 });
    const sky = `${MAP_SETTINGS} .map-setting:has(> .map-setting-head > label:text-is("天空预设"))`;
    await page.locator(`${sky} input[type=checkbox]`).setChecked(true);
    await page.waitForTimeout(300);
    await page.selectOption(`${sky} select`, "0");
    await page.locator(`${MAP_SETTINGS} .dialog-footer .primary-command`).click();
    await page.waitForSelector(MAP_SETTINGS, { state: "detached", timeout: 20_000 });
    await page.waitForTimeout(6_000);
    await canvas.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press("Home");
    await page.waitForTimeout(1_800);

    await canvas.screenshot({ path: resolve(SHOTS, "volume-blocks.png") });
    await page.screenshot({
      path: resolve(SHOTS, "volume-blocks-near.png"),
      clip: {
        x: box.x + box.width * 0.7,
        y: box.y + box.height * 0.5,
        width: box.width * 0.25,
        height: box.height * 0.32,
      },
    });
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
  console.log("volume blocks OK");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
