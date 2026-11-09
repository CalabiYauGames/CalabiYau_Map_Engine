/**
 * Load the real multi-block stress map and measure the settled voxel renderer.
 *
 *   npm run e2e:voxel-stress
 *   E2E_PORT=5173 npm run e2e:voxel-stress
 *   STRESS_MAP=D:\\maps\\large.data npm run e2e:voxel-stress
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, "../.e2e-shots");
const DEFAULT_MAP = resolve(HERE, "../../Test_Maps/多方快压力测试.data");
const MAP_PATH = resolve(process.env.STRESS_MAP ?? DEFAULT_MAP);
const MAP_NAME = basename(MAP_PATH);
const DIRECTORY_NAME = "Voxel_Stress";
const PORT = Number(process.env.E2E_PORT ?? 5184);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const FIXTURE_URL = `${ORIGIN}/__voxel_stress_fixture__`;
const NAVIGATION_MS = 180_000;
const SETTLE_MS = 60_000;
const EDIT_UNIT_LIMIT = Number(process.env.STRESS_EDIT_UNITS ?? 0);
const CLOSE_WORKSPACE_FOR_PROBE = process.env.STRESS_CLOSE_WORKSPACE === "1";

const INSTALL_DIRECTORY_PICKER = ({ directoryName }) => {
  const handlePrototype = FileSystemHandle.prototype;
  if (!handlePrototype.queryPermission) {
    handlePrototype.queryPermission = async () => "granted";
    handlePrototype.requestPermission = async () => "granted";
  }
  window.showDirectoryPicker = async () => {
    const opfs = await navigator.storage.getDirectory();
    return opfs.getDirectoryHandle(directoryName, { create: true });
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

/** Decode the non-interlaced RGB/RGBA PNG emitted by Playwright screenshots. */
function decodePng(buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const compressed = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error("unexpected screenshot PNG encoding");
      channels = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0;
      if (!channels) throw new Error(`unexpected screenshot PNG colour type ${body[9]}`);
    } else if (type === "IDAT") {
      compressed.push(Buffer.from(body));
    } else if (type === "IEND") {
      break;
    }
    offset += length + 12;
  }

  const raw = inflateSync(Buffer.concat(compressed));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (stride + 1)];
    const line = raw.subarray(row * (stride + 1) + 1, row * (stride + 1) + 1 + stride);
    const out = pixels.subarray(row * stride, row * stride + stride);
    const above = row > 0 ? pixels.subarray((row - 1) * stride, row * stride) : null;
    for (let index = 0; index < stride; index += 1) {
      const left = index >= channels ? out[index - channels] : 0;
      const up = above ? above[index] : 0;
      const upLeft = above && index >= channels ? above[index - channels] : 0;
      let value = line[index];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const fromLeft = Math.abs(estimate - left);
        const fromUp = Math.abs(estimate - up);
        const fromUpLeft = Math.abs(estimate - upLeft);
        value += fromLeft <= fromUp && fromLeft <= fromUpLeft ? left : fromUp <= fromUpLeft ? up : upLeft;
      } else if (filter !== 0) {
        throw new Error(`unexpected screenshot PNG filter ${filter}`);
      }
      out[index] = value & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

function inspectFrame(image) {
  let luminance = 0;
  let luminanceSquared = 0;
  let nonBlack = 0;
  const pixelCount = image.width * image.height;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * image.channels;
    const value = image.pixels[offset] * 0.2126
      + image.pixels[offset + 1] * 0.7152
      + image.pixels[offset + 2] * 0.0722;
    luminance += value;
    luminanceSquared += value * value;
    if (value > 8) nonBlack += 1;
  }
  const mean = luminance / Math.max(1, pixelCount);
  return {
    meanLuminance: mean,
    luminanceDeviation: Math.sqrt(Math.max(0, luminanceSquared / Math.max(1, pixelCount) - mean * mean)),
    nonBlackFraction: nonBlack / Math.max(1, pixelCount),
  };
}

function frameDifference(left, right) {
  if (left.width !== right.width || left.height !== right.height || left.channels !== right.channels) {
    throw new Error("canvas dimensions changed during actor visibility check");
  }
  const pixelCount = left.width * left.height;
  let changed = 0;
  let totalDelta = 0;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * left.channels;
    const delta = (
      Math.abs(left.pixels[offset] - right.pixels[offset])
      + Math.abs(left.pixels[offset + 1] - right.pixels[offset + 1])
      + Math.abs(left.pixels[offset + 2] - right.pixels[offset + 2])
    ) / 3;
    totalDelta += delta;
    if (delta >= 8) changed += 1;
  }
  return {
    meanDelta: totalDelta / Math.max(1, pixelCount),
    changedFraction: changed / Math.max(1, pixelCount),
  };
}

async function sampleFrames(page, durationMs = 6_000) {
  return page.evaluate((duration) => new Promise((resolveSample) => {
    const intervals = [];
    let first = 0;
    let previous = 0;
    const tick = (now) => {
      if (first === 0) first = now;
      if (previous !== 0) intervals.push(now - previous);
      previous = now;
      if (now - first < duration) {
        requestAnimationFrame(tick);
        return;
      }
      const sorted = [...intervals].sort((left, right) => left - right);
      const percentile = (value) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * value) - 1))] ?? 0;
      const elapsed = intervals.reduce((sum, value) => sum + value, 0);
      resolveSample({
        frames: intervals.length,
        fps: intervals.length * 1000 / Math.max(1, elapsed),
        meanFrameMs: elapsed / Math.max(1, intervals.length),
        p50FrameMs: percentile(0.5),
        p95FrameMs: percentile(0.95),
        p99FrameMs: percentile(0.99),
        maxFrameMs: sorted[sorted.length - 1] ?? 0,
        framesOver50Ms: intervals.filter((value) => value > 50).length,
        framesOver100Ms: intervals.filter((value) => value > 100).length,
      });
    };
    requestAnimationFrame(tick);
  }), durationMs);
}

async function main() {
  if (!existsSync(MAP_PATH)) throw new Error(`stress map does not exist: ${MAP_PATH}`);
  mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let browser = null;
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  let metrics = null;
  const stage = (name, details = "") => {
    console.log(`[voxel-stress] ${name}${details ? `: ${details}` : ""}`);
  };
  try {
    if (!(await waitForServer(1_000))) {
      server = spawn("npx", ["vite", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
        cwd: resolve(HERE, ".."),
        shell: true,
        stdio: "ignore",
      });
      if (!(await waitForServer(90_000))) throw new Error(`dev server never answered on ${ORIGIN}`);
    }
    stage("server ready", ORIGIN);

    browser = await chromium.launch({ args: ["--use-angle=d3d11", "--enable-precise-memory-info"] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("pageerror", (error) => {
      failures.push(`page error: ${error.message}`);
      stage("page error", error.message);
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      failures.push(`console error: ${message.text()}`);
      stage("console error", message.text());
    });
    await page.route("**/__voxel_stress_fixture__", (route) => route.fulfill({
      path: MAP_PATH,
      contentType: "application/octet-stream",
      headers: { "cache-control": "no-store" },
    }));
    await page.addInitScript(INSTALL_DIRECTORY_PICKER, { directoryName: DIRECTORY_NAME });
    await page.goto(ORIGIN, { timeout: NAVIGATION_MS, waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
    stage("app ready");
    await page.evaluate(async () => {
      const { useSettingsStore } = await import("/src/state/settingsStore.ts");
      useSettingsStore.getState().patch({ autoSave: false });
    });
    if (CLOSE_WORKSPACE_FOR_PROBE) {
      await page.evaluate(async () => {
        const { useWorkspaceStore } = await import("/src/state/workspaceStore.ts");
        useWorkspaceStore.getState().setPanelOpen(false);
      });
    }

    const seedStarted = Date.now();
    await page.evaluate(async ({ fixtureUrl, mapName, directoryName }) => {
      const response = await fetch(fixtureUrl);
      if (!response.ok || !response.body) throw new Error(`fixture fetch failed: ${response.status}`);
      const opfs = await navigator.storage.getDirectory();
      const directory = await opfs.getDirectoryHandle(directoryName, { create: true });
      const file = await directory.getFileHandle(mapName, { create: true });
      const writable = await file.createWritable();
      await response.body.pipeTo(writable);
    }, { fixtureUrl: FIXTURE_URL, mapName: MAP_NAME, directoryName: DIRECTORY_NAME });
    const opfsSeedMs = Date.now() - seedStarted;
    stage("fixture seeded", `${opfsSeedMs}ms`);

    await page.locator('.top-toolbar .tool-button[aria-label="地图目录"]').click();
    await page.waitForSelector(".map-dialog", { timeout: 30_000 });
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    const rootRow = page.locator(".map-dialog .source-row--directory").filter({ hasText: DIRECTORY_NAME });
    await rootRow.waitFor({ timeout: 30_000 });
    await rootRow.locator(".table-command").click();
    const sourceRow = page.locator(".map-dialog .source-row--file").filter({ hasText: MAP_NAME });
    await sourceRow.waitFor({ timeout: 60_000 });

    const importStarted = Date.now();
    await sourceRow.locator(".table-command").click();
    const canvas = page.locator("canvas.scene-canvas");
    const waitForVoxelSettled = async (label, timeout = SETTLE_MS) => {
      try {
        await page.waitForFunction(() => {
          const data = document.querySelector("canvas.scene-canvas")?.dataset;
          if (!data || Number(data.voxelActors) < 600_000) return false;
          return data.voxelSettled === "true"
            && Number(data.voxelExpectedChunks) > 0
            && data.voxelChunks === data.voxelExpectedChunks
            && Number(data.pendingUploadBytes) === 0
            && Number(data.pendingVoxelGroups) === 0
            && Number(data.pendingVoxelMeshes) === 0
            && Number(data.staleVoxelChunks) === 0;
        }, undefined, { timeout, polling: 250 });
      } catch (error) {
        const diagnostics = await canvas.evaluate((element) => ({ ...element.dataset }));
        throw new Error(`${label} voxel settle timed out: ${JSON.stringify(diagnostics)}`, { cause: error });
      }
    };
    await canvas.waitFor({ state: "visible", timeout: NAVIGATION_MS });
    await page.waitForFunction(
      () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
      undefined,
      { timeout: NAVIGATION_MS },
    );
    const sceneReadyMs = Date.now() - importStarted;
    stage("scene ready", `${sceneReadyMs}ms`);

    await waitForVoxelSettled("initial");
    const voxelSettledMs = Date.now() - importStarted;
    stage("initial voxel settled", `${voxelSettledMs}ms`);
    await page.waitForTimeout(500);
    const settledPasses = await canvas.evaluate((element) => ({
      shadow: Number(element.dataset.shadowPassDraws ?? 0),
      depth: Number(element.dataset.depthPassDraws ?? 0),
      ao: Number(element.dataset.aoPassDraws ?? 0),
    }));

    await canvas.click({ position: { x: 40, y: 40 } });
    await page.keyboard.press("Home");
    await page.waitForTimeout(1_500);
    const staticFrameSample = await sampleFrames(page);
    stage("static frames sampled", `${staticFrameSample.fps.toFixed(2)} FPS`);
    const beforeEditPasses = await canvas.evaluate((element) => ({
      shadow: Number(element.dataset.shadowPassDraws ?? 0),
      depth: Number(element.dataset.depthPassDraws ?? 0),
      ao: Number(element.dataset.aoPassDraws ?? 0),
      voxelAux: Number(element.dataset.voxelAuxPassRefreshes ?? 0),
      immediateEdit: Number(element.dataset.immediateEditGeometryRefreshes ?? 0),
      geometry: Number(element.dataset.geometryRevision ?? 0),
    }));
    const beforeEditVoxel = await canvas.evaluate((element) => ({ ...element.dataset }));
    const beforeEditStatus = ((await page.locator(".status-bar").textContent()) ?? "").replace(/\s+/g, " ");
    const beforeEditImage = decodePng(await canvas.screenshot());

    await page.evaluate(async ({ editUnitLimit }) => {
      const [{ useEditorStore }, { runRegionActionJob }] = await Promise.all([
        import("/src/state/editorStore.ts"),
        import("/src/editor/regionAction.ts"),
      ]);
      const state = useEditorStore.getState();
      const model = state.model;
      if (!model) throw new Error("the stress scene has no editor model");
      const { x, y, z } = model.bounds;
      const limitedZ = z;
      const limitedX = editUnitLimit > 0 ? Math.min(x, Math.ceil(editUnitLimit / limitedZ)) : x;
      const limitedY = editUnitLimit > 0
        ? Math.min(y, Math.ceil(editUnitLimit / (limitedX * limitedZ)))
        : y;
      const region = {
        min: [0, 0, 0],
        max: [limitedX - 1, limitedY - 1, limitedZ - 1],
      };
      const sceneCanvas = document.querySelector("canvas.scene-canvas");
      if (!sceneCanvas) throw new Error("the stress scene canvas disappeared");
      if (!state.beginEditJob(model)) throw new Error("the editor refused the stress edit job");
      window.__voxelStressSawBusy = sceneCanvas.dataset.voxelSettled === "false";
      window.__voxelStressObserver = new MutationObserver(() => {
        if (sceneCanvas.dataset.voxelSettled === "false") window.__voxelStressSawBusy = true;
      });
      window.__voxelStressObserver.observe(sceneCanvas, {
        attributes: true,
        attributeFilter: ["data-voxel-settled"],
      });
      const startedAt = performance.now();
      window.__voxelStressEdit = { done: false };
      window.__voxelStressEditFrames = null;
      {
        const intervals = [];
        let previous = startedAt;
        let doneFrameSeen = false;
        const tick = (now) => {
          intervals.push(now - previous);
          previous = now;
          if (!window.__voxelStressEdit?.done || !doneFrameSeen) {
            if (window.__voxelStressEdit?.done) doneFrameSeen = true;
            requestAnimationFrame(tick);
            return;
          }
          const sorted = [...intervals].sort((left, right) => left - right);
          const percentile = (value) => sorted[
            Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * value) - 1))
          ] ?? 0;
          const elapsed = intervals.reduce((sum, value) => sum + value, 0);
          window.__voxelStressEditFrames = {
            elapsedMs: elapsed,
            frames: intervals.length,
            fps: intervals.length * 1000 / Math.max(1, elapsed),
            meanFrameMs: elapsed / Math.max(1, intervals.length),
            p50FrameMs: percentile(0.5),
            p95FrameMs: percentile(0.95),
            p99FrameMs: percentile(0.99),
            maxFrameMs: sorted[sorted.length - 1] ?? 0,
            framesOver50Ms: intervals.filter((value) => value > 50).length,
            framesOver100Ms: intervals.filter((value) => value > 100).length,
          };
        };
        requestAnimationFrame(tick);
      }
      void (async () => {
        let result = null;
        let error = null;
        try {
          const jobResult = await runRegionActionJob(model, region, { action: "paint", color: [17, 203, 91] }, {
            publish: () => {
              const current = useEditorStore.getState();
              if (!current.publishEditJob(model)) throw new Error("the stress edit lost model ownership");
            },
          });
          if (jobResult) {
            result = {
              status: jobResult.status,
              processedUnits: jobResult.processedUnits,
              totalUnits: jobResult.totalUnits,
              chunks: jobResult.chunks,
              streamed: jobResult.streamed,
            };
            if (jobResult.status === "failed") {
              error = jobResult.error instanceof Error ? jobResult.error.message : String(jobResult.error);
            }
          }
        } catch (caught) {
          error = caught instanceof Error ? caught.message : String(caught);
        } finally {
          useEditorStore.getState().endEditJob(model);
        }
        window.__voxelStressEdit = {
          done: true,
          elapsedMs: performance.now() - startedAt,
          result,
          error,
        };
      })();
    }, { editUnitLimit: EDIT_UNIT_LIMIT });
    stage("edit started");
    await page.waitForFunction(
      () => window.__voxelStressEdit?.done === true && window.__voxelStressEditFrames !== null,
      undefined,
      { timeout: SETTLE_MS, polling: 100 },
    );
    const { editJob, editFrameSample } = await page.evaluate(() => ({
      editJob: window.__voxelStressEdit,
      editFrameSample: window.__voxelStressEditFrames,
    }));
    stage(
      "edit completed",
      `${editJob?.elapsedMs?.toFixed?.(1) ?? "?"}ms, ${editFrameSample?.fps?.toFixed?.(2) ?? "?"} FPS`,
    );
    if (editJob?.result?.status !== "completed") {
      throw new Error(`large paint ended with ${editJob?.result?.status ?? "unknown"}: ${editJob?.error ?? ""}`);
    }
    const editSawVoxelBusy = await page.evaluate(() => window.__voxelStressSawBusy === true);
    const editSettleStarted = Date.now();
    await waitForVoxelSettled("post-edit", 15_000);
    const editVoxelSettleMs = Date.now() - editSettleStarted;
    stage("post-edit voxel settled", `${editVoxelSettleMs}ms`);
    await page.evaluate(() => window.__voxelStressObserver?.disconnect());
    await page.waitForTimeout(500);
    const editedImage = decodePng(await canvas.screenshot());
    const editDifference = frameDifference(editedImage, beforeEditImage);

    const statusText = ((await page.locator(".status-bar").textContent()) ?? "").replace(/\s+/g, " ");
    const drawCalls = Number(statusText.match(/draw ([\d,]+)/)?.[1].replace(/,/g, "") ?? -1);
    const triangles = Number(statusText.match(/tris ([\d,]+)/)?.[1].replace(/,/g, "") ?? -1);
    const voxel = await canvas.evaluate((element) => ({ ...element.dataset }));
    const gpu = await page.evaluate(async () => {
      const { gpuReport } = await import("/src/scene/gpuSupport.ts");
      return gpuReport();
    });
    const heap = await page.evaluate(() => {
      const memory = performance.memory;
      return memory ? {
        usedBytes: memory.usedJSHeapSize,
        totalBytes: memory.totalJSHeapSize,
        limitBytes: memory.jsHeapSizeLimit,
      } : null;
    });
    const voxelActors = Number(voxel.voxelActors);
    const stressProfile = voxelActors >= 1_000_000 ? "full-size" : "legacy";

    // The toolbar's Actor switch became the per-selection 临时显示开关; the
    // whole-layer switch it used to be survives as viewer state for this probe.
    const setActorsVisible = (visible) => page.evaluate(async (value) => {
      const { useViewerStore } = await import("/src/state/viewerStore.ts");
      useViewerStore.getState().setActorsVisible(value);
    }, visible);
    const hiddenImage = decodePng(await (async () => {
      await setActorsVisible(false);
      await page.waitForTimeout(400);
      return canvas.screenshot();
    })());
    await setActorsVisible(true);
    await page.waitForTimeout(400);
    const visibleBuffer = await canvas.screenshot();
    const visibleImage = decodePng(visibleBuffer);
    const pixels = inspectFrame(visibleImage);
    const actorDifference = frameDifference(visibleImage, hiddenImage);

    const screenshotPath = resolve(SHOTS, "voxel-stress.png");
    writeFileSync(screenshotPath, visibleBuffer);
    metrics = {
      map: MAP_PATH,
      profile: stressProfile,
      opfsSeedMs,
      sceneReadyMs,
      voxelSettledMs,
      gpuAccelerated: voxel.gpuAccelerated === "true",
      gpuStatus: gpu.status,
      gpuAdapter: gpu.adapter,
      voxelActors,
      initialVoxelChunks: Number(beforeEditVoxel.voxelChunks),
      initialVoxelPages: Number(beforeEditVoxel.voxelPages),
      initialTriangles: Number(beforeEditStatus.match(/tris ([\d,]+)/)?.[1].replace(/,/g, "") ?? -1),
      voxelChunks: Number(voxel.voxelChunks),
      voxelExpectedChunks: Number(voxel.voxelExpectedChunks),
      voxelPages: Number(voxel.voxelPages),
      pendingUploadBytes: Number(voxel.pendingUploadBytes),
      pendingVoxelGroups: Number(voxel.pendingVoxelGroups),
      pendingVoxelMeshes: Number(voxel.pendingVoxelMeshes),
      staleVoxelChunks: Number(voxel.staleVoxelChunks),
      shadowPassDraws: Number(voxel.shadowPassDraws),
      depthPassDraws: Number(voxel.depthPassDraws),
      aoPassDraws: Number(voxel.aoPassDraws),
      editShadowPassDraws: Number(voxel.shadowPassDraws) - beforeEditPasses.shadow,
      editDepthPassDraws: Number(voxel.depthPassDraws) - beforeEditPasses.depth,
      editAoPassDraws: Number(voxel.aoPassDraws) - beforeEditPasses.ao,
      editVoxelAuxPassRefreshes: Number(voxel.voxelAuxPassRefreshes) - beforeEditPasses.voxelAux,
      editImmediateGeometryRefreshes: Number(voxel.immediateEditGeometryRefreshes) - beforeEditPasses.immediateEdit,
      editGeometryRevisions: Number(voxel.geometryRevision) - beforeEditPasses.geometry,
      voxelEditJobActive: voxel.voxelEditJobActive === "true",
      staticShadowPassDraws: beforeEditPasses.shadow - settledPasses.shadow,
      staticDepthPassDraws: beforeEditPasses.depth - settledPasses.depth,
      staticAoPassDraws: beforeEditPasses.ao - settledPasses.ao,
      voxelSettled: voxel.voxelSettled === "true",
      drawCalls,
      triangles,
      jsHeapUsedBytes: heap?.usedBytes ?? null,
      jsHeapTotalBytes: heap?.totalBytes ?? null,
      jsHeapLimitBytes: heap?.limitBytes ?? null,
      staticFrames: staticFrameSample.frames,
      staticFps: staticFrameSample.fps,
      staticMeanFrameMs: staticFrameSample.meanFrameMs,
      staticP50FrameMs: staticFrameSample.p50FrameMs,
      staticP95FrameMs: staticFrameSample.p95FrameMs,
      staticP99FrameMs: staticFrameSample.p99FrameMs,
      staticMaxFrameMs: staticFrameSample.maxFrameMs,
      staticFramesOver50Ms: staticFrameSample.framesOver50Ms,
      staticFramesOver100Ms: staticFrameSample.framesOver100Ms,
      editJobElapsedMs: editJob?.elapsedMs ?? -1,
      editJobStatus: editJob?.result?.status ?? (editJob?.error ? "failed" : "unknown"),
      editProcessedUnits: editJob?.result?.processedUnits ?? 0,
      editTotalUnits: editJob?.result?.totalUnits ?? 0,
      editChunks: editJob?.result?.chunks ?? 0,
      editStreamed: editJob?.result?.streamed === true,
      editSawVoxelBusy,
      editVoxelSettleMs,
      editFrameElapsedMs: editFrameSample.elapsedMs,
      editFrames: editFrameSample.frames,
      editFps: editFrameSample.fps,
      editMeanFrameMs: editFrameSample.meanFrameMs,
      editP50FrameMs: editFrameSample.p50FrameMs,
      editP95FrameMs: editFrameSample.p95FrameMs,
      editP99FrameMs: editFrameSample.p99FrameMs,
      editMaxFrameMs: editFrameSample.maxFrameMs,
      editFramesOver50Ms: editFrameSample.framesOver50Ms,
      editFramesOver100Ms: editFrameSample.framesOver100Ms,
      editChangedFraction: editDifference.changedFraction,
      editMeanPixelDelta: editDifference.meanDelta,
      ...pixels,
      actorChangedFraction: actorDifference.changedFraction,
      actorMeanPixelDelta: actorDifference.meanDelta,
      screenshotPath,
    };

    check(metrics.gpuAccelerated && metrics.gpuStatus === "hardware", `benchmark did not get a hardware GPU (${metrics.gpuAdapter ?? metrics.gpuStatus})`);
    check(metrics.voxelActors >= 600_000, `only ${metrics.voxelActors} actors entered the voxel path`);
    check(metrics.voxelChunks === metrics.voxelExpectedChunks, `only ${metrics.voxelChunks}/${metrics.voxelExpectedChunks} chunks committed`);
    check(metrics.voxelPages > 0, "the voxel renderer committed no GPU pages");
    check(metrics.pendingUploadBytes === 0, `${metrics.pendingUploadBytes} upload bytes remained after settling`);
    check(metrics.pendingVoxelGroups === 0, `${metrics.pendingVoxelGroups} voxel groups remained after settling`);
    check(metrics.pendingVoxelMeshes === 0, `${metrics.pendingVoxelMeshes} voxel meshes remained after settling`);
    check(metrics.staleVoxelChunks === 0, `${metrics.staleVoxelChunks} stale voxel chunks remained after settling`);
    check(metrics.voxelSettled, "voxel diagnostics regressed to unsettled before metrics were captured");
    check(metrics.drawCalls > 0 && metrics.drawCalls < 5_000, `unexpected draw count ${metrics.drawCalls}`);
    check(metrics.triangles > 0, "the settled scene rendered no triangles");
    check(metrics.staticFrames >= 30, `only ${metrics.staticFrames} static animation frames were sampled`);
    check(metrics.editFrames >= 30, `only ${metrics.editFrames} editing animation frames were sampled`);
    check(metrics.editJobStatus === "completed", `large paint ended with ${metrics.editJobStatus}: ${editJob?.error ?? ""}`);
    check(metrics.editProcessedUnits >= 50_000, `large paint processed only ${metrics.editProcessedUnits} cells`);
    check(metrics.editProcessedUnits === metrics.editTotalUnits, `large paint stopped at ${metrics.editProcessedUnits}/${metrics.editTotalUnits} cells`);
    check(metrics.editStreamed, "large paint did not exercise the cooperative edit runner");
    const editAuxPassLimit = Math.ceil((metrics.editFrameElapsedMs + metrics.editVoxelSettleMs) / 250) + 5;
    check(metrics.staticShadowPassDraws <= 3, `static sample redrew shadows ${metrics.staticShadowPassDraws} times`);
    check(metrics.staticDepthPassDraws <= 3, `static sample redrew depth ${metrics.staticDepthPassDraws} times`);
    check(metrics.staticAoPassDraws <= 3, `static sample redrew AO ${metrics.staticAoPassDraws} times`);
    check(metrics.editShadowPassDraws <= editAuxPassLimit, `edit redrew shadows ${metrics.editShadowPassDraws}/${editAuxPassLimit} times`);
    check(metrics.editDepthPassDraws <= editAuxPassLimit, `edit redrew depth ${metrics.editDepthPassDraws}/${editAuxPassLimit} times`);
    check(metrics.editAoPassDraws <= editAuxPassLimit, `edit redrew AO ${metrics.editAoPassDraws}/${editAuxPassLimit} times`);
    check(metrics.editChangedFraction > 0.005, `paint changed only ${(metrics.editChangedFraction * 100).toFixed(2)}% of pixels`);
    check(metrics.nonBlackFraction > 0.1, `canvas is nearly black (${(metrics.nonBlackFraction * 100).toFixed(1)}% non-black)`);
    check(metrics.luminanceDeviation > 2, `canvas has almost no pixel variation (${metrics.luminanceDeviation.toFixed(2)})`);
    check(metrics.actorChangedFraction > 0.005, `actor visibility changed only ${(metrics.actorChangedFraction * 100).toFixed(2)}% of pixels`);

    if (stressProfile === "full-size") {
      check(metrics.sceneReadyMs <= 20_000, `full-size scene ready took ${metrics.sceneReadyMs}ms`);
      check(metrics.voxelSettledMs <= 25_000, `full-size initial voxel settle took ${metrics.voxelSettledMs}ms`);
      check(metrics.drawCalls <= 300, `full-size draw calls regressed to ${metrics.drawCalls}`);
      check(metrics.jsHeapUsedBytes === null || metrics.jsHeapUsedBytes <= 1280 * 1024 ** 2, `full-size JS heap regressed to ${metrics.jsHeapUsedBytes} bytes`);
      check(metrics.staticFps >= 40, `full-size static FPS regressed to ${metrics.staticFps.toFixed(2)}`);
      check(metrics.staticP95FrameMs <= 40, `full-size static P95 regressed to ${metrics.staticP95FrameMs.toFixed(1)}ms`);
      check(metrics.staticP99FrameMs <= 50, `full-size static P99 regressed to ${metrics.staticP99FrameMs.toFixed(1)}ms`);
      check(metrics.staticFramesOver100Ms === 0, `full-size static sample had ${metrics.staticFramesOver100Ms} frames over 100ms`);
      check(!metrics.voxelEditJobActive, "full-size edit job remained active after settling");
      check(metrics.editVoxelAuxPassRefreshes > 0, "full-size paint never refreshed voxel auxiliary passes");
      check(metrics.editJobElapsedMs <= 4_000, `full-size paint took ${metrics.editJobElapsedMs.toFixed(1)}ms`);
      check(metrics.editJobElapsedMs + metrics.editVoxelSettleMs <= 5_000, `full-size edit plus voxel settle took ${(metrics.editJobElapsedMs + metrics.editVoxelSettleMs).toFixed(1)}ms`);
      check(metrics.editFps >= 15, `full-size active edit FPS regressed to ${metrics.editFps.toFixed(2)}`);
      check(metrics.editP95FrameMs <= 125, `full-size active edit P95 regressed to ${metrics.editP95FrameMs.toFixed(1)}ms`);
      check(metrics.editP99FrameMs <= 150, `full-size active edit P99 regressed to ${metrics.editP99FrameMs.toFixed(1)}ms`);
      check(metrics.editFramesOver100Ms <= 2, `full-size active edit had ${metrics.editFramesOver100Ms} frames over 100ms`);
    } else {
      check(metrics.voxelSettledMs <= 15_000, `initial voxel settle took ${metrics.voxelSettledMs}ms`);
      check(metrics.voxelPages >= 300 && metrics.voxelPages <= 450, `unexpected voxel page count ${metrics.voxelPages}`);
      check(metrics.drawCalls <= 250, `draw calls regressed to ${metrics.drawCalls}`);
      check(metrics.triangles >= 350_000 && metrics.triangles <= 550_000, `unexpected triangle count ${metrics.triangles}`);
      check(metrics.jsHeapUsedBytes === null || metrics.jsHeapUsedBytes <= 1024 ** 3, `JS heap regressed to ${metrics.jsHeapUsedBytes} bytes`);
      check(metrics.staticFps >= 58, `static FPS regressed to ${metrics.staticFps.toFixed(2)}`);
      check(metrics.staticP95FrameMs <= 18.5, `static P95 regressed to ${metrics.staticP95FrameMs.toFixed(1)}ms`);
      check(metrics.staticP99FrameMs <= 25, `static P99 regressed to ${metrics.staticP99FrameMs.toFixed(1)}ms`);
      check(metrics.staticFramesOver100Ms === 0, `static sample had ${metrics.staticFramesOver100Ms} frames over 100ms`);
      check(metrics.editTotalUnits === 684_531, `full-map paint walked ${metrics.editTotalUnits} units instead of 684531 actors`);
      check(metrics.editJobElapsedMs <= 8_000, `full-map paint took ${metrics.editJobElapsedMs.toFixed(1)}ms`);
      check(metrics.editJobElapsedMs + metrics.editVoxelSettleMs <= 8_000, `edit plus voxel settle took ${(metrics.editJobElapsedMs + metrics.editVoxelSettleMs).toFixed(1)}ms`);
      check(metrics.editFps >= metrics.staticFps * 0.9, `active edit FPS ${metrics.editFps.toFixed(2)} fell below 90% of static`);
      check(metrics.editP95FrameMs <= 25, `active edit P95 regressed to ${metrics.editP95FrameMs.toFixed(1)}ms`);
      check(metrics.editP99FrameMs <= 40, `active edit P99 regressed to ${metrics.editP99FrameMs.toFixed(1)}ms`);
      check(metrics.editFramesOver50Ms <= 2, `active edit had ${metrics.editFramesOver50Ms} frames over 50ms`);
      check(metrics.editFramesOver100Ms === 0, `active edit had ${metrics.editFramesOver100Ms} frames over 100ms`);
    }

    writeFileSync(resolve(SHOTS, "voxel-stress-metrics.json"), `${JSON.stringify(metrics, null, 2)}\n`);
    console.log(JSON.stringify(metrics, null, 2));
    if (failures.length) {
      console.error(`\n${failures.length} failure(s):`);
      for (const failure of failures) console.error(` - ${failure}`);
      process.exitCode = 1;
    }
  } finally {
    await browser?.close();
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
