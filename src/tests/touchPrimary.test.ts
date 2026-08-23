import { describe, expect, it } from "vitest";
import {
  PrimaryTouchArbiter,
  type PrimaryPointerInput,
} from "../scene/camera/touchPrimary";

function input(pointerId = 1): PrimaryPointerInput {
  return {
    pointerId,
    clientX: 100,
    clientY: 120,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
  };
}

describe("primary touch arbitration", () => {
  it("turns a one-finger release inside slop into exactly one scene tap", () => {
    const arbiter = new PrimaryTouchArbiter(6);
    const start = input();
    expect(arbiter.begin(start)).toBe(true);
    expect(arbiter.move(1, 104, 123)).toBe("pending");
    expect(arbiter.end(1)).toEqual({ kind: "tap", input: start });
    expect(arbiter.end(1)).toBe("ignored");
  });

  it("starts a one-finger scene drag only after crossing slop", () => {
    const arbiter = new PrimaryTouchArbiter(6);
    const start = input();
    arbiter.begin(start);
    expect(arbiter.move(1, 106, 120)).toBe("pending");
    expect(arbiter.move(1, 107, 120)).toEqual({ kind: "start", input: start });
    expect(arbiter.move(1, 140, 120)).toBe("ignored");
    expect(arbiter.end(1)).toEqual({ kind: "finish" });
  });

  it("lets two fingers cancel a pending first touch without emitting a tap or drag", () => {
    const arbiter = new PrimaryTouchArbiter(6);
    let editActions = 0;
    arbiter.begin(input());

    expect(arbiter.claimCamera()).toBe(true);
    if (arbiter.move(1, 130, 120) !== "ignored") editActions += 1;
    if (arbiter.end(1) !== "ignored") editActions += 1;
    expect(editActions).toBe(0);
  });

  it("refuses a late camera takeover once the first finger owns an edit drag", () => {
    const arbiter = new PrimaryTouchArbiter(6);
    arbiter.begin(input());
    expect(arbiter.move(1, 120, 120)).toEqual(expect.objectContaining({ kind: "start" }));
    expect(arbiter.claimCamera()).toBe(false);
    expect(arbiter.end(1)).toEqual({ kind: "finish" });
  });

  it("drops pending and active contacts on cancellation or teardown", () => {
    const arbiter = new PrimaryTouchArbiter(6);
    arbiter.begin(input());
    expect(arbiter.cancel(1)).toBe(true);
    expect(arbiter.end(1)).toBe("ignored");

    arbiter.begin(input(2));
    arbiter.move(2, 120, 120);
    arbiter.clear();
    expect(arbiter.end(2)).toBe("ignored");
  });
});
