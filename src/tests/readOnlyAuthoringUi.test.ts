import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TopToolbar } from "../ui/TopToolbar";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
const IMAGE_DIALOG_SOURCE = readFileSync(resolve(process.cwd(), "src/ui/tools/ImageToMapDialog.tsx"), "utf8");
const MODEL_DIALOG_SOURCE = readFileSync(resolve(process.cwd(), "src/ui/tools/ModelToBlocksDialog.tsx"), "utf8");

let root: Root | null = null;
let matchMediaDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  matchMediaDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => Object.assign(new EventTarget(), {
      media,
      matches: false,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }),
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  if (matchMediaDescriptor) Object.defineProperty(window, "matchMedia", matchMediaDescriptor);
  else Reflect.deleteProperty(window, "matchMedia");
  localStorage.clear();
  vi.clearAllMocks();
});

describe("read-only authoring capability boundary", () => {
  it("disables every mutating or native-export toolbar route", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    const onToggleEditing = vi.fn();
    const onExportData = vi.fn();
    const onMapSettings = vi.fn();
    act(() => root?.render(createElement(TopToolbar, {
      phase: "ready",
      hasScene: true,
      mapSettingsOpen: false,
      navmeshAvailable: true,
      navmeshVisible: false,
      gridVisible: true,
      temporaryVisibility: { selectedCount: 0, selectionHidden: false, hiddenCount: 0 },
      editing: true,
      editDirty: true,
      projectReadOnly: true,
      canOverwrite: true,
      tool: "select",
      canUndo: true,
      canRedo: true,
      undoLabel: "放置",
      redoLabel: "删除",
      onOpen: vi.fn(),
      onMapSettings,
      onRefresh: vi.fn(),
      onHome: vi.fn(),
      onToggleNavmesh: vi.fn(),
      onToggleGrid: vi.fn(),
      onToggleTemporaryVisibility: vi.fn(),
      onToggleEditing,
      onTool: vi.fn(),
      onUndo: vi.fn(),
      onRedo: vi.fn(),
      onSave: vi.fn(),
      onExportData,
    })));

    const buttons = [...holder.querySelectorAll<HTMLButtonElement>("button")];
    const titled = (prefix: string) => buttons.find((button) => button.title.startsWith(prefix));
    expect(titled("编辑模式")?.disabled).toBe(true);
    expect(titled("撤销")?.disabled).toBe(true);
    expect(titled("重做")?.disabled).toBe(true);
    expect(titled("保存 .cugc")?.disabled).toBe(true);
    expect(titled("另存 .cugc 项目副本")?.disabled).toBe(true);
    expect(titled("导出为 .data")?.disabled).toBe(true);
    expect(titled("地图设置")?.disabled).toBe(true);
    expect([...holder.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="编辑工具"] button')]
      .every((button) => button.disabled)).toBe(true);

    titled("编辑模式")?.click();
    titled("导出为 .data")?.click();
    titled("地图设置")?.click();
    expect(onToggleEditing).not.toHaveBeenCalled();
    expect(onExportData).not.toHaveBeenCalled();
    expect(onMapSettings).not.toHaveBeenCalled();
  });

  it("offers an explicit save-copy route even while a writable main target is bound", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    const onSave = vi.fn();
    const onSaveCopy = vi.fn();
    const onCreateProject = vi.fn();
    act(() => root?.render(createElement(TopToolbar, {
      phase: "ready",
      hasScene: true,
      mapSettingsOpen: false,
      navmeshAvailable: false,
      navmeshVisible: false,
      gridVisible: true,
      temporaryVisibility: { selectedCount: 0, selectionHidden: false, hiddenCount: 0 },
      editing: false,
      editDirty: true,
      projectReadOnly: false,
      canOverwrite: true,
      tool: "select",
      canUndo: false,
      canRedo: false,
      undoLabel: null,
      redoLabel: null,
      onCreateProject,
      onOpen: vi.fn(),
      onMapSettings: vi.fn(),
      onRefresh: vi.fn(),
      onHome: vi.fn(),
      onToggleNavmesh: vi.fn(),
      onToggleGrid: vi.fn(),
      onToggleTemporaryVisibility: vi.fn(),
      onToggleEditing: vi.fn(),
      onTool: vi.fn(),
      onUndo: vi.fn(),
      onRedo: vi.fn(),
      onSave,
      onSaveCopy,
      onExportData: vi.fn(),
    })));

    const fileMenu = holder.querySelector<HTMLElement>(".file-menu");
    const fileTrigger = holder.querySelector<HTMLButtonElement>('.file-menu-trigger[aria-label="文件"]');
    expect(fileMenu?.hidden).toBe(true);
    act(() => fileTrigger?.click());
    expect(fileMenu?.hidden).toBe(false);
    expect([...fileMenu?.querySelectorAll<HTMLButtonElement>("button") ?? []].map((button) => button.title)).toEqual([
      "创建项目",
      "打开项目",
      "保存 .cugc 项目 (Ctrl+S)",
      "另存 .cugc 项目副本",
      "导出为 .data",
    ]);
    const create = [...fileMenu?.querySelectorAll<HTMLButtonElement>("button") ?? []]
      .find((button) => button.title === "创建项目");
    act(() => create?.click());
    expect(onCreateProject).toHaveBeenCalledOnce();
    expect(fileMenu?.hidden).toBe(true);
    act(() => fileTrigger?.click());
    const copy = [...fileMenu?.querySelectorAll<HTMLButtonElement>("button") ?? []]
      .find((button) => button.title === "另存 .cugc 项目副本");
    expect(copy?.disabled).toBe(false);
    act(() => copy?.click());
    expect(fileMenu?.hidden).toBe(true);
    expect(onSaveCopy).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
    expect(APP_SOURCE).toContain('onSaveCopy={() => void saveEdits("copy")}');
  });

  it("enforces the same boundary inside App callbacks and generator dialogs", () => {
    const publishStart = APP_SOURCE.indexOf("const publishProjectSession");
    const publishEnd = APP_SOURCE.indexOf("const markGenerated", publishStart);
    const keyboardStart = APP_SOURCE.indexOf("The editor's keyboard");
    const keyboardEnd = APP_SOURCE.indexOf("const openEditMenu", keyboardStart);
    const exportStart = APP_SOURCE.indexOf("const exportNativeData");
    const exportEnd = APP_SOURCE.indexOf("const saveEditsRef", exportStart);
    const generatorStart = APP_SOURCE.indexOf("const runGenerator");
    const generatorEnd = APP_SOURCE.indexOf("const runImageTool", generatorStart);

    expect(APP_SOURCE.slice(publishStart, publishEnd)).toContain("useEditorStore.getState().setEnabled(false)");
    expect(APP_SOURCE.slice(keyboardStart, keyboardEnd)).toContain("EDIT_GESTURE_BLOCKED_COMMANDS.find((command) => matches(command))");
    expect(APP_SOURCE.slice(exportStart, exportEnd)).toContain("if (session?.readOnlyReason)");
    expect(APP_SOURCE.slice(generatorStart, generatorEnd)).toContain("if (appending && appendSession?.readOnlyReason)");
    for (const source of [IMAGE_DIALOG_SOURCE, MODEL_DIALOG_SOURCE]) {
      expect(source).toContain("props.currentMap !== null && props.currentMapWritable");
      expect(source).toContain('target === "append" && (props.currentMap === null || !props.currentMapWritable)');
    }
  });

  it("rejects a future-minor payload before materializing its baseline-only false scene", () => {
    const prepareStart = APP_SOURCE.indexOf("async function prepareCugcAuthoringBytes");
    const prepareEnd = APP_SOURCE.indexOf("function createAuthoringSession", prepareStart);
    const prepare = APP_SOURCE.slice(prepareStart, prepareEnd);
    const withheldGuard = prepare.indexOf("restored.projectModel === null && restored.editPlanChain === null");
    const materialize = prepare.indexOf("materializeProjectData(");

    expect(withheldGuard).toBeGreaterThanOrEqual(0);
    expect(withheldGuard).toBeLessThan(materialize);
    expect(prepare).toContain("未展示 NativeBaseline 占位场景");
  });
});
