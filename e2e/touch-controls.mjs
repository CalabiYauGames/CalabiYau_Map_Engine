/**
 * Browser acceptance for the touch-only virtual controls.
 *
 *   node e2e/touch-controls.mjs
 *   E2E_PORT=5173 node e2e/touch-controls.mjs
 *
 * Desktop and phone contexts on isolated blank projects:
 * - a mouse-and-keyboard desktop, which must not grow a single virtual control
 *   and must keep its shortcut strip;
 * - a touch phone (hasTouch + isMobile), driven with raw CDP touch points so
 *   that two contacts can be down at once: the move stick flies the camera,
 *   the look pad turns it, a finger resting on the canvas while the stick is
 *   held turns the view instead of editing the map, the layout editor moves a
 *   control and the move survives a reload, and the portrait layout keeps
 *   every visible control on screen without overlaps.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5197);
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

function overlaps(a, b) {
  return a.left < b.left + b.width && b.left < a.left + a.width
    && a.top < b.top + b.height && b.top < a.top + a.height;
}

/** Create an isolated project through the regular project wizard. */
async function createMap(page, touchInput = false) {
  const activate = (locator) => touchInput ? locator.tap() : locator.click();
  await activate(page.locator('.top-toolbar .tool-button[aria-label="文件"]'));
  await activate(page.getByRole("menuitem", { name: "创建项目", exact: true }));
  const dialog = page.locator(".create-project-dialog");
  await activate(dialog.getByRole("button", { name: "下一步：地图参数", exact: true }));
  await dialog.locator('input[type="text"]').fill("Touch controls fixture");
  await activate(dialog.getByRole("button", { name: "创建并打开", exact: true }));
  await dialog.waitFor({ state: "detached", timeout: NAVIGATION_MS });
  await page.waitForFunction(
    () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
    undefined,
    { timeout: NAVIGATION_MS },
  );
}

let diagnosticPage = null;

async function openPage(browser, options, failures, label, initialize) {
  const context = await browser.newContext(options);
  // Keep the native pickers inside this context's origin-private filesystem.
  await context.addInitScript(() => {
    window.showDirectoryPicker = undefined;
    window.showSaveFilePicker = async (options) => {
      const root = await navigator.storage.getDirectory();
      return root.getFileHandle(options.suggestedName, { create: true });
    };
  });
  if (initialize) await context.addInitScript(initialize);
  const page = await context.newPage();
  diagnosticPage = page;
  page.on("pageerror", (error) => failures.push(`${label} page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(`${label} console error: ${message.text()}`);
  });
  await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
  await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
  await page.waitForFunction(() => document.querySelector(".status-primary")?.textContent?.includes("等待打开项目"), undefined, { timeout: NAVIGATION_MS });
  return { context, page };
}

async function verifyMoreSheetScrolling(page, label, check) {
  await page.locator('.virtual-controls > button[data-virtual-control="more"]').tap();
  const sheet = page.getByRole("group", { name: "全部操作", exact: true });
  await sheet.waitFor({ state: "visible" });
  const state = () => page.evaluate(async () => {
    const { useVirtualInputStore } = await import("/src/state/virtualInputStore.ts");
    const { useEditorStore } = await import("/src/state/editorStore.ts");
    const input = useVirtualInputStore.getState();
    const editor = useEditorStore.getState();
    return JSON.stringify({
      revision: editor.model.revision,
      editing: editor.enabled,
      tool: editor.tool,
      latches: [input.boost, input.shift, input.ctrl, input.drill],
      camera: document.querySelector(".status-camera")?.getAttribute("aria-label"),
    });
  });
  const before = await state();
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (disabled) => {
    const point = await sheet.evaluate((root, disabled) => {
      const box = root.getBoundingClientRect();
      const button = [...root.querySelectorAll(".virtual-sheet-item")].reverse().find((item) => {
        const rect = item.getBoundingClientRect();
        const y = rect.top + rect.height / 2;
        return (item.getAttribute("aria-disabled") === "true") === disabled
          && y > box.top + Math.min(60, box.height / 2) && y < box.bottom - 10;
      });
      if (!button) return null;
      const rect = button.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, distance: Math.min(140, rect.top + rect.height / 2 - box.top - 8) };
    }, disabled);
    if (!point) return false;
    const contact = (y) => [{ x: point.x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: contact(point.y) });
    for (let step = 1; step <= 10; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: contact(point.y - point.distance * step / 10) });
      await page.waitForTimeout(20);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForTimeout(250);
    return true;
  };
  const overflow = await sheet.evaluate((root) => root.scrollHeight > root.clientHeight + 1);
  if (overflow) {
    check(await swipe(false), `${label}: no enabled menu button available for a scroll gesture`);
    check(await sheet.evaluate((root) => root.scrollTop > 10), `${label}: swiping an enabled menu button did not scroll`);
    check(await state() === before, `${label}: scrolling the menu executed an operation`);
    await sheet.evaluate((root) => { root.scrollTop = 0; });
    if (await swipe(true)) {
      check(await sheet.evaluate((root) => root.scrollTop > 10), `${label}: swiping a disabled menu button did not scroll`);
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (await sheet.evaluate((root) => root.scrollTop + root.clientHeight >= root.scrollHeight - 2)) break;
      await swipe(false);
    }
    check(await sheet.evaluate((root) => root.scrollTop + root.clientHeight >= root.scrollHeight - 2), `${label}: menu footer was unreachable by swiping`);
  }
  check(await state() === before, `${label}: menu gestures changed editor or camera state`);
  const footer = await sheet.getByRole("button", { name: "自定义按键布局", exact: true }).evaluate((button) => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  check(footer, `${label}: layout entry remained obscured after scrolling`);
  await page.screenshot({ path: resolve(SHOTS, `touch-more-scrolled-${label}.png`) });
  await cdp.detach();
  await page.locator('.virtual-controls > button[data-virtual-control="more"]').tap();
  await sheet.waitFor({ state: "hidden" });
}

async function verifyCompactPhoneEditor(page, orientation, check) {
  const tabs = page.locator('.map-tabs');
  const tabMetrics = await tabs.evaluate((root) => {
    const box = root.getBoundingClientRect();
    return {
      height: box.height,
      titleSize: parseFloat(getComputedStyle(root.querySelector('.map-tab-button')).fontSize),
      controls: [...root.querySelectorAll('button')].map((button) => {
        const rect = button.getBoundingClientRect();
        return { height: rect.height, inside: rect.top >= box.top && rect.bottom <= box.bottom };
      }),
    };
  });
  check(tabMetrics.height <= 32 && tabMetrics.titleSize <= 12 && tabMetrics.controls.every((button) => button.height <= 28 && button.inside),
    `${orientation}: oversized map tab strip ${JSON.stringify(tabMetrics)}`);
  await tabs.getByRole('tab', { selected: true }).tap();
  await page.getByRole("button", { name: "显示世界编辑器", exact: true }).tap();
  const world = page.locator('.workspace-panel[aria-label="世界编辑器"]');
  await world.waitFor({ state: "visible" });
  const worldMetrics = await world.evaluate((root) => ({
    width: root.getBoundingClientRect().width,
    controls: [...root.querySelectorAll(".project-preview-tabs button, .project-preview-create-row button")].map((button) => ({
      height: button.getBoundingClientRect().height,
      fontSize: parseFloat(getComputedStyle(button).fontSize),
      clipped: button.scrollWidth > button.clientWidth + 1,
    })),
  }));
  check(worldMetrics.width <= 280 && worldMetrics.controls.every((button) => button.height <= 36 && button.fontSize <= 13 && !button.clipped),
    `${orientation}: oversized world editor ${JSON.stringify(worldMetrics)}`);
  await page.screenshot({ path: resolve(SHOTS, `touch-compact-world-${orientation}.png`) });
  const summary = page.locator(".editor-history-summary");
  const summaryBox = await summary.boundingBox();
  const statusBox = await page.locator(".status-bar").boundingBox();
  check(summaryBox.height <= statusBox.height && summaryBox.y + summaryBox.height <= statusBox.y + statusBox.height + 0.5,
    `${orientation}: history summary grew outside the status bar`);
  await summary.tap();
  const history = page.locator('.editor-history-panel[aria-label="历史操作记录"]');
  await history.waitFor({ state: "visible" });
  const historyMetrics = await history.evaluate((root) => ({
    width: root.getBoundingClientRect().width,
    titleSize: parseFloat(getComputedStyle(root.querySelector(".editor-history-handle")).fontSize),
    rows: [...root.querySelectorAll(".editor-history-entry")].map((entry) => entry.getBoundingClientRect().height),
  }));
  check(historyMetrics.width <= 300 && historyMetrics.titleSize <= 12 && historyMetrics.rows.every((height) => height <= 36),
    `${orientation}: oversized history controls ${JSON.stringify(historyMetrics)}`);
  await page.screenshot({ path: resolve(SHOTS, `touch-compact-history-${orientation}.png`) });
  await history.getByRole("button", { name: "收起历史记录", exact: true }).tap();
  await page.getByRole("button", { name: "隐藏世界编辑器", exact: true }).tap();
  check(await summary.isVisible(), `${orientation}: closing the world editor hid the history entry`);
  await summary.tap();
  await history.waitFor({ state: "visible" });
  await history.getByRole("button", { name: "收起历史记录", exact: true }).tap();

  // A selected coloured block exposes the same detail controls and nudge pad
  // that are hidden on a blank project. All interactions below use their UI.
  await page.evaluate(async () => {
    const { useEditorStore } = await import("/src/state/editorStore.ts");
    useEditorStore.getState().mutate((model) => {
      const id = model.place({ cell: [20, 20, 0], itemId: 1, rotationIndex: 0, color: [0.12345679104328156, -3, 1000000] });
      if (id === null) throw new Error("could not prepare detail controls");
      model.select([id]);
    });
  });
  const pad = page.locator('.virtual-controls > [data-virtual-control="nudge-pad"]');
  await pad.waitFor({ state: "visible" });
  const nudge = await pad.evaluate((root) => {
    const box = root.getBoundingClientRect();
    return {
      width: box.width,
      height: box.height,
      cells: [...root.querySelectorAll(".virtual-dpad-button")].map((button) => {
        const rect = button.getBoundingClientRect();
        return { width: rect.width, height: rect.height, inside: rect.left >= box.left && rect.right <= box.right && rect.top >= box.top && rect.bottom <= box.bottom };
      }),
    };
  });
  check(nudge.width <= 108 && nudge.height <= 108 && nudge.cells.length === 6
    && nudge.cells.every((cell) => cell.width <= 36 && cell.height <= 36 && cell.inside),
  `${orientation}: oversized nudge cells ${JSON.stringify(nudge)}`);
  const revision = () => page.evaluate(async () => (await import("/src/state/editorStore.ts")).useEditorStore.getState().model.revision);
  const beforeNudge = await revision();
  await pad.getByRole("button", { name: "向上一层；拖动中抬高框角", exact: true }).tap();
  check(await revision() > beforeNudge, `${orientation}: compact nudge button did not move the selection`);
  await page.screenshot({ path: resolve(SHOTS, `touch-compact-nudge-${orientation}.png`) });

  await page.locator('.virtual-controls > [data-virtual-control="inspector"]').tap();
  const details = page.locator(".selection-sidebar");
  await details.waitFor({ state: "visible" });
  const detailMetrics = await details.evaluate((root) => {
    const box = root.getBoundingClientRect();
    return {
      width: box.width,
      controls: [...root.querySelectorAll(".setting-number, .editor-selection-actions button")].map((element) => ({
        height: element.getBoundingClientRect().height,
        fontSize: parseFloat(getComputedStyle(element).fontSize),
        fits: element.getBoundingClientRect().left >= box.left && element.getBoundingClientRect().right <= box.right,
      })),
      rgbHeight: root.querySelector(".linear-rgb").getBoundingClientRect().height,
    };
  });
  check(detailMetrics.width <= 280 && detailMetrics.rgbHeight <= 110
    && detailMetrics.controls.every((control) => control.height <= 36 && control.fontSize <= 14 && control.fits),
  `${orientation}: oversized detail controls ${JSON.stringify(detailMetrics)}`);
  await details.getByRole("group", { name: "线性 RGB" }).first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(SHOTS, `touch-compact-details-${orientation}.png`) });
  const tools = page.locator('.top-toolbar [aria-label="编辑工具"]');
  await tools.locator('button[title^="删除"]').tap();
  const brush = details.locator(".editor-brush-settings");
  await brush.scrollIntoViewIfNeeded();
  await brush.getByRole("button", { name: "方形", exact: true }).tap();
  await brush.getByRole("button", { name: "立体", exact: true }).tap();
  const sizeInput = brush.getByRole("spinbutton", { name: "笔刷大小", exact: true });
  await sizeInput.fill("5");
  await brush.getByRole("button", { name: "立体", exact: true }).tap();
  await page.waitForFunction(() => document.querySelector('.app-shell')?.getAttribute('data-input-mode') === 'touch');
  check(await sizeInput.inputValue() === "5" && await brush.getByRole("button", { name: "立体", exact: true }).getAttribute("aria-pressed") === "true",
    `${orientation}: compact brush controls did not accept edits`);
  const brushMetrics = await brush.evaluate((root) => ({
    height: root.getBoundingClientRect().height,
    rows: [...root.querySelectorAll(".editor-field")].map((row) => ({
      height: row.getBoundingClientRect().height,
      clipped: row.scrollWidth > row.clientWidth + 1,
    })),
    buttons: [...root.querySelectorAll("button")].map((button) => ({
      height: button.getBoundingClientRect().height,
      fontSize: parseFloat(getComputedStyle(button).fontSize),
    })),
  }));
  check(brushMetrics.height <= 270 && brushMetrics.rows.every((row) => row.height <= 32 && !row.clipped)
    && brushMetrics.buttons.every((button) => button.height <= 32 && button.fontSize <= 12),
  `${orientation}: oversized brush sidebar ${JSON.stringify(brushMetrics)}`);
  await brush.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(SHOTS, `touch-compact-brush-${orientation}.png`) });
  await tools.locator('button[title^="选择"]').tap();
  await details.locator(".selection-sidebar-head .icon-button").tap();
  await page.evaluate(async () => {
    const { useEditorStore } = await import("/src/state/editorStore.ts");
    useEditorStore.getState().mutate((model) => {
      model.undo();
      model.undo();
      model.clearSelection();
    });
  });
}

async function verifyFloatingToolbar(page, viewport, check) {
  const label = `${viewport.width}x${viewport.height}`;
  const cdp = await page.context().newCDPSession(page);
  const drag = async (element, destination) => {
    const rect = await element.boundingBox();
    const start = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ id: 9, ...start }] });
    for (let step = 1; step <= 6; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{
        id: 9,
        x: start.x + (destination.x - start.x) * step / 6,
        y: start.y + (destination.y - start.y) * step / 6,
      }] });
      await page.waitForTimeout(20);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  try {
    const bar = page.locator(".virtual-layout-bar");
    const savedLayout = () => page.evaluate(async () => {
      const state = (await import("/src/state/virtualControlsStore.ts")).useVirtualControlsStore.getState();
      return JSON.stringify({ layouts: state.layouts, scale: state.globalScale, opacity: state.globalOpacity });
    });
    const saved = await savedLayout();
    const tools = bar.locator(".virtual-layout-bar-tools");
    if (await tools.evaluate((root) => root.scrollWidth > root.clientWidth)) {
      const box = await tools.boundingBox();
      await drag(tools, { x: box.x + 8, y: box.y + box.height / 2 });
      await page.waitForTimeout(200);
      check(await tools.evaluate((root) => root.scrollLeft > 5), `${label}: toolbar did not scroll horizontally by touch`);
      check(await savedLayout() === saved, `${label}: swiping the toolbar changed layout settings`);
    }
    const inspector = page.locator(".virtual-layout-inspector");
    if (await inspector.evaluate((root) => root.scrollHeight > root.clientHeight)) {
      const box = await inspector.boundingBox();
      await drag(inspector, { x: box.x + box.width / 2, y: box.y + 8 });
      await page.waitForTimeout(200);
      check(await inspector.evaluate((root) => root.scrollTop > 5), `${label}: layout inspector did not scroll vertically by touch`);
      check(await savedLayout() === saved, `${label}: swiping the inspector changed layout settings`);
    }
    const handle = page.getByRole("button", { name: "拖动布局工具栏", exact: true });
    const initial = await bar.boundingBox();
    const grip = await handle.boundingBox();
    await drag(handle, { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 + 60 });
    const floating = await bar.boundingBox();
    check(Math.abs(floating.y - initial.y - 60) < 1, `${label}: toolbar did not follow its drag handle`);
    await page.screenshot({ path: resolve(SHOTS, `touch-floating-toolbar-${label}.png`) });
    await page.getByRole("button", { name: "收起布局工具栏至侧边", exact: true }).tap();
    const bubble = page.getByRole("button", { name: "展开布局工具栏", exact: true });
    await bubble.waitFor({ state: "visible" });
    check(await bar.isHidden(), `${label}: collapsing left the toolbar visible`);
    const stage = await page.locator(".virtual-controls").boundingBox();
    const surface = await page.locator(".virtual-layout-surface").boundingBox();
    check(surface.y === stage.y && surface.height === stage.height, `${label}: collapsed toolbar still reserved screen space`);
    await drag(bubble, { x: stage.x + stage.width - 28, y: stage.y + stage.height / 2 });
    let docked = await bubble.boundingBox();
    check(Math.abs(docked.x + docked.width - (stage.x + stage.width - 8)) < 1,
      `${label}: bubble did not snap to the right edge`);
    await page.screenshot({ path: resolve(SHOTS, `touch-toolbar-bubble-${label}.png`) });
    await page.setViewportSize({ width: viewport.height, height: viewport.width });
    await page.waitForTimeout(150);
    const rotatedStage = await page.locator(".virtual-controls").boundingBox();
    docked = await bubble.boundingBox();
    check(docked.x >= rotatedStage.x && docked.y >= rotatedStage.y
      && docked.x + docked.width <= rotatedStage.x + rotatedStage.width
      && docked.y + docked.height <= rotatedStage.y + rotatedStage.height,
    `${label}: bubble left the stage after rotation`);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.waitForTimeout(150);
    await bubble.tap();
    check(await bar.isVisible() && await page.getByRole("button", { name: "完成按键布局编辑", exact: true }).isVisible(),
      `${label}: expanding did not restore the toolbar and completion button`);
  } finally {
    await cdp.detach();
  }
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
    // One browser per profile: a GPU hiccup that makes Chromium block WebGL
    // for the origin must not fail the other profile's run with it.
    const launch = () => chromium.launch({
      channel: process.env.E2E_BROWSER_CHANNEL || undefined,
      args: ["--use-angle=d3d11"],
    });

    // ---- Desktop: nothing virtual, shortcut strip intact ------------------
    {
      browser = await launch();
      const { context, page } = await openPage(browser, { viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1 }, failures, "desktop");
      await createMap(page);
      await page.waitForTimeout(500);
      check(await page.locator(".virtual-controls").count() === 0, "desktop rendered virtual controls");
      check(await page.locator("[data-virtual-control]").count() === 0, "desktop rendered a [data-virtual-control] element");
      check(await page.locator(".viewport-shortcuts").count() === 1, "desktop lost its viewport shortcut strip");
      for (const viewport of [{ width: 1360, height: 900 }, { width: 1040, height: 480 }, { width: 800, height: 700 }, { width: 800, height: 480 }]) {
        await page.setViewportSize(viewport);
        await page.waitForTimeout(200);
        const opener = page.getByRole("button", { name: "显示世界编辑器", exact: true });
        if (await opener.isVisible()) await opener.click();
        await page.locator('.workspace-panel[aria-label="世界编辑器"]').waitFor({ state: "visible" });
        const desktop = await page.evaluate(() => {
          const panel = document.querySelector('.workspace-panel[aria-label="世界编辑器"]');
          const activity = document.querySelector(".activity-button").getBoundingClientRect();
          return {
            mode: document.querySelector(".app-shell").getAttribute("data-input-mode"),
            toolbar: document.querySelector(".top-toolbar").getBoundingClientRect().height,
            panelPosition: getComputedStyle(panel).position,
            panelWidth: panel.getBoundingClientRect().width,
            activityWidth: activity.width,
            activityHeight: activity.height,
            tabText: getComputedStyle(panel.querySelector(".project-preview-tabs button")).fontSize,
          };
        });
        const narrow = viewport.width <= 900;
        check(desktop.mode === "desktop" && desktop.toolbar === (narrow && viewport.height <= 520 ? 44 : 48)
          && desktop.panelPosition === (narrow ? "absolute" : "relative") && desktop.panelWidth === (narrow ? 320 : 244)
          && desktop.activityWidth === (narrow ? 46 : 42) && desktop.activityHeight === (narrow ? 44 : 40)
          && desktop.tabText === "11px", `desktop ${viewport.width}x${viewport.height}: mobile styles leaked ${JSON.stringify(desktop)}`);
      }
      await context.close();
      await browser.close();
      browser = null;
    }

    // ---- Touch phone -------------------------------------------------------
    browser = await launch();
    {
      const phone = await openPage(browser, {
        viewport: { width: 844, height: 390 },
        hasTouch: true,
        isMobile: true,
        userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36",
      }, failures, "phone with fine pointer", () => {
        const matchMedia = window.matchMedia.bind(window);
        const signals = {
          "(pointer: coarse)": false,
          "(hover: none)": false,
          "(any-pointer: fine)": true,
          "(any-hover: hover)": true,
        };
        window.matchMedia = (query) => {
          const media = matchMedia(query);
          if (query in signals) Object.defineProperty(media, "matches", { value: signals[query] });
          return media;
        };
      });
      await phone.page.locator('.virtual-controls [data-virtual-control="move-stick"]').waitFor();
      check(await phone.page.locator('.virtual-controls > [data-virtual-control]').count() >= 6, "phone with fine pointer lost its default controls before loading a map");
      await phone.context.close();
    }
    const { context, page } = await openPage(browser, {
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
      hasTouch: true,
      isMobile: true,
    }, failures, "touch");
    const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches && matchMedia("(hover: none)").matches);
    if (!coarse) {
      // Some Chromium builds do not emulate the media features; the explicit
      // preference is the documented escape hatch for exactly that case.
      await page.evaluate(() => localStorage.setItem("map-engine.virtual-controls.v1", JSON.stringify({
        state: { mode: "on", globalScale: 1, globalOpacity: 0.85, layouts: { landscape: {}, portrait: {} } },
        version: 1,
      })));
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
    }
    await page.locator('.virtual-controls [data-virtual-control="move-stick"]').waitFor();
    check(await page.locator('.virtual-controls > [data-virtual-control]').count() >= 6, "touch phone lost its default controls before loading a map");
    for (const viewport of [{ width: 844, height: 390 }, { width: 640, height: 360 }, { width: 390, height: 844 }, { width: 320, height: 568 }]) {
      await page.setViewportSize(viewport);
      await page.getByRole("button", { name: "设置", exact: true }).tap();
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });
      for (const name of ["MCP", "关于", "相机与操作", "显示与渲染", "画质", "编辑与保存"]) {
        const category = dialog.locator(".settings-nav").getByRole("button", { name, exact: true });
        await category.tap();
        check(await category.getAttribute("aria-current") === "page", `${viewport.width}x${viewport.height}: could not select ${name}`);
        const layout = await dialog.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const nav = element.querySelector(".settings-nav").getBoundingClientRect();
          const active = element.querySelector('[aria-current="page"]').getBoundingClientRect();
          const footer = element.querySelector(".dialog-footer").getBoundingClientRect();
          const done = element.querySelector(".dialog-footer > .primary-command").getBoundingClientRect();
          const hit = document.elementFromPoint(done.x + done.width / 2, done.y + done.height / 2);
          return {
            bounded: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
            separated: nav.bottom <= footer.top && active.bottom <= footer.top,
            doneReachable: Boolean(hit?.closest(".dialog-footer > .primary-command")),
            overflowing: element.scrollWidth > element.clientWidth,
          };
        });
        check(layout.bounded && layout.separated && layout.doneReachable && !layout.overflowing, `${viewport.width}x${viewport.height} ${name}: settings obscured or overflowing ${JSON.stringify(layout)}`);
        if (name === "MCP") await page.screenshot({ path: resolve(SHOTS, `touch-settings-${viewport.width}x${viewport.height}.png`) });
      }
      await dialog.getByRole("button", { name: "完成", exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await createMap(page, true);
    const cdp = await context.newCDPSession(page);
    const touch = (type, points) => cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map((point) => ({ x: point.x, y: point.y, id: point.id, radiusX: 4, radiusY: 4, force: 1 })),
    });
    const centre = async (selector) => {
      const box = await page.locator(selector).first().boundingBox();
      if (!box) throw new Error(`${selector} has no bounds`);
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
    };
    const cameraAt = async () => {
      let previous = null;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        // "相机位置 X 20.8，Y 20.8，Z 5.0" -- game axes, Z is height.
        const label = await page.locator(".status-camera").first().getAttribute("aria-label");
        const values = [...(label ?? "").matchAll(/[XYZ]\s*(-?\d+(?:\.\d+)?)/g)].map((match) => Number(match[1]));
        if (values.length !== 3) throw new Error(`unreadable camera readout: ${label}`);
        if (previous && values.every((value, index) => Math.abs(value - previous[index]) < 0.05)) return values;
        previous = values;
        await page.waitForTimeout(700);
      }
      return previous;
    };
    const canvasShot = () => page.locator("canvas.scene-canvas").screenshot();

    await page.locator(".virtual-controls").waitFor({ state: "visible", timeout: 20_000 });
    check(await page.locator(".viewport-shortcuts").count() === 0, "touch kept the shortcut strip under the virtual pad");
    const stickSelector = '[data-virtual-control][aria-label^="移动摇杆"]';
    const padSelector = '[data-virtual-control][aria-label^="视角触控板"]';
    check(await page.locator(stickSelector).count() === 1, "move stick missing");
    check(await page.locator(padSelector).count() === 1, "look pad missing");
    check(await page.locator('[aria-modal="true"]').count() === 0, "an aria-modal element is open over the touch viewport");

    // Stick forward for a second: the camera must travel.
    const before = await cameraAt();
    const stick = await centre(stickSelector);
    await touch("touchStart", [{ id: 1, ...stick }]);
    await touch("touchMove", [{ id: 1, x: stick.x, y: stick.y - stick.box.height * 0.45 }]);
    await page.waitForTimeout(1_000);
    await touch("touchEnd", []);
    const afterStick = await cameraAt();
    const travelled = Math.hypot(...afterStick.map((value, index) => value - before[index]));
    check(travelled > 1, `move stick did not fly the camera (travelled ${travelled.toFixed(3)})`);
    await page.waitForTimeout(400);
    const settled = await cameraAt();
    check(Math.hypot(...settled.map((value, index) => value - afterStick[index])) < 0.2, "camera kept flying after the stick was released");

    // Look pad: an upward drag pitches the view; the picture must change.
    const shotBeforeLook = await canvasShot();
    const pad = await centre(padSelector);
    await touch("touchStart", [{ id: 2, ...pad }]);
    for (let step = 1; step <= 8; step += 1) {
      await touch("touchMove", [{ id: 2, x: pad.x, y: pad.y + step * 12 }]);
      await page.waitForTimeout(16);
    }
    await touch("touchEnd", []);
    await page.waitForTimeout(300);
    check(Buffer.compare(shotBeforeLook, await canvasShot()) !== 0, "look pad drag did not change the view");

    // Edit mode, then thumb on the stick + finger dragged on the canvas: the
    // finger must turn the view, never place a block.
    const editMode = page.locator('.top-toolbar button[title^="编辑模式"]');
    // Taps throughout, never mouse clicks: a mouse press flips the app's input
    // vocabulary to desktop, which resizes the toolbar between press and
    // release -- a phone never does that, and the click would miss.
    // The first toolbar tap after a fresh generation is ignored by the app with
    // or without the overlay (a pre-existing quirk), so tap until it sticks.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (await editMode.evaluate((element) => element.classList.contains("is-active"))) break;
      await editMode.tap();
      await page.waitForTimeout(400);
    }
    await page.locator('[data-virtual-control][aria-label^="撤销"]').waitFor({ timeout: 10_000 });
    const placeTool = page.locator('.top-toolbar .tool-button[aria-label^="放置"]');
    if (await placeTool.count()) await placeTool.first().tap();
    // Undo is the honest edit detector: a new project has no history
    // until something is actually placed.
    const undoButton = page.locator('[data-virtual-control][aria-label^="撤销"]');
    const undoBefore = await undoButton.getAttribute("aria-disabled");
    const canvasBox = await page.locator("canvas.scene-canvas").boundingBox();
    const finger = { x: canvasBox.x + canvasBox.width * 0.5, y: canvasBox.y + canvasBox.height * 0.45 };
    const stickNow = await centre(stickSelector);
    await touch("touchStart", [{ id: 3, ...stickNow }]);
    await touch("touchMove", [{ id: 3, x: stickNow.x, y: stickNow.y - 10 }]);
    await touch("touchStart", [{ id: 3, x: stickNow.x, y: stickNow.y - 10 }, { id: 4, ...finger }]);
    for (let step = 1; step <= 10; step += 1) {
      await touch("touchMove", [{ id: 3, x: stickNow.x, y: stickNow.y - 10 }, { id: 4, x: finger.x + step * 14, y: finger.y }]);
      await page.waitForTimeout(16);
    }
    await touch("touchEnd", [{ id: 3, x: stickNow.x, y: stickNow.y - 10 }]);
    await touch("touchEnd", []);
    await page.waitForTimeout(500);
    const undoAfter = await undoButton.getAttribute("aria-disabled");
    check(undoBefore !== "true" || undoAfter === "true", "a finger on the canvas while the stick was held edited the map");

    // A held fly button keeps flying while the finger slides on it. The app's
    // touch rule gives buttons touch-action: manipulation, which lets the
    // browser turn the slide into a pan and cancel the pointer whenever the
    // page can scroll -- as it can with the editing panels open.
    const touchActions = await page.evaluate(() => [...document.querySelectorAll(".virtual-controls button[data-virtual-control]")]
      .map((element) => getComputedStyle(element).touchAction));
    check(touchActions.length > 0 && touchActions.every((value) => value === "none"), `virtual buttons are pannable: ${[...new Set(touchActions)].join(", ")}`);
    const beforeRise = await cameraAt();
    const rise = await centre('[data-virtual-control][aria-label^="按住以垂直上升"]');
    await touch("touchStart", [{ id: 6, ...rise }]);
    for (let step = 1; step <= 5; step += 1) {
      await touch("touchMove", [{ id: 6, x: rise.x + step * 4, y: rise.y + step * 3 }]);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(800);
    await touch("touchEnd", []);
    const afterRise = await cameraAt();
    check(afterRise[2] - beforeRise[2] > 1, `holding 上升 with a sliding finger did not keep climbing (${beforeRise[2]} -> ${afterRise[2]})`);

    // Layout editor: drag the stick 60px right, finish, reload, still there.
    await page.screenshot({ path: resolve(SHOTS, "touch-controls-landscape.png") });
    await page.locator('[data-virtual-control][aria-label^="全部操作"]').tap();
    await page.getByRole("button", { name: "自定义按键布局" }).tap();
    const done = page.locator(".virtual-controls").getByRole("button", { name: "完成按键布局编辑" });
    await done.waitFor({ timeout: 5_000 });
    // With both editing panels open the stage is taller than wide, so this is
    // whichever orientation the stage reports, not the window's.
    const editOrientation = await page.locator(".virtual-controls").getAttribute("data-orientation");
    const editStick = await centre('[data-layout-ghost="move-stick"]');
    const editorBar = await page.locator(".virtual-layout-bar").boundingBox();
    check(editStick.box.y >= editorBar.y + editorBar.height, "layout toolbar covers the move stick");
    check(await page.locator('.virtual-layout-ghost.is-hidden').count() === 0, "hidden controls crowd the layout editor before selection");
    await touch("touchStart", [{ id: 5, x: editStick.x, y: editStick.y }]);
    for (let step = 1; step <= 6; step += 1) {
      await touch("touchMove", [{ id: 5, x: editStick.x + step * 10, y: editStick.y }]);
      await page.waitForTimeout(16);
    }
    await touch("touchEnd", []);
    await done.tap();
    await done.waitFor({ state: "hidden" });
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("map-engine.virtual-controls.v1") ?? "null"));
    check(stored?.state?.layouts?.[editOrientation]?.["move-stick"] !== undefined, `layout editor did not persist the moved stick (${editOrientation})`);
    const movedLeft = (await centre(stickSelector)).box.x;
    check(Math.abs(movedLeft - (editStick.box.x + 60)) <= 8, `stick did not land where it was dragged (${movedLeft} vs ${editStick.box.x + 60})`);

    // Phone sizes: portrait and landscape keep every visible control on the
    // stage without overlaps (the defaults are designed for this).
    await page.evaluate(() => localStorage.removeItem("map-engine.virtual-controls.v1"));
    for (const viewport of [
      { width: 390, height: 844, orientation: "portrait" },
      { width: 844, height: 390, orientation: "landscape" },
      { width: 1040, height: 480, orientation: "landscape" },
      { width: 320, height: 568, orientation: "portrait" },
    ]) {
      const viewportLabel = `${viewport.orientation}-${viewport.width}x${viewport.height}`;
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.evaluate(() => localStorage.removeItem("map-engine.virtual-controls.v1"));
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
      if (!coarse) {
        await page.evaluate(() => localStorage.setItem("map-engine.virtual-controls.v1", JSON.stringify({
          state: { mode: "on", globalScale: 1, globalOpacity: 0.85, layouts: { landscape: {}, portrait: {} } },
          version: 1,
        })));
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
      }
      await createMap(page, true);
      await page.locator(".virtual-controls").waitFor({ state: "visible", timeout: 20_000 });
      const orientation = await page.locator(".virtual-controls").getAttribute("data-orientation");
      check(orientation === viewport.orientation, `${viewport.width}x${viewport.height} reported orientation ${orientation}`);
      // On a phone the side panel is a drawer over the viewport; close it the
      // way a user would before judging the layout underneath.
      const closeDrawer = async () => {
        const scrim = page.locator(".workspace-drawer-scrim");
        if (await scrim.isVisible().catch(() => false)) {
          const box = await scrim.boundingBox();
          if (box) await page.touchscreen.tap(box.x + box.width - 6, box.y + box.height / 2);
          await page.waitForTimeout(300);
        }
      };
      const verifyLayout = async (label) => {
        const layout = await page.evaluate(() => {
          const root = document.querySelector(".virtual-controls")?.getBoundingClientRect();
          const controls = [...document.querySelectorAll(".virtual-controls > [data-virtual-control]")]
            .map((element) => {
              const rect = element.getBoundingClientRect();
              return { label: element.getAttribute("aria-label") ?? element.className, left: rect.left, top: rect.top, width: rect.width, height: rect.height };
            });
          return { root: root ? { left: root.left, top: root.top, width: root.width, height: root.height } : null, controls };
        });
        check(layout.root !== null && layout.controls.length >= 6, `${label}: expected the default controls, found ${layout.controls.length}`);
        for (const control of layout.controls) {
          const inside = control.left >= layout.root.left - 0.5 && control.top >= layout.root.top - 0.5
            && control.left + control.width <= layout.root.left + layout.root.width + 0.5
            && control.top + control.height <= layout.root.top + layout.root.height + 0.5;
          check(inside, `${label}: ${control.label} is outside the viewport stage`);
        }
        for (let a = 0; a < layout.controls.length; a += 1) {
          for (let b = a + 1; b < layout.controls.length; b += 1) {
            check(!overlaps(layout.controls[a], layout.controls[b]), `${label}: ${layout.controls[a].label} overlaps ${layout.controls[b].label}`);
          }
        }
        return layout.controls.length;
      };
      await closeDrawer();
      await verifyLayout(`${viewport.orientation} viewer`);
      await page.screenshot({ path: resolve(SHOTS, `touch-controls-${viewport.orientation}-phone.png`) });
      const phoneEdit = page.locator('.top-toolbar button[title^="编辑模式"]');
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (await phoneEdit.evaluate((element) => element.classList.contains("is-active"))) break;
        await phoneEdit.tap();
        await page.waitForTimeout(400);
      }
      await closeDrawer();
      const phoneOrientation = await page.locator(".virtual-controls").getAttribute("data-orientation");
      const editCount = await verifyLayout(`${phoneOrientation} edit`);
      check(editCount > 9, `${viewport.orientation} edit: editor controls did not appear (${editCount})`);
      // The floating 选中内容 rail would sit under the top-right controls; 详情 replaces it.
      check(!(await page.locator(".selection-sidebar-rail").isVisible().catch(() => false)), `${viewport.orientation} edit: the floating selection rail is still shown`);
      check(await page.locator('.virtual-controls > [data-virtual-control="inspector"]').count() === 1, `${viewport.orientation} edit: 详情 control missing`);
      await page.screenshot({ path: resolve(SHOTS, `touch-controls-${viewport.orientation}-phone-edit.png`) });
      await verifyCompactPhoneEditor(page, viewportLabel, check);
      await verifyMoreSheetScrolling(page, viewportLabel, check);
      await page.locator('.virtual-controls [data-virtual-control="more"]').tap();
      await page.getByRole("button", { name: "自定义按键布局" }).tap();
      const toolbar = await page.locator(".virtual-layout-bar").boundingBox();
      const ghosts = await page.locator(".virtual-layout-ghost").evaluateAll((elements) => elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      }));
      check(ghosts.every((rect) => rect.top >= toolbar.y + toolbar.height - 0.5), `${viewport.orientation}: toolbar covers a draggable control`);
      await page.locator('.virtual-layout-select').selectOption("save");
      await page.locator('[data-layout-ghost="save"]').waitFor({ state: "visible" });
      const inspector = await page.locator(".virtual-layout-inspector").boundingBox();
      const surface = await page.locator(".virtual-layout-inspector-layer").boundingBox();
      check(inspector.y >= surface.y && inspector.y + inspector.height <= surface.y + surface.height + 0.5, `${viewport.orientation}: control settings are clipped`);
      await page.getByRole("button", { name: "显示此按键", exact: true }).tap();
      check(!(await page.locator('[data-layout-ghost="save"]').getAttribute("class")).includes("is-hidden"), `${viewport.orientation}: hidden control could not be enabled`);
      await page.screenshot({ path: resolve(SHOTS, `touch-layout-${viewport.orientation}.png`) });
      await verifyFloatingToolbar(page, viewport, check);
      await page.getByRole("button", { name: "完成按键布局编辑" }).tap();
    }
    await context.close();
  } catch (error) {
    failures.push(error instanceof Error ? error.stack ?? error.message : String(error));
    if (diagnosticPage) {
      const status = await diagnosticPage.locator(".status-bar").textContent({ timeout: 2_000 }).catch(() => null);
      failures.push(`status bar at failure: ${status}`);
      await diagnosticPage.screenshot({ path: resolve(SHOTS, "touch-controls-failure.png") }).catch(() => {});
    }
  } finally {
    await browser?.close();
    stopServer(server);
  }

  if (failures.length) {
    process.stderr.write(`touch-controls e2e failed:\n- ${failures.join("\n- ")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("touch-controls e2e passed\n");
  }
}

void main();
