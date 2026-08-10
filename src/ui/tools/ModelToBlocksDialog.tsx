import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Boxes, Download, Eye, Upload, X } from "lucide-react";
import type { ImportedMap } from "../../api/contracts";
import type { ItemLookup } from "../../api/loadItemCatalog";
import type { ActorBatch } from "../../data/compileInWorker";
import {
  DEFAULT_PAINT_ITEM_ID,
  gridForMapSize,
  MAP_SIZE_CELLS,
  mapSizeLabel,
  recommendedItemIds,
} from "../../tools/imageMap/paintBlocks";
import type { ToneMapping } from "../../tools/imageMap/paintFormula";
import { loadModelFile, MODEL_FILE_ACCEPT, type LoadedModel } from "../../tools/modelVoxel/loadModel";
import { planInWorker, sendModel } from "../../tools/modelVoxel/planInWorker";
import {
  ACTOR_WARNING_THRESHOLD,
  maxModelHeight,
  MAX_RESOLUTION,
  planBatches,
  UP_AXIS_LABELS,
  type ModelPlan,
  type UpAxis,
} from "../../tools/modelVoxel/planModel";
import { isPrimaryButton } from "../pointerGuards";
import { hexOf, PaintBlockSection, usePaintPalette } from "./PaintBlockSection";
import { VoxelPreview } from "./VoxelPreview";

/** How the generated file is produced. */
type BuildTarget = "blank" | "append";

export interface ModelToMapSubmission {
  /** Compact grid records and scaled ones, written back to back. */
  batches: ActorBatch[];
  target: BuildTarget;
  /** Save to disk, or compile straight into the viewer. */
  action: "save" | "preview";
  suggestedName: string;
}

interface ModelToBlocksDialogProps {
  open: boolean;
  busy: boolean;
  itemCatalog: ItemLookup | null;
  currentMap: ImportedMap | null;
  /** `mapSize` of the open map, so an append is bounded by that map's grid. */
  currentMapSize: number | null;
  blankMapSize: number;
  onBlankMapSizeChange(mapSize: number): void;
  onClose(): void;
  onSubmit(submission: ModelToMapSubmission): Promise<void>;
}

/** The figure's anchor cell: its feet, at the grid's corner. */
const DEFAULT_ORIGIN = { x: 0, y: 0, z: 0 };
const ALPHA_CUTOFF = 128;
/** A figure this tall is a statue, and still less than half the build height. */
const DEFAULT_RESOLUTION = 48;
/** Re-solving on every keystroke would queue work faster than it finishes. */
const SOLVE_DELAY_MS = 180;

const YAW_LABELS = ["0°", "90°", "180°", "270°"];

/** Trim trailing zeros so 0.25 and 12 both read cleanly. */
function num(value: number): string {
  return Number(value.toFixed(4)).toString();
}

function stem(name: string): string {
  return name.replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 48) || "model";
}

function bytesLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Turn a 3D model into dyed blocks.
 *
 * The picture generator lays pixels on a wall; this one fills a volume, and the
 * difference shows up in every control. A picture's resolution is its size in
 * blocks and its physical size is the same number; a model has an aspect ratio
 * of its own, so the two things worth naming are how *tall* the figure is and
 * how many voxels that height is cut into. Everything else -- the footprint, the
 * voxel edge, the block count -- follows from those two and the model.
 *
 * The solve runs in a worker, because rasterizing a mesh into a grid and merging
 * the result is a second of work and it happens again on every drag.
 */
export function ModelToBlocksDialog(props: ModelToBlocksDialogProps) {
  const { open, onClose } = props;
  const fieldId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [model, setModel] = useState<LoadedModel | null>(null);
  const [upAxis, setUpAxis] = useState<UpAxis>("y");
  const [yawTurns, setYawTurns] = useState(0);
  const [mirror, setMirror] = useState(false);
  const [height, setHeight] = useState(DEFAULT_RESOLUTION);
  const [resolution, setResolution] = useState(DEFAULT_RESOLUTION);
  const [origin, setOrigin] = useState(DEFAULT_ORIGIN);
  const [solid, setSolid] = useState(false);
  const [merge, setMerge] = useState(true);
  const [maxSpan, setMaxSpan] = useState(0);
  const [levels, setLevels] = useState(0);
  const [skipTransparent, setSkipTransparent] = useState(true);
  const [shaded, setShaded] = useState(true);
  const [blockItemId, setBlockItemId] = useState(DEFAULT_PAINT_ITEM_ID);
  const [autoBlock, setAutoBlock] = useState(false);
  const [pool, setPool] = useState<number[]>(() => recommendedItemIds());
  const [mapping, setMapping] = useState<ToneMapping>("clip");
  const [target, setTarget] = useState<BuildTarget>("blank");
  const [plan, setPlan] = useState<ModelPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [working, setWorking] = useState<null | "loading" | "planning" | "building">(null);

  const { palette, key: paletteKey, surfaceOf } = usePaintPalette(blockItemId, autoBlock, pool);

  // An append is bounded by the open map's own grid; a blank map by the size
  // being written. Both collapse to the same check in the planner.
  const mapSize = target === "append" ? props.currentMapSize ?? 2 : props.blankMapSize;
  const grid = useMemo(() => gridForMapSize(mapSize), [mapSize]);
  const room = maxModelHeight(origin, grid);
  const voxelSize = height / resolution;

  const nameOf = useCallback(
    (id: number) => props.itemCatalog?.byId.get(id)?.name || `物品 ${id}`,
    [props.itemCatalog],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape" && working === null) onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, working]);

  /**
   * Re-solve whenever anything the result depends on changes.
   *
   * Debounced and cancellable: dragging the resolution field would otherwise
   * queue a second of work per intermediate value, and the worker processes its
   * queue in order no matter how stale it has become.
   */
  useEffect(() => {
    if (!open || !model) {
      setPlan(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setWorking("planning");
      planInWorker({
        orientation: { upAxis, yawTurns, mirror },
        height,
        resolution,
        origin,
        palette,
        mapping,
        grid,
        solid,
        merge,
        maxSpan,
        levels,
        alphaThreshold: skipTransparent ? ALPHA_CUTOFF : -1,
      }, controller.signal).then((next) => {
        if (cancelled) return;
        setPlan(next);
        setPlanError(null);
      }).catch((error: unknown) => {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        setPlan(null);
        setPlanError(error instanceof Error ? error.message : String(error));
      }).finally(() => {
        if (!cancelled) setWorking(null);
      });
    }, SOLVE_DELAY_MS);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    open, model, upAxis, yawTurns, mirror, height, resolution,
    origin.x, origin.y, origin.z, paletteKey, mapping, solid, merge, maxSpan, levels, skipTransparent,
    grid.x, grid.y, grid.z,
    // `palette`, `origin` and `grid` have new identities every render; the
    // fields above are what actually changes the answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ]);

  const pickFile = useCallback(async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setPlanError(null);
    setWorking("loading");
    try {
      const loaded = await loadModelFile(file);
      await sendModel(loaded);
      setModel(loaded);
      setUpAxis(loaded.upAxis);
      setYawTurns(0);
      setMirror(false);
      // A voxel model has a resolution that reproduces it block for block, and
      // one metre a voxel is then the size that makes each one an ordinary
      // placed block. A mesh has neither, so it gets the default statue.
      const fitted = Math.max(1, Math.min(MAX_RESOLUTION, loaded.nativeResolution ?? DEFAULT_RESOLUTION));
      setResolution(fitted);
      setHeight(Math.min(Math.max(1, Math.floor(room)), fitted));
    } catch (error) {
      setModel(null);
      setPlan(null);
      setPlanError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(null);
    }
  }, [room]);

  const submit = useCallback(async (action: "save" | "preview"): Promise<void> => {
    if (!plan || !model || working !== null) return;
    setWorking("building");
    try {
      // `planBatches` allocates its own arrays, so the plan survives the
      // transfer and the preview keeps drawing.
      await props.onSubmit({ batches: planBatches(plan), target, action, suggestedName: stem(model.name) });
    } finally {
      setWorking(null);
    }
  }, [model, plan, props, target, working]);

  if (!open) return null;

  const appendable = props.currentMap !== null;
  const canSubmit = plan !== null && plan.blocks > 0 && working === null && !props.busy;
  const heavy = plan !== null && plan.blocks > ACTOR_WARNING_THRESHOLD;

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event) && working === null) onClose(); }}>
    <section className="tool-dialog" role="dialog" aria-modal="true" aria-label="模型转像素人" onMouseDown={(event) => event.stopPropagation()}>
      <header className="dialog-header">
        <div>
          <h2>模型转像素人</h2>
        </div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" disabled={working !== null} onClick={onClose}><X size={18} /></button>
      </header>

      <div className="tool-dialog-body">
        <div className="tool-preview-pane">
          {model
            ? <VoxelPreview plan={plan} label="预计成品（拖动可旋转）" shaded={shaded} />
            : <button className="image-dropzone" type="button" onClick={() => fileInputRef.current?.click()}>
              <Boxes size={30} aria-hidden="true" />
              <strong>选择一个模型</strong>
              <span>GLB / glTF / OBJ / STL / FBX / PLY，或 MagicaVoxel 的 .vox。带贴图与顶点色的会自动取色。</span>
            </button>}

          <input
            ref={fileInputRef}
            className="visually-hidden"
            type="file"
            accept={MODEL_FILE_ACCEPT}
            onChange={(event) => { void pickFile(event.target.files?.[0]); event.target.value = ""; }}
          />

          {planError ? <p className="settings-error">{planError}</p> : null}
          {heavy ? <p className="dialog-notice">{plan?.blocks.toLocaleString()} 个方块，文件较大，游戏内加载与编辑都会变慢。可以提高「合并同色方块」的效果，或降低分辨率。</p> : null}
          {model && model.geometry && model.textures === 0 && model.geometry.vertexColors === null
            ? <p className="dialog-notice">这个模型没有贴图也没有顶点色，颜色只能来自材质本身的色值。</p>
            : null}

          {plan ? <dl className="tool-stats">
            <div><dt>方块数</dt><dd>{plan.stats.blocks.toLocaleString()}</dd></div>
            <div><dt>普通 / 缩放</dt><dd>{plan.stats.compact.toLocaleString()} / {plan.stats.scaled.toLocaleString()}</dd></div>
            <div><dt>体素</dt><dd>{plan.stats.voxels.toLocaleString()}{plan.stats.interior ? `（内部 ${plan.stats.interior.toLocaleString()}）` : ""}</dd></div>
            <div><dt>单块最小边</dt><dd className="mono">{num(plan.voxelSize)} 格</dd></div>
            <div><dt>占用范围</dt><dd className="mono">{num(plan.span.x)} × {num(plan.span.y)} × {num(plan.span.z)}</dd></div>
            <div><dt>方块数据量</dt><dd>{bytesLabel(plan.stats.bytes)}</dd></div>
            <div><dt>用色</dt><dd>{plan.stats.shades.toLocaleString()} 种</dd></div>
            <div><dt>平均色差</dt><dd>{plan.stats.meanError.toFixed(1)} / 255</dd></div>
          </dl> : null}

          {plan && plan.stats.mix.length > 1 ? <dl className="tool-stats tool-stats--mix">
            {plan.stats.mix.map((entry) => <div key={entry.itemId}>
              <dt><span className="swatch" style={{ background: hexOf(surfaceOf(entry.itemId).base) }} aria-hidden="true" />{nameOf(entry.itemId)}</dt>
              <dd>{entry.count.toLocaleString()}（{(entry.count / plan.stats.blocks * 100).toFixed(1)}%）</dd>
            </div>)}
          </dl> : null}
        </div>

        <div className="tool-controls">
          <section className="settings-section">
            <h3>模型</h3>
            <div className="setting-row">
              <div className="setting-copy">
                <label htmlFor={`${fieldId}-file`}>来源</label>
                <small>{model
                  ? `${model.name}${model.voxels ? `（${model.voxels.count.toLocaleString()} 体素）` : `（${model.triangleCount.toLocaleString()} 面${model.textures ? `，${model.textures} 张贴图` : ""}）`}`
                  : "尚未选择"}</small>
              </div>
              <div className="setting-control">
                <button id={`${fieldId}-file`} className="secondary-command" type="button" onClick={() => fileInputRef.current?.click()}><Upload size={14} />选择模型</button>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-height`}>成品高度（格）</label><small>整个模型立起来有多高。当前上限 {num(room)} 格，受地图高度与起点限制。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-height`} className="setting-number" type="number" min={1} max={Math.max(1, Math.floor(room))} step={1} value={height}
                  onChange={(event) => setHeight(Math.max(1, Math.min(Math.max(1, Math.floor(room)), Math.round(event.target.valueAsNumber) || 1)))} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy">
                <label htmlFor={`${fieldId}-res`}>分辨率（体素）</label>
                <small>把这个高度切成多少层。每块边长 <span className="mono">{num(voxelSize)}</span> 格{voxelSize < 1 ? "，小于一格的必须写成缩放方块" : voxelSize === 1 ? "，正好是普通方块" : "，会拉伸方块"}。</small>
              </div>
              <div className="setting-control">
                <input id={`${fieldId}-res`} className="setting-number" type="number" min={1} max={MAX_RESOLUTION} step={1} value={resolution}
                  onChange={(event) => setResolution(Math.max(1, Math.min(MAX_RESOLUTION, Math.round(event.target.valueAsNumber) || 1)))} />
                <button className="secondary-command" type="button" title="让每个体素正好一格" onClick={() => setHeight(Math.max(1, Math.min(Math.max(1, Math.floor(room)), resolution)))}>=1 格</button>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-up`}>上方向</label><small>{UP_AXIS_LABELS[upAxis]}</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-up`} className="setting-select" value={upAxis} onChange={(event) => setUpAxis(event.target.value as UpAxis)}>
                  <option value="y">Y 轴向上</option>
                  <option value="z">Z 轴向上</option>
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-yaw`}>水平旋转</label><small>只有 90° 的整数倍——它是对体素网格重新编号，不会让模型走样。</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-yaw`} className="setting-select" value={yawTurns} onChange={(event) => setYawTurns(Number(event.target.value))}>
                  {YAW_LABELS.map((label, turns) => <option key={label} value={turns}>{label}</option>)}
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-mirror`}>左右镜像</label><small>模型反了就勾上。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-mirror`} className="setting-checkbox" type="checkbox" checked={mirror} onChange={(event) => setMirror(event.target.checked)} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-alpha`}>忽略透明部分</label><small>头发、树叶这类贴图靠透明抠形，不忽略的话会连整块面片一起变成方块。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-alpha`} className="setting-checkbox" type="checkbox" checked={skipTransparent} onChange={(event) => setSkipTransparent(event.target.checked)} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-solid`}>实心填充</label><small>默认只做一层壳。填实后内部用平均色，看不见但能合并成大块；模型不封闭时填不进去，也不会出错。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-solid`} className="setting-checkbox" type="checkbox" checked={solid} onChange={(event) => setSolid(event.target.checked)} />
              </div>
            </div>
          </section>

          <section className="settings-section">
            <h3>拼法</h3>
            <p className="settings-note">
              整格且对齐网格的体素写成<strong>普通方块</strong>（38 字节，和玩家手放的一模一样）；
              其余写成<strong>可旋转缩放方块</strong>（67 字节，自带缩放）。合并同色相邻体素能大幅减少方块数，代价是被拉伸的那块方块表面纹理也会跟着拉伸。
            </p>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-merge`}>合并同色方块</label><small>{plan ? `现在 ${plan.stats.voxels.toLocaleString()} 个体素合成了 ${plan.stats.blocks.toLocaleString()} 块。` : "把颜色相同的相邻体素拼成一个拉伸方块。"}</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-merge`} className="setting-checkbox" type="checkbox" checked={merge} onChange={(event) => setMerge(event.target.checked)} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-span`}>最大拉伸跨度</label><small>单块最多跨多少个体素，0 为不限。游戏自带编辑器最多拉伸 41 格，写文件没有这个限制。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-span`} className="setting-number" type="number" min={0} max={512} step={1} value={maxSpan} disabled={!merge}
                  onChange={(event) => setMaxSpan(Math.max(0, Math.min(512, Math.round(event.target.valueAsNumber) || 0)))} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-levels`}>色阶</label><small>每通道压到几档再解算，0 为不压。档位越少越像素画，也越容易合并成大块。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-levels`} className="setting-number" type="number" min={0} max={64} step={1} value={levels}
                  onChange={(event) => setLevels(Math.max(0, Math.min(64, Math.round(event.target.valueAsNumber) || 0)))} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-shaded`}>预览打光</label><small>关掉就是纯色，方便核对染出来的颜色。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-shaded`} className="setting-checkbox" type="checkbox" checked={shaded} onChange={(event) => setShaded(event.target.checked)} />
              </div>
            </div>
          </section>

          <PaintBlockSection
            fieldId={fieldId}
            itemCatalog={props.itemCatalog}
            itemId={blockItemId}
            onItemId={setBlockItemId}
            fixedItem={null}
            autoBlock={autoBlock}
            onAutoBlock={setAutoBlock}
            pool={pool}
            onPool={setPool}
            mapping={mapping}
            onMapping={setMapping}
            unitName="体素"
          >
            <p className="settings-note">摆放算法按整格方块算，选异形件会错位。</p>
          </PaintBlockSection>

          <section className="settings-section">
            <h3>摆放</h3>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-ox`}>起点格坐标</label><small>模型脚下那一角所在格。X / Y 上限 {grid.x - 1}，Z（高度）上限 {grid.z - 1}。</small></div>
              <div className="setting-control setting-control--triple">
                <input id={`${fieldId}-ox`} className="setting-number" type="number" min={0} max={grid.x - 1} value={origin.x} aria-label="起点 X" onChange={(event) => setOrigin((o) => ({ ...o, x: Math.max(0, Math.round(event.target.valueAsNumber) || 0) }))} />
                <input className="setting-number" type="number" min={0} max={grid.y - 1} value={origin.y} aria-label="起点 Y" onChange={(event) => setOrigin((o) => ({ ...o, y: Math.max(0, Math.round(event.target.valueAsNumber) || 0) }))} />
                <input className="setting-number" type="number" min={0} max={grid.z - 1} value={origin.z} aria-label="起点 Z" onChange={(event) => setOrigin((o) => ({ ...o, z: Math.max(0, Math.round(event.target.valueAsNumber) || 0) }))} />
              </div>
            </div>
          </section>

          <section className="settings-section">
            <h3>输出</h3>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-target`}>目标</label><small>{target === "append" ? "把方块写进当前地图的副本，原文件不变。" : "生成一张只有这个模型的新地图。"}</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-target`} className="setting-select" value={target} onChange={(event) => setTarget(event.target.value as BuildTarget)}>
                  <option value="blank">新建空白地图</option>
                  <option value="append" disabled={!appendable}>追加到当前地图{appendable ? `：${props.currentMap?.name}` : "（需先打开一张地图）"}</option>
                </select>
              </div>
            </div>
            {target === "blank"
              ? <div className="setting-row">
                <div className="setting-copy"><label htmlFor={`${fieldId}-size`}>地图大小</label><small>与侧边栏「地图设置」是同一个值；模式、地板与天空也在那里设置。</small></div>
                <div className="setting-control">
                  <select id={`${fieldId}-size`} className="setting-select" value={props.blankMapSize} onChange={(event) => props.onBlankMapSizeChange(Number(event.target.value))}>
                    {Object.keys(MAP_SIZE_CELLS).map(Number).map((value) => <option key={value} value={value}>{mapSizeLabel(value)}</option>)}
                  </select>
                </div>
              </div>
              : <p className="settings-note">沿用当前地图的 {mapSizeLabel(mapSize)}、游戏模式、出生点与导航网格，仅新增方块。</p>}
          </section>
        </div>
      </div>

      <footer className="dialog-footer">
        <span className="tool-footer-note">
          {working === "loading" ? "正在读取模型..."
            : working === "planning" ? "正在体素化..."
              : working === "building" ? "正在写入 .data..."
                : plan ? `将写入 ${plan.stats.blocks.toLocaleString()} 块（普通 ${plan.stats.compact.toLocaleString()}，缩放 ${plan.stats.scaled.toLocaleString()}）`
                  : "选择模型后即可预览"}
        </span>
        <span className="settings-actions">
          <button className="secondary-command" type="button" disabled={!canSubmit} onClick={() => void submit("preview")}><Eye size={15} />生成并预览</button>
          <button className="primary-command" type="button" disabled={!canSubmit} onClick={() => void submit("save")}><Download size={15} />生成并保存</button>
        </span>
      </footer>
    </section>
  </div>;
}
