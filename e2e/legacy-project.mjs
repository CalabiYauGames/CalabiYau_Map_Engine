/**
 * Open a genuinely encrypted V1 CUGC through the real UI, then save it as V2.
 *
 * The run owns an isolated browser context and OPFS directory. A normal UI
 * session first creates a colored Actor and saves its V2 project. The shared
 * test fixture rewrites that archive to the actual V1 RGB8 grammar, preserving
 * the NativeBaseline and parameters. Only the pickers and fixture construction
 * are scripted; importing, selecting, editing and saving use the visible UI.
 *
 *   E2E_PORT=5175 E2E_BROWSER_CHANNEL=msedge node e2e/legacy-project.mjs
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5196);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
const ROOT_NAME = "Legacy_Project_E2E";
const PROJECT_NAME = "Legacy source";
const PROJECT_FILE = `${PROJECT_NAME}.cugc`;
const LEGACY_FILE = "legacy.cugc";
const LEGACY_NAME = "legacy";
const PLAIN_LEGACY_FILE = "legacy-plain.cugc";
const PLAIN_LEGACY_NAME = "legacy-plain";
const RECOVERY_MAIN_FILE = "recovery-main.cugc";
const RECOVERY_MAIN_NAME = "recovery-main";
const RGB8 = [64, 128, 255];
const LINEAR_RGB = RGB8.map((value) => Math.fround(value / 255));
const RECOVERY_RGB = [255, 64, 128].map((value) => Math.fround(value / 255));
const UPGRADE_NOTE = "旧版工程已升级为新格式，保存后生效。";

const SEED = () => {
  const prototype = FileSystemHandle.prototype;
  if (!prototype.queryPermission) {
    prototype.queryPermission = async () => "granted";
    prototype.requestPermission = async () => "granted";
  }
  window.showDirectoryPicker = async () => {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle("Legacy_Project_E2E", { create: true });
  };
  window.showSaveFilePicker = async () => {
    throw new Error("a mounted legacy project must save to its own file, not a picker");
  };
  localStorage.setItem("map-engine.settings.v2", JSON.stringify({
    state: { settings: { autoSave: false, selectionPanelTrigger: "context-menu" } },
    version: 2,
  }));
};

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(ORIGIN, { method: "HEAD" })).status < 500) return true;
    } catch {
      // Give a newly started server time to bind.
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
  let server;
  let browser;
  let page;
  const errors = [];
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };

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
    page = await browser.newPage({ viewport: { width: 1440, height: 940 }, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => errors.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(`console error: ${message.text()}`);
    });
    page.on("dialog", (dialog) => {
      errors.push(`unexpected native dialog: ${dialog.message()}`);
      void dialog.dismiss();
    });
    await page.addInitScript(SEED);
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    const tree = ".workspace-panel .workspace-tree";
    const row = (label) => page.locator(`${tree} .tree-row:has(.tree-label:text-is("${label}"))`);
    const canvas = page.locator("canvas.scene-canvas");
    const editMenu = page.locator(".edit-menu");
    const ready = () => page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    const waitForTab = (name) => page.waitForSelector(
      `.map-tab.is-active:has(.map-tab-name:text-is("${name}"))`,
      { timeout: NAVIGATION_MS },
    );
    const waitForClean = (name) => page.waitForFunction(
      (label) => [...document.querySelectorAll(".map-tab")].some((tab) =>
        tab.classList.contains("is-active") && !tab.classList.contains("is-dirty")
        && tab.querySelector(".map-tab-name")?.textContent === label),
      name,
      { timeout: NAVIGATION_MS },
    );
    const ensureEditing = async () => {
      const toggle = page.locator('.top-toolbar .tool-button[aria-label^="编辑模式"]');
      if (!(await toggle.getAttribute("class"))?.includes("is-active")) await toggle.click();
    };
    const showWorkspace = async () => {
      if (await page.locator('.workspace-panel[aria-label="工作区"]').count() === 0) {
        await page.locator('.activity-bar .activity-button[aria-label*="工作区"]').click();
      }
      await row(ROOT_NAME).waitFor({ timeout: 30_000 });
      const expanded = await row(ROOT_NAME).evaluate((element) =>
        element.closest('[role="treeitem"]')?.getAttribute("aria-expanded"));
      if (expanded !== "true") await row(ROOT_NAME).click();
    };
    const openLegacy = async (fileName = LEGACY_FILE, mapName = LEGACY_NAME, editing = true) => {
      await showWorkspace();
      await page.locator('.workspace-panel button[aria-label="刷新文件目录"]').click();
      await row(fileName).waitFor({ timeout: 30_000 });
      await row(fileName).dblclick();
      await waitForTab(mapName);
      await ready();
      if (editing) await ensureEditing();
    };
    const statusText = async () => (await page.locator(".status-edit").textContent()) ?? "";
    const cellIn = (text) => {
      const match = text.match(/格\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)/);
      return match ? match.slice(1).map(Number) : null;
    };
    const findActor = async (expectedCell = null) => {
      const bounds = await canvas.boundingBox();
      if (!bounds) throw new Error("scene canvas has no bounds");
      let last = "";
      for (let fy = 0.24; fy <= 0.88; fy += 0.035) {
        for (let fx = 0.20; fx <= 0.90; fx += 0.035) {
          const point = { x: bounds.x + bounds.width * fx, y: bounds.y + bounds.height * fy };
          await page.mouse.move(point.x, point.y);
          await page.waitForTimeout(45);
          last = await statusText();
          const cell = cellIn(last);
          if (cell && !last.includes("面（")
            && (!expectedCell || cell.every((value, index) => value === expectedCell[index]))) {
            return { point, cell };
          }
        }
      }
      throw new Error(`colored Actor was not pickable: ${last || "<empty>"}`);
    };
    const readSelectedColor = async () => {
      await page.locator('.top-toolbar .tool-button[aria-label^="选择"]').click();
      if (await page.locator('.workspace-panel[aria-label="世界编辑器"]').count() === 0) {
        await page.locator('.activity-bar .activity-button[aria-label*="世界编辑器"]').click();
      }
      const preview = page.locator('.project-previews[aria-label="世界编辑器"]');
      await preview.getByRole("tab", { name: /^场景结构/ }).click();
      const group = preview.locator(".map-structure-item.is-actor-type > .map-structure-row").first();
      await group.waitFor({ timeout: 15_000 });
      if (await group.getAttribute("aria-expanded") !== "true") await group.click();
      await preview.locator(".map-structure-item.is-actor > .map-structure-row").first().click();
      await page.waitForFunction(
        () => document.querySelector(".status-edit")?.textContent?.includes("选中 1"),
        undefined,
        { timeout: 15_000 },
      );
      // Observe the actual materialized Editor selection without authoring an
      // inspection command or depending on the camera's saved viewing angle.
      return page.evaluate(async () => {
        const { useEditorStore } = await import("/src/state/editorStore.ts");
        const model = useEditorStore.getState().model;
        if (!model || model.selection.length !== 1) throw new Error("tree selection did not reach the live Editor");
        const actor = model.actor(model.selection[0]);
        if (!actor) throw new Error("tree selection does not identify the source Actor");
        return actor.color;
      });
    };
    const inspectFile = async (fileName) => page.evaluate(async ({ rootName, name }) => {
      const { unzipSync, strFromU8 } = await import("/node_modules/.vite/deps/fflate.js");
      const { openEncryptedContainer } = await import("/src/project/encryptedContainer.ts");
      const { decodeCugc } = await import("/src/project/cugc.ts");
      const { restoreProjectFromCugcAsync } = await import("/src/project/projectPersistence.ts");
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName);
      const bytes = new Uint8Array(await (await (await root.getFileHandle(name)).getFile()).arrayBuffer());
      const digest = async (input) => Array.from(new Uint8Array(
        await crypto.subtle.digest("SHA-256", input),
      ), (part) => part.toString(16).padStart(2, "0")).join("");
      const opened = await openEncryptedContainer("cugc", bytes);
      const entries = unzipSync(opened.archive);
      const manifest = JSON.parse(strFromU8(entries["manifest.json"]));
      const project = JSON.parse(strFromU8(entries["project/project.json"]));
      const prefabs = JSON.parse(strFromU8(entries["prefabs/definitions.json"]));
      const decoded = await decodeCugc(bytes);
      const restored = await restoreProjectFromCugcAsync(decoded);
      return {
        sha256: await digest(bytes),
        encrypted: opened.encrypted,
        schema: manifest.schemaVersion,
        projectSchema: project.schemaVersion,
        metadataSchema: project.project.cugcSchemaVersion,
        prefabSchema: prefabs.schemaVersion,
        chunkVersions: manifest.entries.filter((entry) => entry.kind === "actors")
          .map((entry) => new DataView(entries[entry.path].buffer,
            entries[entry.path].byteOffset, entries[entry.path].byteLength).getUint16(8, true)),
        nativeDescriptor: manifest.nativeBase,
        nativeSha256: await digest(entries["native/base.data"]),
        projectId: manifest.projectId,
        commitId: manifest.commitId,
        persistedRevision: manifest.persistedRevision,
        actors: restored.snapshot?.actors.map((actor) => ({
          itemId: actor.itemId, color: actor.color, params: actor.params, transform: actor.transform,
        })),
        plans: restored.editPlanChain,
      };
    }, { rootName: ROOT_NAME, name: fileName });
    const assertColor = (actual, stage, expected = LINEAR_RGB) => check(
      actual?.length === 3 && actual.every((value, axis) => value === expected[axis]),
      `${stage} changed the RGB8 -> float32 conversion: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`,
    );

    await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
    await page.getByRole("menuitem", { name: "打开项目", exact: true }).click();
    await page.waitForSelector(".map-dialog", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.waitForSelector(`.map-dialog .source-table >> text=${ROOT_NAME}`, { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    await page.waitForSelector(".map-dialog", { state: "detached", timeout: 15_000 });
    await row(ROOT_NAME).click({ button: "right" });
    await page.locator('.tree-menu .tree-menu-item:has-text("新建项目")').click();
    await page.waitForSelector(".create-project-dialog", { timeout: 15_000 });
    await page.locator('.create-project-dialog .primary-command:text-is("下一步：地图参数")').click();
    await page.fill('.create-project-dialog input[type="text"]', PROJECT_NAME);
    await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
    await page.waitForSelector(".create-project-dialog", { state: "detached", timeout: NAVIGATION_MS });
    await waitForTab(PROJECT_NAME);
    await ready();
    await ensureEditing();
    console.log("legacy project: created isolated source project");

    await page.locator('.top-toolbar .tool-button[aria-label^="放置"]').click();
    const paintable = page.locator(
      '.item-palette .palette-row:has(.palette-row-flag[aria-label="可涂装"])'
      + ':not(:has(.palette-row-flag[aria-label="套件：需要放置两次"]))',
    ).first();
    await paintable.waitFor({ timeout: 30_000 });
    await paintable.click();
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error("source scene canvas has no bounds");
    let planePoint = null;
    for (let fy = 0.32; fy <= 0.82 && !planePoint; fy += 0.06) {
      for (let fx = 0.28; fx <= 0.82 && !planePoint; fx += 0.06) {
        const point = { x: bounds.x + bounds.width * fx, y: bounds.y + bounds.height * fy };
        await page.mouse.move(point.x, point.y);
        await page.waitForTimeout(70);
        const text = await statusText();
        if (text.includes("面（") && cellIn(text)) planePoint = point;
      }
    }
    if (!planePoint) throw new Error("no build-plane cell was reachable");
    await page.mouse.click(planePoint.x, planePoint.y);
    await page.waitForFunction(
      () => document.querySelector('.editor-counts div:has(dt) dd')?.textContent?.trim() === "1",
      undefined,
      { timeout: 15_000 },
    );
    await page.locator('.top-toolbar .tool-button[aria-label^="选择"]').click();
    const sourceHit = await findActor();
    await page.mouse.click(sourceHit.point.x, sourceHit.point.y);
    await page.mouse.click(sourceHit.point.x, sourceHit.point.y, { button: "right" });
    await editMenu.waitFor({ state: "visible", timeout: 10_000 });
    for (let axis = 0; axis < 3; axis += 1) {
      const input = editMenu.getByRole("textbox", { name: `线性 ${["R", "G", "B"][axis]}`, exact: true });
      await input.fill(String(LINEAR_RGB[axis]));
      await input.press("Enter");
    }
    await page.keyboard.press("Escape");
    await editMenu.waitFor({ state: "hidden", timeout: 5_000 });
    await page.keyboard.press("Control+s");
    await waitForClean(PROJECT_NAME);
    const original = await inspectFile(PROJECT_FILE);
    check(original.schema === "2.0.0" && original.chunkVersions.every((value) => value === 2),
      "the source UI did not save a V2 project");
    check(original.actors?.length === 1, `source project has an unexpected actor count: ${original.actors?.length}`);
    assertColor(original.actors[0].color, "source save");
    await page.locator(".map-tab.is-active .map-tab-close").click();
    await page.waitForSelector(".map-tab", { state: "detached", timeout: 30_000 });

    await page.evaluate(async ({ rootName, sourceName, legacyName, plainName }) => {
      const { downgradeCugcV2ForTest } = await import("/src/tests/fixtures/legacyProject.ts");
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName);
      const source = await (await root.getFileHandle(sourceName)).getFile();
      const legacy = await downgradeCugcV2ForTest(new Uint8Array(await source.arrayBuffer()));
      for (const fileName of [legacyName, plainName]) {
        const handle = await root.getFileHandle(fileName, { create: true });
        const stream = await handle.createWritable();
        await stream.write(legacy);
        await stream.close();
      }
    }, { rootName: ROOT_NAME, sourceName: PROJECT_FILE, legacyName: LEGACY_FILE, plainName: PLAIN_LEGACY_FILE });
    const legacy = await inspectFile(LEGACY_FILE);
    check(legacy.encrypted && legacy.schema === "1.0.0"
      && legacy.projectSchema === "1.0.0" && legacy.metadataSchema === "1.0.0"
      && legacy.prefabSchema === 1 && legacy.chunkVersions.every((value) => value === 1),
    `fixture is not the actual encrypted V1 grammar: ${JSON.stringify(legacy)}`);
    check(legacy.nativeSha256 === original.nativeSha256
      && JSON.stringify(legacy.nativeDescriptor) === JSON.stringify(original.nativeDescriptor),
    "constructing the V1 fixture changed the NativeBaseline");
    check(JSON.stringify(legacy.actors) === JSON.stringify(original.actors),
      "constructing the V1 fixture changed non-color Actor state");
    await openLegacy(PLAIN_LEGACY_FILE, PLAIN_LEGACY_NAME);
    await page.getByText(UPGRADE_NOTE, { exact: true }).waitFor({ timeout: 15_000 });
    await page.waitForSelector(".map-tab.is-active.is-dirty", { timeout: 15_000 });
    check((await inspectFile(PLAIN_LEGACY_FILE)).sha256 === legacy.sha256,
      "ordinary V1 import rewrote the file before Save");
    const plainUiColor = await readSelectedColor();
    assertColor(plainUiColor, "ordinary V1 import UI");
    check((await inspectFile(PLAIN_LEGACY_FILE)).sha256 === legacy.sha256,
      "ordinary V1 inspection rewrote the file before Save");
    await page.keyboard.press("Control+s");
    await waitForClean(PLAIN_LEGACY_NAME);
    const plainUpgraded = await inspectFile(PLAIN_LEGACY_FILE);
    check(plainUpgraded.schema === "2.0.0" && plainUpgraded.chunkVersions.every((version) => version === 2),
      "ordinary V1 import did not save as V2");
    assertColor(plainUpgraded.actors?.[0]?.color, "ordinary V1 upgrade save");
    check(plainUpgraded.nativeSha256 === original.nativeSha256,
      "ordinary V1 upgrade rewrote the NativeBaseline");
    await page.locator(".map-tab.is-active .map-tab-close").click();
    await page.waitForSelector(".map-tab", { state: "detached", timeout: 30_000 });
    console.log("legacy project: ordinary V1 import stayed dirty until Ctrl+S wrote V2");

    const pendingMain = await page.evaluate(async ({ rootName, fileName }) => {
      const { listRoots, listDirectory } = await import("/src/fs/mapRoots.ts");
      const { existingCugcSaveTarget } = await import("/src/project/browserSaveTarget.ts");
      const { fingerprintSaveTarget } = await import("/src/project/saveCoordinator.ts");
      const { verifyCugcCandidate } = await import("/src/project/cugc.ts");
      const { PendingSaveJournal } = await import("/src/project/pendingSaveJournal.ts");
      const root = (await listRoots()).roots.find((entry) => entry.name === rootName);
      const source = (await listDirectory(root.directoryId)).sources.find((entry) => entry.name === fileName);
      const target = existingCugcSaveTarget(source.sourceId);
      const fingerprint = await fingerprintSaveTarget(target, verifyCugcCandidate);
      const record = {
        kind: "main",
        targetIdentity: target.identity,
        projectId: fingerprint.projectId,
        persistedRevision: fingerprint.persistedRevision,
        commitId: fingerprint.commitId,
        candidateByteLength: fingerprint.byteLength,
        candidateSha256: fingerprint.sha256,
        previousFingerprint: fingerprint,
      };
      const journal = new PendingSaveJournal(localStorage);
      journal.write(record);
      if (!journal.read(record.projectId, record.targetIdentity)) throw new Error("main journal fixture did not persist");
      return { fingerprint, record, storageKey: journal.storageKey };
    }, { rootName: ROOT_NAME, fileName: LEGACY_FILE });
    check(pendingMain.fingerprint.sha256 === legacy.sha256, "the pending journal does not describe the exact legacy file");
    console.log("legacy project: encrypted schema 1 / RGB8 chunk 1 fixture is on OPFS");

    await openLegacy();
    await page.getByText(UPGRADE_NOTE, { exact: true }).waitFor({ timeout: 15_000 });
    check(await page.locator(".error-state").count() === 0, "opening a valid legacy project displayed a schema error");
    await page.waitForFunction(({ storageKey, projectId, targetIdentity }) => {
      const raw = localStorage.getItem(storageKey);
      if (raw === null) return true;
      return !JSON.parse(raw).records.some((record) =>
        record.projectId === projectId && record.targetIdentity === targetIdentity);
    }, {
      storageKey: pendingMain.storageKey,
      projectId: pendingMain.record.projectId,
      targetIdentity: pendingMain.record.targetIdentity,
    }, { timeout: 30_000 });
    await page.waitForSelector(".map-tab.is-active.is-dirty", { timeout: 15_000 });
    const opened = await inspectFile(LEGACY_FILE);
    check(opened.sha256 === legacy.sha256, "opening the legacy project silently rewrote its source file");
    const migratedUiColor = await readSelectedColor();
    assertColor(migratedUiColor, "migrated UI");
    check((await inspectFile(LEGACY_FILE)).sha256 === legacy.sha256,
      "inspecting the migrated UI changed its source before Save");
    writeFileSync(resolve(SHOTS, "legacy-project-upgraded-unsaved.png"), await page.screenshot());

    // Selection and inspection did not author content. Migration alone must
    // enable an ordinary save to the same mounted file.
    await page.keyboard.press("Control+s");
    await waitForClean(LEGACY_NAME);
    const upgraded = await inspectFile(LEGACY_FILE);
    check(upgraded.sha256 !== legacy.sha256, "Ctrl+S did not write the format upgrade");
    check(upgraded.encrypted && upgraded.schema === "2.0.0"
      && upgraded.projectSchema === "2.0.0" && upgraded.metadataSchema === "2.0.0"
      && upgraded.prefabSchema === 2 && upgraded.chunkVersions.every((value) => value === 2),
    "Ctrl+S did not replace every legacy format axis with V2");
    assertColor(upgraded.actors?.[0]?.color, "upgraded file");
    check(upgraded.nativeSha256 === original.nativeSha256
      && JSON.stringify(upgraded.nativeDescriptor) === JSON.stringify(original.nativeDescriptor),
    "saving the upgrade changed the opaque NativeBaseline");
    check(JSON.stringify(upgraded.actors) === JSON.stringify(original.actors),
      "saving the upgrade changed Actor parameters or transforms");
    check((await inspectFile(PROJECT_FILE)).sha256 === original.sha256,
      "saving the legacy file changed the independently created V2 source");
    await page.locator(".map-tab.is-active .map-tab-close").click();
    await page.waitForSelector(".map-tab", { state: "detached", timeout: 30_000 });

    await openLegacy();
    check(await page.getByText(UPGRADE_NOTE, { exact: true }).count() === 0,
      "reopening the saved V2 project offered a second migration");
    await waitForClean(LEGACY_NAME);
    const reopenedUiColor = await readSelectedColor();
    assertColor(reopenedUiColor, "V2 reopen UI");
    const reopened = await inspectFile(LEGACY_FILE);
    check(reopened.sha256 === upgraded.sha256, "reopening the saved V2 project rewrote its bytes");
    assertColor(reopened.actors?.[0]?.color, "V2 reopen file");
    check(JSON.stringify(reopened.plans) === JSON.stringify(upgraded.plans),
      "V2 reopen reapplied RGB8 normalization to the saved EditPlan");
    writeFileSync(resolve(SHOTS, "legacy-project-reopened.png"), await page.screenshot());
    await page.locator(".map-tab.is-active .map-tab-close").click();
    await page.waitForSelector(".map-tab", { state: "detached", timeout: 30_000 });
    console.log("legacy project: pending main journal reconciled without acknowledging the format upgrade");

    const recovery = await page.evaluate(async ({ rootName, sourceName, mainName, color }) => {
      const { downgradeCugcV2ForTest } = await import("/src/tests/fixtures/legacyProject.ts");
      const { decodeCugc, verifyCugcCandidate } = await import("/src/project/cugc.ts");
      const { restoreProjectFromCugcAsync, encodeCugcProject } = await import("/src/project/projectPersistence.ts");
      const { ProjectModel } = await import("/src/project/model.ts");
      const { listRoots, listDirectory } = await import("/src/fs/mapRoots.ts");
      const { existingCugcSaveTarget } = await import("/src/project/browserSaveTarget.ts");
      const { createOpfsRecoverySaveTarget } = await import("/src/project/opfsRecoveryTarget.ts");
      const { fingerprintSaveTarget } = await import("/src/project/saveCoordinator.ts");
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName);
      const currentBytes = new Uint8Array(
        await (await (await root.getFileHandle(sourceName)).getFile()).arrayBuffer(),
      );
      const mainBytes = await downgradeCugcV2ForTest(currentBytes);
      const mainHandle = await root.getFileHandle(mainName, { create: true });
      const mainStream = await mainHandle.createWritable();
      await mainStream.write(mainBytes);
      await mainStream.close();

      const decoded = await decodeCugc(currentBytes);
      const restored = await restoreProjectFromCugcAsync(decoded);
      if (restored.access !== "editable" || restored.snapshot.actors.length !== 1) {
        throw new Error("Recovery fixture requires the single-Actor source project");
      }
      const revision = decoded.manifest.persistedRevision + 1;
      const snapshot = structuredClone(restored.snapshot);
      snapshot.project.currentRevision = revision;
      snapshot.actors[0].color = color;
      const plans = structuredClone(restored.editPlanChain);
      let recolored = 0;
      for (const plan of plans) {
        for (const actor of plan.added ?? []) {
          if (actor.itemId !== snapshot.actors[0].itemId) continue;
          actor.color = color;
          recolored += 1;
        }
      }
      if (recolored !== 1) throw new Error(`Recovery fixture expected one added Actor, found ${recolored}`);
      const currentRecovery = await encodeCugcProject(
        ProjectModel.fromSnapshot(snapshot), plans, restored.nativeBaseline, {
          commitId: crypto.randomUUID(),
          createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "legacy-browser-recovery" },
          persistedRevision: revision,
          optionalEntries: restored.raw.optionalEntries,
        },
      );
      const recoveryBytes = await downgradeCugcV2ForTest(currentRecovery);
      const mounted = (await listRoots()).roots.find((entry) => entry.name === rootName);
      const source = (await listDirectory(mounted.directoryId)).sources.find((entry) => entry.name === mainName);
      const mainTarget = existingCugcSaveTarget(source.sourceId);
      const recoveryTarget = await createOpfsRecoverySaveTarget(decoded.manifest.projectId, mainTarget.identity);
      if (!recoveryTarget) throw new Error("Recovery OPFS slot was unavailable");
      await recoveryTarget.write(recoveryBytes);
      return {
        main: await fingerprintSaveTarget(mainTarget, verifyCugcCandidate),
        candidate: await fingerprintSaveTarget(recoveryTarget, verifyCugcCandidate),
      };
    }, { rootName: ROOT_NAME, sourceName: PROJECT_FILE, mainName: RECOVERY_MAIN_FILE, color: RECOVERY_RGB });
    check(recovery.candidate.persistedRevision === recovery.main.persistedRevision + 1,
      "the Recovery fixture is not exactly one revision newer");
    const beforeRecovery = await inspectFile(RECOVERY_MAIN_FILE);
    check(beforeRecovery.schema === "1.0.0" && beforeRecovery.sha256 === recovery.main.sha256,
      "the Recovery test main file is not the untouched V1 fixture");
    await openLegacy(RECOVERY_MAIN_FILE, RECOVERY_MAIN_NAME, false);
    const recoveryDialog = page.getByRole("alertdialog", { name: "发现较新的自动恢复快照", exact: true });
    await recoveryDialog.waitFor({ timeout: 30_000 });
    check((await inspectFile(RECOVERY_MAIN_FILE)).sha256 === recovery.main.sha256,
      "offering Recovery modified the old main file");
    await recoveryDialog.getByRole("button", { name: "恢复本地修改", exact: true }).click();
    await recoveryDialog.waitFor({ state: "detached", timeout: NAVIGATION_MS });
    await page.getByText(
      `已恢复 Recovery r${recovery.candidate.persistedRevision}；请手动保存主项目。`,
      { exact: true },
    ).waitFor({ timeout: NAVIGATION_MS });
    await ready();
    await ensureEditing();
    await page.waitForSelector(".map-tab.is-active.is-dirty", { timeout: 15_000 });
    const recoveredUiColor = await readSelectedColor();
    assertColor(recoveredUiColor, "accepted Recovery UI", RECOVERY_RGB);
    check((await inspectFile(RECOVERY_MAIN_FILE)).sha256 === recovery.main.sha256,
      "accepting Recovery silently replaced the main file before Save");
    writeFileSync(resolve(SHOTS, "legacy-project-recovery-unsaved.png"), await page.screenshot());
    await page.keyboard.press("Control+s");
    await page.waitForSelector(".map-tab.is-active:not(.is-dirty)", { timeout: NAVIGATION_MS });
    const savedRecovery = await inspectFile(RECOVERY_MAIN_FILE);
    check(savedRecovery.schema === "2.0.0" && savedRecovery.chunkVersions.every((version) => version === 2),
      "saving accepted legacy Recovery did not write V2");
    assertColor(savedRecovery.actors?.[0]?.color, "accepted Recovery save", RECOVERY_RGB);
    check(savedRecovery.nativeSha256 === original.nativeSha256,
      "saving accepted Recovery changed the opaque NativeBaseline");
    check((await inspectFile(PROJECT_FILE)).sha256 === original.sha256,
      "saving accepted Recovery changed the independent source project");
    check(errors.length === 0, errors.join("\n"));
    writeFileSync(resolve(SHOTS, "legacy-project-report.json"), JSON.stringify({
      rgb8: RGB8, expectedLinearRgb: LINEAR_RGB, migratedUiColor, reopenedUiColor,
      source: original, legacy, pendingMain, opened, upgraded, reopened,
      plainUpgrade: { uiColor: plainUiColor, saved: plainUpgraded },
      recovery: { ...recovery, recoveredUiColor, saved: savedRecovery },
    }, null, 2));
    console.log(`legacy project: V1 and its main journal upgraded; RGB=${reopenedUiColor.join(",")} survived V2 reopen; newer legacy Recovery accepted and saved`);
  } catch (error) {
    for (const message of errors) console.error(message);
    if (page && !page.isClosed()) {
      await page.screenshot({ path: resolve(SHOTS, "legacy-project-failure.png") }).catch(() => {});
      writeFileSync(resolve(SHOTS, "legacy-project-failure.txt"), await page.locator("body").innerText().catch(() => ""));
    }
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
