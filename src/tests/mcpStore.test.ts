import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MCP_PREFERENCES,
  MCP_STORAGE_KEY,
  sanitizeMcpPreferences,
  useMcpStore,
} from "../state/mcpStore";

describe("MCP connection preferences", () => {
  beforeEach(() => {
    useMcpStore.getState().forget();
    localStorage.clear();
  });

  it("starts disabled and sanitizes persisted credentials and nonlocal addresses", () => {
    expect(sanitizeMcpPreferences(null)).toEqual(DEFAULT_MCP_PREFERENCES);
    expect(sanitizeMcpPreferences({ enabled: true, token: "" }).enabled).toBe(false);
    expect(sanitizeMcpPreferences({ enabled: true, token: "secret", url: "ws://remote.test/bridge" }))
      .toEqual(DEFAULT_MCP_PREFERENCES);
    expect(sanitizeMcpPreferences({ enabled: true, token: " secret " }))
      .toMatchObject({ enabled: true, token: "secret" });
  });

  it("persists pairing preferences but not transient connection state or commands", () => {
    useMcpStore.getState().requestConnect(DEFAULT_MCP_PREFERENCES.url, "test-secret");
    useMcpStore.getState().setConnection({ status: "connected", error: null });
    const state = JSON.parse(localStorage.getItem(MCP_STORAGE_KEY)!).state;
    expect(state).toEqual({
      preferences: { ...DEFAULT_MCP_PREFERENCES, enabled: true, token: "test-secret" },
    });
  });

  it("keeps credentials when disconnected and removes them when forgotten", () => {
    useMcpStore.getState().requestConnect(DEFAULT_MCP_PREFERENCES.url, "test-secret");
    useMcpStore.getState().disconnect();
    expect(useMcpStore.getState().preferences).toMatchObject({ enabled: false, token: "test-secret" });
    useMcpStore.getState().forget();
    expect(useMcpStore.getState().preferences).toEqual(DEFAULT_MCP_PREFERENCES);
    expect(JSON.parse(localStorage.getItem(MCP_STORAGE_KEY)!).state.preferences.token).toBe("");
  });

  it("rejects invalid input without enabling a connection", () => {
    expect(() => useMcpStore.getState().requestConnect(DEFAULT_MCP_PREFERENCES.url, " ")).toThrow();
    expect(() => useMcpStore.getState().requestConnect("ws://remote.test/bridge", "secret")).toThrow();
    expect(useMcpStore.getState().preferences.enabled).toBe(false);
  });
});
