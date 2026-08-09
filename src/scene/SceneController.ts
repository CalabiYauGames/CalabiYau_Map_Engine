import {
  AmbientLight,
  BatchedMesh,
  BoxGeometry,
  Clock,
  DirectionalLight,
  EdgesGeometry,
  LineBasicMaterial,
  LineSegments,
  Box3,
  Matrix4,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import type { ActorRecord, Bounds, ViewerMetrics } from "../api/contracts";
import { readActorRecord } from "../data/ActorRecordReader";
import type { AssetLookup } from "../api/loadAssetMap";
import type { MeshLibrary } from "../api/loadMeshLibrary";
import type { TextureLibrary } from "../api/loadTextureLibrary";
import type { LoadedScene } from "../data/loadScene";
import type { DecodeResult } from "../workers/sceneDecoder.types";
import { ActorBatch } from "./actors/ActorBatch";
import { FreeCameraController } from "./camera/FreeCameraController";
import { frameBounds } from "./camera/frameBounds";
import { createRenderer } from "./createRenderer";
import { AxesLayer } from "./helpers/AxesLayer";
import { GridLayer } from "./helpers/GridLayer";
import { NavMeshLayer } from "./navmesh/NavMeshLayer";

// The placeholder box, used when a picked instance has no bounds to read.
const SELECTION_FALLBACK_CENTER = new Vector3(0, 0.5, 0);
const SELECTION_FALLBACK_SIZE = new Vector3(1, 1, 1);
const SELECTION_MIN_EXTENT = 0.02;
const SELECTION_INFLATE = 1.03;
const SELECTION_MIN_FOCUS_RADIUS = 0.25;

export interface SceneControllerCallbacks {
  onMetrics(metrics: ViewerMetrics): void;
  onSelection(actor: ActorRecord | null): void;
  onContextState(state: "lost" | "restored"): void;
}

export class SceneController {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(58, 1, 0.01, 2500);
  private readonly actors: ActorBatch;
  private readonly navmesh: NavMeshLayer;
  private readonly grid: GridLayer;
  private readonly axes: AxesLayer;
  private readonly controls: FreeCameraController;
  private readonly selection: LineSegments;
  private readonly raycaster = new Raycaster();
  private readonly pointer = new Vector2();
  private readonly clock = new Clock();
  private readonly resizeObserver: ResizeObserver;
  private actorBuffer: ArrayBuffer | null = null;
  private sceneBounds: Bounds | null = null;
  private selectedIndex: number | null = null;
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
  private readonly onPointerDown = (event: PointerEvent) => {
    if (event.button === 0) this.pick(event);
  };
  private readonly onKeyDown = (event: KeyboardEvent) => {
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

  constructor(private readonly container: HTMLElement, private readonly callbacks: SceneControllerCallbacks) {
    this.renderer = createRenderer();
    this.renderer.domElement.className = "scene-canvas";
    this.container.append(this.renderer.domElement);
    this.camera.position.set(122, 98, 122);
    this.camera.lookAt(0, 0, 0);
    this.scene.add(new AmbientLight(0xb8d2d7, 1.15));
    const keyLight = new DirectionalLight(0xfff1d8, 2.5);
    keyLight.position.set(80, 140, 50);
    this.scene.add(keyLight);
    this.actors = new ActorBatch(this.scene);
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
    this.renderer.domElement.addEventListener("pointerdown", this.onPointerDown);
    this.renderer.domElement.addEventListener("webglcontextlost", this.onContextLost, false);
    this.renderer.domElement.addEventListener("webglcontextrestored", this.onContextRestored, false);
    window.addEventListener("keydown", this.onKeyDown);
    this.resize();
    this.animate();
  }

  load(
    loaded: LoadedScene,
    decoded: DecodeResult,
    assets: AssetLookup | null = null,
    library: MeshLibrary | null = null,
    textures: TextureLibrary | null = null,
  ): void {
    this.actorBuffer = loaded.actors;
    this.sceneBounds = loaded.manifest.bounds.scene;
    // An asset with no baked geometry falls back to the placeholder box, so a
    // missing or partial library degrades per asset instead of failing.
    this.actors.build(
      decoded.chunks,
      assets?.partsByItemId ?? null,
      library?.geometryByAssetKey ?? new Map(),
      textures?.byPath ?? new Map(),
    );
    if (loaded.navmesh) this.navmesh.load(loaded.navmesh);
    else this.navmesh.dispose();
    this.clearSelection();
    this.frame();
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
    this.navmesh.dispose();
    this.clearSelection();
    this.actorBuffer = null;
    this.sceneBounds = null;
  }

  setGridVisible(value: boolean): void { this.grid.setVisible(value); }
  setNavmeshVisible(value: boolean): void { this.navmesh.setVisible(value); }
  setActorsVisible(value: boolean): void { this.actors.setVisible(value); }
  get navmeshAvailable(): boolean { return this.navmesh.available; }
  get speed(): number { return this.controls.currentSpeed; }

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
    const radius = Math.hypot(this.scratchExtent.x, this.scratchExtent.y, this.scratchExtent.z) / 2;
    this.controls.focus(this.scratchCenter.clone(), Math.max(radius, SELECTION_MIN_FOCUS_RADIUS));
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
    if (!this.disposed && !this.contextLost) this.renderer.render(this.scene, this.camera);
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.animationFrame = requestAnimationFrame(this.animate);
    this.controls.update(Math.min(this.clock.getDelta(), 0.05));
    this.renderer.render(this.scene, this.camera);
    this.frames += 1;
    const now = performance.now();
    if (now - this.lastMetricsAt >= 500) {
      const elapsed = Math.max(now - this.lastMetricsAt, 1);
      const position = this.camera.position;
      this.callbacks.onMetrics({
        fps: this.lastMetricsAt === 0 ? 0 : Math.round(this.frames * 1000 / elapsed),
        drawCalls: this.renderer.info.render.calls,
        triangles: this.renderer.info.render.triangles,
        visibleChunks: this.actors.visibleChunks(this.camera),
        totalChunks: this.actors.totalChunks,
        camera: [position.x, position.y, position.z],
      });
      this.frames = 0;
      this.lastMetricsAt = now;
    }
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.animationFrame);
    this.resizeObserver.disconnect();
    this.renderer.domElement.removeEventListener("pointerdown", this.onPointerDown);
    this.renderer.domElement.removeEventListener("webglcontextlost", this.onContextLost);
    this.renderer.domElement.removeEventListener("webglcontextrestored", this.onContextRestored);
    window.removeEventListener("keydown", this.onKeyDown);
    this.controls.dispose();
    this.actors.disposeResources();
    this.navmesh.dispose();
    this.grid.dispose();
    this.axes.dispose();
    this.selection.geometry.dispose();
    (this.selection.material as LineBasicMaterial).dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
