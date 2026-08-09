/**
 * Drive the pure-frontend compile pipeline in a real Chromium browser.
 *
 * Starts Vite dev, loads the e2e harness, feeds it the sample map via a routed
 * URL, and asserts the compiler+decoder produce the expected scene -- proving
 * the protected worker pack decrypts and runs in a browser Worker.
 */
import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const TEST_MAPS = resolve("../../Test_Maps");
const entry = readdirSync(TEST_MAPS).find((file) => file.toLowerCase().endsWith(".data"));
if (!entry) throw new Error("no .data sample under Test_Maps");
const mapBytes = readFileSync(resolve(TEST_MAPS, entry));

const vite = spawn("npx", ["vite", "--host", "127.0.0.1", "--port", "5178", "--strictPort"], { shell: true, stdio: "ignore" });

async function waitForServer(url, attempts = 60) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Vite dev server did not start");
}

let exitCode = 1;
try {
  await waitForServer("http://127.0.0.1:5178/e2e/harness.html");
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  // Serve the sample map bytes to the page without polluting the repo.
  await page.route("**/e2e-map.data", (route) => route.fulfill({ status: 200, contentType: "application/octet-stream", body: mapBytes }));

  await page.goto("http://127.0.0.1:5178/e2e/harness.html", { waitUntil: "domcontentloaded" });
  page.setDefaultTimeout(120000);
  const result = await page.evaluate(() => window.runCompile("/e2e-map.data"));
  console.log("compile result:", JSON.stringify(result));

  const expected = { sceneKey: "93b93b985c2e08b7aea1be5c10adb56254087e037a1e665b534160ce9bdea139", actorCount: 89557 };
  const problems = [];
  if (result.sceneKey !== expected.sceneKey) problems.push(`sceneKey ${result.sceneKey}`);
  if (result.actorCount !== expected.actorCount) problems.push(`actorCount ${result.actorCount}`);
  if (result.instanceCount !== expected.actorCount) problems.push(`instanceCount ${result.instanceCount}`);
  if (result.chunkCount < 1) problems.push(`chunkCount ${result.chunkCount}`);
  if (result.navmeshTriangles < 1) problems.push(`navmeshTriangles ${result.navmeshTriangles}`);
  const fatal = errors.filter((text) => !/WebGL|SwiftShader|performance|deprecated/i.test(text));
  if (fatal.length) problems.push(`console errors: ${fatal.slice(0, 3).join(" | ")}`);

  await browser.close();
  if (problems.length) {
    console.error("E2E FAILED:", problems.join("; "));
  } else {
    console.log("E2E OK: browser compile pipeline reproduced the sample scene");
    exitCode = 0;
  }
} catch (error) {
  console.error("E2E ERROR:", error);
} finally {
  vite.kill();
  process.exit(exitCode);
}
