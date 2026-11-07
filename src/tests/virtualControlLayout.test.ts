// 中文：虚拟按键布局几何测试——默认布局在四个参考舞台上不重叠、不出界、顶部中间留空。
import { describe, expect, it } from "vitest";
import { VIRTUAL_CONTROLS, VIRTUAL_CONTROL_IDS, virtualControl } from "../ui/virtual/virtualControlCatalog";
import {
  controlSize,
  defaultPlacement,
  mirrorPlacement,
  orientationOf,
  placedRect,
  placementFromRect,
  sanitizePlacement,
  snapToGrid,
  virtualLayoutScale,
} from "../ui/virtual/virtualControlLayout";
import {
  VIRTUAL_EDGE_MARGIN,
  type PlacedRect,
  type StageSize,
  type VirtualAnchor,
  type VirtualControlId,
  type VirtualControlPlacement,
} from "../ui/virtual/virtualControlTypes";

/**
 * The shallowest and narrowest stages the overlay has to work on: a phone in
 * landscape with the browser chrome showing, and a 360px-wide phone upright.
 */
const LANDSCAPE_STAGES: readonly StageSize[] = [
  { width: 780, height: 300 },
  { width: 844, height: 340 },
];
const PORTRAIT_STAGES: readonly StageSize[] = [
  { width: 390, height: 620 },
  { width: 360, height: 560 },
];

/** The band the transform dock moves into on touch; it must stay clear. */
function transformDockBand(stage: StageSize): PlacedRect {
  const width = Math.min(320, stage.width - 120);
  return { left: (stage.width - width) / 2, top: 0, width, height: 56 };
}

function overlaps(a: PlacedRect, b: PlacedRect): boolean {
  return a.left < b.left + b.width
    && b.left < a.left + a.width
    && a.top < b.top + b.height
    && b.top < a.top + a.height;
}

function defaultRects(stage: StageSize): { id: VirtualControlId; rect: PlacedRect; hidden: boolean }[] {
  const orientation = orientationOf(stage);
  return VIRTUAL_CONTROL_IDS.map((id) => {
    const placement = defaultPlacement(id, orientation);
    return {
      id,
      hidden: placement.hidden,
      rect: placedRect(placement, controlSize(id, placement.scale, 1), stage),
    };
  });
}

describe("virtual control layout geometry", () => {
  it("calls a square or wider stage landscape", () => {
    expect(orientationOf({ width: 800, height: 400 })).toBe("landscape");
    expect(orientationOf({ width: 400, height: 400 })).toBe("landscape");
    expect(orientationOf({ width: 390, height: 620 })).toBe("portrait");
  });

  it("scales a control and floors each dimension at the touch minimum", () => {
    expect(controlSize("move-stick", 1, 1)).toEqual({ width: 132, height: 132 });
    expect(controlSize("nudge-pad", 1, 1)).toEqual({ width: 108, height: 108 });
    expect(controlSize("move-stick", 1.5, 1)).toEqual({ width: 198, height: 198 });
    expect(controlSize("move-stick", 1, 1.25)).toEqual({ width: 165, height: 165 });
    // 48 * 0.8 = 38.4 and the 112x44 rocker's height are both under 44.
    expect(controlSize("undo", 0.8, 1)).toEqual({ width: 44, height: 44 });
    expect(controlSize("speed", 0.8, 1)).toEqual({ width: 90, height: 44 });
    expect(controlSize("speed", 1, 1)).toEqual({ width: 112, height: 44 });
  });

  it("converts every anchor into the same box", () => {
    const stage = { width: 800, height: 400 };
    const size = { width: 48, height: 48 };
    const base = { x: 20, y: 30, scale: 1, opacity: 1, hidden: false };
    expect(placedRect({ ...base, anchor: "top-left" }, size, stage))
      .toEqual({ left: 20, top: 30, width: 48, height: 48 });
    expect(placedRect({ ...base, anchor: "top-right" }, size, stage))
      .toEqual({ left: 732, top: 30, width: 48, height: 48 });
    expect(placedRect({ ...base, anchor: "bottom-left" }, size, stage))
      .toEqual({ left: 20, top: 322, width: 48, height: 48 });
    expect(placedRect({ ...base, anchor: "bottom-right" }, size, stage))
      .toEqual({ left: 732, top: 322, width: 48, height: 48 });
  });

  it("fits the default portrait controls on narrow and short phone stages", () => {
    for (const stage of [{ width: 280, height: 468 }, { width: 300, height: 500 }, { width: 350, height: 480 }]) {
      const fit = virtualLayoutScale(stage);
      const controls = VIRTUAL_CONTROL_IDS.map((id) => {
        const placement = defaultPlacement(id, "portrait");
        return { id, placement, rect: placedRect(placement, controlSize(id, 1, 1, fit), stage, fit) };
      }).filter(({ placement }) => !placement.hidden);
      for (let i = 0; i < controls.length; i += 1) {
        const current = controls[i];
        expect(current.rect.width).toBeGreaterThanOrEqual(36);
        expect(current.rect.left + current.rect.width).toBeLessThanOrEqual(stage.width);
        expect(current.rect.top + current.rect.height).toBeLessThanOrEqual(stage.height);
        for (const other of controls.slice(i + 1)) {
          expect(overlaps(current.rect, other.rect), `${stage.width}x${stage.height}: ${current.id} / ${other.id}`).toBe(false);
        }
      }
      const placement = { ...defaultPlacement("undo", "portrait"), x: 24, y: 36 };
      const rect = placedRect(placement, controlSize("undo", 1, 1, fit), stage, fit);
      expect(placementFromRect(rect, stage, placement, fit)).toEqual(placement);
    }
  });

  it("clamps a placement that a rotation pushed off the stage", () => {
    // A portrait right-hand column entry, applied to a landscape stage.
    const portrait = defaultPlacement("ctrl", "portrait");
    const landscapeStage = { width: 780, height: 300 };
    const rect = placedRect(portrait, controlSize("ctrl", 1, 1), landscapeStage);
    expect(rect.top).toBeLessThanOrEqual(landscapeStage.height - VIRTUAL_EDGE_MARGIN - rect.height);
    expect(rect.top).toBeGreaterThanOrEqual(VIRTUAL_EDGE_MARGIN);
    expect(rect.left).toBeGreaterThanOrEqual(VIRTUAL_EDGE_MARGIN);
  });

  it("pins to the margin when the stage cannot hold the box and both margins", () => {
    const stage = { width: 100, height: 100 };
    const rect = placedRect(defaultPlacement("move-stick", "landscape"), controlSize("move-stick", 1, 1), stage);
    expect(rect).toEqual({ left: VIRTUAL_EDGE_MARGIN, top: VIRTUAL_EDGE_MARGIN, width: 132, height: 132 });
  });

  it("round-trips an in-bounds placement through its pixel box in all four anchors", () => {
    const stage = { width: 800, height: 400 };
    const size = { width: 48, height: 48 };
    const anchors: readonly VirtualAnchor[] = ["top-left", "top-right", "bottom-left", "bottom-right"];
    for (const anchor of anchors) {
      const placement: VirtualControlPlacement = { anchor, x: 24, y: 36, scale: 1.25, opacity: 0.5, hidden: false };
      const rect = placedRect(placement, size, stage);
      expect(placementFromRect(rect, stage, placement)).toEqual(placement);
    }
  });

  it("re-derives the anchor from the quadrant the box was dragged into", () => {
    const stage = { width: 800, height: 400 };
    const keep = { scale: 1, opacity: 1, hidden: false };
    // Dragged from the top-left corner down into the bottom-right quadrant.
    expect(placementFromRect({ left: 700, top: 330, width: 48, height: 48 }, stage, keep))
      .toEqual({ anchor: "bottom-right", x: 52, y: 22, scale: 1, opacity: 1, hidden: false });
    // A box centred exactly on both midlines ties to bottom and to left.
    expect(placementFromRect({ left: 376, top: 176, width: 48, height: 48 }, stage, keep).anchor)
      .toBe("bottom-left");
  });

  it("never reports a negative offset for a box hanging off an edge", () => {
    const stage = { width: 800, height: 400 };
    const placement = placementFromRect({ left: -10, top: -10, width: 48, height: 48 }, stage, {
      scale: 1, opacity: 1, hidden: false,
    });
    expect(placement).toEqual({ anchor: "top-left", x: 0, y: 0, scale: 1, opacity: 1, hidden: false });
  });

  it("mirrors only the anchor", () => {
    const placement: VirtualControlPlacement = {
      anchor: "bottom-left", x: 12, y: 12, scale: 1.5, opacity: 0.4, hidden: true,
    };
    expect(mirrorPlacement(placement)).toEqual({ ...placement, anchor: "bottom-right" });
    expect(mirrorPlacement(mirrorPlacement(placement))).toEqual(placement);
    expect(mirrorPlacement({ ...placement, anchor: "top-right" }).anchor).toBe("top-left");
    expect(mirrorPlacement({ ...placement, anchor: "top-left" }).anchor).toBe("top-right");
  });

  it("snaps to a four pixel grid by default", () => {
    expect(snapToGrid(13)).toBe(12);
    expect(snapToGrid(14)).toBe(16);
    expect(snapToGrid(13, 8)).toBe(16);
    expect(snapToGrid(-13)).toBe(-12);
    expect(snapToGrid(Number.NaN)).toBe(0);
    expect(snapToGrid(13, 0)).toBe(12);
  });

  it("sanitizes a placement field by field", () => {
    const fallback = defaultPlacement("move-stick", "landscape");
    expect(sanitizePlacement(null, fallback)).toEqual(fallback);
    expect(sanitizePlacement("nope", fallback)).toEqual(fallback);
    expect(sanitizePlacement({ anchor: "middle", x: 40, y: 50 }, fallback)).toEqual({
      ...fallback, x: 40, y: 50,
    });
    expect(sanitizePlacement({ ...fallback, x: Number.NaN, scale: Number.NaN }, fallback)).toEqual(fallback);
    expect(sanitizePlacement({ ...fallback, x: -20, y: 99999 }, fallback)).toEqual({
      ...fallback, x: 0, y: 4000,
    });
    expect(sanitizePlacement({ ...fallback, scale: 9, opacity: 0 }, fallback)).toEqual({
      ...fallback, scale: 2, opacity: 0.2,
    });
    expect(sanitizePlacement({ ...fallback, hidden: "yes" }, fallback).hidden).toBe(false);
    expect(sanitizePlacement({ ...fallback, hidden: true }, fallback).hidden).toBe(true);
  });
});

describe("default layouts on the reference stages", () => {
  const stages = [...LANDSCAPE_STAGES, ...PORTRAIT_STAGES];

  it("gives every control a placement in both orientations", () => {
    for (const orientation of ["landscape", "portrait"] as const) {
      for (const id of VIRTUAL_CONTROL_IDS) {
        const placement = defaultPlacement(id, orientation);
        expect(placement.scale).toBe(1);
        expect(placement.opacity).toBe(1);
        expect(placement.hidden).toBe(virtualControl(id).defaultHidden === true);
        expect(placement.x).toBeGreaterThanOrEqual(0);
        expect(placement.y).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("hides exactly the catalog's default-hidden controls", () => {
    const hidden = VIRTUAL_CONTROLS.filter((control) => control.defaultHidden).map((control) => control.id);
    expect(hidden.length).toBeGreaterThan(0);
    for (const stage of stages) {
      const byId = new Map(defaultRects(stage).map((entry) => [entry.id, entry.hidden]));
      for (const id of hidden) expect(byId.get(id)).toBe(true);
    }
  });

  for (const stage of stages) {
    const label = `${stage.width}x${stage.height}`;

    it(`keeps every visible default control inside ${label} with the edge margin`, () => {
      for (const { id, rect, hidden } of defaultRects(stage)) {
        if (hidden) continue;
        expect(rect.left, `${id} left`).toBeGreaterThanOrEqual(VIRTUAL_EDGE_MARGIN);
        expect(rect.top, `${id} top`).toBeGreaterThanOrEqual(VIRTUAL_EDGE_MARGIN);
        expect(rect.left + rect.width, `${id} right`).toBeLessThanOrEqual(stage.width - VIRTUAL_EDGE_MARGIN);
        expect(rect.top + rect.height, `${id} bottom`).toBeLessThanOrEqual(stage.height - VIRTUAL_EDGE_MARGIN);
      }
    });

    it(`keeps even the hidden default controls inside ${label}`, () => {
      for (const { id, rect } of defaultRects(stage)) {
        expect(rect.left, `${id} left`).toBeGreaterThanOrEqual(0);
        expect(rect.top, `${id} top`).toBeGreaterThanOrEqual(0);
        expect(rect.left + rect.width, `${id} right`).toBeLessThanOrEqual(stage.width);
        expect(rect.top + rect.height, `${id} bottom`).toBeLessThanOrEqual(stage.height);
      }
    });

    it(`never overlaps two visible default controls on ${label}`, () => {
      // Worst case on purpose: every non-hidden control shown at once, which is
      // what editing a writable map with a selection and a region actually does.
      const visible = defaultRects(stage).filter((entry) => !entry.hidden);
      expect(visible.length).toBeGreaterThanOrEqual(17);
      for (let i = 0; i < visible.length; i += 1) {
        for (let j = i + 1; j < visible.length; j += 1) {
          expect(
            overlaps(visible[i].rect, visible[j].rect),
            `${visible[i].id} overlaps ${visible[j].id} on ${label}`,
          ).toBe(false);
        }
      }
    });

    it(`leaves the top-centre transform dock band free on ${label}`, () => {
      const band = transformDockBand(stage);
      expect(band.width).toBeGreaterThan(0);
      for (const { id, rect, hidden } of defaultRects(stage)) {
        if (hidden) continue;
        expect(overlaps(rect, band), `${id} intrudes into the dock band on ${label}`).toBe(false);
      }
    });
  }
});

describe("default layouts on stages narrower than the references", () => {
  /** A 667px landscape phone minus the 46px activity rail, and a 740px one. */
  const NARROW_LANDSCAPE: readonly StageSize[] = [
    { width: 621, height: 299 },
    { width: 694, height: 320 },
  ];

  it("keeps the visible landscape controls apart when the stage narrows (微调 never meets the fly column)", () => {
    for (const stage of NARROW_LANDSCAPE) {
      const visible = defaultRects(stage).filter((entry) => !entry.hidden);
      for (let a = 0; a < visible.length; a += 1) {
        for (let b = a + 1; b < visible.length; b += 1) {
          expect(
            overlaps(visible[a].rect, visible[b].rect),
            `${stage.width}x${stage.height}: ${visible[a].id} overlaps ${visible[b].id}`,
          ).toBe(false);
        }
      }
    }
  });
});

describe("pinning a hidden default", () => {
  it("lands each one clear of every visible default, one at a time", () => {
    for (const stage of [...LANDSCAPE_STAGES, ...PORTRAIT_STAGES]) {
      const rects = defaultRects(stage);
      const visible = rects.filter((entry) => !entry.hidden);
      for (const pinned of rects.filter((entry) => entry.hidden)) {
        for (const other of visible) {
          expect(
            overlaps(pinned.rect, other.rect),
            `${stage.width}x${stage.height}: pinning ${pinned.id} covers ${other.id}`,
          ).toBe(false);
        }
      }
    }
  });
});

describe("the viewport dock's band along the top edge", () => {
  async function band(orientation: "landscape" | "portrait", stage: { width: number; height: number }) {
    const layout = await import("../ui/virtual/virtualControlLayout");
    const { VIRTUAL_CONTROLS } = await import("../ui/virtual/virtualControlCatalog");
    const rects = VIRTUAL_CONTROLS
      .map((definition) => layout.defaultPlacement(definition.id, orientation))
      .map((placement, index) => ({ placement, id: VIRTUAL_CONTROLS[index].id }))
      .filter(({ placement }) => !placement.hidden)
      .map(({ placement, id }) => layout.placedRect(placement, layout.controlSize(id, placement.scale, 1), stage));
    return { insets: layout.dockBandInsets(rects, stage), rects, layout };
  }

  it("leaves the portrait dock between 撤销 and 更多, clear of every top-row control", async () => {
    const stage = { width: 360, height: 560 };
    const { insets, rects, layout } = await band("portrait", stage);
    expect(insets).toEqual({ left: 64, right: 64 });
    const dockLeft = insets.left;
    const dockRight = stage.width - insets.right;
    for (const rect of rects) {
      if (rect.top >= layout.DOCK_BAND_BOTTOM) continue;
      const overlaps = rect.left < dockRight && rect.left + rect.width > dockLeft;
      expect(overlaps, JSON.stringify(rect)).toBe(false);
    }
  });

  it("follows the controls actually on screen, and gives the full width back when none is left", async () => {
    const { dockBandInsets } = await import("../ui/virtual/virtualControlLayout");
    const stage = { width: 400, height: 300 };
    expect(dockBandInsets([], stage)).toEqual({ left: 8, right: 8 });
    // A control below the band does not count.
    expect(dockBandInsets([{ left: 8, top: 100, width: 48, height: 48 }], stage)).toEqual({ left: 8, right: 8 });
    // Two enlarged buttons that leave under 120px between them: full width.
    expect(dockBandInsets([
      { left: 8, top: 8, width: 150, height: 72 },
      { left: 242, top: 8, width: 150, height: 72 },
    ], stage)).toEqual({ left: 8, right: 8 });
  });
});
