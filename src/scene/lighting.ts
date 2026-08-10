import { DirectionalLight, HemisphereLight, type Light } from "three";

/**
 * The lighting rig, matched to the game's creator mode.
 *
 * Nothing here casts a shadow, so the whole job is to keep flat-shaded boxes
 * readable while staying bright and low contrast, and to keep every lit surface
 * comfortably under one so that only the emissive materials cross the bloom
 * threshold. A hemisphere light does most of it -- sky above, bounce below,
 * which separates a floor from a ceiling on its own -- with a warm key for
 * facing direction and a cool fill so the side facing away is tinted rather
 * than black. The single ambient light this replaced lit all six faces of a
 * cube identically and left the geometry to be read entirely from its edges.
 *
 * Shared with the end-to-end asset sheet: an item photographed under different
 * light than the scene draws it under is not evidence about the scene.
 */
const SKY_COLOR = 0xdfeaff;
const GROUND_BOUNCE_COLOR = 0x5c6068;
const KEY_COLOR = 0xfff4e2;
const FILL_COLOR = 0xbed2f0;

export function createSceneLights(): Light[] {
  const key = new DirectionalLight(KEY_COLOR, 1.5);
  key.position.set(80, 140, 50);
  const fill = new DirectionalLight(FILL_COLOR, 0.45);
  fill.position.set(-90, 50, -70);
  return [new HemisphereLight(SKY_COLOR, GROUND_BOUNCE_COLOR, 2.1), key, fill];
}
