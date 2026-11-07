import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const APP = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
const CSS = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");
const HTML = readFileSync(resolve(process.cwd(), "index.html"), "utf8");

function cssRule(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const bodyStart = source.indexOf("{", start) + 1;
  const end = source.indexOf("}", bodyStart);
  return source.slice(bodyStart, end);
}

describe("mobile workspace layout", () => {
  it("uses a dynamic viewport and respects device safe areas", () => {
    expect(HTML).toContain("viewport-fit=cover");
    expect(cssRule(CSS, ".app-shell")).toContain("min-height: 100dvh");
    expect(cssRule(CSS, ":root")).toContain("--app-safe-area-top: env(safe-area-inset-top, 0px)");
    expect(cssRule(CSS, ".app-shell")).toContain("var(--app-safe-area-top)");
    expect(cssRule(CSS, ".scene-canvas")).toContain("touch-action: none");
  });

  it("turns the side panel into a bounded drawer at phone-landscape widths", () => {
    expect(APP).toContain('matchMedia("(max-width: 900px)")');
    expect(APP).toContain('shortViewport.matches && currentInputInterfaceMode() === "touch"');
    expect(APP).toContain('className="workspace-drawer-scrim"');
    expect(APP).toContain('(editing || (workspaceOpen && panelView === "edit")) && (currentMap !== null || prefabEditSession !== null) ? <HistoryPanel');
    const compact = CSS.slice(CSS.indexOf("@media (max-width: 900px)"));
    expect(cssRule(compact, ".workspace")).toContain("grid-template-columns: 46px minmax(0, 1fr)");
    expect(cssRule(compact, ".workspace-panel")).toContain("calc(100% - 62px)");
    expect(cssRule(compact, ".workspace-panel")).toContain("grid-column: 1 / -1");
    expect(cssRule(compact, ".workspace-drawer-scrim")).toContain("display: block");
    expect(cssRule(compact, ".viewport-wrap")).toContain("grid-column: 2");
  });

  it("keeps the tabbed world-editor views internally scrollable", () => {
    expect(cssRule(CSS, ".editor-body > .project-previews")).toContain("flex: 1 1 auto");
    expect(cssRule(CSS, ".project-placement-view")).toContain("overflow: hidden");
    expect(cssRule(CSS, ".project-placement-view > .item-palette > .palette-list")).toContain("max-height: none");
  });

  it("gives major dialogs an internally scrollable full-height phone surface", () => {
    const phone = CSS.slice(CSS.indexOf("@media (max-width: 640px)"));
    expect(phone).toContain(".map-settings-dialog,");
    expect(phone).toContain(".tower-module-settings-dialog,");
    expect(phone).toContain(".map-optimization-dialog { width: 100%; max-width: none; height: 100%; max-height: 100%; }");
    expect(cssRule(CSS, ".settings-pane")).toContain("overflow: auto");
    expect(cssRule(CSS, ".tool-controls")).toContain("overflow: auto");
    expect(cssRule(CSS, ".mosa-dialog-body")).toContain("overflow: auto");
  });

  it("keeps batch controls and recommendations inside extreme narrow widths", () => {
    const narrow = CSS.slice(CSS.indexOf("@media (max-width: 520px)"));
    expect(cssRule(narrow, ".settings-nav button")).toContain("flex: 0 0 auto");
    expect(cssRule(narrow, ".mosa-card-bulk-actions > .mosa-number-control")).toContain("width: 100%");
    expect(cssRule(narrow, ".mosa-card-toolbar")).toContain("position: static");
    expect(cssRule(narrow, ".mosa-number-control > .mosa-recommended-range")).toContain("white-space: normal");
    expect(cssRule(narrow, ".mosa-card-row")).toContain('grid-template-areas: "icon toggle rarity"');
  });

  it("keeps the Prefab stage identity and commands within a phone viewport", () => {
    const phone = CSS.slice(CSS.indexOf("@media (max-width: 520px)"));
    const extreme = CSS.slice(CSS.indexOf("@media (max-width: 360px)"));

    expect(cssRule(phone, ".prefab-stage-identity")).toContain("flex: 1 1 auto");
    expect(cssRule(phone, ".prefab-stage-identity")).toContain("overflow: hidden");
    expect(cssRule(phone, ".prefab-stage-actions .primary-command, .prefab-stage-actions .secondary-command"))
      .toContain("width: auto");
    expect(cssRule(extreme, ".prefab-stage-actions button span")).toContain("display: none");
  });

  it("fills desktop map-optimization choice bars while stacking them on phones", () => {
    expect(cssRule(CSS, ".map-optimization-segmented"))
      .toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
    expect(cssRule(CSS, ".map-optimization-segmented button")).toContain("justify-content: center");
    const narrow = CSS.slice(CSS.indexOf("@media (max-width: 520px)"));
    expect(cssRule(narrow, ".map-optimization-segmented"))
      .toContain("grid-template-columns: minmax(0, 1fr)");
  });

  it("uses compact phone targets while retaining larger touch targets on wider screens", () => {
    expect(CSS).not.toContain("@media (pointer: coarse)");
    expect(CSS).not.toContain("(any-pointer: coarse)");
    const button = cssRule(CSS, '.app-shell[data-input-mode="touch"] button');
    expect(button).toContain("min-width: var(--touch-target-size) !important");
    expect(button).toContain("min-height: var(--touch-target-size) !important");
    expect(cssRule(CSS, '.app-shell[data-input-mode="touch"]')).toContain("--touch-target-size: 44px");
    const phone = CSS.slice(CSS.indexOf("/* Phone chrome"));
    expect(cssRule(phone, '.app-shell[data-input-mode="touch"]')).toContain("--touch-target-size: 36px");
    expect(phone).toContain("@media (max-width: 900px), (max-height: 520px)");
    expect(cssRule(phone, '.app-shell[data-input-mode="touch"] .map-tabs')).toContain("height: 32px");
    expect(cssRule(phone, '.app-shell[data-input-mode="touch"] .map-tab-close')).toContain("min-height: 28px !important");
    expect(cssRule(CSS, '.app-shell[data-input-mode="touch"] .editor-history-summary')).toContain("min-height: 0 !important");
  });
});
