import { describe, expect, it } from "vitest";
import { generatorActions, generatorTargetNote } from "../tools/generatorOutput";

/**
 * Generator `.data` is an explicit game export. Project persistence belongs to
 * `.cugc`, so no footer action may overwrite either a container or an imported
 * native source.
 */
describe("generator actions", () => {
  it("offers a new map one save, and it is the picker's", () => {
    const actions = generatorActions("blank", true, "晴天关");
    expect(actions.map((button) => button.action)).toEqual(["preview", "save"]);
    expect(actions[1].label).toBe("生成并保存");
    expect(actions[0].title).toContain("显式导出 .data");
  });

  it("offers an append preview plus one explicit .data export", () => {
    const actions = generatorActions("append", true, "晴天关");
    expect(actions.map((button) => button.action)).toEqual(["preview", "save"]);
    expect(actions.map((button) => button.label)).toEqual(["生成并预览", "导出 .data"]);
    expect(actions.filter((button) => button.primary).map((button) => button.action)).toEqual(["save"]);
    expect(actions[1].title).toContain("晴天关");
    expect(actions[1].title).toContain("来源文件不变");
  });

  it("uses the same export-only contract whether a project target exists or not", () => {
    const actions = generatorActions("append", false, "未命名");
    expect(actions.map((button) => button.action)).toEqual(["preview", "save"]);
    expect(actions[1].title).toContain("项目与来源文件不变");
  });

  it("states that append exports leave project and source state unchanged", () => {
    expect(generatorTargetNote("blank", false, "")).toContain(".data");
    expect(generatorTargetNote("append", true, "晴天关")).toContain("晴天关");
    expect(generatorTargetNote("append", false, "晴天关")).toContain("来源文件不变");
  });
});
