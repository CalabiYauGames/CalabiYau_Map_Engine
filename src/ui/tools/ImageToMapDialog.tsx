// 中文：图片转地图画弹窗：把图片按方块色域反解为染色方块并生成地图。
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Image as ImageIcon, RotateCcw, Upload, X } from "lucide-react";
import type { ImportedMap } from "../../api/contracts";
import type { ItemLookup } from "../../api/loadItemCatalog";
import type { ActorBatch } from "../../data/compileInWorker";
import { usePaintBlockStore, type PaintBaseSource } from "../../state/paintBlockStore";
import type { BuildTarget, GeneratorAction } from "../../tools/generatorOutput";
import {
  DEFAULT_PAINT_ITEM_ID,
  defaultAutoBlockItemIds,
  fallbackNameFor,
  gridForMapSize,
  isMeasured,
  MAP_SIZE_CELLS,
  mapSizeLabel,
  recommendedItemIds,
} from "../../tools/imageMap/paintBlocks";
import { clamp01, clampByte, type PaintBlockSurface, type PaintCandidate, type Rgb, type ToneMapping } from "../../tools/imageMap/paintFormula";
import {
  checkBounds,
  fitAspect,
  maxCanvas,
  ORIENTATION_LABELS,
  planImageMap,
  type ImageMapPlan,
  type Orientation,
} from "../../tools/imageMap/planImage";
import { PLATE_ITEM_ID, PLATE_THICKNESS } from "../../tools/imageMap/plate";
import {
  checkPlateBounds,
  MAX_PLATES,
  maxPlateCanvas,
  PLATE_WARNING_THRESHOLD,
  planImagePlates,
  resolutionForImage,
  type PlatePlan,
} from "../../tools/imageMap/planPlates";
import { loadSourceImage, releaseSourceImage, sampleImage, type SourceImage } from "../../tools/imageMap/sampleImage";
import { isPrimaryButton } from "../pointerGuards";
import { FileDropSurface } from "./FileDropSurface";
import { GeneratorFooter } from "./GeneratorFooter";

/**
 * How the picture is laid down.
 *
 * `grid` is one cube per pixel, locked to the metre grid, so the picture's
 * resolution and its physical size are the same number. `full` scales 斜板 to
 * cover an exactly stated area, which breaks the two apart.
 */
type BuildMode = "grid" | "full";

const MODE_LABELS: Record<BuildMode, string> = {
  grid: "一个方块一个像素，画面尺寸就是分辨率，最细 1 格。",
  full: "斜板缩放拼满指定尺寸，分辨率与画面大小互不相干，可做到远细于 1 格。",
};

export interface ImageToMapSubmission {
  // 中文：生成结果与写入目标（预览/保存/覆盖）。
  batch: ActorBatch;
  target: BuildTarget;
  /** Which file the result goes to; see `tools/generatorOutput`. */
  action: GeneratorAction;
}

interface ImageToMapDialogProps {
  open: boolean;
  busy: boolean;
  itemCatalog: ItemLookup | null;
  currentMap: ImportedMap | null;
  /** `mapSize` of the open map, so an append is bounded by that map's grid. */
  currentMapSize: number | null;
  /** Whether policy allows appending to the open map (false for read-only projects). */
  currentMapWritable: boolean;
  /**
   * `mapSize` a new map is written with -- the sidebar's map setting.
   *
   * It lives outside this dialog because it is a property of the map being
   * made, not of the picture, but it is edited here too: the dialog is modal, so
   * a canvas that will not fit cannot be fixed from the panel behind it.
   */
  blankMapSize: number;
  onBlankMapSizeChange(mapSize: number): void;
  onClose(): void;
  onSubmit(submission: ImageToMapSubmission): Promise<void>;
}

type AnyPlan = ImageMapPlan | PlatePlan;

const TONE_LABELS: Record<ToneMapping, string> = {
  clip: "裁剪：可染范围内精确，范围外压到边界",
  fit: "压缩：整幅图缩进可染范围，保留明暗对比",
};

/** Where the block's base colour came from; see `paintBlockStore`. */
const BASE_SOURCE_LABELS: Record<PaintBaseSource, string> = {
  game: "方块未染色时的本色，取自游戏贴图。",
  override: "方块未染色时的本色，已被你改过。",
  assumed: "方块未染色时的本色。这一项没有游戏贴图可读，按白色处理。",
};

/** The picture's anchor cell: ground level at the grid's corner. */
const DEFAULT_ORIGIN = { x: 0, y: 0, z: 0 };
const ALPHA_CUTOFF = 128;

function hexOf(rgb: Rgb): string {
  return `#${rgb.map((channel) => clampByte(channel).toString(16).padStart(2, "0")).join("")}`;
}

function rgbOf(hex: string): Rgb {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return [255, 255, 255];
  const value = Number.parseInt(match[1], 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** Trim trailing zeros so 0.25 and 12 both read cleanly. */
function num(value: number): string {
  return Number(value.toFixed(3)).toString();
}

/** Paint one plan's predicted appearance into a canvas at one tile per pixel. */
function PreviewCanvas({ plan, label }: { plan: AnyPlan | null; label: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !plan) return;
    canvas.width = plan.previewWidth;
    canvas.height = plan.previewHeight;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.putImageData(new ImageData(plan.preview, plan.previewWidth, plan.previewHeight), 0, 0);
  }, [plan]);

  return <figure className="image-preview">
    <canvas ref={canvasRef} aria-label={label} />
    <figcaption>{label}{plan ? ` · ${plan.previewWidth} × ${plan.previewHeight}` : ""}</figcaption>
  </figure>;
}

export function ImageToMapDialog(props: ImageToMapDialogProps) {
  // 中文：编辑图片、尺寸、方块与色差，实时预览后生成。
  const { open, onClose } = props;
  const fieldId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const overrides = usePaintBlockStore((state) => state.overrides);
  // The game's own base colours, which arrive once the baked libraries load.
  // Subscribed to rather than read once: it is what every solve below is
  // multiplying, so the plan has to be re-solved when it lands.
  const baseColors = usePaintBlockStore((state) => state.baseColors);
  const defaultFor = usePaintBlockStore((state) => state.defaultFor);
  const baseSource = usePaintBlockStore((state) => state.baseSource);
  const setSurfaceOverride = usePaintBlockStore((state) => state.setSurface);
  const clearSurfaceOverride = usePaintBlockStore((state) => state.clearSurface);

  const [source, setSource] = useState<SourceImage | null>(null);
  const [mode, setMode] = useState<BuildMode>("grid");
  const [blockItemId, setBlockItemId] = useState(DEFAULT_PAINT_ITEM_ID);
  const [autoBlock, setAutoBlock] = useState(false);
  const [pool, setPool] = useState<number[]>(() => defaultAutoBlockItemIds());
  const [size, setSize] = useState({ width: 64, height: 64 });
  const [pictureSize, setPictureSize] = useState({ width: 32, height: 32 });
  const [resolution, setResolution] = useState({ width: 128, height: 128 });
  const [lockAspect, setLockAspect] = useState(true);
  const [origin, setOrigin] = useState(DEFAULT_ORIGIN);
  const [orientation, setOrientation] = useState<Orientation>("wall-xz");
  const [flipHorizontal, setFlipHorizontal] = useState(false);
  // A real block's base colour is a mid grey, so most of a photo sits above
  // what any dye can reach; clipping would flatten all of it to the block's own
  // colour. Compressing keeps the picture and loses only the absolute level,
  // which the map's lighting was going to decide anyway.
  const [mapping, setMapping] = useState<ToneMapping>("fit");
  const [skipTransparent, setSkipTransparent] = useState(true);
  const [target, setTarget] = useState<BuildTarget>("blank");
  const blankMapSize = props.blankMapSize;
  const setBlankMapSize = props.onBlankMapSizeChange;
  const [plan, setPlan] = useState<AnyPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [working, setWorking] = useState<null | "loading" | "planning" | "building">(null);

  useEffect(() => {
    if (target === "append" && (props.currentMap === null || !props.currentMapWritable)) setTarget("blank");
  }, [props.currentMap, props.currentMapWritable, target]);

  const full = mode === "full";
  // Full-size mode is the plate's mode: the placement maths encodes that one
  // mesh's geometry, so neither the item nor the auto-pick is a choice there.
  const picking = autoBlock && !full;
  const itemId = full ? PLATE_ITEM_ID : blockItemId;
  const surface: PaintBlockSurface = overrides[itemId] ?? defaultFor(itemId);
  const overridden = overrides[itemId] !== undefined;

  const surfaceOf = useCallback(
    (id: number): PaintBlockSurface => overrides[id] ?? defaultFor(id),
    // `baseColors` is not read here, but it is what `defaultFor` answers from.
    [baseColors, defaultFor, overrides],
  );

  /**
   * The blocks a pixel may be made of.
   *
   * One entry unless auto-pick is on, in which case every pooled block is a
   * candidate and each pixel takes whichever reproduces it best. The chosen
   * block is what varies; the dye is still solved per pixel either way.
   */
  const palette: PaintCandidate[] = useMemo(
    () => (picking ? pool : [itemId]).map((id) => ({ itemId: id, surface: surfaceOf(id) })),
    [itemId, picking, pool, surfaceOf],
  );
  // A stable dependency for the solve effect: the array itself is new each render.
  const paletteKey = palette
    .map((entry) => `${entry.itemId}:${entry.surface.base.join(",")}:${entry.surface.mask}`)
    .join("|");

  // An append is bounded by the open map's own grid; a blank map by the size
  // being written. Both collapse to the same check in the planner.
  const mapSize = target === "append" ? props.currentMapSize ?? 2 : blankMapSize;
  const grid = gridForMapSize(mapSize);
  const room = full ? maxPlateCanvas(orientation, origin, grid) : maxCanvas(orientation, origin, grid);
  const bounds = full
    ? checkPlateBounds(orientation, pictureSize, origin, grid)
    : checkBounds(orientation, size.width, size.height, origin, grid);
  const tiles = resolution.width * resolution.height;
  const tooManyTiles = full && tiles > MAX_PLATES;

  const paintableItems = useMemo(() => {
    const preferred = recommendedItemIds();
    const catalogIds = props.itemCatalog?.paintableItemIds ?? [];
    const ids = [...new Set([...preferred, ...catalogIds])];
    return ids.map((id) => ({
      id,
      name: props.itemCatalog?.byId.get(id)?.name || fallbackNameFor(id),
      recommended: preferred.includes(id),
      measured: isMeasured(id),
    })).sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.id - b.id);
  }, [props.itemCatalog]);

  const plateName = props.itemCatalog?.byId.get(PLATE_ITEM_ID)?.name || fallbackNameFor(PLATE_ITEM_ID);
  const nameOf = useCallback(
    (id: number) => props.itemCatalog?.byId.get(id)?.name || fallbackNameFor(id),
    [props.itemCatalog],
  );
  const blockName = nameOf(itemId);

  useEffect(() => () => releaseSourceImage(source), [source]);

  useEffect(() => {
    if (!open) return;
    // 中文：生成/加载进行中时 Escape 不关闭弹窗。
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape" && working === null) onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, working]);

  /** Re-solve whenever anything the result depends on changes. */
  useEffect(() => {
    if (!open || !source || !bounds.ok || tooManyTiles) {
      setPlan(null);
      return;
    }
    let cancelled = false;
    // 中文：取消标记防止旧采样结果覆盖新结果。
    setWorking("planning");
    const run = async (): Promise<void> => {
      try {
        const shape = full ? resolution : size;
        const sampled = await sampleImage(source, shape.width, shape.height);
        if (cancelled) return;
        const common = {
          pixels: sampled.pixels,
          width: sampled.width,
          height: sampled.height,
          palette,
          orientation,
          origin,
          flipHorizontal,
          mapping,
          grid,
          alphaThreshold: skipTransparent ? ALPHA_CUTOFF : -1,
        };
        const next = full
          ? planImagePlates({ ...common, size: pictureSize })
          : planImageMap(common);
        if (cancelled) return;
        setPlan(next);
        setPlanError(null);
      } catch (error) {
        if (cancelled) return;
        setPlan(null);
        setPlanError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!cancelled) setWorking(null);
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [
    open, source, full, size.width, size.height, resolution.width, resolution.height,
    pictureSize.width, pictureSize.height, paletteKey,
    orientation, origin.x, origin.y, origin.z, flipHorizontal, mapping, skipTransparent,
    grid.x, grid.y, grid.z, tooManyTiles,
    // `bounds.ok` gates the run; `palette`/`origin`/`bounds` identities change every render.
    bounds.ok,
  ]);

  const pickFile = useCallback(async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setPlanError(null);
    setWorking("loading");
    try {
      const loaded = await loadSourceImage(file);
      setSource((previous) => {
        releaseSourceImage(previous);
        return loaded;
      });
      // `room` is already the space left at this origin on both of the
      // picture's axes, so it is the whole limit.
      const fitted = fitAspect(loaded.width, loaded.height, Math.floor(room.width), Math.floor(room.height));
      setSize(fitted);
      setPictureSize(fitted);
      setResolution(resolutionForImage(loaded.width, loaded.height));
    } catch (error) {
      setPlanError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(null);
    }
  }, [room.height, room.width]);

  /** Edit one side of a paired width/height, keeping the ratio when locked. */
  const editPair = useCallback((
    apply: (next: { width: number; height: number }) => void,
    current: { width: number; height: number },
    axis: "width" | "height",
    raw: number,
    limit: { width: number; height: number },
    round: (value: number) => number,
  ) => {
    const other = axis === "width" ? "height" : "width";
    const cap = limit[axis] || 1;
    const value = Math.max(round(Number.EPSILON), Math.min(round(cap), round(raw) || round(cap)));
    if (!lockAspect || !source) {
      apply({ ...current, [axis]: value } as { width: number; height: number });
      return;
    }
    const ratio = axis === "width" ? source.height / source.width : source.width / source.height;
    const paired = Math.max(round(Number.EPSILON), Math.min(round(limit[other] || 1), round(value * ratio)));
    apply({ [axis]: value, [other]: paired } as unknown as { width: number; height: number });
  }, [lockAspect, source]);

  const roundInt = useCallback((value: number) => Math.max(1, Math.round(value) || 1), []);
  const roundCells = useCallback((value: number) => Math.max(0.05, Math.round(value * 100) / 100), []);

  const fillCanvas = useCallback(() => {
    if (!source) return;
    const fitted = fitAspect(source.width, source.height, Math.floor(room.width), Math.floor(room.height));
    if (full) setPictureSize(fitted);
    else setSize(fitted);
  }, [full, room.height, room.width, source]);

  const patchSurface = useCallback((patch: Partial<PaintBlockSurface>) => {
    setSurfaceOverride(itemId, { ...surface, ...patch });
  }, [itemId, setSurfaceOverride, surface]);

  const submit = useCallback(async (action: GeneratorAction): Promise<void> => {
    if (!plan || !source || working !== null) return;
    setWorking("building");
    try {
      // The plan's arrays stay behind for the preview, so the worker gets
      // copies: it transfers what it is given.
      const batch: ActorBatch = plan.kind === "plates"
        ? {
          kind: "plates",
          positions: plan.positions.slice(),
          colors: plan.colors.slice(),
          itemIds: plan.itemIds.slice(),
          scale: plan.scale,
          rotation: plan.rotation,
        }
        : {
          kind: "blocks",
          cells: plan.cells.slice(),
          colors: plan.colors.slice(),
          itemIds: plan.itemIds.slice(),
          rotation: plan.rotation,
        };
      await props.onSubmit({ batch, target, action });
    } finally {
      setWorking(null);
    }
  }, [blankMapSize, plan, props, source, target, working]);

  if (!open) return null;

  const appendable = props.currentMap !== null && props.currentMapWritable;
  const mapLabel = props.currentMap?.name ?? "";
  /**
   * What an append does to the open map's own file.
   *
   * The difference the footer's two save buttons turn on, said once here in the
   * words of the panel rather than only in a tooltip.
   */
  const appendNote = "把方块加进当前地图预览；写出时只导出新的 .data 副本，不覆盖项目或来源文件。";
  const canSubmit = plan !== null && plan.stats.blocks > 0 && bounds.ok && working === null && !props.busy
    && (target !== "append" || appendable);
  const unitName = full ? "斜板" : "方块";

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event) && working === null) onClose(); }}>
    <section className="tool-dialog" role="dialog" aria-modal="true" aria-label="图片转地图画" onMouseDown={(event) => event.stopPropagation()}>
      <header className="dialog-header">
        <div>
          <h2>图片转地图画</h2>
        </div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" disabled={working !== null} onClick={onClose}><X size={18} /></button>
      </header>

      <div className="tool-dialog-body">
        <FileDropSurface
          className="tool-preview-pane"
          disabled={working !== null || props.busy}
          dropLabel="松开以导入图片"
          onFile={(file) => { void pickFile(file); }}
        >
          {source
            ? <div className="image-preview-row">
              <figure className="image-preview">
                <img src={source.url} alt="原始图片" draggable={false} />
                <figcaption>原图 · {source.width} × {source.height}</figcaption>
              </figure>
              <PreviewCanvas plan={plan} label="预计成品" />
            </div>
            : <button className="image-dropzone" type="button" disabled={working !== null || props.busy} onClick={() => fileInputRef.current?.click()}>
              <ImageIcon size={30} aria-hidden="true" />
              <strong>拖放或选择一张图片</strong>
              <span>PNG / JPEG / WebP。透明像素默认留空不放方块。</span>
            </button>}

          <input
            ref={fileInputRef}
            className="visually-hidden"
            type="file"
            accept="image/*"
            disabled={working !== null || props.busy}
            onChange={(event) => { void pickFile(event.target.files?.[0]); event.target.value = ""; }}
          />

          {planError ? <p className="settings-error">{planError}</p> : null}
          {!bounds.ok && source ? <p className="settings-error">{bounds.message}</p> : null}
          {tooManyTiles ? <p className="settings-error">分辨率 {resolution.width} × {resolution.height} 需要 {tiles.toLocaleString()} 块斜板，超过上限 {MAX_PLATES.toLocaleString()}。</p> : null}
          {plan?.kind === "plates" && plan.stats.blocks > PLATE_WARNING_THRESHOLD
            ? <p className="dialog-notice">{plan.stats.blocks.toLocaleString()} 块斜板，文件较大，游戏内加载与编辑都会变慢。</p>
            : null}

          {plan ? <dl className="tool-stats">
            <div><dt>{unitName}数</dt><dd>{plan.stats.blocks.toLocaleString()}</dd></div>
            <div><dt>留空</dt><dd>{plan.stats.transparent.toLocaleString()}</dd></div>
            <div><dt>超出色域</dt><dd>{plan.stats.blocks ? `${(plan.stats.clipped / plan.stats.blocks * 100).toFixed(1)}%` : "—"}</dd></div>
            <div><dt>平均色差</dt><dd>{plan.stats.meanError.toFixed(1)} / 255</dd></div>
            <div><dt>可染亮度</dt><dd>{plan.stats.reachable[0].toFixed(0)} – {plan.stats.reachable[1].toFixed(0)}</dd></div>
            {plan.kind === "plates"
              ? <div><dt>单块尺寸</dt><dd className="mono">{num(plan.tile.width)} × {num(plan.tile.height)} 米</dd></div>
              : null}
            <div><dt>占用范围</dt><dd className="mono">{num(bounds.span.x)} × {num(bounds.span.y)} × {num(bounds.span.z)}</dd></div>
          </dl> : null}

          {plan && plan.stats.mix.length > 1 ? <dl className="tool-stats tool-stats--mix">
            {plan.stats.mix.map((entry) => <div key={entry.itemId}>
              <dt><span className="swatch" style={{ background: hexOf(surfaceOf(entry.itemId).base) }} aria-hidden="true" />{nameOf(entry.itemId)}</dt>
              <dd>{entry.count.toLocaleString()}（{(entry.count / plan.stats.blocks * 100).toFixed(1)}%）</dd>
            </div>)}
          </dl> : null}
        </FileDropSurface>

        <div className="tool-controls">
          <section className="settings-section">
            <h3>图片</h3>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-file`}>来源</label><small>{source ? source.name : "尚未选择"}</small></div>
              <div className="setting-control">
                <button id={`${fieldId}-file`} className="secondary-command" type="button" disabled={working !== null || props.busy} onClick={() => fileInputRef.current?.click()}><Upload size={14} />选择图片</button>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-mode`}>拼法</label><small>{MODE_LABELS[mode]}</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-mode`} className="setting-select" value={mode} onChange={(event) => setMode(event.target.value as BuildMode)}>
                  <option value="grid">方块模式</option>
                  <option value="full">全尺寸模式</option>
                </select>
              </div>
            </div>
            {full
              ? <>
                <div className="setting-row">
                  <div className="setting-copy"><label htmlFor={`${fieldId}-pw`}>画面尺寸（格）</label><small>成品实际占多大，可填小数。上限 {num(room.width)} × {num(room.height)}。</small></div>
                  <div className="setting-control">
                    <input id={`${fieldId}-pw`} className="setting-number" type="number" min={0.05} step={0.5} max={room.width} value={pictureSize.width} onChange={(event) => editPair(setPictureSize, pictureSize, "width", event.target.valueAsNumber, room, roundCells)} />
                    <span aria-hidden="true">×</span>
                    <input className="setting-number" type="number" min={0.05} step={0.5} max={room.height} value={pictureSize.height} aria-label="画面高度" onChange={(event) => editPair(setPictureSize, pictureSize, "height", event.target.valueAsNumber, room, roundCells)} />
                  </div>
                </div>
                <div className="setting-row">
                  <div className="setting-copy"><label htmlFor={`${fieldId}-rw`}>分辨率（斜板）</label><small>切成多少块，与画面尺寸无关。最多 {MAX_PLATES.toLocaleString()} 块。</small></div>
                  <div className="setting-control">
                    <input id={`${fieldId}-rw`} className="setting-number" type="number" min={1} step={1} value={resolution.width} onChange={(event) => editPair(setResolution, resolution, "width", event.target.valueAsNumber, { width: 4096, height: 4096 }, roundInt)} />
                    <span aria-hidden="true">×</span>
                    <input className="setting-number" type="number" min={1} step={1} value={resolution.height} aria-label="分辨率高度" onChange={(event) => editPair(setResolution, resolution, "height", event.target.valueAsNumber, { width: 4096, height: 4096 }, roundInt)} />
                  </div>
                </div>
                <div className="setting-row">
                  <div className="setting-copy"><label>按原图分辨率</label><small>每个像素一块斜板，超出上限时按比例缩小。</small></div>
                  <div className="setting-control">
                    <button className="secondary-command" type="button" disabled={!source} onClick={() => { if (source) setResolution(resolutionForImage(source.width, source.height)); }}>套用</button>
                  </div>
                </div>
              </>
              : <div className="setting-row">
                <div className="setting-copy"><label htmlFor={`${fieldId}-w`}>画布尺寸（方块）</label><small>当前上限 {Math.floor(room.width) || 0} × {Math.floor(room.height) || 0}，受地图大小与起点限制。</small></div>
                <div className="setting-control">
                  <input id={`${fieldId}-w`} className="setting-number" type="number" min={1} max={Math.max(1, Math.floor(room.width))} value={size.width} onChange={(event) => editPair(setSize, size, "width", event.target.valueAsNumber, room, roundInt)} />
                  <span aria-hidden="true">×</span>
                  <input className="setting-number" type="number" min={1} max={Math.max(1, Math.floor(room.height))} value={size.height} aria-label="高度" onChange={(event) => editPair(setSize, size, "height", event.target.valueAsNumber, room, roundInt)} />
                </div>
              </div>}
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-lock`}>锁定宽高比</label><small>按原图比例联动另一边。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-lock`} className="setting-checkbox" type="checkbox" checked={lockAspect} onChange={(event) => setLockAspect(event.target.checked)} />
                <button className="secondary-command" type="button" disabled={!source} onClick={fillCanvas}>放到最大</button>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-alpha`}>透明处留空</label><small>关闭后透明像素也会放上{unitName}。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-alpha`} className="setting-checkbox" type="checkbox" checked={skipTransparent} onChange={(event) => setSkipTransparent(event.target.checked)} />
              </div>
            </div>
          </section>

          <section className="settings-section">
            <h3>方块与色差</h3>
            <p className="settings-note">
              染色是在方块本色上叠加，不是覆盖：游戏里看到的是 <span className="mono">底色 × [(1−M) + M × (输入颜色/255)^½]</span>。
              底色取自方块自己的贴图（游戏烘焙好的 1×1 最小级，即整张图的平均色），M 是材质遮罩，
              代表这种方块有多少比例能被染上色；工具按它反解出该填的染色值。
              预览只算方块本色，没有算游戏里的光照，实际摆进地图会更亮。
            </p>
            {full
              ? <div className="setting-row">
                <div className="setting-copy"><label>方块</label><small>全尺寸模式固定使用{plateName}（{PLATE_ITEM_ID}）——摆放算法用的就是它的板状外形。</small></div>
                <div className="setting-control"><span className="setting-value">{plateName}</span></div>
              </div>
              : <>
                <div className="setting-row">
                  <div className="setting-copy"><label htmlFor={`${fieldId}-auto`}>自动选块</label><small>逐像素挑选最还原原色彩的方块。单块方块只能染出「底色×(1−M) 到 底色」之间的颜色，多种方块合起来的色域是它们的并集。</small></div>
                  <div className="setting-control">
                    <input id={`${fieldId}-auto`} className="setting-checkbox" type="checkbox" checked={autoBlock} onChange={(event) => setAutoBlock(event.target.checked)} />
                  </div>
                </div>
                {picking
                  ? <div className="setting-row setting-row--stacked">
                    <div className="setting-copy">
                      <label>候选方块（{pool.length}）</label>
                      <small>勾选参与挑选的方块，点名称可编辑它的底色与遮罩。同样能还原时优先靠前的。★ 为已实测且确为整格方块；其余多为异形件，拿来铺画面会走形。</small>
                    </div>
                    <ul className="block-pool">
                      {paintableItems.map((item) => {
                        const included = pool.includes(item.id);
                        const entry = surfaceOf(item.id);
                        return <li key={item.id} className={`block-pool-row${item.id === blockItemId ? " is-editing" : ""}`}>
                          <input
                            type="checkbox"
                            className="setting-checkbox"
                            checked={included}
                            aria-label={`把 ${item.name} 加入候选`}
                            onChange={(event) => setPool((current) => (event.target.checked
                              ? [...current, item.id].sort((a, b) => a - b)
                              : current.filter((id) => id !== item.id)))}
                          />
                          <button type="button" className="block-pool-name" onClick={() => setBlockItemId(item.id)}>
                            <span className="swatch" style={{ background: hexOf(entry.base) }} aria-hidden="true" />
                            {item.recommended ? "★ " : ""}{item.name}
                          </button>
                          <span className="block-pool-mask mono">{(entry.mask * 100).toFixed(0)}%</span>
                        </li>;
                      })}
                    </ul>
                  </div>
                  : <div className="setting-row">
                    <div className="setting-copy"><label htmlFor={`${fieldId}-item`}>方块</label><small>{isMeasured(itemId) ? "遮罩 M 已实测" : "遮罩 M 未实测，按完全可染处理，请自行校准"}</small></div>
                    <div className="setting-control">
                      <select id={`${fieldId}-item`} className="setting-select" value={blockItemId} onChange={(event) => setBlockItemId(Number(event.target.value))}>
                        {paintableItems.map((item) => <option key={item.id} value={item.id}>
                          {item.measured ? "★ " : ""}{item.name}（{item.id}）
                        </option>)}
                      </select>
                    </div>
                  </div>}
              </>}
            <div className="setting-row">
              <div className="setting-copy">
                <label htmlFor={`${fieldId}-base`}>底色{picking ? `（${blockName}）` : ""}</label>
                <small>{BASE_SOURCE_LABELS[baseSource(itemId)]}</small>
              </div>
              <div className="setting-control">
                <input id={`${fieldId}-base`} className="setting-color" type="color" value={hexOf(surface.base)} onChange={(event) => patchSurface({ base: rgbOf(event.target.value) })} />
                <span className="setting-value mono">{hexOf(surface.base)}</span>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy">
                <label htmlFor={`${fieldId}-mask`}>材质遮罩 M{picking ? `（${blockName}）` : ""}</label>
                <small>100% 为完全可染；雪块约 48%，即永远保留 52% 本色。</small>
              </div>
              <div className="setting-control">
                <input id={`${fieldId}-mask`} type="range" min={0} max={100} step={0.5} value={surface.mask * 100} onChange={(event) => patchSurface({ mask: clamp01(event.target.valueAsNumber / 100) })} />
                <output className="setting-value" htmlFor={`${fieldId}-mask`}>{(surface.mask * 100).toFixed(1)}%</output>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-tone`}>超出色域时</label><small>{TONE_LABELS[mapping]}</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-tone`} className="setting-select" value={mapping} onChange={(event) => setMapping(event.target.value as ToneMapping)}>
                  <option value="clip">裁剪</option>
                  <option value="fit">压缩到可染范围</option>
                </select>
              </div>
            </div>
            {overridden ? <div className="settings-actions">
              <button className="secondary-command" type="button" onClick={() => clearSurfaceOverride(itemId)}>
                <RotateCcw size={14} />{baseColors[itemId] ? "还原参数" : "还原该方块的内置参数"}
              </button>
            </div> : null}
          </section>

          <section className="settings-section">
            <h3>摆放</h3>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-orient`}>朝向</label><small>{ORIENTATION_LABELS[orientation]}</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-orient`} className="setting-select" value={orientation} onChange={(event) => setOrientation(event.target.value as Orientation)}>
                  <option value="wall-xz">立面 · X 横 / Z 高</option>
                  <option value="wall-yz">立面 · Y 横 / Z 高</option>
                  <option value="floor-xy">平铺 · X / Y</option>
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-ox`}>起点格坐标</label><small>图片的左下角所在格。X / Y 上限 {grid.x - 1}，Z（高度）上限 {grid.z - 1}。</small></div>
              <div className="setting-control setting-control--triple">
                <input id={`${fieldId}-ox`} className="setting-number" type="number" min={0} max={grid.x - 1} value={origin.x} aria-label="起点 X" onChange={(event) => setOrigin((o) => ({ ...o, x: Math.max(0, Math.round(event.target.valueAsNumber) || 0) }))} />
                <input className="setting-number" type="number" min={0} max={grid.y - 1} value={origin.y} aria-label="起点 Y" onChange={(event) => setOrigin((o) => ({ ...o, y: Math.max(0, Math.round(event.target.valueAsNumber) || 0) }))} />
                <input className="setting-number" type="number" min={0} max={grid.z - 1} value={origin.z} aria-label="起点 Z" onChange={(event) => setOrigin((o) => ({ ...o, z: Math.max(0, Math.round(event.target.valueAsNumber) || 0) }))} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-flip`}>水平镜像</label><small>从墙的另一面看时勾选。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-flip`} className="setting-checkbox" type="checkbox" checked={flipHorizontal} onChange={(event) => setFlipHorizontal(event.target.checked)} />
              </div>
            </div>
            {full ? <p className="settings-note">斜板厚 {PLATE_THICKNESS} 格，贴着起点那一面向内生长，正面与所填坐标齐平。</p> : null}
          </section>

          <section className="settings-section">
            <h3>输出</h3>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-target`}>目标</label><small>{target === "append" ? appendNote : "生成一张只有这幅画的新地图。"}</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-target`} className="setting-select" value={target} onChange={(event) => setTarget(event.target.value as BuildTarget)}>
                  <option value="blank">新建空白地图</option>
                  <option value="append" disabled={!appendable}>追加到当前地图{appendable
                    ? `：${props.currentMap?.name}`
                    : props.currentMap ? "（项目只读）" : "（需先打开一张地图）"}</option>
                </select>
              </div>
            </div>
            {target === "blank"
              ? <div className="setting-row">
                <div className="setting-copy"><label htmlFor={`${fieldId}-size`}>地图大小</label><small>与右上角「地图设置」是同一个值；模式、地板与天空也在那里设置。</small></div>
                <div className="setting-control">
                  <select id={`${fieldId}-size`} className="setting-select" value={blankMapSize} onChange={(event) => setBlankMapSize(Number(event.target.value))}>
                    {Object.keys(MAP_SIZE_CELLS).map(Number).map((value) => <option key={value} value={value}>{mapSizeLabel(value)}</option>)}
                  </select>
                </div>
              </div>
              : <p className="settings-note">沿用当前地图的 {mapSizeLabel(mapSize)}、游戏模式、出生点与导航网格，仅新增方块。</p>}
          </section>
        </div>
      </div>

      <GeneratorFooter
        target={target}
        writable={props.currentMapWritable}
        mapLabel={mapLabel}
        status={working === "planning" ? "正在解算颜色..." : working === "building" ? "正在写入 .data..." : plan ? `将写入 ${plan.stats.blocks.toLocaleString()} 块${unitName}` : "选择图片后即可预览"}
        disabled={!canSubmit}
        onRun={(action) => void submit(action)}
      />
    </section>
  </div>;
}
