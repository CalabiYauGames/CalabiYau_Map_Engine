/**
 * Shrink, collapse and recover the third scale axis of a real quarter-turned
 * slope group, including recovery after save/reopen. The fixture is read-only.
 *
 * E2E_CUGC=/path/to/rotated-slopes.cugc E2E_PORT=5199 node e2e/slope-scaling.mjs
 * E2E_BROWSER_CHANNEL=msedge uses an installed Edge.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const SHOTS = resolve(dirname(fileURLToPath(import.meta.url)), "../.e2e-shots");
const ORIGIN = `http://127.0.0.1:${process.env.E2E_PORT ?? 5199}`;
const ROOT = "Slope_Scaling_E2E";
const FILE = "rotated-slopes.cugc";
const TIMEOUT = 120_000;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  assert(process.env.E2E_CUGC, "Set E2E_CUGC to a read-only quarter-turned slope fixture.");
  const fixture = readFileSync(process.env.E2E_CUGC);
  const originalHash = hash(fixture);
  mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({
    ...(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {}),
    args: ["--use-angle=d3d11"],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    const errors = [];
    page.on("pageerror", (error) => { errors.push(error.message); console.error(error.message); });
    await page.route("**/__slope_fixture.cugc", (route) => route.fulfill({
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
    console.log("Browser app ready.");
    await page.evaluate(async ({ rootName, name }) => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName, { create: true });
      const writer = await (await root.getFileHandle(name, { create: true })).createWritable();
      await writer.write(await (await fetch("/__slope_fixture.cugc")).arrayBuffer());
      await writer.close();
    }, { rootName: ROOT, name: FILE });
    await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
    await page.getByRole("menuitem", { name: "打开项目", exact: true }).click();
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.locator(".map-dialog .source-table strong").getByText(ROOT, { exact: true }).waitFor();
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    const row = page.locator(".workspace-tree .tree-row")
      .filter({ has: page.locator(".tree-label", { hasText: FILE }) });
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
    await row.dblclick();
    console.log("Opened isolated slope-map copy.");
    await ready();

    const initial = await page.evaluate(async () => {
      const { SceneController } = await import("/src/scene/SceneController.ts");
      const { useEditorStore } = await import("/src/state/editorStore.ts");
      const setGizmo = SceneController.prototype.setTransformGizmo;
      SceneController.prototype.setTransformGizmo = function (...args) {
        window.__slopeController = this;
        return setGizmo.apply(this, args);
      };
      const store = useEditorStore.getState();
      const actors = store.model.actors();
      const ids = actors.filter((actor) => actor.itemId === 7 && actor.transform.mode === 2
        && actor.transform.rotation.every((value, axis) => value === [0, 90, 0][axis]))
        .map((actor) => actor.id);
      if (ids.length === 0) throw new Error("Fixture has no yaw-90 slopes.");
      window.__slopeIds = ids;
      store.setEnabled(true);
      store.setTool("transform");
      store.setTransformMode("scale");
      store.setTransformSnapping(true);
      store.setTransformSnap({ scale: 0.25 });
      store.mutate((model) => model.select(ids));
      return { count: actors.length, selected: ids.length, scale: store.model.actor(ids[0]).transform.scale };
    });
    await page.waitForSelector(".viewport-dock--transform");
    await page.waitForFunction(() => window.__slopeController?.transformOrigin !== null
      && window.__slopeController?.transformMode === "scale");
    await page.evaluate(() => {
      const controller = window.__slopeController;
      const origin = controller.gizmos.transformOrigin;
      controller.camera.position.copy(origin).add(origin.clone().set(2.8, 1.8, 4));
      controller.camera.lookAt(origin);
      controller.camera.updateMatrixWorld(true);
    });
    await page.waitForTimeout(500);
    await page.screenshot({ path: resolve(SHOTS, "slope-scaling-before.png") });
    console.log("Scale handles ready:", initial);

    const readScales = async () => page.evaluate(async () => {
      const { useEditorStore } = await import("/src/state/editorStore.ts");
      const model = useEditorStore.getState().model;
      return window.__slopeIds.map((id) => model.actor(id).transform.scale);
    });
    const checkScale = (scales, axisScale) => {
      for (const scale of scales) {
        scale.forEach((value, axis) => assert(Math.abs(value - (axis === 0 ? axisScale : initial.scale[axis])) < 1e-7,
          `Wrong local-axis scale: ${scale.join(", ")} at target ${axisScale}.`));
      }
    };
    const outlineBounds = () => page.evaluate(() => {
      const selection = window.__slopeController.gizmos.selection;
      selection.updateMatrixWorld(true);
      selection.geometry.computeBoundingBox();
      const box = selection.geometry.boundingBox.clone().applyMatrix4(selection.matrixWorld);
      return [...box.min.toArray(), ...box.max.toArray()];
    });
    const dragAxis = async (ratio, matchPreview = false) => {
      const points = await page.evaluate((ratio) => {
        const controller = window.__slopeController;
        const origin = controller.gizmos.transformOrigin;
        const canvas = controller.renderer.domElement.getBoundingClientRect();
        controller.gizmos.faceCamera(controller.camera, canvas.height);
        const handles = controller.gizmos.transformHandles.filter((object) =>
          object.userData.gizmoHandle?.kind === "axis" && object.userData.gizmoHandle.axis === 2);
        handles.sort((a, b) => a.getWorldPosition(origin.clone()).distanceToSquared(origin)
          - b.getWorldPosition(origin.clone()).distanceToSquared(origin));
        const tip = handles.at(-1).getWorldPosition(origin.clone());
        const end = origin.clone().lerp(tip, ratio);
        const project = (point) => {
          point.project(controller.camera);
          return { x: canvas.left + (point.x + 1) * canvas.width / 2,
            y: canvas.top + (1 - point.y) * canvas.height / 2 };
        };
        return { start: project(tip), end: project(end) };
      }, ratio);
      await page.mouse.move(points.start.x, points.start.y);
      await page.waitForTimeout(80);
      assert.equal(await page.evaluate(() => window.__slopeController.hoveredHandle?.axis), 2,
        "Pointer did not pick the third-axis handle.");
      await page.mouse.down();
      for (let step = 1; step <= 8; step += 1) {
        await page.mouse.move(
          points.start.x + (points.end.x - points.start.x) * step / 8,
          points.start.y + (points.end.y - points.start.y) * step / 8,
        );
        await page.waitForTimeout(40);
      }
      const preview = matchPreview ? await outlineBounds() : null;
      const pending = await readScales();
      if (matchPreview) checkScale(pending, 0);
      await page.mouse.up();
      await page.waitForTimeout(250);
      if (preview) {
        const committed = await outlineBounds();
        preview.forEach((value, axis) => assert(Math.abs(value - committed[axis]) < 3e-5,
          `Recovered outline jumped on commit: ${preview.join(", ")} -> ${committed.join(", ")}.`));
      }
      return { ratio, preview };
    };
    const recovery = [];
    const startingScale = initial.scale[0] || 1;
    if (initial.scale[0] === 0) {
      const fromFixture = await dragAxis(2, true);
      checkScale(await readScales(), 1);
      recovery.push({ ...fromFixture, scale: (await readScales())[0], loadedZeroFixture: true });
    }
    const steps = [];
    for (const multiplier of [0.5, 0.25, 0.125, 0.0625]) {
      await dragAxis(0.5);
      const scales = await readScales();
      checkScale(scales, startingScale * multiplier);
      steps.push({ multiplier, scale: scales[0] });
      console.log("Third-axis drag:", steps.at(-1));
    }
    await page.screenshot({ path: resolve(SHOTS, "slope-scaling-after.png") });
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(250);
    checkScale(await readScales(), startingScale * 0.125);
    await page.keyboard.press("Control+y");
    await page.waitForTimeout(250);
    checkScale(await readScales(), startingScale * 0.0625);

    await dragAxis(0);
    checkScale(await readScales(), 0);
    const firstRecovery = await dragAxis(1.25, true);
    checkScale(await readScales(), 0.25);
    recovery.push({ ...firstRecovery, scale: (await readScales())[0] });
    await page.keyboard.press("Control+z");
    await page.waitForTimeout(250);
    checkScale(await readScales(), 0);
    await page.keyboard.press("Control+y");
    await page.waitForTimeout(250);
    checkScale(await readScales(), 0.25);
    await page.screenshot({ path: resolve(SHOTS, "slope-scaling-recovered.png") });

    const saveReopen = async (multiplier) => {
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
        const actors = useEditorStore.getState().model.actors();
        return { count: actors.length, scales: actors.filter((actor) => actor.itemId === 7).map((actor) => actor.transform.scale) };
      });
      assert.equal(reopened.count, initial.count, "Save/reopen lost Actors.");
      checkScale(reopened.scales, multiplier);
      return reopened;
    };
    await dragAxis(0);
    checkScale(await readScales(), 0);
    await saveReopen(0);
    await page.evaluate(async () => {
      const { useEditorStore } = await import("/src/state/editorStore.ts");
      const store = useEditorStore.getState();
      window.__slopeIds = store.model.actors().filter((actor) => actor.itemId === 7).map((actor) => actor.id);
      store.setEnabled(true);
      store.setTool("transform");
      store.setTransformMode("scale");
      store.setTransformSnapping(true);
      store.setTransformSnap({ scale: 0.25 });
      store.mutate((model) => model.select(window.__slopeIds));
    });
    await page.waitForFunction(() => window.__slopeController.transformOrigin !== null);
    await page.waitForTimeout(500);
    const savedRecovery = await dragAxis(1.5, true);
    checkScale(await readScales(), 0.5);
    recovery.push({ ...savedRecovery, scale: (await readScales())[0], afterReopen: true });
    await dragAxis(0.5);
    checkScale(await readScales(), 0.25);
    const reopened = await saveReopen(0.25);
    const colors = [];
    for (const viewport of [{ width: 1440, height: 940 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(300);
      const canvas = page.locator("canvas.scene-canvas");
      const screenshot = await canvas.screenshot();
      const count = await page.evaluate(async (base64) => {
        const bytes = Uint8Array.from(atob(base64), (value) => value.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 64;
        const context = canvas.getContext("2d");
        context.drawImage(bitmap, 0, 0, 64, 64);
        bitmap.close();
        const pixels = context.getImageData(0, 0, 64, 64).data;
        const colors = new Set();
        for (let offset = 0; offset < pixels.length; offset += 4) {
          colors.add(`${pixels[offset] >> 3},${pixels[offset + 1] >> 3},${pixels[offset + 2] >> 3}`);
        }
        return colors.size;
      }, screenshot.toString("base64"));
      assert(count > 8, `Blank scene canvas at ${viewport.width}px.`);
      colors.push({ width: viewport.width, count });
      await page.screenshot({ path: resolve(SHOTS, `slope-scaling-reopened-${viewport.width}.png`) });
    }
    assert.deepEqual(errors, []);
    assert.equal(hash(readFileSync(process.env.E2E_CUGC)), originalHash, "Original fixture was modified.");
    const report = { ...initial, steps, recovery, reopenedCount: reopened.count, canvasColors: colors, originalHash };
    writeFileSync(resolve(SHOTS, "slope-scaling.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
