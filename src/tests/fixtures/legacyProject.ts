import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { sha256Hex } from "../../api/sha256";
import type { EditPlan } from "../../data/compileInWorker";
import { openArchiveEnvelope, sealArchiveEnvelope } from "../../data/ugc/archiveEnvelope";
import { decodeActorChunk } from "../../project/actorChunkCodec";
import type { ActorRecord } from "../../project/model";

// The HEAD V1 grammar is intentionally independent of the current writer.
export function encodeLegacyActorChunk(index: number, actors: readonly ActorRecord[]): Uint8Array<ArrayBuffer> {
  const output: number[] = [];
  const number = (length: number, write: (view: DataView) => void) => {
    const bytes = new Uint8Array(length);
    write(new DataView(bytes.buffer));
    output.push(...bytes);
  };
  const u8 = (value: number) => output.push(value);
  const u16 = (value: number) => number(2, (view) => view.setUint16(0, value, true));
  const u32 = (value: number) => number(4, (view) => view.setUint32(0, value, true));
  const u64 = (value: number) => number(8, (view) => view.setBigUint64(0, BigInt(value), true));
  const f64 = (value: number) => number(8, (view) => view.setFloat64(0, value, true));
  const vector = (value: readonly number[]) => value.forEach(f64);
  output.push(0x43, 0x59, 0x41, 0x43, 0x54, 0x52, 0, 0x0a);
  u16(1);
  u16(0);
  u32(index);
  u32(actors.length);
  for (const actor of actors) {
    const id = strToU8(actor.id);
    u16(id.byteLength);
    output.push(...id);
    u8(actor.nativeId === undefined ? 0 : 1);
    if (actor.nativeId !== undefined) u64(actor.nativeId);
    u64(actor.itemId);
    u64(actor.actorId);
    u8(actor.transform.mode);
    if (actor.transform.mode === 1) {
      vector(actor.transform.cell);
      u64(actor.transform.rotationIndex);
    } else {
      vector(actor.transform.location);
      vector(actor.transform.scale);
      if (actor.transform.mode === 2) vector(actor.transform.rotation);
    }
    u8(actor.color === null ? 0 : 1);
    if (actor.color !== null) {
      for (const channel of actor.color) {
        if (!Number.isInteger(channel) || channel < 0 || channel > 255) throw new Error("fixture color is not RGB8");
        u8(channel);
      }
    }
    u32(actor.params.length);
    actor.params.forEach(f64);
    u8(Number(actor.capabilities.translate)
      | (Number(actor.capabilities.rotateAxes[0]) << 1)
      | (Number(actor.capabilities.rotateAxes[1]) << 2)
      | (Number(actor.capabilities.rotateAxes[2]) << 3)
      | (Number(actor.capabilities.scale) << 4));
  }
  return Uint8Array.from(output);
}

interface FixtureProject {
  schemaVersion: string;
  project: { cugcSchemaVersion: string };
  editPlanChain?: EditPlan[];
  editPlan?: EditPlan;
}

interface FixturePrefabs {
  schemaVersion: number;
  definitions: Array<{
    exchange?: unknown;
    objectTemplate: { actors: Array<{ color: [number, number, number] | null }> };
  }>;
}

interface FixtureManifest {
  schemaVersion: string;
  entries: Array<{ path: string; bytes: number; sha256: string }>;
}

function byteColor(color: readonly number[] | null): [number, number, number] | null {
  if (color === null) return null;
  const bytes = color.map((channel) => {
    const byte = Math.round(channel * 255);
    if (!Number.isFinite(channel) || byte < 0 || byte > 255 || Math.fround(byte / 255) !== channel) {
      throw new Error("legacy test fixtures require exactly representable RGB8/255 colors");
    }
    return byte;
  });
  if (bytes.length !== 3) throw new Error("legacy test fixture color must contain three channels");
  return bytes as [number, number, number];
}

function downgradePlan(plan: EditPlan): void {
  for (const actor of plan.added ?? []) actor.color = byteColor(actor.color);
  for (const actor of plan.edited ?? []) {
    if (actor.color !== undefined) actor.color = byteColor(actor.color)!;
  }
}

/**
 * Build a genuine old encrypted container from a test-created current project.
 * NativeBaseline, params/rawParamBits and passive entries remain byte-for-byte
 * source-owned. Exchange provenance is deliberately outside this fixture tool.
 */
export async function downgradeCugcV2ForTest(encoded: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const files = unzipSync(await openArchiveEnvelope("cugc", encoded));
  const manifest = JSON.parse(strFromU8(files["manifest.json"])) as FixtureManifest;
  const project = JSON.parse(strFromU8(files["project/project.json"])) as FixtureProject;
  const prefabs = JSON.parse(strFromU8(files["prefabs/definitions.json"])) as FixturePrefabs;
  if (manifest.schemaVersion !== "2.0.0" || project.schemaVersion !== "2.0.0"
    || project.project.cugcSchemaVersion !== "2.0.0" || prefabs.schemaVersion !== 2) {
    throw new Error("legacy test fixture source must be an exact current CUGC");
  }
  manifest.schemaVersion = "1.0.0";
  project.schemaVersion = "1.0.0";
  project.project.cugcSchemaVersion = "1.0.0";
  for (const plan of project.editPlanChain ?? []) downgradePlan(plan);
  if (project.editPlan) downgradePlan(project.editPlan);
  prefabs.schemaVersion = 1;
  for (const definition of prefabs.definitions) {
    if (definition.exchange !== undefined) throw new Error("legacy test fixture does not rewrite UGCP exchange history");
    for (const actor of definition.objectTemplate.actors) actor.color = byteColor(actor.color);
  }
  files["project/project.json"] = strToU8(JSON.stringify(project));
  files["prefabs/definitions.json"] = strToU8(JSON.stringify(prefabs));
  for (const entry of manifest.entries) {
    const match = /^actors\/chunk-([0-9]{6})\.bin$/.exec(entry.path);
    if (match) {
      const index = Number(match[1]);
      const decoded = decodeActorChunk(files[entry.path], index, {
        maxActors: 10_000,
        maxBytes: 32 * 1_048_576,
        maxParamsPerActor: 65_536,
      });
      const actors = decoded.actors.map((actor) => ({ ...actor, color: byteColor(actor.color) }));
      files[entry.path] = encodeLegacyActorChunk(index, actors);
    }
    entry.bytes = files[entry.path].byteLength;
    entry.sha256 = await sha256Hex(Uint8Array.from(files[entry.path]).buffer);
  }
  files["manifest.json"] = strToU8(JSON.stringify(manifest));
  return sealArchiveEnvelope("cugc", zipSync(files, { level: 6, mtime: new Date(Date.UTC(1980, 0, 1)) }));
}
