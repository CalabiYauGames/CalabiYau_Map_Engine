/**
 * Browser acceptance for the global shortcut reference and viewport hint.
 *
 *   node e2e/shortcut-ui.mjs
 *   E2E_PORT=5173 node e2e/shortcut-ui.mjs
 */

import { spawn, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(new URL(import.meta.url)));
const PORT = Number(process.env.E2E_PORT ?? 5187);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
const ROOT_NAME = "Shortcut_Test_Maps";
const MAP_NAME = "shortcut-rename.data";

const SEED_DIRECTORY = () => {
  const handlePrototype = FileSystemHandle.prototype;
  if (!handlePrototype.queryPermission) {
    handlePrototype.queryPermission = async () => "granted";
    handlePrototype.requestPermission = async () => "granted";
  }
  window.showDirectoryPicker = async () => {
    const opfs = await navigator.storage.getDirectory();
    const maps = await opfs.getDirectoryHandle("Shortcut_Test_Maps", { create: true });
    const file = await maps.getFileHandle("shortcut-rename.data", { create: true });
    const writable = await file.createWritable();
    await writable.write(new Uint8Array([1, 2, 3, 4]));
    await writable.close();
    return maps;
  };
};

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

async function main() {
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

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console error: ${message.text()}`);
    });
    await page.addInitScript(SEED_DIRECTORY);
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    // F1 is global, toggles both ways, and returns focus to the prior control.
    const gridButton = page.locator('.top-toolbar .tool-button[aria-label="\u7f51\u683c"]');
    // Locator.press focuses its target first, making the focus-restoration
    // precondition explicit instead of depending on headless click focus rules.
    await gridButton.press("F1");
    await page.waitForSelector('[data-shortcut-help="true"]');
    check(
      await page.evaluate(() => document.activeElement?.getAttribute("data-shortcut-help") === "true"),
      "F1 help did not receive focus",
    );
    await page.keyboard.press("F1");
    await page.waitForSelector('[data-shortcut-help="true"]', { state: "detached" });
    try {
      // React removes the dialog during the commit and restores focus from the
      // passive-effect cleanup immediately afterwards. `detached` can observe
      // the first instant, so wait for the user-visible final focus state.
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("aria-label") === "\u7f51\u683c",
        null,
        { timeout: 2_000 },
      );
    } catch {
      const active = await page.evaluate(() => ({
        tag: document.activeElement?.tagName,
        label: document.activeElement?.getAttribute("aria-label"),
        className: document.activeElement?.getAttribute("class"),
      }));
      failures.push(`closing F1 help did not restore focus to the opener: ${JSON.stringify(active)}`);
    }

    // Seed a real File System Access root. An actionable tree F2 must be
    // consumed by rename before the global listener can open help.
    await page.getByRole("button", { name: "\u6587\u4ef6", exact: true }).click();
    await page.getByRole("menuitem", { name: "\u6253\u5f00\u9879\u76ee", exact: true }).click();
    await page.waitForSelector(".map-dialog", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.waitForSelector(`.map-dialog .source-table >> text=${ROOT_NAME}`, { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    await page.waitForSelector(".map-dialog", { state: "detached" });

    const row = page.locator(`.workspace-tree .tree-row:has(.tree-label:text-is("${MAP_NAME}"))`);
    await row.waitFor({ timeout: 30_000 });
    await row.click();
    await page.waitForSelector(`.workspace-tree .tree-row.is-selected:has(.tree-label:text-is("${MAP_NAME}"))`);
    await row.press("F2");
    await page.waitForSelector(".name-dialog", { timeout: 15_000 });
    check(await page.locator('[data-shortcut-help="true"]').count() === 0, "tree F2 also opened global shortcut help");
    check(await page.locator(".name-dialog input").count() === 1, "tree F2 did not open the rename field");

    // At the mobile breakpoint the strip must stay inside its stage and below
    // the wrapping toolbar; only one contextual item plus F1 may be visible.
    const mobile = await browser.newPage({ viewport: { width: 390, height: 760 } });
    await mobile.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await mobile.waitForSelector(".viewport-shortcuts", { timeout: NAVIGATION_MS });
    const layout = await mobile.evaluate(() => {
      const hint = document.querySelector(".viewport-shortcuts");
      const stage = document.querySelector(".viewport-stage");
      const toolbar = document.querySelector(".top-toolbar");
      if (!(hint instanceof HTMLElement) || !(stage instanceof HTMLElement) || !(toolbar instanceof HTMLElement)) return null;
      const hintRect = hint.getBoundingClientRect();
      const stageRect = stage.getBoundingClientRect();
      const toolbarRect = toolbar.getBoundingClientRect();
      const visibleItems = [...document.querySelectorAll(".viewport-shortcut")]
        .filter((item) => item instanceof HTMLElement && getComputedStyle(item).display !== "none").length;
      return {
        hint: { left: hintRect.left, right: hintRect.right, top: hintRect.top, bottom: hintRect.bottom },
        stage: { left: stageRect.left, right: stageRect.right, top: stageRect.top, bottom: stageRect.bottom },
        toolbarBottom: toolbarRect.bottom,
        visibleItems,
        viewportWidth: innerWidth,
      };
    });
    check(layout !== null, "mobile layout elements were missing");
    if (layout) {
      check(layout.hint.left >= layout.stage.left - 0.5, `hint overflowed stage left: ${JSON.stringify(layout)}`);
      check(layout.hint.right <= layout.stage.right + 0.5, `hint overflowed stage right: ${JSON.stringify(layout)}`);
      check(layout.hint.bottom <= layout.stage.bottom + 0.5, `hint overflowed stage bottom: ${JSON.stringify(layout)}`);
      check(layout.hint.top >= layout.toolbarBottom - 0.5, `hint overlapped toolbar: ${JSON.stringify(layout)}`);
      check(layout.hint.right <= layout.viewportWidth + 0.5, `hint overflowed viewport: ${JSON.stringify(layout)}`);
      check(layout.visibleItems <= 1, `mobile showed ${layout.visibleItems} contextual items`);
    }
    await mobile.close();

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log("shortcut UI: F1 focus, F2 tree rename, and mobile hint layout all behaved");
  } finally {
    await browser?.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
