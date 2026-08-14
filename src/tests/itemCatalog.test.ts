// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemCatalog } from "../api/contracts";
import { buildItemLookup, loadItemCatalog } from "../api/loadItemCatalog";

function catalogWithMode(transformMode: unknown): ItemCatalog {
  return {
    schemaVersion: 6,
    sourceSha256: "",
    itemCount: 1,
    attributes: [],
    items: [{
      id: 63,
      name: "Glass",
      description: "",
      blueprint: "/Game/Glass.Glass",
      category: "DecorationPrefab",
      colorable: false,
      order: 63,
      maxCount: 0,
      unlockType: "DefaultUnlock",
      transformMode,
      icon: "",
      customProperty: [],
      customDefaults: [],
      connectItemId: 0,
      childItemId: 0,
      paramScale: null,
    }],
  } as ItemCatalog;
}

describe("item catalog transform persistence", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the schema 6 transform mode on lookup entries", () => {
    expect(buildItemLookup(catalogWithMode(3)).byId.get(63)?.transformMode).toBe(3);
  });

  it.each([undefined, 0, 4, "2"])("rejects an invalid transform mode (%s)", async (transformMode) => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(catalogWithMode(transformMode)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    const result = await loadItemCatalog();

    expect(result.value).toBeNull();
    expect(result.failure?.kind).toBe("invalid");
    expect(result.failure?.detail).toContain("transformMode");
  });
});
