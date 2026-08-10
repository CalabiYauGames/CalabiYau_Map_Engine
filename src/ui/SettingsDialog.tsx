import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  FolderPlus,
  Gauge,
  HardDrive,
  Info,
  Monitor,
  RefreshCw,
  RotateCcw,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { browseForMapRoot } from "../api/addMapRoot";
import { isAbortError, messageFor } from "../api/errorMessage";
import { listMaps } from "../api/listMaps";
import { removeMapRoot } from "../api/removeMapRoot";
import type { SourceListResponse, SourceRoot } from "../api/contracts";
import { gpuReport } from "../scene/gpuSupport";
import { SETTING_RANGES, settingsAreDefault, type SettingRange, type ViewerSettings } from "../state/settingsStore";
import { sortRoots } from "./workspace/sourceTree";
import { isPrimaryButton } from "./pointerGuards";

type SettingsSection = "camera" | "display" | "roots" | "about";

interface SettingsDialogProps {
  open: boolean;
  settings: ViewerSettings;
  /** A scene import or export is in flight, so root changes have to wait. */
  busy: boolean;
  /** `null` until the boot probe has run. */
  fileSystemSupported: boolean | null;
  /** Baked libraries that failed to load; `null` until boot has checked. */
  librariesMissing: string[] | null;
  onPatch(values: Partial<ViewerSettings>): void;
  onReset(): void;
  onClose(): void;
  /** Keeps the rest of the app in step after a root is added or removed. */
  onRootsChanged(listing: SourceListResponse): void;
}

const SECTIONS: { id: SettingsSection; label: string; icon: React.ReactNode }[] = [
  { id: "camera", label: "相机与操作", icon: <Gauge size={15} /> },
  { id: "display", label: "显示与渲染", icon: <Monitor size={15} /> },
  { id: "roots", label: "地图目录", icon: <HardDrive size={15} /> },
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

function CameraPane({ settings, onPatch }: { settings: ViewerSettings; onPatch(values: Partial<ViewerSettings>): void }) {
  return <section className="settings-section">
    <h3>相机与操作</h3>
    <SliderRow
      label="基准移动速度"
      hint="WASD 每秒移动的世界单位。滚轮可临时调整，改动此项会覆盖临时值。"
      value={settings.moveSpeed}
      range={SETTING_RANGES.moveSpeed}
      format={(value) => `${value.toFixed(1)} u/s`}
      onChange={(moveSpeed) => onPatch({ moveSpeed })}
    />
    <SliderRow
      label="加速倍率"
      hint="按住 Shift 时的速度倍数。按住 Alt 微调固定为 0.2×。"
      value={settings.boostMultiplier}
      range={SETTING_RANGES.boostMultiplier}
      format={(value) => `${value.toFixed(1)}×`}
      onChange={(boostMultiplier) => onPatch({ boostMultiplier })}
    />
    <SliderRow
      label="视角灵敏度"
      hint="右键拖动转动视角的速度倍数。"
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
  </section>;
}

/**
 * The rendering preferences, headed by the one the machine can veto.
 *
 * "GPU 加速" gates the three settings below it that only a GPU can pay for, so
 * when it is off -- by choice or because the browser is rasterising in software
 * -- those rows are shown disabled rather than left looking live. A checkbox
 * that stays ticked while nothing it promises is happening is the failure mode
 * this pane exists to avoid.
 */
function DisplayPane({ settings, onPatch }: { settings: ViewerSettings; onPatch(values: Partial<ViewerSettings>): void }) {
  const gpu = gpuReport();
  const vetoed = gpu.status !== "hardware";
  const accelerated = settings.gpuAcceleration && !vetoed;
  return <section className="settings-section">
    <h3>显示与渲染</h3>
    <ToggleRow
      label="GPU 加速"
      hint="优先使用独立显卡绘制，并启用多重采样抗锯齿、各向异性过滤与高分辨率渲染。关闭后进入兼容模式：低功耗适配器、渲染分辨率 1×、不做后处理。"
      checked={accelerated}
      disabled={vetoed}
      onChange={(gpuAcceleration) => onPatch({ gpuAcceleration })}
    />
    {vetoed ? <p className="settings-warning" role="status">
      <TriangleAlert size={15} aria-hidden="true" />
      <span>无法开启 GPU 加速：{gpu.reason}。{gpu.remedy}在此期间视口仍可绘制，但大地图会明显掉帧。</span>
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
      label="辉光"
      hint={accelerated
        ? "让出生点光柱、伤害区火焰等自发光材质真正发光。多一遍全屏后处理，低端设备可关闭。"
        : "让自发光材质真正发光。需要一遍全屏后处理，GPU 加速关闭时不可用。"}
      checked={settings.bloom && accelerated}
      disabled={!accelerated}
      onChange={(bloom) => onPatch({ bloom })}
    />
    <SliderRow
      label="渲染分辨率上限"
      hint={accelerated
        ? "以设备像素比为上限的倍数。降低可提升大地图的帧率。"
        : "以设备像素比为上限的倍数。GPU 加速关闭时固定为 1×。"}
      value={accelerated ? settings.pixelRatioCap : 1}
      range={SETTING_RANGES.pixelRatioCap}
      format={(value) => `${value.toFixed(2)}×`}
      disabled={!accelerated}
      onChange={(pixelRatioCap) => onPatch({ pixelRatioCap })}
    />
    <ToggleRow
      label="载入后自动取景"
      hint="关闭后地图载入不移动相机，可用工具栏「全图取景」或 Home 键手动定位。"
      checked={settings.frameOnLoad}
      onChange={(frameOnLoad) => onPatch({ frameOnLoad })}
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
    <h3>地图目录</h3>
    <p className="settings-note">已授权的本地文件夹，供打开对话框与工作区树列出其中的 .data 文件。移除只会撤销本页面的访问授权，磁盘上的文件不受影响。</p>
    {fileSystemSupported === false
      ? <div className="settings-empty">当前浏览器不支持本地目录访问，请改用 Chrome 或 Edge。</div>
      : null}
    {error ? <p className="settings-error">{error}</p> : null}
    {roots === null ? <div className="settings-empty">正在读取地图目录...</div> : null}
    {roots?.length === 0 ? <div className="settings-empty">尚未添加地图目录。</div> : null}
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
            title="移除该地图目录"
            aria-label={`移除地图目录 ${root.name}`}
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

function AboutPane({ fileSystemSupported, librariesMissing }: {
  fileSystemSupported: boolean | null;
  librariesMissing: string[] | null;
}) {
  const libraries = librariesMissing === null
    ? "尚未检测"
    : librariesMissing.length === 0 ? "已全部加载" : `未加载 ${librariesMissing.join("、")}`;
  const gpu = gpuReport();
  return <>
    <section className="settings-section">
      <h3>运行环境</h3>
      <dl className="settings-facts">
        <div>
          <dt>本地目录访问</dt>
          <dd>{fileSystemSupported === null ? "尚未检测" : fileSystemSupported ? "可用（File System Access API）" : "不可用，请改用 Chrome 或 Edge"}</dd>
        </div>
        <div>
          <dt>图形适配器</dt>
          <dd>{gpu.status === "hardware" ? gpu.adapter ?? "硬件加速可用（浏览器未公开适配器名称）" : `${gpu.reason}，无法启用 GPU 加速`}</dd>
        </div>
        <div><dt>离线资源库</dt><dd>{libraries}</dd></div>
        <div><dt>地图解析</dt><dd>在浏览器内完成，.data 文件不会上传</dd></div>
      </dl>
      {gpu.remedy ? <p className="settings-note">{gpu.remedy}</p> : null}
      {librariesMissing?.length
        ? <p className="settings-note">资源库来自离线烘焙产物 <span className="mono">Map_Engine/generated</span>，未加载时 Actor 只会绘制为占位方块。若该目录尚未生成，请运行 <span className="mono">python -m tools.map_baker</span>；若已生成，启动时的提示会说明是哪一步没通过。</p>
        : null}
    </section>
    <section className="settings-section">
      <h3>操作说明</h3>
      <ul className="settings-keys">
        <li><span><kbd>右键</kbd>拖动</span><span>转动视角</span></li>
        <li><span><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd></span><span>水平移动</span></li>
        <li><span><kbd>E</kbd><kbd>Q</kbd></span><span>升高 / 降低</span></li>
        <li><span><kbd>Shift</kbd> / <kbd>Alt</kbd></span><span>加速 / 微调移动</span></li>
        <li><span>滚轮</span><span>临时调整移动速度</span></li>
        <li><span><kbd>左键</kbd></span><span>选中 Actor</span></li>
        <li><span><kbd>F</kbd></span><span>聚焦选中的 Actor</span></li>
        <li><span><kbd>Home</kbd></span><span>全图取景</span></li>
        <li><span><kbd>Esc</kbd></span><span>关闭本页面</span></li>
      </ul>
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
  const [section, setSection] = useState<SettingsSection>("camera");
  const [confirmingReset, setConfirmingReset] = useState(false);
  const { open, onClose } = props;

  useEffect(() => {
    if (!open) {
      setConfirmingReset(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event)) onClose(); }}>
      <section className="settings-dialog" role="dialog" aria-modal="true" aria-label="设置" onMouseDown={(event) => event.stopPropagation()}>
        <header className="dialog-header">
          <div><h2>设置</h2></div>
          <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="settings-body">
          <nav className="settings-nav" aria-label="设置分类">
            {SECTIONS.map((item) => <button
              key={item.id}
              type="button"
              aria-current={item.id === section ? "page" : undefined}
              onClick={() => setSection(item.id)}
            ><span aria-hidden="true">{item.icon}</span>{item.label}</button>)}
          </nav>
          <div className="settings-pane">
            {section === "camera" ? <CameraPane settings={props.settings} onPatch={props.onPatch} /> : null}
            {section === "display" ? <DisplayPane settings={props.settings} onPatch={props.onPatch} /> : null}
            {section === "roots" ? <RootsPane busy={props.busy} fileSystemSupported={props.fileSystemSupported} onRootsChanged={props.onRootsChanged} /> : null}
            {section === "about" ? <AboutPane fileSystemSupported={props.fileSystemSupported} librariesMissing={props.librariesMissing} /> : null}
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
