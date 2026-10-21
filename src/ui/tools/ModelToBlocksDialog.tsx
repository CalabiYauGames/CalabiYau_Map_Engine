// 中文：模型转像素方块弹窗：把模型体素化并按方块色域求解染色。
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Boxes, Upload, X } from "lucide-react";
import type { ImportedMap } from "../../api/contracts";
import type { ItemLookup } from "../../api/loadItemCatalog";
import type { ActorBatch } from "../../data/compileInWorker";
import type { BuildTarget, GeneratorAction } from "../../tools/generatorOutput";
import {
  DEFAULT_PAINT_ITEM_ID,
  defaultAutoBlockItemIds,
  gridForMapSize,
  MAP_SIZE_CELLS,
  mapSizeLabel,
} from "../../tools/imageMap/paintBlocks";
import type { ToneMapping } from "../../tools/imageMap/paintFormula";
import { PLATE_ITEM_ID } from "../../tools/imageMap/plate";
import {
  makeModelPaintCandidate,
  maximumOrdinaryVoxelScale,
  modelBlockItemIds,
  verifiedModelBlockCapability,
  voxelScaleConstraint,
  type ModelVoxelScaleConstraint,
} from "../../tools/modelVoxel/blockCapabilities";
import { loadModelFiles, MODEL_FILE_ACCEPT, type LoadedModel } from "../../tools/modelVoxel/loadModel";
import { ModelVoxelWorkerClient } from "../../tools/modelVoxel/planInWorker";
import {
  ACTOR_WARNING_THRESHOLD,
  fittedModelHeight,
  MAX_RESOLUTION,
  orientedModelCounts,
  orientationPermutation,
  planBatches,
  UP_AXIS_LABELS,
  type GenerationMode,
  type ModelPaintCandidate,
  type ModelPlan,
  type ModelSize3,
  type ModelOrientation,
  type UpAxis,
} from "../../tools/modelVoxel/planModel";
import { isPrimaryButton } from "../pointerGuards";
import { FileDropSurface } from "./FileDropSurface";
import { GeneratorFooter } from "./GeneratorFooter";
import { hexOf, PaintBlockSection, usePaintPalette } from "./PaintBlockSection";
import {
  clampPositiveSize,
  editModelSizeAxis,
  lockModelSizeToCounts,
  MODEL_SIZE_AXES,
  reorientModelSize,
  unitVoxelModelSize,
  unitVoxelModelSizeFits,
  type ModelSizeAxis,
} from "./modelSizeControls";
import { VoxelPreview } from "./VoxelPreview";

export interface ModelToMapSubmission {
  // 中文：生成批次与写入目标（预览/保存/覆盖）。
  /** Batches split by the actors' native persistence modes. */
  batches: ActorBatch[];
  target: BuildTarget;
  /** Which file the result goes to; see `tools/generatorOutput`. */
  action: GeneratorAction;
}

interface ModelToBlocksDialogProps {
  open: boolean;
  busy: boolean;
  itemCatalog: ItemLookup | null;
  currentMap: ImportedMap | null;
  /** `mapSize` of the open map, so an append is bounded by that map's grid. */
  currentMapSize: number | null;
  /** Whether policy allows appending to the open map (false for read-only projects). */
  currentMapWritable: boolean;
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
const PITCH_LABELS = ["0°", "90° 向前", "180° 倒置", "270° 向后"];

interface LoadedModelSummary {
  name: string;
  upAxis: UpAxis;
  nativeResolution: number | null;
  triangleCount: number;
  size: [number, number, number];
  textures: number;
  resources: number;
  missingResources: string[];
  voxelCount: number | null;
  hasVertexColors: boolean;
}

interface PlannedModel {
  /** The exact controls and paint data this result was solved from. */
  requestKey: string;
  value: ModelPlan;
}

/** Drop every transferred geometry/material reference and keep display metadata. */
function summarizeModel(model: LoadedModel): LoadedModelSummary {
  return {
    name: model.name,
    upAxis: model.upAxis,
    nativeResolution: model.nativeResolution,
    triangleCount: model.triangleCount,
    size: [...model.size],
    textures: model.textures,
    resources: model.resources,
    missingResources: [...model.missingResources],
    voxelCount: model.voxels?.count ?? null,
    hasVertexColors: model.geometry?.vertexColors !== null,
  };
}

/** Trim trailing zeros so 0.25 and 12 both read cleanly. */
function num(value: number): string {
  return Number(value.toFixed(4)).toString();
}

function bytesLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function worldAxisForSourceUp(orientation: ModelOrientation): ModelSizeAxis {
  const sourceUp = orientation.upAxis === "y" ? 1 : 2;
  const target = orientationPermutation(orientation).axis.indexOf(sourceUp);
  return MODEL_SIZE_AXES[target] ?? "z";
}

function clampGridCoordinate(value: number, maximum: number): number {
  const rounded = Number.isFinite(value) ? Math.round(value) : 0;
  return Math.min(maximum, Math.max(0, rounded));
}

function classicVoxelScaleConstraint(
  palette: readonly ModelPaintCandidate[],
): ModelVoxelScaleConstraint {
  return voxelScaleConstraint(palette);
}

function constrainLockedModelSize(
  current: ModelSize3,
  mode: GenerationMode,
  palette: readonly ModelPaintCandidate[],
  counts: ModelSize3,
  maximum: ModelSize3,
  preserveAxis: ModelSizeAxis,
): ModelSize3 {
  if (mode === "full-size") return lockModelSizeToCounts(current, counts, maximum, preserveAxis);
  const constraint = classicVoxelScaleConstraint(palette);
  const integerCounts = unitVoxelModelSize(counts);
  if (constraint === "unit") {
    return unitVoxelModelSizeFits(counts, maximum)
      ? integerCounts
      : lockModelSizeToCounts(current, counts, maximum, preserveAxis);
  }
  if (constraint === "free" || constraint === "unavailable") return lockModelSizeToCounts(current, counts, maximum, preserveAxis);

  const nativeMaximum = maximumOrdinaryVoxelScale(palette) ?? Number.POSITIVE_INFINITY;
  const maximumEdge = Math.floor(Math.min(
    nativeMaximum,
    ...MODEL_SIZE_AXES.map((axis) => maximum[axis] / integerCounts[axis]),
  ) + 1e-9);
  if (maximumEdge < 1) return lockModelSizeToCounts(current, counts, maximum, preserveAxis);
  const requestedEdge = current[preserveAxis] / integerCounts[preserveAxis];
  const edge = Math.min(maximumEdge, Math.max(1, Math.round(requestedEdge) || 1));
  return {
    x: integerCounts.x * edge,
    y: integerCounts.y * edge,
    z: integerCounts.z * edge,
  };
}

/**
 * Turn a 3D model into dyed blocks.
 *
 * The picture generator lays pixels on a wall; this one fills a volume, and the
 * difference shows up in every control. A picture's resolution is its size in
 * blocks and its physical size is the same number; a model has an aspect ratio
 * of its own, so resolution controls sampling while X/Y/Z control the finished
 * map-space size. The first two generation modes keep cubic voxels; the all
 * Item-7 mode can deliberately stretch each axis independently.
 *
 * The solve runs in a worker, because rasterizing a mesh into a grid and merging
 * the result is a second of work and it happens again on every drag.
 */
export function ModelToBlocksDialog(props: ModelToBlocksDialogProps) {
  // 中文：负责模型加载、朝向/尺寸调整、体素化与方块配色。
  const { open, onClose } = props;
  const fieldId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const workerClientRef = useRef<ModelVoxelWorkerClient | null>(null);
  const loadGenerationRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;

  const [model, setModel] = useState<LoadedModelSummary | null>(null);
  const [upAxis, setUpAxis] = useState<UpAxis>("y");
  const [pitchTurns, setPitchTurns] = useState(0);
  const [yawTurns, setYawTurns] = useState(0);
  const [mirror, setMirror] = useState(false);
  const [targetSize, setTargetSize] = useState<ModelSize3>({
    x: DEFAULT_RESOLUTION,
    y: DEFAULT_RESOLUTION,
    z: DEFAULT_RESOLUTION,
  });
  const [lockAspect, setLockAspect] = useState(true);
  const [resolution, setResolution] = useState(DEFAULT_RESOLUTION);
  const [origin, setOrigin] = useState(DEFAULT_ORIGIN);
  const [solid, setSolid] = useState(false);
  const [generationMode, setGenerationMode] = useState<GenerationMode>("voxel");
  const [merge, setMerge] = useState(true);
  const [maxSpan, setMaxSpan] = useState(0);
  const [levels, setLevels] = useState(0);
  const [skipTransparent, setSkipTransparent] = useState(true);
  const [shaded, setShaded] = useState(true);
  const [blockItemId, setBlockItemId] = useState(DEFAULT_PAINT_ITEM_ID);
  const [autoBlock, setAutoBlock] = useState(false);
  const [smoothSurfaces, setSmoothSurfaces] = useState(true);
  const [pool, setPool] = useState<number[]>(() => defaultAutoBlockItemIds());
  const [mapping, setMapping] = useState<ToneMapping>("clip");
  const [target, setTarget] = useState<BuildTarget>("blank");
  const [planned, setPlanned] = useState<PlannedModel | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [working, setWorking] = useState<null | "loading" | "planning" | "building">(null);

  useEffect(() => {
    if (target === "append" && (props.currentMap === null || !props.currentMapWritable)) setTarget("blank");
  }, [props.currentMap, props.currentMapWritable, target]);

  const ordinaryItemIds = useMemo(() => {
    const measured = modelBlockItemIds("ordinary");
    if (!props.itemCatalog) return measured;
    const paintable = new Set(props.itemCatalog.paintableItemIds);
    return measured.filter((itemId) => {
      const catalogMode = props.itemCatalog?.byId.get(itemId)?.transformMode ?? null;
      return paintable.has(itemId)
        && verifiedModelBlockCapability(itemId, catalogMode)?.ordinarySelectable === true;
    });
  }, [props.itemCatalog]);
  const ordinaryPool = useMemo(() => pool.filter((itemId) => ordinaryItemIds.includes(itemId)), [ordinaryItemIds, pool]);
  const effectiveBlockItemId = ordinaryItemIds.includes(blockItemId)
    ? blockItemId
    : ordinaryItemIds[0] ?? DEFAULT_PAINT_ITEM_ID;
  const ordinaryAutoBlock = autoBlock && ordinaryPool.length > 0;
  const { palette: paintPalette, key: paintPaletteKey, surfaceOf } = usePaintPalette(effectiveBlockItemId, ordinaryAutoBlock, ordinaryPool);
  const palette = useMemo<ModelPaintCandidate[]>(
    () => paintPalette.flatMap((candidate) => {
      if (!ordinaryItemIds.includes(candidate.itemId)) return [];
      const catalogMode = props.itemCatalog
        ? props.itemCatalog.byId.get(candidate.itemId)?.transformMode ?? null
        : undefined;
      const resolved = makeModelPaintCandidate(candidate, catalogMode);
      return resolved ? [resolved] : [];
    }),
    [ordinaryItemIds, paintPalette, props.itemCatalog],
  );
  const paletteKey = `${paintPaletteKey}|${palette.map((candidate) => `${candidate.itemId}:${candidate.primitiveKind}:${candidate.transformMode}`).join(",")}`;
  const plateCandidate = useMemo<ModelPaintCandidate | undefined>(
    () => {
      if (props.itemCatalog && !props.itemCatalog.paintableItemIds.includes(PLATE_ITEM_ID)) return undefined;
      const catalogMode = props.itemCatalog
        ? props.itemCatalog.byId.get(PLATE_ITEM_ID)?.transformMode ?? null
        : undefined;
      const capability = verifiedModelBlockCapability(PLATE_ITEM_ID, catalogMode);
      return capability?.adaptiveSurface
        ? { itemId: PLATE_ITEM_ID, surface: surfaceOf(PLATE_ITEM_ID), primitiveKind: "plate", transformMode: 2 }
        : undefined;
    },
    [props.itemCatalog, surfaceOf],
  );
  const plateName = props.itemCatalog?.byId.get(PLATE_ITEM_ID)?.name || `斜坡（${PLATE_ITEM_ID}）`;
  const fullSize = generationMode === "full-size";
  const effectiveMerge = fullSize || merge;
  const hasPlateInPalette = palette.some((candidate) => candidate.itemId === PLATE_ITEM_ID);
  const effectiveAutoBlock = !fullSize && ordinaryAutoBlock;
  const orientation: ModelOrientation = { upAxis, pitchTurns, yawTurns, mirror };

  useEffect(() => {
    if (autoBlock && ordinaryPool.length === 0) setAutoBlock(false);
  }, [autoBlock, ordinaryPool.length]);

  const changeAutoBlock = useCallback((enabled: boolean): void => {
    if (!enabled || ordinaryItemIds.length === 0) {
      setAutoBlock(false);
      return;
    }
    if (ordinaryPool.length === 0) setPool([effectiveBlockItemId]);
    setAutoBlock(true);
  }, [effectiveBlockItemId, ordinaryItemIds.length, ordinaryPool.length]);

  const changeAutoPool = useCallback((next: number[]): void => {
    setPool(next);
    if (!next.some((itemId) => ordinaryItemIds.includes(itemId))) setAutoBlock(false);
  }, [ordinaryItemIds]);

  // An append is bounded by the open map's own grid; a blank map by the size
  // being written. Both collapse to the same check in the planner.
  const mapSize = target === "append" ? props.currentMapSize ?? 2 : props.blankMapSize;
  const grid = useMemo(() => gridForMapSize(mapSize), [mapSize]);
  const originMaximum = { x: grid.x - 1, y: grid.y - 1, z: grid.z - 1 };
  // Props can shrink the active map before the state effect below runs. Use
  // the bounded origin immediately so target-size clamping never sees a
  // transient negative amount of map room.
  const boundedOrigin = {
    x: clampGridCoordinate(origin.x, originMaximum.x),
    y: clampGridCoordinate(origin.y, originMaximum.y),
    z: clampGridCoordinate(origin.z, originMaximum.z),
  };
  const sizeLimits: ModelSize3 = {
    x: Math.max(0.01, grid.x - boundedOrigin.x),
    y: Math.max(0.01, grid.y - boundedOrigin.y),
    z: Math.max(0.01, grid.z - boundedOrigin.z),
  };
  const orientedCounts = useMemo<ModelSize3>(() => {
    if (!model) return { x: resolution, y: resolution, z: resolution };
    try {
      return orientedModelCounts(model.size, orientation, resolution);
    } catch {
      return { x: resolution, y: resolution, z: resolution };
    }
    // Orientation is represented by its scalar controls to keep this memo stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, resolution, upAxis, pitchTurns, yawTurns, mirror]);
  const displayedCellSize = {
    x: targetSize.x / orientedCounts.x,
    y: targetSize.y / orientedCounts.y,
    z: targetSize.z / orientedCounts.z,
  };
  const unitVoxelSize = unitVoxelModelSize(orientedCounts);
  const unitVoxelFits = unitVoxelModelSizeFits(orientedCounts, sizeLimits);
  const effectiveLockAspect = !fullSize || lockAspect;
  const classicScaleConstraint = classicVoxelScaleConstraint(palette);
  const ordinaryScaleMaximum = maximumOrdinaryVoxelScale(palette);
  const targetSizeLimits: ModelSize3 = generationMode !== "full-size"
    && classicScaleConstraint === "integer"
    && ordinaryScaleMaximum !== null
    ? {
      x: Math.min(sizeLimits.x, orientedCounts.x * ordinaryScaleMaximum),
      y: Math.min(sizeLimits.y, orientedCounts.y * ordinaryScaleMaximum),
      z: Math.min(sizeLimits.z, orientedCounts.z * ordinaryScaleMaximum),
    }
    : sizeLimits;
  const plateKey = plateCandidate
    ? `${plateCandidate.itemId}:${plateCandidate.transformMode}:${plateCandidate.surface.base.join(",")}:${plateCandidate.surface.mask}`
    : "-";
  const planRequestKey = [
    loadGenerationRef.current,
    upAxis,
    pitchTurns,
    yawTurns,
    Number(mirror),
    targetSize.x,
    targetSize.y,
    targetSize.z,
    resolution,
    origin.x,
    origin.y,
    origin.z,
    paletteKey,
    mapping,
    grid.x,
    grid.y,
    grid.z,
    Number(solid),
    generationMode,
    plateKey,
    Number(effectiveMerge),
    maxSpan,
    levels,
    Number(skipTransparent),
    Number(effectiveAutoBlock),
    Number(smoothSurfaces),
  ].join("|");
  // Effects run after paint, so clearing stale state in the solve effect alone
  // leaves one frame in which a changed control can submit the previous plan.
  // 中文：请求键不匹配时视为过期，避免提交上一版计划。
  const plan = planned?.requestKey === planRequestKey ? planned.value : null;

  const nameOf = useCallback(
    (id: number) => props.itemCatalog?.byId.get(id)?.name || `物品 ${id}`,
    [props.itemCatalog],
  );

  const releaseModel = useCallback((): void => {
    loadGenerationRef.current += 1;
    workerClientRef.current?.terminate();
    workerClientRef.current = null;
    setModel(null);
    setPlanned(null);
    setPlanError(null);
    setWorking(null);
  }, []);

  const chooseGenerationMode = useCallback((mode: GenerationMode): void => {
    if (mode !== "full-size") {
      setLockAspect(true);
      setTargetSize((current) => constrainLockedModelSize(
        current,
        mode,
        palette,
        orientedCounts,
        sizeLimits,
        worldAxisForSourceUp(orientation),
      ));
    }
    setGenerationMode(mode);
    // The scalar fields are the stable identity of orientation and limits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orientedCounts.x, orientedCounts.y, orientedCounts.z, sizeLimits.x, sizeLimits.y, sizeLimits.z, upAxis, pitchTurns, yawTurns, mirror, paletteKey]);

  const changeOrientation = useCallback((next: ModelOrientation): void => {
    const nextCounts = model
      ? orientedModelCounts(model.size, next, resolution)
      : orientedCounts;
    setTargetSize((current) => {
      const reoriented = reorientModelSize(current, orientation, next);
      return fullSize
        ? reoriented
        : constrainLockedModelSize(reoriented, generationMode, palette, nextCounts, sizeLimits, worldAxisForSourceUp(next));
    });
    setUpAxis(next.upAxis);
    setPitchTurns(next.pitchTurns ?? 0);
    setYawTurns(next.yawTurns);
    setMirror(next.mirror);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, resolution, fullSize, orientedCounts.x, orientedCounts.y, orientedCounts.z, sizeLimits.x, sizeLimits.y, sizeLimits.z, upAxis, pitchTurns, yawTurns, mirror, generationMode, paletteKey]);

  const changeResolution = useCallback((next: number): void => {
    const normalized = Math.max(1, Math.min(MAX_RESOLUTION, Math.round(next) || 1));
    if (!fullSize && model) {
      const nextCounts = orientedModelCounts(model.size, orientation, normalized);
      setTargetSize((current) => constrainLockedModelSize(
        current,
        generationMode,
        palette,
        nextCounts,
        sizeLimits,
        worldAxisForSourceUp(orientation),
      ));
    }
    setResolution(normalized);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullSize, model, sizeLimits.x, sizeLimits.y, sizeLimits.z, upAxis, pitchTurns, yawTurns, mirror, generationMode, paletteKey]);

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

  useEffect(() => {
    setTargetSize((current) => {
      const next = generationMode !== "full-size"
        ? constrainLockedModelSize(current, generationMode, palette, orientedCounts, sizeLimits, worldAxisForSourceUp(orientation))
        : effectiveLockAspect
          ? lockModelSizeToCounts(current, orientedCounts, sizeLimits, worldAxisForSourceUp(orientation))
          : clampPositiveSize(current, { minimum: 0.01, maximum: sizeLimits }, current);
      return MODEL_SIZE_AXES.every((axis) => Math.abs(next[axis] - current[axis]) <= 1e-9) ? current : next;
    });
    // Orientation is represented by its scalar controls to keep this effect stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveLockAspect, orientedCounts.x, orientedCounts.y, orientedCounts.z, sizeLimits.x, sizeLimits.y, sizeLimits.z, upAxis, pitchTurns, yawTurns, mirror, generationMode, paletteKey]);

  useEffect(() => {
    if (generationMode === "full-size" && !plateCandidate) chooseGenerationMode("voxel");
  }, [chooseGenerationMode, generationMode, plateCandidate]);

  // Closing the tool is also the ownership boundary for the transferred model.
  // The generation invalidates a file parser that may still be finishing on the
  // main thread, so it cannot recreate a worker after the dialog has closed.
  useEffect(() => {
    if (!open) releaseModel();
  }, [open, releaseModel]);

  useEffect(() => () => {
    loadGenerationRef.current += 1;
    workerClientRef.current?.terminate();
    workerClientRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) return;
    // 中文：生成进行中时 Escape 不关闭弹窗。
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape" && working !== "building") onClose(); };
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
      setPlanned(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    // 中文：180ms 防抖合并连续输入，只保留最后一次求解。
    const timer = window.setTimeout(() => {
      setWorking("planning");
      const client = workerClientRef.current;
      if (!client) {
        setWorking(null);
        return;
      }
      client.plan({
        orientation,
        targetSize,
        resolution,
        origin,
        palette: fullSize && plateCandidate ? [plateCandidate] : palette,
        mapping,
        grid,
        solid,
        generationMode,
        enhanceAdaptiveSurfaces: generationMode === "adaptive" && smoothSurfaces,
        plateCandidate: generationMode === "adaptive" || fullSize ? plateCandidate : undefined,
        merge: effectiveMerge,
        maxSpan,
        levels,
        alphaThreshold: skipTransparent ? ALPHA_CUTOFF : -1,
      }, controller.signal).then((next) => {
        if (cancelled) return;
        setPlanned({ requestKey: planRequestKey, value: next });
        setPlanError(null);
      }).catch((error: unknown) => {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        if (!client.hasModel && workerClientRef.current === client) {
          workerClientRef.current = null;
          setModel(null);
        }
        setPlanned(null);
        setPlanError(error instanceof Error ? error.message : String(error));
      }).finally(() => {
        if (!cancelled && workerClientRef.current === client) setWorking(null);
      });
    }, SOLVE_DELAY_MS);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    open, model, upAxis, pitchTurns, yawTurns, mirror, targetSize.x, targetSize.y, targetSize.z, resolution,
    origin.x, origin.y, origin.z, paletteKey, mapping, solid, generationMode, plateCandidate, fullSize, effectiveMerge, maxSpan, levels, skipTransparent,
    grid.x, grid.y, grid.z, effectiveAutoBlock, smoothSurfaces,
    // `palette`, `origin` and `grid` have new identities every render; the
    // fields above are what actually changes the answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ]);

  const pickFiles = useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;
    const generation = loadGenerationRef.current + 1;
    // 中文：每次载入递增代次，丢弃过期的模型/worker 回调。
    loadGenerationRef.current = generation;
    workerClientRef.current?.terminate();
    workerClientRef.current = null;
    setModel(null);
    setPlanned(null);
    setPlanError(null);
    setWorking("loading");
    try {
      const loaded = await loadModelFiles(files);
      if (!openRef.current || generation !== loadGenerationRef.current) return;
      const client = new ModelVoxelWorkerClient();
      workerClientRef.current = client;
      await client.sendModel(loaded);
      if (!openRef.current || generation !== loadGenerationRef.current || workerClientRef.current !== client) {
        client.terminate();
        return;
      }
      setModel(summarizeModel(loaded));
      setUpAxis(loaded.upAxis);
      setPitchTurns(0);
      setYawTurns(0);
      setMirror(false);
      // A voxel model has a resolution that reproduces it block for block, and
      // one metre a voxel is then the size that makes each one an ordinary
      // placed block. A mesh has neither, so it gets the default statue.
      const fitted = Math.max(1, Math.min(MAX_RESOLUTION, loaded.nativeResolution ?? DEFAULT_RESOLUTION));
      const initialOrientation: ModelOrientation = { upAxis: loaded.upAxis, pitchTurns: 0, yawTurns: 0, mirror: false };
      const counts = orientedModelCounts(loaded.size, initialOrientation, fitted);
      const fittedHeight = fittedModelHeight(loaded.size, loaded.upAxis, fitted, fitted, origin, grid);
      const edge = fittedHeight / counts.z;
      setResolution(fitted);
      setTargetSize(constrainLockedModelSize(
        { x: counts.x * edge, y: counts.y * edge, z: counts.z * edge },
        generationMode,
        palette,
        counts,
        {
          x: Math.max(0.01, grid.x - origin.x),
          y: Math.max(0.01, grid.y - origin.y),
          z: Math.max(0.01, grid.z - origin.z),
        },
        worldAxisForSourceUp(initialOrientation),
      ));
      setLockAspect(true);
    } catch (error) {
      if (!openRef.current || generation !== loadGenerationRef.current) return;
      workerClientRef.current?.terminate();
      workerClientRef.current = null;
      setModel(null);
      setPlanned(null);
      setPlanError(error instanceof Error ? error.message : String(error));
    } finally {
      if (openRef.current && generation === loadGenerationRef.current) setWorking(null);
    }
  }, [grid, origin, generationMode, paletteKey]);

  const submit = useCallback(async (action: GeneratorAction): Promise<void> => {
    if (!plan || !model || working !== null) return;
    setWorking("building");
    try {
      // `planBatches` allocates its own arrays, so the plan survives the
      // transfer and the preview keeps drawing.
      await props.onSubmit({ batches: planBatches(plan), target, action });
    } finally {
      setWorking(null);
    }
  }, [model, plan, props, target, working]);

  if (!open) return null;

  const appendable = props.currentMap !== null && props.currentMapWritable;
  const mapLabel = props.currentMap?.name ?? "";
  /** What an append does to the open map's own file; see the image tool. */
  const appendNote = "把方块加进当前地图预览；写出时只导出新的 .data 副本，不覆盖项目或来源文件。";
  const canSubmit = plan !== null && plan.blocks > 0 && working === null && !props.busy
    && (target !== "append" || appendable);
  const heavy = plan !== null && plan.blocks > ACTOR_WARNING_THRESHOLD;
  const fileBusy = working === "loading" || working === "building" || props.busy;

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event) && working !== "building") onClose(); }}>
    <section className="tool-dialog" role="dialog" aria-modal="true" aria-label="模型转像素方块" onMouseDown={(event) => event.stopPropagation()}>
      <header className="dialog-header">
        <div>
          <h2>模型转像素方块</h2>
        </div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" disabled={working === "building"} onClick={onClose}><X size={18} /></button>
      </header>

      <div className="tool-dialog-body">
        <FileDropSurface
          className="tool-preview-pane"
          disabled={fileBusy}
          dropLabel="松开以导入模型"
          onFiles={(files) => { void pickFiles(files); }}
        >
          {model
            ? <VoxelPreview plan={plan} label="预计成品（拖动可旋转）" shaded={shaded} />
            : <button className="image-dropzone" type="button" disabled={fileBusy} onClick={() => fileInputRef.current?.click()}>
              <Boxes size={30} aria-hidden="true" />
              <strong>拖放或选择一个模型</strong>
              <span>支持模型 ZIP，或同时选择模型、材质、二进制缓冲与贴图；带贴图与顶点色的会自动取色。</span>
            </button>}

          <input
            ref={fileInputRef}
            className="visually-hidden"
            type="file"
            accept={MODEL_FILE_ACCEPT}
            multiple
            disabled={fileBusy}
            onChange={(event) => { void pickFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }}
          />

          {planError ? <p className="settings-error">{planError}</p> : null}
          {heavy ? <p className="dialog-notice">{plan?.blocks.toLocaleString()} 个方块，文件较大，游戏内加载与编辑都会变慢。可以提高「合并同色方块」的效果，或降低分辨率。</p> : null}
          {model && model.voxelCount === null && model.textures === 0 && !model.hasVertexColors
            ? <p className="dialog-notice">这个模型没有贴图也没有顶点色，颜色只能来自材质本身的色值。</p>
            : null}
          {model && model.missingResources.length > 0
            ? <p className="dialog-notice">缺少外部资源：{model.missingResources.slice(0, 4).join("、")}{model.missingResources.length > 4 ? ` 等 ${model.missingResources.length} 个` : ""}。请与模型一起选择，或放进同一个 ZIP。</p>
            : null}

          {plan ? <dl className="tool-stats">
            <div><dt>实际生成</dt><dd>{plan.generationMode === "adaptive" ? "自适应塑形" : plan.generationMode === "full-size" ? "全尺寸" : "经典体素"}</dd></div>
            <div><dt>方块数</dt><dd>{plan.stats.blocks.toLocaleString()}</dd></div>
            <div><dt>紧凑 / 轴对齐 / 完整变换</dt><dd>{plan.stats.compact.toLocaleString()} / {plan.stats.axisAligned.toLocaleString()} / {plan.stats.scaled.toLocaleString()}</dd></div>
            <div><dt>体素</dt><dd>{plan.stats.voxels.toLocaleString()}{plan.stats.interior ? `（内部 ${plan.stats.interior.toLocaleString()}）` : ""}</dd></div>
            <div><dt>单体素尺寸</dt><dd className="mono">{num(plan.cellSize?.x ?? plan.voxelSize ?? 0)} × {num(plan.cellSize?.y ?? plan.voxelSize ?? 0)} × {num(plan.cellSize?.z ?? plan.voxelSize ?? 0)} 格</dd></div>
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
        </FileDropSurface>

        <div className="tool-controls">
          <section className="settings-section">
            <h3>模型</h3>
            <div className="setting-row">
              <div className="setting-copy">
                <label htmlFor={`${fieldId}-file`}>来源</label>
                <small>{model
                  ? `${model.name}${model.voxelCount !== null ? `（${model.voxelCount.toLocaleString()} 体素）` : `（${model.triangleCount.toLocaleString()} 面${model.textures ? `，${model.textures} 张贴图` : ""}）`}`
                  : "尚未选择"}</small>
              </div>
              <div className="setting-control">
                <button id={`${fieldId}-file`} className="secondary-command" type="button" disabled={fileBusy} onClick={() => fileInputRef.current?.click()}><Upload size={14} />选择模型</button>
              </div>
            </div>
            <div className="setting-row setting-row--stacked">
              <div className="setting-copy">
                <span id={`${fieldId}-target-size`}>成品尺寸（格）</span>
                <small>{generationMode !== "full-size" && classicScaleConstraint === "unit"
                  ? `当前普通立方体每个体素固定为 1 格；尺寸由分辨率决定，上限 ${num(sizeLimits.x)} × ${num(sizeLimits.y)} × ${num(sizeLimits.z)}。`
                  : generationMode !== "full-size" && classicScaleConstraint === "integer"
                    ? `当前普通立方体支持整数缩放，尺寸会吸附到整数体素倍率；原生缩放与地图共同限制为 ${num(targetSizeLimits.x)} × ${num(targetSizeLimits.y)} × ${num(targetSizeLimits.z)}。`
                    : `旋转后的地图 X × Y × Z 占用尺寸；每轴上限 ${num(sizeLimits.x)} × ${num(sizeLimits.y)} × ${num(sizeLimits.z)}。`}</small>
              </div>
              <div className="setting-control model-size-control" aria-labelledby={`${fieldId}-target-size`}>
                {MODEL_SIZE_AXES.map((axis) => <label key={axis} className={`model-size-axis model-size-axis--${axis}`}>
                  <span>{axis.toUpperCase()}</span>
                  <input
                    className="setting-number"
                    type="number"
                    min={generationMode !== "full-size" && classicScaleConstraint !== "free" ? 1 : 0.01}
                    max={targetSizeLimits[axis]}
                    step={generationMode !== "full-size" && classicScaleConstraint !== "free" ? 1 : 0.01}
                    value={targetSize[axis]}
                    disabled={generationMode !== "full-size" && classicScaleConstraint === "unit"}
                    aria-label={`成品尺寸 ${axis.toUpperCase()}`}
                    onChange={(event) => setTargetSize((current) => {
                      const edited = editModelSizeAxis(current, axis, event.target.valueAsNumber, {
                        lockAspect: effectiveLockAspect,
                        aspect: orientedCounts,
                        minimum: 0.01,
                        maximum: targetSizeLimits,
                      });
                      return generationMode !== "full-size"
                        ? constrainLockedModelSize(edited, generationMode, palette, orientedCounts, sizeLimits, worldAxisForSourceUp(orientation))
                        : edited;
                    })}
                  />
                </label>)}
              </div>
            </div>
            <div className={`setting-row${fullSize ? "" : " is-disabled"}`}>
              <div className="setting-copy"><label htmlFor={`${fieldId}-aspect`}>锁定模型比例</label><small>{fullSize ? "关闭后可独立拉伸 X、Y、Z；只影响全尺寸模式的 mode 2 斜坡。" : "自适应塑形与经典体素需要等边体素，因此始终锁定。"}</small></div>
              <div className="setting-control">
                <input
                  id={`${fieldId}-aspect`}
                  className="setting-checkbox"
                  type="checkbox"
                  checked={effectiveLockAspect}
                  disabled={!fullSize}
                  onChange={(event) => {
                    const locked = event.target.checked;
                    setLockAspect(locked);
                    if (locked) setTargetSize((current) => lockModelSizeToCounts(current, orientedCounts, sizeLimits, worldAxisForSourceUp(orientation)));
                  }}
                />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy">
                <label htmlFor={`${fieldId}-res`}>分辨率（体素）</label>
                <small>沿模型原始上方向切分；当前网格 <span className="mono">{orientedCounts.x} × {orientedCounts.y} × {orientedCounts.z}</span>，单体素 <span className="mono">{num(displayedCellSize.x)} × {num(displayedCellSize.y)} × {num(displayedCellSize.z)}</span> 格。</small>
              </div>
              <div className="setting-control">
                <input id={`${fieldId}-res`} className="setting-number" type="number" min={1} max={MAX_RESOLUTION} step={1} value={resolution}
                  onChange={(event) => changeResolution(event.target.valueAsNumber)} />
                <button
                  className="secondary-command"
                  type="button"
                  title={unitVoxelFits ? "把每个体素精确设为一格" : "当前地图空间无法容纳每体素一格的成品"}
                  disabled={!unitVoxelFits}
                  onClick={() => setTargetSize(unitVoxelSize)}
                >每体素 1 格</button>
              </div>
            </div>
            {!unitVoxelFits ? <p className="settings-error" role="status">
              每体素 1 格需要成品尺寸 <span className="mono">{num(unitVoxelSize.x)} × {num(unitVoxelSize.y)} × {num(unitVoxelSize.z)}</span> 格；
              当前起点与地图只剩 <span className="mono">{num(sizeLimits.x)} × {num(sizeLimits.y)} × {num(sizeLimits.z)}</span> 格。
              请降低分辨率、调整起点或增大地图。
            </p> : null}
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-up`}>上方向</label><small>{UP_AXIS_LABELS[upAxis]}</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-up`} className="setting-select" value={upAxis} onChange={(event) => changeOrientation({ ...orientation, upAxis: event.target.value as UpAxis })}>
                  <option value="y">Y 轴向上</option>
                  <option value="z">Z 轴向上</option>
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-pitch`}>垂直旋转</label><small>绕模型左右轴按 90° 翻转，再应用水平旋转。</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-pitch`} className="setting-select" value={pitchTurns} onChange={(event) => changeOrientation({ ...orientation, pitchTurns: Number(event.target.value) })}>
                  {PITCH_LABELS.map((label, turns) => <option key={label} value={turns}>{label}</option>)}
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-yaw`}>水平旋转</label><small>只有 90° 的整数倍——它是对体素网格重新编号，不会让模型走样。</small></div>
              <div className="setting-control">
                <select id={`${fieldId}-yaw`} className="setting-select" value={yawTurns} onChange={(event) => changeOrientation({ ...orientation, yawTurns: Number(event.target.value) })}>
                  {YAW_LABELS.map((label, turns) => <option key={label} value={turns}>{label}</option>)}
                </select>
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-mirror`}>左右镜像</label><small>模型反了就勾上。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-mirror`} className="setting-checkbox" type="checkbox" checked={mirror} onChange={(event) => changeOrientation({ ...orientation, mirror: event.target.checked })} />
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
            <div className="setting-row setting-row--stacked">
              <div className="setting-copy">
                <span id={`${fieldId}-generation-mode`}>生成方法</span>
                <small>{generationMode === "adaptive"
                  ? plateCandidate
                    ? "先生成完整的轴对齐体素主体；普通方块与斜坡可共同参与选色，再由 Item 7 原子替换收益合格的规则斜面与安全平滑面。"
                    : "Item 7 塑形能力不可用，完整体素主体将按经典体素生成。"
                  : generationMode === "full-size"
                    ? plateCandidate
                      ? "先用旋转后的 Item 7 拟合收益合格的斜面；其余体素仍使用 Item 7，并按同色区域与最大跨度拉伸合并，支持非整格尺寸。"
                      : "物品表未确认 Item 7 为原生 mode 2，无法使用全尺寸模式。"
                    : "只按轴对齐体素生成，保留经典的阶梯轮廓。"}</small>
              </div>
              <div className="setting-control">
                <div className="setting-segmented" role="radiogroup" aria-labelledby={`${fieldId}-generation-mode`}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={generationMode === "adaptive"}
                    data-generation-mode="adaptive"
                    onClick={() => chooseGenerationMode("adaptive")}
                  >自适应塑形(待完善)</button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={generationMode === "voxel"}
                    data-generation-mode="voxel"
                    onClick={() => chooseGenerationMode("voxel")}
                  >经典体素</button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={generationMode === "full-size"}
                    aria-disabled={!plateCandidate}
                    disabled={!plateCandidate}
                    data-generation-mode="full-size"
                    onClick={() => chooseGenerationMode("full-size")}
                  >全尺寸模式</button>
                </div>
              </div>
            </div>
            <p className="settings-note">
              生成器同时校验真实几何与原生保存能力：固定立方体只生成单位整格；轴对齐立方体只使用整数缩放；斜坡既可拉伸覆盖体素，也可任意旋转参与表面塑形。
            </p>
            {generationMode === "adaptive" ? <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-smooth`}>平滑曲面塑形</label><small>允许法线连续且厚度安全的局部曲面参与候选；Item 7 的塑形资格独立于它是否也被选入普通方块或自动选色候选。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-smooth`} className="setting-checkbox" type="checkbox" checked={smoothSurfaces} onChange={(event) => setSmoothSurfaces(event.target.checked)} />
              </div>
            </div> : null}
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-merge`}>合并同色方块</label><small>{fullSize
                ? "全尺寸固定开启：斜面拟合后，其余同色 Item 7 按最大跨度拉伸合并。"
                : plan
                  ? `现在 ${plan.stats.voxels.toLocaleString()} 个体素合成了 ${plan.stats.blocks.toLocaleString()} 块；斜坡始终按最大跨度拉伸。`
                  : "开启后合并普通方块；斜坡始终按同色区域与最大跨度拉伸。"}</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-merge`} className="setting-checkbox" type="checkbox" checked={effectiveMerge} disabled={fullSize} onChange={(event) => setMerge(event.target.checked)} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-span`}>最大拉伸跨度</label><small>单块最多跨多少个体素，0 为不限；同时约束塑形板与同色体素合并。游戏自带编辑器最多拉伸 41 格，写文件没有这个限制。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-span`} className="setting-number" type="number" min={0} max={512} step={1} value={maxSpan}
                  disabled={!effectiveMerge && !hasPlateInPalette && !(generationMode === "adaptive" && Boolean(plateCandidate))}
                  onChange={(event) => setMaxSpan(Math.max(0, Math.min(512, Math.round(event.target.valueAsNumber) || 0)))} />
              </div>
            </div>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-levels`}>色阶</label><small>每通道压到几档再解算，0 为不压。档位越少越像素画，也越容易合并成大块。</small></div>
              <div className="setting-control">
                <input id={`${fieldId}-levels`} className="setting-number" type="number" min={0} max={64} step={1} value={levels}
                  onChange={(event) => {
                    const value = Math.max(0, Math.min(64, Math.round(event.target.valueAsNumber) || 0));
                    setLevels(value === 1 ? 0 : value);
                  }} />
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
            itemId={fullSize ? PLATE_ITEM_ID : effectiveBlockItemId}
            onItemId={setBlockItemId}
            fixedItem={fullSize ? {
              name: plateName,
              note: `全尺寸模式固定使用 ${plateName}：斜面可旋转拟合，其余同色体素按最大跨度拉伸。`,
            } : null}
            autoBlock={effectiveAutoBlock}
            onAutoBlock={changeAutoBlock}
            pool={ordinaryPool}
            onPool={changeAutoPool}
            mapping={mapping}
            onMapping={setMapping}
            unitName="体素"
            allowedItemIds={fullSize ? [PLATE_ITEM_ID] : ordinaryItemIds}
          >
            {fullSize
              ? <p className="settings-note">合格斜面先由 Item 7 原子旋转拟合；其余体素或合并体换算为它的真实枢轴与厚度，全程不混用普通方块。</p>
              : <p className="settings-note">这里只列出已验证枢轴和外形、能够完整覆盖体素的模型构件；斜坡可作为拉伸体素，也可在自适应模式中旋转塑形。</p>}
          </PaintBlockSection>

          <section className="settings-section">
            <h3>摆放</h3>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-ox`}>起点格坐标</label><small>模型脚下那一角所在格。X / Y 上限 {grid.x - 1}，Z（高度）上限 {grid.z - 1}。</small></div>
              <div className="setting-control setting-control--triple">
                <input id={`${fieldId}-ox`} className="setting-number" type="number" min={0} max={originMaximum.x} value={origin.x} aria-label="起点 X" onChange={(event) => setOrigin((o) => ({ ...o, x: clampGridCoordinate(event.target.valueAsNumber, originMaximum.x) }))} />
                <input className="setting-number" type="number" min={0} max={originMaximum.y} value={origin.y} aria-label="起点 Y" onChange={(event) => setOrigin((o) => ({ ...o, y: clampGridCoordinate(event.target.valueAsNumber, originMaximum.y) }))} />
                <input className="setting-number" type="number" min={0} max={originMaximum.z} value={origin.z} aria-label="起点 Z" onChange={(event) => setOrigin((o) => ({ ...o, z: clampGridCoordinate(event.target.valueAsNumber, originMaximum.z) }))} />
              </div>
            </div>
          </section>

          <section className="settings-section">
            <h3>输出</h3>
            <div className="setting-row">
              <div className="setting-copy"><label htmlFor={`${fieldId}-target`}>目标</label><small>{target === "append" ? appendNote : "生成一张只有这个模型的新地图。"}</small></div>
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
                  <select id={`${fieldId}-size`} className="setting-select" value={props.blankMapSize} onChange={(event) => props.onBlankMapSizeChange(Number(event.target.value))}>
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
        status={working === "loading" ? "正在读取模型..."
          : working === "planning" ? "正在体素化..."
            : working === "building" ? "正在写入 .data..."
              : plan ? `将写入 ${plan.stats.blocks.toLocaleString()} 块（紧凑 ${plan.stats.compact.toLocaleString()}，轴对齐 ${plan.stats.axisAligned.toLocaleString()}，完整变换 ${plan.stats.scaled.toLocaleString()}）`
                : "选择模型后即可预览"}
        disabled={!canSubmit}
        onRun={(action) => void submit(action)}
      />
    </section>
  </div>;
}
