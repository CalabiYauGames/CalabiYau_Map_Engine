/**
 * Turn generator batches into editor placements.
 *
 * A generator hands back the same `ActorBatch` records the `.data` writer takes.
 * Adding them to the open map means expressing each record as a `NewActor`, so
 * the edit becomes ordinary model content: undoable, selectable, and saved with
 * the map rather than exported to a new file.
 *
 * The unit conventions line up on purpose. Batch cells are grid cells, batch
 * positions are Unreal centimetres, and batch colours are raw linear float32 --
 * exactly what `EditorTransform` and `EditorActor` store.
 */

// 中文：把生成器的 ActorBatch 转成可直接放进编辑器的 NewActor。

import type { ActorBatch } from "../data/compileInWorker";
import { mode3Scale, type NewActor } from "./actors";
import type { Cell } from "./cells";
import { linearRgb } from "./linearColor";
import type { Vector3 } from "./transform";

function colorAt(colors: Float32Array, index: number): [number, number, number] {
  return linearRgb([colors[index * 3], colors[index * 3 + 1], colors[index * 3 + 2]]);
}

function locationAt(values: Float32Array, index: number): Vector3 {
  return [values[index * 3], values[index * 3 + 1], values[index * 3 + 2]] as Vector3;
}

function scaleAt(values: Float32Array, index: number): Vector3 {
  return [values[index * 3], values[index * 3 + 1], values[index * 3 + 2]] as Vector3;
}

export function actorsFromBatch(batch: ActorBatch | ActorBatch[]): NewActor[] {
  const batches = Array.isArray(batch) ? batch : [batch];
  const actors: NewActor[] = [];
  for (const item of batches) {
    if (item.kind === "blocks") {
      for (let index = 0; index < item.itemIds.length; index += 1) {
        actors.push({
          itemId: item.itemIds[index],
          actorId: 0,
          color: colorAt(item.colors, index),
          params: [],
          transform: {
            mode: 1,
            cell: [item.cells[index * 3], item.cells[index * 3 + 1], item.cells[index * 3 + 2]] as Cell,
            rotationIndex: item.rotation & 3,
          },
        });
      }
      continue;
    }
    if (item.kind === "plates") {
      for (let index = 0; index < item.itemIds.length; index += 1) {
        actors.push({
          itemId: item.itemIds[index],
          actorId: 0,
          color: colorAt(item.colors, index),
          params: [],
          transform: {
            mode: 2,
            location: locationAt(item.positions, index),
            scale: [...item.scale] as Vector3,
            rotation: [...item.rotation] as Vector3,
          },
        });
      }
      continue;
    }
    if (item.kind === "oriented-boxes") {
      for (let index = 0; index < item.itemIds.length; index += 1) {
        actors.push({
          itemId: item.itemIds[index],
          actorId: 0,
          color: colorAt(item.colors, index),
          params: [],
          transform: {
            mode: 2,
            location: locationAt(item.positions, index),
            scale: scaleAt(item.scales, index),
            rotation: [
              item.rotations[index * 3],
              item.rotations[index * 3 + 1],
              item.rotations[index * 3 + 2],
            ] as Vector3,
          },
        });
      }
      continue;
    }
    if (item.kind === "axis-aligned") {
      for (let index = 0; index < item.itemIds.length; index += 1) {
        actors.push({
          itemId: item.itemIds[index],
          actorId: 0,
          color: colorAt(item.colors, index),
          params: [],
          transform: {
            mode: 3,
            location: locationAt(item.positions, index),
            scale: mode3Scale([
              item.scales[index * 3],
              item.scales[index * 3 + 1],
              item.scales[index * 3 + 2],
            ]),
          },
        });
      }
      continue;
    }
    for (let index = 0; index < item.itemIds.length; index += 1) {
      actors.push({
        itemId: item.itemIds[index],
        actorId: 0,
        color: colorAt(item.colors, index),
        params: [],
        transform: {
          mode: 2,
          location: locationAt(item.positions, index),
          scale: scaleAt(item.scales, index),
          rotation: [...item.rotation] as Vector3,
        },
      });
    }
  }
  return actors;
}
