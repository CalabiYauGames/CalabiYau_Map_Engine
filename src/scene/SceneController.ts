// 中文：Three.js 场景控制器——渲染、拾取与编辑覆盖层。
import {
  BoxGeometry,
  Clock,
  Color,
  EdgesGeometry,
  LineBasicMaterial,
  LineSegments,
  Box3,
  Matrix4,
  PerspectiveCamera,
  Quaternion,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
  type Texture,
} from "three";
import type { ActorRecord, Bounds, EnvironmentPostProcess, EnvironmentSkyPreset, ViewerMetrics } from "../api/contracts";
import { readActorHeader, readActorRecord } from "../data/ActorRecordReader";
import type { AssetLookup } from "../api/loadAssetMap";
import type { EnvironmentLibrary } from "../api/loadEnvironmentLibrary";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { MeshLibrary } from "../api/loadMeshLibrary";
import type { TextureLibrary } from "../api/loadTextureLibrary";
import type { LoadedScene } from "../data/loadScene";
import { gridForMapSize, type MapGrid } from "../data/mapGrid";
import type { BrushDimension, PlaneAxis } from "../editor/brush";
import {
  boxBounds,
  boxesEqual,
  cellBox,
  cellCentre,
  cellFromHit,
  cellsEqual,
  clipBox,
  withinGrid,
  type Cell,
  type CellBox,
} from "../editor/cells";
import {
  Stroke,
  PlaneDrag,
  CELL_DIRECTION,
  regionGestureArmed,
  regionReleaseAction,
  twoPointRegionBox,
  type EditCommit,
  type EditDrag,
  type EditDragMode,
} from "../editor/drag";
import { LIVE_NUDGE_COMMANDS, MOVE_COMMANDS, matchedMoveDelta } from "../editor/moveCommands";
import {
  AXIS_ON_SCREEN,
  FaceDrag,
  axisParameterOf,
  defaultFace,
  faceAnchor,
  facesEqual,
  moveBox,
  resizeFace,
  type RegionFace,
} from "../editor/region";
import {
  DEFAULT_SNAP,
  GizmoDrag,
  handlesEqual,
  type GizmoHandle,
  type GizmoSnap,
  type TransformMode,
} from "../editor/gizmo";
import type { OverlayArtifact } from "../editor/overlay";
import { actorFromRecord, mode3ScaleResult, scaleTransformAbout, scenePlacement, type EditorActor, type EditorTransform, type TransformCapabilities } from "../editor/actors";
import { sceneToUeLocation, swapScaleAxes } from "../editor/transform";
import type { EditorLink } from "../editor/links";
import {
  revisionVectorsEqual,
  type RenderDelta,
  type RevisionVector,
} from "../editor/editDelta";
import { partScaleResolver } from "./actors/partScale";
import { DEFAULT_SETTINGS, type ViewerSettings } from "../state/settingsStore";
import { shortcutMatches, useShortcutStore, type ShortcutCommandId } from "../state/shortcutStore";
import { useVirtualInputStore, virtualBoostActive, virtualModifierLatches } from "../state/virtualInputStore";
import { decodeActors } from "../workers/decodeActors";
import type { DecodeResult } from "../workers/sceneDecoder.types";
import { ActorBatch, DEPTH_PREPASS_LAYER, SHADOW_CASTER_LAYER } from "./actors/ActorBatch";
import { EditableActorOverlay } from "./actors/EditableActorOverlay";
import { FreeActorBVH } from "./actors/FreeActorBVH";
import { advanceActorTime, clearSceneDepth, setSceneDepth } from "./actors/ActorMaterial";
import { FreeCameraController } from "./camera/FreeCameraController";
import { PrimaryTouchArbiter, type PrimaryPointerInput } from "./camera/touchPrimary";
import { boundsToBox, fitClipPlanes, homeCameraPose, type CameraPose } from "./camera/frameBounds";
import { createRenderer } from "./createRenderer";
import { EditGizmos, orderedLinkSegments, type HoverTone, type PairLinkSegment } from "./edit/EditGizmos";
import type { RoundBrushOutline, SceneAxis } from "./edit/roundBrushGeometry";
import { ghostVisible } from "./edit/ghostVisibility";
import { createEnvironment, createProbeEnvironment, measureProbeRadiance, type ProbeRadiance, type RadianceProbe } from "./environment";
import { EnvironmentLayer } from "./EnvironmentLayer";
import {
  gpuAccelerationAvailable,
  gpuReportFromContext,
  type GpuPreference,
  type GpuReport,
} from "./gpuSupport";
import { AxesLayer } from "./helpers/AxesLayer";
import { GridLayer } from "./helpers/GridLayer";
import { skyAmbientColor, skyAmbientTint, SceneLighting } from "./lighting";
import { NavMeshLayer } from "./navmesh/NavMeshLayer";
import { ScenePost } from "./postprocess";
import { RenderInvalidation } from "./renderInvalidation";
import { SceneDepth } from "./SceneDepth";
import { SunShadow } from "./shadows/SunShadow";
import { setReflectionsEnabled } from "./reflectionRange";
import { AmbientOcclusion } from "./ssao/AmbientOcclusion";
import { VoxelScene } from "./voxels/VoxelScene";
import { VoxelRenderRegistry } from "./voxels/voxelRenderRegistry";
import { viewportKeyboardBlocked } from "../ui/keyboardGuards";
import type { VirtualCameraHost } from "../ui/virtual/virtualControlTypes";
import {
  buildPlaneSceneNormal,
  nearestBuildPlaneHit,
  normalizeBuildPlaneValue,
  type BuildPlaneAxis,
} from "../editor/buildPlane";

/** How solid the placement preview is drawn. */
const GHOST_OPACITY = 0.55;

const SELECTION_MIN_EXTENT = 0.02;
const SELECTION_INFLATE = 1.03;
const SELECTION_MIN_FOCUS_RADIUS = 0.25;

/**
 * Anisotropy while running without acceleration.
 *
 * How sharp the ground and wall maps stay at grazing angles is a quality
 * setting -- see `ViewerSettings.anisotropy` -- but a software rasteriser pays
 * for every one of those samples out of the frame budget, so the compatibility
 * path ignores the preference and drops back to plain trilinear.
 */
const COMPATIBILITY_ANISOTROPY = 1;

/**
 * Pixel ratio ceiling while running without acceleration.
 *
 * The cost of a fragment is what changes when the CPU is drawing, and a 2x
 * ratio is four times the fragments. The preference's own cap is ignored
 * rather than clamped so that turning acceleration back on restores it.
 */
const COMPATIBILITY_PIXEL_RATIO = 1;

/** Maximum cadence for rebuilding cached passes while voxel pages stream in. */
const VOXEL_AUX_PASS_REFRESH_INTERVAL_MS = 250;
const VOXEL_AUX_PASS_SETTLE_QUIET_MS = 125;

/**
 * When a lift stops being draggable along its own axis on screen.
 *
 * Past this the axis is pointing close enough at the eye that its projection is
 * a point, and which way the pointer should move to push the corner along it
 * has no honest answer -- so the vertical convention takes over instead. Shared
 * with `axisParameterOf`, which gives up on exactly the same geometry.
 */
/** The shortest a projected cell may be before the gearing is nonsense. */
const MIN_LIFT_PIXELS = 6;

/** A change nobody held a key for: the wheel, and anything else automatic. */
const NO_MODIFIERS: EditModifiers = { shift: false, ctrl: false, alt: false, repeat: false };

/**
 * How far the right button may travel and still count as a click.
 *
 * The right button turns the camera for as long as it is held, so a menu can
 * only have the presses that never turned anything. A few pixels of slop is
 * what a hand gives a click on the way down and up.
 */
const MENU_SLOP_PIXELS = 4;
/** A held right button belongs to camera control even when the pointer stays still. */
const MENU_CLICK_LIMIT_MS = 500;
/** A touch can wobble this far and remain a tap while a second contact is still possible. */
const TOUCH_ACTION_SLOP_PIXELS = 6;
/**
 * How much faster the 虚拟 look pad turns than the same pixels of mouse drag.
 *
 * The pad is a small fixed square -- about 132 CSS px across -- so a thumb that
 * crosses it end to end has far fewer pixels to spend than a mouse that can
 * keep going. Above one the whole square is worth a useful part of a turn;
 * raise it much further and a single flick overshoots.
 */
export const VIRTUAL_PAD_LOOK_GAIN = 1.6;

/** Convert a scene-space face normal to the grid axis its brush plane pins. */
function brushPlaneAxis(normal: { x: number; y: number; z: number }): 0 | 1 | 2 {
  const x = Math.abs(normal.x);
  const y = Math.abs(normal.y);
  const z = Math.abs(normal.z);
  if (x >= y && x >= z) return 0;
  // Scene Y is grid height (axis 2); scene Z is the second horizontal axis.
  return y >= z ? 2 : 1;
}


/**
 * A finished transformer drag, in the scene's own axes and units.
 *
 * Scene-space rather than the file's, because that is what the pointer produced
 * and this is the renderer talking. `editor/actors.ts` is the bilingual layer
 * that turns these into Unreal's centimetres and degrees, and the app calls it
 * on the way into the model.
 */
export type TransformChange =
  /** Scene metres. */
  | { kind: "translate"; delta: [number, number, number] }
  /** A scene axis and an angle in radians. */
  | { kind: "rotate"; axis: [number, number, number]; angle: number }
  /** A factor per scene axis. */
  | { kind: "scale"; factor: [number, number, number] };

export interface SceneControllerCallbacks {
  onMetrics(metrics: ViewerMetrics): void;
  onSelection(actor: ActorRecord | null): void;
  /**
   * View mode only: the editor id the read-only picker landed on, or null.
   *
   * Unlike `onSelection`, which can only describe a record of the loaded
   * file, this names any drawn actor -- a newly placed one or a Prefab member
   * too -- so the caller can resolve its Object or Prefab owner.
   */
  onViewPick?(id: number | null): void;
  onContextState(state: "lost" | "restored"): void;
  /** The adapter behind the main viewport's live WebGL context. */
  onGpuChanged?(report: GpuReport, accelerated: boolean): void;
  /** Edit mode only: what the pointer is over, once per frame at most. */
  onEditHover?(hit: EditHit | null): void;
  /** Edit mode only: a left click, or a stroke that reached a new target. */
  onEditPick?(hit: EditHit, modifiers: EditModifiers): void;
  /** Edit mode only: how far a box or a move has been dragged, for the readout. */
  onEditDrag?(drag: EditDrag | null): void;
  /** Edit mode only: a drag that finished, to be applied in one go. */
  onEditCommit?(drag: EditCommit, modifiers: EditModifiers): void;
  /** A right click that never became a camera turn. */
  onEditMenu?(point: { x: number; y: number }): void;
  /** Edit mode only: a transformer handle let go of, to be applied in one go. */
  onTransformCommit?(change: TransformChange): void;
}

/** Where a pointer landed, in the terms the editor's tools act in. */
export interface EditHit {
  /** The actor under the pointer: a source record index, or an overlay id. */
  id: number | null;
  /** The cell a placement would fill -- against the hit face, or on the plane. */
  cell: Cell;
  /** The cell the hit actor itself occupies; equal to `cell` over empty space. */
  hitCell: Cell;
  /** Whether the ray struck geometry rather than falling through to the plane. */
  onSurface: boolean;
  /** The grid axis pinned by the surface, so a brush expands in the other two. */
  planeAxis: 0 | 1 | 2;
}

export interface EditModifiers {
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  /** True when this came from a drag rather than the initial press. */
  repeat: boolean;
}

/**
 * How screen motion stands in for movement along an axis that points at the eye.
 *
 * A gearing rather than a plane to cast against: the axis a lift runs along is
 * very often the one pointing at the eye -- it is the axis of the layer being
 * looked at, and a picture is looked at square on -- and a ray cast at a plane
 * containing that axis meets it at infinity.
 */
interface LiftGear {
  /** Where the pointer was when the axis drag began. */
  fromX: number;
  fromY: number;
  /** The lift at that moment, so the first pixel of movement changes nothing. */
  base: number;
  /** Cells per pixel, as a screen vector: `cells = x * dx + y * dy`. */
  x: number;
  y: number;
}

/**
 * The drag in progress, and what letting go will do with it.
 *
 * A stroke acts as it goes and has nothing left to do on release. The other
 * three do nothing at all until then -- which is what makes a box one fill and
 * a move one entry in the undo stack, rather than one of each per frame.
 *
 * `region` and `move` hand their geometry to a `PlaneDrag`: the pointer can
 * only ever name a cell that something is *at* -- a surface, or the build plane
 * -- so a corner read off the scene cannot be put beside a thing, only on it,
 * and a drag needs corners beside things to box an irregular one in at all.
 * `face` is the other half of the story: once the box is standing there, one of
 * its faces is taken hold of and pushed along its own axis, which is how the
 * third dimension is given without a mode to switch into.
 */
type Gesture =
  | { kind: "stroke"; stroke: Stroke; modifiers: EditModifiers }
  | {
    kind: "region";
    /** The two corners, the layer they are read on, and the lift off it. */
    drag: PlaneDrag;
    /** What the press was over, for a press that turns out not to be a drag. */
    hit: EditHit | null;
    /** Freeze the first point's cell convention across the two-click flow. */
    target: "cell" | "hitCell";
    /** Set once a crossed surface has taken the layer over, for the readout. */
    replanted: boolean;
    modifiers: EditModifiers;
    moved: boolean;
    /** Keyboard movement kept apart from the raw pointer so later frames retain it. */
    keyboardOffset: Cell;
  }
  | {
    kind: "face";
    /** The box and the grabbed face as they stood at the press. */
    drag: FaceDrag;
    /** Where the pointer has pushed them to. */
    pointerBox: CellBox;
    /** Where pointer geometry plus the retained keyboard offset is displayed. */
    box: CellBox;
    face: RegionFace;
    /**
     * Set when the axis is pointing at the eye, where the honest reading has
     * no answer and the pointer's own movement has to stand in for one.
     */
    gear: LiftGear | null;
    modifiers: EditModifiers;
    /** Whole-box arrow-key translation layered over the pointer-driven face. */
    keyboardOffset: Cell;
  }
  | {
    kind: "move";
    hit: EditHit;
    drag: PlaneDrag;
    /** The delta last published, so a frame that changes nothing costs nothing. */
    delta: Cell;
    modifiers: EditModifiers;
    /** Added after every raw pointer delta and retained across later pointer moves. */
    keyboardOffset: Cell;
  }
  | {
    /**
     * A transformer handle being dragged.
     *
     * The odd one out in one respect: it is the only gesture whose geometry is
     * fixed at the press and never re-read from the scene. An arrow is a line
     * in the world, and where the pointer is along that line is the whole
     * answer -- there is no layer to adopt, no cell to name, and nothing the
     * blocks it is moving can do to change where the line runs.
     */
    kind: "transform";
    drag: GizmoDrag;
    modifiers: EditModifiers;
  };

/** The cancellable first half of a two-click region selection. */
interface PointRegion {
  anchor: Cell;
  point: Cell;
  box: CellBox;
  /** The face to arm when the second point turns this preview into a box. */
  axis: 0 | 1 | 2 | null;
  /** Place uses the adjacent cell; other tools use the occupied one. */
  target: "cell" | "hitCell";
  /** Whole-box arrow-key translation retained while the pointer names point two. */
  keyboardOffset: Cell;
}

function primaryPointerInput(event: PointerEvent): PrimaryPointerInput {
  return {
    pointerId: event.pointerId,
    clientX: event.clientX,
    clientY: event.clientY,
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
  };
}

interface SelectionPreviewEntry {
  box: Box3;
  /** Mode-3 starting scale in scene axes; null means ordinary floating scale. */
  integerScaleBasis: [number, number, number] | null;
  /** Cached mesh bounds for axes that cannot be previewed by multiplication. */
  zeroScale: { transform: EditorTransform; parts: Box3[]; previewBox: Box3 } | null;
}

type BrushOutline =
  | { kind: "boxes"; boxes: Box3[] }
  | { kind: "round"; outline: RoundBrushOutline };

interface RendererRequest {
  gpuAcceleration: boolean;
  gpuPreference: GpuPreference;
  antialias: boolean;
}

interface ConfiguredRenderer {
  renderer: WebGLRenderer;
  accelerated: boolean;
  report: GpuReport;
}

const NO_IDS: ReadonlySet<number> = new Set();

function sameIdSet(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  if (left.size !== right.size) return false;
  for (const id of left) {
    if (!right.has(id)) return false;
  }
  return true;
}

function rendererRequest(settings: ViewerSettings): RendererRequest {
  if (!settings.gpuAcceleration) {
    return { gpuAcceleration: false, gpuPreference: "low-power", antialias: false };
  }
  return {
    gpuAcceleration: true,
    gpuPreference: settings.gpuPreference,
    antialias: settings.antialiasing > 0,
  };
}

function sameRendererRequest(left: RendererRequest, right: RendererRequest): boolean {
  return left.gpuAcceleration === right.gpuAcceleration
    && left.gpuPreference === right.gpuPreference
    && left.antialias === right.antialias;
}

function discardRenderer(renderer: WebGLRenderer): void {
  renderer.dispose();
  renderer.forceContextLoss();
}

function configuredRenderer(request: RendererRequest): ConfiguredRenderer {
  let accelerated = request.gpuAcceleration && gpuAccelerationAvailable(request.gpuPreference);
  let antialiased = accelerated && request.antialias;
  let preference: GpuPreference = accelerated ? request.gpuPreference : "low-power";
  let renderer = createRenderer(accelerated, antialiased, preference);
  let report = gpuReportFromContext(renderer.getContext());

  // A probe is only a prediction. If the live context itself resolves to a
  // software rasteriser, rebuild immediately with compatibility quality so a
  // masked or context-specific adapter choice cannot enable the expensive path.
  if (accelerated && report.status !== "hardware") {
    discardRenderer(renderer);
    accelerated = false;
    antialiased = false;
    preference = "low-power";
    renderer = createRenderer(false, false, preference);
    report = gpuReportFromContext(renderer.getContext());
  }
  return { renderer, accelerated, report };
}

/** What an MCP caller can ask a captured frame to look like. */
export interface CaptureViewOptions {
  width?: number;
  height?: number;
  format?: "jpeg" | "png";
  quality?: number;
}

/** One captured frame, base64-encoded so it can cross the MCP bridge as JSON. */
export interface CapturedView {
  data_url: string;
  mime_type: string;
  width: number;
  height: number;
}

function captureFailure(message: string): Error {
  return Object.assign(new Error(message), { code: "CAPTURE_FAILED" });
}

// 中文：视口主控制器：持有渲染器/相机/各图层，并编排每帧命令。
export class SceneController implements VirtualCameraHost {
  private renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(58, 1, 0.01, 2500);
  private readonly cameraTarget = new Vector3();
  private readonly cameraTargetPosition = new Vector3();
  private cameraTargetSet = false;
  private post: ScenePost;
  /** The opaque scene's depth, for the surfaces that fade against it. */
  private readonly depth = new SceneDepth();
  /** The sun's cascades, and the screen-space occlusion that reads the same depth. */
  private readonly shadows = new SunShadow();
  private readonly occlusion = new AmbientOcclusion();
  /** Revision stamps for reusable offscreen passes. */
  private readonly invalidation = new RenderInvalidation();
  private readonly cachedViewMatrix = new Matrix4();
  private readonly cachedProjectionMatrix = new Matrix4();
  private cameraSnapshotReady = false;
  /** The radiance map every lit surface reflects; rebuilt with the renderer. */
  private environment: Texture | null = null;
  private readonly lighting = new SceneLighting();
  /** The game's own sky and ground, drawn behind and beneath the map. */
  private readonly preview: EnvironmentLayer;
  /** Kept so a renderer swap can re-apply filtering to the preview's maps too. */
  private environmentLibrary: EnvironmentLibrary | null = null;
  private readonly actors: ActorBatch;
  private readonly navmesh: NavMeshLayer;
  private readonly grid: GridLayer;
  private readonly axes: AxesLayer;
  private controls: FreeCameraController;
  private readonly selection: LineSegments;
  private readonly raycaster = new Raycaster();
  private readonly pointer = new Vector2();
  private readonly clock = new Clock();
  private readonly resizeObserver: ResizeObserver;
  private actorBuffer: ArrayBuffer | null = null;
  private sceneBounds: Bounds | null = null;
  /** The footprint Home faces, independent of whichever actors fill it. */
  private homeGrid = gridForMapSize(2);
  private selectedIndex: number | null = null;
  private frameOnLoad = DEFAULT_SETTINGS.frameOnLoad;
  /** Whether the live context was created for the GPU or for the fallback. */
  private accelerated: boolean;
  /** Context-creation inputs, kept apart from what the browser actually gave us. */
  private rendererRequest: RendererRequest;
  /** How sharp the baked maps are kept at grazing angles; see `applyAnisotropy`. */
  private anisotropy = DEFAULT_SETTINGS.anisotropy;
  /** Whether the effects are allowed the depth prepass they fade against. */
  private softParticles = DEFAULT_SETTINGS.softParticles;
  /** Whether the frame is drawn the way the game draws it; see `applySkyLighting`. */
  private gameRendering = DEFAULT_SETTINGS.gameRendering;
  /** The atlas the sun's cascades are rendered at; zero switches them off. */
  private shadowResolution = DEFAULT_SETTINGS.shadowResolution;
  private ambientOcclusion = DEFAULT_SETTINGS.ambientOcclusion;
  private bloom = DEFAULT_SETTINGS.bloom;
  private actorsVisible = true;
  private navmeshVisible = false;
  /** Remembered so every rebuilt overlay starts out drawing glass the way the toolbar says. */
  private zeroScaleGlassVisible = false;
  /** Standalone Prefab editing keeps the shared renderer but hides map layers. */
  private prefabStageActive = false;
  /** Kept so a renderer swap can re-apply filtering to the same textures. */
  private textures: TextureLibrary | null = null;
  private animationFrame = 0;
  private disposed = false;
  private contextLost = false;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private lastMetricsAt = 0;
  private frames = 0;
  private shadowPassDraws = 0;
  private depthPassDraws = 0;
  private aoPassDraws = 0;
  private voxelAuxPassRefreshes = 0;
  private immediateEditGeometryRefreshes = 0;
  private readonly scratchMatrix = new Matrix4();
  private readonly selectionMatrix = new Matrix4();
  private readonly selectionBounds = new Box3();
  private readonly scratchBox = new Box3();
  private readonly scratchCenter = new Vector3();
  /** Reused while turning links into line endpoints; see `setEditLinks`. */
  private readonly linkScratch = new Vector3();
  private readonly scratchExtent = new Vector3();
  private readonly scratchSize = new Vector2();
  /* ---- edit mode ---------------------------------------------------------- */
  /** Edited and newly placed actors, updated by RenderDelta. */
  private overlay: EditableActorOverlay | null = null;
  /** Strict unit cubes rendered as greedy chunk meshes instead of instances. */
  private voxels: VoxelScene | null = null;
  private voxelSession = 0;
  /** A visible voxel commit not yet published to the cached render passes. */
  private voxelAuxPassDirty = false;
  private lastVoxelAuxPassRefreshAt = Number.NEGATIVE_INFINITY;
  private lastVoxelCommitAt = Number.NEGATIVE_INFINITY;
  private voxelEditJobActive = false;
  /** Broadphase for every ordinary source/overlay actor left outside the voxel grid. */
  private readonly freeActors = new FreeActorBVH();
  /** The same actors narrowed to physical parts, for placement rays only. */
  private readonly freePlacementSurfaces = new FreeActorBVH();
  private sourceFreeActorIds = new Set<number>();
  private sourceGlassActors: EditorActor[] = [];
  /** The actors the place tool is about to write. */
  private readonly ghost: ActorBatch;
  private ghostArtifact: OverlayArtifact | null = null;
  private airWallPreview: EditableActorOverlay | null = null;
  private airWallPreviewActorIds: number[] = [];
  /** Number of leading kit actors that stay drawn without a valid hover cell. */
  private ghostPersistentCount = 0;
  /** A locked stroke validates its own target instead of the live scene hover. */
  private ghostTargetValid: boolean | null = null;
  private readonly gizmos: EditGizmos;
  private editing = false;
  private mapGrid: MapGrid | null = null;
  private readonly buildPlaneValues: Record<BuildPlaneAxis, number> = { 0: 0, 2: 0 };
  private hoverTone: HoverTone = "add";
  /** Delta continuity accepted by the incremental overlay. */
  private overlaySession: number | null = null;
  private overlayRevisions: RevisionVector = { actors: 0, selection: 0, links: 0, header: 0 };
  /** Stored Actor IDs are used to keep pair-link styling stable. */
  private overlayActorIds = new Map<number, number>();
  /**
   * Editor ids the 临时显示开关 has taken off screen.
   *
   * A view filter laid over the model's own state: these ids are drawn as if
   * absent -- no source instance, no overlay instance, no voxel, no pick
   * target -- while the model, the file and the undo history keep them.
   */
  private temporaryHidden: ReadonlySet<number> = new Set();
  /**
   * Where each temporarily hidden actor stood when it went off screen.
   *
   * Hiding keeps the selection, and a selection outline around nothing
   * would say nothing is selected; this is what the outline draws instead.
   */
  private hiddenBounds = new Map<number, Box3>();
  /** The libraries `load` was given, so the overlay can be rebuilt from them. */
  private assets: AssetLookup | null = null;
  private library: MeshLibrary | null = null;
  private catalog: ItemLookup | null = null;
  private categories: Map<number, string> | null = null;
  /** `[ItemID, M]` for the blocks that keep part of their own colour under dye. */
  /**
   * The compiled map's per-actor parameters, by record index.
   *
   * Sparse, and only the ones past the dye: the manifest carries them because a
   * `UGCA/3` record has no room, and the batch needs them because 防御塔's ring
   * is drawn at the size its own `TurretAttackRange` says.
   */
  private customParams: Map<number, number[]> = new Map();
  /** The newest pointer position, resolved once per frame rather than per event. */
  private pendingPointer: { x: number; y: number } | null = null;
  private lastHover: EditHit | null = null;
  /** The pointer and the camera the last hover was resolved from; see `updateHover`. */
  private hoverPointerX = Number.NaN;
  private hoverPointerY = Number.NaN;
  private readonly hoverView = new Matrix4();
  private readonly hoverProjection = new Matrix4();
  /** What a drag means right now; the app owns the policy, this obeys it. */
  private dragMode: EditDragMode = "stroke";
  private gesture: Gesture | null = null;
  /** Kept outside `gesture` so the camera remains usable between the two clicks. */
  private pointRegion: PointRegion | null = null;
  /** The pointer a gesture captured, so a drag ends wherever it ends. */
  private pointerId: number | null = null;
  /** Holds a first touch inside tap slop while a possible second contact is still reversible. */
  private readonly touchPrimary = new PrimaryTouchArbiter(TOUCH_ACTION_SLOP_PIXELS);
  /** The selection, as a set, so a press can tell whether it landed on one. */
  private selectedIds = new Set<number>();
  /** Actor anchor cells, used to stop a live move at the same map edge as commit. */
  private selectionCells: Cell[] = [];
  /** Original boxes plus each actor's persistence constraint for scale preview. */
  private selectionPreviewEntries: SelectionPreviewEntry[] = [];
  /** The box currently outlined, since the hover outline stands down for one. */
  private regionOutline: CellBox | null = null;
  /** Exact cell boxes or a fixed-cost round outline for a map-scale brush. */
  private brushOutline: BrushOutline | null = null;
  /** A locked placement stroke validates its own centre, not the live hover. */
  private brushTargetValid: boolean | null = null;
  /** The standing region box, which outlives the drag that drew it. */
  private regionBox: CellBox | null = null;
  /** Which of its faces the wheel and Page Up are driving. */
  private regionFace: RegionFace | null = null;
  /** The handle under the pointer, which outranks every tool. */
  private hoveredFace: RegionFace | null = null;
  /** Where the transformer stands, in scene metres, or null when it is down. */
  private transformOrigin: [number, number, number] | null = null;
  private transformMode: TransformMode = "translate";
  private transformSnap: GizmoSnap = { ...DEFAULT_SNAP };
  /** Whether snapping is on at all; Ctrl turns it off for the drag in hand. */
  private transformSnapping = true;
  /** Persistence steps that Ctrl cannot suspend. */
  private transformForcedSnap: Partial<GizmoSnap> = {};
  /** The transformer handle under the pointer, which outranks even a face. */
  private hoveredHandle: GizmoHandle | null = null;
  /** Whether the pointer is inside the box at all; the wheel is gated on it. */
  private overRegion = false;
  /** Where the right button went down, and whether it ever became a turn. */
  private menuPress: { x: number; y: number; at: number; moved: boolean } | null = null;
  /** Whether Ctrl is down, which pins a drag to the layer it already has. */
  private pointerLocked = false;
  /**
   * The touch contact the 区域 latch claimed, standing in for a middle drag.
   *
   * `second-point` means a corner was already waiting when this finger left tap
   * slop, so the finger is previewing the far corner and the box is finished
   * where it lifts rather than where it started.
   */
  private touchRegion: { pointerId: number; mode: "press" | "second-point" } | null = null;
  /** Virtual travel held by the overlay, re-applied to every new controller. */
  private virtualMoveX = 0;
  private virtualMoveZ = 0;
  private virtualVertical = 0;
  private virtualBoost = false;
  private virtualStickActive = false;
  /** Drops a waiting corner when the overlay's 区域 latch goes off. */
  private readonly unsubscribeVirtualInput: () => void;
  /** The cursor last written to the canvas, so it is not set every frame. */
  private cursorName = "";
  private readonly liftForward = new Vector3();
  /** Current horizontal editor movement heading, reused for every key press. */
  private readonly moveForward = new Vector3();
  private readonly liftFrom = new Vector3();
  private readonly liftTo = new Vector3();
  private readonly scratchNormal = new Vector3();
  /** The surface normal of the newest hover, which is what locks a stroke. */
  private readonly hitNormal = new Vector3(0, 1, 0);
  private readonly scratchPoint = new Vector3();
  private readonly scratchQuaternion = new Quaternion();
  private readonly hoverBox = new Box3();
  private readonly onTouchCameraStart = (): boolean => {
    if (this.gesture || this.pointerId !== null || !this.touchPrimary.claimCamera()) return false;
    this.pendingPointer = null;
    this.menuPress = null;
    // The camera consumes both contacts' remaining events, so this claim is the
    // only notice the region latch gets that its finger is gone.
    this.touchRegion = null;
    this.releasePointer();
    return true;
  };
  private readonly onPointerDown = (event: PointerEvent) => {
    // Region selection is a middle-button gesture, independent of the armed
    // tool. A drag commits on release; a click fixes one corner for the next
    // middle click, without holding the camera or the pointer captive between
    // the two points.
    if (event.button === 1) {
      if (!this.editing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (this.voxelEditJobActive) return;
      if (!regionGestureArmed(this.dragMode, event.button)) return;
      if (this.gesture || this.pointerId !== null || this.controls.isDragging || !this.mapGrid) return;
      this.beginRegionPress(this.latchedPointerInput(event), true);
      return;
    }
    // A phone has no middle button, so the overlay's 区域 latch lends the same
    // gesture to a finger. Routed through the arbiter, which keeps a second
    // contact's two-finger camera gesture winning inside tap slop, and placed
    // ahead of the waiting-corner swallow below, which exists to protect that
    // corner from the *tools* rather than from the region gesture itself.
    if (event.pointerType === "touch" && event.button === 0 && this.touchRegionArmed()) {
      event.preventDefault();
      if (!this.touchPrimary.begin(this.latchedPointerInput(event))) return;
      this.touchRegion = { pointerId: event.pointerId, mode: "press" };
      this.renderer.domElement.setPointerCapture?.(event.pointerId);
      return;
    }
    // While one corner is waiting, a primary click must not quietly edit the
    // map underneath its live preview. Right-drag remains free for the camera.
    if (this.pointRegion && event.button === 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (this.gesture && event.button !== 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.pointerType === "touch" && event.button === 0) {
      event.preventDefault();
      if (this.gesture || this.pointerId !== null || this.controls.isDragging) return;
      if (!this.touchPrimary.begin(this.latchedPointerInput(event))) return;
      this.renderer.domElement.setPointerCapture?.(event.pointerId);
      return;
    }
    if (event.button !== 0) {
      // The right button belongs to the camera, which turns the view for as
      // long as it is held. Where it went down is remembered so the way up can
      // tell a turn from a click, and only a click has a menu to open.
      if (event.button === 2) this.menuPress = !this.gesture && !this.pointRegion
        ? { x: event.clientX, y: event.clientY, at: performance.now(), moved: false }
        : null;
      return;
    }
    this.beginPrimary(this.latchedPointerInput(event));
  };

  /**
   * A press's modifiers, with whatever the overlay is latching folded in.
   *
   * Both latches default to off and only the touch overlay ever sets one, so a
   * mouse press reads exactly the modifiers its event carried.
   */
  // 中文：读取按下时的修饰键，并叠加虚拟 Shift/Ctrl 锁存。
  private latchedPointerInput(event: PointerEvent): PrimaryPointerInput {
    const latches = virtualModifierLatches();
    const input = primaryPointerInput(event);
    return {
      ...input,
      shiftKey: input.shiftKey || latches.shift,
      ctrlKey: input.ctrlKey || latches.ctrl,
    };
  }

  /** Whether a layer lock is in force for this move: the key, or the 虚拟 Ctrl latch. */
  private ctrlPressed(event: { ctrlKey: boolean; metaKey: boolean }): boolean {
    return event.ctrlKey || event.metaKey || virtualModifierLatches().ctrl;
  }

  /** Whether a finger may start the region gesture the 区域 latch lends it. */
  // 中文：触摸区域模式是否可用（与中键的守卫条件一致）。
  private touchRegionArmed(): boolean {
    if (!useVirtualInputStore.getState().regionMode) return false;
    if (!this.editing || this.voxelEditJobActive || !this.mapGrid) return false;
    if (!regionGestureArmed(this.dragMode, 1)) return false;
    return !this.gesture && this.pointerId === null && !this.controls.isDragging;
  }

  /**
   * The body of one region press, whatever pointed at it.
   *
   * Extracted from the middle-button branch so a finger under the 区域 latch
   * runs the identical path; `capturePointer` is false only where the press is
   * resolved after the browser has already ended implicit capture.
   */
  // 中文：区域手势按下的公共实现（中键与触摸区域模式共用）。
  private beginRegionPress(input: PrimaryPointerInput, capturePointer: boolean): void {
    this.pendingPointer = { x: input.clientX, y: input.clientY };
    this.pointerLocked = input.ctrlKey || input.metaKey;
    // The temporary region owns this press even when it starts over a handle.
    // Clear the old hover now so neither its highlight nor its grab cursor
    // survives until the next pointer move.
    this.hoveredHandle = null;
    this.hoveredFace = null;
    this.overRegion = false;
    this.gizmos.setTransformHighlight(null, null);
    this.refreshRegionBox();
    this.setCursor("cell");
    const hit = this.resolveHover(true);
    const modifiers: EditModifiers = {
      shift: input.shiftKey,
      ctrl: input.ctrlKey || input.metaKey,
      alt: input.altKey,
      repeat: false,
    };
    // The second click names a real 3D cell of its own. It is deliberately
    // not projected back onto the first point's drag plane: two clicked
    // corners should be able to describe height as well as width and depth.
    if (this.pointRegion) {
      if (hit) this.finishPointRegion(hit, modifiers);
      else this.showHover(hit);
      return;
    }
    if (capturePointer) this.renderer.domElement.setPointerCapture?.(input.pointerId);
    this.pointerId = input.pointerId;
    this.gesture = this.beginRegion(hit, modifiers);
    this.showRegion();
    this.showHover(hit);
  }

  /** Begin the existing primary action once a touch has proved it is not a two-finger camera gesture. */
  private beginPrimary(input: PrimaryPointerInput, capturePointer = true): void {
    if (!this.editing) {
      this.pick(input);
      return;
    }
    this.pendingPointer = { x: input.clientX, y: input.clientY };
    this.pointerLocked = input.ctrlKey || input.metaKey;
    const hit = this.resolveHover();
    const modifiers: EditModifiers = {
      shift: input.shiftKey,
      ctrl: input.ctrlKey || input.metaKey,
      alt: input.altKey,
      repeat: false,
    };
    // A transformer handle outranks everything, including a region face. It is
    // the smallest target on screen and the one deliberately aimed at, so a
    // press that found one can only mean it.
    if (this.hoveredHandle && this.transformOrigin) {
      if (capturePointer) this.renderer.domElement.setPointerCapture?.(input.pointerId);
      this.pointerId = input.pointerId;
      // The camera's forward, for the handles whose plane has to face the eye.
      this.camera.getWorldDirection(this.scratchNormal);
      const drag = new GizmoDrag(
        this.hoveredHandle,
        this.transformMode,
        new Vector3(...this.transformOrigin),
        this.raycaster.ray.clone(),
        this.scratchNormal.clone(),
      );
      if (!drag.valid) {
        this.releasePointer();
        return;
      }
      this.gesture = { kind: "transform", drag, modifiers };
      this.gizmos.setTransformHighlight(this.hoveredHandle, this.hoveredHandle);
      return;
    }
    // A handle outranks every tool. It belongs to a box that is already on
    // screen and was put there deliberately, so a press on one can only mean
    // "push this face" -- there is nothing else it could plausibly be.
    if (this.hoveredFace && this.regionBox) {
      if (capturePointer) this.renderer.domElement.setPointerCapture?.(input.pointerId);
      this.pointerId = input.pointerId;
      this.gesture = this.beginFace(this.regionBox, this.hoveredFace, input.clientX, input.clientY, modifiers);
      this.refreshRegionBox();
      this.callbacks.onEditDrag?.({
        kind: "face",
        box: this.gesture.box,
        face: this.gesture.face,
      });
      return;
    }
    // Only a middle drag can begin a region. A left-button tool needs a real
    // target, so a miss ends here even when Shift is held.
    if (!hit) return;
    // Captured, so that a drag ends when the button does rather than when the
    // pointer happens to be over the canvas: a box dragged out past the edge of
    // the viewport is an ordinary thing to do, and without this it would either
    // never be applied or still be armed on the way back in.
    if (capturePointer) this.renderer.domElement.setPointerCapture?.(input.pointerId);
    this.pointerId = input.pointerId;

    if (this.dragMode === "single") {
      if (hit) this.callbacks.onEditPick?.(hit, modifiers);
      return;
    }
    if (this.dragMode === "select") {
      // Pressing on something already selected takes hold of the whole
      // selection rather than replacing it -- otherwise dragging a group
      // somewhere else would throw the group away on the way there. If the
      // press turns out not to be a drag, the release picks after all.
      if (hit && hit.id !== null && this.selectedIds.has(hit.id) && !modifiers.shift && !modifiers.ctrl) {
        const gesture: Extract<Gesture, { kind: "move" }> = {
          kind: "move",
          hit,
          drag: this.beginDrag(hit),
          delta: [0, 0, 0],
          modifiers,
          keyboardOffset: [0, 0, 0],
        };
        this.gesture = gesture;
        this.callbacks.onEditDrag?.({ kind: "move", delta: [...gesture.delta] });
        return;
      }
      if (hit) this.callbacks.onEditPick?.(hit, modifiers);
      return;
    }
    if (!hit) return;
    const anchor = this.targetCell(hit);
    const stroke = new Stroke(anchor, this.hitNormal, input.clientX, input.clientY);
    this.gesture = { kind: "stroke", stroke, modifiers: { ...modifiers, repeat: true } };
    // Announced before the first edit rather than after, so that everything the
    // stroke does lands inside the one undo step the app opens for it.
    this.callbacks.onEditDrag?.({ kind: "stroke", cell: [...anchor], planeAxis: stroke.axis });
    this.callbacks.onEditPick?.(hit, modifiers);
  }
  private readonly onPointerMove = (event: PointerEvent) => {
    if (this.pointerId !== null && event.pointerId !== this.pointerId) return;
    if (event.pointerType === "touch") {
      const touchMove = this.touchPrimary.move(event.pointerId, event.clientX, event.clientY);
      if (touchMove !== "ignored") {
        const current = { x: event.clientX, y: event.clientY };
        this.pendingPointer = current;
        this.pointerLocked = this.ctrlPressed(event);
        if (touchMove === "pending") return;
        // Viewer mode has nothing to drag, so beside the virtual controls a
        // finger that leaves tap slop turns the view instead; the camera keeps
        // the contact from here on, and a tap still picks because it never
        // reaches this path. Without the overlay the old pick-on-drag stays.
        if (!this.editing && useVirtualInputStore.getState().overlayMounted) {
          this.touchPrimary.cancel(event.pointerId);
          this.pendingPointer = null;
          this.controls.beginTouchLook(event.pointerId, event.clientX, event.clientY);
          return;
        }
        if (this.touchRegion?.pointerId === event.pointerId) {
          // A corner already waiting means this finger is naming the far one:
          // `advancePointRegion` follows `pendingPointer` every frame, and the
          // box is finished where the finger lifts.
          if (this.pointRegion) {
            this.touchRegion.mode = "second-point";
            return;
          }
          this.pendingPointer = { x: touchMove.input.clientX, y: touchMove.input.clientY };
          this.beginRegionPress(touchMove.input, true);
          this.pendingPointer = current;
          return;
        }
        // Resolve the press at the contact's actual starting point, then hand
        // the newest position to the once-per-frame gesture advance.
        this.pendingPointer = { x: touchMove.input.clientX, y: touchMove.input.clientY };
        this.beginPrimary(touchMove.input);
        this.pendingPointer = current;
        return;
      }
    }
    this.pendingPointer = { x: event.clientX, y: event.clientY };
    if (this.menuPress) {
      this.menuPress.moved ||= Math.abs(event.clientX - this.menuPress.x) > MENU_SLOP_PIXELS
        || Math.abs(event.clientY - this.menuPress.y) > MENU_SLOP_PIXELS;
    }
    // Read live rather than off the press: it is a hold, not a chord. The
    // adoption it suppresses can only happen on a move, so the flag is always
    // as fresh as the decision that reads it.
    this.pointerLocked = this.ctrlPressed(event);
  };
  /**
   * The wheel, while the pointer is on the region box.
   *
   * Everywhere else it is the camera's travel speed, and that is not a binding
   * worth taking away -- it is used constantly while flying, and a wheel that
   * silently resized something instead would be a nasty surprise. Over the box
   * it can only mean the box, so it pushes the armed face one layer per notch,
   * outwards for up. Registered before the camera's own listener (see
   * `attachCanvas`), which is what lets it take the event away.
   */
  private readonly onWheel = (event: WheelEvent) => {
    if (!this.editing || this.gesture || this.pointRegion || !this.regionBox || !this.regionFace) return;
    if (!this.hoveredFace && !this.overRegion) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const face = this.hoveredFace ?? this.regionFace;
    // Outwards for a wheel forwards, whichever end of the axis the face is:
    // "away from the middle of the box" is the only reading of bigger that
    // does not depend on which side happens to be armed.
    const step = (event.deltaY < 0 ? 1 : -1) * (face.side === 1 ? 1 : -1);
    this.applyRegionFace(resizeFace(this.regionBox, face, step, this.mapGrid));
  };
  private readonly onPointerUp = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      const touchEnd = this.touchPrimary.end(event.pointerId);
      const region = this.touchRegion?.pointerId === event.pointerId ? this.touchRegion : null;
      if (region && touchEnd !== "ignored") this.touchRegion = null;
      if (touchEnd !== "ignored" && touchEnd.kind === "tap") {
        this.pendingPointer = { x: touchEnd.input.clientX, y: touchEnd.input.clientY };
        // Pointerup has already ended implicit capture; the tap is committed
        // synchronously here and needs no new capture that the browser rejects.
        if (region) this.beginRegionPress(touchEnd.input, false);
        else this.beginPrimary(touchEnd.input, false);
        this.pendingPointer = { x: event.clientX, y: event.clientY };
      } else if (region?.mode === "second-point" && this.pointRegion && touchEnd !== "ignored") {
        // Only while the corner is still waiting: 取消 may have taken it down
        // mid-drag, and a press with no corner would open a fresh one.
        // The finger drove the far corner; where it lifts is the corner.
        this.beginRegionPress(this.latchedPointerInput(event), false);
      }
    }
    // Pointer Events reports mouse release only when the last held button goes
    // up. Once a gesture owns this pointer, that release ends it regardless of
    // which button happened to be the last one in a multi-button chord.
    if (this.gesture) {
      if (this.pointerId !== null && event.pointerId !== this.pointerId) return;
      this.releasePointer();
      const gesture = this.gesture;
      this.gesture = null;
      // Adopted before the visuals are refreshed, so the box does not flash back
      // to where it was for the frame it takes the app to echo this.
      if (gesture.kind === "face") {
        this.regionBox = gesture.box;
        this.regionFace = gesture.face;
      }
      this.clearDragVisuals();
      this.commitGesture(gesture);
      return;
    }
    // A right click that never turned the camera is the menu's. Judged here
    // rather than off `contextmenu`, which fires for a turn as readily as for a
    // click and is taken away over the canvas anyway.
    if (event.button === 2) {
      const press = this.menuPress;
      this.menuPress = null;
      if (!press || this.gesture) return;
      const travelled = press.moved
        || Math.abs(event.clientX - press.x) > MENU_SLOP_PIXELS
        || Math.abs(event.clientY - press.y) > MENU_SLOP_PIXELS;
      const held = performance.now() - press.at > MENU_CLICK_LIMIT_MS;
      if (!travelled && !held) this.callbacks.onEditMenu?.({ x: event.clientX, y: event.clientY });
      return;
    }
    if (event.button !== 0) return;
    if (this.pointerId !== null && event.pointerId !== this.pointerId) return;
    this.releasePointer();
  };

  /** Finish the one transaction a press owns, after its live visuals are down. */
  private commitGesture(gesture: Gesture): void {
    if (gesture.kind === "stroke") return;
    if (gesture.kind === "transform") {
      const change = this.transformChangeOf(gesture.drag);
      // A press on a handle that never moved is not an operation: it should
      // cost no undo step, and it must not be reported as a no-op edit either.
      if (change) this.callbacks.onTransformCommit?.(change);
      return;
    }
    if (gesture.kind === "face") {
      // Committed even when nothing moved: a click on a handle is how a face is
      // armed for the wheel and for Page Up.
      this.callbacks.onEditCommit?.({ kind: "face", box: gesture.box, face: gesture.face }, gesture.modifiers);
      return;
    }
    if (gesture.kind === "move") {
      // A press that never left its own cell was a plain click after all, and
      // on a block that is already selected that means "just this one".
      if (gesture.delta.every((axis) => axis === 0)) this.callbacks.onEditPick?.(gesture.hit, gesture.modifiers);
      else this.callbacks.onEditCommit?.({ kind: "move", delta: [...gesture.delta] }, gesture.modifiers);
      return;
    }
    const box = this.regionOf(gesture);
    const release = regionReleaseAction(gesture.moved, box !== null);
    if (release === "discard" || !box) return;
    if (release === "await-second-point") {
      this.beginPointRegion(gesture, box);
      return;
    }
    const face = this.adoptRegion(box, gesture.drag.axis);
    this.callbacks.onEditCommit?.({ kind: "region", box, face }, gesture.modifiers);
  }
  private readonly onPointerCancel = (event: PointerEvent) => this.handlePointerCancel(event);

  /** Cancellation is deliberately a preview teardown, never a release commit. */
  private handlePointerCancel(event: PointerEvent): void {
    this.menuPress = null;
    if (this.touchRegion?.pointerId === event.pointerId) this.touchRegion = null;
    if (this.touchPrimary.cancel(event.pointerId)) {
      this.pendingPointer = null;
    }
    if (this.pointerId !== null && event.pointerId !== this.pointerId) return;
    this.releasePointer();
    if (!this.gesture) return;
    this.gesture = null;
    this.clearDragVisuals();
  }
  private readonly onPointerLeave = () => {
    // A captured drag still raises this as the pointer crosses the canvas edge,
    // and a gesture that is under way is not over until the button says so.
    if (this.gesture) return;
    if (this.menuPress) this.menuPress.moved = true;
    this.pendingPointer = null;
    if (!this.editing || this.lastHover === null) return;
    this.lastHover = null;
    this.gizmos.setHover(null, this.hoverTone);
    this.gizmos.setBrush([], this.hoverTone);
    this.ghost.showRecordPrefix(ghostVisible(this.ghostTargetValid ?? false, this.ghostPersistentCount));
    this.callbacks.onEditHover?.(null);
  };
  private readonly onKeyDown = (event: KeyboardEvent) => this.handleKeyDown(event);

  /** Kept as a method so key routing can be tested without constructing WebGL. */
  private handleKeyDown(event: KeyboardEvent): void {
    if (viewportKeyboardBlocked(event.target)) return;
    const bindings = useShortcutStore.getState().bindings;
    this.handleViewportCommand(
      (command) => shortcutMatches(event, command, bindings),
      () => event.preventDefault(),
    );
  }

  /**
   * Run one viewport command for the touch overlay, with no key behind it.
   *
   * Shares `handleViewportCommand` with the keyboard so the two can never drift
   * apart; the keyboard entry point keeps its own blocked-viewport guard, which
   * is about a focused text field and therefore means nothing to a finger on a
   * button the overlay only draws over the canvas.
   */
  // 中文：虚拟按键调用视口命令，与键盘共用同一处理逻辑。
  // Every command routed here steps once per call, the live nudge included, so
  // an auto-repeated button needs nothing more than being called again.
  runViewportCommand(command: ShortcutCommandId): void {
    this.handleViewportCommand((candidate) => candidate === command, () => {});
  }

  /** The viewport's own share of the command vocabulary. */
  private handleViewportCommand(
    matches: (command: ShortcutCommandId) => boolean,
    preventDefault: () => void,
  ): void {
    // Arrow keys offset the still-uncommitted preview. They never touch the
    // model here: release remains the single commit, and native key repeat is
    // therefore many preview steps inside one undo entry.
    const nudge = this.editorMoveDelta(matches, LIVE_NUDGE_COMMANDS);
    const nudgeable = this.pointRegion !== null
      || this.gesture?.kind === "region"
      || this.gesture?.kind === "face"
      || this.gesture?.kind === "move";
    if (nudge && nudgeable) {
      preventDefault();
      this.nudgeLivePreview(nudge);
      return;
    }
    // While a box or a move is being dragged, these raise and lower its far
    // corner; the app leaves them alone for as long as a drag is in progress,
    // so there is no question of both happening at once.
    const lift = matches("editor-move-up") ? 1
      : matches("editor-move-down") ? -1 : 0;
    if (this.gesture && this.gesture.kind !== "stroke" && lift !== 0) {
      preventDefault();
      this.liftGesture(lift);
      return;
    }
    // Deliberately not exclusive, as they have never been: a binding shared
    // between 复位 and 聚焦 runs both, in this order.
    if (matches("home")) {
      preventDefault();
      this.home();
    }
    if (matches("viewer-focus") && this.selectedIndex !== null) {
      preventDefault();
      this.focusSelection();
    }
  }
  private readonly onContextLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
    cancelAnimationFrame(this.animationFrame);
    this.callbacks.onContextState("lost");
  };
  private readonly onContextRestored = () => {
    this.contextLost = false;
    this.invalidation.contextChanged();
    this.callbacks.onContextState("restored");
    this.callbacks.onGpuChanged?.(gpuReportFromContext(this.renderer.getContext()), this.accelerated);
    this.clock.start();
    this.animate();
  };

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: SceneControllerCallbacks,
    settings: ViewerSettings = DEFAULT_SETTINGS,
  ) {
    this.rendererRequest = rendererRequest(settings);
    const configured = configuredRenderer(this.rendererRequest);
    this.accelerated = configured.accelerated;
    this.renderer = configured.renderer;
    this.attachCanvas();
    this.callbacks.onGpuChanged?.(configured.report, configured.accelerated);
    const home = homeCameraPose(this.homeGrid);
    this.camera.position.set(...home.position);
    this.camera.lookAt(...home.target);
    this.scene.add(...this.lighting.lights);
    this.post = new ScenePost(this.renderer, this.scene, this.camera);
    // Before the radiance map: with no preset chosen it draws nothing, but it
    // owns the dome that map may have to be generated from.
    this.preview = new EnvironmentLayer(this.scene);
    this.applyEnvironment();
    this.actors = new ActorBatch(this.scene);
    this.ghost = new ActorBatch(this.scene);
    this.airWallPreview = new EditableActorOverlay(this.scene, {
      assets: null,
      library: null,
      textures: null,
      catalog: null,
    });
    this.gizmos = new EditGizmos(this.scene);
    this.navmesh = new NavMeshLayer(this.scene);
    this.grid = new GridLayer(this.scene);
    this.axes = new AxesLayer(this.scene);
    this.controls = new FreeCameraController(this.camera, this.renderer.domElement, {
      onTouchGestureStart: this.onTouchCameraStart,
    });
    // The 加速 latch is store state, read here rather than pushed by the
    // overlay, so this controller -- however late it is built -- starts boosted
    // exactly when the latch says so.
    this.virtualBoost = virtualBoostActive(useVirtualInputStore.getState());
    this.applyVirtualCameraState();
    // A waiting corner belongs to the 区域 latch that opened it, so turning the
    // latch off takes it down rather than leaving a preview no finger can
    // finish. Every latch is off on desktop, so this never fires there.
    this.unsubscribeVirtualInput = useVirtualInputStore.subscribe((state, previous) => {
      const boost = virtualBoostActive(state);
      if (boost !== this.virtualBoost) this.setVirtualBoost(boost);
      if (!previous.regionMode || state.regionMode) return;
      // A finger the latch already owns is let go of, not handed back: left
      // pending in the arbiter, its lift would run the armed tool instead.
      const owned = this.touchRegion;
      this.touchRegion = null;
      if (owned) {
        if (this.touchPrimary.cancel(owned.pointerId)) this.pendingPointer = null;
        if (this.pointerId === owned.pointerId) {
          this.releasePointer();
          if (this.gesture?.kind === "region") {
            this.gesture = null;
            this.clearDragVisuals();
          }
        }
      }
      this.cancelPointRegion();
    });
    // A centred unit cube, positioned and sized per selection from the picked
    // asset's own bounds. Assets stopped being uniform boxes once real geometry
    // arrived, so a fixed outline no longer matches what is on screen.
    this.selection = new LineSegments(
      new EdgesGeometry(new BoxGeometry(1, 1, 1)),
      new LineBasicMaterial({ color: 0xffd166, depthTest: false }),
    );
    this.selection.visible = false;
    this.selection.renderOrder = 1000;
    this.scene.add(this.selection);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    window.addEventListener("keydown", this.onKeyDown);
    // Applied before the first frame so a stored clear colour or pixel ratio is
    // never briefly wrong on screen.
    this.applySettings(settings);
    this.resize();
    this.animate();
  }

  /** Put the current canvas in the page and subscribe to what it emits. */
  private attachCanvas(): void {
    const canvas = this.renderer.domElement;
    canvas.className = "scene-canvas";
    this.container.append(canvas);
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerCancel);
    canvas.addEventListener("pointerleave", this.onPointerLeave);
    // Before the camera controller is built, and that ordering is load-bearing:
    // it puts its own wheel listener on this same canvas, and listeners run in
    // the order they were added, so this one gets first refusal on the event.
    canvas.addEventListener("wheel", this.onWheel, { passive: false });
    canvas.addEventListener("webglcontextlost", this.onContextLost, false);
    canvas.addEventListener("webglcontextrestored", this.onContextRestored, false);
  }

  private detachCanvas(): void {
    const canvas = this.renderer.domElement;
    canvas.removeEventListener("pointerdown", this.onPointerDown);
    canvas.removeEventListener("pointermove", this.onPointerMove);
    canvas.removeEventListener("pointerup", this.onPointerUp);
    canvas.removeEventListener("pointercancel", this.onPointerCancel);
    canvas.removeEventListener("pointerleave", this.onPointerLeave);
    canvas.removeEventListener("wheel", this.onWheel);
    canvas.removeEventListener("webglcontextlost", this.onContextLost);
    canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
    canvas.remove();
  }

  /**
   * Swap in a context created for the other adapter, or for the other
   * antialiasing.
   *
   * `powerPreference` and `antialias` are fixed when a context is created, so
   * neither preference can be applied to a live renderer -- and the obvious
   * alternative, reloading the page, would throw away the compiled map and the
   * directory permissions with it. What is rebuilt is only what is bound to the
   * canvas: the renderer, the post chain and the pointer controls. The scene
   * graph, the batches and the textures are untouched, and three re-uploads
   * them to the new context on the first frame from the copies it already holds.
   */
  private rebuildRenderer(request: RendererRequest): void {
    cancelAnimationFrame(this.animationFrame);
    // Pointer capture belongs to the old canvas. End its gesture while that
    // canvas still exists so the app can close a grouped brush transaction.
    this.abortGesture();
    this.post.dispose();
    // The depth target and its texture belong to the context being dropped;
    // `updateDepthPass` builds the replacement against the new one.
    this.depth.setEnabled(false);
    clearSceneDepth();
    this.controls.dispose();
    // Before the context is dropped, and deliberately: `forceContextLoss` fires
    // `webglcontextlost` on the canvas it is losing, and the handler still
    // attached would report the deliberate swap to the user as a crash.
    this.detachCanvas();
    const previous = this.renderer;
    // Hands the old context's buffers back now rather than at the next
    // collection; a page is allowed only a handful of live contexts.
    discardRenderer(previous);

    this.rendererRequest = request;
    const configured = configuredRenderer(request);
    this.accelerated = configured.accelerated;
    this.renderer = configured.renderer;
    this.attachCanvas();
    this.callbacks.onGpuChanged?.(configured.report, configured.accelerated);
    this.post = new ScenePost(this.renderer, this.scene, this.camera);
    // A radiance map belongs to the context that produced it, so the old one
    // dies with the old renderer.
    this.applyEnvironment();
    this.controls = new FreeCameraController(this.camera, this.renderer.domElement, {
      onTouchGestureStart: this.onTouchCameraStart,
    });
    // The overlay pushes a held stick once and then says nothing until the
    // thumb moves, so the replacement controller has to be told where it is.
    this.applyVirtualCameraState();
    // The ceiling on anisotropy belongs to the renderer, so it is re-read here.
    if (this.textures) this.applyAnisotropy(this.textures);
    if (this.environmentLibrary) this.sharpen(this.environmentLibrary.byPath);
    // Whatever the old context's state was, the new one is live.
    this.contextLost = false;
    this.invalidation.contextChanged();
    // Force `resize` to redo the work the new renderer has not been told about.
    this.viewportWidth = 0;
    this.viewportHeight = 0;
    this.clock.start();
  }

  /**
   * Supply the lightweight editable layer when no compiled map has been loaded.
   *
   * A standalone Prefab uses only this overlay. Missing libraries are accepted
   * by `EditableActorOverlay` and degrade per item to the existing marker box,
   * so opening a package never needs a synthetic map or a second renderer.
   */
  ensurePrefabStageOverlay(
    assets: AssetLookup | null = null,
    library: MeshLibrary | null = null,
    textures: TextureLibrary | null = null,
    catalog: ItemLookup | null = null,
  ): void {
    if (this.overlay) return;
    this.assets = assets;
    this.library = library;
    this.textures = textures;
    this.catalog = catalog;
    this.categories = catalog ? new Map([...catalog.byId].map(([id, item]) => [id, item.category])) : null;
    this.overlay = new EditableActorOverlay(this.scene, {
      assets,
      library,
      textures,
      catalog,
    });
    this.overlay.setZeroScaleGlassVisible(this.zeroScaleGlassVisible);
    this.overlay.setVisible(this.actorsVisible);
    this.overlaySession = null;
    this.overlayRevisions = { actors: 0, selection: 0, links: 0, header: 0 };
    this.overlayActorIds.clear();
    if (textures) this.applyAnisotropy(textures);
    this.setGhost(null);
    this.invalidation.invalidateGeometry();
  }

  // 中文：加载地图与资源，构建各图层并重置相机/选择状态。
  load(
    loaded: LoadedScene,
    decoded: DecodeResult,
    assets: AssetLookup | null = null,
    library: MeshLibrary | null = null,
    textures: TextureLibrary | null = null,
    catalog: ItemLookup | null = null,
    /**
     * Leave the camera where it is, whatever 载入后使用默认视角 says.
     *
     * For a reload of the map already on screen -- what a save does, to rebase
     * the edit session on the file that now exists. That is not a load anyone
     * asked for, and framing the whole map every time a save landed would move
     * the builder off whatever corner they are working in.
     */
    keepCamera = false,
  ): void {
    this.actorBuffer = loaded.actors;
    this.sceneBounds = loaded.manifest.bounds.scene;
    this.homeGrid = gridForMapSize(loaded.manifest.mapSize);
    this.textures = textures;
    this.airWallPreview?.dispose();
    this.airWallPreview = new EditableActorOverlay(this.scene, { assets, library, textures, catalog });
    this.airWallPreviewActorIds = [];
    this.airWallPreview.setVisible(this.actorsVisible);
    // Kept whole rather than only consumed: the overlay and the placement ghost
    // are rebuilt from the same libraries every time an edit lands, and asking
    // the app to pass them back on each call would put four arguments on the
    // hot path of a click.
    this.assets = assets;
    this.library = library;
    this.catalog = catalog;
    this.customParams = new Map((loaded.manifest.customParams ?? []).map((entry) => [entry.index, entry.values]));
    this.categories = catalog ? new Map([...catalog.byId].map(([id, item]) => [id, item.category])) : null;
    const sourceGlassRecords = new Set<number>();
    this.sourceGlassActors = [];
    const actorCount = readActorHeader(loaded.actors).count;
    for (let recordIndex = 0; recordIndex < actorCount; recordIndex += 1) {
      const record = readActorRecord(loaded.actors, recordIndex);
      if (record.itemId !== 63 || record.transformMode !== 3 || record.scale.filter((value) => value === 0).length !== 2) continue;
      sourceGlassRecords.add(recordIndex);
      this.sourceGlassActors.push(actorFromRecord(record, this.customParams.get(recordIndex)));
    }
    this.overlay?.dispose();
    this.voxels?.dispose();
    this.voxels = null;
    this.resetVoxelAuxPassState();
    this.overlay = new EditableActorOverlay(this.scene, {
      assets,
      library,
      textures,
      catalog,
    });
    this.overlay.setZeroScaleGlassVisible(this.zeroScaleGlassVisible);
    for (const actor of this.sourceGlassActors) this.overlay.upsert(actor);
    this.overlay.setVisible(this.actorsVisible);
    this.overlaySession = null;
    this.overlayRevisions = { actors: 0, selection: 0, links: 0, header: 0 };
    this.overlayActorIds.clear();
    if (textures) this.applyAnisotropy(textures);
    // An asset with no baked geometry falls back to a marker box, so a missing
    // or partial library degrades per asset instead of failing. The catalog is
    // optional too and only colours those markers by what kind of item they are.
    this.actors.build(
      decoded.chunks,
      assets?.partsByItemId ?? null,
      library?.geometryByAssetKey ?? new Map(),
      textures?.byPath ?? new Map(),
      this.categories,
      partScaleResolver(catalog?.byId ?? null, (record) => this.customParams.get(record)),
      sourceGlassRecords,
    );
    this.actors.setVisible(this.actorsVisible && !this.prefabStageActive);
    this.sourceFreeActorIds = new Set(decoded.chunks.flatMap((chunk) =>
      Array.from(chunk.recordIndexes)));
    this.rebuildFreeActorIndexes(this.sourceFreeActorIds);
    if (decoded.voxelBatches?.length) {
      const voxelRegistry = new VoxelRenderRegistry({ assets, library, textures, catalog });
      this.voxels = new VoxelScene(
        this.scene,
        this.homeGrid,
        voxelRegistry,
        decoded.voxelBatches,
        {
          session: ++this.voxelSession,
          materialFactory: voxelRegistry.createMaterial,
          onError: (error) => console.error("Voxel meshing failed", error),
        },
      );
      this.voxels.setVisible(this.actorsVisible && !this.prefabStageActive);
    }
    this.setGhost(null);
    this.resetHoverAfterSceneReplacement();
    if (loaded.navmesh) this.navmesh.load(loaded.navmesh);
    else this.navmesh.dispose();
    this.navmesh.setVisible(this.navmeshVisible && !this.prefabStageActive);
    this.invalidation.invalidateGeometry();
    this.updateDepthPass();
    this.clearSelection();
    if (this.frameOnLoad && !keepCamera) this.home();
  }

  /**
   * Bring the depth prepass up or down to match what the map actually needs.
   *
   * Two things want it now and they want it for different reasons. Fourteen of
   * the map's parts declare a depth fade, and those pay for it only on a map
   * that has one; the ambient occlusion reads the same buffer and wants it
   * whenever it is switched on. Both are gated on acceleration for the reason
   * bloom is -- a second pass over the whole map is not something a software
   * rasteriser can find the time for.
   */
  private updateDepthPass(): void {
    const depthWasActive = this.depth.active;
    const depthWasWidth = depthWasActive ? this.depth.resolution.x : 0;
    const depthWasHeight = depthWasActive ? this.depth.resolution.y : 0;
    const occlusionWasActive = this.occlusion.active;
    const occluding = this.ambientOcclusion && this.gamePost !== null;
    const fading = this.softParticles && (
      (!this.prefabStageActive && this.actors.needsSceneDepth)
      || (this.overlay?.needsSceneDepth ?? false)
    );
    this.depth.setEnabled(this.accelerated && (fading || occluding));
    this.occlusion.setEnabled(this.accelerated && occluding);
    // Sized unconditionally: the target is allocated by the first `setSize`
    // after it is enabled, and `setSize` is a no-op while it is not, so gating
    // this on `active` would leave the pass permanently unbuilt.
    this.renderer.getDrawingBufferSize(this.scratchSize);
    this.depth.setSize(this.scratchSize.x, this.scratchSize.y);
    const depthResolution = this.depth.resolution;
    this.occlusion.setSize(depthResolution.x, depthResolution.y);
    const depthTargetChanged = depthWasActive !== this.depth.active
      || (this.depth.active && (depthWasWidth !== depthResolution.x || depthWasHeight !== depthResolution.y));
    if (depthTargetChanged) this.invalidation.invalidatePass("depth");
    if (
      occlusionWasActive !== this.occlusion.active
      || (this.occlusion.active && depthTargetChanged)
    ) this.invalidation.invalidatePass("ao");
    if (!this.depth.active) clearSceneDepth();
  }

  /**
   * Draw the solid geometry's depth, then whatever reads it.
   *
   * The camera is narrowed to the prepass layer, which only the solid actor
   * batches and the ground are on, and put back before anything else can
   * observe it. The occlusion follows immediately, because it wants the same
   * camera and the buffer that was just filled.
   */
  private drawSceneDepth(): void {
    if (!this.depth.active) return;
    const renderDepth = this.invalidation.shouldRender("depth");
    if (renderDepth) {
      const layers = this.camera.layers.mask;
      this.camera.layers.set(DEPTH_PREPASS_LAYER);
      try {
        this.depth.render(this.renderer, this.scene, this.camera);
        this.depthPassDraws += 1;
      } finally {
        this.camera.layers.mask = layers;
      }
    }
    const texture = this.depth.texture;
    if (!texture) return;
    setSceneDepth(texture, this.depth.viewport.x, this.depth.viewport.y, this.camera.near, this.camera.far);
    if (renderDepth) this.invalidation.markRendered("depth");
    if (!this.occlusion.active || !this.invalidation.shouldRender("ao")) return;
    this.occlusion.render(this.renderer, texture, this.camera, this.depth.viewport);
    this.aoPassDraws += 1;
    this.invalidation.markRendered("ao");
  }

  /**
   * Fit the sun's cascades to where the camera is now, and draw them.
   *
   * Before the scene and before the depth prepass, because both of those draw
   * with the shadow already applied. The map's own bounds go in with it: a
   * cascade has to contain everything that could cast into it, which reaches
   * back towards the sun as far as the map is tall.
   */
  private drawSunShadows(): void {
    if (!this.shadows.active || !this.invalidation.shouldRender("shadow")) return;
    this.shadows.update(this.camera, this.lighting.sunTravel, this.shadowCasterBounds());
    this.shadows.render(this.renderer, this.scene, SHADOW_CASTER_LAYER);
    this.shadowPassDraws += 1;
    this.invalidation.markRendered("shadow");
  }

  /** Include voxel actors retained only by the manifest after decode splitting. */
  private shadowCasterBounds(): Box3 | null {
    if (this.prefabStageActive) return this.overlay?.worldBounds(this.scratchBox) ?? null;
    const actors = this.actors.worldBounds();
    if (!this.sceneBounds) return actors;
    const manifest = boundsToBox(this.sceneBounds);
    return actors ? manifest.union(actors) : manifest;
  }

  /**
   * Sharpen the baked maps at grazing angles.
   *
   * Set here rather than at load because it needs the device's own ceiling,
   * which only the renderer knows -- and because the ceiling moves when the
   * renderer is swapped for the compatibility one, which is why this also runs
   * from `rebuildRenderer`. three applies sampler state as part of an upload,
   * so a change has to ask for one; the comparison is what keeps the common
   * case -- called again with the same value -- from re-uploading every
   * compressed block in the library.
   */
  private applyAnisotropy(textures: TextureLibrary): void {
    this.sharpen(textures.byPath);
  }

  private sharpen(textures: Map<string, Texture>): void {
    const wanted = this.accelerated ? this.anisotropy : COMPATIBILITY_ANISOTROPY;
    const anisotropy = Math.min(wanted, this.renderer.capabilities.getMaxAnisotropy());
    for (const texture of textures.values()) {
      if (texture.anisotropy === anisotropy) continue;
      texture.anisotropy = anisotropy;
      texture.needsUpdate = true;
    }
  }

  /**
   * Adopt the baked sky and ground presets, or drop them.
   *
   * The library is loaded on demand -- nothing needs it until one of the
   * preview switches is turned on -- so this can arrive at any point in a
   * session, including while a preset is already selected.
   */
  setEnvironmentLibrary(library: EnvironmentLibrary | null): void {
    const changed = this.environmentLibrary !== library;
    this.environmentLibrary = library;
    if (library) this.sharpen(library.byPath);
    this.preview.setLibrary(library);
    if (changed) this.invalidation.invalidateGeometry();
    this.applySkyLighting();
  }

  /**
   * Draw the game's own sky and ground behind and beneath this map.
   *
   * Both are indices out of a map's settings, and either may be null to leave
   * that half of the preview off. The grid is what the ground is sized to: with
   * a map open it is that map's, and with none it is whatever footprint the
   * settings panel is currently set to write.
   */
  setEnvironmentPreview(sky: number | null, ground: number | null, grid: MapGrid): void {
    // Only when something moved: the relight below rebuilds a radiance map, and
    // this is called again for every settings change the panel makes.
    if (this.preview.apply(sky, ground, grid)) {
      this.invalidation.invalidateGeometry();
      this.applySkyLighting();
    }
  }

  /**
   * Adopt the whole render setup of whichever sky is now up.
   *
   * This is the one place the game's pipeline is switched on and off, and it
   * runs whenever anything that decides it moves: the preset, the library
   * arriving, or the preference. Everything it applies is a number the cooked
   * level states, and it hands each of them to whichever part of the frame owns
   * it -- the lights, the radiance probe, the fog, the cascades, the occlusion
   * and the post chain -- rather than reading them again in six places.
   *
   * The radiance map is the expensive half and is regenerated with the rest: a
   * metal surface reflects the environment and nothing else, so leaving the
   * neutral room behind a dusk sky would put a grey afternoon in every polished
   * face of the map.
   */
  private applySkyLighting(): void {
    // Acceleration is part of the question, not just of the quality: the film
    // curve, the vignette and the glow all live in the post chain, and without
    // a GPU there is no chain -- so the game's lighting would be graded through
    // three's neutral curve, which is neither look. The settings page says the
    // same thing by disabling the switch.
    const sky = this.gameRendering && this.accelerated && this.preview.skyVisible ? this.preview.sky : null;
    this.gamePost = sky?.postProcess ?? null;
    // Before the rig, and that ordering is load-bearing now: this is where the
    // probe's own brightness is measured, and the ambient is that number times
    // the level's two intensities. Lighting first would relight through the
    // *previous* preset's probe, which is a whole sky behind.
    this.applyEnvironment();
    if (sky) this.lighting.applyGameRig(sky, this.probeRadiance);
    else this.lighting.applyEditorRig();
    this.shadows.configure(sky?.sun?.shadow ?? null, this.accelerated ? this.shadowResolution : 0);
    this.occlusion.configure(this.gamePost);
    this.post.setUnrealPost(this.gamePost);
    this.invalidation.invalidateLight();
    this.invalidation.invalidatePass("ao");
    this.updateDepthPass();
  }

  /**
   * The sky preset's own post-process chain, or null under the editor rig.
   *
   * Held rather than re-derived because three things ask for it at moments the
   * preset is not in reach: the depth pass, which the occlusion needs, the post
   * chain, and the occlusion's own parameters.
   */
  private gamePost: EnvironmentPostProcess | null = null;

  /**
   * Drop the loaded scene while keeping the renderer alive.
   *
   * Closing the last workspace map leaves the viewer running with nothing to
   * show, so only the per-scene layers are released; the renderer, lights,
   * helpers and shared materials belong to `dispose()`.
   */
  clear(): void {
    this.actors.dispose();
    this.overlay?.dispose();
    this.overlay = null;
    this.voxels?.dispose();
    this.voxels = null;
    this.resetVoxelAuxPassState();
    this.freeActors.clear();
    this.freePlacementSurfaces.clear();
    this.sourceFreeActorIds.clear();
    this.setGhost(null);
    this.navmesh.dispose();
    this.setEditing(false, null);
    this.overlaySession = null;
    this.overlayRevisions = { actors: 0, selection: 0, links: 0, header: 0 };
    this.overlayActorIds.clear();
    this.temporaryHidden = new Set();
    this.hiddenBounds.clear();
    this.invalidation.invalidateGeometry();
    this.updateDepthPass();
    this.clearSelection();
    this.actorBuffer = null;
    this.sceneBounds = null;
    this.prefabStageActive = false;
    this.textures = null;
    this.assets = null;
    this.library = null;
    this.catalog = null;
    this.categories = null;
  }

  /* ---------------------------------------------------------------------- *
   * Edit mode
   * ---------------------------------------------------------------------- */

  /**
   * Arm the viewport for editing.
   *
   * The renderer's part is small and entirely additive: it keeps drawing the
   * compiled map, hides the records the model has taken over, draws the
   * overlay on top, and reports what the pointer is over. Nothing here knows
   * what a tool is -- the app owns that, and answers by calling back in.
   */
  setEditing(value: boolean, grid: MapGrid | null): void {
    if (this.gesture?.kind === "stroke" && (!value || grid !== this.mapGrid)) this.abortGesture();
    if (value && grid !== this.mapGrid && this.pointRegion) this.cancelPointRegion();
    this.editing = value;
    this.mapGrid = grid;
    this.gizmos.setVisible(value);
    this.gizmos.setVolume(value ? grid : null);
    this.gizmos.setBuildPlanes(value ? grid : null, this.buildPlaneValues);
    this.setCursor(value ? "cell" : "");
    if (value) {
      // The read-only picker and editor use different selection renderers.
      // Entering edit mode must retire the former before the latter can draw,
      // otherwise one actor can keep both outlines and both inspector states.
      if (this.selectedIndex !== null || this.selection.visible) this.clearSelection();
      return;
    }
    this.releasePointer();
    this.gesture = null;
    this.pointRegion = null;
    this.pendingPointer = null;
    this.menuPress = null;
    this.lastHover = null;
    this.brushOutline = null;
    this.brushTargetValid = null;
    this.gizmos.setBrush([], this.hoverTone);
    // The box belongs to a session of editing. The app clears its own copy at
    // the same moment; this makes sure nothing stale is left to be picked.
    this.regionBox = null;
    this.regionFace = null;
    this.hoveredFace = null;
    this.overRegion = false;
    // The transformer belongs to a selection, and leaving edit mode drops the
    // selection; handles for blocks nobody can act on any more are furniture.
    this.transformOrigin = null;
    this.hoveredHandle = null;
    this.gizmos.setTransform(null, this.transformMode);
    // Clears the box and the drag readout, and through the now-null hover the
    // outline and the placement ghost with them.
    this.clearDragVisuals();
  }

  /**
   * What a held drag means: stroke along a layer, drag out a box, work on the
   * selection, or nothing beyond the press itself.
   *
   * Set by the app whenever the armed tool changes, because the renderer has no
   * idea what a tool is -- it only has to know how much of the map one gesture
   * is allowed to cover.
   */
  setDragMode(mode: EditDragMode): void {
    this.dragMode = mode;
    if (mode === "single") this.cancelPointRegion();
  }

  /** Pointer-down truth used by App's model-command guard before preview mirroring catches up. */
  hasActiveEditGesture(): boolean {
    return this.gesture !== null || this.pointRegion !== null;
  }

  /** Resolve one editor direction in the camera's current horizontal frame. */
  editorMoveDelta(
    matches: (command: ShortcutCommandId) => boolean,
    commands = MOVE_COMMANDS,
  ): Cell | null {
    const forward = this.camera.getWorldDirection(this.moveForward);
    return matchedMoveDelta(matches, commands, forward);
  }

  /**
   * Whether held PC camera movement may advance in the current interaction.
   *
   * Every edit gesture is advanced from the current pointer ray after the
   * camera moves. Preview-only gestures still commit once on release, while a
   * continuous stroke remains inside the history group opened by its press.
   * Text controls and modal dialogs are kept out by FreeCameraController's
   * shared keyboard guard rather than by the gesture kind.
   */
  private cameraMovementEnabled(): boolean {
    return true;
  }

  /** Cancel only the first point, restoring any standing box it replaced visually. */
  cancelPointRegion(): boolean {
    if (!this.pointRegion) return false;
    this.pointRegion = null;
    this.clearDragVisuals();
    return true;
  }

  /**
   * Outline a box the app worked out for itself, such as where a paste lands.
   *
   * A different line from the standing region box, and not the same thing at
   * all: this one is a preview of something about to happen elsewhere, and the
   * two are never on screen together because a pending paste takes the drag
   * away from the tools entirely.
   */
  setRegionOutline(box: CellBox | null): void {
    this.regionOutline = box;
    if (!box) {
      this.gizmos.setRegion(null, this.hoverTone);
      return;
    }
    const bounds = boxBounds(box);
    this.hoverBox.min.set(bounds.min[0], bounds.min[1], bounds.min[2]);
    this.hoverBox.max.set(bounds.max[0], bounds.max[1], bounds.max[2]);
    this.gizmos.setRegion(this.hoverBox, this.toneFor(this.lastHover));
  }

  /** Draw the exact cells the active brush would touch. */
  setBrushOutline(cells: readonly Cell[] | null, targetValid: boolean | null = null): void {
    const boxes = cells?.map((cell) => {
      const bounds = boxBounds(cellBox(cell, cell));
      return new Box3(
        new Vector3(bounds.min[0], bounds.min[1], bounds.min[2]),
        new Vector3(bounds.max[0], bounds.max[1], bounds.max[2]),
      );
    }) ?? [];
    this.setBrushBoxes(boxes, targetValid);
  }

  /** Draw one bounded extent when expanding every preview cell would be unsafe. */
  setBrushBounds(box: CellBox | null, targetValid: boolean | null = null): void {
    if (!box) {
      this.setBrushBoxes([], targetValid);
      return;
    }
    const bounds = boxBounds(box);
    this.setBrushBoxes([new Box3(
      new Vector3(bounds.min[0], bounds.min[1], bounds.min[2]),
      new Vector3(bounds.max[0], bounds.max[1], bounds.max[2]),
    )], targetValid);
  }

  /** Draw a clipped disk or sphere without expanding its full voxel footprint. */
  setRoundBrushOutline(
    centerCell: Cell,
    planeAxis: PlaneAxis,
    dimension: BrushDimension,
    size: number,
    box: CellBox | null,
    targetValid: boolean | null = null,
  ): void {
    if (!box) {
      this.setBrushBoxes([], targetValid);
      return;
    }
    const bounds = boxBounds(box);
    const center = cellCentre(centerCell);
    const normalAxis: SceneAxis = planeAxis === 0 ? 0 : planeAxis === 1 ? 2 : 1;
    this.brushOutline = {
      kind: "round",
      outline: {
        center: new Vector3(center[0], center[1], center[2]),
        radius: Math.max(0.5, size / 2),
        dimension,
        normalAxis,
        clip: new Box3(
          new Vector3(bounds.min[0], bounds.min[1], bounds.min[2]),
          new Vector3(bounds.max[0], bounds.max[1], bounds.max[2]),
        ),
      },
    };
    this.brushTargetValid = targetValid;
    this.drawBrushOutline();
    this.showHover(this.lastHover);
  }

  private setBrushBoxes(boxes: readonly Box3[], targetValid: boolean | null): void {
    this.brushOutline = boxes.length > 0
      ? { kind: "boxes", boxes: boxes.map((box) => box.clone()) }
      : null;
    this.brushTargetValid = targetValid;
    this.drawBrushOutline();
    this.showHover(this.lastHover);
  }

  private drawBrushOutline(): void {
    if (!this.brushOutline) {
      this.gizmos.setBrush([], this.hoverTone);
      return;
    }
    if (this.brushOutline.kind === "boxes") {
      this.gizmos.setBrush(this.brushOutline.boxes, this.brushTone());
      return;
    }
    this.gizmos.setRoundBrush(this.brushOutline.outline, this.brushTone());
  }

  /* ---------------------------------------------------------------------- *
   * The standing region box
   *
   * A box drawn out with a drag used to be applied the moment the button came
   * up, which meant all three of its axes had to be right inside one press --
   * and the pointer on a layer can only ever supply two of them. Now the box
   * stays, with a handle on each of its six faces, and the third axis is given
   * the same way the first two were: by pointing at it. What it is *for* is the
   * app's business; this only draws it and lets it be taken hold of.
   * ---------------------------------------------------------------------- */

  /**
   * Adopt the box the app is holding.
   *
   * Refused outright while a handle is being dragged: what the app is pushing
   * back is what this told it a frame ago, and treating the echo as an
   * instruction would fight the hand that is holding the face.
   */
  setRegionBox(box: CellBox | null, face: RegionFace | null): void {
    if (this.gesture?.kind === "face") return;
    if (this.pointRegion) this.cancelPointRegion();
    this.regionBox = box ? { min: [...box.min], max: [...box.max] } : null;
    this.regionFace = box ? face : null;
    if (!this.regionBox) {
      this.hoveredFace = null;
      this.overRegion = false;
    }
    this.refreshRegionBox();
  }

  /**
   * Work out whether the pointer is on a handle, or merely inside the box.
   *
   * Answers whether the tools may go on to look at what is under the pointer:
   * a handle is not a cell, and a press on one can only mean one thing.
   */
  private resolveRegionHover(): boolean {
    const previous = this.hoveredFace;
    this.hoveredFace = null;
    this.overRegion = false;
    // Nothing to hover while a box is being dragged out: what is on screen is
    // the drag's own preview, and its handles are put away.
    if (this.regionBox && this.gesture?.kind !== "region" && !this.pointRegion) {
      const handles = this.gizmos.regionHandles;
      const grabbed = handles.length > 0 ? this.raycaster.intersectObjects(handles, false)[0] : undefined;
      this.hoveredFace = this.gizmos.regionFaceOf(grabbed?.object);
      if (!this.hoveredFace) {
        const volume = this.gizmos.regionVolume;
        this.overRegion = volume !== null && this.raycaster.intersectObject(volume, false).length > 0;
      }
    }
    if (!facesEqual(previous, this.hoveredFace)) {
      this.refreshRegionBox();
      this.setCursor(this.hoveredFace ? "grab" : "cell");
    }
    return this.hoveredFace === null;
  }

  /**
   * Whether the pointer is clear of the transformer, and light up what it is on.
   *
   * Tested before anything else a ray could hit, because the gizmo is drawn
   * over the map with the depth test off: it is in front by construction, so
   * the block behind an arrow is never what a press on that arrow meant. A
   * `false` answer takes the cell away from the tools entirely, exactly as a
   * region handle does.
   */
  private resolveTransformHover(): boolean {
    const previous = this.hoveredHandle;
    // A handle already being dragged owns the highlight; re-testing under a
    // pointer that is holding one could only take it away from itself.
    if (this.gesture?.kind === "transform") return false;
    this.hoveredHandle = null;
    const handles = this.gizmos.transformHandles;
    if (handles.length > 0) {
      const grabbed = this.raycaster.intersectObjects(handles, false)[0];
      this.hoveredHandle = this.gizmos.transformHandleOf(grabbed?.object);
    }
    if (!handlesEqual(previous, this.hoveredHandle)) {
      this.gizmos.setTransformHighlight(this.hoveredHandle, null);
      this.setCursor(this.hoveredHandle ? "grab" : "cell");
    }
    return this.hoveredHandle === null;
  }

  /**
   * Stand the transformer at a point, or take it away.
   *
   * The app works the point out from the selection, in the file's centimetres,
   * and hands it over in the scene's metres -- the renderer has no idea what a
   * selection is, only where to draw the thing that acts on one.
   */
  setTransformGizmo(
    origin: readonly [number, number, number] | null,
    mode: TransformMode,
    capabilities?: TransformCapabilities,
  ): void {
    // A gesture in flight owns the gizmo's position: it is being previewed a
    // frame at a time, and an echo of the selection it has not yet moved would
    // snap it back to where it started on every frame.
    if (this.gesture?.kind === "transform") return;
    this.transformOrigin = origin ? [...origin] : null;
    this.transformMode = mode;
    this.gizmos.setTransform(this.transformOrigin, mode, capabilities);
    if (!origin) {
      this.hoveredHandle = null;
      this.gizmos.setTransformHighlight(null, null);
    }
  }

  /** The steps a dragged handle rounds to, and whether it rounds at all. */
  setTransformSnap(snap: GizmoSnap, snapping: boolean, forced: Partial<GizmoSnap> = {}): void {
    this.transformSnap = { ...snap };
    this.transformSnapping = snapping;
    this.transformForcedSnap = { ...forced };
  }

  /**
   * One frame of a transformer handle being dragged.
   *
   * The preview costs three numbers rather than a rebuild: the outline is
   * already the right shape, so turning and stretching it is a transform on one
   * line object, and the blocks themselves are not touched until the button
   * comes up. That is what keeps a drag across fifty frames one entry in the
   * undo stack.
   */
  private advanceTransform(gesture: Extract<Gesture, { kind: "transform" }>): void {
    // Ctrl suspends snapping mid-drag, which is what "fine adjustment" means to
    // a hand that has already grabbed the handle.
    const forced = this.transformForcedSnap[gesture.drag.mode] ?? 0;
    const snapping = forced > 0 || (this.transformSnapping && !this.pointerLocked);
    const snap = forced > 0 ? { ...this.transformSnap, [gesture.drag.mode]: forced } : this.transformSnap;
    if (!gesture.drag.track(this.raycaster.ray, snap, snapping)) return;
    this.previewTransform(gesture.drag);
  }

  private previewTransform(drag: GizmoDrag): void {
    const origin = this.transformOrigin;
    if (!origin) return;
    if (drag.mode === "translate") {
      const delta = drag.translation;
      this.gizmos.setSelectionOffset(delta.x, delta.y, delta.z);
      // The handles travel with what they are moving, so the arrow stays under
      // the hand rather than being left behind at the selection's old centre.
      this.gizmos.setTransform([origin[0] + delta.x, origin[1] + delta.y, origin[2] + delta.z], drag.mode);
      return;
    }
    if (drag.mode === "rotate") {
      const { axis, angle } = drag.rotation;
      this.scratchQuaternion.setFromAxisAngle(axis, angle);
      this.gizmos.setSelectionPreview(origin, this.scratchQuaternion, [1, 1, 1]);
      return;
    }
    const factor = drag.scale;
    const rawFactor: [number, number, number] = [factor.x, factor.y, factor.z];
    if (this.selectionPreviewEntries.some((entry) => entry.integerScaleBasis !== null || entry.zeroScale !== null)) {
      const ueFactor = swapScaleAxes(rawFactor);
      const pivot = sceneToUeLocation(origin);
      const matrix = new Matrix4();
      const position = new Vector3();
      const quaternion = new Quaternion();
      const scale = new Vector3();
      const partBox = new Box3();
      const boxes = this.selectionPreviewEntries.map((entry) => {
        if (entry.zeroScale) {
          const placement = scenePlacement(scaleTransformAbout(entry.zeroScale.transform, ueFactor, pivot));
          matrix.compose(
            position.fromArray(placement.position),
            quaternion.fromArray(placement.quaternion),
            scale.fromArray(placement.scale),
          );
          const box = entry.zeroScale.previewBox.makeEmpty();
          for (const part of entry.zeroScale.parts) box.union(partBox.copy(part).applyMatrix4(matrix));
          return box;
        }
        const effective = entry.integerScaleBasis
          ? mode3ScaleResult(entry.integerScaleBasis, rawFactor).factor
          : rawFactor;
        const box = entry.box.clone();
        for (const axis of [0, 1, 2] as const) {
          box.min.setComponent(axis, origin[axis] + (box.min.getComponent(axis) - origin[axis]) * effective[axis]);
          box.max.setComponent(axis, origin[axis] + (box.max.getComponent(axis) - origin[axis]) * effective[axis]);
        }
        return box;
      });
      this.gizmos.setSelectionOffset(0, 0, 0);
      this.gizmos.setSelection(boxes);
      return;
    }
    this.scratchQuaternion.identity();
    this.gizmos.setSelectionPreview(origin, this.scratchQuaternion, rawFactor);
  }

  /** What a finished handle drag asks the model for, or null when it asks nothing. */
  private transformChangeOf(drag: GizmoDrag): TransformChange | null {
    if (!drag.moved) return null;
    if (drag.mode === "translate") {
      const delta = drag.translation;
      return { kind: "translate", delta: [delta.x, delta.y, delta.z] };
    }
    if (drag.mode === "rotate") {
      const { axis, angle } = drag.rotation;
      return { kind: "rotate", axis: [axis.x, axis.y, axis.z], angle };
    }
    const factor = drag.scale;
    return { kind: "scale", factor: [factor.x, factor.y, factor.z] };
  }

  /** Draw whichever box is the live one: a drag's, or the standing one. */
  private refreshRegionBox(): void {
    const gesture = this.gesture;
    if (gesture?.kind === "region") {
      // Still being dragged out. No handles: there is nothing to grab them with
      // while the button is down, and six targets chasing the pointer is noise.
      this.gizmos.setRegionBox(this.regionOf(gesture), null, null, false);
      return;
    }
    if (this.pointRegion) {
      this.gizmos.setRegionBox(this.pointRegion.box, null, null, false);
      return;
    }
    if (gesture?.kind === "face") {
      this.gizmos.setRegionBox(gesture.box, gesture.face, gesture.face, true);
      return;
    }
    this.gizmos.setRegionBox(this.regionBox, this.regionFace, this.hoveredFace, true);
  }

  /** Take a box straight from the wheel or a keyboard step, and report it. */
  private applyRegionFace(next: { box: CellBox; face: RegionFace }): void {
    this.regionBox = next.box;
    this.regionFace = next.face;
    this.refreshRegionBox();
    this.callbacks.onEditCommit?.({ kind: "face", box: next.box, face: next.face }, NO_MODIFIERS);
  }

  /**
   * Stand a freshly dragged box up, and arm a face on it.
   *
   * The one worth offering is the face the drag could not reach: a rectangle
   * says everything about two axes and nothing about the layer's own, so that
   * is the one the wheel and Page Up should find under their hands. Which end
   * of it is the near one -- see `defaultFace`.
   */
  private adoptRegion(box: CellBox, axis: 0 | 1 | 2 | null): RegionFace {
    this.regionBox = box;
    this.regionFace = defaultFace(box, axis ?? 2, this.camera.position);
    this.refreshRegionBox();
    return this.regionFace;
  }

  /** Leave a clicked corner on screen until another middle click names its pair. */
  private beginPointRegion(
    gesture: Extract<Gesture, { kind: "region" }>,
    box: CellBox,
  ): void {
    const anchor: Cell = [...box.min];
    this.pointRegion = {
      anchor,
      point: [...anchor],
      box: { min: [...box.min], max: [...box.max] },
      axis: gesture.drag.axis,
      target: gesture.target,
      keyboardOffset: [0, 0, 0],
    };
    this.refreshRegionBox();
    this.publishPointRegion();
    this.showHover(this.lastHover);
  }

  /** Turn the waiting corner and this independently hit cell into a full cuboid. */
  private finishPointRegion(hit: EditHit, modifiers: EditModifiers): void {
    const pending = this.pointRegion;
    const grid = this.mapGrid;
    if (!pending || !grid) return;
    const point = hit[pending.target];
    const rawBox = twoPointRegionBox(pending.anchor, point, grid);
    if (!rawBox) return;
    const box = this.boxWithKeyboardOffset(rawBox, pending.keyboardOffset);
    this.pointRegion = null;
    this.callbacks.onEditDrag?.(null);
    const face = this.adoptRegion(box, pending.axis ?? hit.planeAxis);
    this.callbacks.onEditCommit?.({ kind: "region", box, face }, modifiers);
    this.showHover(hit);
  }

  /** Follow the pointer between clicks without claiming a button or the camera. */
  private advancePointRegion(hit: EditHit | null): void {
    const pending = this.pointRegion;
    const grid = this.mapGrid;
    if (!pending || !grid || !hit) return;
    const point = hit[pending.target];
    const rawBox = twoPointRegionBox(pending.anchor, point, grid);
    if (!rawBox) return;
    const box = this.boxWithKeyboardOffset(rawBox, pending.keyboardOffset);
    if (cellsEqual(point, pending.point) && boxesEqual(box, pending.box)) return;
    pending.point = [...point];
    pending.box = box;
    this.refreshRegionBox();
    this.publishPointRegion();
  }

  private publishPointRegion(): void {
    const pending = this.pointRegion;
    if (!pending) return;
    this.callbacks.onEditDrag?.({
      kind: "region",
      box: { min: [...pending.box.min], max: [...pending.box.max] },
      moved: !cellsEqual(pending.anchor, pending.point),
      awaitingSecondPoint: true,
      replanted: false,
    });
  }

  /** Take hold of one face, reading where along its axis the pointer is. */
  private beginFace(
    box: CellBox,
    face: RegionFace,
    pointerX: number,
    pointerY: number,
    modifiers: EditModifiers,
  ): Extract<Gesture, { kind: "face" }> {
    const anchor = faceAnchor(box, face);
    const parameter = axisParameterOf(this.raycaster.ray, anchor, face.axis);
    // No honest reading means the axis is pointing at the eye, which is not a
    // corner case -- a picture is looked at square on, and the axis its box is
    // thickened along is the one running towards the viewer. The pointer's own
    // movement stands in, at the scale that axis would have been drawn at.
    const geared = parameter === null ? this.axisGearing(face.axis, anchor) : null;
    return {
      kind: "face",
      drag: new FaceDrag(box, face, parameter ?? 0),
      pointerBox: { min: [...box.min], max: [...box.max] },
      box,
      face,
      gear: geared === null ? null : { fromX: pointerX, fromY: pointerY, base: 0, x: geared.x, y: geared.y },
      modifiers,
      keyboardOffset: [0, 0, 0],
    };
  }

  private setCursor(name: string): void {
    if (this.cursorName === name) return;
    this.cursorName = name;
    this.renderer.domElement.style.cursor = name;
  }

  private releasePointer(): void {
    const pointerId = this.pointerId;
    this.pointerId = null;
    if (pointerId === null) return;
    const canvas = this.renderer.domElement;
    if (canvas.hasPointerCapture?.(pointerId)) canvas.releasePointerCapture(pointerId);
  }

  /** Abandon a gesture whose canvas is about to disappear. */
  private abortGesture(): void {
    this.menuPress = null;
    this.touchPrimary.clear();
    this.touchRegion = null;
    this.releasePointer();
    const hadPointRegion = this.pointRegion !== null;
    this.pointRegion = null;
    if (!this.gesture && !hadPointRegion) return;
    this.gesture = null;
    this.gizmos.setSelectionOffset(0, 0, 0);
    this.gizmos.setSelection(this.selectionPreviewEntries.map((entry) => entry.box));
    this.gizmos.setTransform(this.transformOrigin, this.transformMode);
    this.gizmos.setTransformHighlight(this.hoveredHandle, null);
    this.refreshRegionBox();
    this.callbacks.onEditDrag?.(null);
    this.showHover(this.lastHover);
  }

  private clearDragVisuals(): void {
    this.setRegionOutline(null);
    this.gizmos.setSelectionOffset(0, 0, 0);
    this.gizmos.setSelection(this.selectionPreviewEntries.map((entry) => entry.box));
    // The transformer goes back to where the selection actually is, rather than
    // wherever a preview had carried it. The app re-places it a moment later
    // from the model it has just changed; this is what stops it flashing back
    // to the old centre for the frame in between.
    this.gizmos.setTransform(this.transformOrigin, this.transformMode);
    this.gizmos.setTransformHighlight(this.hoveredHandle, null);
    // Back to the standing box, with its handles: whatever a drag was showing
    // instead of it has either become it or been abandoned.
    this.refreshRegionBox();
    this.callbacks.onEditDrag?.(null);
    // The single-cell outline was suppressed while a box was on screen, so it
    // has to be asked for again now that the box is gone.
    this.showHover(this.lastHover);
  }

  /** The cell the armed tool acts on: the empty one for placing, else the hit one. */
  private targetCell(hit: EditHit): Cell {
    return this.hoverTone === "add" ? hit.cell : hit.hitCell;
  }

  setBuildPlanes(xValue: number, zValue: number): void {
    const nextValues: Record<BuildPlaneAxis, number> = {
      0: normalizeBuildPlaneValue(xValue),
      2: normalizeBuildPlaneValue(zValue),
    };
    const valuesChanged = this.buildPlaneValues[0] !== nextValues[0]
      || this.buildPlaneValues[2] !== nextValues[2];
    if (!valuesChanged) return;
    if (this.gesture?.kind === "stroke") this.abortGesture();
    this.buildPlaneValues[0] = nextValues[0];
    this.buildPlaneValues[2] = nextValues[2];
    if (this.editing) this.gizmos.setBuildPlanes(this.mapGrid, this.buildPlaneValues);
    this.invalidateHover();
  }

  /** Which colour the hovered outline is drawn in, i.e. what a click would do. */
  setHoverTone(tone: HoverTone): void {
    if (this.hoverTone === tone) return;
    this.hoverTone = tone;
    // A stationary pointer does not run the raycaster again, so every preview
    // owned by the old tool must be recoloured here. `showHover` also moves the
    // target between the adjacent placement cell and the hit actor's bounds.
    if (this.regionOutline) this.setRegionOutline(this.regionOutline);
    this.drawBrushOutline();
    this.showHover(this.lastHover);
    // Placement and edit tools query different free-actor indexes. A still
    // pointer would otherwise keep the hit resolved by the previous tool.
    this.invalidateHover();
  }

  /** Whether the pointer currently offers a legal target for a following ghost. */
  private canShowGhostAt(hit: EditHit | null): boolean {
    return hit !== null
      && this.hoverTone === "add"
      && (this.mapGrid === null || withinGrid(hit.cell, this.mapGrid));
  }

  /** Stop drawing these records from the compiled map; the overlay has them now. */
  setHiddenRecords(records: Iterable<number>): void {
    this.actors.setHiddenRecords(records);
    this.invalidation.invalidateGeometry();
    this.invalidateHover();
  }

  private buildInto(batch: ActorBatch, artifact: OverlayArtifact | null): boolean {
    batch.dispose();
    if (!artifact || artifact.ids.length === 0) return false;
    batch.build(
      decodeActors(artifact.buffer, this.catalog?.paintableItemIds ?? null),
      this.assets?.partsByItemId ?? null,
      this.library?.geometryByAssetKey ?? new Map(),
      this.textures?.byPath ?? new Map(),
      this.categories,
      // The artifact's own parameters, not the map's: an overlay record index
      // is a position in *this* buffer, and the edited tower's ring has to
      // follow the value the panel is showing rather than the file's.
      partScaleResolver(this.catalog?.byId ?? null, (record) => artifact.params[record]),
    );
    return true;
  }

  /** Drop all session-owned geometry while keeping the loaded source batch. */
  clearEditOverlay(): void {
    this.overlay?.clear();
    for (const actor of this.sourceGlassActors) this.overlay?.upsert(actor);
    this.voxels?.resetEdits([], []);
    this.actors.setHiddenRecords([]);
    this.rebuildFreeActorIndexes(this.sourceFreeActorIds);
    this.overlayActorIds.clear();
    this.overlaySession = null;
    this.overlayRevisions = { actors: 0, selection: 0, links: 0, header: 0 };
    this.invalidation.invalidateGeometry();
    this.updateDepthPass();
    this.invalidateHover();
  }

  /**
   * Replace the set of editor ids drawn as absent by the 临时显示开关.
   *
   * Showing an id again needs its model state, which only the caller has, so a
   * change does not patch the scene here: it breaks overlay continuity, and the
   * next `applyEditDelta` refuses, which sends the caller to `resetEditOverlay`.
   * Returns whether the set changed.
   */
  setTemporaryHiddenIds(ids: ReadonlySet<number>): boolean {
    if (sameIdSet(this.temporaryHidden ?? NO_IDS, ids)) return false;
    this.adoptTemporaryHidden(ids);
    this.overlaySession = null;
    return true;
  }

  /** Take a new hidden set, remembering where each newly hidden actor stands. */
  private adoptTemporaryHidden(next: ReadonlySet<number>): void {
    const previous = this.temporaryHidden ?? NO_IDS;
    // Measured before the set changes, while the actor is still drawn:
    // `boundsOf` answers nothing for a hidden id.
    for (const id of next) {
      if (previous.has(id)) continue;
      const box = new Box3();
      if (this.boundsOf(id, box)) this.hiddenBounds.set(id, box);
    }
    for (const id of [...this.hiddenBounds.keys()]) {
      if (!next.has(id)) this.hiddenBounds.delete(id);
    }
    this.temporaryHidden = new Set(next);
  }

  /** Rebase the incremental renderer after a load, revision gap, or session switch. */
  resetEditOverlay(
    session: number,
    revisions: RevisionVector,
    modelActors: readonly EditorActor[],
    hiddenSourceRecords: Iterable<number>,
    /** The 临时显示开关's set for this model; omitted keeps the current one. */
    temporaryHidden?: ReadonlySet<number>,
  ): boolean {
    const overlay = this.overlay;
    if (!overlay) return false;
    if (temporaryHidden && !sameIdSet(this.temporaryHidden ?? NO_IDS, temporaryHidden)) this.adoptTemporaryHidden(temporaryHidden);
    const viewHidden = this.temporaryHidden ?? NO_IDS;
    // A temporarily hidden id is folded into the model's own absences: its
    // source record joins the hidden records and its overlay actor is dropped,
    // so every layer below -- batch, voxels, glass, pick indexes -- agrees.
    const hidden = [...hiddenSourceRecords];
    let actors = modelActors;
    if (viewHidden.size > 0) {
      // Only an untouched source record needs adding. Added and projected
      // actors live in the overlay alone -- projected Prefab ids are positive
      // too, so the sign of an id cannot say which kind it is.
      const known = new Set(hidden);
      const overlayIds = new Set(modelActors.map((actor) => actor.id));
      for (const id of viewHidden) {
        if (id >= 0 && !known.has(id) && !overlayIds.has(id)) hidden.push(id);
      }
      actors = modelActors.filter((actor) => !viewHidden.has(actor.id));
    }
    const useVoxelEdits = !this.prefabStageActive;
    try {
      // A standalone Prefab is intentionally tiny and must remain independent
      // from the loaded map's chunk worker. Keeping every member in the overlay
      // makes the draft visible immediately and gives Home one complete bound.
      this.voxels?.resetEdits(useVoxelEdits ? actors : [], useVoxelEdits ? hidden : []);
    } catch {
      // Voxel reset validation is atomic. Keep the last valid scene intact and
      // require a later full reset instead of letting one bad snapshot escape
      // the render frame and strand incremental overlay continuity.
      this.overlaySession = null;
      return false;
    }
    overlay.clear();
    this.overlayActorIds.clear();
    const hiddenSet = new Set(hidden);
    const mergedActors = new Map(
      this.prefabStageActive
        ? []
        : (this.sourceGlassActors ?? [])
          .filter((actor) => !hiddenSet.has(actor.id))
          .map((actor) => [actor.id, actor]),
    );
    for (const actor of actors) mergedActors.set(actor.id, actor);
    for (const actor of mergedActors.values()) {
      if (useVoxelEdits && this.voxels?.has(actor.id)) continue;
      overlay.upsert(actor);
      this.overlayActorIds.set(actor.id, actor.actorId);
    }
    this.actors.setHiddenRecords(hidden);
    const freeIds = new Set<number>();
    if (!this.prefabStageActive) {
      for (const id of this.sourceFreeActorIds) {
        if (hiddenSet.has(id)) continue;
        freeIds.add(id);
      }
    }
    for (const actor of actors) {
      if (useVoxelEdits && this.voxels?.has(actor.id)) continue;
      freeIds.add(actor.id);
    }
    this.rebuildFreeActorIndexes(freeIds);
    this.overlaySession = session;
    this.overlayRevisions = { ...revisions };
    this.invalidation.invalidateGeometry();
    this.updateDepthPass();
    this.invalidateHover();
    return true;
  }

  /** Apply one contiguous model patch without rebuilding unrelated instances. */
  // 中文：应用一次连续的模型差分，不重建无关实例。
  applyEditDelta(delta: RenderDelta | null): boolean {
    const overlay = this.overlay;
    if (
      !overlay
      || !delta
      || delta.requiresReset
      || this.overlaySession !== delta.session
      || !revisionVectorsEqual(this.overlayRevisions, delta.from)
    ) return false;

    const hide: number[] = [];
    const show: number[] = [];
    const voxelizedBefore = new Set<number>();
    const useVoxelEdits = !this.prefabStageActive;
    // A temporarily hidden id is drawn as absent before and after any edit, so
    // its changes have nothing to do on screen until it is shown again, and
    // showing it is a full reset from the model.
    const viewHidden = this.temporaryHidden ?? NO_IDS;
    const changes = viewHidden.size > 0
      ? delta.actors.filter((change) => !viewHidden.has(change.id))
      : delta.actors;
    let immediateGeometryChanged = false;
    try {
      if (useVoxelEdits && this.voxels) {
        for (const change of changes) {
          if (this.voxels.has(change.id)) voxelizedBefore.add(change.id);
        }
        this.voxels.applyChanges(changes);
      }
      for (const change of changes) {
        const voxelized = useVoxelEdits && (this.voxels?.has(change.id) ?? false);
        // Voxel ownership changes the world immediately but keeps the previous
        // GPU page visible until its Worker result commits. Ordinary source or
        // overlay geometry, by contrast, changes synchronously in this loop.
        if (
          (change.before.kind !== "absent" && !voxelizedBefore.has(change.id))
          || (change.after.kind !== "absent" && !voxelized)
        ) immediateGeometryChanged = true;
        if (change.after.kind === "overlay" && !voxelized) {
          overlay.upsert(change.after.actor);
          this.overlayActorIds.set(change.id, change.after.actor.actorId);
          if (change.id >= 0) hide.push(change.id);
        } else {
          const sourceGlass = (this.sourceGlassActors ?? []).find((actor) => actor.id === change.id);
          overlay.remove(change.id);
          this.overlayActorIds.delete(change.id);
          if (change.id >= 0) {
            if (change.after.kind === "source" && sourceGlass) {
              overlay.upsert(sourceGlass);
              this.overlayActorIds.set(change.id, sourceGlass.actorId);
            } else if (change.after.kind === "source") show.push(change.id);
            else hide.push(change.id);
          }
        }

        if (voxelized || change.after.kind === "absent") {
          this.freeActors.remove(change.id);
          this.freePlacementSurfaces.remove(change.id);
        } else {
          const present = change.after.kind !== "source" || this.sourceFreeActorIds.has(change.id);
          this.updateFreeActorIndexes(change.id, present);
        }
      }
    } catch {
      // The caller immediately follows a false result with a full reset. Mark
      // continuity invalid so no later patch can build on this partial state.
      this.overlaySession = null;
      return false;
    }

    this.actors.applyHiddenDiff(hide, show);
    this.overlayRevisions = { ...delta.to };
    if (changes.length > 0) {
      if (immediateGeometryChanged) {
        this.immediateEditGeometryRefreshes += 1;
        if (this.voxelEditJobActive) {
          this.voxelAuxPassDirty = true;
          this.lastVoxelCommitAt = performance.now();
        } else {
          this.invalidation.invalidateGeometry();
        }
        this.updateDepthPass();
      }
      this.invalidateHover();
    }
    return true;
  }

  /** Scene geometry changed under a still pointer, so its cached raycast is stale. */
  private invalidateHover(): void {
    this.hoverPointerX = Number.NaN;
    this.hoverPointerY = Number.NaN;
  }

  /**
   * Retire previews owned by the previous scene while preserving the pointer.
   *
   * Save/reload keeps both controller and camera alive. The pointer may be
   * stationary too, so merely replacing the BVHs would leave `updateHover`
   * free to reuse the old answer. Clearing the answer and invalidating its ray
   * makes the next frame resolve and publish against the new scene.
   */
  private resetHoverAfterSceneReplacement(): void {
    this.lastHover = null;
    this.brushOutline = null;
    this.brushTargetValid = null;
    this.gizmos.setBrush([], this.hoverTone);
    this.showHover(null);
    this.callbacks.onEditHover?.(null);
    this.invalidateHover();
  }

  /** Draw the actor the place tool would write, faded, at the hovered cell. */
  setGhost(
    artifact: OverlayArtifact | null,
    persistentCount = 0,
    targetValid: boolean | null = null,
    sceneOffset: readonly [number, number, number] = [0, 0, 0],
  ): void {
    this.ghostPersistentCount = Math.min(persistentCount, artifact?.ids.length ?? 0);
    this.ghostTargetValid = targetValid;
    if (artifact !== this.ghostArtifact) {
      const built = this.buildInto(this.ghost, artifact);
      this.ghostArtifact = artifact;
      if (built) this.ghost.makePreview(GHOST_OPACITY);
    }
    this.ghost.setSceneOffset(artifact ? sceneOffset : [0, 0, 0]);
    this.ghost.showRecordPrefix(ghostVisible(targetValid ?? this.canShowGhostAt(this.lastHover), this.ghostPersistentCount));
  }

  setAirWallPreview(actors: readonly EditorActor[] | null): void {
    if (!this.airWallPreview) return;
    for (const id of this.airWallPreviewActorIds) this.airWallPreview.remove(id);
    this.airWallPreviewActorIds = [];
    if (actors) {
      this.airWallPreviewActorIds = actors.map((actor) => actor.id);
      for (const actor of actors) this.airWallPreview.upsert(actor);
    }
    this.invalidation.invalidateGeometry();
  }

  /**
   * Draw a line between every connected actor and what it is connected to.
   *
   * Given in editor ids and resolved here, because only the controller knows
   * which batch is currently drawing an actor and therefore where it is: an
   * edited one lives in the overlay and an untouched one in the compiled batch.
   * Missing nodes break the path. Any later continuous run is ownerless and is
   * drawn red rather than bridged across the gap.
   */
  setEditLinks(links: readonly EditorLink[]): void {
    const pairs: PairLinkSegment[] = [];
    const groups: number[] = [];
    const orphans: number[] = [];
    const from = new Box3();
    const to = new Box3();
    for (const link of links) {
      if (link.kind === "pair") {
        if (!this.boundsOf(link.main, from)) continue;
        from.getCenter(this.linkScratch);
        const mainCenter: [number, number, number] = [
          this.linkScratch.x,
          this.linkScratch.y,
          this.linkScratch.z,
        ];
        for (const child of link.children) {
          if (!this.boundsOf(child, to)) continue;
          to.getCenter(this.linkScratch);
          const childCenter: [number, number, number] = [
            this.linkScratch.x,
            this.linkScratch.y,
            this.linkScratch.z,
          ];
          const overlayActorId = this.overlayActorIds.get(link.main);
          const storedActorId = overlayActorId !== undefined
            ? overlayActorId
            : link.main >= 0 && this.actorBuffer
              ? readActorRecord(this.actorBuffer, link.main).actorId
              : 0;
          pairs.push({ key: storedActorId || link.main, main: mainCenter, child: childCenter });
        }
        continue;
      }

      const members = link.kind === "orphan" ? link.nodes : [link.main, ...link.children];
      let run: [number, number, number][] = [];
      let target = link.kind === "orphan" ? orphans : groups;
      const flush = (): void => {
        target.push(...orderedLinkSegments(run));
        run = [];
        target = orphans;
      };
      for (const member of members) {
        if (!this.boundsOf(member, to)) {
          flush();
          continue;
        }
        to.getCenter(this.linkScratch);
        run.push([
          this.linkScratch.x,
          this.linkScratch.y,
          this.linkScratch.z,
        ]);
      }
      flush();
    }
    this.gizmos.setLinks(pairs, groups, orphans);
  }

  /** Outline these actors, wherever they are currently drawn. */
  setEditSelection(
    ids: readonly number[],
    actors: readonly (EditorActor | null)[] = [],
    cells: readonly Cell[] = [],
  ): void {
    this.selectedIds = new Set(ids);
    this.selectionCells = cells.map((cell) => [...cell]);
    // Whatever a drag had shifted the outline by is spent: the actors it
    // described have either moved or they have not, and either way this is
    // where they are now.
    this.gizmos.setSelectionOffset(0, 0, 0);
    const entries: SelectionPreviewEntry[] = [];
    ids.forEach((id, index) => {
      const box = new Box3();
      if (!this.selectionBoundsOf(id, box)) return;
      const actor = actors[index];
      const transform = actor?.transform;
      const parts = actor && transform?.mode !== 1 && transform?.scale.some((value) => value === 0)
        ? this.overlay?.localBoundsOfActor(actor) ?? []
        : [];
      entries.push({
        box,
        integerScaleBasis: transform?.mode === 3 ? swapScaleAxes(transform.scale) : null,
        zeroScale: transform && parts.length > 0 ? { transform, parts, previewBox: new Box3() } : null,
      });
    });
    this.selectionPreviewEntries = entries;
    this.gizmos.setSelection(entries.map((entry) => entry.box));
  }

  /** A selected actor's box: where it is drawn, or where it stood before it was hidden. */
  private selectionBoundsOf(id: number, target: Box3): boolean {
    if (this.boundsOf(id, target)) return true;
    const stood = this.hiddenBounds?.get(id);
    if (!stood) return false;
    target.copy(stood);
    return true;
  }

  /** An actor's world box, from whichever batch is currently drawing it. */
  private boundsOf(id: number, target: Box3): boolean {
    // A hidden actor is drawn by no batch. Its links and hover go with it;
    // only a selection outline still marks the place (`selectionBoundsOf`).
    if (this.temporaryHidden?.has(id)) return false;
    if (this.overlay?.boundsOf(id, target)) return true;
    const voxelCell = this.voxels?.cellOf(id);
    if (voxelCell) {
      const bounds = boxBounds(cellBox(voxelCell, voxelCell));
      target.min.set(...bounds.min);
      target.max.set(...bounds.max);
      return true;
    }
    return id >= 0 && this.actors.worldBoundsOf(id, target);
  }

  /** Bounds for one non-voxel actor, either complete or placement-physical. */
  private freeActorBoundsOf(id: number, target: Box3, placement: boolean): boolean {
    const overlay = this.overlay;
    if (overlay?.has(id)) {
      return placement ? overlay.placementBoundsOf(id, target) : overlay.boundsOf(id, target);
    }
    if (id < 0) return false;
    return placement ? this.actors.placementBoundsOf(id, target) : this.actors.worldBoundsOf(id, target);
  }

  /** Rebuild both broadphases from one authoritative set of visible free IDs. */
  private rebuildFreeActorIndexes(ids: Iterable<number>): void {
    const complete: { id: number; bounds: Box3 }[] = [];
    const physical: { id: number; bounds: Box3 }[] = [];
    for (const id of ids) {
      const completeBounds = new Box3();
      if (this.freeActorBoundsOf(id, completeBounds, false)) complete.push({ id, bounds: completeBounds });
      const physicalBounds = new Box3();
      if (this.freeActorBoundsOf(id, physicalBounds, true)) physical.push({ id, bounds: physicalBounds });
    }
    this.freeActors.build(complete);
    this.freePlacementSurfaces.build(physical);
  }

  /** Keep both dynamic broadphases in step after one incremental actor edit. */
  private updateFreeActorIndexes(id: number, present: boolean): void {
    if (!present) {
      this.freeActors.remove(id);
      this.freePlacementSurfaces.remove(id);
      return;
    }
    const complete = new Box3();
    if (this.freeActorBoundsOf(id, complete, false)) this.freeActors.upsert(id, complete);
    else this.freeActors.remove(id);
    const physical = new Box3();
    if (this.freeActorBoundsOf(id, physical, true)) this.freePlacementSurfaces.upsert(id, physical);
    else this.freePlacementSurfaces.remove(id);
  }

  /** Put the camera on one edited actor, as `focusSelection` does for a pick. */
  focusOnActor(id: number): void {
    const box = new Box3();
    if (!this.boundsOf(id, box) || box.isEmpty()) return;
    box.getCenter(this.scratchCenter);
    box.getSize(this.scratchExtent);
    this.focusOn(this.scratchCenter, Math.hypot(this.scratchExtent.x, this.scratchExtent.y, this.scratchExtent.z) / 2);
  }

  /**
   * Work out what the pointer is over.
   *
   * Two answers are wanted from one ray: the actor that was hit, and the cell a
   * new block would go in. The second is the reason the face normal is
   * recovered rather than the hit alone -- a click on the top of a block means
   * "on top of it", and only the normal says which side of the surface the
   * pointer approached from. three reports a face normal in the geometry's own
   * space, so it is carried into the world by the instance's normal matrix.
   *
   * A ray that hits nothing still has to produce a cell, or building in open
   * air would be impossible; it falls through to the build plane.
   *
   * Unless a temporary region asks to ignore them, handles answer `null`: a
   * handle is not a cell, and while the pointer is on one the tools have
   * nothing to say.
   */
  // 中文：将屏幕坐标转为 NDC，用射线解算到单元/表面的悬停命中。
  private resolveHover(ignoreHandles = false): EditHit | null {
    if (!this.pendingPointer) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    this.pointer.set(
      ((this.pendingPointer.x - rect.left) / rect.width) * 2 - 1,
      -((this.pendingPointer.y - rect.top) / rect.height) * 2 + 1,
    );
    // Before the grid check, and deliberately: a stroke samples `raycaster.ray`
    // against its own locked plane, so the ray has to be current whenever the
    // pointer is, whatever this then decides about the hit.
    this.raycaster.setFromCamera(this.pointer, this.camera);
    if (!this.mapGrid) return null;
    // A face being dragged owns the box and the highlight both; re-testing the
    // handles under a pointer that is already holding one could only take it
    // away from itself.
    if (!ignoreHandles && this.gesture?.kind === "face") return null;
    if (!ignoreHandles && !this.resolveTransformHover()) return null;
    if (!ignoreHandles && !this.resolveRegionHover()) return null;
    // The dynamic AABB broadphases replace a full mesh walk. Placement gets a
    // narrower index because range readouts and visual effects are statements
    // about an actor rather than solid surfaces to build against.
    const voxelHit = this.prefabStageActive ? null : this.voxels?.raycast(this.raycaster.ray) ?? null;
    // Placement alone passes through visual effects. Selection, paint, erase,
    // and transforms still resolve the actor's complete visible bounds so a
    // pure-effect prefab such as the new flight ring remains editable.
    const freeHit = (this.hoverTone === "add" ? this.freePlacementSurfaces : this.freeActors).raycastNearest(
      this.raycaster.ray,
      voxelHit?.distance ?? Number.POSITIVE_INFINITY,
      this.prefabStageActive ? (id) => this.overlay?.has(id) === true : undefined,
    );
    if (freeHit) {
      this.raycaster.ray.at(freeHit.distance, this.scratchPoint);
      this.scratchNormal.set(...freeHit.normal);
      this.hitNormal.copy(this.scratchNormal);
      return {
        id: freeHit.id,
        cell: cellFromHit(this.scratchPoint, this.scratchNormal, "adjacent"),
        hitCell: cellFromHit(this.scratchPoint, this.scratchNormal, "hit"),
        onSurface: true,
        planeAxis: brushPlaneAxis(this.scratchNormal),
      };
    }
    if (voxelHit) {
      this.hitNormal.set(...voxelHit.normal);
      return {
        id: voxelHit.id,
        cell: voxelHit.adjacentCell,
        hitCell: voxelHit.hitCell,
        onSurface: true,
        planeAxis: brushPlaneAxis(this.hitNormal),
      };
    }
    const planeHit = nearestBuildPlaneHit(this.raycaster.ray, this.mapGrid, this.buildPlaneValues);
    if (!planeHit) return null;
    // The stroke inherits the first limiter reached by the press, then locks there.
    this.hitNormal.set(...buildPlaneSceneNormal(planeHit.axis));
    return {
      id: null,
      cell: planeHit.cell,
      hitCell: [...planeHit.cell],
      onSurface: false,
      planeAxis: planeHit.axis,
    };
  }

  /**
   * Resolve the pointer once per frame and report what changed.
   *
   * Deliberately not on `pointermove`: a raycast against eighty batches is far
   * too much to do per event, and the answer is only ever consumed by the next
   * frame anyway. Whatever gesture is under way is then advanced with the same
   * answer -- unconditionally, not only when the hovered cell changed, because
   * a stroke samples a plane that moves with the pointer inside a single cell.
   *
   * Once per frame is still once too often for a ray that has not moved. A ray
   * is the pointer and the camera and nothing else, so when neither has changed
   * the raycast can only arrive at the answer it arrived at last frame -- and
   * arriving at it costs a walk over every instance in the map, which on a
   * large one is about as much as drawing it. Resting the pointer on a block to
   * look at it is the ordinary way to use the editor rather than a corner of
   * it, so this is worth the two comparisons.
   */
  // 中文：按需重算悬停命中；在绘制前调用，使轮廓与指针同帧。
  private updateHover(): void {
    if (!this.editing) return;
    if (this.controls.isDragging) return;
    const pointer = this.pendingPointer;
    const pointerMoved = pointer !== null
      && (pointer.x !== this.hoverPointerX || pointer.y !== this.hoverPointerY);
    const cameraChanged = !this.hoverView.equals(this.camera.matrixWorld)
      || !this.hoverProjection.equals(this.camera.projectionMatrix);
    if (pointer && !pointerMoved && !cameraChanged) return;
    if (pointer) {
      this.hoverPointerX = pointer.x;
      this.hoverPointerY = pointer.y;
      this.hoverView.copy(this.camera.matrixWorld);
      this.hoverProjection.copy(this.camera.projectionMatrix);
    }
    const hit = pointer ? this.resolveHover(this.gesture?.kind === "region" || this.pointRegion !== null) : null;
    const moved = hit === null || this.lastHover === null
      ? hit !== this.lastHover
      : hit.id !== this.lastHover.id
        || !cellsEqual(hit.cell, this.lastHover.cell)
        || !cellsEqual(hit.hitCell, this.lastHover.hitCell)
        || hit.planeAxis !== this.lastHover.planeAxis
        || hit.onSurface !== this.lastHover.onSurface;
    if (moved) {
      this.lastHover = hit;
      this.showHover(hit);
      this.callbacks.onEditHover?.(hit);
    }
    if (pointer) {
      if (this.pointRegion && !this.gesture) this.advancePointRegion(hit);
      else this.advanceGesture(hit, pointer.x, pointer.y, cameraChanged);
    }
  }

  /** Carry the drag forward by one frame's worth of pointer. */
  private advanceGesture(
    hit: EditHit | null,
    pointerX: number,
    pointerY: number,
    cameraChanged = false,
  ): void {
    const gesture = this.gesture;
    if (!gesture) return;
    if (gesture.kind === "stroke") {
      this.advanceStroke(gesture.stroke, gesture.modifiers, hit, pointerX, pointerY, cameraChanged);
      return;
    }
    if (gesture.kind === "face") {
      this.advanceFace(gesture, pointerX, pointerY);
      return;
    }
    if (gesture.kind === "transform") {
      this.advanceTransform(gesture);
      return;
    }
    // Both corners are read on the drag's own layer, never off the scene: what
    // the pointer happens to be over -- the ground past the edge of a picture,
    // or whatever shows through a gap in one -- would otherwise take the far
    // corner off the layer, and a box that cannot be dragged past the edge of a
    // thing is a box that cannot be drawn around it. The exception is a drag
    // that began over nothing and is still carrying a guess; see `PlaneDrag`,
    // which is also where the two limits on that exception live. Ctrl holds a
    // drag to the layer it already has, for the case where the automatic answer
    // is not the wanted one.
    const adopted = hit?.onSurface && !this.pointerLocked
      ? gesture.drag.adopt(this.targetCell(hit), this.hitNormal, { x: pointerX, y: pointerY })
      : false;
    if (adopted && gesture.kind === "region") gesture.replanted = true;
    const tracked = gesture.drag.track(this.raycaster.ray);
    if (!adopted && !tracked) return;
    this.refreshGesture(gesture);
  }

  /**
   * One frame of a face being pushed by its handle.
   *
   * The axis line is fixed at the press -- it runs through the anchor the face
   * had then -- so the reading cannot chase itself as the box changes shape
   * underneath it, which is the same discipline `Stroke` keeps against the
   * blocks it is laying down.
   */
  private advanceFace(gesture: Extract<Gesture, { kind: "face" }>, pointerX: number, pointerY: number): void {
    const gear = gesture.gear;
    const parameter = gear
      ? gear.base + gear.x * (pointerX - gear.fromX) + gear.y * (pointerY - gear.fromY)
      : axisParameterOf(this.raycaster.ray, gesture.drag.anchor, gesture.drag.face.axis);
    if (parameter === null) return;
    const next = gesture.drag.at(parameter, this.mapGrid);
    gesture.pointerBox = next.box;
    const box = this.boxWithKeyboardOffset(next.box, gesture.keyboardOffset);
    if (boxesEqual(box, gesture.box) && facesEqual(next.face, gesture.face)) return;
    gesture.box = box;
    gesture.face = next.face;
    this.refreshRegionBox();
    this.callbacks.onEditDrag?.({ kind: "face", box: gesture.box, face: next.face });
  }

  /** Redraw and republish whatever the drag now describes. */
  private refreshGesture(gesture: Gesture): void {
    // A transformer drag has no layer, no cells and no anchor: it previews
    // itself as it tracks, so there is nothing left for this to do.
    if (gesture.kind === "stroke" || gesture.kind === "face" || gesture.kind === "transform") return;
    const anchor = gesture.drag.anchor;
    const live = gesture.drag.corner;
    if (gesture.kind === "move") {
      if (!anchor || !live) return;
      const raw: Cell = [live[0] - anchor[0], live[1] - anchor[1], live[2] - anchor[2]];
      const wanted: Cell = [
        raw[0] + gesture.keyboardOffset[0],
        raw[1] + gesture.keyboardOffset[1],
        raw[2] + gesture.keyboardOffset[2],
      ];
      const delta = this.clampSelectionMove(wanted);
      if (cellsEqual(delta, gesture.delta)) return;
      gesture.delta = delta;
      // Cell indices grow as the scene coordinate shrinks on two of the three
      // axes, which is why this is not simply the delta.
      this.gizmos.setSelectionOffset(-delta[0], delta[2], -delta[1]);
      this.callbacks.onEditDrag?.({ kind: "move", delta: [...delta] });
      return;
    }
    gesture.moved = gesture.moved || (anchor !== null && live !== null && !cellsEqual(live, anchor));
    this.showRegion();
  }

  /**
   * Offset whichever cell-based preview currently owns the pointer.
   *
   * The offset is stored beside the pointer geometry instead of written into
   * it. A later pointer frame can therefore replace its raw endpoint without
   * erasing any arrow presses made since the preceding frame. A key proposes
   * exactly one more offset cell; if clipping makes that proposal look the same
   * as the current preview, it is discarded instead of becoming hidden debt.
   */
  private nudgeLivePreview(delta: Cell): void {
    const pending = this.pointRegion;
    if (pending) {
      const raw = this.rawPointRegionBox(pending);
      if (!raw) return;
      const candidate: Cell = [
        pending.keyboardOffset[0] + delta[0],
        pending.keyboardOffset[1] + delta[1],
        pending.keyboardOffset[2] + delta[2],
      ];
      const current = this.boxWithKeyboardOffset(raw, pending.keyboardOffset);
      const next = this.boxWithKeyboardOffset(raw, candidate);
      if (boxesEqual(next, current)) return;
      pending.keyboardOffset = candidate;
      pending.box = next;
      this.refreshRegionBox();
      this.publishPointRegion();
      return;
    }

    const gesture = this.gesture;
    if (!gesture || gesture.kind === "stroke" || gesture.kind === "transform") return;
    if (gesture.kind === "move") {
      const raw = this.rawMoveDelta(gesture);
      if (!raw) return;
      const candidate: Cell = [
        gesture.keyboardOffset[0] + delta[0],
        gesture.keyboardOffset[1] + delta[1],
        gesture.keyboardOffset[2] + delta[2],
      ];
      const current = this.clampSelectionMove([
        raw[0] + gesture.keyboardOffset[0],
        raw[1] + gesture.keyboardOffset[1],
        raw[2] + gesture.keyboardOffset[2],
      ]);
      const next = this.clampSelectionMove([
        raw[0] + candidate[0],
        raw[1] + candidate[1],
        raw[2] + candidate[2],
      ]);
      if (cellsEqual(next, current)) return;
      gesture.keyboardOffset = candidate;
      this.refreshGesture(gesture);
      return;
    }

    const raw = gesture.kind === "face" ? gesture.pointerBox : this.rawRegionOf(gesture.drag);
    if (!raw) return;
    const candidate: Cell = [
      gesture.keyboardOffset[0] + delta[0],
      gesture.keyboardOffset[1] + delta[1],
      gesture.keyboardOffset[2] + delta[2],
    ];
    const current = this.boxWithKeyboardOffset(raw, gesture.keyboardOffset);
    const next = this.boxWithKeyboardOffset(raw, candidate);
    if (boxesEqual(next, current)) return;
    gesture.keyboardOffset = candidate;
    if (gesture.kind === "face") {
      gesture.box = next;
      this.refreshRegionBox();
      this.callbacks.onEditDrag?.({ kind: "face", box: next, face: gesture.face });
      return;
    }
    gesture.moved = true;
    this.showRegion();
  }

  /** Translate a raw pointer box without consuming the retained keyboard intent. */
  private boxWithKeyboardOffset(box: CellBox, offset: Cell): CellBox {
    return moveBox(box, offset, this.mapGrid);
  }

  private rawMoveDelta(gesture: Extract<Gesture, { kind: "move" }>): Cell | null {
    const anchor = gesture.drag.anchor;
    const live = gesture.drag.corner;
    return anchor && live
      ? [live[0] - anchor[0], live[1] - anchor[1], live[2] - anchor[2]]
      : null;
  }

  private rawPointRegionBox(pending: PointRegion): CellBox | null {
    return this.mapGrid ? twoPointRegionBox(pending.anchor, pending.point, this.mapGrid) : null;
  }

  /** The same shared map-edge clamp that `EditorModel.move` applies on commit. */
  private clampSelectionMove(delta: Cell): Cell {
    const grid = this.mapGrid;
    if (!grid || this.selectionCells.length === 0) return [...delta];
    const min: Cell = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
    const max: Cell = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const cell of this.selectionCells) {
      for (const axis of [0, 1, 2] as const) {
        min[axis] = Math.min(min[axis], cell[axis]);
        max[axis] = Math.max(max[axis], cell[axis]);
      }
    }
    const limits: Cell = [grid.x, grid.y, grid.z];
    const effective: Cell = [...delta];
    for (const axis of [0, 1, 2] as const) {
      const lower = 0 - min[axis];
      const upper = limits[axis] - 1 - max[axis];
      if (lower > upper) return [0, 0, 0];
      effective[axis] = Math.min(upper, Math.max(lower, effective[axis]));
    }
    return effective;
  }

  /**
   * Push the far corner of a drag off its layer, one layer at a time.
   *
   * The pointer can only ever name a cell that something is at -- a surface, or
   * the one build plane -- so without this a box is only ever as tall as
   * whatever has already been built next to it, and a selection can only be
   * dragged along the ground. Along the layer's own axis rather than always
   * upwards: the pointer already reaches everything *in* the layer, so the axis
   * it pins is the only one left, and on a wall that is thickness rather than
   * height. Whole layers rather than a free distance, because a build is
   * counted in layers and a box wants to end on one.
   *
   * A face being dragged has no lift of its own -- the pointer is already on
   * the third axis -- but it still swallows the keys, so that the app does not
   * take them as a nudge of the selection instead.
   */
  private liftGesture(delta: number): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind === "stroke" || gesture.kind === "face" || gesture.kind === "transform") return;
    if (!gesture.drag.raise(delta, this.liftLimit(gesture.drag.axis))) return;
    this.refreshGesture(gesture);
  }

  /** How far off its layer a drag may be pushed: the map's depth on that axis. */
  private liftLimit(axis: 0 | 1 | 2 | null): number {
    if (axis === null || !this.mapGrid) return 0;
    return axis === 0 ? this.mapGrid.x : axis === 1 ? this.mapGrid.y : this.mapGrid.z;
  }

  /** The same gearing for any cell axis, about any point in the scene. */
  private axisGearing(axis: 0 | 1 | 2, at: readonly [number, number, number]): { x: number; y: number } | null {
    if (this.viewportHeight === 0) return null;
    const step = CELL_DIRECTION[axis];
    this.liftFrom.set(at[0], at[1], at[2]);
    this.liftTo.set(at[0] + step[0], at[1] + step[1], at[2] + step[2]);
    const distance = this.camera.position.distanceTo(this.liftFrom);
    const forward = this.camera.getWorldDirection(this.liftForward);
    const facing = forward.x * step[0] + forward.y * step[1] + forward.z * step[2];
    if (Math.abs(facing) < AXIS_ON_SCREEN) {
      this.liftFrom.project(this.camera);
      this.liftTo.project(this.camera);
      const x = (this.liftTo.x - this.liftFrom.x) * this.viewportWidth / 2;
      const y = -(this.liftTo.y - this.liftFrom.y) * this.viewportHeight / 2;
      const pixels = Math.hypot(x, y);
      // Cells per pixel *along that direction*: a pointer moved by the length
      // of one projected cell is worth exactly one cell.
      if (pixels >= MIN_LIFT_PIXELS) return { x: x / (pixels * pixels), y: y / (pixels * pixels) };
    }
    // The same scale the projection would have given, worked out from the
    // frustum rather than from a direction that has collapsed to a point.
    const perCell = this.viewportHeight / (2 * Math.max(distance, 1) * Math.tan(this.camera.fov * Math.PI / 360));
    return { x: 0, y: -Math.sign(facing || 1) / Math.max(perCell, MIN_LIFT_PIXELS) };
  }

  private beginRegion(hit: EditHit | null, modifiers: EditModifiers): Extract<Gesture, { kind: "region" }> {
    return {
      kind: "region",
      drag: this.beginDrag(hit),
      hit,
      target: this.hoverTone === "add" ? "cell" : "hitCell",
      replanted: false,
      modifiers,
      moved: false,
      keyboardOffset: [0, 0, 0],
    };
  }

  /**
   * The two rays and the one layer a box or a move is dragged out on.
   *
   * The press ray is kept rather than only the cell it resolved to, because a
   * drag that started over nothing has to be able to say where its first corner
   * was once a layer turns up -- see `PlaneDrag.adopt`. The press *point* and
   * the map go with it, which is what lets that method refuse a re-planing the
   * hand has already moved past, or one whose anchor lands off the world.
   */
  private beginDrag(hit: EditHit | null): PlaneDrag {
    return new PlaneDrag(
      this.raycaster.ray.clone(),
      hit ? { cell: this.targetCell(hit), normal: this.hitNormal, settled: hit.onSurface } : null,
      this.pendingPointer ? { ...this.pendingPointer } : null,
      this.mapGrid,
    );
  }

  /**
   * One more step of a continuous stroke, if it has earned one.
   *
   * The two halves of the loop this closes are worth naming. Placing samples
   * the *locked plane* instead of the scene, so a block the stroke just put
   * down cannot decide where the next one goes; erasing and painting still need
   * a real actor under the ray, but only one on the layer the stroke started
   * from, so a drag cannot tunnel into what it has just uncovered. `Stroke`
   * itself refuses a pointer that has not moved or entered another raw cell;
   * the app's sampler reconstructs and deduplicates the full brush path.
   */
  private advanceStroke(
    stroke: Stroke,
    modifiers: EditModifiers,
    hit: EditHit | null,
    pointerX: number,
    pointerY: number,
    cameraChanged = false,
  ): void {
    const cell = stroke.cellFor(this.raycaster.ray);
    if (!cell || !stroke.sample(pointerX, pointerY, cell, cameraChanged)) return;
    // Published even when the downstream sampler has already emitted this
    // cell. Its interpolation endpoint must still follow a reversal or turn,
    // and the live preview must remain on the plane fixed by the press.
    this.callbacks.onEditDrag?.({ kind: "stroke", cell: [...cell], planeAxis: stroke.axis });
    if (this.hoverTone === "add") {
      this.callbacks.onEditPick?.({
        id: null,
        cell,
        hitCell: cell,
        onSurface: true,
        planeAxis: stroke.axis,
      }, modifiers);
      return;
    }
    // Paint and erase resolve actors from this locked cell in the model. The
    // real hit remains useful for the exact actor under the pointer, but it can
    // disappear after the preceding sample without letting the stroke tunnel.
    this.callbacks.onEditPick?.({
      id: hit && stroke.holds(hit.hitCell) ? hit.id : null,
      cell,
      hitCell: cell,
      onSurface: true,
      planeAxis: stroke.axis,
    }, modifiers);
  }

  private showRegion(): void {
    const gesture = this.gesture;
    if (gesture?.kind !== "region") return;
    if (gesture.moved) this.refreshRegionBox();
    // Reported even with no box in it: a drag that has not found its layer yet
    // is still a drag, and Page Up and Page Down belong to it either way.
    this.callbacks.onEditDrag?.({
      kind: "region",
      box: gesture.moved ? this.regionOf(gesture) : null,
      moved: gesture.moved,
      awaitingSecondPoint: false,
      replanted: gesture.replanted,
    });
  }

  /**
   * The box a region gesture actually covers.
   *
   * Clipped to the map here rather than only where it is applied, so that the
   * outline, the readout in the status bar and what finally lands are all the
   * same box. A drag that runs off the edge of the map should stop drawing
   * where the map stops, not promise cells that will be quietly dropped.
   */
  private regionOf(gesture: Extract<Gesture, { kind: "region" }>): CellBox | null {
    const box = this.rawRegionOf(gesture.drag);
    return box ? this.boxWithKeyboardOffset(box, gesture.keyboardOffset) : null;
  }

  private rawRegionOf(drag: PlaneDrag): CellBox | null {
    const box = drag.box;
    return box && this.mapGrid ? clipBox(box, this.mapGrid) : box;
  }

  private showHover(hit: EditHit | null): void {
    if (!hit) {
      this.gizmos.setHover(null, this.hoverTone);
      this.ghost.showRecordPrefix(ghostVisible(this.ghostTargetValid ?? false, this.ghostPersistentCount));
      return;
    }
    // A face on the edge of the map has an adjacent cell outside it, and the
    // game will not build there. Saying so with the outline is the whole
    // feedback a builder gets: the alternative is a click that does nothing.
    const tone = this.toneFor(hit);
    this.ghost.showRecordPrefix(ghostVisible(this.ghostTargetValid ?? this.canShowGhostAt(hit), this.ghostPersistentCount));
    // A stroke is locked to the plane chosen on pointer-down. Its brush outline
    // is the authoritative preview; a live raycast may already be on another
    // layer and must not advertise an Actor the stroke will not edit.
    if (this.gesture?.kind === "stroke") {
      this.gizmos.setHover(null, tone);
      return;
    }
    // Paint and erase may act on an exact raycast Actor in addition to the cell
    // footprint, so keep its full bounds visible beside a multi-cell outline.
    if (this.brushOutline && (this.hoverTone === "add" || hit.id === null)) {
      this.gizmos.setHover(null, tone);
      return;
    }
    // While a box is being dragged out it already says what is about to happen,
    // and a second outline nested inside it only competes with it. A drag still
    // looking for its layer has no box, and the hover is all there is to see.
    // The *standing* box is not the same case: it is not what the next click
    // does, so the cell outline still has something to say over it.
    if (this.regionOutline || this.gesture?.kind === "region" || this.pointRegion) {
      this.gizmos.setHover(null, tone);
      return;
    }
    // Adding outlines the cell that would be filled; every other tool outlines
    // the actor it would act on, which for a prefab is not a cell at all.
    const target = this.hoverTone === "add" ? hit.cell : hit.hitCell;
    if (this.hoverTone !== "add" && hit.id !== null && this.boundsOf(hit.id, this.hoverBox)) {
      this.gizmos.setHover(this.hoverBox, tone);
    } else if (this.hoverTone === "add" || hit.id === null) {
      const bounds = boxBounds(cellBox(target, target));
      this.hoverBox.min.set(bounds.min[0], bounds.min[1], bounds.min[2]);
      this.hoverBox.max.set(bounds.max[0], bounds.max[1], bounds.max[2]);
      this.gizmos.setHover(this.hoverBox, tone);
    } else {
      this.gizmos.setHover(null, tone);
    }
  }

  /** Illegal placement previews are removals visually, even for broad brushes. */
  private toneFor(hit: EditHit | null): HoverTone {
    return this.hoverTone === "add" && hit && this.mapGrid !== null && !withinGrid(hit.cell, this.mapGrid)
      ? "remove"
      : this.hoverTone;
  }

  /** A locked place stroke owns its validity even if the live ray moves layers. */
  private brushTone(): HoverTone {
    if (this.hoverTone !== "add" || this.brushTargetValid === null) return this.toneFor(this.lastHover);
    return this.brushTargetValid ? "add" : "remove";
  }

  /** Where the ghost has to stand right now, for the app to encode one. */
  get hoveredCell(): Cell | null { return this.lastHover?.cell ?? null; }

  setGridVisible(value: boolean): void {
    this.grid.setVisible(value);
    this.gizmos.setGridVisible(value);
  }
  /**
   * Which footprint the build grid marks out.
   *
   * Separate from `setEditing`, which also carries a grid: the helper marks the
   * buildable area whether or not anything is being edited, and it is the
   * clearest thing on screen saying how big the map actually is.
   */
  setMapGrid(grid: MapGrid): void {
    this.homeGrid = grid;
    this.grid.setGrid(grid);
  }
  setNavmeshVisible(value: boolean): void {
    this.navmeshVisible = value;
    this.navmesh.setVisible(value && !this.prefabStageActive);
  }
  setZeroScaleGlassVisible(value: boolean): void {
    this.zeroScaleGlassVisible = value;
    this.overlay?.setZeroScaleGlassVisible(value);
    this.invalidation.invalidateGeometry();
  }
  /** The 绑定关系 lines between connected actors (套件 pairs, patrol groups, orphans). */
  setLinksVisible(value: boolean): void {
    this.gizmos.setLinksVisible(value);
  }

  setActorsVisible(value: boolean): void {
    if (this.actorsVisible === value) return;
    this.actorsVisible = value;
    this.actors.setVisible(value && !this.prefabStageActive);
    this.overlay?.setVisible(value);
    this.airWallPreview?.setVisible(value);
    this.voxels?.setVisible(value && !this.prefabStageActive);
    this.invalidation.invalidateGeometry();
  }
  setPrefabStageActive(value: boolean): void {
    if (this.prefabStageActive === value) return;
    if (this.hasActiveEditGesture()) this.abortGesture();
    this.prefabStageActive = value;
    this.actors.setVisible(this.actorsVisible && !value);
    this.overlay?.setVisible(this.actorsVisible);
    this.airWallPreview?.setVisible(this.actorsVisible && !value);
    this.voxels?.setVisible(this.actorsVisible && !value);
    this.navmesh.setVisible(this.navmeshVisible && !value);
    if (value) this.setGhost(null);
    this.invalidation.invalidateGeometry();
    this.updateDepthPass();
    this.invalidateHover();
  }
  get navmeshAvailable(): boolean { return this.navmesh.available; }
  get speed(): number { return this.controls.currentSpeed; }

  // 中文：虚拟按键的相机接口（VirtualCameraHost）：全部仅由触摸覆盖层驱动。
  setVirtualMove(x: number, z: number): void {
    this.virtualMoveX = x;
    this.virtualMoveZ = z;
    this.controls.setVirtualMove(x, z);
  }

  setVirtualVertical(y: number): void {
    this.virtualVertical = y;
    this.controls.setVirtualVertical(y);
  }

  private setVirtualBoost(on: boolean): void {
    this.virtualBoost = on;
    this.controls.setVirtualBoost(on);
  }

  setVirtualStickActive(active: boolean): void {
    this.virtualStickActive = active;
    this.controls.setStickLookActive(active);
  }

  virtualLook(deltaX: number, deltaY: number): void {
    this.controls.lookBy(deltaX, deltaY, VIRTUAL_PAD_LOOK_GAIN);
  }

  nudgeCameraSpeed(steps: number): void { this.controls.nudgeSpeed(steps); }

  /** Re-seat the overlay's held state on a freshly built controller. */
  private applyVirtualCameraState(): void {
    this.controls.setVirtualMove(this.virtualMoveX, this.virtualMoveZ);
    this.controls.setVirtualVertical(this.virtualVertical);
    this.controls.setVirtualBoost(this.virtualBoost);
    this.controls.setStickLookActive(this.virtualStickActive);
  }
  /** Whether the live context got the GPU it asked for. Diagnostics and e2e. */
  get gpuAccelerated(): boolean { return this.accelerated; }

  /**
   * Adopt the durable viewer preferences.
   *
   * Called once at construction and again whenever the settings page writes, so
   * it has to be idempotent and cheap: the pixel ratio is the one field whose
   * setter reallocates the drawing buffer, so it is compared before assignment.
   *
   * Three inputs are exceptions to cheap for the same reason: the GPU policy,
   * `gpuAcceleration`, and whether antialiasing is on at all are fixed at
   * context creation, so changing their effective values costs a renderer.
   * Acceleration is also the one preference the machine can veto -- with no
   * hardware adapter behind the browser the flag is honoured as "off", and
   * everything it gates goes with it, the quality settings below included.
   */
  // 中文：应用查看器设置；需重建渲染器时先销毁旧实例。
  applySettings(settings: ViewerSettings): void {
    const request = rendererRequest(settings);
    const rebuilt = !sameRendererRequest(request, this.rendererRequest);
    if (rebuilt) this.rebuildRenderer(request);
    const accelerated = this.accelerated;
    this.frameOnLoad = settings.frameOnLoad;
    this.controls.setSpeed(settings.moveSpeed);
    this.controls.setBoostMultiplier(settings.boostMultiplier);
    this.controls.setSensitivity(settings.pointerSensitivity);
    this.controls.setInvertY(settings.invertPointerY);
    this.axes.setVisible(settings.showAxes);
    if (this.camera.fov !== settings.fieldOfView) {
      this.camera.fov = settings.fieldOfView;
      this.camera.updateProjectionMatrix();
    }
    this.renderer.setClearColor(settings.backgroundColor, 1);
    // Before the chain is switched on, so that turning bloom on builds it at the
    // wanted quality rather than at the last one and then again.
    this.post.setQuality({
      samples: accelerated ? settings.antialiasing : 0,
      bloomScale: settings.bloomScale,
    });
    this.bloom = settings.bloom;
    this.post.setBloomEnabled(settings.bloom);
    this.post.setColorGrading(settings.colorGrading);
    // The chain itself is wanted whenever there is a GPU to run it on: with the
    // game's pipeline up it carries the vignette and the film curve as well as
    // the glow, and neither of those is a preference in the game either.
    this.post.setEnabled(accelerated);
    this.softParticles = settings.softParticles;
    const relight = settings.gameRendering !== this.gameRendering
      || settings.shadowResolution !== this.shadowResolution
      || settings.ambientOcclusion !== this.ambientOcclusion;
    this.gameRendering = settings.gameRendering;
    this.shadowResolution = settings.shadowResolution;
    this.ambientOcclusion = settings.ambientOcclusion;
    // Nothing to relight and nothing to rebuild: the fade is three shared
    // uniforms every lit material already carries, so this reaches the whole
    // map on the next frame.
    setReflectionsEnabled(settings.screenSpaceReflections && settings.gameRendering);
    if (this.anisotropy !== settings.anisotropy) {
      this.anisotropy = settings.anisotropy;
      // Sampler state travels with an upload, so this is the one quality setting
      // whose change costs the texture library a re-upload; `applyAnisotropy`
      // skips the textures already at the wanted value.
      if (this.textures) this.applyAnisotropy(this.textures);
      if (this.environmentLibrary) this.sharpen(this.environmentLibrary.byPath);
    }
    const pixelRatio = accelerated
      ? Math.min(window.devicePixelRatio || 1, settings.pixelRatioCap)
      : COMPATIBILITY_PIXEL_RATIO;
    if (this.renderer.getPixelRatio() !== pixelRatio) {
      this.renderer.setPixelRatio(pixelRatio);
      this.post.setSize(Math.max(1, this.viewportWidth), Math.max(1, this.viewportHeight));
      this.invalidation.resized();
    }
    // Acceleration and the soft-particle preference gate the prepass, and the
    // pixel ratio decides how large it is, so it is re-evaluated after all three
    // have settled. Anything that changes what the game's pipeline is doing goes
    // through the one place that owns it, which re-evaluates the prepass itself.
    if (relight || rebuilt) this.applySkyLighting();
    else this.updateDepthPass();
    // The new renderer knows nothing about the viewport, and its loop was
    // stopped for the swap; `resize` sizes it and draws the first frame.
    if (rebuilt) {
      this.resize();
      this.animate();
    }
  }

  /** What the actor batch built, for diagnostics and end-to-end checks. */
  get actorStats(): { instances: number; assets: number; layers: number; texturedLayers: number; markers: number } {
    return {
      instances: this.actors.instanceCount,
      assets: this.actors.assetCount,
      layers: this.actors.layerCount,
      texturedLayers: this.actors.texturedLayerCount,
      markers: this.actors.markerCount,
    };
  }

  /** Publish coarse voxel lifecycle counters without retaining controller internals globally. */
  private publishVoxelDiagnostics(): void {
    const voxels = this.voxels;
    const dataset = this.renderer.domElement.dataset;
    dataset.gpuAccelerated = String(this.accelerated);
    dataset.voxelActors = String(voxels?.actorCount ?? 0);
    dataset.voxelChunks = String(voxels?.activeChunkCount ?? 0);
    dataset.voxelExpectedChunks = String(voxels?.expectedChunkCount ?? 0);
    dataset.voxelPages = String(voxels?.activePageCount ?? 0);
    dataset.pendingUploadBytes = String(voxels?.pendingUploadBytes ?? 0);
    dataset.pendingVoxelGroups = String(voxels?.pendingGroupCount ?? 0);
    dataset.pendingVoxelMeshes = String(voxels?.pendingMeshCount ?? 0);
    dataset.staleVoxelChunks = String(voxels?.staleChunkCount ?? 0);
    dataset.shadowPassDraws = String(this.shadowPassDraws);
    dataset.depthPassDraws = String(this.depthPassDraws);
    dataset.aoPassDraws = String(this.aoPassDraws);
    dataset.voxelAuxPassRefreshes = String(this.voxelAuxPassRefreshes);
    dataset.immediateEditGeometryRefreshes = String(this.immediateEditGeometryRefreshes);
    dataset.geometryRevision = String(this.invalidation.revisions.geometry);
    dataset.voxelEditJobActive = String(this.voxelEditJobActive);
    dataset.voxelSettled = String(voxels?.settled ?? true);
  }

  // 中文：回到默认/预制体舞台视角。
  home(): void {
    if (this.prefabStageActive) {
      const bounds = this.overlay?.worldBounds(this.scratchBox) ?? null;
      if (bounds) {
        bounds.getCenter(this.scratchCenter);
        bounds.getSize(this.scratchExtent);
        this.focusOn(
          this.scratchCenter,
          Math.hypot(this.scratchExtent.x, this.scratchExtent.y, this.scratchExtent.z) / 2,
        );
      }
      return;
    }
    const pose = homeCameraPose(this.homeGrid);
    this.placeCamera(pose.position, pose.target);
    const bounds = this.drawnBounds();
    if (bounds) fitClipPlanes(this.camera, bounds);
  }

  /**
   * What is actually on screen.
   *
   * The manifest's scene bounds describe the placeholder box geometry, which is
   * no longer what the batch contains; they are the fallback for a map whose
   * actors have not been built into anything yet.
   */
  private drawnBounds(): Bounds | null {
    if (this.prefabStageActive) {
      const overlay = this.overlay?.worldBounds(this.scratchBox) ?? null;
      return overlay ? { min: overlay.min.toArray(), max: overlay.max.toArray() } : null;
    }
    const drawn = this.actors.worldBounds();
    if (drawn && !drawn.isEmpty()) return { min: drawn.min.toArray(), max: drawn.max.toArray() };
    return this.sceneBounds;
  }

  /** Where the camera stands now, in the form `restoreCamera` takes it back. */
  cameraPose(): CameraPose {
    const ahead = this.camera.getWorldDirection(this.cameraTargetPosition);
    // The stored target only answers while the camera still looks at it. An FPS
    // controller keeps no target of its own: one step or one turn leaves the point
    // behind, and reporting it would describe a view nobody is looking at.
    const toTarget = new Vector3().subVectors(this.cameraTarget, this.camera.position);
    const aimed = this.cameraTargetSet
      && toTarget.lengthSq() > 0
      && ahead.dot(toTarget.normalize()) > 0.9999;
    const target = aimed
      ? this.cameraTarget
      : ahead.multiplyScalar(10).add(this.camera.position);
    return { position: this.camera.position.toArray(), target: target.toArray() };
  }

  /**
   * Put the camera back on a view it held before.
   *
   * The clip planes are refitted rather than restored, because they are a fact
   * about the map now being drawn: the same pose over a map of a different size
   * needs different planes.
   */
  restoreCamera(pose: CameraPose): void {
    this.placeCamera(pose.position, pose.target);
    const bounds = this.drawnBounds();
    if (bounds) fitClipPlanes(this.camera, bounds);
  }

  /**
   * Draw the current view and read it back as an image.
   *
   * The read happens in the same task as the draw on purpose: the viewport
   * renderer runs without `preserveDrawingBuffer`, so the browser may clear the
   * buffer once the frame is composited and a deferred read comes back blank.
   * The camera aspect is temporarily matched to the requested image, so a
   * square request does not stretch the view, and is restored before returning.
   */
  // 中文：同步绘制一帧并导出为 JPEG/PNG，供 MCP 截图使用。
  captureView(options: CaptureViewOptions = {}): CapturedView {
    const source = this.renderer.domElement;
    const width = Math.max(64, Math.round(options.width ?? 960));
    const height = Math.max(64, Math.round(options.height ?? 540));
    const previousAspect = this.camera.aspect;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    // Everything below runs on a temporarily reshaped camera, so the restore is in
    // a `finally`: one throw from the render chain would otherwise leave the whole
    // viewport stretched, with nothing pointing at the cause.
    try {
      this.camera.updateMatrixWorld();
      this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
      // The offscreen depth/shadow passes are cached against a camera revision, so a capture
      // taken right after a move has to publish that move before it asks for them.
      this.trackCameraChanges();
      this.actors.updateCulling(this.camera);
      this.overlay?.updateCulling(this.camera);
      this.airWallPreview?.updateCulling(this.camera);
      this.gizmos.faceCamera(this.camera, this.viewportHeight);
      this.preview.follow(this.camera);
      this.drawSunShadows();
      this.drawSceneDepth();
      this.post.render();

      const target = document.createElement("canvas");
      target.width = width;
      target.height = height;
      const context = target.getContext("2d");
      if (!context) throw captureFailure("浏览器无法创建 2D 画布。");
      context.drawImage(source, 0, 0, width, height);

      const format = options.format === "png" ? "png" : "jpeg";
      const mimeType = `image/${format}`;
      const quality = Math.min(Math.max(options.quality ?? 0.72, 0.1), 1);
      return { data_url: target.toDataURL(mimeType, quality), mime_type: mimeType, width, height };
    } finally {
      this.camera.aspect = previousAspect;
      this.camera.updateProjectionMatrix();
      // Leave the caches knowing the viewport aspect is back, so the next frame is not stale.
      this.trackCameraChanges();
    }
  }

  // 中文：把相机聚焦到当前选中的 actor。
  focusSelection(): void {
    if (this.selectedIndex === null || this.selectionBounds.isEmpty()) return;
    this.selectionBounds.getCenter(this.scratchCenter);
    this.selectionBounds.getSize(this.scratchExtent);
    this.focusOn(this.scratchCenter, Math.hypot(this.scratchExtent.x, this.scratchExtent.y, this.scratchExtent.z) / 2);
  }

  /** Look at one world position from far enough back to frame `radius`. */
  focusOn(center: Vector3, radius: number): void {
    this.controls.focus(center.clone(), Math.max(radius, SELECTION_MIN_FOCUS_RADIUS));
  }

  /**
   * Put the camera exactly here, looking exactly there.
   *
   * For reproducing a reported view: a screenshot's status bar carries the
   * camera position, and a bug that only shows from one angle is otherwise
   * hunted by flying around until it reappears.
   */
  placeCamera(position: [number, number, number], target: [number, number, number]): void {
    this.cameraTarget.set(...target);
    this.cameraTargetSet = true;
    this.controls.placeAt(new Vector3(...position), this.cameraTarget);
  }

  // 中文：射线拾取 actor：体素与自由 actor 取更近者并高亮选中框。
  private pick(event: Pick<PrimaryPointerInput, "clientX" | "clientY">): void {
    if (!this.actorBuffer || this.controls.isDragging) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const voxelHit = this.prefabStageActive ? null : this.voxels?.raycast(this.raycaster.ray) ?? null;
    const freeHit = this.freeActors.raycastNearest(
      this.raycaster.ray,
      voxelHit?.distance ?? Number.POSITIVE_INFINITY,
      this.prefabStageActive ? (id) => this.overlay?.has(id) === true : undefined,
    );
    const recordIndex = freeHit?.id ?? voxelHit?.id;
    if (recordIndex === undefined || !this.boundsOf(recordIndex, this.scratchBox)) {
      this.clearSelection();
      return;
    }
    this.selectedIndex = recordIndex;
    this.outlineViewSelection(this.scratchBox);
    // Only a record of the loaded file has an inspector row. Placed actors
    // run negative and projected Prefab members sit far past the record
    // count, so both are picked and outlined but described as nothing.
    const recordCount = readActorHeader(this.actorBuffer).count;
    this.callbacks.onSelection(recordIndex >= 0 && recordIndex < recordCount
      ? readActorRecord(this.actorBuffer, recordIndex)
      : null);
    this.callbacks.onViewPick?.(recordIndex);
  }

  /**
   * Widen the read-only pick's outline to a whole authoring owner.
   *
   * The picker hits one actor; an Object or Prefab instance is selected and
   * hidden as a unit, so its outline (and what F frames) should be the union.
   */
  setViewSelectionGroup(ids: readonly number[]): void {
    if (this.selectedIndex === null) return;
    const union = new Box3();
    const member = new Box3();
    for (const id of ids) {
      if (this.boundsOf(id, member)) union.union(member);
    }
    if (union.isEmpty()) return;
    this.outlineViewSelection(union);
  }

  /** Drop the read-only pick, e.g. once the 临时显示开关 has hidden it. */
  clearViewSelection(): void {
    if (this.selectedIndex !== null || this.selection.visible) this.clearSelection();
  }

  private outlineViewSelection(bounds: Box3): void {
    this.scratchBox.copy(bounds);
    this.scratchBox.getCenter(this.scratchCenter);
    this.scratchBox.getSize(this.scratchExtent);
    // A hair larger than the asset so the outline reads against its own faces,
    // and never degenerate for a flat asset such as a plane or a decal.
    this.scratchExtent.set(
      Math.max(this.scratchExtent.x, SELECTION_MIN_EXTENT) * SELECTION_INFLATE,
      Math.max(this.scratchExtent.y, SELECTION_MIN_EXTENT) * SELECTION_INFLATE,
      Math.max(this.scratchExtent.z, SELECTION_MIN_EXTENT) * SELECTION_INFLATE,
    );
    this.selectionMatrix
      .makeTranslation(this.scratchCenter.x, this.scratchCenter.y, this.scratchCenter.z)
      .scale(this.scratchExtent);
    this.selection.matrix.copy(this.selectionMatrix);
    this.selection.matrixAutoUpdate = false;
    this.selection.matrixWorldNeedsUpdate = true;
    this.selection.visible = true;
    this.selectionBounds.copy(this.scratchBox);
  }

  private clearSelection(): void {
    this.selectedIndex = null;
    this.selectionBounds.makeEmpty();
    this.selection.visible = false;
    this.callbacks.onSelection(null);
    this.callbacks.onViewPick?.(null);
  }

  /** Advance the camera revision only when a pass-visible matrix really moved. */
  // 中文：仅在相机矩阵真变化时递增相机版本号。
  private trackCameraChanges(): void {
    const unchanged = this.cameraSnapshotReady
      && this.cachedViewMatrix.equals(this.camera.matrixWorldInverse)
      && this.cachedProjectionMatrix.equals(this.camera.projectionMatrix);
    if (unchanged) return;
    this.cachedViewMatrix.copy(this.camera.matrixWorldInverse);
    this.cachedProjectionMatrix.copy(this.camera.projectionMatrix);
    this.cameraSnapshotReady = true;
    this.invalidation.invalidateCamera();
  }

  private get animatedAppearance(): boolean {
    return this.actorsVisible && (this.actors.needsAnimation || (this.overlay?.needsAnimation ?? false));
  }

  private resetVoxelAuxPassState(): void {
    this.voxelAuxPassDirty = false;
    this.lastVoxelAuxPassRefreshAt = Number.NEGATIVE_INFINITY;
    this.lastVoxelCommitAt = Number.NEGATIVE_INFINITY;
  }

  /** Upload voxel work every frame, but rebuild its cached passes at a bounded cadence. */
  private flushVoxelFrame(now: number): void {
    const voxels = this.voxels;
    const result = voxels?.flushFrame();
    if (result && result.committedTransactions.length > 0) {
      this.voxelAuxPassDirty = true;
      this.lastVoxelCommitAt = now;
    }
    if (!this.voxelAuxPassDirty) return;

    const intervalElapsed = now - this.lastVoxelAuxPassRefreshAt >= VOXEL_AUX_PASS_REFRESH_INTERVAL_MS;
    const settledAndQuiet = !this.voxelEditJobActive
      && (voxels?.settled ?? true)
      && now - this.lastVoxelCommitAt >= VOXEL_AUX_PASS_SETTLE_QUIET_MS;
    if (!intervalElapsed && !settledAndQuiet) return;
    this.invalidation.invalidateGeometry();
    this.voxelAuxPassRefreshes += 1;
    this.voxelAuxPassDirty = false;
    this.lastVoxelAuxPassRefreshAt = now;
  }

  /** Keep streamed editor chunks inside one auxiliary-pass refresh window. */
  setEditJobActive(value: boolean): void {
    this.voxelEditJobActive = value;
    if (value) this.cancelPointRegion();
  }

  /**
   * Match the drawing buffer to the container.
   *
   * The canvas is sized by CSS while its buffer is sized here, so a panel
   * collapsing changes the two at different moments. `setSize` also reallocates
   * and clears the buffer; leaving the repaint to the next animation frame
   * shows the old image stretched, then a blank flash. `ResizeObserver` runs
   * before paint, so rendering right here lands correct pixels in the very
   * frame that changed the layout.
   */
  // 中文：同步绘制缓冲到容器尺寸，并立即重绘以避免闪烁。
  private resize(): void {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    if (width === this.viewportWidth && height === this.viewportHeight) return;
    this.viewportWidth = width;
    this.viewportHeight = height;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.post.setSize(width, height);
    this.invalidation.resized();
    this.camera.updateMatrixWorld();
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
    this.trackCameraChanges();
    this.actors.updateCulling(this.camera);
    this.overlay?.updateCulling(this.camera);
    this.updateDepthPass();
    if (!this.disposed && !this.contextLost) {
      this.drawSunShadows();
      this.drawSceneDepth();
      this.post.render();
    }
  }

  // 中文：每帧主循环：相机、剔除、体素上传、悬停、阴影与后处理。
  private animate = (): void => {
    if (this.disposed) return;
    this.animationFrame = requestAnimationFrame(this.animate);
    const delta = Math.min(this.clock.getDelta(), 0.05);
    this.controls.update(delta, this.cameraMovementEnabled());
    // The renderer would settle these on its way into the frame, but the culler
    // has to see where the camera is *now*: culling against the matrices the
    // last frame left behind drops a chunk at the edge of the screen for as
    // long as the camera keeps turning towards it.
    this.camera.updateMatrixWorld();
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
    this.trackCameraChanges();
    // Before the hover as well as before the draw: what a ray can hit is what
    // is being drawn, and an instance the culler has just put away is one the
    // raycast no longer has to consider.
    this.actors.updateCulling(this.camera);
    this.overlay?.updateCulling(this.camera);
      this.airWallPreview?.updateCulling(this.camera);
    // Worker results are uploaded under a strict byte/time budget so a large
    // edit cannot turn one frame into an unbounded GPU transfer.
    this.flushVoxelFrame(performance.now());
    // The sky is a backdrop, so it travels with the eye rather than standing
    // somewhere the camera could leave behind.
    this.preview.follow(this.camera);
    // Before the draw, so a hovered outline lands in the same frame as the
    // pointer move that produced it.
    this.updateHover();
    // After it, so the handles are scaled about wherever the box has just been
    // pushed to rather than about where it was last frame.
    this.gizmos.faceCamera(this.camera, this.viewportHeight);
    // The scrolling surfaces read one shared clock, so it is advanced with the
    // camera rather than per material.
    advanceActorTime(delta);
    this.invalidation.beginFrame(delta > 0 && this.animatedAppearance);
    // Before the scene pass, and necessarily: the fade reads the depth of the
    // geometry the scene pass is about to draw over, and both the shadow and
    // the occlusion are already applied by the time it draws.
    this.drawSunShadows();
    this.drawSceneDepth();
    this.post.render();
    this.frames += 1;
    const now = performance.now();
    if (now - this.lastMetricsAt >= 500) {
      const elapsed = Math.max(now - this.lastMetricsAt, 1);
      const position = this.camera.position;
      // From the scene pass rather than from the renderer: a composer chain
      // ends on a full-screen quad, and `renderer.info` only remembers that.
      const drawn = this.post.drawStats;
      this.callbacks.onMetrics({
        fps: this.lastMetricsAt === 0 ? 0 : Math.round(this.frames * 1000 / elapsed),
        drawCalls: drawn.calls,
        triangles: drawn.triangles,
        visibleChunks: this.actors.visibleChunkCount,
        totalChunks: this.actors.totalChunks,
        camera: [position.x, position.y, position.z],
      });
      this.publishVoxelDiagnostics();
      this.frames = 0;
      this.lastMetricsAt = now;
    }
  };

  /**
   * Point the scene at a radiance map built by the current renderer.
   *
   * Without one, `MeshStandardMaterial` has nothing to reflect: metalness reads
   * entirely from the environment, so metal comes out black and the glass, whose
   * base colour is nearly black by design, disappears altogether.
   *
   * With a sky preview up the room is tinted the sky's own colour, the same one
   * the ambient light takes, so that a reflection and a diffuse response cannot
   * end up under different skies.
   *
   * With the game's pipeline on it is not a room at all but the level's own HDR
   * probe, which is both the reflection and the ambient -- the hemisphere light
   * is turned off for it. The synthetic room is still the answer when the probe
   * cannot be uploaded, which on a browser without BPTC it cannot: BC6H is the
   * one format in the libraries that has no fallback, because a half-float sky
   * has nothing to be re-encoded into.
   */
  /**
   * The cosine-weighted mean radiance of the sky light's own cube, measured.
   *
   * Null until a preset with a cube is up, and null again on a context that
   * will not read a half-float target back -- the rig keeps its own fallback
   * for both. Held rather than measured per relight: it costs one small draw
   * and one `readPixels`, which is a synchronous stall, and it only changes
   * when the cube does.
   */
  private probeRadiance: ProbeRadiance | null = null;

  private applyEnvironment(): void {
    this.environment?.dispose();
    const sky = this.preview.skyVisible ? this.preview.sky : null;
    const probe = this.gamePost && sky ? this.skyProbe(sky) : null;
    // Before the map is generated from it, and off the raw cube: what the
    // ambient wants is the probe's own brightness, with the level's own
    // `LightColor` and its two intensities applied on top by the rig rather
    // than counted twice here.
    this.probeRadiance = probe?.cube ? measureProbeRadiance(this.renderer, probe.cube) : null;
    this.environment = probe
      ? createProbeEnvironment(this.renderer, probe)
      : createEnvironment(this.renderer, skyAmbientTint(sky));
    this.scene.environment = this.environment;
  }

  /** Everything the level says about the probe, once its cube has been found. */
  private skyProbe(sky: EnvironmentSkyPreset): RadianceProbe | null {
    const light = sky.skyLight;
    const cube = light?.cubemap ? this.environmentLibrary?.cubesByPath.get(light.cubemap) ?? null : null;
    if (!light || !cube) return null;
    return {
      cube,
      tint: skyAmbientColor(sky),
      intensity: light.intensity,
      angle: light.cubemapAngle,
      lowerHemisphere: light.replaceLowerHemisphere && light.lowerHemisphere
        ? new Color(light.lowerHemisphere[0], light.lowerHemisphere[1], light.lowerHemisphere[2])
        : light.replaceLowerHemisphere
          ? new Color(0, 0, 0)
          : null,
    };
  }

  // 中文：释放渲染器、Worker、图层与监听器。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.animationFrame);
    this.resizeObserver.disconnect();
    this.abortGesture();
    this.detachCanvas();
    window.removeEventListener("keydown", this.onKeyDown);
    this.unsubscribeVirtualInput();
    this.controls.dispose();
    this.post.dispose();
    this.depth.dispose();
    this.shadows.dispose();
    this.occlusion.dispose();
    clearSceneDepth();
    this.environment?.dispose();
    this.environment = null;
    this.scene.environment = null;
    this.actors.disposeResources();
    this.overlay?.dispose();
    this.overlay = null;
    this.voxels?.dispose();
    this.voxels = null;
    this.freeActors.clear();
    this.freePlacementSurfaces.clear();
    this.sourceFreeActorIds.clear();
    this.ghost.disposeResources();
    this.airWallPreview?.dispose();
    this.gizmos.dispose();
    this.navmesh.dispose();
    this.grid.dispose();
    this.axes.dispose();
    this.preview.dispose();
    this.selection.geometry.dispose();
    (this.selection.material as LineBasicMaterial).dispose();
    this.renderer.dispose();
  }
}
