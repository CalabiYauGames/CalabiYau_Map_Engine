// @vitest-environment node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { readActorRecord } from "../data/ActorRecordReader";
import { EditorModel } from "../editor/model";
import {
  createDefaultMosaSettings,
  decodeMosaSettings,
  encodeMosaSettings,
  updateMosaAttribute,
  updateMosaCardPrice,
} from "../tools/mosaSettings";
import { loadWasmPack, type WasmPack } from "./wasmPackHarness";

const PACK = resolve(dirname(fileURLToPath(import.meta.url)), "../generated/ugc.pack");
const GRID = { x: 128, y: 128, z: 128 };
const OPTIONS = {
  gameMode: 21,
  mapSize: 2,
  mapName: "MOSA",
  skyLevelNameIndex: 1,
  groundNameIndex: 0,
} as const;

let pack: WasmPack;

beforeAll(async () => {
  pack = await loadWasmPack(PACK);
});

describe("MOSA native settings actor", () => {
  it("round-trips complete raw parameters without treating their head as dye", () => {
    const initial = [
      ...encodeMosaSettings(createDefaultMosaSettings()),
      0x8000_0000,
      0xffff_ffff,
      0x7f80_0001,
      0xff80_0000,
    ];
    const source = pack.build({
      target: "blank",
      options: OPTIONS,
      actors: [{
        transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
        itemId: 999,
        actorId: 7,
        color: null,
        rawParamBits: initial,
      }],
    }).bytes;
    const compiled = pack.compile(source, "MOSA settings");
    const { manifest } = compiled.loadedScene;

    expect(initial).toHaveLength(124);
    expect(manifest.customParams).toEqual([{
      index: 0,
      values: initial,
      encoding: "float32-bits",
    }]);
    expect(readActorRecord(compiled.loadedScene.actors, 0).itemId).toBe(999);

    const model = new EditorModel(compiled.loadedScene.actors, GRID, manifest.links, manifest.customParams);
    expect(model.actor(0)).toMatchObject({ itemId: 999, color: null, params: initial });
    expect(model.occupantAt([0, 0, 0])).toBeNull();
    expect(model.setMosaSettingsParams(initial)).toBe(false);
    expect(model.dirty).toBe(false);

    const changed = updateMosaCardPrice(updateMosaCardPrice(updateMosaAttribute(
      decodeMosaSettings(initial),
      1,
      750,
    ), 900001, 640), 900045, 1250);
    const next = encodeMosaSettings(changed);
    expect(model.setMosaSettingsParams(next)).toBe(true);
    expect(model.plan().edited).toEqual([{ index: 0, rawParamBits: next }]);
    expect(model.undo()).toBe(true);
    expect(model.mosaSettingsParams()).toEqual(initial);
    expect(model.redo()).toBe(true);
    expect(model.mosaSettingsParams()).toEqual(next);

    const edited = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    const reopened = pack.compile(edited.bytes, "MOSA settings edited");
    const raw = reopened.loadedScene.manifest.customParams[0]?.values;
    expect(raw).toEqual(next);
    expect(decodeMosaSettings(raw).attributes.find((entry) => entry.attributeId === 1)?.value).toBe(750);
    expect(decodeMosaSettings(raw).prices.find((entry) => entry.cardId === 900001)?.price).toBe(640);
    expect(decodeMosaSettings(raw).prices.find((entry) => entry.cardId === 900045)?.price).toBe(1250);
  });

  it("creates the hidden singleton without replacing or overlaying the origin block", () => {
    const source = pack.build({
      target: "blank",
      options: OPTIONS,
      actors: [{ transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 }, itemId: 1, color: null }],
    }).bytes;
    const compiled = pack.compile(source, "blank MOSA");
    const { manifest } = compiled.loadedScene;
    const model = new EditorModel(compiled.loadedScene.actors, GRID, manifest.links, manifest.customParams);
    const raw = encodeMosaSettings(createDefaultMosaSettings());

    expect(model.setMosaSettingsParams(raw)).toBe(true);
    expect(model.occupantAt([0, 0, 0])).toBe(0);
    expect(model.overlayActors()).toEqual([]);
    expect(model.mosaSettingsParams()).toEqual(raw);
    expect(model.plan().added).toEqual([expect.objectContaining({ itemId: 999, color: null, rawParamBits: raw })]);
    expect(model.undo()).toBe(true);
    expect(model.mosaSettingsParams()).toBeNull();
    expect(model.redo()).toBe(true);

    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    const reopened = pack.compile(written.bytes, "created MOSA settings");
    expect(reopened.loadedScene.manifest.actorCount).toBe(2);
    expect(readActorRecord(reopened.loadedScene.actors, 0).itemId).toBe(1);
    expect(readActorRecord(reopened.loadedScene.actors, 1).itemId).toBe(999);
    expect(reopened.loadedScene.manifest.customParams).toEqual([{
      index: 1,
      values: raw,
      encoding: "float32-bits",
    }]);
  });

  it("preserves a short malformed settings array during an unrelated save", () => {
    const words = [0xffff_ffff];
    const source = pack.build({
      target: "blank",
      options: OPTIONS,
      actors: [{
        transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
        itemId: 999,
        color: null,
        rawParamBits: words,
      }],
    }).bytes;

    const saved = pack.build({ target: "edit", sourceBytes: source, plan: {} });
    expect(saved.repairedCount).toBe(0);
    expect(saved.bytes).toEqual(source);
    expect(pack.compile(saved.bytes, "short MOSA").loadedScene.manifest.customParams).toEqual([{
      index: 0,
      values: words,
      encoding: "float32-bits",
    }]);
  });

  it("rejects the hidden singleton through ordinary block placement", () => {
    const source = pack.build({ target: "blank", options: OPTIONS, actors: [] }).bytes;
    const compiled = pack.compile(source, "blank placement guard");
    const { manifest } = compiled.loadedScene;
    const model = new EditorModel(compiled.loadedScene.actors, GRID, manifest.links, manifest.customParams);
    const request = { itemId: 999, rotationIndex: 0, color: null } as const;

    expect(model.place({ ...request, cell: [1, 1, 1] })).toBeNull();
    expect(model.placeBrush([[1, 1, 1], [2, 1, 1]], request, "replace")).toEqual([]);
    expect(model.dirty).toBe(false);
    expect(model.plan().added).toEqual([]);
    expect(model.mosaSettingsParams()).toBeNull();
  });

  it("does not convert ordinary actors to or from the hidden settings singleton", () => {
    const raw = encodeMosaSettings(createDefaultMosaSettings());
    const source = pack.build({
      target: "blank",
      options: OPTIONS,
      actors: [
        { transform: { mode: 1, cell: [1, 1, 1], rotationIndex: 0 }, itemId: 1, color: null },
        {
          transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
          itemId: 999,
          color: null,
          rawParamBits: raw,
        },
      ],
    }).bytes;
    const compiled = pack.compile(source, "item conversion guard");
    const { manifest } = compiled.loadedScene;
    const model = new EditorModel(compiled.loadedScene.actors, GRID, manifest.links, manifest.customParams);

    expect(model.setItem([0], 999)).toBe(false);
    expect(model.setItem([1], 1)).toBe(false);
    expect(model.actor(0)?.itemId).toBe(1);
    expect(model.actor(1)?.itemId).toBe(999);
    expect(model.dirty).toBe(false);
    expect(model.plan()).toMatchObject({ added: [], edited: [], deleted: [] });
  });

  it("rejects ambiguous raw and dyed actor requests before crossing the WASM boundary", () => {
    expect(() => pack.build({
      target: "blank",
      options: OPTIONS,
      actors: [{
        transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
        itemId: 999,
        color: [255, 255, 255],
        rawParamBits: [0],
      }],
    })).toThrow(/raw actor parameters/i);
  });
});
