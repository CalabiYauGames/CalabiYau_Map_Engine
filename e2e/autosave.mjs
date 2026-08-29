/**
 * Drive the real app and watch an autosave happen.
 *
 * 自动保存 now arrives switched on, which raises the bar for it: a save nobody
 * asked for must not take the screen. The unit tests can pin the default and
 * the sanitiser, and nothing else here is testable off the browser -- whether
 * the load overlay stays away, whether the notice appears and whether it can
 * come between the pointer and the map are all questions about the DOM the app
 * actually builds.
 *
 *   node e2e/autosave.mjs                    # spawns its own dev server
 *   E2E_PORT=5173 node e2e/autosave.mjs      # reuses a warm one
 *
 * It runs at the shortest period the app offers, so each act takes a little
 * over a minute: there is no way to make a clock this app owns fire sooner
 * without testing something other than the clock.
 *
 * Two acts, because the first one flatters the feature. Making a map writes to
 * the directory, and a write is what upgrades the grant on it -- so a run that
 * begins with 新建项目 has readwrite in hand before the clock ever ticks, and
 * proves nothing about the session where it does not. The second act is the one
 * a builder actually has: a reload drops every grant, and the map is opened
 * again with a click that only asks for what it needs to read.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5183);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
/** One minute of clock, plus the save itself and a little slack. */
const AUTOSAVE_WAIT_MS = 100_000;

/**
 * The folder picker, standing on an origin-private directory; see map-directory.mjs.
 *
 * The permission pair answers per mode rather than "granted" flat, because the
 * mode is the whole subject of the second act: a real grant names read or
 * readwrite, and 自动保存 is gated on the second one. The granted set is
 * page-scoped for the same reason -- this script re-runs on every navigation,
 * so the reload below starts with nothing granted, which is exactly where the
 * browser leaves a directory a page has just come back to.
 */
const SEED = () => {
  const granted = new Set();
  const remember = (mode) => {
    granted.add(mode);
    // Write access implies read access, as it does in the browser.
    if (mode === "readwrite") granted.add("read");
  };
  const handlePrototype = FileSystemHandle.prototype;
  handlePrototype.queryPermission = async ({ mode = "read" } = {}) => (granted.has(mode) ? "granted" : "prompt");
  // A user who says yes: what is being tested is which mode gets asked for, not
  // what happens when the answer is no.
  handlePrototype.requestPermission = async ({ mode = "read" } = {}) => { remember(mode); return "granted"; };
  window.showDirectoryPicker = async ({ mode = "read" } = {}) => {
    remember(mode);
    const opfs = await navigator.storage.getDirectory();
    return opfs.getDirectoryHandle("Autosave_Maps", { create: true });
  };
};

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

  const browser = await chromium.launch();
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("dialog", (dialog) => { failures.push(`a native dialog appeared: ${dialog.message()}`); void dialog.dismiss(); });
    await page.addInitScript(SEED);
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    const settingRow = (label) => `.settings-dialog .setting-row:has(label:text-is("${label}"))`;
    /** Open settings on the 编辑与保存 pane, run one thing, and close it again. */
    const inSettings = async (run) => {
      await page.locator('.activity-bar button[aria-label="设置"]').click();
      await page.waitForSelector(".settings-dialog", { timeout: 30_000 });
      await page.locator('.settings-nav button:text-is("编辑与保存")').click();
      const result = await run();
      // Closed with 完成 rather than the activity-bar button: the dialog is
      // modal, and its backdrop is over that button.
      await page.locator(".settings-dialog .dialog-footer .primary-command").click();
      await page.waitForSelector(".settings-dialog", { state: "detached", timeout: 20_000 });
      return result;
    };
    const saveButton = page.locator('.top-toolbar .tool-button[aria-label^="保存修改"]');
    /** Stage a 地图设置 change, which makes the map dirty without touching the viewport. */
    const setMapSize = async (value) => {
      await page.locator('.top-toolbar .tool-button[aria-label="地图设置"]').click();
      await page.waitForSelector(".map-settings-dialog", { timeout: 30_000 });
      await page.selectOption('.map-settings-dialog .map-setting:has(> .map-setting-head > label:text-is("地图尺寸")) select', value);
      await page.locator(".map-settings-dialog .dialog-footer .primary-command").click();
      await page.waitForSelector(".map-settings-dialog", { state: "detached", timeout: 20_000 });
    };
    /**
     * Wait out the clock, watching the corner and the viewport.
     *
     * Polled rather than hooked: the overlay is a plain element, and its
     * appearing at all is the thing being ruled out. The error card is read
     * alongside it because a blocked autosave is not silent -- it says why, and
     * that sentence is the most useful thing a failing run can print.
     */
    const awaitNotice = async () => {
      let overlaySeen = false;
      let toastText = null;
      let errorText = null;
      const deadline = Date.now() + AUTOSAVE_WAIT_MS;
      while (Date.now() < deadline) {
        if (await page.locator(".viewport-state").count()) overlaySeen = true;
        const error = page.locator(".error-state span").first();
        if (await error.count()) errorText = await error.textContent();
        const toast = page.locator(".app-toast");
        if (await toast.count()) {
          toastText = await toast.textContent();
          if (toastText.includes("已自动保存")) break;
        }
        await page.waitForTimeout(200);
      }
      return { overlaySeen, toastText, errorText };
    };
    const saidItSaved = (act, { toastText, errorText }) => check(
      toastText?.includes("已自动保存") === true,
      `${act}: no autosave notice appeared within ${AUTOSAVE_WAIT_MS / 1000}s (last notice: ${toastText}; error card: ${errorText})`,
    );

    // A fresh profile, so this is the shipped default rather than a stored one.
    const armed = await inSettings(() => page.locator(`${settingRow("自动保存")} input[type=checkbox]`).isChecked());
    check(armed, "自动保存 did not arrive switched on");
    await inSettings(() => page.selectOption(`${settingRow("自动保存间隔")} select`, "1"));

    /* ------------------------------------------------------------------ *
     * Act one: a map made this session, in a directory just mounted
     * ------------------------------------------------------------------ */

    await page.locator('.top-toolbar .tool-button[aria-label="地图目录"]').click();
    await page.waitForSelector(".map-dialog", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.waitForSelector(".map-dialog .source-table >> text=Autosave_Maps", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    await page.waitForSelector(".map-dialog", { state: "detached", timeout: 15_000 });
    await page.locator('.workspace-tree .tree-row:has(.tree-label:text-is("Autosave_Maps"))').click({ button: "right" });
    await page.waitForSelector(".tree-menu", { timeout: 15_000 });
    await page.locator('.tree-menu .tree-menu-item:has-text("新建项目")').click();
    await page.waitForSelector(".create-project-dialog", { timeout: 15_000 });
    await page.locator('.create-project-dialog .primary-command:text-is("下一步：地图参数")').click();
    await page.fill('.create-project-dialog input[type="text"]', "自动保存测试");
    await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
    await page.waitForSelector(".create-project-dialog", { state: "detached", timeout: 30_000 });
    await page.waitForSelector(".workspace-entry.is-active", { timeout: 60_000 });

    // Something to save: a staged 地图设置 change makes the map dirty without
    // touching the viewport, which is where a stray click could place a block.
    await setMapSize("3");
    check(await saveButton.isEnabled(), "the staged change did not leave the map with something to save");

    const first = await awaitNotice();
    saidItSaved("fresh map", first);
    check(!first.overlaySeen, "the autosave threw the load overlay over the viewport");
    if (first.toastText?.includes("已自动保存")) {
      writeFileSync(resolve(SHOTS, "autosave-toast.png"), await page.screenshot());
      // A notice that can swallow a click is not out of the way.
      const pointerEvents = await page.evaluate(() => {
        const toast = document.querySelector(".app-toast");
        return toast ? getComputedStyle(toast).pointerEvents : null;
      });
      check(pointerEvents === "none", `the notice takes the pointer (pointer-events: ${pointerEvents})`);
    }
    // The save really happened, so there is nothing left to save.
    await page.waitForTimeout(1_500);
    check(!await saveButton.isEnabled(), "the map still has unsaved changes after the autosave");
    // And the notice goes away on its own.
    await page.waitForSelector(".app-toast", { state: "detached", timeout: 15_000 });

    /* ------------------------------------------------------------------ *
     * Act two: the same map, in the session after a reload
     * ------------------------------------------------------------------ */

    // Every grant goes with the page, so the map comes back behind a click --
    // and whatever that click asks for is all 自动保存 will ever have, because a
    // timer has no user gesture and so can never ask for more.
    await page.reload({ timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    /*
     * Whichever way back in the app offers, take it -- both are a click, and a
     * click is the only thing that can ask for a grant. The viewport offers to
     * restore the last map when the boot could tell the file is still there;
     * when it could not even list the directory, the entry is marked 产物已失效
     * instead and the way back is to click it.
     */
    const restore = page.locator(".restore-prompt .primary-command");
    const entry = page.locator('.workspace-entry:has(strong:has-text("自动保存测试")) .workspace-entry-button');
    await page.waitForSelector(
      '.restore-prompt .primary-command, .workspace-entry:has(strong:has-text("自动保存测试")) .workspace-entry-button',
      { timeout: 60_000 },
    );
    writeFileSync(resolve(SHOTS, "autosave-after-reload.png"), await page.screenshot());
    await (await restore.count() ? restore : entry).click();
    await page.waitForSelector('.workspace-entry.is-active:has(strong:has-text("自动保存测试"))', { timeout: 60_000 });
    await page.waitForSelector(".status-bar >> text=场景已就绪", { timeout: 60_000 });

    await setMapSize("2");
    check(await saveButton.isEnabled(), "act two: the staged change did not leave the map with something to save");

    const second = await awaitNotice();
    saidItSaved("reopened map", second);
    check(!second.overlaySeen, "act two: the autosave threw the load overlay over the viewport");
    if (second.toastText?.includes("已自动保存")) {
      writeFileSync(resolve(SHOTS, "autosave-toast-reopened.png"), await page.screenshot());
    }
    await page.waitForTimeout(1_500);
    check(!await saveButton.isEnabled(), "act two: the map still has unsaved changes after the autosave");

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log("autosave: on by default, saves without taking the viewport, and says so in the corner -- on a fresh map and on one reopened after a reload");
  } finally {
    await browser.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
