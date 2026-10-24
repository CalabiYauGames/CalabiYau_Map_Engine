/**
 * Browser acceptance for the place, paint and erase brush settings.
 *
 *   node e2e/brush-system.mjs
 *   E2E_PORT=5173 node e2e/brush-system.mjs
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5193);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(ORIGIN, { method: "HEAD" });
      if (response.status < 500) return true;
    } catch {
      // The local server is still starting.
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

function decodePng(buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const parts = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      channels = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0;
      if (body[8] !== 8 || body[12] !== 0 || channels === 0) throw new Error("unexpected screenshot PNG encoding");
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
        const guess = left + up - upLeft;
        const leftDistance = Math.abs(guess - left);
        const upDistance = Math.abs(guess - up);
        const diagonalDistance = Math.abs(guess - upLeft);
        value += leftDistance <= upDistance && leftDistance <= diagonalDistance
          ? left
          : upDistance <= diagonalDistance ? up : upLeft;
      } else if (filter !== 0) {
        throw new Error(`unsupported screenshot PNG filter ${filter}`);
      }
      out[index] = value & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

function canvasRange(buffer) {
  const { width, height, channels, pixels } = decodePng(buffer);
  let minimum = 255;
  let maximum = 0;
  const rowStep = Math.max(1, Math.floor(height / 80));
  const columnStep = Math.max(1, Math.floor(width / 100));
  for (let y = 0; y < height; y += rowStep) {
    for (let x = 0; x < width; x += columnStep) {
      const offset = (y * width + x) * channels;
      const value = (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3;
      minimum = Math.min(minimum, value);
      maximum = Math.max(maximum, value);
    }
  }
  return maximum - minimum;
}

function changedPixels(before, after, threshold = 20) {
  const first = decodePng(before);
  const second = decodePng(after);
  if (first.width !== second.width || first.height !== second.height) {
    throw new Error("preview screenshots did not have matching dimensions");
  }
  let changed = 0;
  const pixels = first.width * first.height;
  for (let index = 0; index < pixels; index += 1) {
    const firstOffset = index * first.channels;
    const secondOffset = index * second.channels;
    const delta = Math.max(
      Math.abs(first.pixels[firstOffset] - second.pixels[secondOffset]),
      Math.abs(first.pixels[firstOffset + 1] - second.pixels[secondOffset + 1]),
      Math.abs(first.pixels[firstOffset + 2] - second.pixels[secondOffset + 2]),
    );
    if (delta >= threshold) changed += 1;
  }
  return changed;
}

async function main() {
  mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let browser = null;
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };

  try {
    if (!(await waitForServer(1_000))) {
      server = spawn(process.execPath, [
        resolve(HERE, "../node_modules/vite/bin/vite.js"),
        "--host", "127.0.0.1", "--port", String(PORT), "--strictPort",
      ], { cwd: resolve(HERE, ".."), stdio: "ignore" });
      if (!(await waitForServer(90_000))) throw new Error(`dev server never answered on ${ORIGIN}`);
    }

    browser = await chromium.launch({
      channel: process.env.E2E_BROWSER_CHANNEL || undefined,
      args: ["--use-angle=d3d11"],
    });
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console error: ${message.text()}`);
    });
    await page.addInitScript(() => {
      localStorage.setItem("map-engine.settings.v2", JSON.stringify({
        state: { settings: { selectionPanelTrigger: "context-menu" } }, version: 2,
      }));
    });
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    // Build a small temporary map through the real generator. No local map or
    // directory is mounted, so the run cannot touch user data.
    await page.locator('.activity-button[aria-label*="\u5de5\u5177"]').click();
    const imageTool = page.locator('.tool-card:has(strong:text-is("\u56fe\u7247\u8f6c\u5730\u56fe\u753b")) .tool-card-button');
    await imageTool.waitFor({ timeout: 30_000 });
    await imageTool.click();
    await page.waitForSelector('.tool-dialog[aria-label="\u56fe\u7247\u8f6c\u5730\u56fe\u753b"] input[type="file"]', { timeout: 20_000 });
    await page.locator('.tool-dialog[aria-label="\u56fe\u7247\u8f6c\u5730\u56fe\u753b"] select')
      .filter({ has: page.locator('option[value="0"]') })
      .selectOption("0");
    await page.locator('.tool-dialog[aria-label="\u56fe\u7247\u8f6c\u5730\u56fe\u753b"] select')
      .filter({ has: page.locator('option[value="floor-xy"]') })
      .selectOption("floor-xy");
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 12;
      canvas.height = 12;
      const context = canvas.getContext("2d");
      for (let y = 0; y < canvas.height; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          context.fillStyle = `rgb(${40 + x * 12}, ${70 + y * 10}, ${160 - x * 4})`;
          context.fillRect(x, y, 1, 1);
        }
      }
      const blob = await new Promise((done) => canvas.toBlob(done, "image/png"));
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], "brush-fixture.png", { type: "image/png" }));
      const input = document.querySelector('.tool-dialog[aria-label="\u56fe\u7247\u8f6c\u5730\u56fe\u753b"] input[type="file"]');
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const preview = page.locator('button:text-is("\u751f\u6210\u5e76\u9884\u89c8")');
    await preview.waitFor({ timeout: 60_000 });
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll("button")]
        .find((candidate) => candidate.textContent?.trim() === "\u751f\u6210\u5e76\u9884\u89c8");
      return button instanceof HTMLButtonElement && !button.disabled;
    }, undefined, { timeout: 60_000 });
    await preview.click();
    await page.locator('.tool-dialog[aria-label="\u56fe\u7247\u8f6c\u5730\u56fe\u753b"]').waitFor({ state: "detached", timeout: NAVIGATION_MS });
    const canvas = page.locator("canvas.scene-canvas");
    await canvas.waitFor({ state: "visible", timeout: NAVIGATION_MS });
    await page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("\u573a\u666f\u5df2\u5c31\u7eea"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    check(canvasRange(await canvas.screenshot()) > 20, "desktop canvas rendered as a blank or flat image");

    const editMode = page.locator('.top-toolbar button[title^="\u7f16\u8f91\u6a21\u5f0f"]');
    if (!(await editMode.evaluate((element) => element.classList.contains("is-active")))) {
      await editMode.click();
    }
    const editorPanel = page.locator('.workspace-panel[aria-label="\u4e16\u754c\u7f16\u8f91\u5668"]');
    await page.waitForTimeout(300);
    if (!(await editorPanel.isVisible())) {
      await page.locator('.activity-button[aria-label*="\u4e16\u754c\u7f16\u8f91\u5668"]').click();
    }
    await editorPanel.waitFor({ timeout: 10_000 });

    const menu = page.locator(".edit-menu");
    const brushSection = menu.locator('.workspace-section:has(h3:text-is("\u7b14\u5237"))');
    const toolbarTool = (label) => page.locator(`.top-toolbar .tool-button[aria-label^="${label}"]`);
    const menuButton = (label) => menu.getByRole("button", { name: label, exact: true });
    const openMenu = async (edge = false) => {
      const box = await canvas.boundingBox();
      if (!box) throw new Error("scene canvas has no bounds");
      const x = edge ? box.x + box.width - 3 : box.x + box.width * 0.62;
      const y = edge ? box.y + box.height - 3 : box.y + box.height * 0.58;
      await page.mouse.click(x, y, { button: "right" });
      await menu.waitFor({ state: "visible", timeout: 5_000 });
    };
    const closeMenu = async () => {
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden", timeout: 5_000 });
    };
    const setRange = async (index, value) => {
      await brushSection.locator('input[type="range"]').nth(index).evaluate((input, next) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, String(next));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, value);
    };
    const setBrushNumber = async (label, value) => {
      const input = brushSection.locator(`input[aria-label="${label}"]`);
      await input.fill(String(value));
      await input.blur();
    };
    const waitForBrushNumber = async (label, value) => {
      await page.waitForFunction(({ wantedLabel, wantedValue }) => {
        const input = document.querySelector(`input[aria-label="${wantedLabel}"]`);
        return input instanceof HTMLInputElement && input.value === String(wantedValue);
      }, { wantedLabel: label, wantedValue: value }, { timeout: 3_000 }).catch(() => {});
      return brushSection.locator(`input[aria-label="${label}"]`).inputValue();
    };
    const setBuildLayer = async (axis, value) => {
      await menu.locator(`#edit-menu-build-${axis}`).evaluate((input, next) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, String(next));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, value);
    };
    const countFor = async (label) => Number(await page
      .locator(`.editor-counts div:has(dt:text-is("${label}")) dd`)
      .textContent());
    const waitForCountAtLeast = async (label, minimum) => {
      await page.waitForFunction(({ wantedLabel, wantedMinimum }) => {
        const row = [...document.querySelectorAll(".editor-counts div")]
          .find((candidate) => candidate.querySelector("dt")?.textContent?.trim() === wantedLabel);
        return Number(row?.querySelector("dd")?.textContent) >= wantedMinimum;
      }, { wantedLabel: label, wantedMinimum: minimum }, { timeout: 30_000 });
    };
    const statusHit = async () => {
      const [content = ""] = await page.locator(".status-edit").allTextContents();
      const text = content.replace(/\s+/g, " ").trim();
      const match = text.match(/\u683c\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)\s*\u00b7\s*(YZ \u9762\uff08X \u9650\u4f4d\uff09|XY \u9762\uff08Z \u9650\u4f4d\uff09)/);
      return match ? { cell: match.slice(1, 4).map(Number), plane: match[4], text } : null;
    };
    const waitForPlaneHit = async (plane, axis, value) => {
      await page.waitForFunction(({ wantedPlane, wantedAxis, wantedValue }) => {
        const text = (document.querySelector(".status-edit")?.textContent ?? "").replace(/\s+/g, " ").trim();
        const match = text.match(/\u683c\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)\s*\u00b7\s*(YZ \u9762\uff08X \u9650\u4f4d\uff09|XY \u9762\uff08Z \u9650\u4f4d\uff09)/);
        return match !== null && match[4] === wantedPlane && Number(match[1 + wantedAxis]) === wantedValue;
      }, { wantedPlane: plane, wantedAxis: axis, wantedValue: value }, { timeout: 5_000 });
      return statusHit();
    };
    const scanPlanePoints = async (plane, axis, value, wanted, accept = () => true) => {
      const box = await canvas.boundingBox();
      if (!box) throw new Error("scene canvas has no bounds while scanning the build limiter");
      const points = [];
      const seen = new Set();
      const samples = new Set();
      for (let fy = 0.18; fy <= 0.82 && points.length < wanted; fy += 0.035) {
        for (let fx = 0.46; fx <= 0.92 && points.length < wanted; fx += 0.035) {
          const point = { x: box.x + box.width * fx, y: box.y + box.height * fy };
          await page.mouse.move(point.x, point.y);
          await page.waitForTimeout(55);
          const hit = await statusHit();
          const [content = ""] = await page.locator(".status-edit").allTextContents();
          const text = content.replace(/\s+/g, " ").trim();
          if (text) samples.add(text);
          if (!hit || hit.plane !== plane || hit.cell[axis] !== value || !accept(hit.cell)) continue;
          const key = hit.cell.join(",");
          if (seen.has(key)) continue;
          if (points.some((candidate) => Math.hypot(candidate.point.x - point.x, candidate.point.y - point.y) < 72)) continue;
          seen.add(key);
          points.push({ point, cell: hit.cell });
        }
      }
      if (points.length < wanted) {
        throw new Error(
          `only ${points.length} of ${wanted} empty ${plane} cells were reachable; `
          + `status samples=${JSON.stringify([...samples].slice(0, 12))}`,
        );
      }
      return points;
    };
    const inspectSelectedCell = async ({ point }, expected, label) => {
      await page.mouse.click(point.x, point.y);
      await page.waitForFunction(
        () => (document.querySelector(".status-edit")?.textContent ?? "").includes("\u9009\u4e2d 1"),
        undefined,
        { timeout: 5_000 },
      );
      await page.mouse.click(point.x, point.y, { button: "right" });
      await menu.waitFor({ state: "visible", timeout: 5_000 });
      const inputs = menu.locator('.editor-vector:has(.editor-vector-label:text-is("\u683c\u5750\u6807")) input');
      await inputs.first().waitFor({ state: "visible", timeout: 5_000 });
      const actual = await inputs.evaluateAll((elements) => elements.map((input) => Number(input.value)));
      check(actual.join(",") === expected.join(","), `${label} landed at ${actual.join(",")} instead of ${expected.join(",")}`);
      await closeMenu();
      return actual;
    };
    const verifyLimiterPreview = async (
      target,
      plane,
      axis,
      value,
      shotName,
      label,
      requirePlaneHit = true,
      clipSize = 128,
    ) => {
      const clip = clipSize === null ? null : {
        x: Math.max(0, Math.floor(target.point.x - clipSize / 2)),
        y: Math.max(0, Math.floor(target.point.y - clipSize / 2)),
        width: clipSize,
        height: clipSize,
      };
      let withoutPreview;
      let withPreview;
      if (requirePlaneHit) {
        await page.mouse.move(10, 10);
        await page.waitForTimeout(150);
        withoutPreview = clip ? await page.screenshot({ clip }) : await canvas.screenshot();
        await page.mouse.move(target.point.x, target.point.y);
        await waitForPlaneHit(plane, axis, value);
        await page.waitForTimeout(150);
        withPreview = clip ? await page.screenshot({ clip }) : await canvas.screenshot();
      } else {
        await page.waitForTimeout(150);
        withPreview = clip ? await page.screenshot({ clip }) : await canvas.screenshot();
        await page.mouse.move(10, 10);
        await page.waitForTimeout(150);
        withoutPreview = clip ? await page.screenshot({ clip }) : await canvas.screenshot();
      }
      const previewPixels = changedPixels(withoutPreview, withPreview);
      const [status = ""] = await page.locator(".status-edit").allTextContents();
      const activeTool = await page.locator('.top-toolbar .tool-button[aria-pressed="true"]').allTextContents();
      check(
        previewPixels >= 24,
        `${label} did not draw a visible placement preview `
          + `(pixels=${previewPixels}, target=${target.cell.join(",")}, status=${status.trim()}, tool=${activeTool.join("/")})`,
      );
      writeFileSync(resolve(SHOTS, shotName), withPreview);
    };

    await toolbarTool("\u653e\u7f6e").click();
    await openMenu();
    check(await menu.locator("h3:text-is('\u7b14\u5237')").count() === 1, "place mode did not show brush settings");
    check((await menuButton("\u5355\u70b9").getAttribute("aria-pressed")) === "true", "place brush did not start as point");
    check((await menuButton("\u8fde\u7eed").getAttribute("aria-pressed")) === "true", "place brush did not start continuous");
    check((await menuButton("\u5e73\u9762").getAttribute("aria-pressed")) === "true", "place brush did not start in plane mode");
    check((await menuButton("\u5916\u6cbf").getAttribute("aria-pressed")) === "true", "place brush did not start with edge spacing");
    check(await menuButton("\u8986\u76d6").count() === 1 && await menuButton("\u4ec5\u7a7a\u683c").count() === 1, "place policy controls were missing");
    await menuButton("\u65b9\u5f62").click();
    await menuButton("\u7acb\u4f53").click();
    await setRange(0, 5);
    await setRange(1, 4);
    await waitForBrushNumber("\u7b14\u5237\u5927\u5c0f", 5);
    await waitForBrushNumber("\u7b14\u5237\u95f4\u8ddd", 4);
    await menuButton("\u4e2d\u5fc3").click();
    check(await waitForBrushNumber("\u7b14\u5237\u95f4\u8ddd", 8) === "8", "edge-to-center spacing did not preserve the anchor interval");
    await setBrushNumber("\u7b14\u5237\u95f4\u8ddd", 7);
    await setRange(0, 9);
    check(await waitForBrushNumber("\u7b14\u5237\u95f4\u8ddd", 11) === "11", "center spacing did not adapt to the brush size");
    await menuButton("\u5916\u6cbf").click();
    check(await waitForBrushNumber("\u7b14\u5237\u95f4\u8ddd", 3) === "3", "center-to-edge spacing did not preserve the outer clearance");
    await setRange(0, 5);
    await setRange(1, 4);
    await menuButton("\u5355\u6b21").click();
    await menuButton("\u4ec5\u7a7a\u683c").click();
    const xBuildLayer = menu.locator("#edit-menu-build-x");
    const zBuildLayer = menu.locator("#edit-menu-build-z");
    check(await menu.getByText("\u5efa\u9020\u9650\u4f4d", { exact: true }).count() === 1, "dual build limiter controls were missing");
    check((await xBuildLayer.getAttribute("max")) === "63", "X build limiter did not use the map X extent");
    check((await zBuildLayer.getAttribute("max")) === "127", "Z build limiter did not use the map Z extent");
    check(await menu.locator('input[aria-label="X 建造限位"]').count() === 1, "X build limiter numeric input was missing");
    check(await menu.locator('input[aria-label="Z 建造限位"]').count() === 1, "Z build limiter numeric input was missing");
    check(await menuButton("YZ \u9762\uff08X \u5c42\uff09").count() === 0, "obsolete build-plane selector was still present");
    check(await brushSection.locator('input[type="range"]').nth(1).isDisabled(), "single placement did not disable spacing");
    await closeMenu();

    await toolbarTool("\u6d82\u88c5").click();
    await openMenu();
    check(await menu.locator("h3:text-is('\u7b14\u5237')").count() === 1, "paint mode did not show brush settings");
    const rawDye = [1e6, -3, Math.fround(0.1234567)];
    for (let axis = 0; axis < 3; axis += 1) {
      const input = menu.getByRole("textbox", { name: `线性 ${["R", "G", "B"][axis]}`, exact: true });
      await input.fill(String(rawDye[axis]));
      await input.press("Enter");
    }
    await closeMenu();
    await openMenu();
    const committedDye = await menu.locator('[role="group"][aria-label="线性 RGB"] input')
      .evaluateAll((inputs) => inputs.map((input) => Number(input.value)));
    check(committedDye.every((value, axis) => value === rawDye[axis]), `raw dye was clipped or quantized: ${committedDye}`);
    const redInput = menu.getByRole("textbox", { name: "线性 R", exact: true });
    await redInput.fill("1e999");
    await redInput.press("Enter");
    check(await redInput.getAttribute("aria-invalid") === "true", "overflowing dye was accepted by the numeric control");
    await closeMenu();
    await openMenu();
    check(Number(await redInput.inputValue()) === 1e6, "invalid dye changed the committed value");
    writeFileSync(resolve(SHOTS, "brush-linear-dye-desktop.png"), await page.screenshot());
    await menu.getByRole("button", { name: "恢复涂装笔刷的默认颜色", exact: true }).click();
    check((await menuButton("\u5355\u70b9").getAttribute("aria-pressed")) === "true", "paint brush inherited place shape");
    check(await menuButton("\u8986\u76d6").count() === 0, "paint mode exposed placement policy");
    check(await brushSection.locator('input[type="range"]').nth(0).isDisabled(), "point paint left its unused size enabled");
    await menuButton("\u5706\u5f62").click();
    await setRange(0, 7);
    await setRange(1, 3);
    await menuButton("\u4e2d\u5fc3").click();
    await closeMenu();

    await toolbarTool("\u5220\u9664").click();
    await openMenu();
    check(await menu.locator("h3:text-is('\u7b14\u5237')").count() === 1, "erase mode did not show brush settings");
    check((await menuButton("\u5355\u70b9").getAttribute("aria-pressed")) === "true", "erase brush inherited another mode's shape");
    check(await menuButton("\u8986\u76d6").count() === 0, "erase mode exposed placement policy");
    await closeMenu();

    await toolbarTool("\u6d82\u88c5").click();
    await openMenu();
    check((await menuButton("\u4e2d\u5fc3").getAttribute("aria-pressed")) === "true", "paint spacing mode was not retained independently");
    check(await brushSection.locator('input[aria-label="\u7b14\u5237\u95f4\u8ddd"]').inputValue() === "9", "paint center spacing conversion was not retained");
    await closeMenu();

    await toolbarTool("\u653e\u7f6e").click();
    await openMenu();
    check((await menuButton("\u65b9\u5f62").getAttribute("aria-pressed")) === "true", "place shape was not retained independently");
    check((await menuButton("\u7acb\u4f53").getAttribute("aria-pressed")) === "true", "place volume mode was not retained independently");
    check((await menuButton("\u5355\u6b21").getAttribute("aria-pressed")) === "true", "place stroke mode was not retained independently");
    check((await menuButton("\u4ec5\u7a7a\u683c").getAttribute("aria-pressed")) === "true", "place collision policy was not retained");
    const brushNumberValues = await brushSection.locator('input[type="number"]').evaluateAll(
      (inputs) => inputs.map((input) => input.value),
    );
    check(brushNumberValues.join(",") === "5,4", "place size or spacing was not retained");
    check((await brushSection.locator('input[aria-label="笔刷大小"]').getAttribute("max")) === "127", "brush size did not use the current map limit");
    check((await brushSection.locator('input[aria-label="笔刷间距"]').getAttribute("max")) === "128", "brush spacing did not use the current map limit");

    // Both limiters are live at once. Candidate pixels come from the status
    // readout instead of guesses, so camera and sidebar changes cannot silently
    // move the test onto the other plane or outside the map.
    await menuButton("\u5e73\u9762").click();
    await menuButton("\u5355\u70b9").click();
    await menuButton("\u8fde\u7eed").click();
    await setRange(1, 1);
    const xLayer = 20;
    const zLayer = 2;
    await setBuildLayer("x", xLayer);
    await setBuildLayer("z", zLayer);
    await closeMenu();

    const xTargets = await scanPlanePoints(
      "YZ \u9762\uff08X \u9650\u4f4d\uff09",
      0,
      xLayer,
      3,
      ([x, y, z]) => x === xLayer && y >= 1 && y <= 62 && z >= zLayer + 2 && z <= 126,
    );
    const zTargets = await scanPlanePoints(
      "XY \u9762\uff08Z \u9650\u4f4d\uff09",
      2,
      zLayer,
      1,
      ([x, y, z]) => x >= 0 && x <= 63 && Math.abs(x - xLayer) >= 3 && y >= 0 && y <= 63 && z === zLayer,
    );
    await verifyLimiterPreview(
      xTargets[0],
      "YZ \u9762\uff08X \u9650\u4f4d\uff09",
      0,
      xLayer,
      "brush-system-x-limiter-preview.png",
      "empty X build limiter",
    );

    const beforeSingle = await countFor("\u65b0\u589e");
    await page.mouse.click(xTargets[0].point.x, xTargets[0].point.y);
    await waitForCountAtLeast("\u65b0\u589e", beforeSingle + 1);
    await toolbarTool("\u9009\u62e9").click();
    await inspectSelectedCell(xTargets[0], xTargets[0].cell, "X-limiter click");

    await toolbarTool("\u653e\u7f6e").click();
    const beforeDrag = await countFor("\u65b0\u589e");
    const historyBeforeDrag = Number((await page.locator(".editor-history-summary-position").textContent())
      ?.split("/")[1] ?? 0);
    await page.mouse.move(xTargets[1].point.x, xTargets[1].point.y);
    await page.mouse.down();
    await page.mouse.move(xTargets[2].point.x, xTargets[2].point.y, { steps: 16 });
    await page.mouse.up();
    await waitForCountAtLeast("\u65b0\u589e", beforeDrag + 2);
    await page.waitForFunction((previousCount) => {
      const position = document.querySelector(".editor-history-summary-position")?.textContent ?? "";
      const commandCount = Number(position.split("/")[1]);
      return Number.isFinite(commandCount) && commandCount >= previousCount + 1;
    }, historyBeforeDrag, { timeout: 5_000 });
    check(
      (await page.locator(".editor-history-summary-label").textContent())?.includes("\u653e\u7f6e"),
      "completed placement stroke was not published to the history summary",
    );
    await toolbarTool("\u9009\u62e9").click();
    const dragStart = await inspectSelectedCell(xTargets[1], xTargets[1].cell, "X-limiter drag start");
    const dragEnd = await inspectSelectedCell(xTargets[2], xTargets[2].cell, "X-limiter drag end");
    check(dragStart[0] === xLayer && dragEnd[0] === xLayer, "X-limiter drag did not stay locked to its starting X value");

    await toolbarTool("\u653e\u7f6e").click();
    await verifyLimiterPreview(
      zTargets[0],
      "XY \u9762\uff08Z \u9650\u4f4d\uff09",
      2,
      zLayer,
      "brush-system-z-limiter-preview.png",
      "empty Z build limiter",
    );
    const beforeZ = await countFor("\u65b0\u589e");
    await page.mouse.click(zTargets[0].point.x, zTargets[0].point.y);
    await waitForCountAtLeast("\u65b0\u589e", beforeZ + 1);
    await toolbarTool("\u9009\u62e9").click();
    const zPlaced = await inspectSelectedCell(zTargets[0], zTargets[0].cell, "Z-limiter click");
    check(zPlaced[2] === zLayer, "Z-limiter click did not use the configured Z value");
    await toolbarTool("\u653e\u7f6e").click();
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => !(document.querySelector(".status-edit")?.textContent ?? "").includes("\u9009\u4e2d"),
      undefined,
      { timeout: 3_000 },
    );

    // The real large-round fallback must remain a clipped sphere rather than
    // the aggregate box used by square brushes.
    await openMenu();
    await menuButton("\u5706\u5f62").click();
    await menuButton("\u7acb\u4f53").click();
    await setRange(0, 53);
    await waitForBrushNumber("\u7b14\u5237\u5927\u5c0f", 53);
    await page.waitForFunction(() => {
      const pressed = [...document.querySelectorAll('.edit-menu button[aria-pressed="true"]')]
        .map((button) => button.textContent?.trim());
      return pressed.includes("\u5706\u5f62") && pressed.includes("\u7acb\u4f53");
    }, undefined, { timeout: 3_000 });
    await closeMenu();
    const budgetTargets = await scanPlanePoints(
      "XY \u9762\uff08Z \u9650\u4f4d\uff09",
      2,
      zLayer,
      1,
      ([x, y, z]) => x >= 2 && x <= 61 && y >= 2 && y <= 61 && z === zLayer
        && Math.max(Math.abs(x - zPlaced[0]), Math.abs(y - zPlaced[1])) >= 3,
    );
    await verifyLimiterPreview(
      budgetTargets[0],
      "XY \u9762\uff08Z \u9650\u4f4d\uff09",
      2,
      zLayer,
      "brush-system-sphere-53-preview.png",
      "size-53 spherical brush",
      false,
      null,
    );

    // A map-scale volume crosses the former 65,536-cell guard. Use erase so
    // the real pointer path expands the whole footprint without materialising
    // hundreds of thousands of new actors merely for this acceptance check.
    await toolbarTool("\u5220\u9664").click();
    await openMenu();
    await menuButton("\u65b9\u5f62").click();
    await menuButton("\u7acb\u4f53").click();
    await setRange(0, 127);
    await menuButton("\u5355\u6b21").click();
    await closeMenu();
    const beforeWideErase = await countFor("\u5220\u9664");
    await page.mouse.click(budgetTargets[0].point.x, budgetTargets[0].point.y);
    await waitForCountAtLeast("\u5220\u9664", beforeWideErase + 1);
    check(await page.getByRole("alert").count() === 0, "map-scale brush still raised an operation-limit alert");
    await page.keyboard.press("Control+Z");

    // Hollow placement shares the same footprint for preview and commit. A
    // point placed at the same anchor afterwards proves the cube centre was
    // not consumed by either the shell or the stroke-wide cell tracker.
    await toolbarTool("\u653e\u7f6e").click();
    await openMenu();
    await menuButton("\u65b9\u5f62").click();
    await menuButton("\u7acb\u4f53").click();
    await setRange(0, 5);
    await menuButton("\u5355\u6b21").click();
    await menu.locator("#edit-menu-fill").selectOption("shell");
    await closeMenu();
    const beforeShell = await countFor("\u65b0\u589e");
    await page.mouse.click(budgetTargets[0].point.x, budgetTargets[0].point.y);
    await waitForCountAtLeast("\u65b0\u589e", beforeShell + 1);
    const afterShell = await countFor("\u65b0\u589e");

    await openMenu();
    await menuButton("\u5355\u70b9").click();
    await closeMenu();
    await page.mouse.click(budgetTargets[0].point.x, budgetTargets[0].point.y);
    await waitForCountAtLeast("\u65b0\u589e", afterShell + 1);
    await page.keyboard.press("Control+Z");
    await page.keyboard.press("Control+Z");

    writeFileSync(resolve(SHOTS, "brush-system-desktop.png"), await page.screenshot());

    await page.setViewportSize({ width: 390, height: 760 });
    await page.waitForTimeout(500);
    check(canvasRange(await canvas.screenshot()) > 20, "mobile canvas rendered as a blank or flat image");
    await openMenu(true);
    const mobileDye = menu.locator('[role="group"][aria-label="线性 RGB"] input');
    check(await mobileDye.count() === 3, "mobile brush was missing raw linear dye controls");
    const layout = await menu.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const controls = [...element.querySelectorAll("button, input, output")].map((control) => {
        const controlRect = control.getBoundingClientRect();
        return { left: controlRect.left, right: controlRect.right };
      });
      return {
        rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        viewport: { width: innerWidth, height: innerHeight },
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        controls,
      };
    });
    check(layout.rect.left >= 3 && layout.rect.top >= 3, `mobile menu escaped the top or left edge: ${JSON.stringify(layout.rect)}`);
    check(layout.rect.right <= layout.viewport.width - 3, `mobile menu escaped the right edge: ${JSON.stringify(layout.rect)}`);
    check(layout.rect.bottom <= layout.viewport.height - 3, `mobile menu escaped the bottom edge: ${JSON.stringify(layout.rect)}`);
    check(layout.scrollWidth <= layout.clientWidth + 1, `mobile menu overflowed horizontally: ${JSON.stringify(layout)}`);
    check(layout.controls.every((control) => control.left >= layout.rect.left - 1 && control.right <= layout.rect.right + 1), "a mobile brush control overflowed its menu");
    writeFileSync(resolve(SHOTS, "brush-system-mobile.png"), await page.screenshot());

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log("brush system: unlimited commits, hollow footprints, spherical preview, spacing modes, limiters, and responsive canvases behaved");
  } catch (error) {
    const failedPage = browser?.contexts()[0]?.pages()[0];
    await failedPage?.screenshot({ path: resolve(SHOTS, "brush-system-failure.png") }).catch(() => {});
    console.error(failures.join("\n"));
    throw error;
  } finally {
    await browser?.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
