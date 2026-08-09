/**
 * Boot smoke test: the real app must start as a pure frontend (no backend),
 * load its static libraries, render the shell, and log no fatal errors.
 */
import { spawn } from "node:child_process";
import { chromium } from "@playwright/test";

const vite = spawn("npx", ["vite", "--host", "127.0.0.1", "--port", "5179", "--strictPort"], { shell: true, stdio: "ignore" });

async function waitForServer(url, attempts = 60) {
  for (let i = 0; i < attempts; i += 1) {
    try { if ((await fetch(url)).ok) return; } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Vite dev server did not start");
}

let exitCode = 1;
try {
  await waitForServer("http://127.0.0.1:5179/");
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 760 } })).newPage();
  const errors = [];
  const apiRequests = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  page.on("request", (request) => { if (new URL(request.url()).pathname.startsWith("/api/")) apiRequests.push(request.url()); });

  await page.goto("http://127.0.0.1:5179/", { waitUntil: "domcontentloaded" });
  page.setDefaultTimeout(60000);
  await page.waitForSelector(".app-shell");
  await page.getByRole("button", { name: "打开地图" }).first().waitFor();
  await page.waitForTimeout(3000);

  const checks = {
    hasShell: await page.locator(".app-shell").count() > 0,
    hasOpenButton: await page.getByRole("button", { name: "打开地图" }).count() > 0,
    fsAvailable: await page.evaluate(() => typeof window.showDirectoryPicker === "function"),
    itemsOk: await page.evaluate(async () => (await fetch("/artifacts/items-v1.json")).ok),
    meshOk: await page.evaluate(async () => (await fetch("/artifacts/mesh-v1/index.json")).ok),
    // No backend: the app must never call a /api/ endpoint.
    noApiRequests: apiRequests.length === 0,
  };
  console.log("boot checks:", JSON.stringify(checks));
  await page.screenshot({ path: "e2e/boot.png" });

  const fatal = errors.filter((text) => !/WebGL|SwiftShader|GroupMarker|performance|deprecated|Failed to load resource.*api\/v1/i.test(text));
  await browser.close();

  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
  if (fatal.length) failed.push(`errors: ${fatal.slice(0, 3).join(" | ")}`);
  if (failed.length) console.error("BOOT SMOKE FAILED:", failed.join("; "));
  else { console.log("BOOT SMOKE OK: pure-frontend app booted with static libraries"); exitCode = 0; }
} catch (error) {
  console.error("BOOT SMOKE ERROR:", error);
} finally {
  vite.kill();
  process.exit(exitCode);
}
