/**
 * Real browser -> local WebSocket -> Python MCP integration smoke test.
 *
 * Requires the existing encrypted WASM build and a running Vite server.
 * A fresh browser profile owns the OPFS map; no user directory is accessed.
 *
 *   E2E_PORT=5178 node e2e/mcp-bridge.mjs
 *   MCP_E2E_REPO=<absolute-mcp-repository> E2E_PORT=5178 node e2e/mcp-bridge.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const MCP_REPO = resolve(process.env.MCP_E2E_REPO ?? resolve(REPO, "../CalabiYau_map_engine_mcp"));
const PYTHON = resolve(MCP_REPO, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
const HELPER = resolve(MCP_REPO, "examples/browser_smoke.py");
const PORT = Number(process.env.E2E_PORT ?? 5178);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const BRIDGE_PORT = Number(process.env.MCP_E2E_PORT ?? 18765);
const BRIDGE_HTTP = `http://127.0.0.1:${BRIDGE_PORT}`;
const BRIDGE_URL = `ws://127.0.0.1:${BRIDGE_PORT}/bridge`;
const CONFIG_DIR = resolve(MCP_REPO, ".local/e2e");
const SHOTS = resolve(REPO, ".e2e-shots/mcp-bridge");
const ROOT_NAME = "MCP_Bridge_E2E";
const PROJECT_NAME = "MCP Bridge Smoke";
const NAVIGATION_MS = 120_000;

const SEED = () => {
  const prototype = FileSystemHandle.prototype;
  if (!prototype.queryPermission) {
    prototype.queryPermission = async () => "granted";
    prototype.requestPermission = async () => "granted";
  }
  window.showDirectoryPicker = async () => {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle("MCP_Bridge_E2E", { create: true });
  };
};

async function waitForUrl(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      // The owned process may not be listening yet.
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  return false;
}

function stopOwnedServer(server) {
  if (!server?.pid || server.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(server.pid), "/t", "/f"], { stdio: "ignore" });
  } else {
    server.kill("SIGTERM");
  }
}

async function createIsolatedProject(page) {
  await page.locator('.top-toolbar .tool-button[aria-label="文件"]').click();
  await page.getByRole("menuitem", { name: "打开项目", exact: true }).click();
  await page.waitForSelector(".map-dialog", { timeout: 30_000 });
  await page.locator(".map-dialog .dialog-footer .primary-command").click();
  await page.waitForSelector(`.map-dialog .source-table >> text=${ROOT_NAME}`, { timeout: 30_000 });
  await page.locator(".map-dialog .dialog-header .icon-button").click();
  await page.waitForSelector(".map-dialog", { state: "detached", timeout: 15_000 });
  const rootRow = page.locator(
    `.workspace-panel .workspace-tree .tree-row:has(.tree-label:text-is("${ROOT_NAME}"))`,
  );
  await rootRow.click({ button: "right" });
  await page.locator('.tree-menu .tree-menu-item:has-text("新建项目")').click();
  await page.locator('.create-project-dialog .primary-command:text-is("下一步：地图参数")').click();
  await page.fill('.create-project-dialog input[type="text"]', PROJECT_NAME);
  await page.locator('.create-project-dialog .primary-command:text-is("创建并打开")').click();
  await page.waitForSelector(".create-project-dialog", { state: "detached", timeout: NAVIGATION_MS });
  await page.waitForSelector(`.map-tab.is-active:has(.map-tab-name:text-is("${PROJECT_NAME}"))`, {
    timeout: NAVIGATION_MS,
  });
  await page.waitForFunction(
    () => document.querySelector(".status-primary")?.textContent?.includes("场景已就绪"),
    undefined,
    { timeout: NAVIGATION_MS },
  );
  const editing = page.locator('.top-toolbar .tool-button[aria-label^="编辑模式"]');
  if (!(await editing.evaluate((element) => element.classList.contains("is-active")))) {
    await editing.click();
  }
  const canvas = page.locator("canvas.scene-canvas");
  await canvas.waitFor({ state: "visible", timeout: 30_000 });
  const bounds = await canvas.boundingBox();
  assert(bounds && bounds.width > 200 && bounds.height > 200, "Map canvas is not visible");
}

async function openMcpSettings(page) {
  await page.locator('.activity-bar button[aria-label="设置"]').click();
  await page.getByRole("dialog", { name: "设置", exact: true }).waitFor();
  await page.locator(".settings-nav").getByRole("button", { name: "MCP", exact: true }).click();
  await page.getByLabel("本机服务地址", { exact: true }).waitFor();
}

async function verifySettingsLayout(page, name) {
  const metrics = await page.locator(".settings-dialog").evaluate((dialog) => {
    const rect = dialog.getBoundingClientRect();
    const pane = dialog.querySelector(".settings-pane");
    const fields = [...dialog.querySelectorAll(".settings-pane input")].map((input) => {
      const bounds = input.getBoundingClientRect();
      return { left: bounds.left, right: bounds.right, width: bounds.width, type: input.type };
    });
    return {
      viewport: { width: innerWidth, height: innerHeight },
      dialog: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
      pane: { clientWidth: pane.clientWidth, scrollWidth: pane.scrollWidth },
      body: { clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth },
      fields,
    };
  });
  assert(metrics.dialog.left >= 0 && metrics.dialog.right <= metrics.viewport.width + 1,
    `${name}: settings dialog escaped the horizontal viewport`);
  assert(metrics.dialog.top >= 0 && metrics.dialog.bottom <= metrics.viewport.height + 1,
    `${name}: settings dialog escaped the vertical viewport`);
  assert(metrics.pane.scrollWidth <= metrics.pane.clientWidth + 1, `${name}: settings pane overflowed horizontally`);
  assert(metrics.body.scrollWidth <= metrics.body.clientWidth + 1, `${name}: document overflowed horizontally`);
  for (const field of metrics.fields) {
    assert(field.left >= metrics.dialog.left && field.right <= metrics.dialog.right + 1,
      `${name}: ${field.type} field escaped its dialog`);
    assert(field.width > 0, `${name}: a connection field is blank-sized`);
  }
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`) });
  return metrics;
}

async function canvasPixels(page) {
  const pixels = await page.locator("canvas.scene-canvas").evaluate((canvas) => (
    new Promise((done) => requestAnimationFrame(() => {
      const sample = document.createElement("canvas");
      sample.width = sample.height = 64;
      const context = sample.getContext("2d");
      context.drawImage(canvas, 0, 0, 64, 64);
      const data = context.getImageData(0, 0, 64, 64).data;
      const colors = new Set();
      for (let index = 0; index < data.length; index += 4) {
        colors.add(`${data[index]},${data[index + 1]},${data[index + 2]},${data[index + 3]}`);
      }
      done({ width: canvas.width, height: canvas.height, distinctColors: colors.size });
    }))
  ));
  assert(pixels.width > 0 && pixels.height > 0 && pixels.distinctColors > 20,
    `The existing map canvas was blank: ${JSON.stringify(pixels)}`);
  return pixels;
}

async function verifyMobileActions(page) {
  const actions = page.locator(".mcp-connection-actions");
  await actions.getByRole("button", { name: "忘记配对", exact: true }).scrollIntoViewIfNeeded();
  const accessible = await actions.evaluate((element) => {
    const pane = element.closest(".settings-pane").getBoundingClientRect();
    return [...element.querySelectorAll("button")].every((button) => {
      const rect = button.getBoundingClientRect();
      return rect.left >= pane.left && rect.right <= pane.right + 1
        && rect.top >= pane.top && rect.bottom <= pane.bottom + 1;
    });
  });
  assert(accessible, "Mobile connect/disconnect/forget buttons could not be scrolled into view");
  await page.screenshot({ path: resolve(SHOTS, "mcp-settings-mobile-actions.png") });
}

async function main() {
  for (const file of [PYTHON, HELPER, resolve(REPO, "src/generated/ugc.pack"), resolve(REPO, "src/generated/packKey.ts")]) {
    assert(existsSync(file), `Required prebuilt dependency is missing: ${file}`);
  }
  assert(await waitForUrl(ORIGIN, 10_000), `Start Vite on ${ORIGIN} before running this scenario`);
  assert(!(await waitForUrl(`${BRIDGE_HTTP}/healthz`, 500)), `Bridge port ${BRIDGE_PORT} is already in use`);
  mkdirSync(SHOTS, { recursive: true });
  let browser = null;
  let server = null;
  let serverLog = "";
  let credentials = null;
  const pageErrors = [];
  const redact = (value) => {
    let text = String(value);
    for (const secret of credentials ? Object.values(credentials) : []) {
      if (typeof secret === "string" && secret) text = text.replaceAll(secret, "[redacted]");
    }
    return text;
  };
  try {
    server = spawn(PYTHON, [
      "-m", "calabiyau_map_engine_mcp", "serve",
      "--transport", "streamable-http",
      "--port", String(BRIDGE_PORT),
      "--allowed-origin", ORIGIN,
      "--config-dir", CONFIG_DIR,
      "--log-level", "warning",
    ], { cwd: MCP_REPO, stdio: ["ignore", "pipe", "pipe"] });
    server.stdout.on("data", (data) => { serverLog = (serverLog + data).slice(-20_000); });
    server.stderr.on("data", (data) => { serverLog = (serverLog + data).slice(-20_000); });
    assert(await waitForUrl(`${BRIDGE_HTTP}/healthz`, 30_000), `Python bridge did not start: ${redact(serverLog)}`);
    credentials = JSON.parse(readFileSync(resolve(CONFIG_DIR, "credentials.json"), "utf8"));

    browser = await chromium.launch({
      channel: process.env.E2E_BROWSER_CHANNEL || undefined,
      args: ["--use-angle=d3d11"],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => pageErrors.push(redact(error.message)));
    page.on("dialog", (dialog) => {
      pageErrors.push(`Unexpected native dialog: ${dialog.type()}`);
      void dialog.dismiss();
    });
    await page.addInitScript(SEED);
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: NAVIGATION_MS });
    await page.waitForSelector(".app-shell", { timeout: NAVIGATION_MS });
    await createIsolatedProject(page);
    await openMcpSettings(page);
    await page.getByLabel("本机服务地址", { exact: true }).fill(BRIDGE_URL);
    await page.getByLabel("配对令牌", { exact: true }).fill(credentials.pairing_token);
    await page.getByRole("button", { name: "连接并配对", exact: true }).click();
    await page.getByRole("status").filter({ hasText: /^已连接$/ }).waitFor({ timeout: 30_000 });

    const desktop = await verifySettingsLayout(page, "mcp-settings-desktop");
    const desktopCanvas = await canvasPixels(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".settings-nav").getByRole("button", { name: "MCP", exact: true }).scrollIntoViewIfNeeded();
    const mobile = await verifySettingsLayout(page, "mcp-settings-mobile");
    const mobileCanvas = await canvasPixels(page);
    await verifyMobileActions(page);
    await page.locator(".settings-pane").evaluate((pane) => { pane.scrollTop = 0; });
    await page.setViewportSize({ width: 844, height: 390 });
    const landscape = await verifySettingsLayout(page, "mcp-settings-landscape");
    const landscapeCanvas = await canvasPixels(page);
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.getByRole("dialog", { name: "设置", exact: true })
      .getByRole("button", { name: "完成", exact: true }).click();

    const helper = spawnSync(PYTHON, [
      HELPER, "--url", `${BRIDGE_HTTP}/mcp`, "--config-dir", CONFIG_DIR,
    ], { cwd: MCP_REPO, encoding: "utf8", timeout: 120_000, maxBuffer: 2_000_000 });
    assert(!helper.error, `MCP SDK helper failed: ${redact(helper.error?.message)}`);
    assert.equal(helper.status, 0,
      `MCP SDK assertions failed:\n${redact(helper.stdout)}\n${redact(helper.stderr)}`);
    let sdk;
    try {
      sdk = JSON.parse(helper.stdout.trim());
    } catch {
      throw new Error(`MCP SDK helper did not return JSON: ${redact(helper.stdout)}`);
    }
    assert.equal(pageErrors.length, 0, pageErrors.join("\n"));
    await page.screenshot({ path: resolve(SHOTS, "mcp-editor-after-sdk.png") });
    const fileFacts = await page.evaluate(async (rootName) => {
      const opfs = await navigator.storage.getDirectory();
      const root = await opfs.getDirectoryHandle(rootName);
      const files = [];
      for await (const [name, handle] of root.entries()) {
        if (handle.kind !== "file" || !name.endsWith(".cugc")) continue;
        const file = await handle.getFile();
        files.push({ name, size: file.size });
      }
      return files;
    }, ROOT_NAME);
    assert(fileFacts.some((file) => file.name === `${PROJECT_NAME}.cugc` && file.size > 0),
      "The isolated OPFS project was not created");
    const report = {
      origin: ORIGIN, browser: browser.version(), desktop, mobile, landscape,
      canvas: { desktop: desktopCanvas, mobile: mobileCanvas, landscape: landscapeCanvas },
      sdk, fileFacts, pageErrors,
    };
    writeFileSync(resolve(SHOTS, "mcp-bridge-report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ passed: true, screenshots: SHOTS, sdk, pageErrors }, null, 2));
  } catch (error) {
    const page = browser?.contexts()[0]?.pages()[0];
    await page?.screenshot({ path: resolve(SHOTS, "mcp-failure.png") }).catch(() => {});
    throw new Error(`${redact(error instanceof Error ? error.stack : error)}\n${redact(serverLog)}`);
  } finally {
    await browser?.close();
    stopOwnedServer(server);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
