/**
 * Verify that real UI saves obtain permission before expensive encoding.
 * Uses an isolated OPFS directory, a permission prompt that requires actual
 * browser user activation, and an encode delay until that activation expires.
 * The permission API is simulated; file writes and CUGC validation are real.
 *
 *   node e2e/save-preflight.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.E2E_PORT ?? 5198);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ROOT = "Save_Preflight_E2E";
const NAME = "SavePreflight";
const FILE = `${NAME}.cugc`;
const SHOTS = resolve(HERE, "../.e2e-shots");

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(ORIGIN, { method: "HEAD" })).status < 500) return true;
    } catch { /* Wait for the task-owned server. */ }
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

async function main() {
  let server;
  let browser;
  let page;
  const browserLog = [];
  mkdirSync(SHOTS, { recursive: true });
  try {
    if (!await waitForServer(1_000)) {
      server = spawn(process.execPath, [resolve(HERE, "../node_modules/vite/bin/vite.js"),
        "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"],
      { cwd: resolve(HERE, ".."), stdio: "ignore" });
      assert(await waitForServer(90_000), "Development server did not start");
    }
    browser = await chromium.launch({
      channel: process.env.E2E_BROWSER_CHANNEL || undefined,
      args: ["--use-angle=d3d11"],
    });
    page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    page.setDefaultTimeout(30_000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => browserLog.push({ type: message.type(), text: message.text() }));
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) browserLog.push({ type: "navigation", url: frame.url() });
    });
    await page.addInitScript(({ rootName, fileName }) => {
      const probe = window.__saveProbe = { permission: "granted", allow: true, delay: false, events: [] };
      FileSystemHandle.prototype.queryPermission = async ({ mode = "read" } = {}) =>
        mode === "readwrite" ? probe.permission : "granted";
      FileSystemHandle.prototype.requestPermission = async ({ mode = "read" } = {}) => {
        if (mode !== "readwrite" || probe.permission === "granted") return "granted";
        probe.events.push({ type: "permission", active: navigator.userActivation.isActive });
        if (!navigator.userActivation.isActive) throw new DOMException("User activation is required", "SecurityError");
        if (!probe.allow) return "denied";
        probe.permission = "granted";
        return "granted";
      };
      window.showDirectoryPicker = async () => (await navigator.storage.getDirectory())
        .getDirectoryHandle(rootName, { create: true });
      const postMessage = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (...args) {
        if (args[0]?.job?.type !== "encode") return postMessage.apply(this, args);
        probe.events.push({ type: "encode" });
        if (!probe.delay) return postMessage.apply(this, args);
        const started = performance.now();
        const dispatch = () => {
          if (navigator.userActivation.isActive && performance.now() - started < 15_000) {
            setTimeout(dispatch, 100);
            return;
          }
          probe.events.push({ type: "encode-dispatch", active: navigator.userActivation.isActive,
            delayMs: Math.round(performance.now() - started) });
          console.info("[save-preflight] encode-dispatch");
          postMessage.apply(this, args);
        };
        setTimeout(dispatch, 100);
      };
      const createWritable = FileSystemFileHandle.prototype.createWritable;
      FileSystemFileHandle.prototype.createWritable = function (...args) {
        if (this.name === fileName) probe.events.push({ type: "write" });
        return createWritable.apply(this, args);
      };
      localStorage.setItem("map-engine.settings.v2", JSON.stringify({
        state: { settings: { autoSave: false } }, version: 2,
      }));
    }, { rootName: ROOT, fileName: FILE });
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await page.waitForSelector(".app-shell", { timeout: 120_000 });

    const resetProbe = (allow, delay = false) => page.evaluate(({ allow, delay }) => {
      Object.assign(window.__saveProbe, { permission: "prompt", allow, delay, events: [] });
    }, { allow, delay });
    const events = () => page.evaluate(() => window.__saveProbe.events);
    const savedFile = () => page.evaluate(async ({ rootName, fileName }) => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName);
      try {
        const bytes = new Uint8Array(await (await (await root.getFileHandle(fileName)).getFile()).arrayBuffer());
        const { verifyCugcCandidate } = await import("/src/project/cugc.ts");
        const identity = await verifyCugcCandidate(bytes);
        const hash = await crypto.subtle.digest("SHA-256", bytes);
        return { identity, byteLength: bytes.byteLength,
          hash: Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("") };
      } catch (error) {
        if (error.name === "NotFoundError") return null;
        throw error;
      }
    }, { rootName: ROOT, fileName: FILE });
    const waitClean = () => page.waitForFunction((name) => [...document.querySelectorAll(".map-tab")]
      .some((tab) => tab.classList.contains("is-active") && !tab.classList.contains("is-dirty")
        && tab.querySelector(".map-tab-name")?.textContent?.trim() === name), NAME);
    const assertPreparedBeforeEncoding = (trace) => {
      const types = trace.map((event) => event.type);
      assert(types.indexOf("permission") >= 0 && types.indexOf("permission") < types.indexOf("encode"),
        `Permission was not obtained before encoding: ${JSON.stringify(trace)}`);
      assert.equal(trace.find((event) => event.type === "permission").active, true);
      assert.equal(trace.find((event) => event.type === "encode-dispatch").active, false);
      assert(types.indexOf("write") > types.indexOf("encode-dispatch"));
      assert.equal(types.filter((type) => type === "permission").length, 1);
    };

    // Create through the actual UI; a rejected permission must avoid encoding.
    await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
    await page.getByRole("menuitem", { name: "打开项目", exact: true }).click();
    await page.locator(".map-dialog .dialog-footer .primary-command").click();
    await page.locator(`.map-dialog .source-table strong:text-is("${ROOT}")`).waitFor();
    await page.locator(".map-dialog .dialog-header .icon-button").click();
    await page.locator(`.workspace-tree .tree-row:has(.tree-label:text-is("${ROOT}"))`).click({ button: "right" });
    await page.locator('.tree-menu .tree-menu-item:has-text("新建项目")').click();
    await page.locator('.create-project-dialog .primary-command:text-is("下一步：地图参数")').click();
    await page.fill('.create-project-dialog input[type="text"]', NAME);
    await resetProbe(false);
    await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
    await page.waitForFunction(() => document.querySelector(".error-state")?.textContent?.includes("读写权限"));
    assert.deepEqual((await events()).map((event) => event.type), ["permission"]);
    assert.equal(await savedFile(), null);

    // The same new project succeeds even when encoding outlives the click.
    await resetProbe(true, true);
    // Playwright evaluations can renew activation in Chromium. Listen from
    // Node without polling the page until the delayed worker dispatch occurs.
    const creationDispatched = page.waitForEvent("console", {
      predicate: (message) => message.text() === "[save-preflight] encode-dispatch",
    });
    await Promise.all([
      creationDispatched,
      page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click(),
    ]);
    await page.locator(".create-project-dialog").waitFor({ state: "detached" });
    await waitClean();
    const creationTrace = await events();
    assertPreparedBeforeEncoding(creationTrace);
    const before = await savedFile();
    assert(before);

    // Stage a real edit, then check that a denied overwrite leaves disk intact.
    await page.locator('.top-toolbar .tool-button[aria-label="地图设置"]').click();
    const size = page.locator('.map-settings-dialog .map-setting:has(> .map-setting-head > label:text-is("地图尺寸")) select');
    await size.selectOption(await size.inputValue() === "3" ? "2" : "3");
    await page.locator(".map-settings-dialog .dialog-footer .primary-command").click();
    await page.locator(".map-tab.is-active.is-dirty").waitFor();
    await resetProbe(false);
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => document.querySelector(".error-state")?.textContent?.includes("读写权限"));
    assert.deepEqual((await events()).map((event) => event.type), ["permission"]);
    assert.equal((await savedFile()).hash, before.hash);
    assert.equal(await page.locator(".map-tab.is-active.is-dirty").count(), 1);

    // Reauthorize, finish the delayed save, and verify the actual on-disk CUGC.
    await resetProbe(true, true);
    const overwriteDispatched = page.waitForEvent("console", {
      predicate: (message) => message.text() === "[save-preflight] encode-dispatch",
    });
    await Promise.all([overwriteDispatched, page.keyboard.press("Control+s")]);
    await waitClean();
    const overwriteTrace = await events();
    assertPreparedBeforeEncoding(overwriteTrace);
    const after = await savedFile();
    assert.notEqual(after.hash, before.hash);
    assert(after.identity.persistedRevision > before.identity.persistedRevision);
    assert.deepEqual(pageErrors, []);
    writeFileSync(resolve(SHOTS, "save-preflight.json"), JSON.stringify({
      creationTrace, overwriteTrace, before, after, pageErrors,
    }, null, 2));
    console.log("save preflight: rejected creation/overwrite avoid encoding and disk changes; authorized saves survive expired activation and verify on disk");
  } catch (error) {
    if (page) {
      await page.screenshot({ path: resolve(SHOTS, "save-preflight-failed.png") }).catch(() => {});
      const state = await page.evaluate(async (rootName) => {
        const { useViewerStore } = await import("/src/state/viewerStore.ts");
        const { phase, error, currentMap } = useViewerStore.getState();
        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName);
        const files = [];
        for await (const [name] of root.entries()) files.push(name);
        return { probe: window.__saveProbe, phase, error, sceneKey: currentMap?.sceneKey,
          files, ui: document.body.innerText };
      }, ROOT).catch((diagnosticError) => ({ error: diagnosticError.message }));
      writeFileSync(resolve(SHOTS, "save-preflight-failed.json"), JSON.stringify({ state, browserLog }, null, 2));
      console.error(JSON.stringify({ state, browserLog }, null, 2));
    }
    throw error;
  } finally {
    try {
      await browser?.close();
    } finally {
      if (server?.pid) {
        if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(server.pid), "/t", "/f"], { stdio: "ignore" });
        else server.kill();
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
