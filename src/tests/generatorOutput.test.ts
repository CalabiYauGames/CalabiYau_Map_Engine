import { describe, expect, it } from "vitest";
import { generatorActions, generatorTargetNote } from "../tools/generatorOutput";

/**
 * What the generators' footer offers, which is where the bug this table was
 * written for lived: a button labelled 生成并保存 that, for an append, wrote a
 * fresh file somewhere else and left the map it claimed to append to untouched
 * -- so nothing that came out of the picture tool could ever be saved *into* the
 * map that was open.
 */
describe("generator actions", () => {
  it("offers a new map one save, and it is the picker's", () => {
    const actions = generatorActions("blank", true, "晴天关");
    expect(actions.map((button) => button.action)).toEqual(["preview", "save"]);
    expect(actions[1].label).toBe("生成并保存");
  });

  it("offers an append both a write-back and a copy, and makes the write-back primary", () => {
    const actions = generatorActions("append", true, "晴天关");
    expect(actions.map((button) => button.action)).toEqual(["preview", "save", "overwrite"]);
    expect(actions.map((button) => button.label)).toEqual(["生成并预览", "另存副本", "写回地图"]);
    expect(actions.filter((button) => button.primary).map((button) => button.action)).toEqual(["overwrite"]);
    // Both buttons name the file they are about to touch: with two saves on one
    // row, "保存" on its own no longer says which of them a click is asking for.
    expect(actions[1].title).toContain("晴天关");
    expect(actions[2].title).toContain("晴天关");
  });

  it("never offers to write back to a map with no file behind it", () => {
    // A generated preview, or an entry from the old uploader: appendable, but
    // there is nothing on disk to overwrite, so the picker is the only offer.
    const actions = generatorActions("append", false, "未命名");
    expect(actions.map((button) => button.action)).toEqual(["preview", "save"]);
    expect(actions[1].title).toContain("没有可写回的源文件");
  });

  it("says where the result lands, and never claims the original is untouched", () => {
    expect(generatorTargetNote("blank", false, "")).toContain(".data");
    expect(generatorTargetNote("append", true, "晴天关")).toContain("晴天关");
    expect(generatorTargetNote("append", false, "晴天关")).toContain("另存");
  });
});
