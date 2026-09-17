/**
 * Import an unedited native map, save its first CUGC, and reopen it.
 * All writes belong to an isolated browser profile's OPFS or downloads.
 *
 * E2E_PORT=5173 node e2e/native-import.mjs
 * NATIVE_IMPORT_MAP may point to a real .data fixture, which is only read.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = "Native_Import_E2E";
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5194);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TIMEOUT = 60_000;

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(ORIGIN, { method: "HEAD" })).status < 500) return true;
    } catch {
      // The development server is still starting.
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

async function openFileMenu(page) {
  await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
}

async function waitForReady(page) {
  await page.waitForFunction(
    () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
    undefined,
    { timeout: TIMEOUT },
  );
}

async function downloadBytes(download) {
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function inspectProject(page, bytes) {
  return page.evaluate(async (base64) => {
    const { decodeCugc } = await import("/src/project/cugc.ts");
    const { restoreProjectFromCugc } = await import("/src/project/projectPersistence.ts");
    const { compileMapFile } = await import("/src/data/compileInWorker.ts");
    const { OpaqueNativeBaseline, validateNativeBaseline } = await import("/src/project/nativeBaseline.ts");
    const decoded = await decodeCugc(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
    const restored = restoreProjectFromCugc(decoded);
    const baseline = restored.nativeBaseline;
    const facts = await validateNativeBaseline(new OpaqueNativeBaseline(baseline.descriptor, baseline.copyBytes()), {
      parser: async (source) => {
        const { loadedScene: { manifest }, importedMap } = await compileMapFile(source.buffer, "baseline");
        return {
          dataFileVersion: manifest.fileVersion,
          gameMode: manifest.gameMode,
          mapSize: manifest.mapSize,
          actorCount: manifest.actorCount,
          sourceAnchorDigest: importedMap.sourceSha256,
        };
      },
      projectSettings: restored.snapshot.project.projectSettings,
    });
    return {
      access: restored.access,
      baselineHash: baseline.descriptor.sha256,
      facts,
      actorCount: restored.snapshot.actors.length,
      gameMode: restored.snapshot.project.projectSettings.gameMode,
    };
  }, bytes.toString("base64"));
}

async function main() {
  let server = null;
  let browser = null;
  mkdirSync(SHOTS, { recursive: true });
  try {
    if (!(await waitForServer(1_000))) {
      server = spawn(process.execPath, [
        resolve(HERE, "../node_modules/vite/bin/vite.js"),
        "--host", "127.0.0.1", "--port", String(PORT), "--strictPort",
      ], { cwd: resolve(HERE, ".."), stdio: "ignore" });
      assert(await waitForServer(TIMEOUT), `No server at ${ORIGIN}`);
    }
    browser = await chromium.launch({ args: ["--use-angle=d3d11"] });
    const errors = [];
    const observe = (page) => {
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("dialog", (dialog) => {
        errors.push(`Unexpected native dialog: ${dialog.message()}`);
        void dialog.dismiss();
      });
    };
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    observe(page);
    await page.addInitScript((rootName) => {
      FileSystemHandle.prototype.queryPermission = async () => "granted";
      FileSystemHandle.prototype.requestPermission = async () => "granted";
      window.showDirectoryPicker = async () => (await navigator.storage.getDirectory())
        .getDirectoryHandle(rootName, { create: true });
      window.showSaveFilePicker = undefined;
    }, ROOT);
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: TIMEOUT });
    const name = process.env.NATIVE_IMPORT_MAP ? basename(process.env.NATIVE_IMPORT_MAP) : "tower-native.data";
    const projectName = name.replace(/\.data$/i, ".cugc");
    const native = process.env.NATIVE_IMPORT_MAP
      ? readFileSync(process.env.NATIVE_IMPORT_MAP)
      : Buffer.from(await page.evaluate(async () => {
          const { buildMapFromActors } = await import("/src/data/compileInWorker.ts");
          const built = await buildMapFromActors([{
            itemId: 1,
            actorId: 1,
            transform: { mode: 1, cell: [1, 2, 0], rotationIndex: 0 },
            color: [255, 128, 64],
          }], { gameMode: 21, mapSize: 2, mapName: "UGCMap", skyLevelNameIndex: 0, groundNameIndex: 0 });
          return [...built.bytes];
        }));
    const nativeHash = createHash("sha256").update(native).digest("hex");
    const expected = await page.evaluate(async ({ rootName, name, base64 }) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName, { create: true });
      const writable = await (await root.getFileHandle(name, { create: true })).createWritable();
      await writable.write(bytes);
      await writable.close();
      const { compileMapFile } = await import("/src/data/compileInWorker.ts");
      const { loadedScene: { manifest } } = await compileMapFile(bytes.buffer, name);
      return { actorCount: manifest.actorCount, gameMode: manifest.gameMode, fileVersion: manifest.fileVersion };
    }, { rootName: ROOT, name, base64: native.toString("base64") });
    const verifyProject = async (bytes, sourcePage = page) => {
      const project = await inspectProject(sourcePage, bytes);
      assert.equal(project.access, "editable");
      assert.equal(project.baselineHash, nativeHash, "NativeBaseline changed during conversion");
      assert.equal(project.actorCount, expected.actorCount);
      assert.equal(project.gameMode, expected.gameMode);
      assert.equal(project.facts.dataFileVersion, expected.fileVersion);
    };
    await openFileMenu(page);
    await page.getByRole("menuitem", { name: "打开项目", exact: true }).click();
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.locator(".map-dialog .source-table strong").getByText(ROOT, { exact: true }).waitFor();
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    const row = (fileName) => page.locator(".workspace-tree .tree-row")
      .filter({ has: page.locator(".tree-label", { hasText: fileName }) });
    await row(name).dblclick();
    await waitForReady(page);
    assert.match(await page.locator(".status-project").innerText(), /Dirty|Recovery/);
    assert(await page.locator('.tool-button[aria-label^="编辑模式"]').isEnabled());
    await openFileMenu(page);
    const save = page.getByRole("menuitem", { name: /^保存 \.cugc 项目/ });
    const copy = page.getByRole("menuitem", { name: "另存 .cugc 项目副本", exact: true });
    await page.screenshot({ path: resolve(SHOTS, "native-first-save.png") });
    assert(await save.isEnabled(), "First save is disabled before making any edits");
    assert(await copy.isEnabled(), "First save-copy is disabled before making any edits");

    const copyDownload = page.waitForEvent("download");
    await copy.click();
    const downloadedCopy = await copyDownload;
    assert.equal(downloadedCopy.suggestedFilename(), projectName);
    await verifyProject(await downloadBytes(downloadedCopy));
    assert.match(await page.locator(".status-project").innerText(), /Dirty|Recovery/);
    await page.waitForFunction(() => {
      const button = document.querySelector('.file-menu-item[title^="保存 .cugc 项目"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    });
    await openFileMenu(page);
    await save.click();
    await page.waitForFunction(
      () => document.querySelector(".status-project")?.textContent?.includes("Clean"),
      undefined,
      { timeout: TIMEOUT },
    );
    const files = await page.evaluate(async ({ rootName, name, projectName }) => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName);
      const read = async (fileName) => [...new Uint8Array(await (await (await root.getFileHandle(fileName)).getFile()).arrayBuffer())];
      return { native: await read(name), project: await read(projectName) };
    }, { rootName: ROOT, name, projectName });
    assert.deepEqual(Buffer.from(files.native), native, "Saving overwrote the original .data");
    await verifyProject(Buffer.from(files.project));
    await page.locator(".map-tab.is-active .map-tab-close").click();
    await page.locator(".map-tab.is-active").waitFor({ state: "detached" });
    await row(projectName).dblclick();
    await waitForReady(page);
    assert.match(await page.locator(".status-project").innerText(), /Clean/);
    assert(await page.locator('.tool-button[aria-label^="编辑模式"]').isEnabled());
    await page.screenshot({ path: resolve(SHOTS, "native-first-save-reopened.png") });

    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    observe(mobile);
    await mobile.addInitScript(() => {
      window.showDirectoryPicker = undefined;
      window.showSaveFilePicker = undefined;
    });
    await mobile.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: TIMEOUT });
    await openFileMenu(mobile);
    await mobile.getByRole("menuitem", { name: "打开项目", exact: true }).click();
    await mobile.locator('.mobile-map-file-picker input').setInputFiles({
      name, mimeType: "application/octet-stream", buffer: native,
    });
    await waitForReady(mobile);
    await openFileMenu(mobile);
    const mobileSave = mobile.getByRole("menuitem", { name: /^另存或下载 \.cugc 项目副本/ });
    assert(await mobileSave.isEnabled(), "File-picker import cannot be saved before making edits");
    await mobile.screenshot({ path: resolve(SHOTS, "native-first-save-mobile.png") });
    const mobileDownload = mobile.waitForEvent("download");
    await mobileSave.click();
    const downloadedMobile = await mobileDownload;
    assert.equal(downloadedMobile.suggestedFilename(), projectName);
    await verifyProject(await downloadBytes(downloadedMobile), mobile);
    assert.match(await mobile.locator(".status-project").innerText(), /Dirty|Recovery/);
    assert.deepEqual(errors, []);
    console.log(`native import: ${name}, V${expected.fileVersion}, mode ${expected.gameMode}, ${expected.actorCount} actors; first save/copy/reopen and picker download passed`);
  } finally {
    await browser?.close();
    if (server?.pid) {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(server.pid), "/t", "/f"], { stdio: "ignore" });
      else server.kill();
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
