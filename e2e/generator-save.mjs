/**
 * Drive the real app through generator export and export-only preview.
 *
 * Project Save owns `.cugc`; generator output is a standalone game `.data`.
 * Exporting must preserve the open project and its bytes. Previewing writes
 * nothing, detaches the project target, and stays exportable without allowing
 * Ctrl+S to overwrite the earlier project.
 *
 *   node e2e/generator-save.mjs                    # spawns its own dev server
 *   E2E_PORT=5173 node e2e/generator-save.mjs      # reuses a warm one
 *
 * Only the native pickers are stubbed. They return genuine origin-private
 * File System Access handles, so app writes and readback use real files.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5187);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
const PROJECT_NAME = "画布";
/** A picture this wide is 32 x 32 blocks: big enough to move the file, quick to solve. */
const IMAGE_PIXELS = 32;

const SEED = () => {
  const handlePrototype = FileSystemHandle.prototype;
  if (!handlePrototype.queryPermission) {
    handlePrototype.queryPermission = async () => "granted";
    handlePrototype.requestPermission = async () => "granted";
  }
  window.showDirectoryPicker = async () => {
    const opfs = await navigator.storage.getDirectory();
    return opfs.getDirectoryHandle("Gen_Maps", { create: true });
  };
  window.__generatorExportRequests = [];
  window.showSaveFilePicker = async (options) => {
    const suggestedName = options?.suggestedName ?? "";
    if (!/\.data$/i.test(suggestedName)) {
      throw new Error(`generator opened a non-game export picker: ${suggestedName}`);
    }
    const requests = window.__generatorExportRequests;
    const selectedName = suggestedName.replace(/\.data$/i, `_export-${requests.length + 1}.data`);
    requests.push({ suggestedName, selectedName, types: options.types });
    const opfs = await navigator.storage.getDirectory();
    const maps = await opfs.getDirectoryHandle("Gen_Maps", { create: true });
    return maps.getFileHandle(selectedName, { create: true });
  };
};

/** Every real file in the mounted folder, including a byte-identity digest. */
const READ_FOLDER = async () => {
  const opfs = await navigator.storage.getDirectory();
  const maps = await opfs.getDirectoryHandle("Gen_Maps");
  const found = [];
  for await (const [name, handle] of maps.entries()) {
    if (handle.kind !== "file") continue;
    const file = await handle.getFile();
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    found.push({ name, size: file.size, sha256 });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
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

  const browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined });
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  let page;
  try {
    page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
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
    const dialog = page.locator('.tool-dialog[aria-label="图片转地图画"]');
    const command = (label) => dialog.locator(`.dialog-footer button:text-is("${label}")`);
    const files = () => page.evaluate(READ_FOLDER);
    const exportRequests = () => page.evaluate(() => window.__generatorExportRequests);
    const shoot = async (name) => writeFileSync(resolve(SHOTS, `${name}.png`), await page.screenshot());
    const ready = () => page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    const assertProjectUnchanged = (listing, original, action) => {
      const project = listing.find((entry) => entry.name === original.name);
      check(project?.sha256 === original.sha256, `${action} changed the project bytes`);
      check(listing.filter((entry) => /\.cugc$/i.test(entry.name)).length === 1, `${action} created another project file`);
    };
    const inspectExport = async (name) => page.evaluate(async (fileName) => {
      const { compileMapFile } = await import("/src/data/compileInWorker.ts");
      const { readActorHeader, readActorRecord } = await import("/src/data/ActorRecordReader.ts");
      const opfs = await navigator.storage.getDirectory();
      const directory = await opfs.getDirectoryHandle("Gen_Maps");
      const file = await (await directory.getFileHandle(fileName)).getFile();
      const compiled = await compileMapFile(await file.arrayBuffer(), fileName);
      const { count } = readActorHeader(compiled.loadedScene.actors);
      let dyed = 0;
      let maximum = -Infinity;
      for (let index = 0; index < count; index += 1) {
        const actor = readActorRecord(compiled.loadedScene.actors, index);
        if (!actor.hasColor) continue;
        dyed += 1;
        maximum = Math.max(maximum, ...actor.color);
      }
      return { count, dyed, maximum };
    }, name);
    /**
     * Open the picture tool on an image, without a file dialog.
     *
     * The input is a real `<input type=file>`, so a File built in the page
     * reaches React's onChange exactly as a picked one would. The activity
     * button is a toggle, so it is only pressed when the column is showing
     * something else -- pressing it on the open panel folds it away.
     */
    const openImageTool = async (fill) => {
      if (await page.locator('.workspace-panel[aria-label="工具"]').count() === 0) {
        await page.locator('.activity-bar .activity-button[aria-label$="工具"]').click();
      }
      await page.locator('.tool-card-button:has-text("图片转地图画")').click();
      await dialog.waitFor({ timeout: 30_000 });
      await page.evaluate(async ({ size, colour }) => {
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext("2d");
        if (colour) {
          context.fillStyle = colour;
          context.fillRect(0, 0, size, size);
        } else {
          for (let y = 0; y < size; y += 1) {
            for (let x = 0; x < size; x += 1) {
              context.fillStyle = `rgb(${(x * 255 / size) | 0}, ${(y * 255 / size) | 0}, 128)`;
              context.fillRect(x, y, 1, 1);
            }
          }
        }
        const blob = await new Promise((done) => canvas.toBlob(done, "image/png"));
        const transfer = new DataTransfer();
        transfer.items.add(new File([blob], "generated.png", { type: "image/png" }));
        const input = document.querySelector('.tool-dialog input[type="file"][accept="image/*"]');
        input.files = transfer.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, { size: IMAGE_PIXELS, colour: fill ?? null });
      await dialog.locator(".tool-stats").waitFor({ timeout: 30_000 });
      await dialog.getByLabel("画布尺寸（方块）", { exact: true }).fill(String(IMAGE_PIXELS));
      await page.waitForFunction((blocks) => {
        const stats = document.querySelector('.tool-dialog[aria-label="图片转地图画"] .tool-stats');
        const count = Array.from(stats?.querySelectorAll("div") ?? [])
          .find((entry) => entry.querySelector("dt")?.textContent === "方块数");
        return Number(count?.querySelector("dd")?.textContent?.replaceAll(",", "")) === blocks;
      }, IMAGE_PIXELS * IMAGE_PIXELS, { timeout: 30_000 });
    };

    // 1. Mount the seeded folder, and make a real map to append to. A map the
    //    app wrote itself is the only kind this can start from: the append
    //    splices into a file the compiler has to have read first.
    await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
    await page.getByRole("menuitem", { name: "打开项目", exact: true }).click();
    await page.waitForSelector(".map-dialog", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.waitForSelector(".map-dialog .source-table >> text=Gen_Maps", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    await page.waitForSelector(".map-dialog", { state: "detached", timeout: 15_000 });

    await row("Gen_Maps").click({ button: "right" });
    await page.waitForSelector(".tree-menu", { timeout: 15_000 });
    await page.locator('.tree-menu .tree-menu-item:has-text("新建项目")').click();
    await page.waitForSelector(".create-project-dialog", { timeout: 15_000 });
    await page.locator('.create-project-dialog .primary-command:text-is("下一步：地图参数")').click();
    await page.fill('.create-project-dialog input[type="text"]', PROJECT_NAME);
    await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
    await page.waitForSelector(".create-project-dialog", { state: "detached", timeout: NAVIGATION_MS });
    await page.waitForSelector(`.map-tab.is-active:has(.map-tab-name:text-is("${PROJECT_NAME}"))`, { timeout: NAVIGATION_MS });
    await ready();

    const seeded = await files();
    const original = seeded.find((entry) => entry.name === `${PROJECT_NAME}.cugc`);
    if (!original) throw new Error(`the new project is not on disk: ${JSON.stringify(seeded)}`);

    // Export an append without replacing either the project or its live scene.
    await openImageTool(null);
    await dialog.locator('select:has(option[value="append"])').selectOption("append");
    await command("导出 .data").waitFor({ timeout: 15_000 });
    check(await command("写回地图").count() === 0, "the generator still offers to overwrite a project with native bytes");
    check(await command("另存副本").count() === 0, "the generator still offers the obsolete native save-copy flow");
    const note = await dialog.locator(".tool-footer-note").innerText();
    check(note.includes("项目与来源文件不变"), `the export footer does not explain its target: ${note}`);
    await shoot("generator-append-buttons");
    await command("导出 .data").click();
    await dialog.waitFor({ state: "detached", timeout: NAVIGATION_MS });
    await ready();
    const afterExport = await files();
    assertProjectUnchanged(afterExport, original, "generator export");
    check(afterExport.length === seeded.length + 1, `generator export did not create one standalone file: ${JSON.stringify(afterExport)}`);
    const firstRequest = (await exportRequests())[0];
    if (!firstRequest) throw new Error("generator export never opened the game export picker");
    check(/^\d+_\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}_.+\.data$/.test(firstRequest.suggestedName),
      `the game export has an invalid suggested name: ${firstRequest.suggestedName}`);
    check(Object.values(firstRequest.types?.[0]?.accept ?? {}).some((extensions) => extensions.includes(".data")),
      "the generator picker does not accept .data");
    check(await page.locator(".map-tab.is-active .map-tab-name").innerText() === PROJECT_NAME, "export replaced the active project");
    check(await page.locator(".map-tab.is-dirty").count() === 0, "export dirtied the project it did not change");
    const direct = await inspectExport(firstRequest.selectedName);
    check(direct.count >= IMAGE_PIXELS * IMAGE_PIXELS, `the game export lost generated actors: ${JSON.stringify(direct)}`);
    check(direct.dyed >= IMAGE_PIXELS * IMAGE_PIXELS, `the game export lost native float dye: ${JSON.stringify(direct)}`);
    await shoot("generator-exported-data");

    // Preview is export-only: no disk write or inherited CUGC save target.
    await openImageTool("#c04030");
    await dialog.locator('select:has(option[value="append"])').selectOption("append");
    await command("生成并预览").click();
    await dialog.waitFor({ state: "detached", timeout: NAVIGATION_MS });
    await ready();
    const afterPreview = await files();
    check(JSON.stringify(afterPreview) === JSON.stringify(afterExport), "生成并预览 wrote or changed a file");
    check((await exportRequests()).length === 1, "生成并预览 opened a save picker");
    assertProjectUnchanged(afterPreview, original, "generator preview");
    await shoot("generator-preview-unsaved");

    const edit = page.locator('.top-toolbar .tool-button[aria-label^="编辑模式"]');
    if (!(await edit.getAttribute("class"))?.includes("is-active")) await edit.click();
    await page.keyboard.press("Control+s");
    await page.locator('.error-state:has-text("生成预览是仅导出会话")').waitFor({ timeout: 30_000 });
    check(JSON.stringify(await files()) === JSON.stringify(afterPreview), "Ctrl+S wrote an export-only preview into a project");
    check((await exportRequests()).length === 1, "Ctrl+S opened a project picker for an export-only preview");
    await page.getByRole("button", { name: "关闭错误", exact: true }).click();

    // The ordinary explicit export still serializes the preview's actors.
    await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
    await page.getByRole("menuitem", { name: "导出为 .data", exact: true }).click();
    await page.locator('.app-toast:has-text("已导出生成预览 .data")').waitFor({ timeout: NAVIGATION_MS });
    await ready();
    const finalFiles = await files();
    assertProjectUnchanged(finalFiles, original, "preview export");
    check(finalFiles.length === afterPreview.length + 1, `preview export did not create one standalone file: ${JSON.stringify(finalFiles)}`);
    const requests = await exportRequests();
    check(requests.length === 2, `expected two game export pickers, saw ${requests.length}`);
    const previewExport = requests[1] ? await inspectExport(requests[1].selectedName) : null;
    check(previewExport?.count >= IMAGE_PIXELS * IMAGE_PIXELS, `the preview export lost generated actors: ${JSON.stringify(previewExport)}`);
    check(previewExport?.dyed >= IMAGE_PIXELS * IMAGE_PIXELS, `the preview export lost native float dye: ${JSON.stringify(previewExport)}`);
    await shoot("generator-preview-exported");

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log(`generator exports: original CUGC unchanged; direct and preview .data read back ${direct.count}/${previewExport.count} actors; preview rejects Ctrl+S`);
  } catch (error) {
    for (const failure of failures) console.error(` - ${failure}`);
    if (page && !page.isClosed()) {
      writeFileSync(resolve(SHOTS, "generator-failure.png"), await page.screenshot());
      writeFileSync(resolve(SHOTS, "generator-failure.txt"), await page.locator("body").innerText());
    }
    throw error;
  } finally {
    await browser.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
