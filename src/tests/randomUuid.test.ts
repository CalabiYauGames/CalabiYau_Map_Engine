import { webcrypto } from "node:crypto";
import { StrictMode, act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUuid } from "../api/randomUuid";
import { randomUuid as projectRandomUuid } from "../project/model";
import { RootErrorBoundary } from "../ui/RootErrorBoundary";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** What `crypto` looks like on `http://192.168.x.x`: no randomUUID, no subtle. */
function stubInsecureContext() {
  vi.stubGlobal("crypto", { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("randomUuid outside a secure context", () => {
  it("prefers the native implementation where it exists", () => {
    vi.stubGlobal("crypto", { randomUUID: () => "native-id", getRandomValues: () => { throw new Error("unused"); } });
    expect(randomUuid()).toBe("native-id");
  });

  it("builds a distinct RFC 4122 v4 UUID from getRandomValues when randomUUID is absent", () => {
    stubInsecureContext();
    const ids = Array.from({ length: 256 }, randomUuid);
    for (const id of ids) expect(id).toMatch(V4);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("lets project ids be minted on a LAN page", () => {
    stubInsecureContext();
    expect(projectRandomUuid()).toMatch(V4);
  });
});

describe("RootErrorBoundary", () => {
  let root: Root | null = null;
  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    document.body.replaceChildren();
  });

  it("shows the effect error that would otherwise unmount the page to grey", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    function Crashes() {
      // The shape of the original fault: a passive effect throwing on mount.
      useEffect(() => { throw new TypeError("crypto.randomUUID is not a function"); }, []);
      return createElement("p", null, "app");
    }
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(StrictMode, null, createElement(RootErrorBoundary, null, createElement(Crashes)))));
    const alert = holder.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("页面加载失败");
    expect(alert?.textContent).toContain("TypeError: crypto.randomUUID is not a function");
    expect(holder.textContent).not.toContain("app");
  });
});
