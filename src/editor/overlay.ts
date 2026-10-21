/**
 * Editor actors, in the artifact the scene decoder already understands.
 *
 * The renderer's path from bytes to batched instances -- `decodeActors`, then
 * `ActorBatch.build` -- is the same work the overlay needs, chunking and
 * paint-permission rules included. Rather than grow a second path for edited
 * actors, they are encoded into the very same `UGCA/2` layout the compiler
 * produces and fed through it. The overlay is small, so this costs a few
 * microseconds per edit and keeps exactly one implementation of "how an actor
 * becomes an instance".
 *
 * The record index a decoded instance carries is its position in *this*
 * buffer, so the parallel `ids` array is what turns a raycast hit back into an
 * editor actor.
 */

// 中文：把编辑后的 actor 编码成 UGCA/2 覆盖缓冲，复用渲染解码路径。
import { UGCA_HEADER_SIZE, UGCA_RECORD_STRIDE, UGCA_COLOR_OFFSET, UGCA_FLAG_HAS_COLOR } from "../data/ActorRecordReader";
import { scenePlacement, type EditorActor } from "./actors";

// 中文：覆盖缓冲及其并行的编辑器 id / 参数表。
export interface OverlayArtifact {
  buffer: ArrayBuffer;
  /** Editor ids, indexed by the record index the decoder reports. */
  ids: number[];
  /**
   * Each actor's parameters past the dye, indexed the same way.
   *
   * `UGCA/2` has no room for them and the renderer needs them: 防御塔's
   * attack-range ring is drawn at the size its own `TurretAttackRange` says, so
   * an edited tower has to carry that number into the batch like a compiled one
   * carries it on the manifest.
   */
  params: number[][];
}

// 中文：编码覆盖 actor；记录顺序即解码后的 id 索引。
export function encodeOverlay(actors: readonly EditorActor[]): OverlayArtifact {
  const out = new ArrayBuffer(UGCA_HEADER_SIZE + actors.length * UGCA_RECORD_STRIDE);
  const view = new DataView(out);
  view.setUint8(0, 0x55); // 'U'
  view.setUint8(1, 0x47); // 'G'
  view.setUint8(2, 0x43); // 'C'
  view.setUint8(3, 0x41); // 'A'
  view.setUint16(4, 2, true);
  view.setUint16(6, UGCA_HEADER_SIZE, true);
  view.setUint32(8, actors.length, true);
  view.setUint32(12, UGCA_RECORD_STRIDE, true);

  const ids: number[] = new Array(actors.length);
  const params: number[][] = new Array(actors.length);
  actors.forEach((actor, index) => {
    const { position, quaternion, scale } = scenePlacement(actor.transform);
    const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
    view.setInt32(offset, actor.actorId, true);
    view.setUint16(offset + 4, actor.itemId, true);
    view.setUint8(offset + 6, actor.transform.mode);
    view.setUint8(offset + 7, actor.color === null ? 0 : UGCA_FLAG_HAS_COLOR);
    for (let axis = 0; axis < 3; axis += 1) {
      view.setFloat32(offset + 8 + axis * 4, position[axis], true);
      view.setFloat32(offset + 36 + axis * 4, scale[axis], true);
      // A record with no colour still has to carry a legal one: the reader
      // rejects anything outside the unit range whether the flag is set or not.
      view.setFloat32(offset + UGCA_COLOR_OFFSET + axis * 4, actor.color === null ? 1 : actor.color[axis] / 255, true);
    }
    for (let part = 0; part < 4; part += 1) view.setFloat32(offset + 20 + part * 4, quaternion[part], true);
    ids[index] = actor.id;
    params[index] = actor.params;
  });
  return { buffer: out, ids, params };
}
