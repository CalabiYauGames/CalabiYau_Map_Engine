/**
 * GPU regression for placement ghosts and singular actor transforms.
 *
 *   node e2e/preview-bloom.mjs
 *   E2E_PORT=5173 node e2e/preview-bloom.mjs
 *
 * The script creates its own editable map, then proves each requested ghost in
 * two independent ways: it adds the expected scene draw layer(s), and its
 * composited pixels cover the same region as the actor after it is placed.
 * Finally it writes a zero to one scale axis and exercises the game-rendering
 * bloom chain, where a singular batch normal matrix used to poison the whole
 * HDR target with NaNs and produce a black frame or black bars.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5173);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
const IMAGE_SIZE = 20;
const GRID_SIZE = 128;
const DIFF_THRESHOLD = 3;

const ITEMS = [
  { id: "94", name: "灵魂铁笼", ghostLayers: 2 },
  { id: "107", name: "南瓜", ghostLayers: 1 },
  { id: "150", name: "指示牌", ghostLayers: 1 },
];

const settingRow = (label) => `.setting-row:has(label:text-is("${label}"))`;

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

/** A small deterministic image, so the run needs no fixture or map file. */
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
      raw.push(Buffer.from([
        40 + (x * 180) / Math.max(1, size - 1),
        55 + (y * 155) / Math.max(1, size - 1),
        190 - (x * 95) / Math.max(1, size - 1),
      ]));
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(raw))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Decode the non-interlaced RGB/RGBA PNG Playwright emits for a screenshot. */
function decodePng(buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 4;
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
    } else if (type === "IDAT") {
      compressed.push(Buffer.from(body));
    } else if (type === "IEND") {
      break;
    }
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

function pixelDelta(left, right, pixel) {
  const l = pixel * left.channels;
  const r = pixel * right.channels;
  return (
    Math.abs(left.pixels[l] - right.pixels[r])
    + Math.abs(left.pixels[l + 1] - right.pixels[r + 1])
    + Math.abs(left.pixels[l + 2] - right.pixels[r + 2])
  ) / 3;
}

/** Changed-pixel mask and its screen-space extent. */
function difference(left, right, threshold = DIFF_THRESHOLD, region = null) {
  if (left.width !== right.width || left.height !== right.height) throw new Error("screenshot sizes changed mid-test");
  const mask = new Uint8Array(left.width * left.height);
  let changed = 0;
  let total = 0;
  let minX = left.width;
  let minY = left.height;
  let maxX = -1;
  let maxY = -1;
  const minRegionX = Math.max(0, Math.floor(region?.minX ?? 0));
  const minRegionY = Math.max(0, Math.floor(region?.minY ?? 0));
  const maxRegionX = Math.min(left.width, Math.ceil(region?.maxX ?? left.width));
  const maxRegionY = Math.min(left.height, Math.ceil(region?.maxY ?? left.height));
  for (let y = minRegionY; y < maxRegionY; y += 1) {
    for (let x = minRegionX; x < maxRegionX; x += 1) {
      const pixel = y * left.width + x;
      const delta = pixelDelta(left, right, pixel);
      total += delta;
      if (delta < threshold) continue;
      mask[pixel] = 1;
      changed += 1;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return {
    mask,
    changed,
    mean: total / Math.max(1, (maxRegionX - minRegionX) * (maxRegionY - minRegionY)),
    width: maxX >= minX ? maxX - minX + 1 : 0,
    height: maxY >= minY ? maxY - minY + 1 : 0,
  };
}

/** How much of the placed actor's changed region the preview also occupies. */
function maskCoverage(preview, placed) {
  let overlap = 0;
  for (let index = 0; index < preview.mask.length; index += 1) {
    if (preview.mask[index] && placed.mask[index]) overlap += 1;
  }
  return overlap / Math.max(1, placed.changed);
}

/** Brightness and exact near-black stripes in the final bloom frame. */
function inspectFrame(image) {
  const nearBlack = (x, y) => {
    const offset = (y * image.width + x) * image.channels;
    return image.pixels[offset] <= 3 && image.pixels[offset + 1] <= 3 && image.pixels[offset + 2] <= 3;
  };
  let luminance = 0;
  let nonBlack = 0;
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const offset = (y * image.width + x) * image.channels;
      const value = image.pixels[offset] * 0.2126 + image.pixels[offset + 1] * 0.7152 + image.pixels[offset + 2] * 0.0722;
      luminance += value;
      if (value > 8) nonBlack += 1;
    }
  }
  const blackRows = [];
  const blackColumns = [];
  // Ignore the outermost pixel, which can legitimately be a canvas border.
  for (let y = 1; y < image.height - 1; y += 1) {
    let dark = 0;
    for (let x = 0; x < image.width; x += 1) if (nearBlack(x, y)) dark += 1;
    if (dark / image.width >= 0.99) blackRows.push(y);
  }
  for (let x = 1; x < image.width - 1; x += 1) {
    let dark = 0;
    for (let y = 0; y < image.height; y += 1) if (nearBlack(x, y)) dark += 1;
    if (dark / image.height >= 0.99) blackColumns.push(x);
  }
  const pixels = image.width * image.height;
  return {
    meanLuminance: luminance / pixels,
    nonBlackFraction: nonBlack / pixels,
    blackRows,
    blackColumns,
  };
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const value = message.text();
      if (/shader|glsl|webglprogram|program validation/i.test(value)) shaderErrors.push(value);
    });

    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    // Generate a real editable scene without relying on directory permissions.
    await page.click('.activity-button[aria-label*="工具"]');
    const imageTool = page.locator('.tool-card:has(strong:text-is("图片转地图画"))');
    await imageTool.waitFor({ state: "visible", timeout: 30_000 });
    await imageTool.locator(".tool-card-button").click();
    await page.waitForSelector("input[type=file]", { timeout: 20_000 });
    // Map size is a persisted authoring setting. Pin it so the generated
    // scene and the placement bounds below describe the same 128 x 128 grid.
    await page.locator(`${settingRow("地图大小")} select`).selectOption("2");
    await page.locator("input[type=file]").first().setInputFiles({
      name: "preview-bloom-gradient.png",
      mimeType: "image/png",
      buffer: makePng(IMAGE_SIZE),
    });
    await page.waitForFunction(
      () => !document.querySelector(".dialog-footer .secondary-command")?.disabled,
      undefined,
      { timeout: 60_000 },
    );
    await page.locator('button:has-text("生成并预览")').click();
    await page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    // Assets and textures settle independently of the generated scene bytes.
    await page.waitForTimeout(10_000);

    const canvas = page.locator("canvas.scene-canvas");
    await canvas.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press("Home");
    await page.keyboard.down("KeyS");
    await page.waitForTimeout(1_400);
    await page.keyboard.up("KeyS");
    await page.waitForTimeout(800);

    // Neutral, static lighting makes the preview/placed pixel comparison
    // deterministic. The same controls are explicitly turned back on below.
    const openQuality = async () => {
      await page.locator('.activity-button[aria-label="设置"]').click();
      await page.waitForSelector(".settings-dialog", { timeout: 20_000 });
      await page.locator('.settings-nav button:has-text("画质")').click();
      await page.waitForSelector(settingRow("游戏画面还原"), { timeout: 20_000 });
    };
    const closeSettings = async () => {
      await page.locator(".settings-dialog .dialog-footer .primary-command").first().click();
      await page.waitForSelector(".settings-dialog", { state: "detached", timeout: 20_000 });
      await page.waitForTimeout(1_000);
    };
    const settingToggle = (label) => page.locator(`${settingRow(label)} input[type=checkbox]`).first();

    await openQuality();
    const gameToggle = settingToggle("游戏画面还原");
    const bloomToggle = settingToggle("全屏泛光");
    if (!(await gameToggle.isEnabled()) || !(await bloomToggle.isEnabled())) {
      throw new Error("GPU acceleration is unavailable; this regression requires the hardware post-process path");
    }
    await gameToggle.setChecked(false);
    await bloomToggle.setChecked(false);
    await closeSettings();

    const editMode = page.locator('.top-toolbar button[title^="编辑模式"]');
    if (!(await editMode.getAttribute("class"))?.includes("is-active")) await editMode.click();
    await page.locator('.workspace-panel[aria-label="世界编辑器"]').waitFor();
    await page.waitForTimeout(900);
    await page.locator('.top-toolbar .tool-button[aria-label^="放置"]').click();
    await page.waitForTimeout(300);

    const canvasBox = await canvas.boundingBox();
    const pointAt = (fx, fy) => ({ x: canvasBox.x + canvasBox.width * fx, y: canvasBox.y + canvasBox.height * fy });
    const statusText = async () => ((await page.locator(".status-bar").textContent()) ?? "").replace(/\s+/g, " ");
    const metrics = async () => {
      await page.waitForTimeout(650);
      const text = await statusText();
      return {
        draw: Number(text.match(/draw ([\d,]+)/)?.[1].replace(/,/g, "") ?? -1),
        triangles: Number(text.match(/tris ([\d,]+)/)?.[1].replace(/,/g, "") ?? -1),
      };
    };
    const cellAt = async (fx, fy) => {
      const point = pointAt(fx, fy);
      await page.mouse.move(point.x, point.y);
      await page.waitForTimeout(90);
      const text = await statusText();
      const match = text.match(/格 (-?\d+), (-?\d+), (-?\d+)/);
      if (!match) return null;
      return [Number(match[1]), Number(match[2]), Number(match[3])];
    };

    // Pick three well-separated surface points before placed props can become
    // candidates themselves.
    const targets = [];
    const seenCells = new Set();
    for (let fy = 0.86; fy >= 0.25 && targets.length < ITEMS.length; fy -= 0.025) {
      for (let fx = 0.25; fx <= 0.86 && targets.length < ITEMS.length; fx += 0.025) {
        const cell = await cellAt(fx, fy);
        if (!cell || cell[0] < 1 || cell[0] >= GRID_SIZE - 1 || cell[1] < 1 || cell[1] >= GRID_SIZE - 1) continue;
        const key = cell.join(":");
        if (seenCells.has(key)) continue;
        const point = pointAt(fx, fy);
        if (targets.some((target) => Math.hypot(target.x - point.x, target.y - point.y) < 90)) continue;
        seenCells.add(key);
        targets.push({ ...point, fx, fy, cell });
      }
    }
    if (targets.length !== ITEMS.length) throw new Error(`only found ${targets.length} separated placement surfaces`);

    const search = page.locator('input[aria-label="搜索物品"]');
    const panelBox = await search.boundingBox();
    const hideGhost = async () => {
      await page.mouse.move(panelBox.x + panelBox.width / 2, panelBox.y + panelBox.height / 2);
      await page.waitForTimeout(700);
    };
    const pickItem = async (id) => {
      await search.fill(id);
      await page.waitForTimeout(250);
      const rows = page.locator(".palette-row");
      if ((await rows.count()) !== 1) throw new Error(`ItemID ${id} did not resolve to one palette row`);
      await rows.first().click();
      await hideGhost();
    };
    const shootCanvas = async (name) => {
      const bytes = await canvas.screenshot();
      writeFileSync(resolve(SHOTS, `${name}.png`), bytes);
      return decodePng(bytes);
    };

    const previews = [];
    for (let index = 0; index < ITEMS.length; index += 1) {
      const item = ITEMS[index];
      const target = targets[index];
      await pickItem(item.id);
      const hiddenMetrics = await metrics();
      const hidden = await shootCanvas(`preview-${item.id}-hidden`);

      await page.mouse.move(target.x, target.y);
      await page.waitForTimeout(900);
      const hover = await statusText();
      if (!hover.includes(`格 ${target.cell.join(", ")}`)) failures.push(`${item.name}: hover left its chosen placement cell (${hover})`);
      const shownMetrics = await metrics();
      const shown = await shootCanvas(`preview-${item.id}-ghost`);
      const local = {
        minX: target.x - canvasBox.x - 100,
        maxX: target.x - canvasBox.x + 100,
        minY: target.y - canvasBox.y - 100,
        maxY: target.y - canvasBox.y + 100,
      };
      const ghostDifference = difference(hidden, shown, DIFF_THRESHOLD, local);

      // Place the same actor, then remove hover so this is the complete actual
      // prefab over exactly the background used for the ghost comparison.
      await page.mouse.click(target.x, target.y);
      await page.waitForTimeout(900);
      await hideGhost();
      const placed = await shootCanvas(`preview-${item.id}-placed`);
      const placedDifference = difference(hidden, placed, DIFF_THRESHOLD, local);
      const coverage = maskCoverage(ghostDifference, placedDifference);
      const drawDelta = shownMetrics.draw - hiddenMetrics.draw;
      previews.push({ item, drawDelta, ghostDifference, placedDifference, coverage });

      console.log(
        `  ${item.id.padStart(3)} ${item.name.padEnd(5)} draw +${drawDelta}`
        + ` ghost ${ghostDifference.changed} px placed ${placedDifference.changed} px coverage ${(coverage * 100).toFixed(1)}%`,
      );
      if (ghostDifference.changed < 80 || ghostDifference.width < 8 || ghostDifference.height < 8) {
        failures.push(`${item.name}: ghost changed only ${ghostDifference.changed} pixels in ${ghostDifference.width}x${ghostDifference.height}`);
      }
      if (placedDifference.changed < 80) failures.push(`${item.name}: placed actor did not produce a measurable reference`);
      if (coverage < 0.3) failures.push(`${item.name}: ghost covers only ${(coverage * 100).toFixed(1)}% of its placed model`);
    }

    // The hover cell outline contributes the same one call to every item, so
    // the multi-part cage must add one more call than either one-part prop.
    const cage = previews.find((entry) => entry.item.id === "94");
    const pumpkin = previews.find((entry) => entry.item.id === "107");
    const sign = previews.find((entry) => entry.item.id === "150");
    // One call is the hover outline. The cage adds an opaque part and a
    // depth-faded translucent part, whose depth pass accounts for its second
    // extra call; the single-surface props only add their actor layer.
    if (pumpkin.drawDelta !== sign.drawDelta || cage.drawDelta !== pumpkin.drawDelta + 2) {
      failures.push(`ghost layer deltas were cage/pumpkin/sign ${cage.drawDelta}/${pumpkin.drawDelta}/${sign.drawDelta}`);
    }
    if (cage.coverage < 0.4) failures.push(`灵魂铁笼 preview is incomplete: only ${(cage.coverage * 100).toFixed(1)}% placed-pixel coverage`);

    // Select one of the newly placed actors with the transformer and put one
    // legal zero into its free transform.
    await page.locator('.top-toolbar .tool-button[aria-label^="变换器"]').click();
    await page.waitForTimeout(300);
    let selectedPoint = null;
    for (const target of [...targets].reverse()) {
      await page.mouse.click(target.x, target.y);
      await page.waitForTimeout(350);
      if (/选中 1/.test(await statusText())) {
        selectedPoint = target;
        break;
      }
    }
    if (!selectedPoint) throw new Error(`no placed actor could be selected for zero-scale regression: ${await statusText()}`);

    await page.mouse.click(selectedPoint.x, selectedPoint.y, { button: "right" });
    const details = page.locator(".edit-menu");
    await details.waitFor({ state: "visible", timeout: 5_000 });
    const scaleFields = page.locator('.editor-vector:has(.editor-vector-label:text-is("缩放")) input');
    if ((await scaleFields.count()) !== 3) throw new Error("selection details did not expose three scale axes");
    await scaleFields.nth(1).fill("0");
    await scaleFields.nth(1).dispatchEvent("change");
    await page.waitForTimeout(700);
    if (Number(await scaleFields.nth(1).inputValue()) !== 0) failures.push("scale editor did not retain zero");
    if (!((await details.textContent()) ?? "").includes("缩放为 0")) failures.push("selection details did not report the zero scale");
    // The selection column is resident while editing, so Escape empties it
    // rather than removing it: wait for the inspector, not the panel, to go.
    await page.keyboard.press("Escape");
    await scaleFields.first().waitFor({ state: "detached", timeout: 5_000 });

    // Exercise the exact full-screen chain from the report: game picture plus
    // six-level bloom, not browser fullscreen.
    await openQuality();
    await gameToggle.setChecked(true);
    await bloomToggle.setChecked(true);
    if (!(await gameToggle.isChecked()) || !(await bloomToggle.isChecked())) failures.push("game rendering or full-screen bloom did not stay enabled");
    await closeSettings();
    await page.waitForTimeout(8_000);

    const finalImage = await shootCanvas("zero-scale-fullscreen-bloom");
    const frame = inspectFrame(finalImage);
    console.log(
      `  bloom frame mean ${frame.meanLuminance.toFixed(1)}, non-black ${(frame.nonBlackFraction * 100).toFixed(1)}%,`
      + ` black rows ${frame.blackRows.length}, columns ${frame.blackColumns.length}`,
    );
    if (frame.meanLuminance < 10 || frame.nonBlackFraction < 0.25) {
      failures.push(`zero-scale bloom frame is effectively black (mean ${frame.meanLuminance.toFixed(1)}, non-black ${(frame.nonBlackFraction * 100).toFixed(1)}%)`);
    }
    if (frame.blackRows.length || frame.blackColumns.length) {
      failures.push(`zero-scale bloom frame contains black bars (rows ${frame.blackRows.slice(0, 8)}, columns ${frame.blackColumns.slice(0, 8)})`);
    }
  } finally {
    await browser.close();
    stopServer(server);
  }

  if (shaderErrors.length) {
    failures.push(`${shaderErrors.length} shader error(s): ${shaderErrors.slice(0, 2).join(" | ").slice(0, 3000)}`);
  }
  if (failures.length) {
    console.error("\nFAILED:");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nOK: placement ghosts and zero-scale full-screen bloom (${SHOTS}).`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
