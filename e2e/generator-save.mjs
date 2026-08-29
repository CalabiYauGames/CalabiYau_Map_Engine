/**
 * Drive the real app through a generator's three ways of saving.
 *
 * The bug this covers was not in the writer -- `ugcWriter.test.ts` has always
 * proved that an append produces the map plus the blocks -- but in what the app
 * did with the bytes afterwards. 生成并保存 handed them to a save picker, so an
 * append never reached the map it was appended to; 生成并预览 dropped the map's
 * file identity, so 保存 was disabled, 自动保存 stayed asleep, and clicking any
 * other map threw the whole generated result away without a word. Every one of
 * those is a question about the app's state and the disk, which is why it is
 * answered here rather than in a unit test.
 *
 *   node e2e/generator-save.mjs                    # spawns its own dev server
 *   E2E_PORT=5173 node e2e/generator-save.mjs      # reuses a warm one
 *
 * The picker is the one thing stubbed, exactly as in map-directory.mjs: a real
 * folder cannot be chosen from a script, so `showDirectoryPicker` hands back an
 * origin-private directory, which is a genuine `FileSystemDirectoryHandle`.
 * `showSaveFilePicker` is left *unstubbed* on purpose -- the whole point is that
 * an append never needs it, and a run that opened one would hang, which is the
 * loudest possible way to fail.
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
  // Nothing in an append should reach this. If something does, it says so
  // rather than sitting there with a picker nobody can click.
  window.showSaveFilePicker = async () => {
    throw new Error("the save picker was opened during an append");
  };
};

/** Every `.data` in the mounted folder, by name, with its size. */
const READ_FOLDER = async () => {
  const opfs = await navigator.storage.getDirectory();
  const maps = await opfs.getDirectoryHandle("Gen_Maps");
  const found = [];
  for await (const [name, handle] of maps.entries()) {
    if (handle.kind !== "file") continue;
    found.push({ name, size: (await handle.getFile()).size });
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

  const browser = await chromium.launch();
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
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
    const toolbarSave = page.locator('.top-toolbar .tool-button[aria-label="保存修改 (Ctrl+S)"]');
    const files = () => page.evaluate(READ_FOLDER);
    const sizeOf = (listing, name) => listing.find((entry) => entry.name === name)?.size ?? 0;
    const shoot = async (name) => writeFileSync(resolve(SHOTS, `${name}.png`), await page.screenshot());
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
    };

    // 1. Mount the seeded folder, and make a real map to append to. A map the
    //    app wrote itself is the only kind this can start from: the append
    //    splices into a file the compiler has to have read first.
    await page.locator('.top-toolbar .tool-button[aria-label="地图目录"]').click();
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
    await page.fill('.create-project-dialog input[type="text"]', "画布");
    await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
    await page.waitForSelector(".create-project-dialog", { state: "detached", timeout: 30_000 });
    await page.waitForSelector(".workspace-entry", { timeout: 60_000 });

    const seeded = await files();
    const mapName = seeded.find((entry) => entry.name.includes("画布"))?.name;
    check(mapName !== undefined, `the new project is not on disk: ${seeded.map((entry) => entry.name).join(", ")}`);
    const blankSize = sizeOf(seeded, mapName);

    // 2. Open the picture tool on a gradient, and aim it at the open map. The
    //    footer must now offer both saves, and the panel must stop promising
    //    that the original file is left alone.
    await openImageTool(null);
    await dialog.locator('select:has(option[value="append"])').selectOption("append");
    await command("写回地图").waitFor({ timeout: 15_000 });
    check(await command("另存副本").count() === 1, "an append does not offer to save a copy beside the map");
    const note = await dialog.locator(".tool-footer-note").innerText();
    check(!note.includes("原文件不变"), `the footer still claims the original is untouched: ${note}`);
    await shoot("generator-append-buttons");

    // 4. 生成并预览 writes nothing -- and leaves something that can still be
    //    saved, which is the whole complaint: the tab is dirty and 保存 is live.
    await command("生成并预览").click();
    await dialog.waitFor({ state: "detached", timeout: 120_000 });
    const afterPreview = await files();
    check(sizeOf(afterPreview, mapName) === blankSize, "生成并预览 wrote to the map file");
    await page.waitForSelector(".map-tab.is-dirty", { timeout: 30_000 });
    check(await toolbarSave.isEnabled(), "保存 is disabled after a generated append, so the result cannot be saved at all");
    await shoot("generator-preview-unsaved");

    // 5. Ctrl+S is the ordinary save, and it has to land in the map's own file.
    await page.keyboard.press("Control+s");
    await page.waitForSelector(".map-tab.is-dirty", { state: "detached", timeout: 120_000 });
    const afterSave = await files();
    check(sizeOf(afterSave, mapName) > blankSize, `Ctrl+S did not grow the map file: ${blankSize} -> ${sizeOf(afterSave, mapName)}`);
    check(afterSave.length === afterPreview.length, `saving an append created a file of its own: ${afterSave.map((entry) => entry.name).join(", ")}`);
    const savedSize = sizeOf(afterSave, mapName);

    // 6. 写回地图: the same thing in one click, from the dialog.
    await openImageTool("#c04030");
    await dialog.locator('select:has(option[value="append"])').selectOption("append");
    // Somewhere else on the wall, so this one is added rather than replacing it.
    await dialog.locator('input[aria-label="起点 Z"]').fill("40");
    await command("写回地图").click();
    await dialog.waitFor({ state: "detached", timeout: 120_000 });
    const afterOverwrite = await files();
    check(sizeOf(afterOverwrite, mapName) > savedSize, `写回地图 did not grow the map file: ${savedSize} -> ${sizeOf(afterOverwrite, mapName)}`);
    check(afterOverwrite.length === afterSave.length, `写回地图 left a second file behind: ${afterOverwrite.map((entry) => entry.name).join(", ")}`);
    check(await page.locator(".map-tab.is-dirty").count() === 0, "the map is still marked unsaved after 写回地图");
    await shoot("generator-written-back");

    // 7. 另存副本: a new file beside it, opened in its place, with the original
    //    left exactly as it was.
    const beforeCopy = sizeOf(afterOverwrite, mapName);
    await openImageTool("#3060c0");
    await dialog.locator('select:has(option[value="append"])').selectOption("append");
    await dialog.locator('input[aria-label="起点 Z"]').fill("80");
    await command("另存副本").click();
    await dialog.waitFor({ state: "detached", timeout: 120_000 });
    const afterCopy = await files();
    check(afterCopy.length === afterOverwrite.length + 1, `另存副本 did not write a new file: ${afterCopy.map((entry) => entry.name).join(", ")}`);
    check(sizeOf(afterCopy, mapName) === beforeCopy, "另存副本 changed the map it copied");
    const copy = afterCopy.find((entry) => entry.name !== mapName);
    check(/^\d+_\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}_.+\.data$/.test(copy?.name ?? ""), `the copy is not named the way the game names its saves: ${copy?.name}`);
    // And the copy is what is open now, which is what makes it savable in turn.
    await page.waitForSelector(`.map-tab.is-active:has-text("${(copy?.name ?? "").split("_")[2]?.replace(/\.data$/, "")}")`, { timeout: 30_000 });
    check(await page.locator(".map-tab.is-dirty").count() === 0, "the copy is marked unsaved even though it was just written");
    await shoot("generator-saved-copy");

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log("generator saves: preview stays savable, Ctrl+S and 写回地图 reach the map's own file, 另存副本 lands beside it");
  } finally {
    await browser.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
