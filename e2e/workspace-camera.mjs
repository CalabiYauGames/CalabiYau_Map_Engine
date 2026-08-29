/**
 * Drive the real app and check that switching maps does not throw the view away.
 *
 * The camera is the one piece of state that is neither in a store nor in a
 * file: it lives on the `PerspectiveCamera` the renderer owns, and a map switch
 * rebuilds the whole scene around it. So the only way to find out whether the
 * view came back is to fly somewhere, switch away, switch back and read the
 * position off the status bar -- which is exactly what a builder does.
 *
 *   node e2e/workspace-camera.mjs                    # spawns its own dev server
 *   E2E_PORT=5173 node e2e/workspace-camera.mjs      # reuses a warm one
 *
 * Two maps are made through the tree rather than opened from disk: a blank
 * project is written by the same worker that reads a real map, and two of them
 * are the smallest thing that can be switched between.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5182);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAVIGATION_MS = 120_000;
/**
 * How far apart two readouts have to be to count as different views.
 *
 * The status bar prints one decimal, so a restored view is expected to match to
 * within rounding; the threshold is what a second of flying moves the camera,
 * which is hundreds of units.
 */
const SAME_VIEW = 0.2;
const HOME_POSITION = [0, 5, 0];

/**
 * The folder picker, standing on an origin-private directory; see map-directory.mjs.
 *
 * The permission pair is overridden rather than merely filled in, so that the
 * run can put the browser in the state a real reload leaves it in: the grant on
 * a local directory does not survive a refresh, and `queryPermission` answers
 * "prompt" until a click asks again. `localStorage` carries the mode across the
 * reload, since the init script runs before the page's own code.
 */
const SEED = () => {
  const handlePrototype = FileSystemHandle.prototype;
  handlePrototype.queryPermission = async () => localStorage.getItem("e2e-permission") ?? "granted";
  handlePrototype.requestPermission = async () => "granted";
  window.showDirectoryPicker = async () => {
    const opfs = await navigator.storage.getDirectory();
    return opfs.getDirectoryHandle("Camera_Maps", { create: true });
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

function apart(left, right) {
  return Math.max(...left.map((value, index) => Math.abs(value - right[index])));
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
    page.on("dialog", (dialog) => void dialog.accept());
    await page.addInitScript(SEED);
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });

    const tree = ".workspace-panel .workspace-tree";
    const row = (label) => page.locator(`${tree} .tree-row:has(.tree-label:text-is("${label}"))`);
    /**
     * The camera readout, once it has stopped changing.
     *
     * The status bar publishes metrics at most twice a second, so a sample
     * taken straight after a flight is a frame from the middle of it -- which
     * is a reading of a camera that is not there any more.
     */
    const cameraAt = async () => {
      let previous = null;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const text = await page.locator(".status-bar .mono").last().textContent();
        const values = text.split(",").map((value) => Number(value.trim()));
        if (previous && apart(previous, values) < 0.05) return values;
        previous = values;
        await page.waitForTimeout(700);
      }
      return previous;
    };
    /**
     * Wait until a map is the one the workspace shows as open.
     *
     * Not the status bar: it still reads 场景已就绪 from the map being replaced,
     * so waiting for that text is waiting for something already true. The active
     * entry only moves once the new scene is on screen.
     */
    const activeIs = (name) => page.waitForSelector(
      `.workspace-entry.is-active:has(strong:has-text("${name}"))`,
      { timeout: 60_000 },
    );
    const ready = () => page.waitForSelector(".status-bar >> text=场景已就绪", { timeout: 60_000 });
    /** Fly forwards for a moment, from wherever the camera is standing. */
    const flyForward = async (seconds) => {
      await page.locator("canvas.scene-canvas").click({ position: { x: 60, y: 60 } });
      await page.keyboard.down("KeyW");
      await page.waitForTimeout(seconds * 1000);
      await page.keyboard.up("KeyW");
    };
    const newProject = async (name) => {      await row("Camera_Maps").click({ button: "right" });
      await page.waitForSelector(".tree-menu", { timeout: 15_000 });
      await page.locator('.tree-menu .tree-menu-item:has-text("新建项目")').click();
      await page.waitForSelector(".create-project-dialog", { timeout: 15_000 });
      await page.locator('.create-project-dialog .primary-command:text-is("下一步：地图参数")').click();
      await page.fill('.create-project-dialog input[type="text"]', name);
      await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
      await page.waitForSelector(".create-project-dialog", { state: "detached", timeout: 30_000 });
      await activeIs(name);
      await ready();
    };
    /**
     * Switch through the workspace list, which is what this is all about.
     *
     * Entries are titled with the whole file stem -- the game's mode and
     * timestamp are part of it -- so the name is matched as a substring.
     */
    const switchTo = async (name) => {
      await page.locator(`.workspace-entry:has(strong:has-text("${name}")) .workspace-entry-button`).click();
      await activeIs(name);
      await ready();
    };
    /** The whole page, for the frames where the subject is not the viewport. */
    const shootPage = async (name) => {
      writeFileSync(resolve(SHOTS, `${name}.png`), await page.screenshot());
    };
    const setMapSize = async (value) => {
      await page.locator('.top-toolbar .tool-button[aria-label="地图设置"]').click();
      await page.waitForSelector(".map-settings-dialog", { timeout: 30_000 });
      await page.selectOption('.map-settings-dialog .map-setting:has(> .map-setting-head > label:text-is("地图尺寸")) select', value);
      await page.locator(".map-settings-dialog .dialog-footer .primary-command").click();
      await page.waitForSelector(".map-settings-dialog", { state: "detached", timeout: 20_000 });
    };

    // Mount a folder to write the two maps into.
    await page.locator('.top-toolbar .tool-button[aria-label="地图目录"]').click();
    await page.waitForSelector(".map-dialog", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.waitForSelector(".map-dialog .source-table >> text=Camera_Maps", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    await page.waitForSelector(".map-dialog", { state: "detached", timeout: 15_000 });
    await row("Camera_Maps").waitFor({ timeout: 30_000 });

    await newProject("甲图");
    // Two blank maps written from the same settings are byte for byte the same
    // map, and the workspace is keyed by content -- so they would be one entry
    // rather than two. Giving this one its own footprint and saving it is also
    // the harder case for the camera: a save mints a new scene key for a file
    // whose remembered view has to survive it.
    await setMapSize("3");
    await page.keyboard.press("Control+s");
    await ready();
    await flyForward(1.5);
    const firstView = await cameraAt();

    await newProject("乙图");
    const framedSecond = await cameraAt();
    check(apart(framedSecond, HOME_POSITION) <= SAME_VIEW, `the first load did not use Home: got ${framedSecond.join(", ")}`);
    check(apart(firstView, framedSecond) > SAME_VIEW, "the second map opened on the first map's camera rather than framing itself");
    await flyForward(2.5);
    const secondView = await cameraAt();

    // Back to the first map: this is the switch that used to reset the camera.
    await switchTo("甲图");
    const firstAgain = await cameraAt();
    check(
      apart(firstAgain, firstView) <= SAME_VIEW,
      `switching back did not restore the first map's view: left at ${firstView.join(", ")}, came back to ${firstAgain.join(", ")}`,
    );

    await switchTo("乙图");
    const secondAgain = await cameraAt();
    check(
      apart(secondAgain, secondView) <= SAME_VIEW,
      `switching back did not restore the second map's view: left at ${secondView.join(", ")}, came back to ${secondAgain.join(", ")}`,
    );

    // Home is still the way back out, and it has to return to the same pose a
    // first load used rather than deriving a new one from the actors.
    await page.locator('.top-toolbar .tool-button[aria-label^="返回默认视角"]').click();
    await page.waitForTimeout(500);
    const framed = await cameraAt();
    check(apart(framed, secondAgain) > SAME_VIEW, "Home did not move the camera off the restored view");
    check(apart(framed, HOME_POSITION) <= SAME_VIEW, `Home and first load disagree: got ${framed.join(", ")}`);

    // On an empty map every hit is the build plane, so two distinct cells can
    // test the drag policy without actor geometry changing what the ray sees.
    await page.locator('.activity-button[aria-label*="编辑器"]').click();
    await page.waitForTimeout(400);
    const enterEditing = page.locator('.workspace-panel button:has-text("进入编辑")');
    if (await enterEditing.count()) await enterEditing.click();
    await page.waitForTimeout(500);
    const canvas = page.locator("canvas.scene-canvas");
    const canvasBox = await canvas.boundingBox();
    const pointAt = (fx, fy) => ({ x: canvasBox.x + canvasBox.width * fx, y: canvasBox.y + canvasBox.height * fy });
    const statusText = async () => ((await page.locator(".status-bar").textContent()) ?? "").replace(/\s+/g, " ");
    const cells = new Map();
    for (let fy = 0.18; fy <= 0.98 && cells.size < 2; fy += 0.03) {
      for (let fx = 0.18; fx <= 0.90 && cells.size < 2; fx += 0.03) {
        const point = pointAt(fx, fy);
        await page.mouse.move(point.x, point.y);
        await page.waitForTimeout(70);
        const match = (await statusText()).match(/格 (-?\d+), (-?\d+), (-?\d+)/);
        const coordinates = match?.slice(1).map(Number);
        if (coordinates?.every((value) => value >= 0 && value < 128)) {
          cells.set(coordinates.join(","), point);
        }
      }
    }
    const dragPoints = [...cells.values()];
    if (dragPoints.length < 2) throw new Error("no two build-plane cells were reachable for a region drag");
    const dragBetween = async (button = "left", modifiers = []) => {
      for (const key of modifiers) await page.keyboard.down(key);
      await page.mouse.move(dragPoints[0].x, dragPoints[0].y);
      await page.waitForTimeout(100);
      await page.mouse.down({ button });
      await page.mouse.move(dragPoints[1].x, dragPoints[1].y, { steps: 12 });
      await page.waitForTimeout(250);
      await page.mouse.up({ button });
      for (const key of modifiers.reverse()) await page.keyboard.up(key);
      await page.waitForTimeout(300);
    };
    await dragBetween();
    check(!(await statusText()).includes("区域"), "an ordinary selection drag left a region box");
    await dragBetween("left", ["Shift"]);
    check(!(await statusText()).includes("区域"), "Shift plus a left drag left a region box");
    check((await page.locator('.viewport-dock-button[title^="区域模式"]').count()) === 0, "a separate Region mode is still visible");
    await dragBetween("middle");
    check((await statusText()).includes("区域"), "a middle-button drag did not leave a region selection");
    await page.keyboard.press("Escape");

    const exitEditing = page.locator('.workspace-panel button:has-text("退出编辑")');
    if (await exitEditing.count()) await exitEditing.click();
    await page.locator('.activity-button[aria-label*="工作区"]').click();
    writeFileSync(resolve(SHOTS, "workspace-camera.png"), await page.screenshot());

    /* ------------------------------------------------------------------ *
     * And across a reload, which is the case a ref could never cover
     * ------------------------------------------------------------------ */

    // Somewhere recognisable to come back to.
    await flyForward(1.5);
    const beforeReload = await cameraAt();
    await page.reload({ timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
    // The workspace list survives a reload; the scene has to come back with it
    // rather than leaving the panel listing maps over an empty viewport.
    await activeIs("乙图");
    await ready();
    const afterReload = await cameraAt();
    check(
      apart(afterReload, beforeReload) <= SAME_VIEW,
      `the reload did not put the camera back: left at ${beforeReload.join(", ")}, came back to ${afterReload.join(", ")}`,
    );
    // The other map's view survived the reload too, in the same store.
    await switchTo("甲图");
    const firstAfterReload = await cameraAt();
    check(
      apart(firstAfterReload, firstView) <= SAME_VIEW,
      `the other map's view did not survive the reload: expected ${firstView.join(", ")}, got ${firstAfterReload.join(", ")}`,
    );
    writeFileSync(resolve(SHOTS, "workspace-camera-reloaded.png"), await page.screenshot());

    // And the other reload: the one where the browser has let the directory
    // grant go, so nothing may be read until a click asks for it back.
    const beforePrompt = await cameraAt();
    await page.evaluate(() => localStorage.setItem("e2e-permission", "prompt"));
    await page.reload({ timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
    await page.waitForSelector(".restore-prompt", { timeout: 60_000 });
    check(await page.locator(".workspace-entry").count() > 0, "the workspace list did not survive the reload");
    check(
      (await page.locator(".restore-prompt strong").textContent()).includes("甲图"),
      "the prompt did not name the map the last session was on",
    );
    await shootPage("workspace-camera-restore-prompt");
    await page.locator('.restore-prompt .primary-command').click();
    await activeIs("甲图");
    await ready();
    const afterPrompt = await cameraAt();
    check(
      apart(afterPrompt, beforePrompt) <= SAME_VIEW,
      `the click-to-restore path lost the view: expected ${beforePrompt.join(", ")}, got ${afterPrompt.join(", ")}`,
    );
    check(await page.locator(".restore-prompt").count() === 0, "the prompt stayed up after the map came back");

    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log("workspace camera: each map keeps its own view across switches, and Home matches first load");
  } finally {
    await browser.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
