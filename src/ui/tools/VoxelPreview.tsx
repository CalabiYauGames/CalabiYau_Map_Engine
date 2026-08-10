/**
 * A live look at what the blocks will build.
 *
 * A picture generator can preview itself with a 2D canvas because a picture is
 * flat. A model cannot: the thing a user needs to judge is the silhouette, and
 * whether the figure is facing the way they meant, which no projection of a
 * voxel grid answers. So this draws the plan's actual boxes.
 *
 * Instanced rather than merged, and rebuilt only when the plan changes. Every
 * box is the same unit cube under a different scale, which is exactly what an
 * `InstancedMesh` is for -- and it is also, not coincidentally, exactly what the
 * generated map is: one mesh, one transform per record.
 *
 * The colours shown are the *rendered* ones, what the game will make of the dye,
 * not the dye itself. Unlit, because this is a colour check and a light would
 * be one more thing standing between the number and the eye.
 */

import { useEffect, useRef } from "react";
import {
  AmbientLight,
  BoxGeometry,
  BufferAttribute,
  Color,
  DirectionalLight,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  MeshLambertMaterial,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from "three";
import type { ModelPlan } from "../../tools/modelVoxel/planModel";

interface VoxelPreviewProps {
  plan: ModelPlan | null;
  /** Shown under the canvas. */
  label: string;
  /** Flat colour, or lit so the silhouette reads as a solid. */
  shaded: boolean;
}

/**
 * Where the camera sits, as a fraction of the model's radius.
 *
 * Framed off the bounding sphere rather than the box, with room to spare: the
 * figure is turned as it is dragged, and a frame that fits it head on would
 * clip its shoulders a quarter turn later.
 */
const CAMERA_DISTANCE = 2.8;

/**
 * A unit cube that per-instance colour actually reaches.
 *
 * Three's two colour paths have to be used together and neither works alone.
 * The fragment shader multiplies the diffuse by `vColor` only under
 * `USE_COLOR`, which comes from `material.vertexColors`; the vertex shader
 * folds `instanceColor` into `vColor` only under `USE_INSTANCING_COLOR`, which
 * comes from the attribute existing. So per-instance colour needs
 * `vertexColors: true` -- and *that* makes the shader read a `color` attribute
 * that a plain `BoxGeometry` does not have, which WebGL supplies as zero.
 * Every instance then renders black, whatever colour it was given.
 */
function colouredCube(): BoxGeometry {
  const geometry = new BoxGeometry(1, 1, 1);
  const white = new Float32Array(geometry.getAttribute("position").count * 3).fill(1);
  geometry.setAttribute("color", new BufferAttribute(white, 3));
  return geometry;
}

export function VoxelPreview({ plan, label, shaded }: VoxelPreviewProps) {
  const holderRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef<{
    renderer: WebGLRenderer;
    scene: Scene;
    camera: PerspectiveCamera;
    geometry: BoxGeometry;
    mesh: InstancedMesh | null;
    radius: number;
    centre: Vector3;
    angle: number;
    pitch: number;
    frame: number;
  } | null>(null);

  // One renderer for the component's life; the plan changes far more often than
  // the canvas does, and a WebGL context is expensive to keep re-creating.
  useEffect(() => {
    const holder = holderRef.current;
    if (!holder) return;
    let renderer: WebGLRenderer;
    try {
      // `preserveDrawingBuffer` so the canvas can be read back after the frame:
      // it costs nothing on a preview this size, and it is what lets the colour
      // actually reaching the screen be checked rather than assumed.
      renderer = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    } catch {
      return;
    }
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    holder.append(renderer.domElement);

    const scene = new Scene();
    const camera = new PerspectiveCamera(38, 1, 0.05, 4000);
    scene.add(new AmbientLight(0xffffff, 1.55));
    const key = new DirectionalLight(0xffffff, 1.5);
    key.position.set(0.7, 1.2, 0.9);
    scene.add(key);

    const state = {
      renderer,
      scene,
      camera,
      geometry: colouredCube(),
      mesh: null as InstancedMesh | null,
      radius: 1,
      centre: new Vector3(),
      angle: Math.PI * 0.25,
      pitch: 0.32,
      frame: 0,
    };
    stateRef.current = state;

    const resize = (): void => {
      const width = Math.max(1, holder.clientWidth);
      const height = Math.max(1, holder.clientHeight);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(holder);

    const draw = (): void => {
      state.frame = requestAnimationFrame(draw);
      const distance = state.radius * CAMERA_DISTANCE;
      camera.position.set(
        state.centre.x + Math.cos(state.angle) * Math.cos(state.pitch) * distance,
        state.centre.y + Math.sin(state.pitch) * distance,
        state.centre.z + Math.sin(state.angle) * Math.cos(state.pitch) * distance,
      );
      camera.lookAt(state.centre);
      renderer.render(scene, camera);
    };
    state.frame = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(state.frame);
      observer.disconnect();
      // The geometry is shared with the instanced mesh, so it is disposed once,
      // here, rather than by whichever of the two happens to go first.
      (state.mesh?.material as MeshBasicMaterial | undefined)?.dispose();
      state.mesh?.dispose();
      state.geometry.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      stateRef.current = null;
    };
  }, []);

  // Rebuild the instances whenever the plan does.
  useEffect(() => {
    const state = stateRef.current;
    if (!state) return;
    if (state.mesh) {
      state.scene.remove(state.mesh);
      (state.mesh.material as MeshBasicMaterial).dispose();
      state.mesh.dispose();
      state.mesh = null;
    }
    if (!plan || plan.blocks === 0) return;

    const material = shaded
      ? new MeshLambertMaterial({ vertexColors: true })
      : new MeshBasicMaterial({ vertexColors: true });
    const mesh = new InstancedMesh(state.geometry, material, plan.blocks);
    const matrix = new Matrix4();
    const color = new Color();
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];

    for (let box = 0; box < plan.blocks; box += 1) {
      // Cell space into the viewer's: the app's own basis, so the preview and
      // the compiled scene agree on which way the figure faces. Cell (cx,cy,cz)
      // is the scene box x in [-(cx+1),-cx], y in [cz,cz+1], z in [-(cy+1),-cy].
      const sizeX = plan.sizes[box * 3];
      const sizeY = plan.sizes[box * 3 + 1];
      const sizeZ = plan.sizes[box * 3 + 2];
      const centreX = -(plan.mins[box * 3] + sizeX / 2);
      const centreY = plan.mins[box * 3 + 2] + sizeZ / 2;
      const centreZ = -(plan.mins[box * 3 + 1] + sizeY / 2);
      matrix.makeScale(sizeX, sizeZ, sizeY);
      matrix.setPosition(centreX, centreY, centreZ);
      mesh.setMatrixAt(box, matrix);
      color.setRGB(
        plan.rendered[box * 3] / 255,
        plan.rendered[box * 3 + 1] / 255,
        plan.rendered[box * 3 + 2] / 255,
        SRGBColorSpace,
      );
      mesh.setColorAt(box, color);
      // Scalar rather than a Vector3 pair: a merged figure is a hundred
      // thousand boxes and this loop is the only thing that touches all of them.
      const half = [sizeX / 2, sizeZ / 2, sizeY / 2];
      const centre = [centreX, centreY, centreZ];
      for (let axis = 0; axis < 3; axis += 1) {
        if (centre[axis] - half[axis] < low[axis]) low[axis] = centre[axis] - half[axis];
        if (centre[axis] + half[axis] > high[axis]) high[axis] = centre[axis] + half[axis];
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    state.scene.add(mesh);
    state.mesh = mesh;
    state.centre = new Vector3(
      (low[0] + high[0]) / 2,
      (low[1] + high[1]) / 2,
      (low[2] + high[2]) / 2,
    );
    state.radius = Math.max(0.5, Math.hypot(high[0] - low[0], high[1] - low[1], high[2] - low[2]) / 2);
  }, [plan, shaded]);

  /** Drag to orbit: the one interaction a silhouette check actually needs. */
  useEffect(() => {
    const holder = holderRef.current;
    if (!holder) return;
    let dragging: number | null = null;
    let lastX = 0;
    let lastY = 0;
    const down = (event: PointerEvent): void => {
      if (event.button !== 0) return;
      dragging = event.pointerId;
      lastX = event.clientX;
      lastY = event.clientY;
      holder.setPointerCapture(event.pointerId);
    };
    const move = (event: PointerEvent): void => {
      const state = stateRef.current;
      if (dragging !== event.pointerId || !state) return;
      state.angle -= (event.clientX - lastX) * 0.01;
      state.pitch = Math.max(-1.45, Math.min(1.45, state.pitch + (event.clientY - lastY) * 0.008));
      lastX = event.clientX;
      lastY = event.clientY;
    };
    const up = (event: PointerEvent): void => {
      if (dragging !== event.pointerId) return;
      dragging = null;
      holder.releasePointerCapture(event.pointerId);
    };
    holder.addEventListener("pointerdown", down);
    holder.addEventListener("pointermove", move);
    holder.addEventListener("pointerup", up);
    holder.addEventListener("pointercancel", up);
    return () => {
      holder.removeEventListener("pointerdown", down);
      holder.removeEventListener("pointermove", move);
      holder.removeEventListener("pointerup", up);
      holder.removeEventListener("pointercancel", up);
    };
  }, []);

  return <figure className="image-preview voxel-preview">
    <div className="voxel-preview-canvas" ref={holderRef} role="img" aria-label={label} />
    <figcaption>{label}{plan ? ` · ${plan.counts.x} × ${plan.counts.y} × ${plan.counts.z} 体素` : ""}</figcaption>
  </figure>;
}
