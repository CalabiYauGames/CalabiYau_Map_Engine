// 中文：创建项目向导：先选保存位置，再填地图参数，两步都有效后才写入。
import { useEffect, useId, useMemo, useState } from "react";
import {
  Check,
  ChevronRight,
  Download,
  File,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderUp,
  HardDrive,
  RefreshCw,
  X,
} from "lucide-react";
import type {
  SourceBrowserListing,
  SourceDirectory,
  SourceDirectoryListing,
  SourceRoot,
} from "../api/contracts";
import { cugcFileName } from "../project/browserSaveTarget";
import {
  gameModeLabel,
  groundLabel,
  mapNameError,
  skyLabel,
  GAME_MODE_OPTIONS,
  GROUND_OPTIONS,
  MAP_NAME_MAX_LENGTH,
  MAP_SIZE_OPTIONS,
  SKY_OPTIONS,
  type MapSettingChoice,
  type MapSettings,
} from "../tools/mapSettings";
import { useMapFileAccessMode } from "./mapFileAccessMode";
import { isPrimaryButton } from "./pointerGuards";
import { parentDirectoryId } from "./sourceBrowser";

export interface CreateProjectLocation {
  // 中文：保存目标：目录句柄，或无法访问目录时的浏览器下载回退。
  /** Null is the browser-download fallback used when directory handles are unavailable. */
  readonly directoryId: string | null;
  readonly label: string;
}

interface CreateProjectDialogProps {
  open: boolean;
  listing: SourceBrowserListing | null;
  currentDirectoryId: string | null;
  initialSettings: MapSettings;
  busy: boolean;
  onClose(): void;
  onRefresh(): void;
  onBrowseDirectory(directoryId: string): void;
  onBrowseRoots(): void;
  onAddRoot(): Promise<void>;
  /** True only after the project has been written, verified and opened. */
  onSubmit(location: CreateProjectLocation, settings: MapSettings): boolean | Promise<boolean>;
}

function sortedByName<T extends { name: string }>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => left.name.localeCompare(right.name, "zh-CN", {
    numeric: true,
    sensitivity: "base",
  }));
}

function isDirectoryListing(listing: SourceBrowserListing | null): listing is SourceDirectoryListing {
  return listing !== null && "currentDirectory" in listing;
}

function directoryLabel(listing: SourceDirectoryListing): string {
  return listing.breadcrumbs.map((item) => item.name).join(" / ");
}

function optionsFor(
  options: readonly MapSettingChoice[],
  value: number,
  label: (value: number) => string,
): MapSettingChoice[] {
  return options.some((option) => option.value === value)
    ? [...options]
    : [...options, { value, label: label(value) }];
}

function StepIndicator({ step }: { step: "location" | "parameters" }) {
  return <ol className="create-project-steps" aria-label="创建项目步骤">
    <li className={step === "location" ? "is-current" : "is-complete"} aria-current={step === "location" ? "step" : undefined}>
      <span>{step === "parameters" ? <Check size={13} /> : "1"}</span>
      <strong>保存位置</strong>
    </li>
    <li className={step === "parameters" ? "is-current" : ""} aria-current={step === "parameters" ? "step" : undefined}>
      <span>2</span>
      <strong>地图参数</strong>
    </li>
  </ol>;
}

function Breadcrumbs({
  breadcrumbs,
  currentDirectoryId,
  disabled,
  onBrowseDirectory,
  onBrowseRoots,
}: {
  breadcrumbs: readonly SourceDirectory[];
  currentDirectoryId: string;
  disabled: boolean;
  onBrowseDirectory(directoryId: string): void;
  onBrowseRoots(): void;
}) {
  const parentId = parentDirectoryId([...breadcrumbs], currentDirectoryId);
  return <nav className="source-breadcrumbs" aria-label="项目保存路径">
    <button type="button" disabled={disabled} onClick={onBrowseRoots} title="文件目录位置">
      <HardDrive size={14} /><span>文件目录</span>
    </button>
    {breadcrumbs.map((item) => <span className="breadcrumb-item" key={item.directoryId}>
      <ChevronRight size={14} aria-hidden="true" />
      <button
        type="button"
        disabled={disabled || item.directoryId === currentDirectoryId}
        aria-current={item.directoryId === currentDirectoryId ? "page" : undefined}
        onClick={() => onBrowseDirectory(item.directoryId)}
      >{item.name}</button>
    </span>)}
    <button
      className="breadcrumb-up"
      type="button"
      title="上一级目录"
      aria-label="上一级目录"
      disabled={disabled}
      onClick={() => parentId ? onBrowseDirectory(parentId) : onBrowseRoots()}
    ><FolderUp size={16} /></button>
  </nav>;
}

function RootRow({ root, disabled, onOpen }: {
  root: SourceRoot;
  disabled: boolean;
  onOpen(directoryId: string): void;
}) {
  const available = root.available && root.directoryId !== null;
  return <button
    className="create-location-row"
    type="button"
    disabled={disabled || !available}
    onClick={() => root.directoryId && onOpen(root.directoryId)}
  >
    <HardDrive size={18} aria-hidden="true" />
    <span><strong>{root.name}</strong><small>{available ? root.directory : "目录不可访问"}</small></span>
    <ChevronRight size={16} aria-hidden="true" />
  </button>;
}

function DirectoryRow({ directory, disabled, onOpen }: {
  directory: SourceDirectory;
  disabled: boolean;
  onOpen(directoryId: string): void;
}) {
  return <button
    className="create-location-row"
    type="button"
    disabled={disabled}
    onClick={() => onOpen(directory.directoryId)}
  >
    <Folder size={18} aria-hidden="true" />
    <span><strong>{directory.name}</strong><small>文件夹</small></span>
    <ChevronRight size={16} aria-hidden="true" />
  </button>;
}

function LocationBrowser(props: Pick<CreateProjectDialogProps,
  "listing" | "currentDirectoryId" | "busy" | "onRefresh" | "onBrowseDirectory" | "onBrowseRoots" | "onAddRoot"
> & { pickingRoot: boolean; onPickingRoot(value: boolean): void }) {
  const rootListing = props.listing && "roots" in props.listing ? props.listing : null;
  const directoryListing = isDirectoryListing(props.listing) ? props.listing : null;
  const roots = sortedByName(rootListing?.roots ?? []).sort((left, right) => Number(right.isDefault) - Number(left.isDefault));
  const directories = sortedByName(directoryListing?.directories ?? []);

  async function addRoot(): Promise<void> {
    if (props.pickingRoot) return;
    props.onPickingRoot(true);
    try {
      await props.onAddRoot();
    } finally {
      props.onPickingRoot(false);
    }
  }

  return <div className="create-location-browser">
    {directoryListing && props.currentDirectoryId ? <Breadcrumbs
      breadcrumbs={directoryListing.breadcrumbs}
      currentDirectoryId={props.currentDirectoryId}
      disabled={props.busy || props.pickingRoot}
      onBrowseDirectory={props.onBrowseDirectory}
      onBrowseRoots={props.onBrowseRoots}
    /> : <div className="create-location-browser-head">
      <HardDrive size={16} aria-hidden="true" />
      <span>选择项目所在的文件夹</span>
    </div>}

    <div className="create-location-list">
      {!props.listing ? <div className="create-location-empty"><RefreshCw size={18} /><span>正在读取文件目录...</span></div> : null}
      {rootListing && roots.length === 0 ? <div className="create-location-empty"><FolderOpen size={18} /><span>尚未添加可写目录</span></div> : null}
      {rootListing ? roots.map((root) => <RootRow
        key={root.rootId}
        root={root}
        disabled={props.busy || props.pickingRoot}
        onOpen={props.onBrowseDirectory}
      />) : null}
      {directoryListing ? directories.map((directory) => <DirectoryRow
        key={directory.directoryId}
        directory={directory}
        disabled={props.busy || props.pickingRoot}
        onOpen={props.onBrowseDirectory}
      />) : null}
      {directoryListing && directories.length === 0 ? <div className="create-location-empty is-compact"><FolderOpen size={18} /><span>没有子文件夹，可直接使用当前位置</span></div> : null}
    </div>

    <div className="create-location-actions">
      <button className="secondary-command" type="button" disabled={props.busy || props.pickingRoot} onClick={props.onRefresh}>
        <RefreshCw size={15} />刷新
      </button>
      <button className="secondary-command" type="button" disabled={props.busy || props.pickingRoot} onClick={() => void addRoot()}>
        <FolderPlus size={15} />{props.pickingRoot ? "正在选择..." : "新增目录"}
      </button>
    </div>
  </div>;
}

function MapParameterFields({ settings, disabled, onPatch }: {
  settings: MapSettings;
  disabled: boolean;
  onPatch(patch: Partial<MapSettings>): void;
}) {
  const fieldId = useId();
  const error = mapNameError(settings.mapName.trim());
  return <div className="create-parameter-fields">
    <label className="map-setting" htmlFor={`${fieldId}-name`}>
      <span>地图名称</span>
      <input
        id={`${fieldId}-name`}
        className="setting-text"
        type="text"
        value={settings.mapName}
        maxLength={MAP_NAME_MAX_LENGTH}
        placeholder="请输入 2 - 20 个字符"
        spellCheck={false}
        autoComplete="off"
        autoFocus
        disabled={disabled}
        onChange={(event) => onPatch({ mapName: event.target.value })}
      />
    </label>
    {error ? <p className="settings-error create-parameter-error">{error}</p> : null}

    <label className="map-setting" htmlFor={`${fieldId}-mode`}>
      <span>玩法模式</span>
      <select
        id={`${fieldId}-mode`}
        className="setting-select"
        value={settings.gameMode}
        disabled={disabled}
        onChange={(event) => onPatch({ gameMode: Number(event.target.value) })}
      >
        {optionsFor(GAME_MODE_OPTIONS, settings.gameMode, gameModeLabel)
          .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>

    <label className="map-setting" htmlFor={`${fieldId}-size`}>
      <span>地图尺寸</span>
      <select
        id={`${fieldId}-size`}
        className="setting-select"
        value={settings.mapSize}
        disabled={disabled}
        onChange={(event) => onPatch({ mapSize: Number(event.target.value) })}
      >
        {optionsFor(MAP_SIZE_OPTIONS, settings.mapSize, (value) => `未知尺寸 ${value}`)
          .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>

    <label className="map-setting" htmlFor={`${fieldId}-ground`}>
      <span>地板预设</span>
      <select
        id={`${fieldId}-ground`}
        className="setting-select"
        value={settings.groundNameIndex}
        disabled={disabled}
        onChange={(event) => onPatch({ groundNameIndex: Number(event.target.value) })}
      >
        {optionsFor(GROUND_OPTIONS, settings.groundNameIndex, groundLabel)
          .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>

    <label className="map-setting" htmlFor={`${fieldId}-sky`}>
      <span>天空 / 时间</span>
      <select
        id={`${fieldId}-sky`}
        className="setting-select"
        value={settings.skyLevelNameIndex}
        disabled={disabled}
        onChange={(event) => onPatch({ skyLevelNameIndex: Number(event.target.value) })}
      >
        {optionsFor(SKY_OPTIONS, settings.skyLevelNameIndex, skyLabel)
          .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  </div>;
}

/** Location-first project creation: no NativeBaseline work starts before both steps are valid. */
export function CreateProjectDialog(props: CreateProjectDialogProps) {
  const fileAccessMode = useMapFileAccessMode();
  const formId = useId();
  const [step, setStep] = useState<"location" | "parameters">("location");
  const [settings, setSettings] = useState<MapSettings>(() => ({ ...props.initialSettings }));
  const [location, setLocation] = useState<CreateProjectLocation | null>(null);
  const [takenNames, setTakenNames] = useState<readonly string[]>([]);
  const [pickingRoot, setPickingRoot] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const directoryListing = isDirectoryListing(props.listing) ? props.listing : null;
  const currentLocation = fileAccessMode === "picker"
    ? { directoryId: null, label: "浏览器下载位置" } satisfies CreateProjectLocation
    : directoryListing && props.currentDirectoryId
      ? { directoryId: props.currentDirectoryId, label: directoryLabel(directoryListing) } satisfies CreateProjectLocation
      : null;
  const trimmedName = settings.mapName.trim();
  const nameError = mapNameError(trimmedName);
  const fileName = nameError === null ? cugcFileName(trimmedName) : `${trimmedName || "未命名"}.cugc`;
  const duplicate = nameError === null
    && takenNames.some((name) => name.toLocaleLowerCase() === fileName.toLocaleLowerCase());
  const blocked = props.busy || pickingRoot || submitting;
  const createBlocked = blocked || nameError !== null || duplicate || location === null;

  const locationFiles = useMemo(
    () => directoryListing?.sources.map((source) => source.name) ?? [],
    [directoryListing],
  );

  useEffect(() => {
    if (!props.open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || blocked) return;
      // 中文：Escape 在参数步骤先退回上一步，不会直接关闭弹窗。
      if (step === "parameters") setStep("location");
      else props.onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [blocked, props.onClose, step]);

  if (!props.open) return null;

  function continueToParameters(): void {
    const selected = currentLocation;
    if (!selected || blocked) return;
    setLocation(selected);
    setTakenNames(fileAccessMode === "directory" ? locationFiles : []);
    setStep("parameters");
  }

  async function submit(): Promise<void> {
    if (createBlocked || !location) return;
    setSubmitting(true);
    let completed = false;
    try {
      completed = await props.onSubmit(location, { ...settings, mapName: trimmedName });
    } finally {
      setSubmitting(false);
    }
    if (completed) props.onClose();
  }

  return <div
    className="modal-backdrop"
    role="presentation"
    onMouseDown={(event) => { if (isPrimaryButton(event) && !blocked) props.onClose(); }}
  >
    <section
      className="map-dialog create-project-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="创建项目"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <header className="dialog-header">
        <div><h2>创建项目</h2></div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" disabled={blocked} onClick={props.onClose}><X size={18} /></button>
      </header>
      <StepIndicator step={step} />

      {step === "location" ? <div className="create-project-body">
        <div className="create-project-intro">
          <h3>先设定项目位置</h3>
          <p>项目会在创建完成时立即写入并回读验证，不再等待首次保存。</p>
        </div>
        {fileAccessMode === "picker" ? <div className="create-download-location">
          <Download size={24} aria-hidden="true" />
          <div><strong>浏览器下载位置</strong><p>当前设备不提供可持续写入的目录句柄。确认创建后，系统会将 .cugc 下载到浏览器设定的位置。</p></div>
        </div> : <LocationBrowser
          listing={props.listing}
          currentDirectoryId={props.currentDirectoryId}
          busy={props.busy}
          pickingRoot={pickingRoot}
          onPickingRoot={setPickingRoot}
          onRefresh={props.onRefresh}
          onBrowseDirectory={props.onBrowseDirectory}
          onBrowseRoots={props.onBrowseRoots}
          onAddRoot={props.onAddRoot}
        />}
        {currentLocation ? <div className="create-selected-location">
          <FolderOpen size={16} aria-hidden="true" />
          <span><small>当前项目位置</small><strong title={currentLocation.label}>{currentLocation.label}</strong></span>
        </div> : <p className="create-location-required">请打开要保存项目的文件夹。</p>}
      </div> : <form id={formId} className="create-project-body" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="create-project-intro">
          <h3>设定地图参数</h3>
          <p>确认名称、模式、尺寸与环境后，再开始构建项目。</p>
        </div>
        <div className="create-project-target-summary">
          <FolderOpen size={17} aria-hidden="true" />
          <span><small>项目文件</small><strong title={`${location?.label} / ${fileName}`}>{location?.label} / {fileName}</strong></span>
        </div>
        <MapParameterFields
          settings={settings}
          disabled={blocked}
          onPatch={(patch) => setSettings((current) => ({ ...current, ...patch }))}
        />
        {duplicate ? <p className="settings-error create-parameter-error">当前位置已存在「{fileName}」，请更换地图名称。</p> : null}
        <div className="create-project-review">
          <File size={16} aria-hidden="true" />
          <p>点击创建后，将构建 NativeBaseline、生成 .cugc、写入所选位置并回读验证；全部成功后才打开项目。</p>
        </div>
      </form>}

      <footer className="dialog-footer create-project-footer">
        {step === "location" ? <>
          <button className="secondary-command" type="button" disabled={blocked} onClick={props.onClose}>取消</button>
          <button key="next" className="primary-command" type="button" disabled={blocked || currentLocation === null} onClick={continueToParameters}>下一步：地图参数</button>
        </> : <>
          <button className="secondary-command" type="button" disabled={blocked} onClick={() => setStep("location")}>返回修改位置</button>
          <button key="create" className="primary-command" type="submit" form={formId} disabled={createBlocked}>
            {submitting || props.busy ? "正在创建..." : "创建并打开"}
          </button>
        </>}
      </footer>
    </section>
  </div>;
}
