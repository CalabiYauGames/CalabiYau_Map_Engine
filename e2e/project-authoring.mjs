/**
 * Exercise Project authoring and raw linear dye persistence in a real browser.
 *
 * The run owns an origin-private directory and never touches user files. It
 * creates and verifies a blank .cugc through the real workspace UI, places and
 * selects one Actor, groups it as an Object, creates a Prefab, saves, closes,
 * and reopens the resulting project. It verifies the durable scene tree,
 * Prefab definition and exact float32 RGB through the current three-tab UI.
 *
 *   node e2e/project-authoring.mjs
 *   E2E_PORT=5173 node e2e/project-authoring.mjs
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5193);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
const ROOT_NAME = "Project_Authoring_E2E";
const PROJECT_NAME = "Project 主链";
const PROJECT_FILE = `${PROJECT_NAME}.cugc`;
const OBJECT_NAME = "HDR 对象";
const PREFAB_NAME = "HDR 预制件";

/** A real OPFS directory standing in for the otherwise unautomatable picker. */
const SEED = () => {
  const handlePrototype = FileSystemHandle.prototype;
  if (!handlePrototype.queryPermission) {
    handlePrototype.queryPermission = async () => "granted";
    handlePrototype.requestPermission = async () => "granted";
  }
  window.showDirectoryPicker = async () => {
    const opfs = await navigator.storage.getDirectory();
    return opfs.getDirectoryHandle("Project_Authoring_E2E", { create: true });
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
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(server.pid), "/t", "/f"], { stdio: "ignore" });
  } else {
    server.kill();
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

    browser = await chromium.launch({
      channel: process.env.E2E_BROWSER_CHANNEL || undefined,
      args: ["--use-angle=d3d11"],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console error: ${message.text()}`);
    });
    page.on("dialog", (dialog) => {
      failures.push(`a native dialog appeared: ${dialog.message()}`);
      void dialog.dismiss();
    });
    await page.addInitScript(SEED);
    await page.addInitScript(() => {
      localStorage.setItem("map-engine.settings.v2", JSON.stringify({
        state: { settings: { selectionPanelTrigger: "context-menu" } }, version: 2,
      }));
    });
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    const tree = ".workspace-panel .workspace-tree";
    const row = (label) => page.locator(`${tree} .tree-row:has(.tree-label:text-is("${label}"))`);
    const projectPreview = page.locator('.project-previews[aria-label="世界编辑器"]');
    const sceneTab = projectPreview.getByRole("tab", { name: /^场景结构/ });
    const prefabTab = projectPreview.getByRole("tab", { name: /^预制件库/ });
    const sceneTree = projectPreview.getByRole("tabpanel", { name: "场景结构", exact: true });
    const prefabLibrary = projectPreview.getByRole("tabpanel", { name: "预制件库", exact: true });
    const objectRow = () => sceneTree.locator(".map-structure-row--split").filter({
      has: page.locator(`.map-structure-label:text-is("${OBJECT_NAME}")`),
    });
    const prefabCard = () => prefabLibrary.locator(".project-preview-card.is-prefab").filter({
      has: page.locator(`strong:text-is("${PREFAB_NAME}")`),
    });
    const statusText = async () => ((await page.locator(".status-edit").textContent()) ?? "")
      .replace(/\s+/g, " ").trim();
    const waitForPersistentActorCount = async (expected, timeout = 15_000) => page.waitForFunction(
      (count) => {
        for (const row of document.querySelectorAll(".editor-counts > div")) {
          if (row.querySelector("dt")?.textContent?.trim() === "持久 Actor") {
            return row.querySelector("dd")?.textContent?.trim() === String(count);
          }
        }
        return false;
      },
      expected,
      { timeout },
    );

    // Mount the isolated directory and create a persisted Project.
    await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
    await page.getByRole("menuitem", { name: "打开项目", exact: true }).click();
    await page.waitForSelector(".map-dialog", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.waitForSelector(`.map-dialog .source-table >> text=${ROOT_NAME}`, { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    await page.waitForSelector(".map-dialog", { state: "detached", timeout: 15_000 });
    await row(ROOT_NAME).click({ button: "right" });
    await page.waitForSelector(".tree-menu", { timeout: 15_000 });
    await page.locator('.tree-menu .tree-menu-item:has-text("新建项目")').click();
    await page.waitForSelector(".create-project-dialog", { timeout: 15_000 });
    await page.locator('.create-project-dialog .primary-command:text-is("下一步：地图参数")').click();
    await page.fill('.create-project-dialog input[type="text"]', PROJECT_NAME);
    await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
    await page.waitForSelector(".create-project-dialog", { state: "detached", timeout: 30_000 });

    await page.waitForSelector(`.map-tab.is-active:has(.map-tab-name:text-is("${PROJECT_NAME}"))`, {
      timeout: NAVIGATION_MS,
    });
    await page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    await projectPreview.waitFor({ state: "visible", timeout: 30_000 });
    await sceneTab.click();
    check((await sceneTree.innerText()).includes("当前地图尚未创建对象"), "new Project did not show the empty Object state");
    check(
      await projectPreview.getByRole("button", { name: "创建对象", exact: true }).isDisabled(),
      "Object creation was enabled with an empty selection",
    );
    await prefabTab.click();
    check((await prefabLibrary.innerText()).includes("预制件库为空"), "new Project did not show the empty Prefab state");

    // Place one ordinary Actor on the visible build plane.
    await page.locator('.top-toolbar .tool-button[aria-label^="放置"]').click();
    const paletteRow = page.locator('.item-palette .palette-row:has(.palette-row-flag[aria-label="可涂装"]):not(:has(.palette-row-flag[aria-label="套件：需要放置两次"]))').first();
    await paletteRow.waitFor({ state: "visible", timeout: 30_000 });
    await paletteRow.click();
    const canvas = page.locator("canvas.scene-canvas");
    await canvas.waitFor({ state: "visible", timeout: 30_000 });
    const canvasBox = await canvas.boundingBox();
    if (!canvasBox) throw new Error("Project UI smoke blocker: scene canvas has no bounds");
    const at = (fx, fy) => ({ x: canvasBox.x + canvasBox.width * fx, y: canvasBox.y + canvasBox.height * fy });
    const cellFromStatus = (status) => {
      const match = status.match(/格\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)/);
      return match ? match.slice(1).map(Number) : null;
    };
    const findActorPoint = async (expectedCell = null) => {
      const bounds = await canvas.boundingBox();
      if (!bounds) return { point: null, status: "", cell: null };
      let status = "";
      for (let fy = 0.24; fy <= 0.88; fy += 0.035) {
        for (let fx = 0.20; fx <= 0.90; fx += 0.035) {
          const point = { x: bounds.x + bounds.width * fx, y: bounds.y + bounds.height * fy };
          await page.mouse.move(point.x, point.y);
          await page.waitForTimeout(45);
          status = await statusText();
          const cell = cellFromStatus(status);
          if (cell && !status.includes("面（")
            && (!expectedCell || cell.every((value, axis) => value === expectedCell[axis]))) {
            return { point, status, cell };
          }
        }
      }
      return { point: null, status, cell: null };
    };

    let planePoint = null;
    let lastHover = "";
    for (let fy = 0.32; fy <= 0.82 && !planePoint; fy += 0.06) {
      for (let fx = 0.28; fx <= 0.82 && !planePoint; fx += 0.06) {
        const point = at(fx, fy);
        await page.mouse.move(point.x, point.y);
        await page.waitForTimeout(70);
        lastHover = await statusText();
        if (lastHover.includes("面（") && /格\s+-?\d+,\s*-?\d+,\s*-?\d+/.test(lastHover)) planePoint = point;
      }
    }
    if (!planePoint) {
      throw new Error(`Project authoring blocker: no build-plane cell was reachable (last status: ${lastHover || "<empty>"})`);
    }
    await page.mouse.click(planePoint.x, planePoint.y);
    await page.waitForFunction(
      () => document.querySelector('.editor-counts div:has(dt) dd')?.textContent?.trim() === "1",
      undefined,
      { timeout: 15_000 },
    );

    // Select the placed Actor. Search for geometry instead of assuming that a
    // camera projection leaves the Actor under the original plane pixel.
    await page.locator('.top-toolbar .tool-button[aria-label^="选择"]').click();
    const sourceHit = await findActorPoint();
    const actorPoint = sourceHit.point;
    const sourceCell = sourceHit.cell;
    if (!actorPoint || !sourceCell) {
      throw new Error(`Project authoring blocker: placed Actor was not pickable (last status: ${sourceHit.status || "<empty>"})`);
    }
    await page.mouse.click(actorPoint.x, actorPoint.y);
    try {
      await page.waitForFunction(
        () => document.querySelector(".status-edit")?.textContent?.includes("选中 1"),
        undefined,
        { timeout: 10_000 },
      );
    } catch {
      throw new Error(`Project authoring blocker: Actor click selected nothing (status: ${await statusText() || "<empty>"})`);
    }

    const rawDye = [1e6, -3, Math.fround(0.1234567)];
    const editMenu = page.locator(".edit-menu");
    await page.mouse.click(actorPoint.x, actorPoint.y, { button: "right" });
    await editMenu.waitFor({ state: "visible", timeout: 5_000 });
    for (let axis = 0; axis < 3; axis += 1) {
      const input = editMenu.getByRole("textbox", { name: `线性 ${["R", "G", "B"][axis]}`, exact: true });
      await input.fill(String(rawDye[axis]));
      await input.press("Enter");
    }
    await page.keyboard.press("Escape");
    await editMenu.waitFor({ state: "hidden", timeout: 5_000 });

    // Create both authoring entities through the current scene-tab commands.
    await sceneTab.click();
    const createObject = projectPreview.getByRole("button", { name: "创建对象", exact: true });
    check(await createObject.isEnabled(), "Object creation stayed disabled after selecting one Actor");
    await createObject.click();
    const objectDialog = page.getByRole("dialog", { name: "创建对象", exact: true });
    await objectDialog.getByRole("textbox", { name: "对象名称", exact: true }).fill(OBJECT_NAME);
    await objectDialog.getByRole("button", { name: "创建对象", exact: true }).click();
    await objectDialog.waitFor({ state: "detached", timeout: 15_000 });
    await objectRow().waitFor({ state: "visible", timeout: 15_000 });
    check((await objectRow().innerText()).includes("1 结构"), "new Object lost its selected member");
    await objectRow().locator(".map-structure-entity").click();
    const createPrefab = projectPreview.getByRole("button", { name: "创建预制件", exact: true });
    check(await createPrefab.isEnabled(), "complete Object selection could not create a Prefab");
    await createPrefab.click();
    const prefabDialog = page.getByRole("dialog", { name: "创建预制件", exact: true });
    await prefabDialog.getByRole("textbox", { name: "预制件名称", exact: true }).fill(PREFAB_NAME);
    await prefabDialog.getByRole("button", { name: "创建预制件", exact: true }).click();
    await prefabDialog.waitFor({ state: "detached", timeout: 15_000 });
    await prefabTab.click();
    await prefabCard().waitFor({ state: "visible", timeout: 15_000 });
    check((await prefabCard().innerText()).includes("1 个对象 + 0 个结构体 · 0 个实例 · 版本 1"),
      "new Prefab did not preserve the Object hierarchy or revision");
    await waitForPersistentActorCount(1);

    // Save the .cugc, close its tab, and reopen the file from the real tree.
    check(await page.locator(".map-tab.is-active.is-dirty").count() === 1,
      "Project changes did not mark the .cugc as unsaved");
    await page.keyboard.press("Control+s");
    await page.waitForFunction(
      (name) => [...document.querySelectorAll(".map-tab")].some((tab) =>
        tab.classList.contains("is-active") && !tab.classList.contains("is-dirty")
          && tab.querySelector(".map-tab-name")?.textContent?.trim() === name),
      PROJECT_NAME,
      { timeout: NAVIGATION_MS },
    );
    const diskFiles = await page.evaluate(async (rootName) => {
      const opfs = await navigator.storage.getDirectory();
      const root = await opfs.getDirectoryHandle(rootName);
      const files = [];
      for await (const [name, handle] of root.entries()) {
        if (handle.kind !== "file") continue;
        try {
          files.push({ name, size: (await handle.getFile()).size });
        } catch (error) {
          // A verified save may finish while its private temporary entry is
          // being removed. It is not part of the directory's durable result.
          if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error;
        }
      }
      return files;
    }, ROOT_NAME);
    check(
      diskFiles.some((file) => file.name === PROJECT_FILE && file.size > 0),
      `saved .cugc was not found in OPFS: ${JSON.stringify(diskFiles)}`,
    );

    await page.locator(`.map-tab:has(.map-tab-name:text-is("${PROJECT_NAME}")) .map-tab-close`).click();
    await page.waitForSelector(`.map-tab:has(.map-tab-name:text-is("${PROJECT_NAME}"))`, {
      state: "detached",
      timeout: 20_000,
    });
    if (await page.locator('.workspace-panel[aria-label="工作区"]').count() === 0) {
      await page.locator('.activity-bar .activity-button[aria-label*="工作区"]').click();
    }
    const rootRow = row(ROOT_NAME);
    await rootRow.waitFor({ state: "visible", timeout: 30_000 });
    const rootExpanded = await rootRow.evaluate((element) => (
      element.closest('[role="treeitem"]')?.getAttribute("aria-expanded")
    ));
    if (rootExpanded !== "true") await rootRow.click();
    const savedRow = row(PROJECT_FILE);
    await savedRow.waitFor({ state: "visible", timeout: 30_000 });
    await savedRow.dblclick();
    await page.waitForSelector(`.map-tab.is-active:has(.map-tab-name:text-is("${PROJECT_NAME}"))`, {
      timeout: NAVIGATION_MS,
    });
    await page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    if (await page.locator('.workspace-panel[aria-label="世界编辑器"]').count() === 0) {
      await page.locator('.activity-bar .activity-button[aria-label*="世界编辑器"]').click();
    }
    const editMode = page.locator('.top-toolbar .tool-button[aria-label^="编辑模式"]');
    if (!(await editMode.evaluate((element) => element.classList.contains("is-active")))) {
      await editMode.click();
    }
    await page.locator('.top-toolbar .tool-button[aria-label^="选择"]').click();
    await projectPreview.waitFor({ state: "visible", timeout: 30_000 });
    await sceneTab.click();
    await objectRow().waitFor({ state: "visible", timeout: 30_000 });
    check((await objectRow().innerText()).includes("1 结构"), "reopened Object lost its member Actor");
    await waitForPersistentActorCount(1);
    await prefabTab.click();
    await prefabCard().waitFor({ state: "visible", timeout: 30_000 });
    check((await prefabCard().innerText()).includes("1 个对象 + 0 个结构体 · 0 个实例 · 版本 1"),
      "reopened Prefab lost its Object hierarchy or revision");
    writeFileSync(resolve(SHOTS, "project-authoring-prefabs-reopened.png"), await page.screenshot());
    await sceneTab.click();

    const reopenedSourceHit = await findActorPoint(sourceCell);
    if (!reopenedSourceHit.point) {
      throw new Error(
        "Project reopen blocker: reopened Object Actor was not pickable "
        + `(last status: ${reopenedSourceHit.status || "<empty>"})`,
      );
    }
    // Temporarily dissolve the reopened group to expose the member's RGB.
    // Undo below restores the Object without saving this inspection change.
    await page.mouse.click(reopenedSourceHit.point.x, reopenedSourceHit.point.y);
    await page.mouse.click(reopenedSourceHit.point.x, reopenedSourceHit.point.y, { button: "right" });
    await editMenu.waitFor({ state: "visible", timeout: 5_000 });
    await editMenu.getByRole("button", { name: "解散对象", exact: true }).click();
    await editMenu.getByRole("textbox", { name: "线性 R", exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    const restoredDye = await editMenu.locator('[role="group"][aria-label="线性 RGB"] input')
      .evaluateAll((inputs) => inputs.map((input) => Number(input.value)));
    check(restoredDye.length === 3 && restoredDye.every((value, axis) => value === rawDye[axis]),
      `CUGC save/reopen changed raw float dye: ${restoredDye}`);
    await page.waitForFunction(() => {
      const menu = document.querySelector(".edit-menu");
      if (!(menu instanceof HTMLElement)) return false;
      const rect = menu.getBoundingClientRect();
      return rect.left >= 3 && rect.top >= 3
        && rect.right <= innerWidth - 3 && rect.bottom <= innerHeight - 3
        && menu.scrollWidth <= menu.clientWidth + 1;
    }, undefined, { timeout: 5_000 });
    const restoredMenuBounds = await editMenu.evaluate((menu) => {
      const rect = menu.getBoundingClientRect();
      return {
        left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
        viewportWidth: innerWidth, viewportHeight: innerHeight,
        scrollWidth: menu.scrollWidth, clientWidth: menu.clientWidth,
      };
    });
    check(restoredMenuBounds.left >= 3 && restoredMenuBounds.top >= 3
      && restoredMenuBounds.right <= restoredMenuBounds.viewportWidth - 3
      && restoredMenuBounds.bottom <= restoredMenuBounds.viewportHeight - 3,
      `resized selection menu escaped the viewport: ${JSON.stringify(restoredMenuBounds)}`);
    check(restoredMenuBounds.scrollWidth <= restoredMenuBounds.clientWidth + 1,
      `resized selection menu overflowed horizontally: ${JSON.stringify(restoredMenuBounds)}`);
    writeFileSync(resolve(SHOTS, "project-linear-dye-reopened.png"), await page.screenshot());
    await page.keyboard.press("Escape");
    await editMenu.waitFor({ state: "hidden", timeout: 5_000 });
    await page.locator('.top-toolbar .tool-button[aria-label^="撤销"]').click();
    await objectRow().waitFor({ state: "visible", timeout: 15_000 });
    await waitForPersistentActorCount(1);
    writeFileSync(resolve(SHOTS, "project-authoring-reopened.png"), await page.screenshot());
    writeFileSync(resolve(SHOTS, "project-authoring-linear-dye.json"), JSON.stringify({
      expectedDye: rawDye,
      restoredDye,
      object: OBJECT_NAME,
      prefab: PREFAB_NAME,
      projectFile: PROJECT_FILE,
      diskFiles,
      restoredMenuBounds,
    }, null, 2));

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log(`project authoring: Object and Prefab survived .cugc save/reopen; raw RGB=${restoredDye.join(",")}`);
  } catch (error) {
    const failedPage = browser?.contexts()[0]?.pages()[0];
    await failedPage?.screenshot({ path: resolve(SHOTS, "project-authoring-failure.png") }).catch(() => {});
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
