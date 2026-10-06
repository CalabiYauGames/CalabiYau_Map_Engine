/**
 * Read a real large .cugc, edit/save/reopen an isolated OPFS copy, and report
 * responsiveness. The supplied fixture is never modified.
 *
 * E2E_CUGC=/path/to/large.cugc E2E_PORT=5173 node e2e/cugc-performance.mjs
 * E2E_BROWSER_CHANNEL=msedge uses an installed Edge instead of bundled Chromium.
 * E2E_CAMERA_BACKOFF_MS=1000 backs out of geometry covering the default view.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const ORIGIN = `http://127.0.0.1:${process.env.E2E_PORT ?? 5173}`;
const TIMEOUT = 180_000;
const ROOT = "Cugc_Performance_E2E";
const FILE = "large-map.cugc";

async function main() {
  assert(process.env.E2E_CUGC, "Set E2E_CUGC to a read-only large-map fixture.");
  const cameraBackoffMs = Number(process.env.E2E_CAMERA_BACKOFF_MS ?? 0);
  assert(Number.isFinite(cameraBackoffMs) && cameraBackoffMs >= 0 && cameraBackoffMs <= 30_000,
    "E2E_CAMERA_BACKOFF_MS must be between 0 and 30000.");
  const fixture = readFileSync(process.env.E2E_CUGC);
  mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({
    ...(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {}),
    args: ["--use-angle=d3d11"],
  });
  try {
    const errors = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    const profiler = process.env.E2E_PROFILE ? await page.context().newCDPSession(page) : null;
    if (profiler) await profiler.send("Profiler.enable");
    const startProfile = async () => { if (profiler) await profiler.send("Profiler.start"); };
    const stopProfile = async (name) => {
      if (!profiler) return;
      const { profile } = await profiler.send("Profiler.stop");
      writeFileSync(resolve(SHOTS, `cugc-${name}.cpuprofile`), JSON.stringify(profile));
    };
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => { errors.push(error.message); console.error(error.message); });
    await page.route("**/__e2e_large.cugc", (route) => route.fulfill({
      contentType: "application/octet-stream", body: fixture,
    }));
    await page.addInitScript((rootName) => {
      FileSystemHandle.prototype.queryPermission = async () => "granted";
      FileSystemHandle.prototype.requestPermission = async () => "granted";
      window.showDirectoryPicker = async () => (await navigator.storage.getDirectory())
        .getDirectoryHandle(rootName, { create: true });
    }, ROOT);
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: TIMEOUT });
    await page.waitForSelector(".app-shell", { timeout: TIMEOUT });
    await page.evaluate(async ({ rootName, name }) => {
      const bytes = await (await fetch("/__e2e_large.cugc")).arrayBuffer();
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName, { create: true });
      const writable = await (await root.getFileHandle(name, { create: true })).createWritable();
      await writable.write(bytes);
      await writable.close();
      window.__perf = { frames: [], longTasks: [] };
      let previous = performance.now();
      const frame = (now) => {
        window.__perf.frames.push(now - previous);
        previous = now;
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      new PerformanceObserver((list) => {
        window.__perf.longTasks.push(...list.getEntries().map((entry) => entry.duration));
      }).observe({ type: "longtask", buffered: true });
    }, { rootName: ROOT, name: FILE });
    const domainBenchmark = process.env.E2E_DOMAIN_BENCH ? await page.evaluate(async ({ rootName, name }) => {
      const { decodeCugc } = await import("/src/project/cugc.ts");
      const { restoreProjectFromCugcAsync } = await import("/src/project/projectPersistence.ts");
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName);
      const bytes = new Uint8Array(await (await (await root.getFileHandle(name)).getFile()).arrayBuffer());
      const timings = {};
      let started = performance.now();
      const container = await decodeCugc(bytes);
      timings.decodeMs = Math.round(performance.now() - started);
      if (![container.manifest, container.manifest.entries, container.payload, container.payload.actorChunks]
        .every(Object.isFrozen)) throw new Error("Worker decoding lost immutable CUGC metadata.");
      started = performance.now();
      const restored = await restoreProjectFromCugcAsync(container);
      timings.restoreMs = Math.round(performance.now() - started);
      const model = restored.projectModel;
      if (!model) throw new Error("Benchmark requires an editable CUGC.");
      const measure = (key, operation) => {
        const started = performance.now();
        const result = operation();
        timings[key] = Math.round((performance.now() - started) * 100) / 100;
        return result;
      };
      const actors = measure("actorsReadMs", () => model.actors);
      const capture = measure("captureMs", () => model.captureSnapshot());
      const owned = new Set(model.sceneObjects.flatMap((object) => [...object.memberActorIds]));
      const member = actors.find((actor) => !owned.has(actor.id) && actor.capabilities.translate);
      if (member) {
        const objectId = measure("createObjectMs", () => model.commands.createSceneObject({
          name: "Isolated benchmark object", memberActorIds: [member.id],
        }));
        measure("moveObjectMs", () => {
          const plan = model.planSceneObjectTransform(objectId, { kind: "translate", delta: [100, 0, 0] });
          if (!plan.ok) throw new Error("Benchmark movement is unsupported.");
          model.commands.applySceneObjectTransform(plan);
        });
        measure("undoMs", () => model.commands.undo());
        if (model.actor(member.id).transform !== capture.snapshot.actors.find((actor) => actor.id === member.id).transform) {
          throw new Error("Benchmark undo did not restore the original immutable Actor.");
        }
      }
      return timings;
    }, { rootName: ROOT, name: FILE }) : undefined;
    if (domainBenchmark) console.log("Domain benchmark:", domainBenchmark);
    const resetMetrics = async () => page.evaluate(() => {
      window.__perf.frames.length = 0;
      window.__perf.longTasks.length = 0;
    });
    const metrics = async () => page.evaluate(() => {
      const sorted = [...window.__perf.frames].sort((a, b) => a - b);
      return {
        frames: sorted.length,
        frameP95Ms: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
        maxFrameMs: Math.round(sorted.at(-1) ?? 0),
        longTasks: window.__perf.longTasks.length,
        maxLongTaskMs: Math.round(Math.max(0, ...window.__perf.longTasks)),
      };
    });
    const ready = async () => {
      await page.waitForFunction(() => {
        const text = document.querySelector(".status-primary")?.textContent ?? "";
        return text.includes("场景已就绪") || text.includes("发生错误");
      }, undefined, { timeout: TIMEOUT });
      const state = await page.evaluate(async () => {
        const { useViewerStore } = await import("/src/state/viewerStore.ts");
        const { phase, error } = useViewerStore.getState();
        return { phase, error };
      });
      assert.equal(state.phase, "ready", state.error ?? "Scene failed to load.");
    };
    await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
    await page.getByRole("menuitem", { name: "打开项目", exact: true }).click();
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.locator(".map-dialog .source-table strong").getByText(ROOT, { exact: true }).waitFor();
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    const row = page.locator(".workspace-tree .tree-row")
      .filter({ has: page.locator(".tree-label", { hasText: FILE }) });
    await resetMetrics();
    const loadStart = Date.now();
    await startProfile();
    await row.dblclick();
    console.log("Opened isolated large-map copy.");
    await ready();
    await stopProfile("load");
    const loading = { durationMs: Date.now() - loadStart, ...await metrics() };
    console.log("Loaded:", loading);
    const count = await page.evaluate(async () => {
      const { useEditorStore } = await import("/src/state/editorStore.ts");
      return useEditorStore.getState().model.counts().total;
    });
    await page.locator('.top-toolbar .tool-button[aria-label^="返回默认视角"]').click();
    if (cameraBackoffMs > 0) {
      await page.locator("canvas.scene-canvas").click({ position: { x: 60, y: 60 } });
      await page.keyboard.down("KeyS");
      await page.waitForTimeout(cameraBackoffMs);
      await page.keyboard.up("KeyS");
    }
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const desktopShot = resolve(SHOTS, "cugc-large-desktop.png");
    await page.screenshot({ path: desktopShot });
    const canvasShot = await page.locator("canvas.scene-canvas").screenshot();
    const colors = await page.evaluate(async (base64) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 64;
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0, 64, 64);
      const pixels = context.getImageData(0, 0, 64, 64).data;
      const colors = new Set();
      for (let index = 0; index < pixels.length; index += 4) {
        colors.add(`${pixels[index] >> 3},${pixels[index + 1] >> 3},${pixels[index + 2] >> 3}`);
      }
      return colors.size;
    }, canvasShot.toString("base64"));
    assert(colors > 8, `Scene canvas is blank (${colors} sampled colors).`);

    await resetMetrics();
    const editing = await page.evaluate(async () => {
      const { useEditorStore } = await import("/src/state/editorStore.ts");
      const { actorCell, offsetTransform } = await import("/src/editor/actors.ts");
      const store = useEditorStore;
      const model = store.getState().model;
      store.getState().setEnabled(true);
      store.getState().mutate((live) => live.select([0]));
      const samples = [];
      for (let index = 0; index < 10; index += 1) {
        const start = performance.now();
        store.getState().mutate((live) => live.transaction("Performance move", (draft) => {
          const actor = draft.get(0);
          draft.set(0, { ...actor, transform: offsetTransform(actor.transform, [100, 0, 0]) });
        }));
        samples.push(performance.now() - start);
        await new Promise(requestAnimationFrame);
      }
      if (store.getState().model !== model) throw new Error("Editing replaced the model.");
      return {
        moves: samples.length, maxMutationMs: Math.round(Math.max(...samples)), historyCursor: model.historyCursor,
        editedCell: actorCell(model.persistentTransformOf(model.actor(0))),
      };
    });
    Object.assign(editing, await metrics());
    await resetMetrics();
    const saveStart = Date.now();
    await startProfile();
    await page.keyboard.press("Control+s");
    await page.waitForFunction(
      () => document.querySelector(".status-project")?.textContent?.includes("Clean"),
      undefined, { timeout: TIMEOUT },
    );
    await stopProfile("save");
    const saving = { durationMs: Date.now() - saveStart, ...await metrics() };
    assert(saving.frames > 2, "Saving did not yield to animation frames.");
    await page.keyboard.press("Control+z");
    await page.waitForFunction(
      () => document.querySelector(".status-project")?.textContent?.includes("Dirty"),
      undefined, { timeout: TIMEOUT },
    );
    await page.keyboard.press("Control+y");
    await page.keyboard.press("Control+s");
    await page.waitForFunction(
      () => document.querySelector(".status-project")?.textContent?.includes("Clean"),
      undefined, { timeout: TIMEOUT },
    );
    await page.locator(".map-tab.is-active .map-tab-close").click();
    await page.locator(".map-tab.is-active").waitFor({ state: "detached", timeout: TIMEOUT });
    await row.dblclick();
    await ready();
    const reopened = await page.evaluate(async () => {
      const { useEditorStore } = await import("/src/state/editorStore.ts");
      const { actorCell } = await import("/src/editor/actors.ts");
      const model = useEditorStore.getState().model;
      return { count: model.counts().total, editedCell: actorCell(model.persistentTransformOf(model.actor(0))) };
    });
    assert.equal(reopened.count, count, "Save/reopen lost Actors.");
    assert.deepEqual(reopened.editedCell, editing.editedCell, "Save/reopen lost the movement edits.");
    assert.match(await page.locator(".status-project").innerText(), /Clean/);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: resolve(SHOTS, "cugc-large-mobile.png") });
    assert.deepEqual(errors, []);
    const report = { bytes: fixture.length, actors: count, domainBenchmark, loading, editing, saving, canvasColors: colors };
    writeFileSync(resolve(SHOTS, "cugc-performance.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
