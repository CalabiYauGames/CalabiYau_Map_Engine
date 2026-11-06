/**
 * Drive the transformer against a real GPU and a real map.
 *
 *   node e2e/transformer.mjs                  # spawns its own dev server
 *   E2E_PORT=5173 node e2e/transformer.mjs    # reuses a warm one
 *
 * `editorGizmo.test.ts` pins the arithmetic -- where a ray meets an axis, what
 * a ratio does to a scale, which rotator a quaternion composition lands on --
 * and none of that says the handles are *reachable*. Three things can only be
 * asked of a browser:
 *
 * - The gizmo is drawn where the selection is. It is scaled per frame against
 *   the camera and drawn with the depth test off, so "on screen at all" and "in
 *   front of the block it belongs to" are questions about a projection matrix.
 * - A handle can be picked. The raycast runs against `handleTargets`, which is
 *   filtered by mode -- a bug there means the arrows are visible and dead, or
 *   that a hidden ring is grabbed from under them.
 * - A drag reaches the file. The whole chain -- press, capture, track, commit,
 *   scene metres to Unreal centimetres, model, overlay -- is only exercised end
 *   to end here.
 *
 * The handle is found rather than guessed: the controller sets the canvas
 * cursor to `grab` when the pointer is over one, so the screen is swept around
 * the selection until it changes. That is the same signal a user gets, and it
 * does not depend on knowing where the projection put the arrow.
 *
 * The pictures it writes are for looking at: whether the three arrows point the
 * way the axes helper does, and whether compact transforms expose only values
 * their record format can preserve.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5181);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;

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
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console: ${message.text()}`);
    });
    // The details checks below are about the click-anchored panel, so ask for
    // it: the default puts the same contents in the resident right-hand column.
    await page.addInitScript(() => {
      localStorage.setItem("map-engine.settings.v2", JSON.stringify({
        state: { settings: { selectionPanelTrigger: "context-menu" } }, version: 2,
      }));
    });

    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    // Something to transform, built without touching a file.
    await page.click('.activity-button[aria-label*="工具"]');
    await page.waitForSelector('.tool-card:has(strong:text-is("图片转地图画"))', { timeout: 30_000 });
    await page.locator('.tool-card:has(strong:text-is("图片转地图画")) .tool-card-button').click();
    await page.waitForSelector("input[type=file]", { timeout: 20_000 });
    await page.locator("input[type=file]").first().setInputFiles({
      name: "gradient.png",
      mimeType: "image/png",
      buffer: makePng(16),
    });
    await page.waitForFunction(
      () => !document.querySelector(".dialog-footer .secondary-command")?.disabled,
      undefined,
      { timeout: 60_000 },
    );
    await page.locator('button:has-text("生成并预览")').click();
    const canvas = page.locator("canvas.scene-canvas");
    await page.locator('.tool-dialog[aria-label="图片转地图画"]').waitFor({ state: "detached", timeout: NAVIGATION_MS });
    await canvas.waitFor({ state: "visible", timeout: NAVIGATION_MS });
    await page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );

    // Enter from the toolbar while the tools panel is still selected. Editing
    // owns the editor panel, so this also covers the automatic panel switch.
    const editMode = page.locator('.top-toolbar button[title^="编辑模式"]');
    if (!(await editMode.getAttribute("class"))?.includes("is-active")) await editMode.click();
    const editorPanel = page.locator('.workspace-panel[aria-label="世界编辑器"]');
    await editorPanel.waitFor({ state: "visible", timeout: 10_000 });

    // The panel transition changes the viewport width. Frame only after it has
    // settled, then back away so one block and its transformer fit on screen.
    await canvas.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press("Home");
    await page.waitForTimeout(1_500);
    await page.keyboard.down("KeyS");
    await page.waitForTimeout(1_800);
    await page.keyboard.up("KeyS");
    await page.waitForTimeout(800);

    const box = await canvas.boundingBox();
    if (!box) throw new Error("the scene canvas had no bounds after entering edit mode");
    const at = (fx, fy) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy });
    const status = async () => ((await page.locator(".status-edit").textContent()) ?? "").replace(/\s+/g, " ").trim();

    /**
     * A point that is over a real block, rather than over the build plane.
     *
     * The readout marks the second case with `· 平面` -- that is `onSurface`
     * being false, which is precisely "the ray hit no geometry". A cell index
     * alone will not do: the plane behind the painting reports perfectly
     * sensible cells that no block occupies, and clicking one selects nothing.
     */
    const surfaceCellAt = async (fx, fy) => {
      await page.mouse.move(at(fx, fy).x, at(fx, fy).y);
      await page.waitForTimeout(90);
      const text = await status();
      if (text.includes("平面")) return null;
      const cell = text.match(/格\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)/);
      return cell ? `${cell[1]}, ${cell[2]}, ${cell[3]}` : null;
    };
    const onSurfaceAt = async (fx, fy) => (await surfaceCellAt(fx, fy)) !== null;

    let target = null;
    let targetCell = null;
    let flipPeer = null;
    for (let fy = 0.28; fy <= 0.86 && !flipPeer; fy += 0.025) {
      for (let fx = 0.28; fx <= 0.82 && !flipPeer; fx += 0.025) {
        const label = await surfaceCellAt(fx, fy);
        if (!label) continue;
        const cell = label.split(",").map(Number);
        if (!target) {
          target = [fx, fy];
          targetCell = cell;
        } else if (
          cell[1] === targetCell[1]
          && cell[2] === targetCell[2]
          && Math.abs(cell[0] - targetCell[0]) >= 2
        ) {
          flipPeer = [fx, fy];
        }
      }
    }
    if (!target || !targetCell || !flipPeer) throw new Error("no stable X-axis flip pair was reachable on screen");
    // Arm the transformer, then pick a block for it to stand on.
    await page.locator('.top-toolbar .tool-button[aria-label^="变换器"]').click();
    await page.waitForTimeout(400);
    if ((await page.locator(".viewport-dock--transform").count()) === 0) {
      failures.push("the transformer's mode switch never appeared");
    }
    await page.mouse.move(at(...target).x, at(...target).y);
    await page.waitForTimeout(200);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(900);
    if (!/选中 \d+/.test(await status())) {
      throw new Error(`clicking a block with the transformer armed selected nothing: ${await status()}`);
    }

    // Selection details now live in the right-click panel instead of taking a
    // permanent column from the viewport. Open it only while a value is being
    // read or edited; a transformer drag needs the canvas unobstructed.
    const details = page.locator(".edit-menu");
    const openDetails = async (point) => {
      await page.mouse.click(point.x, point.y, { button: "right" });
      await details.waitFor({ state: "visible", timeout: 5_000 });
    };
    const closeDetails = async () => {
      await page.keyboard.press("Escape");
      await details.waitFor({ state: "hidden", timeout: 5_000 });
    };
    const origin = at(...target);

    // Holding the camera button still is not a delayed selection or details
    // gesture. Only a short right click opens the panel below.
    await page.mouse.move(origin.x, origin.y);
    await page.mouse.down({ button: "right" });
    await page.waitForTimeout(650);
    await page.mouse.up({ button: "right" });
    await page.waitForTimeout(250);
    if (await details.isVisible()) failures.push("a held right button opened the details panel");

    // A camera turn owns the whole right-button gesture, even if the pointer
    // comes back to exactly where it started before release. This catches the
    // easy-to-miss case where checking only the final coordinates opens the
    // details panel after a real turn.
    await page.mouse.move(origin.x, origin.y);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(origin.x + 24, origin.y + 12);
    await page.mouse.move(origin.x, origin.y);
    await page.mouse.up({ button: "right" });
    await page.waitForTimeout(250);
    if (await details.isVisible()) failures.push("a right-button camera turn opened the details panel");

    await openDetails(origin);
    const flipGroup = details.locator('[role="group"][aria-label="布局翻转"]');
    const flipButtons = flipGroup.locator("button");
    if ((await flipButtons.count()) !== 3) failures.push("right-click details did not expose all three layout flips");
    const singleFlipDisabled = await Promise.all([0, 1, 2].map((index) => flipButtons.nth(index).isDisabled()));
    if (singleFlipDisabled.some((disabled) => !disabled)) {
      failures.push(`single-cell layout flips were not all disabled: ${singleFlipDisabled.join(", ")}`);
    }
    const positionRow = page.locator('.editor-vector:has(.editor-vector-label:text-is("位置 cm")) input');
    if ((await positionRow.count()) !== 3) {
      throw new Error(`expected three 位置 cm fields, found ${await positionRow.count()}`);
    }
    const readPosition = async () => Promise.all(
      [0, 1, 2].map(async (index) => Number(await positionRow.nth(index).inputValue())),
    );
    const startPosition = await readPosition();
    await closeDetails();

    // Pick a second block from the same wall row. Reflecting this pair along X
    // swaps two occupied cells, so the command is deterministic and cannot be
    // rejected for colliding with an unselected block between them.
    await page.keyboard.down("Shift");
    try {
      await page.mouse.click(at(...flipPeer).x, at(...flipPeer).y);
    } finally {
      await page.keyboard.up("Shift");
    }
    await page.waitForFunction(
      () => /选中 2/.test(document.querySelector(".status-edit")?.textContent ?? ""),
      undefined,
      { timeout: 5_000 },
    );

    await openDetails(origin);
    const pairFlipDisabled = await Promise.all([0, 1, 2].map((index) => flipButtons.nth(index).isDisabled()));
    if (JSON.stringify(pairFlipDisabled) !== JSON.stringify([false, true, true])) {
      failures.push(`X-row flip availability was ${pairFlipDisabled.join(", ")}, expected false, true, true`);
    }
    await flipGroup.locator('button[aria-label="左右翻转布局（X 轴）"]').click();
    await page.waitForTimeout(150);
    if (!(await details.isVisible())) failures.push("layout flip closed the right-click panel");
    const flipUndoTitle = (await page.locator('.top-toolbar .tool-button[aria-label^="撤销"]').getAttribute("title")) ?? "";
    if (!/左右翻转 2 个/.test(flipUndoTitle)) failures.push(`undo does not name the layout flip: ${flipUndoTitle}`);
    await page.screenshot({ path: resolve(SHOTS, "transformer-layout-flip.png") });
    await closeDetails();

    // Both original cells remain occupied after the swap. Restore a single
    // selection so the handle checks below still exercise one compact actor.
    await page.mouse.click(origin.x, origin.y);
    await page.waitForFunction(
      () => /选中 1/.test(document.querySelector(".status-edit")?.textContent ?? ""),
      undefined,
      { timeout: 5_000 },
    );
    /**
     * Find a handle by the cursor, and drag it.
     *
     * The controller writes `grab` onto the canvas the moment the pointer is
     * over a handle, which is both the signal a user gets and the only one that
     * does not require knowing where the projection put the arrow. The sweep is
     * a ring around the selection, because that is where the arms are.
     */
    const grabHandle = async (origin) => {
      const cursor = async () => canvas.evaluate((node) => node.style.cursor);
      for (let radius = 18; radius <= 112; radius += 6) {
        const samples = Math.max(36, Math.ceil((2 * Math.PI * radius) / 8));
        for (let step = 0; step < samples; step += 1) {
          const angle = (step / samples) * Math.PI * 2;
          const point = { x: origin.x + Math.cos(angle) * radius, y: origin.y + Math.sin(angle) * radius };
          if (point.x < box.x + 4 || point.x > box.x + box.width - 4) continue;
          if (point.y < box.y + 4 || point.y > box.y + box.height - 4) continue;
          await page.mouse.move(point.x, point.y);
          await page.waitForTimeout(35);
          if ((await cursor()) === "grab") return point;
        }
      }
      return null;
    };

    /** All pickable points in the same sweep, for finding a ring's long chord. */
    const grabPoints = async (origin) => {
      const points = [];
      const cursor = async () => canvas.evaluate((node) => node.style.cursor);
      for (let radius = 18; radius <= 112; radius += 6) {
        const samples = Math.max(36, Math.ceil((2 * Math.PI * radius) / 8));
        for (let step = 0; step < samples; step += 1) {
          const angle = (step / samples) * Math.PI * 2;
          const point = { x: origin.x + Math.cos(angle) * radius, y: origin.y + Math.sin(angle) * radius };
          if (point.x < box.x + 4 || point.x > box.x + box.width - 4) continue;
          if (point.y < box.y + 4 || point.y > box.y + box.height - 4) continue;
          await page.mouse.move(point.x, point.y);
          await page.waitForTimeout(20);
          if ((await cursor()) === "grab") points.push(point);
        }
      }
      return points;
    };

    const handle = await grabHandle(origin);
    if (!handle) throw new Error("no transformer handle was pickable anywhere around the selection");
    console.log(`  handle found ${Math.round(handle.x - origin.x)}, ${Math.round(handle.y - origin.y)} px from the block`);

    await page.screenshot({ path: resolve(SHOTS, "transformer-move.png") });

    // Drag it well clear of where it started, so a move that lands on the snap
    // step is still unambiguously a move.
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    for (let step = 1; step <= 8; step += 1) {
      const t = step / 8;
      await page.mouse.move(handle.x + (handle.x - origin.x) * t * 1.6, handle.y + (handle.y - origin.y) * t * 1.6);
      await page.waitForTimeout(60);
    }
    await page.mouse.up();
    await page.waitForTimeout(900);

    await openDetails(origin);
    const movedPosition = await readPosition();
    await closeDetails();
    const shifted = movedPosition.some((value, index) => value !== startPosition[index]);
    if (!shifted) failures.push(`dragging an axis handle changed nothing: still ${startPosition.join(", ")}`);
    else console.log(`  moved ${startPosition.join(", ")} -> ${movedPosition.join(", ")} cm`);

    // The undo button names what it would take back, which is how the commit
    // says which model operation it actually reached.
    const undoTitle = (await page.locator('.top-toolbar .tool-button[aria-label^="撤销"]').getAttribute("title")) ?? "";
    if (!/微调|移动/.test(undoTitle)) failures.push(`undo does not name the move: ${undoTitle}`);

    // Turn, from the mode switch this time rather than the keyboard. The gizmo
    // followed the block, so the rings are around wherever it has got to --
    // which the detail fields cannot tell us in screen space, so the
    // sweep starts from the block's new position on screen.
    await page.locator('.viewport-dock--transform button:has-text("旋转")').click();
    await page.waitForTimeout(600);
    await openDetails(origin);
    const rotationRow = page.locator('.editor-vector:has(.editor-vector-label:text-is("旋转 °")) input');
    const readRotation = async () => Promise.all(
      [0, 1, 2].map(async (index) => Number(await rotationRow.nth(index).inputValue())),
    );
    const startRotation = await readRotation();
    await closeDetails();

    // Where the block ended up: the same on-surface sweep, but only near where
    // it was, so this finds the moved block rather than one of its neighbours.
    let moved = null;
    for (let radius = 0; radius <= 0.14 && !moved; radius += 0.02) {
      for (let step = 0; step < 24 && !moved; step += 1) {
        const angle = (step / 24) * Math.PI * 2;
        const fx = target[0] + Math.cos(angle) * radius;
        const fy = target[1] + Math.sin(angle) * radius * 1.6;
        if (fx < 0.05 || fx > 0.95 || fy < 0.05 || fy > 0.95) continue;
        if (await onSurfaceAt(fx, fy)) moved = { x: at(fx, fy).x, y: at(fx, fy).y };
      }
    }
    // Mode 1 exposes only its Yaw ring. Collect the whole pickable trace and
    // drag its longest screen-space chord: the ring angle is measured in a
    // world plane, so drawing a screen-space arc around a guessed block centre
    // does not reliably cross the forced 90-degree snap threshold.
    const ringPoints = await grabPoints(moved ?? origin);
    let chord = null;
    let chordLengthSq = 0;
    for (let first = 0; first < ringPoints.length; first += 1) {
      for (let second = first + 1; second < ringPoints.length; second += 1) {
        const dx = ringPoints[first].x - ringPoints[second].x;
        const dy = ringPoints[first].y - ringPoints[second].y;
        const lengthSq = dx * dx + dy * dy;
        if (lengthSq > chordLengthSq) {
          chordLengthSq = lengthSq;
          chord = [ringPoints[first], ringPoints[second]];
        }
      }
    }
    if (!chord || chordLengthSq < 60 * 60) {
      failures.push(`no usable ring chord was pickable after switching to 旋转: ${ringPoints.length} points, ${Math.round(Math.sqrt(chordLengthSq))} px span`);
    } else {
      const [start, end] = chord;
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      for (let step = 1; step <= 10; step += 1) {
        const t = step / 10;
        await page.mouse.move(
          start.x + (end.x - start.x) * t,
          start.y + (end.y - start.y) * t,
        );
        await page.waitForTimeout(60);
      }
      await page.mouse.up();
      await page.waitForTimeout(900);
      await openDetails(moved ?? origin);
      const turned = await readRotation();
      await closeDetails();
      if (turned.every((value, index) => value === startRotation[index])) {
        failures.push(`dragging a ring changed no angle: still ${startRotation.join(", ")}`);
      } else {
        console.log(`  turned ${startRotation.join(", ")} -> ${turned.join(", ")} degrees`);
      }
      const turnTitle = (await page.locator('.top-toolbar .tool-button[aria-label^="撤销"]').getAttribute("title")) ?? "";
      if (!/旋转/.test(turnTitle)) failures.push(`undo does not name the turn: ${turnTitle}`);
    }

    // Generated image blocks use transform mode 1. That record format can only
    // preserve unit scale, so neither the gizmo mode nor the numeric fields may
    // promise a scale that would disappear on save and reload.
    const scaleMode = page.locator('.viewport-dock--transform button:has-text("缩放")');
    if (!(await scaleMode.isDisabled())) failures.push("transform mode 1 still enabled the scale gizmo");
    await openDetails(moved ?? origin);
    const transformLabel = ((await page.locator('.edit-menu dt:text-is("transform") + dd').textContent()) ?? "").trim();
    if (!transformLabel.startsWith("1（网格 / 单位缩放 / 仅偏航）")) {
      failures.push(`the selected image block did not report transform mode 1: ${JSON.stringify(transformLabel)}`);
    }
    const scaleRow = page.locator('.editor-vector:has(.editor-vector-label:text-is("缩放")) input');
    if ((await scaleRow.count()) !== 3) {
      failures.push(`transform mode 1 showed ${await scaleRow.count()} scale fields instead of three`);
    } else {
      const disabled = await Promise.all([0, 1, 2].map((index) => scaleRow.nth(index).isDisabled()));
      if (disabled.some((value) => !value)) failures.push(`transform mode 1 left scale fields enabled: ${disabled.join(", ")}`);
      const values = await Promise.all([0, 1, 2].map(async (index) => Number(await scaleRow.nth(index).inputValue())));
      if (values.some((value) => value !== 1)) failures.push(`transform mode 1 exposed scale ${values.join(", ")} instead of 1, 1, 1`);
    }
    await page.screenshot({ path: resolve(SHOTS, "transformer-mode1-scale-disabled.png") });
    await closeDetails();

    // The compact right-click panel must keep all three labelled flip commands
    // inside its own width on a narrow viewport. The panel scrolls vertically;
    // bring the flip group into view so the screenshot records the exact row.
    await page.setViewportSize({ width: 390, height: 760 });
    await page.waitForTimeout(400);
    const mobileCanvas = await canvas.boundingBox();
    if (!mobileCanvas) throw new Error("the scene canvas had no bounds at the mobile viewport");
    await openDetails({
      x: mobileCanvas.x + mobileCanvas.width * 0.5,
      y: mobileCanvas.y + mobileCanvas.height * 0.5,
    });
    await flipGroup.scrollIntoViewIfNeeded();
    const mobileLayout = await details.evaluate((menu) => {
      const rect = menu.getBoundingClientRect();
      const group = menu.querySelector('[aria-label="布局翻转"]');
      const buttons = [...(group?.querySelectorAll("button") ?? [])].map((button) => {
        const box = button.getBoundingClientRect();
        return { left: box.left, right: box.right, clientWidth: button.clientWidth, scrollWidth: button.scrollWidth };
      });
      return {
        rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        viewport: { width: innerWidth, height: innerHeight },
        clientWidth: menu.clientWidth,
        scrollWidth: menu.scrollWidth,
        groupOverflow: group ? group.scrollWidth > group.clientWidth + 1 : true,
        buttons,
      };
    });
    if (
      mobileLayout.rect.left < 3
      || mobileLayout.rect.top < 3
      || mobileLayout.rect.right > mobileLayout.viewport.width - 3
      || mobileLayout.rect.bottom > mobileLayout.viewport.height - 3
    ) {
      failures.push(`mobile flip menu escaped the viewport: ${JSON.stringify(mobileLayout)}`);
    }
    if (mobileLayout.scrollWidth > mobileLayout.clientWidth + 1 || mobileLayout.groupOverflow) {
      failures.push(`mobile flip controls overflowed: ${JSON.stringify(mobileLayout)}`);
    }
    if (
      mobileLayout.buttons.length !== 3
      || mobileLayout.buttons.some((button) => (
        button.left < mobileLayout.rect.left - 1
        || button.right > mobileLayout.rect.right + 1
        || button.scrollWidth > button.clientWidth + 1
      ))
    ) {
      failures.push(`mobile flip buttons escaped their menu: ${JSON.stringify(mobileLayout)}`);
    }
    await page.screenshot({ path: resolve(SHOTS, "transformer-layout-flip-mobile.png") });
    await closeDetails();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(400);

    // The identity that used to occupy the permanent inspector now belongs to
    // map settings. The Scene row must keep the full key, not only a visual
    // abbreviation, because this is where it is copied from.
    await page.locator('.top-toolbar button[aria-label^="地图设置"]').click();
    await page.waitForSelector('.map-settings-dialog .settings-facts', { timeout: 5_000 });
    const facts = await page.locator('.map-settings-dialog .settings-facts').textContent();
    const sceneValue = page.locator('.map-settings-dialog .settings-facts dd[title]').first();
    const sceneText = (await sceneValue.textContent()) ?? "";
    if (!facts?.includes("版本") || !/版本r\d+/.test(facts.replace(/\s+/g, ""))) {
      failures.push(`map settings did not show a revision: ${JSON.stringify(facts)}`);
    }
    if (sceneText.length < 32 || (await sceneValue.getAttribute("title")) !== sceneText) {
      failures.push(`map settings did not keep the complete Scene key: ${JSON.stringify(sceneText)}`);
    }
    await page.locator('.map-settings-dialog button[aria-label="关闭"]').click();

    // Clearing a selection must preserve both canvas display and render size.
    await page.evaluate(async () => {
      const { useSettingsStore } = await import("/src/state/settingsStore.ts");
      useSettingsStore.getState().patch({ selectionPanelTrigger: "box-selection" });
    });
    await page.locator(".selection-sidebar-rail button").click();
    await page.locator(".selection-sidebar").waitFor();
    await page.waitForTimeout(300);
    const residentSize = await canvas.evaluate((element) => [
      element.clientWidth, element.clientHeight, element.width, element.height,
    ]);
    await page.keyboard.press("Escape");
    await page.locator(".selection-sidebar .inspector-empty").waitFor();
    const clearedSize = await canvas.evaluate((element) => [
      element.clientWidth, element.clientHeight, element.width, element.height,
    ]);
    if (JSON.stringify(residentSize) !== JSON.stringify(clearedSize)) {
      failures.push(`clearing selection resized the resident canvas: ${residentSize} -> ${clearedSize}`);
    }
    await page.getByRole("button", { name: "收起选中内容面板", exact: true }).click();
    await page.locator(".selection-sidebar-rail").waitFor();
    await page.mouse.click(at(...target).x, at(...target).y);
    await page.waitForTimeout(300);
    if (await page.locator(".selection-sidebar").count()) failures.push("selection reopened the collapsed column");
    await page.locator(".selection-sidebar-rail button").click();
    await page.locator(".selection-sidebar").waitFor();

    // Outside edit mode the same gesture is a compact read-only Actor
    // inspector. Re-pick first because the viewer and editor deliberately own
    // separate selection models.
    await page.locator('.top-toolbar button[title^="编辑模式"]').click();
    await page.locator('.workspace-panel[aria-label="工作区"]').waitFor({ state: "visible", timeout: 10_000 });
    const actorDetails = page.locator('.edit-menu[aria-label="Actor 检查详情"]');
    for (let fy = 0.25; fy <= 0.82 && !(await actorDetails.isVisible()); fy += 0.08) {
      for (let fx = 0.28; fx <= 0.82 && !(await actorDetails.isVisible()); fx += 0.08) {
        const point = at(fx, fy);
        await page.mouse.click(point.x, point.y);
        await page.waitForTimeout(120);
        await page.mouse.click(point.x, point.y, { button: "right" });
        await page.waitForTimeout(120);
      }
    }
    await actorDetails.waitFor({ state: "visible", timeout: 5_000 });
    if (!((await actorDetails.textContent()) ?? "").includes("actorId")) {
      failures.push("the viewer's right-click Actor details did not contain actorId");
    }
    await page.keyboard.press("Escape");

    console.log(`  shots -> ${SHOTS}`);
  } finally {
    await browser.close();
    stopServer(server);
  }

  if (failures.length) {
    console.error("\nFAILED:");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("\nOK: the transformer is drawn, pickable, and its drags reach the model.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
