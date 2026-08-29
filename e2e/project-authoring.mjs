/**
 * Exercise the V0.0.3 Project authoring spine in a real browser.
 *
 * The run owns an origin-private directory and never touches user files. It
 * creates and verifies a blank .cugc through the real workspace UI, places and
 * selects one Actor, promotes it through Object -> Prefab -> instance, saves,
 * closes, and reopens the resulting project. The final assertions are made on
 * the reopened Project preview rather than on transient React state.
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

    browser = await chromium.launch({ args: ["--use-angle=d3d11"] });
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
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    const tree = ".workspace-panel .workspace-tree";
    const row = (label) => page.locator(`${tree} .tree-row:has(.tree-label:text-is("${label}"))`);
    const projectPreview = page.locator('.project-previews[aria-label="Object 与 Prefab 预览"]');
    const objectGroup = projectPreview.locator('.project-preview-group:has(h3:text-is("Object 预览"))');
    const prefabGroup = projectPreview.locator('.project-preview-group:has(h3:text-is("Prefab 预览"))');
    const historySummary = page.locator(".editor-history-summary");
    const historyCommandCount = async () => {
      const match = ((await historySummary.textContent()) ?? "").match(/(\d+)\/(\d+)/);
      return match ? Number(match[2]) : -1;
    };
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
    check((await objectGroup.innerText()).includes("尚未创建 Object"), "new Project did not show the empty Object state");
    check((await prefabGroup.innerText()).includes("尚未创建项目内 Prefab"), "new Project did not show the empty Prefab state");
    check(
      await objectGroup.getByRole("button", { name: "从选择创建 (0)", exact: true }).isDisabled(),
      "Object creation was enabled with an empty selection",
    );

    // Place one ordinary Actor on the visible build plane.
    const paletteRow = page.locator('.item-palette .palette-row:not(:has(.palette-row-flag[aria-label="套件：需要放置两次"]))').first();
    await paletteRow.waitFor({ state: "visible", timeout: 30_000 });
    await paletteRow.click();
    await page.locator('.top-toolbar .tool-button[aria-label^="放置"]').click();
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

    // Promote the selected Actor through the new domain commands.
    const createObject = objectGroup.getByRole("button", { name: "从选择创建 (1)", exact: true });
    await createObject.waitFor({ state: "visible", timeout: 10_000 });
    check(await createObject.isEnabled(), "Object creation stayed disabled after selecting one Actor");
    const historyBeforeObject = await historyCommandCount();
    await createObject.click();
    const objectItem = objectGroup.locator(".project-preview-item").filter({ hasText: "Object 1" }).first();
    await objectItem.waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForFunction(
      (before) => {
        const match = document.querySelector(".editor-history-summary")?.textContent?.match(/(\d+)\/(\d+)/);
        return match?.[2] !== undefined && Number(match[2]) === before + 1;
      },
      historyBeforeObject,
      { timeout: 15_000 },
    );
    check((await historySummary.textContent())?.includes("创建对象"), "Project command did not become the current history row");
    await historySummary.click();
    check(
      (await page.locator(".editor-history-list .is-current").innerText()).includes("项目变更"),
      "Project command history row was not identified as a Project change",
    );
    await historySummary.click();
    await objectItem.getByRole("button", { name: "创建 Prefab", exact: true }).click();
    const prefabItem = prefabGroup.locator(".project-preview-item").filter({ hasText: "Object 1" }).first();
    await prefabItem.waitFor({ state: "visible", timeout: 15_000 });
    check((await prefabItem.innerText()).includes("0 个实例 · r1"), "new Prefab Definition did not start at revision 1");
    await prefabItem.getByRole("button", { name: "创建实例", exact: true }).click();
    await page.waitForFunction(
      () => [...document.querySelectorAll('.project-preview-group[aria-labelledby="prefab-preview-heading"] .project-preview-item')]
        .some((item) => item.textContent?.includes("1 个实例 · r1")),
      undefined,
      { timeout: 15_000 },
    );
    // Remove the durable source Object temporarily.  The only remaining
    // geometry is then the derived Prefab projection, which makes this a real
    // canvas/picking assertion rather than accidentally finding the template.
    await objectItem.getByRole("button", { name: "删除 Object Object 1", exact: true }).click();
    await page.waitForSelector(".confirm-dialog", { timeout: 15_000 });
    await page.locator('.confirm-dialog .primary-command:text-is("删除 Object")').click();
    await page.waitForSelector(".confirm-dialog", { state: "detached", timeout: 15_000 });
    await page.waitForFunction(
      () => document.querySelector('.project-preview-group[aria-labelledby="object-preview-heading"]')
        ?.textContent?.includes("尚未创建 Object"),
      undefined,
      { timeout: 15_000 },
    );
    check(
      (await page.locator('.editor-counts > div:has(dt:text-is("持久 Actor")) dd').textContent())?.trim() === "0",
      "deleting the source Object left a persistent Actor behind",
    );
    const projectedCell = [sourceCell[0] + 1, sourceCell[1], sourceCell[2]];
    const projectedHit = await findActorPoint(projectedCell);
    if (!projectedHit.point) {
      throw new Error(`Project authoring blocker: projected Prefab child was not visible/pickable at ${projectedCell.join(",")} (last status: ${projectedHit.status || "<empty>"})`);
    }
    await page.mouse.click(projectedHit.point.x, projectedHit.point.y);
    await page.waitForFunction(
      () => document.querySelector(".status-edit")?.textContent?.includes("选中 1"),
      undefined,
      { timeout: 10_000 },
    );
    check(
      await objectGroup.getByRole("button", { name: "从选择创建 (0)", exact: true }).isDisabled(),
      "derived Prefab selection was allowed to create a durable Object",
    );
    check(
      (await page.locator('.editor-counts > div:has(dt:text-is("持久 Actor")) dd').textContent())?.trim() === "0",
      "derived Prefab projection leaked into persistent Editor Actor counts",
    );
    // Restore the source Object through the combined Project/Editor history so
    // the saved/reopened project still covers both authoring entity kinds.
    await page.locator('.top-toolbar .tool-button[aria-label^="撤销"]').click();
    await objectGroup.locator(".project-preview-item").filter({ hasText: "Object 1" }).first()
      .waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForFunction(
      () => document.querySelector('.editor-counts > div:has(dt:nth-child(1))') !== null
        && [...document.querySelectorAll('.editor-counts > div')]
          .some((row) => row.querySelector("dt")?.textContent === "持久 Actor" && row.querySelector("dd")?.textContent?.trim() === "1"),
      undefined,
      { timeout: 15_000 },
    );

    // Save the .cugc, close its tab, and reopen the file from the real tree.
    const save = page.locator('.top-toolbar .tool-button[aria-label^="保存 .cugc 项目"]');
    await save.waitFor({ state: "visible", timeout: 10_000 });
    check(await save.isEnabled(), "Project changes did not arm the .cugc save command");
    await save.click();
    await page.waitForFunction(
      () => {
        const button = [...document.querySelectorAll(".top-toolbar .tool-button")]
          .find((candidate) => candidate.getAttribute("aria-label")?.startsWith("保存 .cugc 项目"));
        return button instanceof HTMLButtonElement && button.disabled;
      },
      undefined,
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
    const reopenedObject = objectGroup.locator(".project-preview-item").filter({ hasText: "Object 1" }).first();
    const reopenedPrefab = prefabGroup.locator(".project-preview-item").filter({ hasText: "Object 1" }).first();
    await reopenedObject.waitFor({ state: "visible", timeout: 30_000 });
    await reopenedPrefab.waitFor({ state: "visible", timeout: 30_000 });
    check((await reopenedObject.innerText()).includes("1 个成员"), "reopened Object lost its member Actor");
    check((await reopenedPrefab.innerText()).includes("1 个实例 · r1"), "reopened Prefab lost its instance or revision");
    const reopenedProjectedHit = await findActorPoint(projectedCell);
    if (!reopenedProjectedHit.point) {
      throw new Error(`Project reopen blocker: Prefab projection was not rebuilt at ${projectedCell.join(",")} (last status: ${reopenedProjectedHit.status || "<empty>"})`);
    }
    await page.mouse.click(reopenedProjectedHit.point.x, reopenedProjectedHit.point.y);
    await page.waitForFunction(
      () => document.querySelector(".status-edit")?.textContent?.includes("选中 1"),
      undefined,
      { timeout: 10_000 },
    );
    check(
      (await page.locator('.editor-counts > div:has(dt:text-is("持久 Actor")) dd').textContent())?.trim() === "1",
      "reopened Prefab projection was materialized as a second persistent Actor",
    );

    // A save-triggered Editor -> Project synchronization is derived history,
    // not a user command. Deleting the Object's durable Actor through the
    // ordinary editor, saving, then traversing history must move both models
    // together and preserve Object membership on the restored side.
    await reopenedPrefab.getByRole("button", { name: "删除 Prefab 实例 1", exact: true }).click();
    await page.waitForFunction(
      () => [...document.querySelectorAll('.project-preview-group[aria-labelledby="prefab-preview-heading"] .project-preview-item')]
        .some((item) => item.textContent?.includes("0 个实例 · r1")),
      undefined,
      { timeout: 15_000 },
    );
    const reopenedSourceHit = await findActorPoint();
    if (!reopenedSourceHit.point) {
      throw new Error(
        "Project history blocker: reopened Object Actor was not pickable after Prefab removal "
        + `(last status: ${reopenedSourceHit.status || "<empty>"})`,
      );
    }
    await page.mouse.click(reopenedSourceHit.point.x, reopenedSourceHit.point.y);
    await page.keyboard.press("Delete");
    await waitForPersistentActorCount(0);
    check(await save.isEnabled(), "ordinary Actor deletion did not arm Project save");
    await save.click();
    await page.waitForFunction(
      () => document.querySelector('.project-preview-group[aria-labelledby="object-preview-heading"]')
        ?.textContent?.includes("尚未创建 Object"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    await page.waitForFunction(
      () => [...document.querySelectorAll(".top-toolbar .tool-button")]
        .some((button) => button.getAttribute("aria-label")?.startsWith("撤销")
          && button instanceof HTMLButtonElement && !button.disabled),
      undefined,
      { timeout: NAVIGATION_MS },
    );

    await page.locator('.top-toolbar .tool-button[aria-label^="撤销"]').click();
    await objectGroup.locator(".project-preview-item").filter({ hasText: "Object 1" }).first()
      .waitFor({ state: "visible", timeout: 15_000 });
    await waitForPersistentActorCount(1);

    await page.locator('.top-toolbar .tool-button[aria-label^="重做"]').click();
    await page.waitForFunction(
      () => document.querySelector('.project-preview-group[aria-labelledby="object-preview-heading"]')
        ?.textContent?.includes("尚未创建 Object"),
      undefined,
      { timeout: 15_000 },
    );
    await waitForPersistentActorCount(0);

    await page.locator('.top-toolbar .tool-button[aria-label^="撤销"]').click();
    await objectGroup.locator(".project-preview-item").filter({ hasText: "Object 1" }).first()
      .waitFor({ state: "visible", timeout: 15_000 });
    await waitForPersistentActorCount(1);
    writeFileSync(resolve(SHOTS, "project-authoring-reopened.png"), await page.screenshot());

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log("project authoring: Object -> Prefab -> instance survived .cugc save and reopen");
  } finally {
    await browser?.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
