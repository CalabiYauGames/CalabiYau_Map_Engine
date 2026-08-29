// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { OverlayArtifact } from "../editor/overlay";
import { SceneController } from "../scene/SceneController";

type GhostHarness = Record<string, any>;

function artifact(id: number): OverlayArtifact {
  return { buffer: new ArrayBuffer(0), ids: [id], params: [[]] };
}

function harness(): {
  controller: GhostHarness;
  buildInto: ReturnType<typeof vi.fn>;
  ghost: {
    makePreview: ReturnType<typeof vi.fn>;
    setSceneOffset: ReturnType<typeof vi.fn>;
    showRecordPrefix: ReturnType<typeof vi.fn>;
  };
} {
  const controller = Object.create(SceneController.prototype) as GhostHarness;
  const buildInto = vi.fn((_batch: unknown, value: OverlayArtifact | null) => value !== null);
  const ghost = {
    makePreview: vi.fn(),
    setSceneOffset: vi.fn(),
    showRecordPrefix: vi.fn(),
  };
  Object.assign(controller, {
    ghost,
    ghostArtifact: null,
    ghostPersistentCount: 0,
    ghostTargetValid: null,
    buildInto,
  });
  return { controller, buildInto, ghost };
}

describe("SceneController ghost previews", () => {
  it("reuses one decoded batch while the same artifact moves between cells", () => {
    const { controller, buildInto, ghost } = harness();
    const preview = artifact(7);

    controller.setGhost(preview, 1, true, [0, 0, 0]);
    controller.setGhost(preview, 1, false, [4, 2, -3]);

    expect(buildInto).toHaveBeenCalledTimes(1);
    expect(buildInto).toHaveBeenCalledWith(ghost, preview);
    expect(ghost.makePreview).toHaveBeenCalledTimes(1);
    expect(ghost.setSceneOffset.mock.calls).toEqual([
      [[0, 0, 0]],
      [[4, 2, -3]],
    ]);
    expect(ghost.showRecordPrefix.mock.calls).toEqual([[null], [1]]);
  });

  it("rebuilds for a new artifact and clears the offset when the ghost retires", () => {
    const { controller, buildInto, ghost } = harness();
    const first = artifact(1);
    const second = artifact(2);

    controller.setGhost(first, 0, true, [8, 0, 0]);
    controller.setGhost(second, 0, true, [1, 0, 0]);
    controller.setGhost(null);
    controller.setGhost(null);

    expect(buildInto.mock.calls).toEqual([
      [ghost, first],
      [ghost, second],
      [ghost, null],
    ]);
    expect(ghost.makePreview).toHaveBeenCalledTimes(2);
    expect(ghost.setSceneOffset).toHaveBeenLastCalledWith([0, 0, 0]);
  });
});
