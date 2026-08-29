/**
 * Put the item palette in front of a browser and check its pictures arrived.
 *
 *   node e2e/item-icons.mjs                  # spawns its own dev server
 *   E2E_PORT=5173 node e2e/item-icons.mjs    # reuses a warm one
 *
 * The icons are the one baked library whose consumer is the DOM rather than
 * the GPU, and every way it can fail is invisible to a unit test: the index
 * can name a URL nothing serves, the dev server can hand a PNG back under the
 * wrong content type, a bake can write a file no decoder accepts. All three
 * end the same way -- a palette of broken-image glyphs, or of nothing at all --
 * and `loadIconLibrary` reports success throughout, because the index it read
 * was fine.
 *
 * So this asks the browser: every row has an `<img>`, and every one of them
 * decoded to a picture with pixels in it. The frame it writes is for looking
 * at, which is the other half of the question -- whether a 24-pixel thumbnail
 * of the game's own art is legible at all.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5184);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
/** Rows to scroll past, which is more than one screen of a lazily-loaded list. */
const ROWS_TO_WALK = 60;

/** A tiny PNG, so the run needs no fixture on disk. Same as `volume-blocks.mjs`. */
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

/** Take a spawned dev server down, children included; see the note in the other scripts. */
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
  const check = (condition, message) => { if (!condition) failures.push(message); };
  try {
    // Twice the pixels: the thing being judged is a 24-pixel thumbnail.
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console error: ${message.text()}`);
    });
    // A 404 for an icon answers `loadIconLibrary` nothing -- it only read the
    // index -- so the network is watched rather than the loader's verdict.
    page.on("response", (response) => {
      if (response.url().includes("/artifacts/icon-v1/") && !response.ok()) {
        failures.push(`${response.status()} for ${response.url()}`);
      }
    });

    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    // The palette only appears with a map open, and the image tool is the one
    // way to get one without a file on disk or a folder grant.
    await page.click('.activity-button[aria-label*="工具"]');
    await page.waitForSelector('.tool-card:has(strong:text-is("图片转地图画"))', { timeout: 30_000 });
    await page.locator('.tool-card:has(strong:text-is("图片转地图画")) .tool-card-button').click();
    await page.waitForSelector("input[type=file]", { timeout: 20_000 });
    await page.locator("input[type=file]").first().setInputFiles({
      name: "gradient.png",
      mimeType: "image/png",
      buffer: makePng(8),
    });
    await page.waitForFunction(
      () => !document.querySelector(".dialog-footer .secondary-command")?.disabled,
      undefined,
      { timeout: 60_000 },
    );
    await page.locator('button:has-text("生成并预览")').click();
    await page.waitForTimeout(10_000);

    await page.locator('.activity-button[aria-label*="编辑器"]').click();
    await page.waitForSelector(".palette-row", { timeout: 30_000 });
    check(
      (await page.locator(".item-palette .editor-note:has-text('图标库未加载')").count()) === 0,
      "the palette reports the icon library as unloaded: run python -m tools.map_baker icons",
    );

    /**
     * Walk the list past its first screen.
     *
     * The images are lazy, so a check that only looked at what boot happened to
     * render would pass on a library with three good files and a hundred and
     * fifty broken ones.
     */
    const list = page.locator(".palette-list");
    const decoded = async () => page.evaluate(() => {
      const images = [...document.querySelectorAll(".palette-list img.palette-icon")];
      return {
        rows: document.querySelectorAll(".palette-row").length,
        blanks: document.querySelectorAll(".palette-row .palette-icon.is-blank").length,
        images: images.length,
        loaded: images.filter((image) => image.complete && image.naturalWidth > 0).length,
        pending: images.filter((image) => !image.complete).map((image) => image.src),
      };
    });
    let seen = 0;
    for (let step = 0; step < 12; step += 1) {
      await page.waitForTimeout(600);
      const state = await decoded();
      seen = Math.max(seen, state.images - state.pending.length);
      if (state.images - state.loaded - state.pending.length > 0) {
        failures.push(`${state.images - state.loaded - state.pending.length} icons finished loading with no pixels`);
      }
      if (seen >= ROWS_TO_WALK) break;
      await list.evaluate((element) => { element.scrollTop += element.clientHeight; });
    }

    const state = await decoded();
    check(state.rows > 100, `the palette listed ${state.rows} items, which is not the whole table`);
    check(state.blanks === 0, `${state.blanks} rows had no icon to draw`);
    check(state.images === state.rows, `${state.rows} rows carried ${state.images} images`);
    check(state.loaded >= ROWS_TO_WALK, `only ${state.loaded} icons decoded after walking ${ROWS_TO_WALK} rows`);
    console.log(`  ${state.rows} rows, ${state.loaded} icons decoded`);

    // 最近 is the other place an item is named, and its chip is a line of text
    // with the icon set into it rather than a flex row -- a different piece of
    // layout, and the only way to see it is to pick something.
    await list.evaluate((element) => { element.scrollTop = 0; });
    await page.waitForTimeout(500);
    await page.locator(".palette-row").nth(1).click();
    await page.locator(".palette-row").nth(4).click();
    await page.waitForSelector(".palette-recent .palette-chip", { timeout: 15_000 });
    const chips = await page.evaluate(() => {
      const images = [...document.querySelectorAll(".palette-recent .palette-chip img.palette-icon")];
      return {
        chips: document.querySelectorAll(".palette-recent .palette-chip").length,
        loaded: images.filter((image) => image.complete && image.naturalWidth > 0).length,
      };
    });
    check(chips.loaded === chips.chips, `${chips.chips} recent chips drew ${chips.loaded} icons`);

    await page.waitForTimeout(600);
    writeFileSync(resolve(SHOTS, "item-icons.png"), await page.locator(".workspace-panel").screenshot());
    console.log(`frame written to ${SHOTS}`);
  } finally {
    await browser.close();
    stopServer(server);
  }

  if (failures.length) {
    for (const failure of failures) console.error(`  ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("item icons: every palette row drew the game's own picture");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
