import { Box3, Matrix4, Quaternion, Vector3 } from "three";
import { describe, expect, it, vi } from "vitest";
import { scaleTransformAbout, scenePlacement, type EditorActor, type EditorTransform } from "../editor/actors";
import { sceneToUeLocation, swapScaleAxes } from "../editor/transform";
import { SceneController } from "../scene/SceneController";

const PART = new Box3(new Vector3(-0.25, -0.5, 0), new Vector3(0.75, 0.5, 1));

function placedBounds(transform: EditorTransform): Box3 {
  const placement = scenePlacement(transform);
  return PART.clone().applyMatrix4(new Matrix4().compose(
    new Vector3(...placement.position),
    new Quaternion(...placement.quaternion),
    new Vector3(...placement.scale),
  ));
}

function harness(transforms: EditorTransform[]) {
  const actors: EditorActor[] = transforms.map((transform, id) => ({
    id, itemId: 7, actorId: id + 1, color: null, params: [], transform,
  }));
  const controller = Object.create(SceneController.prototype) as Record<string, any>;
  const gizmos = {
    setSelection: vi.fn(),
    setSelectionOffset: vi.fn(),
    setSelectionPreview: vi.fn(),
  };
  const localBoundsOfActor = vi.fn(() => [PART.clone()]);
  const origin: [number, number, number] = [-1, 0.5, -1];
  Object.assign(controller, {
    overlay: { localBoundsOfActor },
    transformOrigin: origin,
    scratchQuaternion: new Quaternion(),
    gizmos,
    boundsOf: (id: number, target: Box3) => {
      target.copy(placedBounds(actors[id].transform));
      return true;
    },
  });
  controller.setEditSelection(actors.map((actor) => actor.id), actors);
  gizmos.setSelection.mockClear();
  return { controller, gizmos, localBoundsOfActor, actors, origin };
}

function expectBox(actual: Box3, expected: Box3): void {
  actual.min.toArray().forEach((value, axis) => expect(value).toBeCloseTo(expected.min.getComponent(axis), 7));
  actual.max.toArray().forEach((value, axis) => expect(value).toBeCloseTo(expected.max.getComponent(axis), 7));
}

describe("zero-scale selection previews", () => {
  it.each([
    { mode: 2, location: [100, 200, 50], scale: [0, 0.0125, 0.0125], rotation: [0, 90, 0] },
    { mode: 2, location: [100, 200, 50], scale: [0, 2, 0], rotation: [12, 34, 56] },
    { mode: 3, location: [100, 200, 50], scale: [0, 0, 3] },
  ] as EditorTransform[])("matches recovered mode-$mode geometry and pivot offsets", (transform) => {
    const { controller, gizmos, origin, localBoundsOfActor } = harness([transform]);
    const factor: [number, number, number] = [1.25, 1, 1.5];
    controller.previewTransform({ mode: "scale", scale: new Vector3(...factor) });
    const boxes = gizmos.setSelection.mock.calls.at(-1)?.[0] as Box3[];
    const expected = placedBounds(scaleTransformAbout(transform, swapScaleAxes(factor), sceneToUeLocation(origin)));
    expectBox(boxes[0], expected);
    expect(gizmos.setSelectionPreview).not.toHaveBeenCalled();
    expect(localBoundsOfActor).toHaveBeenCalledTimes(1);

    controller.previewTransform({ mode: "scale", scale: new Vector3(1, 1, 1) });
    expectBox(gizmos.setSelection.mock.calls.at(-1)?.[0][0], placedBounds(transform));
    expect(localBoundsOfActor).toHaveBeenCalledTimes(1);
  });

  it("keeps mixed integer and floating previews consistent when recovering zeros", () => {
    const transforms: EditorTransform[] = [
      { mode: 2, location: [100, 200, 50], scale: [0, 0.0125, 0.0125], rotation: [0, 90, 0] },
      { mode: 3, location: [200, 200, 50], scale: [0, 2, 3] },
      { mode: 2, location: [300, 200, 50], scale: [2, 3, 4], rotation: [0, 0, 0] },
    ];
    const { controller, gizmos, origin, localBoundsOfActor } = harness(transforms);
    const factor: [number, number, number] = [1.25, 1, 1.25];
    controller.previewTransform({ mode: "scale", scale: new Vector3(...factor) });
    const boxes = gizmos.setSelection.mock.calls.at(-1)?.[0] as Box3[];
    transforms.forEach((transform, index) =>
      expectBox(boxes[index], placedBounds(scaleTransformAbout(transform, swapScaleAxes(factor), sceneToUeLocation(origin)))));
    expect(localBoundsOfActor).toHaveBeenCalledTimes(2);
  });

  it("preserves the constant-cost preview path for ordinary floating selections", () => {
    const { controller, gizmos, origin, localBoundsOfActor } = harness([{
      mode: 2, location: [100, 200, 50], scale: [2, 3, 4], rotation: [0, 90, 0],
    }]);
    controller.previewTransform({ mode: "scale", scale: new Vector3(1, 1, 0.5) });
    expect(gizmos.setSelectionPreview).toHaveBeenCalledWith(origin, expect.any(Quaternion), [1, 1, 0.5]);
    expect(gizmos.setSelection).not.toHaveBeenCalled();
    expect(localBoundsOfActor).not.toHaveBeenCalled();
  });
});
