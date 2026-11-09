// 中文：文字转模型弹窗：文字、字体、方块与摆放设置，实时预览后直接添加进当前地图。
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Plus, Type, X } from "lucide-react";
import type { ImportedMap } from "../../api/contracts";
import type { ItemLookup } from "../../api/loadItemCatalog";
import type { ActorBatch } from "../../data/compileInWorker";
import {
  defaultAutoBlockItemIds,
  DEFAULT_PAINT_ITEM_ID,
  fallbackNameFor,
  gridForMapSize,
} from "../../tools/imageMap/paintBlocks";
import type { Rgb, ToneMapping } from "../../tools/imageMap/paintFormula";
import { ORIENTATION_LABELS, type Orientation } from "../../tools/imageMap/planImage";
import { PLATE_ITEM_ID } from "../../tools/imageMap/plate";
import { placeTextModel, type TextBuildMode, type TextPlan } from "../../tools/textToModel/placeTextModel";
import type { PixelData } from "../../tools/textToModel/textToRects";
import { textToRects } from "../../tools/textToModel/textToRects";
import { isPrimaryButton } from "../pointerGuards";
import { hexOf, PaintBlockSection, rgbOf, usePaintPalette } from "./PaintBlockSection";

interface TextToModelDialogProps {
  open: boolean;
  itemCatalog: ItemLookup | null;
  currentMap: ImportedMap | null;
  /** `mapSize` of the open map, so placement is bounded by that map's grid. */
  currentMapSize: number | null;
  /** Why adding to the open map is unavailable, or null when it is. */
  blockedReason: string | null;
  onClose(): void;
  onAddToMap(batch: ActorBatch | ActorBatch[], name: string): Promise<void>;
}

/** The line's anchor cell: its bottom-left corner, at the grid's corner. */
const DEFAULT_ORIGIN = { x: 0, y: 0, z: 0 };
const DEFAULT_TEXT = "你好";
const DEFAULT_FONT_SIZE = 13;
const DEFAULT_COLOR = "#ffffff";
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 48;
const MAX_TEXT_LENGTH = 200;
const MIN_DEPTH = 1;
/** Plate thickness is a continuous scale, so its floor is not a whole cell. */
const MIN_PLATE_DEPTH = 0.001;
/** Plate mode's initial actual size as a fraction of the glyph raster size. */
const PLATE_DEFAULT_SCALE = 0.01;
const MAX_DEPTH = 128;
/** Re-rasterizing and merging on every keystroke would queue work faster than it finishes. */
const SOLVE_DELAY_MS = 250;
const PREVIEW_TARGET_WIDTH = 720;
const PREVIEW_MAX_SCALE = 6;

type FontFamily = "sans" | "serif" | "mono" | "rounded" | "kai" | "system";

const FONT_FAMILIES: Record<FontFamily, { label: string; stack: string }> = {
  sans: {
    label: "无衬线",
    stack: '"Microsoft YaHei", "PingFang SC", "Segoe UI", "Helvetica Neue", Arial, sans-serif',
  },
  serif: {
    label: "衬线",
    stack: '"Songti SC", SimSun, "Times New Roman", serif',
  },
  mono: {
    label: "等宽",
    stack: '"Cascadia Mono", Consolas, "Courier New", monospace',
  },
  rounded: {
    label: "圆体",
    stack: '"Yuanti SC", "Hiragino Maru Gothic ProN", "Microsoft YaHei UI", sans-serif',
  },
  kai: {
    label: "楷体",
    stack: 'KaiTi, "Kaiti SC", "STKaiti", cursive',
  },
  system: {
    label: "系统默认",
    stack: "system-ui, -apple-system, sans-serif",
  },
};

function num(value: number): string {
  return Number(value.toFixed(3)).toString();
}

function clampGridCoordinate(value: number, maximum: number): number {
  const rounded = Number.isFinite(value) ? Math.round(value) : 0;
  return Math.min(maximum, Math.max(0, rounded));
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  const rounded = Number.isFinite(value) ? Math.round(value) : minimum;
  return Math.min(maximum, Math.max(minimum, rounded));
}

function clampPlateDepth(value: number): number {
  const finite = Number.isFinite(value) ? value : MIN_PLATE_DEPTH;
  return Math.min(MAX_DEPTH, Math.max(MIN_PLATE_DEPTH, Math.round(finite * 1000) / 1000));
}

type PlateSize = { width: number; height: number };
type SizeAxis = "width" | "height";

function textPlaneRoom(
  orientation: Orientation,
  origin: { x: number; y: number; z: number },
  grid: { x: number; y: number; z: number },
): { width: number; height: number } {
  const room = { x: grid.x - origin.x, y: grid.y - origin.y, z: grid.z - origin.z };
  if (orientation === "wall-xz") return { width: Math.max(0, room.x), height: Math.max(0, room.z) };
  if (orientation === "wall-yz") return { width: Math.max(0, room.y), height: Math.max(0, room.z) };
  return { width: Math.max(0, room.x), height: Math.max(0, room.y) };
}

function derivePlateSize(
  raster: { width: number; height: number },
  stored: PlateSize | null,
  axis: SizeAxis,
  lockAspect: boolean,
): PlateSize {
  if (!stored) {
    return {
      width: roundCells(raster.width * PLATE_DEFAULT_SCALE),
      height: roundCells(raster.height * PLATE_DEFAULT_SCALE),
    };
  }
  if (!lockAspect) return stored;
  const aspect = raster.width / raster.height;
  return axis === "width"
    ? { width: stored.width, height: stored.width / aspect }
    : { width: stored.height * aspect, height: stored.height };
}

function roundCells(value: number): number {
  const finite = Number.isFinite(value) ? value : 0.01;
  return Math.max(0.01, Math.round(finite * 100) / 100);
}

function readableSize(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : 0.01;
}

/**
 * Draw the text preview.
 *
 * A plan may bring its own RGBA preview. When it does not, the merged
 * rectangles from `textToRects` are filled with the target colour. In plate
 * mode every merged rectangle becomes one actor, so its outline is drawn on
 * top and the caption reports how many rectangles are required.
 */
// 中文：有方案预览就画方案；斜坡模式再叠加合并矩形边框。
function TextPreview({ raster, plan, colorHex, mode }: {
  raster: PixelData;
  plan: TextPlan | null;
  colorHex: string;
  mode: TextBuildMode;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const preview = plan?.preview ?? null;
  const width = plan?.previewWidth ?? raster.width;
  const height = plan?.previewHeight ?? raster.height;
  const scale = Math.min(PREVIEW_MAX_SCALE, Math.max(1, Math.round(PREVIEW_TARGET_WIDTH / Math.max(1, width))));
  const plate = mode === "plate";

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = Math.max(1, width * scale);
    canvas.height = Math.max(1, height * scale);
    const context = canvas.getContext("2d");
    if (!context) return;
    if (preview) {
      const source = document.createElement("canvas");
      source.width = Math.max(1, width);
      source.height = Math.max(1, height);
      const sourceContext = source.getContext("2d");
      if (!sourceContext) return;
      sourceContext.putImageData(new ImageData(preview, width, height), 0, 0);
      context.imageSmoothingEnabled = false;
      context.drawImage(source, 0, 0, width, height, 0, 0, canvas.width, canvas.height);
    } else {
      context.clearRect(0, 0, canvas.width, canvas.height);
      if (plate) {
        const [r, g, b] = rgbOf(colorHex);
        context.fillStyle = `rgba(${r}, ${g}, ${b}, 0.35)`;
      } else {
        context.fillStyle = colorHex;
      }
      for (const rect of raster.data) {
        context.fillRect(rect.x1 * scale, rect.y1 * scale, (rect.x2 - rect.x1) * scale, (rect.y2 - rect.y1) * scale);
      }
    }
    if (plate) {
      context.lineWidth = 1;
      context.strokeStyle = "rgba(111, 207, 194, 0.9)";
      for (const rect of raster.data) {
        context.strokeRect(
          rect.x1 * scale + 0.5,
          rect.y1 * scale + 0.5,
          Math.max(0, (rect.x2 - rect.x1) * scale - 1),
          Math.max(0, (rect.y2 - rect.y1) * scale - 1),
        );
      }
    }
  }, [raster, preview, width, height, colorHex, plate, scale]);

  const label = plate ? "合并矩形" : preview ? "预计成品" : "文字轮廓";
  return <figure className="image-preview">
    <canvas ref={canvasRef} aria-label={label} />
    <figcaption>
      {label} · {width} × {height}
      {plate
        ? ` · 需要 ${raster.data.length.toLocaleString()} 个矩形`
        : plan ? ` · ${plan.blocks.toLocaleString()} 块` : ""}
    </figcaption>
  </figure>;
}

export function TextToModelDialog(props: TextToModelDialogProps) {
  // 中文：负责文字输入、字体、方块配色与摆放参数，预览由放置逻辑返回。
  const { open, onClose } = props;
  const fieldId = useId();
  const [text, setText] = useState(DEFAULT_TEXT);
  const [fontSize, setFontSize] = useState(DEFAULT_FONT_SIZE);
  const [fontFamily, setFontFamily] = useState<FontFamily>("serif");
  const [bold, setBold] = useState(false);
  const [colorHex, setColorHex] = useState(DEFAULT_COLOR);
  const [mode, setMode] = useState<TextBuildMode>("block");
  const [orientation, setOrientation] = useState<Orientation>("wall-xz");
  const [origin, setOrigin] = useState(DEFAULT_ORIGIN);
  const [blockDepth, setBlockDepth] = useState(MIN_DEPTH);
  const [plateDepth, setPlateDepth] = useState(MIN_PLATE_DEPTH);
  const [flipHorizontal, setFlipHorizontal] = useState(false);
  const [plateSize, setPlateSize] = useState<PlateSize | null>(null);
  const [plateSizeAxis, setPlateSizeAxis] = useState<SizeAxis>("width");
  const [lockPlateAspect, setLockPlateAspect] = useState(true);
  const [blockItemId, setBlockItemId] = useState(DEFAULT_PAINT_ITEM_ID);
  const [autoBlock, setAutoBlock] = useState(false);
  const [pool, setPool] = useState<number[]>(() => defaultAutoBlockItemIds());
  const [mapping, setMapping] = useState<ToneMapping>("clip");
  const [raster, setRaster] = useState<PixelData | null>(null);
  const [plan, setPlan] = useState<TextPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [working, setWorking] = useState<null | "adding">(null);

  const plateMode = mode === "plate";
  const depth = plateMode ? plateDepth : blockDepth;
  const picking = !plateMode && autoBlock && pool.length > 0;
  const { palette: blockPalette, key: blockPaletteKey, surfaceOf } = usePaintPalette(blockItemId, picking, pool);
  const plateSurface = surfaceOf(PLATE_ITEM_ID);
  const palette = plateMode ? [{ itemId: PLATE_ITEM_ID, surface: plateSurface }] : blockPalette;
  const paletteKey = plateMode ? `plate:${JSON.stringify(plateSurface)}` : blockPaletteKey;
  const effectiveBlockItemId = plateMode ? PLATE_ITEM_ID : blockItemId;
  const plateName = props.itemCatalog?.byId.get(PLATE_ITEM_ID)?.name || fallbackNameFor(PLATE_ITEM_ID);

  useEffect(() => {
    if (autoBlock && pool.length === 0) setAutoBlock(false);
  }, [autoBlock, pool.length]);

  const font = `${bold ? 700 : 300} ${fontSize}px ${FONT_FAMILIES[fontFamily].stack}`;
  const color = useMemo<Rgb>(() => rgbOf(colorHex), [colorHex]);

  // Placement is bounded by the open map's own grid; the placer reports any
  // text that does not fit.
  const grid = useMemo(() => gridForMapSize(props.currentMapSize ?? 2), [props.currentMapSize]);
  const plateRoom = textPlaneRoom(orientation, origin, grid);
  const plateSizeValue = raster
    ? derivePlateSize(raster, plateSize, plateSizeAxis, lockPlateAspect)
    : { width: 1, height: 1 };
  const originMaximum = { x: grid.x - 1, y: grid.y - 1, z: grid.z - 1 };
  const changeOrigin = useCallback((axis: "x" | "y" | "z", value: number): void => {
    setOrigin((current) => ({ ...current, [axis]: clampGridCoordinate(value, originMaximum[axis]) }));
  }, [originMaximum.x, originMaximum.y, originMaximum.z]);

  const changePlateSize = (axis: SizeAxis, raw: number): void => {
    if (!raster) return;
    const cap = Math.max(0.01, axis === "width" ? plateRoom.width : plateRoom.height);
    const value = Math.min(cap, roundCells(raw));
    if (!lockPlateAspect) {
      setPlateSize(axis === "width"
        ? { width: value, height: plateSizeValue.height }
        : { width: plateSizeValue.width, height: value });
      setPlateSizeAxis(axis);
      return;
    }
    const aspect = raster.width / raster.height;
    if (axis === "width") {
      setPlateSize({
        width: value,
        height: Math.min(Math.max(0.01, plateRoom.height), roundCells(value / aspect)),
      });
    } else {
      setPlateSize({
        width: Math.min(Math.max(0.01, plateRoom.width), roundCells(value * aspect)),
        height: value,
      });
    }
    setPlateSizeAxis(axis);
  };

  const changeDepth = (raw: number): void => {
    if (plateMode) {
      setPlateDepth(clampPlateDepth(raw));
    } else {
      setBlockDepth(clampInteger(raw, MIN_DEPTH, MAX_DEPTH));
    }
  };

  // Props can shrink the active map before the anchor is touched, so keep it
  // inside the new grid the same way the model tool keeps its origin.
  useEffect(() => {
    setOrigin((current) => {
      const next = {
        x: clampGridCoordinate(current.x, originMaximum.x),
        y: clampGridCoordinate(current.y, originMaximum.y),
        z: clampGridCoordinate(current.z, originMaximum.z),
      };
      return next.x === current.x && next.y === current.y && next.z === current.z ? current : next;
    });
  }, [originMaximum.x, originMaximum.y, originMaximum.z]);

  const nameOf = useCallback(
    (id: number) => props.itemCatalog?.byId.get(id)?.name || fallbackNameFor(id),
    [props.itemCatalog],
  );

  useEffect(() => {
    if (!open) return;
    // 中文：生成进行中时 Escape 不关闭弹窗。
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape" && working === null) onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, working]);

  /** Re-rasterize and re-place whenever anything the result depends on changes. */
  useEffect(() => {
    if (!open || text.trim().length === 0) {
      setRaster(null);
      setPlan(null);
      setPlanError(null);
      return;
    }
    let cancelled = false;
    // 中文：250ms 防抖合并连续输入，只保留最后一次求解。
    const timer = window.setTimeout(() => {
      setRaster(null);
      try {
        const pixelData = textToRects(text, font, colorHex);
        if (cancelled) return;
        setRaster(pixelData);
        const next = placeTextModel({
          pixelData,
          mode,
          size: plateMode
            ? derivePlateSize(pixelData, plateSize, plateSizeAxis, lockPlateAspect)
            : { width: pixelData.width, height: pixelData.height },
          orientation,
          origin,
          depth,
          flipHorizontal,
          palette,
          color,
          mapping,
          grid,
        });
        if (cancelled) return;
        setPlan(next);
        setPlanError(null);
      } catch (error) {
        if (cancelled) return;
        setPlan(null);
        setPlanError(error instanceof Error ? error.message : String(error));
      }
    }, SOLVE_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // `palette`, `origin` and `grid` have new identities every render; the
    // fields above are what actually changes the answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open, text, font, paletteKey, mode, plateSize, plateSizeAxis, lockPlateAspect,
    orientation, origin.x, origin.y, origin.z,
    depth, flipHorizontal, colorHex, mapping, grid.x, grid.y, grid.z,
  ]);

  const submit = useCallback(async (): Promise<void> => {
    if (!plan || working !== null || props.blockedReason !== null) return;
    setWorking("adding");
    try {
      await props.onAddToMap(plan.batch, text.trim() || "文字");
      onClose();
    } catch (error) {
      setPlanError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(null);
    }
  }, [onClose, plan, props, working]);

  if (!open) return null;

  const mapName = props.currentMap?.name ?? "";
  const canSubmit = plan !== null && plan.blocks > 0 && working === null && props.blockedReason === null;
  const normalDirection = orientation === "wall-xz" ? "+Y" : orientation === "wall-yz" ? "+X" : "+Z";

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event) && working === null) onClose(); }}>
    <section className="tool-dialog" role="dialog" aria-modal="true" aria-label="文字转模型" onMouseDown={(event) => event.stopPropagation()}>
      <header className="dialog-header">
        <div>
          <h2>文字转模型</h2>
        </div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" disabled={working !== null} onClick={onClose}><X size={18} /></button>
      </header>

      <div className="tool-dialog-body">
        <div className="tool-preview-pane">
          {raster
            ? <TextPreview raster={raster} plan={plan} colorHex={colorHex} mode={mode} />
            : <div className="text-preview-empty" role="status">
              <Type size={30} aria-hidden="true" />
              <strong>输入文字即可预览</strong>
              <span>每个文字像素对应一格，摆放逻辑返回成品预览后会替换这张轮廓图。</span>
            </div>}

          {planError ? <p className="settings-error">{planError}</p> : null}

          {raster ? <dl className="tool-stats">
            {plateMode
              ? <div><dt>所需矩形</dt><dd>{raster.data.length.toLocaleString()}</dd></div>
              : <div><dt>合并矩形</dt><dd>{raster.data.length.toLocaleString()}</dd></div>}
            {plateMode ? <div><dt>实际尺寸</dt><dd className="mono">{num(plateSizeValue.width)} × {num(plateSizeValue.height)} 格</dd></div> : null}
            {plan ? <>
              <div><dt>方块数</dt><dd>{plan.blocks.toLocaleString()}</dd></div>
              <div><dt>占用范围</dt><dd className="mono">{num(plan.span.x)} × {num(plan.span.y)} × {num(plan.span.z)}</dd></div>
              {plan.clipped === undefined ? null : <div>
                <dt>超出色域</dt>
                <dd>{plan.blocks ? `${(plan.clipped / plan.blocks * 100).toFixed(0)}%` : "—"}</dd>
              </div>}
              {plan.meanError === undefined ? null : <div><dt>平均色差</dt><dd>{plan.meanError.toFixed(1)} / 255</dd></div>}
              {plan.reachable === undefined ? null : <div><dt>可染亮度</dt><dd>{plan.reachable[0].toFixed(0)} – {plan.reachable[1].toFixed(0)}</dd></div>}
            </> : null}
          </dl> : null}

          {plan?.mix && plan.mix.length > 1 ? <dl className="tool-stats tool-stats--mix">
            {plan.mix.map((entry) => <div key={entry.itemId}>
              <dt><span className="swatch" style={{ background: hexOf(surfaceOf(entry.itemId).base) }} aria-hidden="true" />{nameOf(entry.itemId)}</dt>
              <dd>{entry.count.toLocaleString()}（{(entry.count / plan.blocks * 100).toFixed(1)}%）</dd>
            </div>)}
          </dl> : null}
        </div>

        <div className="tool-controls">
          <section className="settings-section">
            <h3>拼法</h3>
            <div className="setting-row setting-row--stacked">
              <div className="setting-copy">
                <span id={`${fieldId}-mode`}>生成方式</span>
                <small>{plateMode
                  ? "每个合并矩形一块斜坡方块（物品 7），使用完整浮点变换缩放与旋转；矩形越大，所需方块越少。"
                  : "每个文字像素一个整格方块，写入与手动放置相同的紧凑记录。"}</small>
              </div>
              <div className="setting-control">
                <div className="setting-segmented setting-segmented--two" role="radiogroup" aria-labelledby={`${fieldId}-mode`}>
                  <button type="button" role="radio" aria-checked={!plateMode} onClick={() => setMode("block")}>方块模式</button>
                  <button type="button" role="radio" aria-checked={plateMode} onClick={() => setMode("plate")}>斜坡方块</button>
                </div>
              </div>
            </div>
          </section>

          <section className="settings-section">
            <h3>文字</h3>
            <div className="setting-row setting-row--stacked">
              <div className="setting-copy">
                <label htmlFor={`${fieldId}-text`}>内容</label>
                <small>按浏览器字体栅格化，一个像素对应一格；支持换行。</small>
              </div>
              <div className="setting-control">
                <textarea
                  id={`${fieldId}-text`}
                  className="setting-text setting-textarea"
                  value={text}
                  maxLength={MAX_TEXT_LENGTH}
                  rows={3}
                  spellCheck={false}
                  placeholder="输入要放进地图的文字，可换行"
                  onChange={(event) => setText(event.target.value)}
                />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-size`}>字号（格）</label><small>栅格化的像素高度，越大方块越多。</small></div>
              <div className="setting-control">
                <input
                  id={`${fieldId}-size`}
                  className="setting-number"
                  type="number"
                  min={MIN_FONT_SIZE}
                  max={MAX_FONT_SIZE}
                  step={1}
                  value={fontSize}
                  onChange={(event) => setFontSize(clampInteger(event.target.valueAsNumber, MIN_FONT_SIZE, MAX_FONT_SIZE))}
                />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-family`}>字体</label><small>默认细体；具体字形取决于系统是否安装该字体。</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-family`} className="setting-select" value={fontFamily} onChange={(event) => setFontFamily(event.target.value as FontFamily)}>
                  {Object.entries(FONT_FAMILIES).map(([value, entry]) => <option key={value} value={value}>{entry.label}</option>)}
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-bold`}>加粗</label><small>关闭时使用 300 细体；勾选后使用 700 粗体，笔画更宽，方块数也会增加。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-bold`} className="setting-checkbox" type="checkbox" checked={bold} onChange={(event) => setBold(event.target.checked)} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-color`}>文字颜色</label><small>目标色，摆放逻辑会把它反解成方块染料。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-color`} className="setting-color" type="color" value={colorHex} onChange={(event) => setColorHex(event.target.value)} />
                <span className="setting-value mono">{colorHex}</span>
              </div>
            </div>
          </section>

          <PaintBlockSection
            fieldId={fieldId}
            itemCatalog={props.itemCatalog}
            itemId={effectiveBlockItemId}
            onItemId={setBlockItemId}
            fixedItem={plateMode ? {
              name: plateName,
              note: "斜坡方块模式固定使用斜板（物品 7）：每个合并矩形一块，按完整浮点变换缩放与旋转。",
            } : null}
            autoBlock={picking}
            onAutoBlock={setAutoBlock}
            pool={pool}
            onPool={setPool}
            mapping={mapping}
            onMapping={setMapping}
            unitName={plateMode ? "矩形" : "方块"}
          >
            <p className="settings-note">{plateMode
              ? "所需方块数与合并矩形数一致；矩形由 textToRects 的合并结果决定，调整字号或字体才能改变矩形数量。"
              : "整行文字通常是同一个目标色；开启自动选块后，摆放逻辑可以按像素或按矩形选择误差最小的方块。"}</p>
          </PaintBlockSection>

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
            {plateMode ? <>
              <div className="setting-row">
                <div className="setting-copy">
                  <label htmlFor={`${fieldId}-actual-w`}>实际尺寸（格）</label>
                  <small>成品在文字平面上的实际宽高，默认按文字尺寸的 0.01 倍，并按文字长宽比缩放；上限 {num(plateRoom.width)} × {num(plateRoom.height)}。</small>
                </div>
                <div className="setting-control">
                  <input
                    id={`${fieldId}-actual-w`}
                    className="setting-number"
                    type="number"
                    min={0.01}
                    step={0.01}
                    max={Math.max(0.01, plateRoom.width)}
                    value={readableSize(plateSizeValue.width)}
                    disabled={raster === null}
                    onChange={(event) => changePlateSize("width", event.target.valueAsNumber)}
                  />
                  <span aria-hidden="true">×</span>
                  <input
                    className="setting-number"
                    type="number"
                    min={0.01}
                    step={0.01}
                    max={Math.max(0.01, plateRoom.height)}
                    value={readableSize(plateSizeValue.height)}
                    aria-label="实际高度"
                    disabled={raster === null}
                    onChange={(event) => changePlateSize("height", event.target.valueAsNumber)}
                  />
                </div>
              </div>
              <div className="setting-row">
                <div className="setting-copy"><label htmlFor={`${fieldId}-actual-lock`}>锁定文字比例</label><small>编辑一边时按文字长宽比联动另一边。</small></div>
                <div className="setting-control">
                  <input id={`${fieldId}-actual-lock`} className="setting-checkbox" type="checkbox" checked={lockPlateAspect} onChange={(event) => setLockPlateAspect(event.target.checked)} />
                  <button className="secondary-command" type="button" title="恢复为文字尺寸的 0.01 倍" disabled={!raster || plateSize === null} onClick={() => { setPlateSize(null); setPlateSizeAxis("width"); }}>默认尺寸</button>
                </div>
              </div>
            </> : null}

            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-depth`}>厚度（格）</label><small>{plateMode
                ? `斜板沿法线的厚度（格），支持小数（最小 0.001），朝 ${normalDirection} 生长；不改变矩形数量。`
                : `沿文字平面法线伸出的整数格数，1 即单层浮雕；朝 ${normalDirection} 生长。`}</small></div>
              <div className="setting-control">
                <input
                  id={`${fieldId}-depth`}
                  className="setting-number"
                  type="number"
                  min={plateMode ? MIN_PLATE_DEPTH : MIN_DEPTH}
                  max={MAX_DEPTH}
                  step={plateMode ? 0.001 : 1}
                  value={depth}
                  onChange={(event) => changeDepth(event.target.valueAsNumber)}
                />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-ox`}>起点格坐标</label><small>文字左下角所在格。X / Y 上限 {grid.x - 1}，Z（高度）上限 {grid.z - 1}。</small></div>
              <div className="setting-control setting-control--triple">
                <input id={`${fieldId}-ox`} className="setting-number" type="number" min={0} max={originMaximum.x} value={origin.x} aria-label="起点 X" onChange={(event) => changeOrigin("x", event.target.valueAsNumber)} />
                <input className="setting-number" type="number" min={0} max={originMaximum.y} value={origin.y} aria-label="起点 Y" onChange={(event) => changeOrigin("y", event.target.valueAsNumber)} />
                <input className="setting-number" type="number" min={0} max={originMaximum.z} value={origin.z} aria-label="起点 Z" onChange={(event) => changeOrigin("z", event.target.valueAsNumber)} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-flip`}>水平镜像</label><small>从墙的另一面看时勾选。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-flip`} className="setting-checkbox" type="checkbox" checked={flipHorizontal} onChange={(event) => setFlipHorizontal(event.target.checked)} />
              </div>
            </div>
          </section>
        </div>
      </div>

      <footer className="dialog-footer">
        <span className="tool-footer-note tool-footer-note--stacked">
          <span>{working === "adding" ? "正在添加到地图..."
            : plan ? `将添加 ${plan.blocks.toLocaleString()} 块`
              : plateMode && raster ? `需要 ${raster.data.length.toLocaleString()} 个矩形`
                : "输入文字后即可添加"}</span>
          <small>{props.blockedReason ?? (props.currentMap
            ? `直接添加进「${mapName}」；有工程会话时会整合成一个对象。不写出新的 .data，保存地图时一起写入。`
            : "请先打开一张地图。")}</small>
        </span>
        <span className="settings-actions">
          <button className="primary-command" type="button" disabled={!canSubmit} onClick={() => void submit()}>
            <Plus size={15} />添加到当前地图
          </button>
        </span>
      </footer>
    </section>
  </div>;
}
