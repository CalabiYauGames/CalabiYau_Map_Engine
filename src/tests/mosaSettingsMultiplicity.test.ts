// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EditorActor } from "../editor/actors";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";

function settingsActor(id: number): EditorActor {
  return {
    id,
    itemId: 999,
    actorId: id + 1,
    color: null,
    params: [],
    transform: { mode: 1, cell: [id, 0, 0], rotationIndex: 0 },
  };
}

describe("MOSA settings singleton validation", () => {
  it("refuses to read or update an ambiguous map with duplicate ItemID 999 records", () => {
    const { buffer } = encodeOverlay([settingsActor(0), settingsActor(1)]);
    const model = new EditorModel(buffer, { x: 16, y: 16, z: 16 });

    expect(() => model.mosaSettingsParams()).toThrow(/多个 ItemID 999/);
    expect(() => model.setMosaSettingsParams([0])).toThrow(/多个 ItemID 999/);
    expect(model.dirty).toBe(false);
    expect(model.plan().edited).toEqual([]);
  });
});
