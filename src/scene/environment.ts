import {
  BackSide,
  BoxGeometry,
  Color,
  Mesh,
  MeshBasicMaterial,
  PMREMGenerator,
  Scene,
  SphereGeometry,
  type Texture,
  type WebGLRenderer,
} from "three";

/**
 * What a reflective surface in this map sees when it looks around.
 *
 * `MeshStandardMaterial` needs an environment or it has nothing to be shiny
 * with: metalness reads entirely from the reflection, so a metal surface under
 * lights alone comes out black, and a polished one loses the only cue that says
 * it is polished. The glass is the clearest case -- its base colour is nearly
 * black, which is correct for a surface that is almost all reflection, and
 * without an environment the pane simply disappears into a dark rectangle.
 *
 * The environment is generated rather than shipped. A cube map would be another
 * artifact to bake, serve and version for something the map does not contain:
 * these are interior scenes with no sky box of their own, and what a reflection
 * has to convey is only "bright above, ground below, and roughly the colours
 * the lights are". A three-metre box with a gradient painted on it, blurred
 * into a radiance map by `PMREMGenerator`, conveys exactly that -- and it is
 * built from the same three colours as the lighting rig, so a reflection and a
 * diffuse response never disagree about where the light is coming from.
 */
const SKY_COLOR = 0xdfeaff;
const HORIZON_COLOR = 0x9aa6b4;
const GROUND_COLOR = 0x5c6068;
/** A soft disc standing in for the key light, so a gloss highlight has an edge. */
const SUN_COLOR = 0xfff4e2;
const SUN_INTENSITY = 6;

function panel(color: number, intensity = 1): MeshBasicMaterial {
  return new MeshBasicMaterial({ color: new Color().setHex(color).multiplyScalar(intensity), side: BackSide });
}

/**
 * Build the room the probe is rendered from.
 *
 * Six faces rather than a gradient shader: the box is rendered once, into a
 * mip chain that is then blurred, so the cost is paid at load and the shape
 * only has to be right at the scale a blurred reflection can resolve.
 */
function createEnvironmentScene(): Scene {
  const scene = new Scene();
  const box = new BoxGeometry(1, 1, 1);
  const materials = [
    panel(HORIZON_COLOR),
    panel(HORIZON_COLOR),
    panel(SKY_COLOR),
    panel(GROUND_COLOR),
    panel(HORIZON_COLOR),
    panel(HORIZON_COLOR),
  ];
  scene.add(new Mesh(box, materials));
  // Placed where the key light is, so the highlight it leaves on a polished
  // surface lands where the shading says it should.
  const sun = new Mesh(new SphereGeometry(0.16, 12, 8), new MeshBasicMaterial({
    color: new Color().setHex(SUN_COLOR).multiplyScalar(SUN_INTENSITY),
    side: BackSide,
  }));
  sun.position.set(0.28, 0.45, 0.18).normalize().multiplyScalar(0.42);
  scene.add(sun);
  return scene;
}

/**
 * Generate the radiance map, and hand back the way to release it.
 *
 * The generator holds render targets and compiled shaders of its own, so it is
 * disposed immediately; the texture it produced outlives it and is the caller's
 * to free.
 */
export function createEnvironment(renderer: WebGLRenderer): Texture {
  const generator = new PMREMGenerator(renderer);
  const scene = createEnvironmentScene();
  const target = generator.fromScene(scene, 0.04);
  scene.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) material.dispose();
  });
  generator.dispose();
  return target.texture;
}
