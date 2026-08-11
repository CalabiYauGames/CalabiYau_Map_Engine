import { describe, expect, it } from "vitest";
import { askConfirm, useConfirmStore } from "../state/confirmStore";

/**
 * The app's own confirmations, in place of `window.confirm`.
 *
 * The store is what makes an async dialog usable from the flows that ask --
 * switching maps, deleting files -- so what is tested here is the promise
 * discipline: every ask is answered exactly once, and no caller is ever left
 * waiting on a dialog that is no longer on screen.
 */
describe("confirm store", () => {
  const request = { title: "删除这一项？", message: "删除后无法恢复。", danger: true };

  it("puts the question up and resolves it with the answer", async () => {
    const asked = askConfirm(request);
    expect(useConfirmStore.getState().open).toMatchObject({ title: "删除这一项？" });
    useConfirmStore.getState().answer(true);
    expect(await asked).toBe(true);
    expect(useConfirmStore.getState().open).toBeNull();
  });

  it("resolves false when it is dismissed", async () => {
    const asked = askConfirm(request);
    useConfirmStore.getState().answer(false);
    expect(await asked).toBe(false);
  });

  it("answers an outstanding question 'no' when a second one arrives", async () => {
    const first = askConfirm({ title: "第一个", message: "..." });
    const second = askConfirm({ title: "第二个", message: "..." });
    // The first caller is not left waiting on a dialog nobody can see, and it
    // gets the answer that changes nothing.
    expect(await first).toBe(false);
    expect(useConfirmStore.getState().open).toMatchObject({ title: "第二个" });
    useConfirmStore.getState().answer(true);
    expect(await second).toBe(true);
  });

  it("ignores an answer with nothing to answer", () => {
    expect(() => useConfirmStore.getState().answer(true)).not.toThrow();
    expect(useConfirmStore.getState().open).toBeNull();
  });
});
