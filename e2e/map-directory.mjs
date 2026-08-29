/**
 * Drive the real app and work the map tree's file operations end to end.
 *
 * Everything below writes to a disk. The unit tests pin the rules -- what a
 * name may be, what a rename does to an id, what a drop is allowed to land on
 * -- against a fake directory tree, and `mapRoots.test.ts` runs the module both
 * with and without the `move()` no engine implements for folders. What none of
 * them can answer is whether the panel, the worker and the File System Access
 * API actually agree: that a click selects rather than opens, that a new
 * project is a real `.data` the compiler will take back, and that deleting the
 * folder a map was opened from is noticed by the map.
 *
 *   node e2e/map-directory.mjs                    # spawns its own dev server
 *   E2E_PORT=5173 node e2e/map-directory.mjs      # reuses a warm one
 *
 * The picker is the one thing stubbed. A real folder cannot be chosen from a
 * script, so `showDirectoryPicker` hands back an origin-private directory --
 * which is a genuine `FileSystemDirectoryHandle`: it persists into IndexedDB,
 * it creates and removes and moves, and every call this app makes against a
 * mounted root works on it unchanged.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5181);
const ORIGIN = `http://127.0.0.1:${PORT}`;
// A cold dependency optimizer on a fresh checkout can push the first navigation
// well past thirty seconds; see the same budget in the other scripts here.
const NAVIGATION_MS = 120_000;

const FIRST_MAP = "13_2026.08.07-21.10.47_伊薇特的救赎.data";
const SECOND_MAP = "13_2026.08.11-04.40.19_Favicon.data";
const RENAMED = "13_2026.08.07-21.10.47_改过名的图.data";

/**
 * Seed a mountable directory and stand in for the folder picker.
 *
 * OPFS handles are missing the permission pair the File System Access API adds
 * to local ones, and `ensureWrite` refuses a handle that has neither -- so the
 * shim is what stands in for the grant a real folder prompts for.
 */
const SEED = () => {
  const handlePrototype = FileSystemHandle.prototype;
  if (!handlePrototype.queryPermission) {
    handlePrototype.queryPermission = async () => "granted";
    handlePrototype.requestPermission = async () => "granted";
  }
  window.showDirectoryPicker = async () => {
    const opfs = await navigator.storage.getDirectory();
    const maps = await opfs.getDirectoryHandle("Test_Maps", { create: true });
    const seeded = [
      "13_2026.08.07-21.10.47_伊薇特的救赎.data",
      "13_2026.08.11-04.40.19_Favicon.data",
      // Not a map: the tree must not list it, and deleting a folder must still
      // take it with the rest.
      "notes.txt",
    ];
    for (const name of seeded) {
      const file = await maps.getFileHandle(name, { create: true });
      const writable = await file.createWritable();
      await writable.write(new Uint8Array([1, 2, 3, 4]));
      await writable.close();
    }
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

  const browser = await chromium.launch();
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console error: ${message.text()}`);
    });
    // Nothing should reach the browser's own dialogs any more: the app asks its
    // own questions now, and a native one appearing would hang the run.
    page.on("dialog", (dialog) => {
      failures.push(`a native dialog appeared: ${dialog.message()}`);
      void dialog.dismiss();
    });
    await page.addInitScript(SEED);
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    const tree = ".workspace-panel .workspace-tree";
    const row = (label) => page.locator(`${tree} .tree-row:has(.tree-label:text-is("${label}"))`);
    const labels = () => page.locator(`${tree} .tree-label`).allTextContents();
    const selected = () => page.locator(`${tree} .tree-row.is-selected`).count();
    const menuItem = (label) => page.locator(`.tree-menu .tree-menu-item:has-text("${label}")`);
    const fillName = async (value, confirmLabel) => {
      await page.waitForSelector(".name-dialog input", { timeout: 15_000 });
      await page.fill(".name-dialog input", value);
      await page.locator(`.name-dialog .primary-command:text-is("${confirmLabel}")`).click();
      await page.waitForSelector(".name-dialog", { state: "detached", timeout: 30_000 });
    };
    const shoot = async (name) => {
      writeFileSync(resolve(SHOTS, `${name}.png`), await page.locator(".workspace-panel").screenshot());
    };
    // The menu is fixed to the viewport rather than drawn inside the panel --
    // the tree scrolls -- so photographing it means photographing the page.
    const shootPage = async (name) => {
      writeFileSync(resolve(SHOTS, `${name}.png`), await page.screenshot());
    };

    // 1. Mount the seeded folder through the open dialog's own button.
    await page.locator('.top-toolbar .tool-button[aria-label="地图目录"]').click();
    await page.waitForSelector(".map-dialog", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.waitForSelector('.map-dialog .source-table >> text=Test_Maps', { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    await page.waitForSelector(".map-dialog", { state: "detached", timeout: 15_000 });

    // 2. The first root opens by itself, and lists maps only.
    await row(FIRST_MAP).waitFor({ timeout: 30_000 });
    const mounted = await labels();
    check(mounted.includes(SECOND_MAP), `the second map is missing from the tree: ${mounted.join(", ")}`);
    check(!mounted.includes("notes.txt"), "notes.txt was listed, but the tree is for .data files");
    await shoot("tree-mounted");

    // 3. A click selects; it does not open. Ctrl adds to the selection.
    await row(FIRST_MAP).click();
    check(await selected() === 1, "a click did not select exactly one row");
    check(await page.locator(".workspace-entry").count() === 0, "a single click opened the map instead of selecting it");
    await row(SECOND_MAP).click({ modifiers: ["Control"] });
    check(await selected() === 2, "Ctrl+click did not extend the selection");
    await shoot("tree-multi-select");

    // 4. New folder, into the root the selection sits in.
    await page.locator('.tree-actions .icon-button[aria-label="新建文件夹"]').click();
    await fillName("关卡", "创建");
    await row("关卡").waitFor({ timeout: 15_000 });

    // 5. Rename through the context menu.
    await row(FIRST_MAP).click({ button: "right" });
    await page.waitForSelector(".tree-menu", { timeout: 15_000 });
    check(await page.locator(".tree-menu-item").count() >= 8, "the context menu is missing commands");
    await shootPage("tree-context-menu");
    await menuItem("重命名").click();
    await fillName(RENAMED, "重命名");
    await row(RENAMED).waitFor({ timeout: 15_000 });
    check(!(await labels()).includes(FIRST_MAP), "the old name is still in the tree after a rename");

    // 6. Cut and paste it into the new folder.
    await row(RENAMED).click({ button: "right" });
    await menuItem("剪切").click();
    await row("关卡").click();
    await row("关卡").click({ button: "right" });
    await menuItem("粘贴").click();
    await page.waitForSelector(`${tree} .tree-row--file[title^="关卡/"]`, { timeout: 30_000 });
    check(
      await page.locator(`${tree} .tree-row--file[title^="${RENAMED}"]`).count() === 0,
      "the cut map is still sitting in the root it was moved out of",
    );
    await shoot("tree-after-move");

    // 6b. The same move by hand: a drag reads what it is carrying off the panel
    //     rather than off `dataTransfer`, which is write-only until the drop, so
    //     dropping is the only way to find out whether it read it correctly.
    await row(SECOND_MAP).dragTo(row("关卡"));
    await page.waitForSelector(`${tree} .tree-row--file[title^="关卡/${SECOND_MAP}"]`, { timeout: 30_000 });
    // And back out to the root, which is a drop target like any other folder.
    await row(SECOND_MAP).dragTo(row("Test_Maps"));
    await page.waitForSelector(`${tree} .tree-row--file[title^="${SECOND_MAP}"]`, { timeout: 30_000 });

    // 7. A new project: written, then opened, with edit mode on it. Asked for
    //    through the folder's own menu, since a right-click aims the commands
    //    at the row under it without folding it away.
    await row("关卡").click({ button: "right" });
    await page.waitForSelector(".tree-menu", { timeout: 15_000 });
    await menuItem("新建项目").click();
    await page.waitForSelector(".create-project-dialog", { timeout: 15_000 });
    await page.locator('.create-project-dialog .primary-command:text-is("下一步：地图参数")').click();
    await page.fill('.create-project-dialog input[type="text"]', "测试地图");
    await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
    await page.waitForSelector(".create-project-dialog", { state: "detached", timeout: 30_000 });
    await page.waitForSelector(".workspace-entry", { timeout: 60_000 });
    await page.waitForSelector('.top-toolbar .tool-button.is-active[aria-label^="编辑模式"]', { timeout: 60_000 });
    const created = (await labels()).find((label) => label.includes("测试地图"));
    check(created !== undefined, `the new project is not in the tree: ${(await labels()).join(", ")}`);
    check(
      created === undefined || created === "测试地图.cugc",
      `the new project did not keep its .cugc project name: ${created}`,
    );
    await shoot("tree-new-project");

    // 8. Delete the folder, which is where that map lives: the scene stays, but
    //    the workspace entry has to notice its file has gone.
    await row("关卡").click();
    await page.keyboard.press("Delete");
    // The app's own confirmation, which has to name what it is about to delete
    // rather than counting it.
    await page.waitForSelector(".confirm-dialog", { timeout: 15_000 });
    const listed = await page.locator(".confirm-details li").allTextContents();
    check(listed.some((entry) => entry.includes("关卡")), `the confirmation did not name the folder: ${listed.join(", ")}`);
    await shootPage("tree-confirm-delete");
    // Cancelled first: a confirmation that deletes either way is not one.
    await page.locator('.confirm-dialog .secondary-command').click();
    await page.waitForSelector(".confirm-dialog", { state: "detached", timeout: 15_000 });
    await page.waitForTimeout(400);
    check(await row("关卡").count() === 1, "cancelling the confirmation deleted the folder anyway");

    await page.keyboard.press("Delete");
    await page.waitForSelector(".confirm-dialog", { timeout: 15_000 });
    await page.locator('.confirm-dialog .primary-command:text-is("删除")').click();
    await page.waitForSelector(".confirm-dialog", { state: "detached", timeout: 15_000 });
    await page.waitForSelector(`${tree} .tree-row:has(.tree-label:text-is("关卡"))`, { state: "detached", timeout: 30_000 });
    await page.waitForSelector(".workspace-entry.is-unavailable", { timeout: 30_000 });
    const left = await labels();
    check(left.includes(SECOND_MAP), `the untouched map went with the delete: ${left.join(", ")}`);
    check(!left.some((label) => label.includes("测试地图")), "the deleted folder's map is still listed");
    await shoot("tree-after-delete");

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log("map directory: mount, select, new folder, rename, move, new project and delete all behaved");
  } finally {
    await browser.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
