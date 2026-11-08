import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Every public E2E command resolves to real browser coverage.  Several legacy
 * command names intentionally share one broader scenario; this keeps existing
 * CI entry points working while eliminating green jobs that executed no file.
 */
export const APPROVED_E2E_SUITES = Object.freeze({
  boot: ["game-render.mjs"],
  settings: ["environment-preview.mjs"],
  pointer: ["brush-system.mjs"],
  gpu: ["game-render.mjs", "ugc-material.mjs"],
  compile: ["game-render.mjs"],
  image: ["generator-save.mjs"],
  model: ["generator-save.mjs"],
  generator: ["generator-save.mjs"],
  paint: ["brush-system.mjs"],
  mapsettings: ["environment-preview.mjs"],
  files: ["map-directory.mjs", "native-import.mjs"],
  camera: ["workspace-camera.mjs"],
  autosave: ["autosave.mjs"],
  environment: ["environment-preview.mjs"],
  render: ["game-render.mjs", "ugc-material.mjs"],
  sheet: ["item-icons.mjs"],
  editor: ["brush-system.mjs", "transformer.mjs"],
  brush: ["brush-system.mjs"],
  transformer: ["transformer.mjs"],
  volumes: ["volume-blocks.mjs"],
  "voxel-stress": ["voxel-stress.mjs"],
  icons: ["item-icons.mjs"],
  game: ["game-render.mjs", "ugc-material.mjs"],
  shortcuts: ["shortcut-ui.mjs"],
  touch: ["touch-controls.mjs"],
  "character-silhouette": ["character-silhouette.mjs"],
  "preview-bloom": ["preview-bloom.mjs"],
  project: ["project-authoring.mjs", "legacy-project.mjs", "save-preflight.mjs"],
});

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

export function verifyApprovedSuites() {
  const failures = [];
  for (const [suite, files] of Object.entries(APPROVED_E2E_SUITES)) {
    if (files.length === 0) failures.push(`${suite}: 0 scenarios`);
    for (const file of files) {
      if (!existsSync(join(here, file))) failures.push(`${suite}: missing ${file}`);
    }
  }
  return failures;
}

const requested = process.argv.slice(2);
const verifyOnly = requested.includes("--verify");
const names = requested.filter((value) => value !== "--verify");
const failures = verifyApprovedSuites();
if (failures.length) {
  fail(`E2E manifest invalid:\n${failures.map((value) => `- ${value}`).join("\n")}`);
} else if (!verifyOnly) {
  const selected = names.length ? names : Object.keys(APPROVED_E2E_SUITES);
  const unknown = selected.filter((name) => !(name in APPROVED_E2E_SUITES));
  if (unknown.length) {
    fail(`Unknown E2E suite: ${unknown.join(", ")}`);
  } else {
    // Do not run the same broad scenario twice when all legacy aliases are used.
    const files = [...new Set(selected.flatMap((name) => APPROVED_E2E_SUITES[name]))];
    if (files.length === 0) {
      fail("No E2E scenarios selected");
    } else {
      for (const file of files) {
        process.stdout.write(`\n[E2E] ${file}\n`);
        const result = spawnSync(process.execPath, [join(here, file)], { stdio: "inherit" });
        if (result.error) {
          fail(`${file}: ${result.error.message}`);
          break;
        }
        if (result.status !== 0) {
          process.exitCode = result.status ?? 1;
          break;
        }
      }
    }
  }
}
