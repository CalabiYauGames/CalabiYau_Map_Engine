import {
  BatchedMesh,
  BoxGeometry,
  Clock,
  EdgesGeometry,
  LineBasicMaterial,
  LineSegments,
  Box3,
  Matrix3,
  Matrix4,
  PerspectiveCamera,
  Plane,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
  type Texture,
} from "three";
import type { ActorRecord, Bounds, ViewerMetrics } from "../api/contracts";
import { readActorRecord } from "../data/ActorRecordReader";
import type { AssetLookup } from "../api/loadAssetMap";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { MeshLibrary } from "../api/loadMeshLibrary";
import type { TextureLibrary } from "../api/loadTextureLibrary";
import type { LoadedScene } from "../data/loadScene";
import type { MapGrid } from "../data/mapGrid";
import { boxBounds, cellAt, cellBox, cellFromHit, cellsEqual, clipBox, withinGrid, type Cell, type CellBox } from "../editor/cells";
import { Stroke, LayerPlane, type EditDrag, type EditDragMode } from "../editor/drag";
import type { OverlayArtifact } from "../editor/overlay";
import { DEFAULT_SETTINGS, type ViewerSettings } from "../state/settingsStore";
import { decodeActors } from "../workers/decodeActors";
import type { DecodeResult } from "../workers/sceneDecoder.types";
import { ActorBatch, DEPTH_PREPASS_LAYER } from "./actors/ActorBatch";
import { advanceActorTime, clearSceneDepth, setSceneDepth } from "./actors/ActorMaterial";
import { FreeCameraController } from "./camera/FreeCameraController";
import { frameBounds } from "./camera/frameBounds";
import { createRenderer } from "./createRenderer";
import { EditGizmos, type HoverTone } from "./edit/EditGizmos";
import { createEnvironment } from "./environment";
import { gpuAccelerationAvailable } from "./gpuSupport";
import { AxesLayer } from "./helpers/AxesLayer";
import { GridLayer } from "./helpers/GridLayer";
import { createSceneLights } from "./lighting";
import { NavMeshLayer } from "./navmesh/NavMeshLayer";
import { ScenePost } from "./postprocess";
import { SceneDepth } from "./SceneDepth";

/** How solid the placement preview is drawn. */
const GHOST_OPACITY = 0.55;

// The placeholder box, used when a picked instance has no bounds to read.
const SELECTION_FALLBACK_CENTER = new Vector3(0, 0.5, 0);
const SELECTION_FALLBACK_SIZE = new Vector3(1, 1, 1);
const SELECTION_MIN_EXTENT = 0.02;
const SELECTION_INFLATE = 1.03;
const SELECTION_MIN_FOCUS_RADIUS = 0.25;

/**
 * Anisotropy the ground and wall maps are sampled with.
 *
 * A floor seen down its own plane is where trilinear filtering gives up, and
 * these maps tile several times per block, so the far half of every room was
 * grey mush. Eight is where the returns flatten on the tiling patterns this map
 * uses, and it is capped by what the device actually supports.
 *
 * A software rasteriser pays for every one of those samples out of the frame
 * budget, so the compatibility path drops back to plain trilinear.
 */
const TEXTURE_ANISOTROPY = 8;
const COMPATIBILITY_ANISOTROPY = 1;

/**
 * Pixel ratio ceiling while running without acceleration.
 *
 * The cost of a fragment is what changes when the CPU is drawing, and a 2x
 * ratio is four times the fragments. The preference's own cap is ignored
 * rather than clamped so that turning acceleration back on restores it.
 */
const COMPATIBILITY_PIXEL_RATIO = 1;


export interface SceneControllerCallbacks {
  onMetrics(metrics: ViewerMetrics): void;
  onSelection(actor: ActorRecord | null): void;
  onContextState(state: "lost" | "restored"): void;
  /** Edit mode only: what the pointer is over, once per frame at most. */
  onEditHover?(hit: EditHit | null): void;
  /** Edit mode only: a left click, or a stroke that reached a new target. */
  onEditPick?(hit: EditHit, modifiers: EditModifiers): void;
  /** Edit mode only: how far a box or a move has been dragged, for the readout. */
  onEditDrag?(drag: EditDrag | null): void;
  /** Edit mode only: a drag that finished, to be applied in one go. */
  onEditCommit?(drag: EditDrag, modifiers: EditModifiers): void;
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
}

export interface EditModifiers {
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  /** True when this came from a drag rather than the initial press. */
  repeat: boolean;
}

/**
 * The drag in progress, and what letting go will do with it.
 *
 * A stroke acts as it goes and has nothing left to do on release. The other two
 * do nothing at all until then -- which is what makes a box one fill and a move
 * one entry in the undo stack, rather than one of each per frame.
 *
 * Both of those carry a layer and a lift for the same reason: the pointer can
 * only ever name a cell that something is *at* -- a surface, or the build plane
 * -- so the far corner needs an answer for a pointer aimed at the sky, and a
 * way to leave the ground at all.
 */
type Gesture =
  | { kind: "stroke"; stroke: Stroke; modifiers: EditModifiers }
  | {
    kind: "region";
    anchor: Cell;
    /** Where the pointer resolves to, before the lift is added. */
    raw: Cell;
    /** Layers the far corner has been raised by, with Page Up and Page Down. */
    lift: number;
    /** The anchor's own layer, for a pointer that is over nothing at all. */
    layer: LayerPlane;
    modifiers: EditModifiers;
    moved: boolean;
    commitUnmoved: boolean;
  }
  | {
    kind: "move";
    hit: EditHit;
    anchor: Cell;
    raw: Cell;
    lift: number;
    layer: LayerPlane;
    /** The delta last published, so a frame that changes nothing costs nothing. */
    delta: Cell;
    modifiers: EditModifiers;
  };

export class SceneController {
  private renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(58, 1, 0.01, 2500);
  private post: ScenePost;
  /** The opaque scene's depth, for the surfaces that fade against it. */
  private readonly depth = new SceneDepth();
  /** The radiance map every lit surface reflects; rebuilt with the renderer. */
  private environment: Texture | null = null;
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
  private selectedIndex: number | null = null;
  private frameOnLoad = DEFAULT_SETTINGS.frameOnLoad;
  /** Whether the live context was created for the GPU or for the fallback. */
  private accelerated: boolean;
  /** Kept so a renderer swap can re-apply filtering to the same textures. */
  private textures: TextureLibrary | null = null;
  private animationFrame = 0;
  private disposed = false;
  private contextLost = false;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private lastMetricsAt = 0;
  private frames = 0;
  private readonly scratchMatrix = new Matrix4();
  private readonly selectionMatrix = new Matrix4();
  private readonly selectionBounds = new Box3();
  private readonly scratchBox = new Box3();
  private readonly scratchCenter = new Vector3();
  private readonly scratchExtent = new Vector3();
  private readonly scratchSize = new Vector2();
  /* ---- edit mode ---------------------------------------------------------- */
  /** Edited and newly placed actors, drawn over the base batch. */
  private readonly overlay: ActorBatch;
  /** The single actor the place tool is about to write. */
  private readonly ghost: ActorBatch;
  private readonly gizmos: EditGizmos;
  private editing = false;
  private mapGrid: MapGrid | null = null;
  private buildHeight = 0;
  private hoverTone: HoverTone = "add";
  /** Overlay record index -> editor id, and back. */
  private overlayIds: number[] = [];
  private overlayIndexById = new Map<number, number>();
  private overlayMeshes = new Set<BatchedMesh>();
  /** The libraries `load` was given, so the overlay can be rebuilt from them. */
  private assets: AssetLookup | null = null;
  private library: MeshLibrary | null = null;
  private catalog: ItemLookup | null = null;
  private categories: Map<number, string> | null = null;
  /** `[ItemID, M]` for the blocks that keep part of their own colour under dye. */
  private dyeMasks: [number, number][] | null = null;
  /** The newest pointer position, resolved once per frame rather than per event. */
  private pendingPointer: { x: number; y: number } | null = null;
  private lastHover: EditHit | null = null;
  /** What a drag means right now; the app owns the policy, this obeys it. */
  private dragMode: EditDragMode = "stroke";
  private gesture: Gesture | null = null;
  /** The pointer a gesture captured, so a drag ends wherever it ends. */
  private pointerId: number | null = null;
  /** The selection, as a set, so a press can tell whether it landed on one. */
  private selectedIds = new Set<number>();
  private readonly buildPlane = new Plane(new Vector3(0, 1, 0), 0);
  private readonly normalMatrix = new Matrix3();
  private readonly scratchNormal = new Vector3();
  /** The surface normal of the newest hover, which is what locks a stroke. */
  private readonly hitNormal = new Vector3(0, 1, 0);
  private readonly scratchPoint = new Vector3();
  private readonly hoverBox = new Box3();
  private readonly onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    if (!this.editing) {
      this.pick(event);
      return;
    }
    this.pendingPointer = { x: event.clientX, y: event.clientY };
    const hit = this.resolveHover();
    if (!hit) return;
    // Captured, so that a drag ends when the button does rather than when the
    // pointer happens to be over the canvas: a box dragged out past the edge of
    // the viewport is an ordinary thing to do, and without this it would either
    // never be applied or still be armed on the way back in.
    this.renderer.domElement.setPointerCapture?.(event.pointerId);
    this.pointerId = event.pointerId;
    const modifiers: EditModifiers = {
      shift: event.shiftKey,
      ctrl: event.ctrlKey || event.metaKey,
      alt: event.altKey,
      repeat: false,
    };
    const anchor = this.targetCell(hit);

    if (this.dragMode === "single") {
      this.callbacks.onEditPick?.(hit, modifiers);
      return;
    }
    if (this.dragMode === "select") {
      // Pressing on something already selected takes hold of the whole
      // selection rather than replacing it -- otherwise dragging a group
      // somewhere else would throw the group away on the way there. If the
      // press turns out not to be a drag, the release picks after all.
      if (hit.id !== null && this.selectedIds.has(hit.id) && !modifiers.shift && !modifiers.ctrl) {
        this.gesture = {
          kind: "move",
          hit,
          anchor,
          raw: anchor,
          lift: 0,
          layer: new LayerPlane(anchor, this.hitNormal),
          delta: [0, 0, 0],
          modifiers,
        };
        return;
      }
      this.callbacks.onEditPick?.(hit, modifiers);
      this.gesture = this.beginRegion(anchor, modifiers, false);
      return;
    }
    if (this.dragMode === "region" || modifiers.shift) {
      const region = this.beginRegion(anchor, modifiers, true);
      this.gesture = region;
      this.showRegion(region);
      this.showHover(hit);
      return;
    }
    const stroke = new Stroke(anchor, this.hitNormal, event.clientX, event.clientY);
    if (this.hoverTone === "add") stroke.took({ kind: "cell", cell: anchor });
    else if (hit.id !== null) stroke.took({ kind: "actor", id: hit.id });
    this.gesture = { kind: "stroke", stroke, modifiers: { ...modifiers, repeat: true } };
    // Announced before the first edit rather than after, so that everything the
    // stroke does lands inside the one undo step the app opens for it.
    this.callbacks.onEditDrag?.({ kind: "stroke" });
    this.callbacks.onEditPick?.(hit, modifiers);
  };
  private readonly onPointerMove = (event: PointerEvent) => {
    this.pendingPointer = { x: event.clientX, y: event.clientY };
  };
  private readonly onPointerUp = (event: PointerEvent) => {
    if (this.pointerId !== null && event.pointerId !== this.pointerId) return;
    this.releasePointer();
    const gesture = this.gesture;
    if (!gesture) return;
    this.gesture = null;
    this.clearDragVisuals();
    if (gesture.kind === "stroke") return;
    if (gesture.kind === "move") {
      // A press that never left its own cell was a plain click after all, and
      // on a block that is already selected that means "just this one".
      if (gesture.delta.every((axis) => axis === 0)) this.callbacks.onEditPick?.(gesture.hit, gesture.modifiers);
      else this.callbacks.onEditCommit?.({ kind: "move", delta: [...gesture.delta] }, gesture.modifiers);
      return;
    }
    if (!gesture.moved && !gesture.commitUnmoved) return;
    const box = this.regionOf(gesture);
    if (box) this.callbacks.onEditCommit?.({ kind: "region", box }, gesture.modifiers);
  };
  private readonly onPointerCancel = (event: PointerEvent) => {
    if (this.pointerId !== null && event.pointerId !== this.pointerId) return;
    this.releasePointer();
    if (!this.gesture) return;
    this.gesture = null;
    this.clearDragVisuals();
  };
  private readonly onPointerLeave = () => {
    // A captured drag still raises this as the pointer crosses the canvas edge,
    // and a gesture that is under way is not over until the button says so.
    if (this.gesture) return;
    this.pendingPointer = null;
    if (!this.editing || this.lastHover === null) return;
    this.lastHover = null;
    this.gizmos.setHover(null, this.hoverTone);
    this.ghost.setVisible(false);
    this.callbacks.onEditHover?.(null);
  };
  private readonly onKeyDown = (event: KeyboardEvent) => {
    // While a box or a move is being dragged, these raise and lower its far
    // corner; the app leaves them alone for as long as a drag is in progress,
    // so there is no question of both happening at once.
    if (this.gesture && this.gesture.kind !== "stroke" && (event.code === "PageUp" || event.code === "PageDown")) {
      event.preventDefault();
      this.liftGesture(event.code === "PageUp" ? 1 : -1);
      return;
    }
    if (event.code === "Home") {
      event.preventDefault();
      this.frame();
    }
    if (event.code === "KeyF" && this.selectedIndex !== null) {
      event.preventDefault();
      this.focusSelection();
    }
  };
  private readonly onContextLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
    cancelAnimationFrame(this.animationFrame);
    this.callbacks.onContextState("lost");
  };
  private readonly onContextRestored = () => {
    this.contextLost = false;
    this.callbacks.onContextState("restored");
    this.clock.start();
    this.animate();
  };

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: SceneControllerCallbacks,
    settings: ViewerSettings = DEFAULT_SETTINGS,
  ) {
    this.accelerated = settings.gpuAcceleration && gpuAccelerationAvailable();
    this.renderer = createRenderer(this.accelerated);
    this.attachCanvas();
    this.camera.position.set(122, 98, 122);
    this.camera.lookAt(0, 0, 0);
    this.scene.add(...createSceneLights());
    this.post = new ScenePost(this.renderer, this.scene, this.camera);
    this.applyEnvironment();
    this.actors = new ActorBatch(this.scene);
    this.overlay = new ActorBatch(this.scene);
    this.ghost = new ActorBatch(this.scene);
    this.gizmos = new EditGizmos(this.scene);
    this.navmesh = new NavMeshLayer(this.scene);
    this.grid = new GridLayer(this.scene);
    this.axes = new AxesLayer(this.scene);
    this.controls = new FreeCameraController(this.camera, this.renderer.domElement);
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
    canvas.removeEventListener("webglcontextlost", this.onContextLost);
    canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
    canvas.remove();
  }

  /**
   * Swap in a context created for the other adapter.
   *
   * `powerPreference` and `antialias` are fixed when a context is created, so
   * the GPU preference cannot be applied to a live renderer -- and the obvious
   * alternative, reloading the page, would throw away the compiled map and the
   * directory permissions with it. What is rebuilt is only what is bound to the
   * canvas: the renderer, the post chain and the pointer controls. The scene
   * graph, the batches and the textures are untouched, and three re-uploads
   * them to the new context on the first frame from the copies it already holds.
   */
  private rebuildRenderer(accelerated: boolean): void {
    cancelAnimationFrame(this.animationFrame);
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
    previous.dispose();
    // Hands the old context's buffers back now rather than at the next
    // collection; a page is allowed only a handful of live contexts.
    previous.forceContextLoss();

    this.accelerated = accelerated;
    this.renderer = createRenderer(accelerated);
    this.attachCanvas();
    this.post = new ScenePost(this.renderer, this.scene, this.camera);
    // A radiance map belongs to the context that produced it, so the old one
    // dies with the old renderer.
    this.applyEnvironment();
    this.controls = new FreeCameraController(this.camera, this.renderer.domElement);
    // The ceiling on anisotropy belongs to the renderer, so it is re-read here.
    if (this.textures) this.applyAnisotropy(this.textures);
    // Whatever the old context's state was, the new one is live.
    this.contextLost = false;
    // Force `resize` to redo the work the new renderer has not been told about.
    this.viewportWidth = 0;
    this.viewportHeight = 0;
    this.clock.start();
  }

  load(
    loaded: LoadedScene,
    decoded: DecodeResult,
    assets: AssetLookup | null = null,
    library: MeshLibrary | null = null,
    textures: TextureLibrary | null = null,
    catalog: ItemLookup | null = null,
    dyeMasks: [number, number][] | null = null,
  ): void {
    this.actorBuffer = loaded.actors;
    this.sceneBounds = loaded.manifest.bounds.scene;
    this.textures = textures;
    // Kept whole rather than only consumed: the overlay and the placement ghost
    // are rebuilt from the same libraries every time an edit lands, and asking
    // the app to pass them back on each call would put four arguments on the
    // hot path of a click.
    this.assets = assets;
    this.library = library;
    this.catalog = catalog;
    // The edited actors have to take dye exactly as the compiled ones did, and
    // they are decoded here rather than in the worker, so the same table has to
    // be within reach of a click.
    this.dyeMasks = dyeMasks;
    this.categories = catalog ? new Map([...catalog.byId].map(([id, item]) => [id, item.category])) : null;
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
    );
    this.setOverlay(null);
    this.setGhost(null);
    if (loaded.navmesh) this.navmesh.load(loaded.navmesh);
    else this.navmesh.dispose();
    this.updateDepthPass();
    this.clearSelection();
    if (this.frameOnLoad) this.frame();
  }

  /**
   * Bring the depth prepass up or down to match what the map actually needs.
   *
   * It is gated on the data rather than on a preference: fourteen of the map's
   * parts declare a depth fade and the rest cannot tell whether the buffer
   * exists, so a map without one pays nothing. It is gated on acceleration for
   * the same reason bloom is -- a second pass over the whole map is not
   * something a software rasteriser can find the time for.
   */
  private updateDepthPass(): void {
    this.depth.setEnabled(this.accelerated && this.actors.needsSceneDepth);
    // Sized unconditionally: the target is allocated by the first `setSize`
    // after it is enabled, and `setSize` is a no-op while it is not, so gating
    // this on `active` would leave the pass permanently unbuilt.
    this.renderer.getDrawingBufferSize(this.scratchSize);
    this.depth.setSize(this.scratchSize.x, this.scratchSize.y);
    if (!this.depth.active) clearSceneDepth();
  }

  /**
   * Draw the solid geometry's depth, for whatever fades against it.
   *
   * The camera is narrowed to the prepass layer, which only the solid actor
   * batches are on, and put back before anything else can observe it.
   */
  private drawSceneDepth(): void {
    if (!this.depth.active) return;
    const layers = this.camera.layers.mask;
    this.camera.layers.set(DEPTH_PREPASS_LAYER);
    try {
      this.depth.render(this.renderer, this.scene, this.camera);
    } finally {
      this.camera.layers.mask = layers;
    }
    const texture = this.depth.texture;
    if (texture) {
      setSceneDepth(texture, this.depth.viewport.x, this.depth.viewport.y, this.camera.near, this.camera.far);
    }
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
    const wanted = this.accelerated ? TEXTURE_ANISOTROPY : COMPATIBILITY_ANISOTROPY;
    const anisotropy = Math.min(wanted, this.renderer.capabilities.getMaxAnisotropy());
    for (const texture of textures.byPath.values()) {
      if (texture.anisotropy === anisotropy) continue;
      texture.anisotropy = anisotropy;
      texture.needsUpdate = true;
    }
  }

  /**
   * Drop the loaded scene while keeping the renderer alive.
   *
   * Closing the last workspace map leaves the viewer running with nothing to
   * show, so only the per-scene layers are released; the renderer, lights,
   * helpers and shared materials belong to `dispose()`.
   */
  clear(): void {
    this.actors.dispose();
    this.overlay.dispose();
    this.ghost.dispose();
    this.navmesh.dispose();
    this.setEditing(false, null);
    this.overlayIds = [];
    this.overlayIndexById.clear();
    this.overlayMeshes.clear();
    this.updateDepthPass();
    this.clearSelection();
    this.actorBuffer = null;
    this.sceneBounds = null;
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
    this.editing = value;
    this.mapGrid = grid;
    this.gizmos.setVisible(value);
    this.gizmos.setVolume(value ? grid : null);
    this.gizmos.setBuildPlane(value ? grid : null, this.buildHeight);
    this.renderer.domElement.style.cursor = value ? "cell" : "";
    if (value) return;
    this.releasePointer();
    this.gesture = null;
    this.pendingPointer = null;
    this.lastHover = null;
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
  }

  /**
   * Outline a box the app worked out for itself, such as where a paste lands.
   *
   * The same line a dragged region uses, because the two can never be on screen
   * at once: pasting takes the drag away from the tools entirely.
   */
  setRegionOutline(box: CellBox | null): void {
    if (!box) {
      this.gizmos.setRegion(null, this.hoverTone);
      return;
    }
    const bounds = boxBounds(box);
    this.hoverBox.min.set(bounds.min[0], bounds.min[1], bounds.min[2]);
    this.hoverBox.max.set(bounds.max[0], bounds.max[1], bounds.max[2]);
    this.gizmos.setRegion(this.hoverBox, this.hoverTone);
  }

  private releasePointer(): void {
    const pointerId = this.pointerId;
    this.pointerId = null;
    if (pointerId === null) return;
    const canvas = this.renderer.domElement;
    if (canvas.hasPointerCapture?.(pointerId)) canvas.releasePointerCapture(pointerId);
  }

  private clearDragVisuals(): void {
    this.gizmos.setRegion(null, this.hoverTone);
    this.gizmos.setSelectionOffset(0, 0, 0);
    this.callbacks.onEditDrag?.(null);
    // The single-cell outline was suppressed while a box was on screen, so it
    // has to be asked for again now that the box is gone.
    this.showHover(this.lastHover);
  }

  /** The cell the armed tool acts on: the empty one for placing, else the hit one. */
  private targetCell(hit: EditHit): Cell {
    return this.hoverTone === "add" ? hit.cell : hit.hitCell;
  }

  setBuildHeight(height: number): void {
    if (this.buildHeight === height) return;
    this.buildHeight = height;
    this.buildPlane.constant = -height;
    if (this.editing) this.gizmos.setBuildPlane(this.mapGrid, height);
  }

  /** Which colour the hovered outline is drawn in, i.e. what a click would do. */
  setHoverTone(tone: HoverTone): void { this.hoverTone = tone; }

  /** Stop drawing these records from the compiled map; the overlay has them now. */
  setHiddenRecords(records: Iterable<number>): void {
    this.actors.setHiddenRecords(records);
  }

  private buildInto(batch: ActorBatch, artifact: OverlayArtifact | null): boolean {
    batch.dispose();
    if (!artifact || artifact.ids.length === 0) return false;
    batch.build(
      decodeActors(artifact.buffer, this.catalog?.paintableItemIds ?? null, this.dyeMasks),
      this.assets?.partsByItemId ?? null,
      this.library?.geometryByAssetKey ?? new Map(),
      this.textures?.byPath ?? new Map(),
      this.categories,
    );
    return true;
  }

  /** Draw the model's edited and newly placed actors. */
  setOverlay(artifact: OverlayArtifact | null): void {
    this.buildInto(this.overlay, artifact);
    this.overlayIds = artifact?.ids ?? [];
    this.overlayIndexById = new Map(this.overlayIds.map((id, index) => [id, index]));
    this.overlayMeshes = new Set(this.overlay.meshes);
  }

  /** Draw the actor the place tool would write, faded, at the hovered cell. */
  setGhost(artifact: OverlayArtifact | null): void {
    if (this.buildInto(this.ghost, artifact)) this.ghost.makePreview(GHOST_OPACITY);
  }

  /** Outline these actors, wherever they are currently drawn. */
  setEditSelection(ids: readonly number[]): void {
    this.selectedIds = new Set(ids);
    // Whatever a drag had shifted the outline by is spent: the actors it
    // described have either moved or they have not, and either way this is
    // where they are now.
    this.gizmos.setSelectionOffset(0, 0, 0);
    const boxes: Box3[] = [];
    for (const id of ids) {
      const box = new Box3();
      if (this.boundsOf(id, box)) boxes.push(box);
    }
    this.gizmos.setSelection(boxes);
  }

  /** An actor's world box, from whichever batch is currently drawing it. */
  private boundsOf(id: number, target: Box3): boolean {
    const overlayIndex = this.overlayIndexById.get(id);
    if (overlayIndex !== undefined) return this.overlay.worldBoundsOf(overlayIndex, target);
    return id >= 0 && this.actors.worldBoundsOf(id, target);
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
   */
  private resolveHover(): EditHit | null {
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
    const targets = [...this.actors.meshes, ...this.overlay.meshes];
    const hit = this.raycaster.intersectObjects(targets, false)[0];
    const mesh = hit?.object as BatchedMesh | undefined;
    const instanceId = (hit as { batchId?: number } | undefined)?.batchId;
    if (hit && mesh && instanceId !== undefined && hit.face) {
      const batch = this.overlayMeshes.has(mesh) ? this.overlay : this.actors;
      const record = batch.recordIndexAt(mesh, instanceId);
      if (record !== undefined && batch.matrixAt(mesh, instanceId, this.scratchMatrix)) {
        this.scratchNormal.copy(hit.face.normal).applyMatrix3(this.normalMatrix.getNormalMatrix(this.scratchMatrix)).normalize();
        this.scratchPoint.copy(hit.point);
        this.hitNormal.copy(this.scratchNormal);
        return {
          id: batch === this.overlay ? this.overlayIds[record] : record,
          cell: cellFromHit(this.scratchPoint, this.scratchNormal, "adjacent"),
          hitCell: cellFromHit(this.scratchPoint, this.scratchNormal, "hit"),
          onSurface: true,
        };
      }
    }
    if (!this.raycaster.ray.intersectPlane(this.buildPlane, this.scratchPoint)) return null;
    const cell = cellAt(this.scratchPoint);
    const onPlane: Cell = [cell[0], cell[1], this.buildHeight];
    // The build plane is flat, so a stroke that starts here locks to that layer.
    this.hitNormal.set(0, 1, 0);
    return { id: null, cell: onPlane, hitCell: onPlane, onSurface: false };
  }

  /**
   * Resolve the pointer once per frame and report what changed.
   *
   * Deliberately not on `pointermove`: a raycast against eighty batches is far
   * too much to do per event, and the answer is only ever consumed by the next
   * frame anyway. Whatever gesture is under way is then advanced with the same
   * answer -- unconditionally, not only when the hovered cell changed, because
   * a stroke samples a plane that moves with the pointer inside a single cell.
   */
  private updateHover(): void {
    if (!this.editing) return;
    if (this.controls.isDragging) return;
    const pointer = this.pendingPointer;
    const hit = pointer ? this.resolveHover() : null;
    const moved = hit === null || this.lastHover === null
      ? hit !== this.lastHover
      : hit.id !== this.lastHover.id || !cellsEqual(hit.cell, this.lastHover.cell);
    if (moved) {
      this.lastHover = hit;
      this.showHover(hit);
      this.callbacks.onEditHover?.(hit);
    }
    if (pointer) this.advanceGesture(hit, pointer.x, pointer.y);
  }

  /** Carry the drag forward by one frame's worth of pointer. */
  private advanceGesture(hit: EditHit | null, pointerX: number, pointerY: number): void {
    const gesture = this.gesture;
    if (!gesture) return;
    if (gesture.kind === "stroke") {
      this.advanceStroke(gesture.stroke, gesture.modifiers, hit, pointerX, pointerY);
      return;
    }
    // A pointer over nothing at all -- the sky, or past the edge of the world --
    // still has to answer with a cell, or the box stops following the moment
    // you look up to see how tall to make it. The anchor's own layer is that
    // answer, and it is the same plane a stroke would have locked to.
    const raw = hit ? this.targetCell(hit) : gesture.layer.cellFor(this.raycaster.ray);
    if (!raw || cellsEqual(raw, gesture.raw)) return;
    gesture.raw = raw;
    this.refreshGesture(gesture);
  }

  /** Where the far corner of a drag currently is, lift included. */
  private liveCell(gesture: { raw: Cell; lift: number }): Cell {
    return [gesture.raw[0], gesture.raw[1], gesture.raw[2] + gesture.lift];
  }

  /** Redraw and republish whatever the drag now describes. */
  private refreshGesture(gesture: Gesture): void {
    if (gesture.kind === "stroke") return;
    const live = this.liveCell(gesture);
    if (gesture.kind === "move") {
      const delta: Cell = [live[0] - gesture.anchor[0], live[1] - gesture.anchor[1], live[2] - gesture.anchor[2]];
      if (cellsEqual(delta, gesture.delta)) return;
      gesture.delta = delta;
      // Cell indices grow as the scene coordinate shrinks on two of the three
      // axes, which is why this is not simply the delta.
      this.gizmos.setSelectionOffset(-delta[0], delta[2], -delta[1]);
      this.callbacks.onEditDrag?.({ kind: "move", delta: [...delta] });
      return;
    }
    gesture.moved = gesture.moved || !cellsEqual(live, gesture.anchor);
    this.showRegion(gesture);
  }

  /**
   * Raise or lower the far corner of a drag, a layer at a time.
   *
   * The pointer can only ever name a cell that something is at -- a surface, or
   * the one build plane -- so without this a box is only ever as tall as
   * whatever has already been built next to it, and a selection can only be
   * dragged along the ground. Whole layers rather than a free height, because a
   * build is counted in layers and a box wants to end on one.
   */
  private liftGesture(delta: number): void {
    const gesture = this.gesture;
    if (!gesture || gesture.kind === "stroke") return;
    const limit = this.mapGrid?.z ?? 0;
    const next = Math.max(-limit, Math.min(limit, gesture.lift + delta));
    if (next === gesture.lift) return;
    gesture.lift = next;
    this.refreshGesture(gesture);
  }

  private beginRegion(anchor: Cell, modifiers: EditModifiers, commitUnmoved: boolean): Extract<Gesture, { kind: "region" }> {
    return {
      kind: "region",
      anchor,
      raw: anchor,
      lift: 0,
      layer: new LayerPlane(anchor, this.hitNormal),
      modifiers,
      moved: false,
      commitUnmoved,
    };
  }

  /**
   * One more step of a continuous stroke, if it has earned one.
   *
   * The two halves of the loop this closes are worth naming. Placing samples
   * the *locked plane* instead of the scene, so a block the stroke just put
   * down cannot decide where the next one goes; erasing and painting still need
   * a real actor under the ray, but only one on the layer the stroke started
   * from, so a drag cannot tunnel into what it has just uncovered. `Stroke`
   * itself refuses a pointer that has not moved and a target already taken.
   */
  private advanceStroke(
    stroke: Stroke,
    modifiers: EditModifiers,
    hit: EditHit | null,
    pointerX: number,
    pointerY: number,
  ): void {
    if (this.hoverTone === "add") {
      const cell = stroke.cellFor(this.raycaster.ray);
      if (!cell || !stroke.claim(pointerX, pointerY, { kind: "cell", cell })) return;
      this.callbacks.onEditPick?.({ id: null, cell, hitCell: cell, onSurface: true }, modifiers);
      return;
    }
    if (!hit || hit.id === null || !stroke.holds(hit.hitCell)) return;
    if (!stroke.claim(pointerX, pointerY, { kind: "actor", id: hit.id })) return;
    this.callbacks.onEditPick?.(hit, modifiers);
  }

  private showRegion(gesture: { anchor: Cell; raw: Cell; lift: number }): void {
    const box = this.regionOf(gesture);
    this.setRegionOutline(box);
    this.callbacks.onEditDrag?.(box ? { kind: "region", box } : null);
  }

  /**
   * The box a region gesture actually covers.
   *
   * Clipped to the map here rather than only where it is applied, so that the
   * outline, the readout in the status bar and what finally lands are all the
   * same box. A drag that runs off the edge of the map should stop drawing
   * where the map stops, not promise cells that will be quietly dropped.
   */
  private regionOf(gesture: { anchor: Cell; raw: Cell; lift: number }): CellBox | null {
    const box = cellBox(gesture.anchor, this.liveCell(gesture));
    return this.mapGrid ? clipBox(box, this.mapGrid) : box;
  }

  private showHover(hit: EditHit | null): void {
    if (!hit) {
      this.gizmos.setHover(null, this.hoverTone);
      this.ghost.setVisible(false);
      return;
    }
    // A face on the edge of the map has an adjacent cell outside it, and the
    // game will not build there. Saying so with the outline is the whole
    // feedback a builder gets: the alternative is a click that does nothing.
    const illegal = this.hoverTone === "add" && this.mapGrid !== null && !withinGrid(hit.cell, this.mapGrid);
    const tone = illegal ? "remove" : this.hoverTone;
    this.ghost.setVisible(this.hoverTone === "add" && !illegal);
    // While a box is on screen it already says what is about to happen, and a
    // second outline nested inside it only competes with it.
    if (this.gesture?.kind === "region" && (this.gesture.moved || this.gesture.commitUnmoved)) {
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

  /** Where the ghost has to stand right now, for the app to encode one. */
  get hoveredCell(): Cell | null { return this.lastHover?.cell ?? null; }

  setGridVisible(value: boolean): void { this.grid.setVisible(value); }
  setNavmeshVisible(value: boolean): void { this.navmesh.setVisible(value); }
  setActorsVisible(value: boolean): void {
    this.actors.setVisible(value);
    this.overlay.setVisible(value);
  }
  get navmeshAvailable(): boolean { return this.navmesh.available; }
  get speed(): number { return this.controls.currentSpeed; }
  /** Whether the live context got the GPU it asked for. Diagnostics and e2e. */
  get gpuAccelerated(): boolean { return this.accelerated; }

  /**
   * Adopt the durable viewer preferences.
   *
   * Called once at construction and again whenever the settings page writes, so
   * it has to be idempotent and cheap: the pixel ratio is the one field whose
   * setter reallocates the drawing buffer, so it is compared before assignment.
   *
   * `gpuAcceleration` is the exception to cheap -- it is fixed at context
   * creation, so a change to it costs a renderer. It is also the one preference
   * the machine can veto: with no hardware adapter behind the browser the flag
   * is honoured as "off", and everything it gates goes with it.
   */
  applySettings(settings: ViewerSettings): void {
    const accelerated = settings.gpuAcceleration && gpuAccelerationAvailable();
    const rebuilt = accelerated !== this.accelerated;
    if (rebuilt) this.rebuildRenderer(accelerated);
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
    this.post.setEnabled(settings.bloom && accelerated);
    const pixelRatio = accelerated
      ? Math.min(window.devicePixelRatio || 1, settings.pixelRatioCap)
      : COMPATIBILITY_PIXEL_RATIO;
    if (this.renderer.getPixelRatio() !== pixelRatio) {
      this.renderer.setPixelRatio(pixelRatio);
      this.post.setSize(Math.max(1, this.viewportWidth), Math.max(1, this.viewportHeight));
    }
    // Acceleration gates the prepass, and the pixel ratio decides how large it
    // is, so it is re-evaluated after both have settled.
    this.updateDepthPass();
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

  frame(): void {
    // Frame what is actually drawn. The manifest's scene bounds describe the
    // placeholder box geometry, which is no longer what the batch contains.
    const drawn = this.actors.worldBounds();
    if (drawn && !drawn.isEmpty()) {
      frameBounds(this.camera, { min: drawn.min.toArray(), max: drawn.max.toArray() });
      return;
    }
    if (this.sceneBounds) frameBounds(this.camera, this.sceneBounds);
  }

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
    this.controls.placeAt(new Vector3(...position), new Vector3(...target));
  }

  private pick(event: PointerEvent): void {
    if (!this.actorBuffer || this.controls.isDragging) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObjects(this.actors.meshes, false)[0];
    const picked = hit?.object as BatchedMesh | undefined;
    const instanceId = (hit as { batchId?: number } | undefined)?.batchId;
    const recordIndex = picked && instanceId !== undefined ? this.actors.recordIndexAt(picked, instanceId) : undefined;
    if (!picked || instanceId === undefined || recordIndex === undefined) {
      this.clearSelection();
      return;
    }
    this.selectedIndex = recordIndex;
    this.actors.matrixAt(picked, instanceId, this.scratchMatrix);
    const local = this.actors.localBoundsAt(picked, instanceId);
    if (local && !local.isEmpty()) this.scratchBox.copy(local);
    else this.scratchBox.setFromCenterAndSize(SELECTION_FALLBACK_CENTER, SELECTION_FALLBACK_SIZE);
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
    this.selection.matrix.multiplyMatrices(this.scratchMatrix, this.selectionMatrix);
    this.selection.matrixAutoUpdate = false;
    this.selection.matrixWorldNeedsUpdate = true;
    this.selection.visible = true;
    this.selectionBounds.copy(this.scratchBox).applyMatrix4(this.scratchMatrix);
    this.callbacks.onSelection(readActorRecord(this.actorBuffer, recordIndex));
  }

  private clearSelection(): void {
    this.selectedIndex = null;
    this.selectionBounds.makeEmpty();
    this.selection.visible = false;
    this.callbacks.onSelection(null);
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
    this.updateDepthPass();
    if (!this.disposed && !this.contextLost) {
      this.drawSceneDepth();
      this.post.render();
    }
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.animationFrame = requestAnimationFrame(this.animate);
    const delta = Math.min(this.clock.getDelta(), 0.05);
    this.controls.update(delta);
    // Before the draw, so a hovered outline lands in the same frame as the
    // pointer move that produced it.
    this.updateHover();
    // The scrolling surfaces read one shared clock, so it is advanced with the
    // camera rather than per material.
    advanceActorTime(delta);
    // Before the scene pass, and necessarily: the fade reads the depth of the
    // geometry the scene pass is about to draw over.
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
        visibleChunks: this.actors.visibleChunks(this.camera),
        totalChunks: this.actors.totalChunks,
        camera: [position.x, position.y, position.z],
      });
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
   */
  private applyEnvironment(): void {
    this.environment?.dispose();
    this.environment = createEnvironment(this.renderer);
    this.scene.environment = this.environment;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.animationFrame);
    this.resizeObserver.disconnect();
    this.detachCanvas();
    window.removeEventListener("keydown", this.onKeyDown);
    this.controls.dispose();
    this.post.dispose();
    this.depth.dispose();
    clearSceneDepth();
    this.environment?.dispose();
    this.environment = null;
    this.scene.environment = null;
    this.actors.disposeResources();
    this.overlay.disposeResources();
    this.ghost.disposeResources();
    this.gizmos.dispose();
    this.navmesh.dispose();
    this.grid.dispose();
    this.axes.dispose();
    this.selection.geometry.dispose();
    (this.selection.material as LineBasicMaterial).dispose();
    this.renderer.dispose();
  }
}
