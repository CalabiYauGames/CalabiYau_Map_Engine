// 中文：设置弹窗：相机、显示、画质、编辑、文件目录、MCP 与关于分页。
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  FolderPlus,
  Gauge,
  HardDrive,
  Info,
  Link,
  Monitor,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { browseForMapRoot } from "../api/addMapRoot";
import { isAbortError, messageFor } from "../api/errorMessage";
import { listMaps } from "../api/listMaps";
import { removeMapRoot } from "../api/removeMapRoot";
import type { SourceListResponse, SourceRoot } from "../api/contracts";
import { buildVersionManifest } from "../project/versionRegistry";
import { gpuPreferenceOptions, gpuReport, type GpuPreference, type GpuReport } from "../scene/gpuSupport";
import {
  IMAGE_QUALITY_ORDER,
  IMAGE_QUALITY_PRESETS,
  SETTING_CHOICES,
  SETTING_RANGES,
  imageQualityOf,
  settingsAreDefault,
  type ImageQuality,
  type SettingRange,
  type ViewerSettings,
} from "../state/settingsStore";
import { sortRoots } from "./workspace/sourceTree";
import { keyboardLockSupported } from "./keyboardGuards";
import { isPrimaryButton } from "./pointerGuards";
import { useDefaultInputInterfaceMode, useInputInterfaceMode } from "./inputInterface";
import { shouldShowVirtualControls, useVirtualControlsStore } from "../state/virtualControlsStore";
import { useVirtualInputStore } from "../state/virtualInputStore";
import {
  VIRTUAL_GLOBAL_OPACITY_RANGE,
  VIRTUAL_GLOBAL_SCALE_RANGE,
  type VirtualControlsMode,
} from "./virtual/virtualControlTypes";
import { useMapFileAccessMode } from "./mapFileAccessMode";
import { isMobileDevice } from "./MobileFullscreenGuide";
import { McpSettingsPane } from "./McpSettingsPane";

type SettingsSection = "camera" | "display" | "quality" | "editing" | "roots" | "mcp" | "about";

/** The game's own names for its 整体图像质量 tiers, in its own order. */
const IMAGE_QUALITY_LABELS: Record<ImageQuality, string> = {
  low: "低",
  medium: "中",
  high: "高",
  ultra: "极高",
};

const GPU_PREFERENCE_LABELS: Record<GpuPreference, string> = {
  default: "系统自动",
  "high-performance": "高性能优先",
  "low-power": "节能优先",
};

/** Keep native select options readable while the full ANGLE string stays below. */
function gpuChoiceAdapterName(adapter: string): string {
  const angle = /^ANGLE \((.*)\)$/.exec(adapter.trim());
  if (!angle) return adapter;
  const vendorEnd = angle[1].indexOf(",");
  if (vendorEnd < 0) return adapter;
  let name = angle[1].slice(vendorEnd + 1).trim();
  if (/swiftshader/i.test(name)) return "SwiftShader（软件）";
  name = name
    .replace(/^ANGLE Metal Renderer:\s*/i, "")
    .replace(/\s+\(0x[0-9a-f]+\)/i, "")
    .replace(/\s+(?:Direct3D\d+|D3D\d+|OpenGL(?:\s+ES)?|Vulkan(?:\s+\d+(?:\.\d+)*)?|vs_\d+_\d+).*$/i, "")
    .replace(/,\s*(?:Unspecified Version|D3D\d+).*$/i, "")
    .trim();
  return name || adapter;
}

/**
 * The tier row's values: one per tier, plus -1 for 自定义.
 *
 * The row reads the tier off the settings rather than storing it, so 自定义 is
 * an answer it can arrive at but never one it can be set to -- picking it would
 * mean "change nothing", which the handler below does.
 */
const QUALITY_CHOICES: readonly number[] = [-1, ...IMAGE_QUALITY_ORDER.map((_, index) => index)];

interface SettingsDialogProps {
  open: boolean;
  settings: ViewerSettings;
  /** Main viewport's live context, once the controller has created it. */
  activeGpu?: { report: GpuReport; accelerated: boolean } | null;
  /** A scene import or export is in flight, so root changes have to wait. */
  busy: boolean;
  /** `null` until the boot probe has run. */
  fileSystemSupported: boolean | null;
  /** Baked libraries that failed to load; `null` until boot has checked. */
  librariesMissing: string[] | null;
  /** Initial section to show when opening the dialog. */
  initialSection?: SettingsSection;
  /** The touch overlay is mounted, so its layout editor can actually open. */
  virtualLayoutEditable?: boolean;
  onPatch(values: Partial<ViewerSettings>): void;
  onReset(): void;
  onClose(): void;
  /** Keeps the rest of the app in step after a root is added or removed. */
  onRootsChanged(listing: SourceListResponse): void;
}

const SECTIONS: { id: SettingsSection; label: string; icon: React.ReactNode }[] = [
  { id: "camera", label: "相机与操作", icon: <Gauge size={15} /> },
  { id: "display", label: "显示与渲染", icon: <Monitor size={15} /> },
  { id: "quality", label: "画质", icon: <Sparkles size={15} /> },
  { id: "editing", label: "编辑与保存", icon: <Save size={15} /> },
  { id: "roots", label: "文件目录", icon: <HardDrive size={15} /> },
  { id: "mcp", label: "MCP", icon: <Link size={15} /> },
  { id: "about", label: "关于", icon: <Info size={15} /> },
];

function SliderRow({ label, hint, value, range, format, disabled, onChange }: {
  label: string;
  hint: string;
  value: number;
  range: SettingRange;
  format(value: number): string;
  disabled?: boolean;
  onChange(value: number): void;
}) {
  const id = useId();
  return <div className={`setting-row${disabled ? " is-disabled" : ""}`}>
    <div className="setting-copy"><label htmlFor={id}>{label}</label><small>{hint}</small></div>
    <div className="setting-control">
      <input
        id={id}
        type="range"
        min={range.min}
        max={range.max}
        step={range.step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
      <output className="setting-value" htmlFor={id}>{format(value)}</output>
    </div>
  </div>;
}

function ToggleRow({ label, hint, checked, disabled, onChange }: {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange(value: boolean): void;
}) {
  const id = useId();
  return <div className={`setting-row${disabled ? " is-disabled" : ""}`}>
    <div className="setting-copy"><label htmlFor={id}>{label}</label><small>{hint}</small></div>
    <div className="setting-control">
      <input
        className="setting-checkbox"
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </div>
  </div>;
}

function ColorRow({ label, hint, value, onChange }: {
  label: string;
  hint: string;
  value: string;
  onChange(value: string): void;
}) {
  const id = useId();
  return <div className="setting-row">
    <div className="setting-copy"><label htmlFor={id}>{label}</label><small>{hint}</small></div>
    <div className="setting-control">
      <input className="setting-color" id={id} type="color" value={value} onChange={(event) => onChange(event.target.value)} />
      <span className="setting-value mono">{value}</span>
    </div>
  </div>;
}

/**
 * One of a fixed list of numbers, rather than a range.
 *
 * Sample counts, mip scales and anisotropy are powers of two the hardware
 * either honours or rounds to, so a slider would offer values that quietly
 * become other values. The list is rendered exactly as `SETTING_CHOICES` orders
 * it, which is best quality first.
 */
function ChoiceRow({ label, hint, value, choices, format, disabled, onChange }: {
  label: string;
  hint: string;
  value: number;
  choices: readonly number[];
  format(value: number): string;
  disabled?: boolean;
  onChange(value: number): void;
}) {
  const id = useId();
  return <div className={`setting-row${disabled ? " is-disabled" : ""}`}>
    <div className="setting-copy"><label htmlFor={id}>{label}</label><small>{hint}</small></div>
    <div className="setting-control">
      <select
        className="setting-select"
        id={id}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        {choices.map((choice) => <option key={choice} value={choice}>{format(choice)}</option>)}
      </select>
    </div>
  </div>;
}

function SelectRow<Value extends string>({ label, hint, value, choices, disabled, title, onChange }: {
  label: string;
  hint: string;
  value: Value;
  choices: readonly { value: Value; label: string; disabled?: boolean }[];
  disabled?: boolean;
  title?: string;
  onChange(value: Value): void;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return <div className={`setting-row${disabled ? " is-disabled" : ""}`}>
    <div className="setting-copy"><label htmlFor={id}>{label}</label><small id={hintId}>{hint}</small></div>
    <div className="setting-control">
      <select
        className="setting-select setting-select--wide"
        id={id}
        value={value}
        disabled={disabled}
        title={title}
        aria-describedby={hintId}
        onChange={(event) => onChange(event.target.value as Value)}
      >
        {choices.map((choice) => <option key={choice.value} value={choice.value} disabled={choice.disabled}>{choice.label}</option>)}
      </select>
    </div>
  </div>;
}

const VIRTUAL_MODE_CHOICES: readonly { value: VirtualControlsMode; label: string }[] = [
  { value: "auto", label: "自动（移动端及触屏显示）" },
  { value: "on", label: "始终显示" },
  { value: "off", label: "关闭" },
];

/**
 * The touch overlay's own preferences.
 *
 * Offered only where touch is in play -- a touch device, a touch press on a
 * hybrid, or a user who already switched the overlay away from "auto" -- so a
 * mouse-and-keyboard desktop sees exactly the pane it always had.
 */
function VirtualControlsSettings({ layoutEditable, onEditLayout }: { layoutEditable: boolean; onEditLayout(): void }) {
  const mode = useVirtualControlsStore((state) => state.mode);
  const globalScale = useVirtualControlsStore((state) => state.globalScale);
  const globalOpacity = useVirtualControlsStore((state) => state.globalOpacity);
  const setMode = useVirtualControlsStore((state) => state.setMode);
  const setGlobalScale = useVirtualControlsStore((state) => state.setGlobalScale);
  const setGlobalOpacity = useVirtualControlsStore((state) => state.setGlobalOpacity);
  const resetLayout = useVirtualControlsStore((state) => state.resetLayout);
  return <>
    <h3 className="settings-subheading">虚拟按键</h3>
    <SelectRow
      label="虚拟按键"
      hint="屏幕上的移动摇杆、视角触控板与编辑按键。键盘和鼠标操作不受影响。"
      value={mode}
      choices={VIRTUAL_MODE_CHOICES}
      onChange={setMode}
    />
    <SliderRow
      label="按键整体大小"
      hint="所有虚拟按键的尺寸倍数；单个按键可在布局编辑中另行调整。"
      value={globalScale}
      range={{ min: VIRTUAL_GLOBAL_SCALE_RANGE.min, max: VIRTUAL_GLOBAL_SCALE_RANGE.max, step: 0.05 }}
      format={(value) => `${value.toFixed(2)}×`}
      disabled={mode === "off"}
      onChange={setGlobalScale}
    />
    <SliderRow
      label="按键不透明度"
      hint="所有虚拟按键的不透明度；单个按键可在布局编辑中另行调整。"
      value={globalOpacity}
      range={{ min: VIRTUAL_GLOBAL_OPACITY_RANGE.min, max: VIRTUAL_GLOBAL_OPACITY_RANGE.max, step: 0.05 }}
      format={(value) => `${Math.round(value * 100)}%`}
      disabled={mode === "off"}
      onChange={setGlobalOpacity}
    />
    <div className={`setting-row${layoutEditable ? "" : " is-disabled"}`}>
      <div className="setting-copy">
        <span>按键布局</span>
        <small>{layoutEditable
          ? "拖动按键调整位置，单独设置大小、透明度或隐藏。横屏与竖屏各有一套布局。"
          : "虚拟按键显示后才能编辑布局；在本设备上请将「虚拟按键」设为始终显示。"}</small>
      </div>
      <div className="setting-control setting-control--actions">
        <button type="button" className="table-command" disabled={!layoutEditable} onClick={onEditLayout}>编辑布局</button>
        <button
          type="button"
          className="table-command"
          disabled={!layoutEditable}
          onClick={() => {
            resetLayout("landscape");
            resetLayout("portrait");
          }}
        >恢复默认</button>
      </div>
    </div>
  </>;
}

function CameraPane({ settings, virtualLayoutEditable, onPatch, onEditVirtualLayout }: {
  settings: ViewerSettings;
  virtualLayoutEditable: boolean;
  onPatch(values: Partial<ViewerSettings>): void;
  onEditVirtualLayout(): void;
}) {
  const inputMode = useInputInterfaceMode();
  const capabilityMode = useDefaultInputInterfaceMode();
  const virtualMode = useVirtualControlsStore((state) => state.mode);
  const mobileDevice = isMobileDevice();
  const virtualShown = shouldShowVirtualControls(virtualMode, capabilityMode, mobileDevice);
  const touchInPlay = mobileDevice || inputMode === "touch" || capabilityMode === "touch" || virtualMode !== "auto";
  return <section className="settings-section">
    <h3>相机与操作</h3>
    <SliderRow
      label="基准移动速度"
      hint={inputMode === "touch"
        ? virtualShown
          ? "移动摇杆推到底、双指平移或捏合视角时的基准速度。速度按键可临时调整，改动此项会覆盖临时值。"
          : "双指平移或捏合视角时的基准速度。"
        : "键盘移动时每秒经过的世界单位。滚轮可临时调整，改动此项会覆盖临时值。"}
      value={settings.moveSpeed}
      range={SETTING_RANGES.moveSpeed}
      format={(value) => `${value.toFixed(1)} u/s`}
      onChange={(moveSpeed) => onPatch({ moveSpeed })}
    />
    {inputMode === "touch" && virtualShown ? <SliderRow
      label="加速倍率"
      hint="开启「加速」按键时的速度倍数。"
      value={settings.boostMultiplier}
      range={SETTING_RANGES.boostMultiplier}
      format={(value) => `${value.toFixed(1)}×`}
      onChange={(boostMultiplier) => onPatch({ boostMultiplier })}
    /> : null}
    {inputMode === "desktop" ? <SliderRow
      label="加速倍率"
      hint="按住 Shift 时的速度倍数。"
      value={settings.boostMultiplier}
      range={SETTING_RANGES.boostMultiplier}
      format={(value) => `${value.toFixed(1)}×`}
      onChange={(boostMultiplier) => onPatch({ boostMultiplier })}
    /> : null}
    <SliderRow
      label="视角灵敏度"
      hint={inputMode === "touch"
        ? virtualShown ? "视角触控板、单指拖动与双指旋转视角时的速度倍数。" : "双指旋转视角时的速度倍数。"
        : "右键拖动视角时的速度倍数。"}
      value={settings.pointerSensitivity}
      range={SETTING_RANGES.pointerSensitivity}
      format={(value) => `${value.toFixed(2)}×`}
      onChange={(pointerSensitivity) => onPatch({ pointerSensitivity })}
    />
    <ToggleRow
      label="反转垂直视角"
      hint="开启后向下拖动为抬头，与飞行摇杆一致。"
      checked={settings.invertPointerY}
      onChange={(invertPointerY) => onPatch({ invertPointerY })}
    />
    <SliderRow
      label="视野范围 (FOV)"
      hint="垂直视野角度。数值越大视野越广，边缘透视越强。"
      value={settings.fieldOfView}
      range={SETTING_RANGES.fieldOfView}
      format={(value) => `${Math.round(value)}°`}
      onChange={(fieldOfView) => onPatch({ fieldOfView })}
    />
    {inputMode === "desktop" ? <ToggleRow
      label="全屏时接管系统快捷键"
      hint={keyboardLockSupported()
        ? "浏览器快捷键（Ctrl+S、Ctrl+F、F5、Alt+←…）一律已被拦截。开启本项后，进入全屏还会接管 Ctrl+W、Ctrl+T、Ctrl+Tab 这些平时拦不下来的键。按 F11 进出全屏。"
        : "当前浏览器不支持键盘独占（仅 Chrome、Edge 等 Chromium 内核可用）。浏览器快捷键的常规拦截不受影响，仍然生效。"}
      checked={settings.keyboardLock}
      disabled={!keyboardLockSupported()}
      onChange={(keyboardLock) => onPatch({ keyboardLock })}
    /> : null}
    {touchInPlay ? <VirtualControlsSettings
      layoutEditable={virtualShown && virtualLayoutEditable}
      onEditLayout={onEditVirtualLayout}
    /> : null}
  </section>;
}

/**
 * The renderer preferences that are not a quality trade.
 *
 * The adapter policy comes first because changing it rebuilds the context.
 * Everything on the 画质 pane still hangs off GPU 加速: when it is off -- by
 * choice or because the browser is rasterising in software -- that whole pane
 * is shown disabled rather than left looking live.
 */
function DisplayPane({ settings, activeGpu, onPatch }: {
  settings: ViewerSettings;
  activeGpu?: { report: GpuReport; accelerated: boolean } | null;
  onPatch(values: Partial<ViewerSettings>): void;
}) {
  const options = gpuPreferenceOptions();
  const requestedGpu = gpuReport(settings.gpuPreference);
  const inputMode = useInputInterfaceMode();
  const liveVetoed = settings.gpuAcceleration && activeGpu !== null && activeGpu !== undefined && !activeGpu.accelerated;
  const vetoed = requestedGpu.status !== "hardware" || liveVetoed;
  const accelerated = settings.gpuAcceleration && !vetoed;
  const gpu = activeGpu?.report ?? (accelerated ? requestedGpu : gpuReport("low-power"));
  const choices = options.map(({ preference, report }) => ({
    value: preference,
    label: `${report.adapter
      ? `${GPU_PREFERENCE_LABELS[preference]} · ${gpuChoiceAdapterName(report.adapter)}`
      : GPU_PREFERENCE_LABELS[preference]}${report.status === "unavailable" ? "（不可用）" : ""}`,
    disabled: report.status === "unavailable",
  }));
  const distinctAdapters = new Set(options
    .map(({ report }) => report.adapter)
    .filter((adapter): adapter is string => Boolean(adapter))).size;
  return <section className="settings-section">
    <h3>显示与渲染</h3>
    <SelectRow
      label="渲染 GPU"
      hint="创建 WebGL 渲染器时向浏览器请求的适配器类型。切换会短暂重建视口；最终使用哪块显卡由浏览器与系统决定。"
      value={settings.gpuPreference}
      choices={choices}
      disabled={options.every(({ report }) => report.status === "unavailable")}
      title={requestedGpu.adapter ?? undefined}
      onChange={(gpuPreference) => onPatch({ gpuPreference })}
    />
    <ToggleRow
      label="GPU 加速"
      hint="允许「画质」中的多重采样、辉光、各向异性过滤与高分辨率渲染运行。关闭后进入兼容模式：节能适配器、渲染分辨率 1×、不做后处理。"
      checked={accelerated}
      disabled={vetoed}
      onChange={(gpuAcceleration) => onPatch({ gpuAcceleration })}
    />
    <p className="settings-note settings-gpu-result" role="status">
      当前渲染适配器：<span className="mono">{gpu.adapter ?? "浏览器未公开名称"}</span>
      {distinctAdapters <= 1 && gpu.adapter ? "。各策略返回同一适配器，浏览器当前未提供 GPU 切换。" : null}
    </p>
    {vetoed ? <p className="settings-warning" role="status">
      <TriangleAlert size={15} aria-hidden="true" />
      <span>{requestedGpu.status !== "hardware"
        ? `无法开启 GPU 加速：${requestedGpu.reason}。${requestedGpu.remedy}`
        : "主视口实际创建的上下文未获得硬件加速，已自动进入兼容模式。请检查浏览器图形加速设置与显卡驱动。"}在此期间视口仍可绘制，但大地图会明显掉帧。</span>
    </p> : null}
    <ToggleRow
      label="世界坐标轴"
      hint="原点处的 XYZ 指示线。网格、NavMesh 与 Actor 的开关在顶部工具栏。"
      checked={settings.showAxes}
      onChange={(showAxes) => onPatch({ showAxes })}
    />
    <ColorRow
      label="视口背景色"
      hint="场景之外的清屏颜色。"
      value={settings.backgroundColor}
      onChange={(backgroundColor) => onPatch({ backgroundColor })}
    />
    <ToggleRow
      label="载入后使用默认视角"
      hint={inputMode === "touch"
        ? "首次载入一张地图时回到原点上方并面向地图；关闭后可轻触顶部的默认视角按钮手动定位。"
        : "首次载入一张地图时回到原点上方并面向地图；切回本次会话看过的地图会回到离开时的视角。关闭后载入完全不移动相机，可用工具栏 Home 按钮或 Home 键手动定位。"}
      checked={settings.frameOnLoad}
      onChange={(frameOnLoad) => onPatch({ frameOnLoad })}
    />
  </section>;
}

/**
 * What the frame is allowed to spend, itemised.
 *
 * Ordered by where the cost lands rather than by what the setting is called:
 * the resolution every other per-pixel cost is multiplied by comes first, then
 * the two passes that cost a whole trip over the frame, then the one paid per
 * texture fetch. Every hint says which direction the trade runs, because "8×"
 * on its own tells a builder nothing about what it will cost them.
 *
 * The whole pane hangs off GPU 加速 and goes disabled with it: none of this is
 * something a software rasteriser can be asked for.
 */
function QualityPane({ settings, activeGpu, onPatch }: {
  settings: ViewerSettings;
  activeGpu?: { report: GpuReport; accelerated: boolean } | null;
  onPatch(values: Partial<ViewerSettings>): void;
}) {
  const gpu = gpuReport(settings.gpuPreference);
  const accelerated = settings.gpuAcceleration
    && gpu.status === "hardware"
    && (activeGpu?.accelerated ?? true);
  const bloomOn = settings.bloom && accelerated;
  const gameOn = settings.gameRendering && accelerated;
  const tier = imageQualityOf(settings);
  return <section className="settings-section">
    <h3>画质</h3>
    <p className="settings-note">这些设置只改变视口如何绘制，不改动地图数据。改动立即生效，帧率与绘制统计见底部状态栏。{accelerated ? "" : "GPU 加速已关闭或不可用，本页设置暂不生效。"}</p>
    <ChoiceRow
      label="整体图像质量"
      hint="按游戏自己的档位一次设定下面全部，动了下面任何一项就变回「自定义」。要和游戏截图对比就选「低」——游戏那份截图正是在全屏泛光、阴影、屏幕空间环境遮蔽全关下截的。"
      value={tier === null ? -1 : IMAGE_QUALITY_ORDER.indexOf(tier)}
      choices={QUALITY_CHOICES}
      format={(value) => (value < 0 ? "自定义" : IMAGE_QUALITY_LABELS[IMAGE_QUALITY_ORDER[value]])}
      disabled={!accelerated}
      onChange={(value) => { if (value >= 0) onPatch(IMAGE_QUALITY_PRESETS[IMAGE_QUALITY_ORDER[value]]); }}
    />
    <ToggleRow
      label="游戏画面还原"
      hint={accelerated
        ? "按所选天空关卡自己的渲染管线绘制：它的太阳（含色温）与级联阴影、它的天光 HDR 探针作为环境光与反射、它的高度雾、环境光遮蔽、六段辉光与暗角，以及它的胶片曲线与调色。这里的每个数字都来自游戏烘焙好的关卡。关闭则回到编辑器自己的中性打光——平、亮、好搭积木。"
        : "按游戏自己的渲染管线绘制。需要 GPU 加速。"}
      checked={gameOn}
      disabled={!accelerated}
      onChange={(gameRendering) => onPatch({ gameRendering })}
    />
    <ChoiceRow
      label="阴影"
      hint="太阳的四级级联共用的图集边长，中档即每级 1024。阴影投得多远、分几级、怎么分布、边缘多软全部由关卡决定，只有这一个数字是给机器的：每一级都要把地图的实体几何重画一遍。游戏自己的画质面板里这一项是关的。"
      value={settings.shadowResolution}
      choices={SETTING_CHOICES.shadowResolution}
      format={(value) => (value === 0 ? "关" : value >= 4096 ? "高" : value >= 2048 ? "中" : "低")}
      disabled={!gameOn}
      onChange={(shadowResolution) => onPatch({ shadowResolution })}
    />
    <ToggleRow
      label="屏幕空间环境遮蔽"
      hint="按关卡自己的强度与半径把相接的表面压暗。地图几乎全是直角，不开的话每一条接缝都被天光从两侧照满，看起来像缝而不像角。需要场景深度预渲染，外加一遍半分辨率计算与一次模糊；游戏自己的画质面板里也是关的。"
      checked={settings.ambientOcclusion && gameOn}
      disabled={!gameOn}
      onChange={(ambientOcclusion) => onPatch({ ambientOcclusion })}
    />
    <ToggleRow
      label="屏幕空间反射"
      hint="让金属与光滑表面映出周围环境。游戏用的是屏幕空间追踪，只能反射屏幕上已有的东西，所以天然只在近处成立；这里能拿到的是天光的 HDR 探针，两百米外的墙和两米外的墙照的是同一面镜子。所以开启时反射只保留 6 米以内，26 米外衰减到二十分之一。游戏自己的画质面板里这一项是关的。"
      checked={settings.screenSpaceReflections && gameOn}
      disabled={!gameOn}
      onChange={(screenSpaceReflections) => onPatch({ screenSpaceReflections })}
    />
    <ToggleRow
      label="校色"
      hint="按关卡后处理体积里的饱和度、对比度、伽马、增益与偏移调色——三种天空都把对比度抬了 5%。关掉只去掉调色，胶片曲线还在：没有曲线高光就无处安放，那在游戏里也不是一个可关的项。"
      checked={settings.colorGrading && gameOn}
      disabled={!gameOn}
      onChange={(colorGrading) => onPatch({ colorGrading })}
    />
    <SliderRow
      label="渲染分辨率上限"
      hint={accelerated
        ? "以设备像素比为上限的倍数。每个像素的开销都乘在这一项上，掉帧时最该先降它——1.5× 是 1× 的 2.25 倍片元。"
        : "以设备像素比为上限的倍数。GPU 加速关闭时固定为 1×。"}
      value={accelerated ? settings.pixelRatioCap : 1}
      range={SETTING_RANGES.pixelRatioCap}
      format={(value) => `${value.toFixed(2)}×`}
      disabled={!accelerated}
      onChange={(pixelRatioCap) => onPatch({ pixelRatioCap })}
    />
    <ChoiceRow
      label="多重采样抗锯齿"
      hint="平滑几何边缘。地图几乎全是硬直边，这一项观感差别最明显，代价也最大：开启辉光时场景画进半浮点缓冲，每多一档采样就多一份写入与解析。关闭会重建渲染器，画面会闪一下；关闭辉光时浏览器自行决定采样数，此项只作开关。"
      value={settings.antialiasing}
      choices={SETTING_CHOICES.antialiasing}
      format={(value) => (value === 0 ? "关闭" : `${value}×`)}
      disabled={!accelerated}
      onChange={(antialiasing) => onPatch({ antialiasing })}
    />
    <ToggleRow
      label="全屏泛光"
      hint={gameOn
        ? "游戏画面下是六段高斯叠加的宽幅辉光，宽度与强度都由关卡的后处理体积给出；这是画面里最费的一项，关掉不影响暗角与胶片曲线。"
        : accelerated
          ? "让出生点光柱、伤害区火焰等自发光材质真正发光。多一遍全屏后处理，低端设备可关闭。"
          : "让自发光材质真正发光。需要一遍全屏后处理，GPU 加速关闭时不可用。"}
      checked={bloomOn}
      disabled={!accelerated}
      onChange={(bloom) => onPatch({ bloom })}
    />
    <ChoiceRow
      label="泛光分辨率"
      hint="辉光是模糊出来的低频图像，本来就没有细节可言，降到一半只需四分之一的片元而几乎看不出差别。后处理吃帧时先降这一项。"
      value={settings.bloomScale}
      choices={SETTING_CHOICES.bloomScale}
      format={(value) => (value === 1 ? "完整" : `1/${Math.round(1 / value)}`)}
      disabled={!bloomOn}
      onChange={(bloomScale) => onPatch({ bloomScale })}
    />
    <ChoiceRow
      label="纹理采样"
      hint="掠射角下地面与墙面贴图的清晰度。这些贴图每格重复一次，只用三线性时房间的远端会糊成一片；各向异性按采样次数计费，正好落在大地图最费片元的地方。实际档位受显卡上限限制。"
      value={settings.anisotropy}
      choices={SETTING_CHOICES.anisotropy}
      format={(value) => (value === 1 ? "三线性" : `各向异性 ${value}×`)}
      disabled={!accelerated}
      onChange={(anisotropy) => onPatch({ anisotropy })}
    />
    <ToggleRow
      label="特效柔化边缘"
      hint="让风洞、火焰等特效在穿过地面处渐隐，而不是切出一条直线。需要先把场景深度单独画一遍，关闭可省掉整趟几何 pass；地图里没有此类特效时本来就不会画。"
      checked={settings.softParticles && accelerated}
      disabled={!accelerated}
      onChange={(softParticles) => onPatch({ softParticles })}
    />
  </section>;
}

/**
 * When the editor writes back on its own.
 *
 * Its own pane rather than a row on 地图目录 below: what the roots pane manages
 * is which folders this page may touch, and this is what the editor does with
 * one of them unprompted -- the only setting here that changes a file on disk.
 *
 * The hint spells out all three things it cannot do, because each of them is a
 * case where a ticked box would otherwise be doing nothing: a map with no file
 * of its own, a directory whose write permission was declined when it was asked
 * for. Autosave is a write-only checkpoint, so it does not replace the live
 * edit session or its interaction history.
 */
function EditingPane({ settings, onPatch }: { settings: ViewerSettings; onPatch(values: Partial<ViewerSettings>): void }) {
  const fileAccessMode = useMapFileAccessMode();
  return <section className="settings-section">
    <h3>编辑与保存</h3>
    <p className="settings-note">{fileAccessMode === "picker"
      ? "从系统选择的文件没有写入句柄，因此只能另存或下载副本，不会覆盖原文件，也不会自动保存。下列自动保存设置仅在之后使用桌面端目录来源时生效。"
      : "自动保存只会把当前内容写回地图自己的文件。写入在后台完成，不会重新加载场景，也不会清除选择、框选或撤销历史；结果只在右下角提示一行。"}</p>
    <SelectRow
      label="选中内容面板"
      hint={settings.selectionPanelTrigger === "context-menu"
        ? "点击右键时在光标处弹出面板。"
        : "编辑面板内容直接显示在右侧边栏。"}
      value={settings.selectionPanelTrigger}
      choices={[
        { value: "context-menu", label: "右键菜单" },
        { value: "box-selection", label: "侧边栏" },
      ]}
      onChange={(selectionPanelTrigger) => onPatch({ selectionPanelTrigger })}
    />
    <ToggleRow
      label="自动保存"
      hint={fileAccessMode === "picker"
        ? "手机系统文件选择器只授予读取权限，本设置不会写回这类文件。"
        : "默认开启。每隔一段时间把未保存的改动写回项目文件。仅对从「文件目录」打开且已绑定可写项目目标的内容生效——生成后还没落盘的项目没有文件可写，浏览器也只允许由点击来选择新文件。写入权限在添加目录、以及每次重新打开项目的那一次点击里一并取得；若当时拒绝过，会提示而不会静默失败。"}
      checked={settings.autoSave}
      onChange={(autoSave) => onPatch({ autoSave })}
    />
    <ChoiceRow
      label="自动保存间隔"
      hint="每到间隔检查一次：只有当前地图确实有未保存的改动、且没有其他读写正在进行时才写回，否则跳过等下一次。"
      value={settings.autoSaveMinutes}
      choices={SETTING_CHOICES.autoSaveMinutes}
      format={(value) => `${value} 分钟`}
      disabled={!settings.autoSave}
      onChange={(autoSaveMinutes) => onPatch({ autoSaveMinutes })}
    />
  </section>;
}

/**
 * The mounted map roots, with the folder picker and the only way to unmount one.
 *
 * The roots are fetched here instead of being handed down: the app's own listing
 * follows the user around the directory tree, while this pane always needs the
 * roots themselves. `onRootsChanged` hands each mutation back so the open dialog
 * and the workspace tree do not keep showing a folder that is no longer mounted.
 */
function RootsPane({ busy, fileSystemSupported, onRootsChanged }: {
  busy: boolean;
  fileSystemSupported: boolean | null;
  onRootsChanged(listing: SourceListResponse): void;
}) {
  const [roots, setRoots] = useState<SourceRoot[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const listing = await listMaps();
      if (aliveRef.current) setRoots(sortRoots(listing.roots));
    } catch (caught) {
      if (!aliveRef.current || isAbortError(caught)) return;
      setRoots([]);
      setError(messageFor(caught));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const mutate = useCallback(async (key: string, run: () => Promise<SourceListResponse | null>): Promise<void> => {
    setError(null);
    setConfirming(null);
    setPending(key);
    try {
      const listing = await run();
      if (!aliveRef.current || !listing) return;
      setRoots(sortRoots(listing.roots));
      onRootsChanged(listing);
    } catch (caught) {
      if (aliveRef.current && !isAbortError(caught)) setError(messageFor(caught));
    } finally {
      if (aliveRef.current) setPending(null);
    }
  }, [onRootsChanged]);

  const locked = busy || pending !== null;

  return <section className="settings-section">
    <h3>文件目录</h3>
    <p className="settings-note">已授权的本地文件夹，供打开对话框与工作区树列出其中的 .data 文件。移除只会撤销本页面的访问授权，磁盘上的文件不受影响。</p>
    {fileSystemSupported === false
      ? <div className="settings-empty">当前浏览器不支持本地目录访问，请改用 Chrome 或 Edge。</div>
      : null}
    {error ? <p className="settings-error">{error}</p> : null}
    {roots === null ? <div className="settings-empty">正在读取文件目录...</div> : null}
    {roots?.length === 0 ? <div className="settings-empty">尚未添加文件目录。</div> : null}
    {roots?.length ? <ul className="settings-roots">
      {roots.map((root) => <li key={root.rootId} className={`settings-root${root.available ? "" : " is-unavailable"}`}>
        <span className="settings-root-icon" aria-hidden="true"><HardDrive size={16} /></span>
        <span className="settings-root-copy">
          <strong title={root.directory}>{root.name}</strong>
          <small>{root.isDefault ? "默认目录" : root.available ? "已授权" : "不可访问，请移除后重新添加"}</small>
        </span>
        {confirming === root.rootId
          ? <span className="settings-root-confirm">
            <span>移除该目录？</span>
            <button className="table-command" type="button" disabled={locked} onClick={() => void mutate(root.rootId, () => removeMapRoot(root.rootId))}>确认</button>
            <button className="secondary-command" type="button" onClick={() => setConfirming(null)}>取消</button>
          </span>
          : <button
            className="icon-button"
            type="button"
            title="移除该文件目录"
            aria-label={`移除文件目录 ${root.name}`}
            disabled={locked}
            onClick={() => setConfirming(root.rootId)}
          ><Trash2 size={15} /></button>}
      </li>)}
    </ul> : null}
    <div className="settings-actions">
      <button
        className="primary-command"
        type="button"
        disabled={locked || fileSystemSupported === false}
        onClick={() => void mutate("add", async () => (await browseForMapRoot()).listing)}
      ><FolderPlus size={15} />{pending === "add" ? "正在选择目录..." : "新增目录"}</button>
      <button className="secondary-command" type="button" disabled={locked} onClick={() => void load()}><RefreshCw size={15} />刷新</button>
    </div>
  </section>;
}

function AboutPane({ settings, activeGpu, fileSystemSupported, librariesMissing }: {
  settings: ViewerSettings;
  activeGpu?: { report: GpuReport; accelerated: boolean } | null;
  fileSystemSupported: boolean | null;
  librariesMissing: string[] | null;
}) {
  const fileAccessMode = useMapFileAccessMode();
  const libraries = librariesMissing === null
    ? "尚未检测"
    : librariesMissing.length === 0 ? "已全部加载" : `未加载 ${librariesMissing.join("、")}`;
  const requestedGpu = gpuReport(settings.gpuPreference);
  const gpu = activeGpu?.report ?? (settings.gpuAcceleration && requestedGpu.status === "hardware"
    ? requestedGpu
    : gpuReport("low-power"));
  const versions = buildVersionManifest();
  return <>
    <section className="settings-section">
      <h3>运行环境</h3>
      <dl className="settings-facts">
        <div>
          <dt>{fileAccessMode === "picker" ? "系统文件读取" : "本地目录访问"}</dt>
          <dd>{fileAccessMode === "picker"
            ? "可用（.data 单选或多选，仅当前页面会话）"
            : fileSystemSupported === null ? "尚未检测" : fileSystemSupported ? "可用（File System Access API）" : "不可用，请改用 Chrome 或 Edge"}</dd>
        </div>
        <div>
          <dt>图形适配器</dt>
          <dd>{gpu.status === "hardware" ? gpu.adapter ?? "硬件加速可用（浏览器未公开适配器名称）" : `${gpu.reason}，无法启用 GPU 加速`}</dd>
        </div>
        <div><dt>离线资源库</dt><dd>{libraries}</dd></div>
        <div><dt>版本</dt><dd>{versions.productRelease.replace(/^V/, "")}</dd></div>
        <div><dt>地图</dt><dd>V{versions.nativeProfile.dataFileVersion}</dd></div>
        <div><dt>CUGC 容器</dt><dd>V{versions.cugc.containerVersion}</dd></div>
        <div><dt>CUGC Schema</dt><dd>{versions.cugc.schemaVersion}</dd></div>
        <div><dt>UGCP</dt><dd>{versions.ugcp.enabled ? `V${versions.ugcp.schemaVersion}` : "未启用"}</dd></div>
        <div><dt>WASM 协议</dt><dd>V{versions.wasmProtocolVersion}</dd></div>
        <div><dt>工作区存储</dt><dd>V{versions.workspaceStoreVersion}</dd></div>
        <div><dt>应用包</dt><dd>{versions.packageVersion}</dd></div>
      </dl>
      {gpu.remedy ? <p className="settings-note">{gpu.remedy}</p> : null}
      {librariesMissing?.length
        ? <p className="settings-note">资源库来自离线烘焙产物 <span className="mono">Map_Engine/generated</span>，未加载时 Actor 只会绘制为占位方块。若该目录尚未生成，请运行 <span className="mono">python -m tools.map_baker</span>；若已生成，启动时的提示会说明是哪一步没通过。</p>
        : null}
    </section>
  </>;
}

/**
 * The settings page.
 *
 * A dialog rather than a viewport-filling view: the renderer keeps its WebGL
 * context and its loaded scene alive behind it, so opening settings mid-session
 * costs nothing and closing it needs no reload. Writes land in the store
 * immediately -- there is no apply step, because every setting is reversible and
 * shows its effect on the scene straight away.
 */
export function SettingsDialog(props: SettingsDialogProps) {
  const [section, setSection] = useState<SettingsSection>(props.initialSection ?? "camera");
  const [confirmingReset, setConfirmingReset] = useState(false);
  const fileAccessMode = useMapFileAccessMode();
  const { open, onClose, initialSection } = props;

  useEffect(() => {
    if (!open) {
      setConfirmingReset(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (open && initialSection) {
      setSection(initialSection);
    }
  }, [open, initialSection]);

  useEffect(() => {
    if (fileAccessMode === "picker" && section === "roots") setSection("editing");
  }, [fileAccessMode, section]);

  // 中文：移动端无目录句柄，文件目录分页会隐藏并自动切走。

  if (!open) return null;

  return (
    <div className="modal-backdrop settings-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event)) onClose(); }}>
      <section className="settings-dialog" role="dialog" aria-modal="true" aria-label="设置" onMouseDown={(event) => event.stopPropagation()}>
        <header className="dialog-header">
          <div><h2>设置</h2></div>
          <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="settings-body">
          <nav className="settings-nav" aria-label="设置分类">
            {SECTIONS.filter((item) => fileAccessMode === "directory" || item.id !== "roots").map((item) => <button
              key={item.id}
              type="button"
              aria-current={item.id === section ? "page" : undefined}
              onClick={() => setSection(item.id)}
            ><span aria-hidden="true">{item.icon}</span>{item.label}</button>)}
          </nav>
          <div className="settings-pane">
            {section === "camera" ? <CameraPane
              settings={props.settings}
              virtualLayoutEditable={props.virtualLayoutEditable === true}
              onPatch={props.onPatch}
              onEditVirtualLayout={() => {
                // Only an overlay on screen has an editor to open and a 完成
                // to close it; anywhere else the latch would be stranded on.
                if (props.virtualLayoutEditable !== true) return;
                onClose();
                useVirtualInputStore.getState().setLayoutEditing(true);
              }}
            /> : null}
            {section === "display" ? <DisplayPane settings={props.settings} activeGpu={props.activeGpu} onPatch={props.onPatch} /> : null}
            {section === "quality" ? <QualityPane settings={props.settings} activeGpu={props.activeGpu} onPatch={props.onPatch} /> : null}
            {section === "editing" ? <EditingPane settings={props.settings} onPatch={props.onPatch} /> : null}
            {section === "roots" && fileAccessMode === "directory" ? <RootsPane busy={props.busy} fileSystemSupported={props.fileSystemSupported} onRootsChanged={props.onRootsChanged} /> : null}
            {section === "mcp" ? <McpSettingsPane /> : null}
            {section === "about" ? <AboutPane settings={props.settings} activeGpu={props.activeGpu} fileSystemSupported={props.fileSystemSupported} librariesMissing={props.librariesMissing} /> : null}
          </div>
        </div>
        <footer className="dialog-footer">
          {confirmingReset
            ? <span className="settings-actions">
              <span className="settings-confirm-copy">恢复全部默认值？</span>
              <button className="table-command" type="button" onClick={() => { props.onReset(); setConfirmingReset(false); }}>确认</button>
              <button className="secondary-command" type="button" onClick={() => setConfirmingReset(false)}>取消</button>
            </span>
            : <button
              className="secondary-command"
              type="button"
              disabled={settingsAreDefault(props.settings)}
              onClick={() => setConfirmingReset(true)}
            ><RotateCcw size={15} />恢复默认设置</button>}
          <button className="primary-command" type="button" onClick={onClose}>完成</button>
        </footer>
      </section>
    </div>
  );
}
