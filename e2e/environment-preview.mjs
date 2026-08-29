/**
 * Drive the real app and photograph what the two preview switches draw.
 *
 * A sky and a ground are the two features in this viewer that no unit test can
 * check: `environmentPreset.test.ts` pins the arithmetic, and the baker's tests
 * pin the join between a settings byte and a cooked level, but whether the
 * panorama lands the right way up and the water reads as water is a question
 * about pixels. So this works the 游戏预设预览 switch, walks every preset the game
 * offers, and writes a frame for each.
 *
 *   node e2e/environment-preview.mjs            # spawns its own dev server
 *   E2E_PORT=5173 node e2e/environment-preview.mjs   # reuses a warm one
 *
 * It asserts the two things a screenshot cannot: that the switch stayed down
 * (a failed library load puts it back up) and that the frame actually changed
 * between presets, which is what catches a preview that draws the same sky
 * whatever is selected.
 */

import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const PORT = Number(process.env.E2E_PORT ?? 5178);
const ORIGIN = `http://127.0.0.1:${PORT}`;
// A cold dependency optimizer on a fresh checkout can push the first navigation
// well past thirty seconds; see the same budget in the other scripts here.
const NAVIGATION_MS = 120_000;
const SKIES = [["0", "晴天"], ["1", "黄昏"], ["2", "乌云"]];
const GROUNDS = [["0", "草地"], ["1", "水面"], ["2", "水泥"], ["3", "土壤"]];

/** The map settings live in a dialog off the toolbar, not in the tools column. */
const MAP_SETTINGS = ".map-settings-dialog";
const field = (label) => `${MAP_SETTINGS} .map-setting:has(> .map-setting-head > label:text-is("${label}"))`;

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

/**
 * Take a spawned dev server down, children included.
 *
 * `spawn(..., { shell: true })` gives back the shell, and killing a shell on
 * Windows leaves the `vite` grandchild running: it keeps the port, and -- worse
 * -- keeps a read handle on whatever it last served, which makes the next
 * `map_baker` run fail its atomic rename with EACCES on a file nothing appears
 * to be using.
 */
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

  // The real GPU rather than SwiftShader: this is a test about what a frame
  // looks like, and the software rasteriser cannot sample the cooked BC7 the
  // panoramas ship as.
  const browser = await chromium.launch({ args: ["--use-angle=d3d11"] });
  const failures = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
    await page.waitForSelector('.top-toolbar .tool-button[aria-label="地图设置"]', { timeout: 30_000 });

    /**
     * Run one interaction in the map settings dialog, and close it again.
     *
     * The dialog is modal and centred over the viewport, so a frame taken while
     * it is up is a photograph of the dialog. Everything below goes through
     * here, which is what guarantees every `shoot` happens with it closed.
     */
    const inMapSettings = async (run) => {
      await page.locator('.top-toolbar .tool-button[aria-label="地图设置"]').click();
      await page.waitForSelector(MAP_SETTINGS, { timeout: 30_000 });
      const result = await run();
      await page.locator(`${MAP_SETTINGS} .dialog-footer .primary-command`).click();
      await page.waitForSelector(MAP_SETTINGS, { state: "detached", timeout: 20_000 });
      return result;
    };
    const worldSwitch = `${field("天空预设")} input[type=checkbox]`;
    const worldIsOn = () => inMapSettings(() => page.locator(worldSwitch).isChecked());
    const setWorld = (on) => inMapSettings(() => page.locator(worldSwitch).setChecked(on));
    const setPreset = (label, value) => inMapSettings(() => page.selectOption(`${field(label)} select`, value));

    const digests = new Map();
    const shoot = async (name) => {
      const shot = await page.locator("canvas.scene-canvas").screenshot();
      writeFileSync(resolve(SHOTS, `${name}.png`), shot);
      return createHash("sha256").update(shot).digest("hex");
    };

    // The world preview is up by default, so the reference frame has to be
    // asked for: switch it off, and what is left is the editor's own neutral
    // rig, which is what every "off" frame here means.
    await setWorld(false);
    // The default camera stands just above the footprint's origin looking into
    // the map. Fly in until the ground is the subject; the click is what takes
    // focus off the dialog, since the camera ignores keys typed into a field.
    await page.locator("canvas.scene-canvas").click({ position: { x: 40, y: 40 } });
    await page.keyboard.down("KeyW");
    await page.waitForTimeout(3_500);
    await page.keyboard.up("KeyW");
    await page.waitForTimeout(500);
    // Photographed before anything is switched on, so that switching everything
    // off again has something to be compared against.
    const off = await shoot("preview-off");

    await setWorld(true);
    // The library is four megabytes and is only asked for once the switch is
    // down; a load that fails puts it back up, which is the assertion.
    await page.waitForTimeout(6_000);
    if (!(await worldIsOn())) {
      failures.push("the preview switch went back up: the environment library did not load");
    }

    for (const [value, label] of SKIES) {
      await setPreset("天空预设", value);
      await page.waitForTimeout(1_200);
      digests.set(`sky-${label}`, await shoot(`sky-${value}-${label}`));
    }
    await setPreset("天空预设", "0");
    for (const [value, label] of GROUNDS) {
      await setPreset("地板预设", value);
      await page.waitForTimeout(1_200);
      digests.set(`ground-${label}`, await shoot(`ground-${value}-${label}`));
    }

    // A preview has to be entirely undoable: it draws behind and beneath the
    // map and relights it, and every one of those has to be given back. A dome
    // left in the scene or a key light left at a third of its intensity would
    // never be noticed by anything else here.
    await setWorld(false);
    await page.waitForTimeout(1_500);
    if ((await shoot("preview-off-again")) !== off) {
      failures.push("switching the preview off did not put the scene back as it was");
    }

    // Two frames for looking at rather than for hashing, both of which caught a
    // bug the sweep above could not: the largest footprint, where a build grid
    // that straddles the origin marks a quarter of the map, and a high camera
    // looking down, where a panorama stretched over a whole sphere puts its
    // clouds directly underfoot instead of around the horizon.
    await setWorld(true);
    await setPreset("地图尺寸", "3");
    await page.waitForTimeout(1_200);
    await shoot("footprint-256");
    await page.locator("canvas.scene-canvas").click({ position: { x: 40, y: 40 } });
    await page.keyboard.down("Space");
    await page.waitForTimeout(4_000);
    await page.keyboard.up("Space");
    await page.waitForTimeout(800);
    await shoot("footprint-256-from-above");

    // And one per sky looking at the horizon, which is the only view that can
    // show where the cloud band actually sits: everything above catches it, and
    // everything below is the clamped horizon row.
    const canvas = await page.locator("canvas.scene-canvas").boundingBox();
    const midX = canvas.x + canvas.width / 2;
    const midY = canvas.y + canvas.height / 2;
    await page.mouse.move(midX, midY);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(midX, midY - 260, { steps: 12 });
    await page.mouse.up({ button: "right" });
    for (const [value, label] of SKIES) {
      await setPreset("天空预设", value);
      await page.waitForTimeout(1_000);
      await shoot(`horizon-${value}-${label}`);
    }

    // The horizon dead centre, which is the framing the game's own screenshots
    // use and the only one that shows the wash under it at full height.
    await page.mouse.move(midX, midY);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(midX, midY + 150, { steps: 10 });
    await page.mouse.up({ button: "right" });
    for (const [value, label] of SKIES) {
      await setPreset("天空预设", value);
      await page.waitForTimeout(1_000);
      await shoot(`level-${value}-${label}`);
    }

    // Every preset has to look like itself, judged within its own group: the
    // sky sweep ends back on 晴天, so the first ground frame is legitimately the
    // same picture as the first sky frame. 水面 and 水泥 share a ground material
    // outright, so the water sheet is the only thing that separates them -- and
    // it is exactly the thing a bake could quietly drop.
    for (const [group, count] of [["sky", SKIES.length], ["ground", GROUNDS.length]]) {
      const frames = [...digests].filter(([name]) => name.startsWith(`${group}-`)).map(([, digest]) => digest);
      const unique = new Set(frames);
      if (unique.size !== count) failures.push(`only ${unique.size} of ${count} ${group} presets drew a different frame`);
    }
    console.log([...digests].map(([name, digest]) => `  ${name.padEnd(14)} ${digest.slice(0, 12)}`).join("\n"));
    console.log(`frames written to ${SHOTS}`);
  } finally {
    await browser.close();
    // Only a server this run started; a warm one belongs to whoever started it.
    stopServer(server);
  }

  if (failures.length) {
    console.error(failures.map((line) => `FAIL ${line}`).join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log("environment preview OK");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
