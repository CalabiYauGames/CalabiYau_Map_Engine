import { describe, expect, it } from "vitest";
import { MOSA_ROLES, type MosaRoleMetadata } from "../tools/mosaMetadata";
import { MOSA_INT32_MAX } from "../tools/mosaSettings";
import {
  MOSA_ROLE_SUGGESTION_LIMIT,
  parseMosaRoleIdInput,
  searchMosaRoles,
} from "../ui/editor/MosaRoleCombobox";

describe("MOSA role combobox helpers", () => {
  it("parses only complete non-negative int32 role IDs", () => {
    expect(parseMosaRoleIdInput(" 00101 ")).toBe(101);
    expect(parseMosaRoleIdInput(String(MOSA_INT32_MAX))).toBe(MOSA_INT32_MAX);
    for (const invalid of ["", "米雪儿", "-1", "1.5", "1e2", "NaN", String(MOSA_INT32_MAX + 1)]) {
      expect(parseMosaRoleIdInput(invalid)).toBeNull();
    }
  });

  it("matches localized names and IDs with exact matches first", () => {
    expect(searchMosaRoles(MOSA_ROLES, "雪儿").options.map((role) => role.roleId)).toEqual([101]);
    expect(searchMosaRoles(MOSA_ROLES, "205").options[0]).toMatchObject({
      roleId: 205,
      name: "加拉蒂亚",
    });
    expect(searchMosaRoles(MOSA_ROLES, "玛").options.map((role) => role.roleId)).toEqual([107, 122]);
  });

  it("keeps duplicate names separately selectable and caps large result sets", () => {
    const duplicates: readonly MosaRoleMetadata[] = [
      { roleId: 7, name: "同名" },
      { roleId: 8, name: "同名" },
      { roleId: 9, name: "不同" },
    ];
    expect(searchMosaRoles(duplicates, "同名").options.map((role) => role.roleId)).toEqual([7, 8]);

    const many = Array.from({ length: MOSA_ROLE_SUGGESTION_LIMIT + 25 }, (_, index) => ({
      roleId: index,
      name: `测试角色 ${index}`,
    }));
    const result = searchMosaRoles(many, "测试角色");
    expect(result.total).toBe(many.length);
    expect(result.options).toHaveLength(MOSA_ROLE_SUGGESTION_LIMIT);
    expect(result.options.at(-1)?.roleId).toBe(MOSA_ROLE_SUGGESTION_LIMIT - 1);
  });
});
