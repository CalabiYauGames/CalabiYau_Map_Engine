import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ObjectDetail,
  PrefabInstanceDetail,
  PrefabInstanceObjectDetail,
  ProjectPreviews,
  selectedWholeObjectPreview,
  type ObjectPreviewItem,
  type PrefabInstanceObjectPreviewSelection,
  type PrefabPreviewItem,
  type ProjectPreviewCommands,
  type ProjectPreviewModel,
  type ProjectPreviewSelection,
} from "../ui/project/ProjectPreviews";
import type { CurrentMapStructureModel } from "../ui/workspace/currentMapStructureModel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

const MAP_STRUCTURE: CurrentMapStructureModel = {
  projectKey: "project-one",
  mapName: "测试地图",
  groups: [
    { key: "group:structures", kind: "group", label: "游离结构体", detail: "2", children: [], defaultExpanded: true },
    {
      key: "group:objects",
      kind: "group",
      label: "对象",
      detail: "1",
      defaultExpanded: true,
      children: [{
        key: "object:object-one",
        kind: "object",
        label: "城门",
        detail: "3",
        selection: { kind: "object", id: "object-one" },
        children: [],
      }],
    },
    {
      key: "group:prefab-instances",
      kind: "group",
      label: "预制件实例",
      detail: "2",
      children: [{
        key: "prefab-instance:instance-one",
        kind: "prefab-instance",
        label: "路灯 · 实例 1",
        selection: { kind: "prefab-instance", id: "instance-one" },
      }],
    },
  ],
};

function objectItem(patch: Partial<ObjectPreviewItem> = {}): ObjectPreviewItem {
  return {
    id: "object-one",
    name: "城门",
    memberCount: 3,
    transformStatus: "full",
    transformCapabilities: [
      { kind: "translate", unavailableCount: 0 },
      { kind: "rotate", unavailableCount: 0 },
      { kind: "scale", unavailableCount: 0 },
    ],
    ...patch,
  };
}

function prefabItem(patch: Partial<PrefabPreviewItem> = {}): PrefabPreviewItem {
  return {
    id: "prefab-one",
    name: "路灯",
    memberCount: 3,
    objectCount: 1,
    looseStructureCount: 0,
    instanceCount: 2,
    instanceIds: ["instance-one", "instance-two"],
    contentRevision: 4,
    status: "ready",
    ...patch,
  };
}

function selection(patch: Partial<ProjectPreviewSelection> = {}): ProjectPreviewSelection {
  return {
    actorCount: 2,
    objectCount: 0,
    looseStructureCount: 2,
    partialObjectCount: 0,
    prefabInstanceCount: 0,
    selectedActorIds: ["actor-a", "actor-b"],
    selectedObjectIds: [],
    selectedPrefabInstanceIds: [],
    ...patch,
  };
}

function mount(
  model: ProjectPreviewModel,
  commands?: ProjectPreviewCommands,
  activePrefabPlacementId?: string,
): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  root = createRoot(holder);
  act(() => root?.render(createElement(ProjectPreviews, {
    model,
    commands,
    activePrefabPlacementId,
    mapStructure: MAP_STRUCTURE,
    busy: false,
    onOpenDialog: vi.fn(),
  })));
  return holder;
}

function mountPrefabInstanceDetail(item: PrefabPreviewItem, commands: ProjectPreviewCommands): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  root = createRoot(holder);
  act(() => root?.render(createElement(PrefabInstanceDetail, {
    item,
    instanceId: "instance-one",
    commands,
  })));
  return holder;
}

function mountObjectDetail(item: ObjectPreviewItem, commands: ProjectPreviewCommands): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  root = createRoot(holder);
  act(() => root?.render(createElement(ObjectDetail, { item, commands })));
  return holder;
}

function mountPrefabInstanceObjectDetail(
  selected: PrefabInstanceObjectPreviewSelection,
  item: PrefabPreviewItem,
  commands: ProjectPreviewCommands,
): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  root = createRoot(holder);
  act(() => root?.render(createElement(PrefabInstanceObjectDetail, {
    selection: selected,
    item,
    commands,
  })));
  return holder;
}

type CommandSpies = ProjectPreviewCommands & Required<Pick<ProjectPreviewCommands,
  | "onCopyObject"
  | "onDeleteObject"
  | "onReplaceObjectWithPrefab"
  | "onEditPrefab"
  | "onCopyPrefabInstance"
  | "onTransformPrefabInstance"
  | "onDeletePrefabInstance"
  | "onUpdatePrefabFromSelection"
  | "onExportPrefabDefinition"
  | "onImportUgcp"
>>;

function commandSpies(selected: ProjectPreviewSelection = selection()): CommandSpies {
  return {
    selection: selected,
    onCreateObject: vi.fn(),
    onCreatePrefabFromSelection: vi.fn(),
    onTransformObject: vi.fn(),
    onCopyObject: vi.fn(),
    onDeleteObject: vi.fn(),
    onUnpackObject: vi.fn(),
    onCreatePrefab: vi.fn(),
    onReplaceObjectWithPrefab: vi.fn(),
    onBeginPrefabPlacement: vi.fn(),
    onEditPrefab: vi.fn(),
    onDetachPrefabInstance: vi.fn(),
    onCopyPrefabInstance: vi.fn(),
    onTransformPrefabInstance: vi.fn(),
    onDeletePrefabInstance: vi.fn(),
    onUpdatePrefabFromSelection: vi.fn(),
    onPropagatePrefab: vi.fn(),
    onDeletePrefab: vi.fn(),
    onExportPrefabDefinition: vi.fn(),
    onImportUgcp: vi.fn(),
  };
}

function objectSelection(patch: Partial<ProjectPreviewSelection> = {}): ProjectPreviewSelection {
  return selection({
    actorCount: 3,
    objectCount: 1,
    looseStructureCount: 0,
    selectedActorIds: ["actor-a", "actor-b", "actor-c"],
    selectedObjectIds: ["object-one"],
    ...patch,
  });
}

function buttonByText(holder: HTMLElement, label: string): HTMLButtonElement {
  const button = [...holder.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
  if (!button) throw new Error(`button ${label} was not rendered`);
  return button;
}

function click(holder: HTMLElement, label: string): void {
  act(() => buttonByText(holder, label).click());
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("HTMLInputElement value setter is unavailable");
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function switchToPrefabs(holder: HTMLElement): void {
  click(holder, "预制件库 1");
}

function remount(model: ProjectPreviewModel, commands?: ProjectPreviewCommands): HTMLElement {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  return mount(model, commands);
}

describe("地图结构与预制件库", () => {
  it("以场景结构为默认视图，并为预制件库提供加载和空状态", () => {
    let holder = mount({ state: "ready", objects: [], prefabs: [] });
    expect(holder.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("场景结构");
    expect(holder.querySelector('[aria-label="选择详情"]')).toBeNull();

    click(holder, "预制件库 0");
    expect(holder.textContent).toContain("预制件库为空");

    holder = remount({ state: "loading", objects: [], prefabs: [prefabItem()] });
    switchToPrefabs(holder);
    expect(holder.querySelector('[role="status"]')?.textContent).toContain("正在加载预制件库");
  });

  it("场景结构不再渲染左下角选择详情，并将预制件定义留在资源库", () => {
    const commands = commandSpies(objectSelection());
    const holder = mount({
      state: "ready",
      objects: [objectItem({
        transformStatus: "blocked",
        transformCapabilities: [
          { kind: "translate", unavailableCount: 3 },
          { kind: "rotate", unavailableCount: 3 },
          { kind: "scale", unavailableCount: 3 },
        ],
        message: "结构体 A 不支持缩放",
      })],
      prefabs: [prefabItem({ status: "broken" })],
    }, commands);

    expect(holder.querySelector('[aria-label="选择详情"]')).toBeNull();
    expect(holder.textContent).not.toContain("无法整体变换");
    expect(holder.textContent).not.toContain("结构体 A 不支持缩放");
    expect(holder.textContent).not.toContain("定义缺失");

    switchToPrefabs(holder);
    expect(holder.textContent).toContain("定义缺失");
    expect(holder.textContent).toContain("1 个对象 + 0 个结构体 · 2 个实例 · 版本 4");
    const search = holder.querySelector('[aria-label="搜索预制件"]') as HTMLInputElement;
    setInputValue(search, "不存在");
    expect(holder.textContent).toContain("没有匹配的预制件");
  });

  it("在预制件库视图展示可操作的加载错误", () => {
    const holder = mount({ state: "error", error: "引用索引损坏，请进入恢复模式", objects: [], prefabs: [prefabItem()] });
    switchToPrefabs(holder);
    expect(holder.querySelector('[role="alert"]')?.textContent).toContain("恢复模式");
  });

  it("按当前选择创建对象和预制件，并从预制件库开始放置预制件", () => {
    const commands = commandSpies();
    const holder = mount({ state: "ready", objects: [objectItem()], prefabs: [prefabItem()] }, commands);

    click(holder, "创建对象");
    let dialog = holder.querySelector(".name-dialog") as HTMLElement;
    setInputValue(dialog.querySelector("input") as HTMLInputElement, "主城城门");
    act(() => (dialog.querySelector(".primary-command") as HTMLButtonElement).click());
    expect(commands.onCreateObject).toHaveBeenCalledWith("主城城门");

    click(holder, "创建预制件");
    dialog = holder.querySelector(".name-dialog") as HTMLElement;
    setInputValue(dialog.querySelector("input") as HTMLInputElement, "所选城门组");
    act(() => (dialog.querySelector(".primary-command") as HTMLButtonElement).click());
    expect(commands.onCreatePrefabFromSelection).toHaveBeenCalledWith("所选城门组");

    switchToPrefabs(holder);
    act(() => (holder.querySelector('[aria-label="编辑预制件：路灯"]') as HTMLButtonElement).click());
    expect(commands.onEditPrefab).toHaveBeenCalledWith("prefab-one");
    click(holder, "开始放置");
    expect(commands.onBeginPrefabPlacement).toHaveBeenCalledWith("prefab-one");
  });

  it("标记当前待放置预制件，并允许再次选择取消或切换", () => {
    const commands = commandSpies();
    const holder = mount({
      state: "ready",
      objects: [],
      prefabs: [
        prefabItem(),
        prefabItem({ id: "prefab-two", name: "长椅" }),
      ],
    }, commands, "prefab-one");

    click(holder, "预制件库 2");
    const activeCard = holder.querySelector(".project-preview-card.is-placement-active");
    const cancelButton = buttonByText(holder, "取消放置");
    const beginButton = buttonByText(holder, "开始放置");
    expect(activeCard?.textContent).toContain("路灯");
    expect(cancelButton.getAttribute("aria-pressed")).toBe("true");
    expect(cancelButton.getAttribute("aria-label")).toBe("取消放置预制件：路灯");
    expect(beginButton.getAttribute("aria-pressed")).toBe("false");

    act(() => cancelButton.click());
    expect(commands.onBeginPrefabPlacement).toHaveBeenLastCalledWith("prefab-one");
    act(() => beginButton.click());
    expect(commands.onBeginPrefabPlacement).toHaveBeenLastCalledWith("prefab-two");
  });

  it("右键复用的预制件详情保留复制与整体操作", () => {
    const commands = commandSpies(selection({
      actorCount: 0,
      looseStructureCount: 0,
      prefabInstanceCount: 1,
      selectedActorIds: [],
      selectedPrefabInstanceIds: ["instance-one"],
    }));
    const holder = mountPrefabInstanceDetail(prefabItem(), commands);
    expect(holder.textContent).toContain("预制件实例 · 3 个结构体");
    const copy = holder.querySelector('[aria-label="复制整个预制件实例"]') as HTMLButtonElement | null;
    expect(copy).not.toBeNull();
    act(() => copy?.click());
    expect(commands.onCopyPrefabInstance).toHaveBeenCalledWith("instance-one");
    const move = holder.querySelector('[aria-label="移动整个预制件实例"]') as HTMLButtonElement | null;
    expect(move).not.toBeNull();
    act(() => move?.click());
    expect(commands.onTransformPrefabInstance).toHaveBeenCalledWith("instance-one", "translate");
    click(holder, "解除关联");
    expect(commands.onDetachPrefabInstance).toHaveBeenCalledWith("instance-one");
  });

  it("右键复用的对象详情保留对象语义并逐项限制整体变换", () => {
    const commands = commandSpies(objectSelection());
    const holder = mountObjectDetail(objectItem({
      memberCount: 936,
      transformStatus: "limited",
      transformCapabilities: [
        { kind: "translate", unavailableCount: 0 },
        { kind: "rotate", unavailableCount: 12 },
        { kind: "scale", unavailableCount: 0 },
      ],
    }), commands);

    expect(holder.textContent).toContain("对象 · 936 个结构体");
    expect(holder.textContent).toContain("部分变换受限");
    expect(holder.textContent).toContain("对象整体操作");
    expect(holder.textContent).not.toContain("选中 936 个");
    expect(holder.textContent).not.toContain("统一涂装");

    const copy = holder.querySelector('[aria-label="复制整个对象"]') as HTMLButtonElement;
    const move = holder.querySelector('[aria-label="移动整个对象"]') as HTMLButtonElement;
    const rotate = holder.querySelector('[aria-label="旋转整个对象"]') as HTMLButtonElement;
    const scale = holder.querySelector('[aria-label="缩放整个对象"]') as HTMLButtonElement;
    const remove = holder.querySelector('[aria-label="删除整个对象"]') as HTMLButtonElement;
    expect(rotate.disabled).toBe(true);
    expect(move.disabled).toBe(false);
    expect(scale.disabled).toBe(false);

    act(() => copy.click());
    act(() => move.click());
    act(() => scale.click());
    click(holder, "转换为预制件实例");
    click(holder, "解散对象");
    act(() => remove.click());

    expect(commands.onCopyObject).toHaveBeenCalledWith("object-one");
    expect(commands.onTransformObject).toHaveBeenNthCalledWith(1, "object-one", "translate");
    expect(commands.onTransformObject).toHaveBeenNthCalledWith(2, "object-one", "scale");
    expect(commands.onTransformObject).not.toHaveBeenCalledWith("object-one", "rotate");
    expect(commands.onReplaceObjectWithPrefab).toHaveBeenCalledWith("object-one");
    expect(commands.onUnpackObject).toHaveBeenCalledWith("object-one");
    expect(commands.onDeleteObject).toHaveBeenCalledWith("object-one");
  });

  it("仅为单个纯完整对象解析右键对象详情", () => {
    const model: ProjectPreviewModel = { state: "ready", objects: [objectItem()], prefabs: [prefabItem()] };
    expect(selectedWholeObjectPreview(model, objectSelection())?.id).toBe("object-one");
    expect(selectedWholeObjectPreview(model, objectSelection({ looseStructureCount: 1, actorCount: 4 }))).toBeUndefined();
    expect(selectedWholeObjectPreview(model, objectSelection({ partialObjectCount: 1 }))).toBeUndefined();
    expect(selectedWholeObjectPreview(model, objectSelection({
      objectCount: 2,
      selectedObjectIds: ["object-one", "object-two"],
    }))).toBeUndefined();
    expect(selectedWholeObjectPreview(model, objectSelection({
      prefabInstanceCount: 1,
      selectedPrefabInstanceIds: ["instance-one"],
    }))).toBeUndefined();
  });

  it("实例内对象的右键详情保留只读范围并路由整个实例操作", () => {
    const selected: PrefabInstanceObjectPreviewSelection = {
      key: "instance-one:template-seat",
      instanceId: "instance-one",
      objectId: "template-seat",
      name: "坐垫",
      memberCount: 5_491,
    };
    const commands = commandSpies(selection({
      actorCount: 0,
      looseStructureCount: 0,
      prefabInstanceCount: 1,
      selectedActorIds: [],
      selectedPrefabInstanceObject: selected,
    }));
    const holder = mountPrefabInstanceObjectDetail(selected, prefabItem(), commands);

    expect(holder.textContent).toContain("坐垫");
    expect(holder.textContent).toContain("5,491 个结构体");
    expect(holder.textContent).toContain("只读预览");
    expect(holder.textContent).toContain("预制件整体操作");
    const copy = holder.querySelector('[aria-label="复制整个预制件实例"]') as HTMLButtonElement;
    act(() => copy.click());
    expect(commands.onCopyPrefabInstance).toHaveBeenCalledWith("instance-one");
  });

  it("实例内对象仅保留选择摘要，不再渲染左下角详情", () => {
    const commands = commandSpies(selection({
      actorCount: 0,
      looseStructureCount: 0,
      prefabInstanceCount: 1,
      selectedActorIds: [],
      selectedPrefabInstanceIds: [],
      selectedPrefabInstanceObject: {
        key: "instance-one:template-seat",
        instanceId: "instance-one",
        objectId: "template-seat",
        name: "坐垫",
        memberCount: 5_491,
      },
    }));
    const holder = mount({ state: "ready", objects: [], prefabs: [prefabItem()] }, commands);

    expect(holder.textContent).toContain("已选择实例内对象 坐垫");
    expect(holder.querySelector('[aria-label="选择详情"]')).toBeNull();
    expect(holder.textContent).not.toContain("只读预览");
    expect(holder.textContent).not.toContain("预制件整体操作");
    expect(buttonByText(holder, "创建对象").disabled).toBe(true);
    expect(buttonByText(holder, "创建预制件").disabled).toBe(true);
  });

  it("区分完整对象、游离结构体和不完整对象选择", () => {
    let commands = commandSpies(selection({
      actorCount: 5,
      objectCount: 1,
      looseStructureCount: 2,
      selectedObjectIds: ["object-one"],
    }));
    let holder = mount({ state: "ready", objects: [objectItem()], prefabs: [] }, commands);
    expect(holder.textContent).toContain("已选择 1 个对象 · 2 个游离结构体");
    expect(buttonByText(holder, "创建对象").disabled).toBe(true);
    expect(buttonByText(holder, "创建预制件").disabled).toBe(false);

    commands = commandSpies(selection({
      actorCount: 1,
      looseStructureCount: 0,
      partialObjectCount: 1,
      selectedActorIds: ["actor-a"],
    }));
    holder = remount({ state: "ready", objects: [objectItem()], prefabs: [] }, commands);
    expect(holder.textContent).toContain("请完整选择 1 个对象");
    expect(buttonByText(holder, "创建对象").disabled).toBe(true);
    expect(buttonByText(holder, "创建预制件").disabled).toBe(true);
  });

  it("导入一个 .ugcp 文件并忽略取消或错误扩展名", () => {
    const commands = commandSpies();
    const holder = mount({ state: "ready", objects: [], prefabs: [prefabItem()] }, commands);
    switchToPrefabs(holder);
    const input = holder.querySelector('[aria-label="导入 UGCP 预制件包"]') as HTMLInputElement;
    expect(input.accept).toBe(".ugcp");
    act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(commands.onImportUgcp).not.toHaveBeenCalled();

    const wrongFile = new File([Uint8Array.of(0x50, 0x4b)], "bridge.zip", { type: "application/octet-stream" });
    Object.defineProperty(input, "files", { configurable: true, value: { 0: wrongFile, length: 1, item: (index: number) => index === 0 ? wrongFile : null } });
    act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(commands.onImportUgcp).not.toHaveBeenCalled();

    const file = new File([Uint8Array.of(0x50, 0x4b)], "bridge.ugcp", { type: "application/octet-stream" });
    Object.defineProperty(input, "files", { configurable: true, value: { 0: file, length: 1, item: (index: number) => index === 0 ? file : null } });
    act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(commands.onImportUgcp).toHaveBeenCalledWith(file);
  });

  it("只读模式禁用写入命令，但仍允许浏览场景和搜索预制件", () => {
    const commands = { ...commandSpies(objectSelection()), disabled: true };
    const holder = mount({ state: "ready", objects: [objectItem()], prefabs: [prefabItem()] }, commands);
    expect(buttonByText(holder, "创建对象").disabled).toBe(true);
    expect(buttonByText(holder, "创建预制件").disabled).toBe(true);

    switchToPrefabs(holder);
    expect((holder.querySelector('[aria-label="搜索预制件"]') as HTMLInputElement).disabled).toBe(false);
    expect((holder.querySelector('[aria-label="导入 UGCP 预制件包"]') as HTMLInputElement).disabled).toBe(true);
    expect(buttonByText(holder, "开始放置").disabled).toBe(true);
  });
});
