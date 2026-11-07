import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MCP_PREFERENCES,
  MCP_STORAGE_KEY,
  sanitizeMcpPreferences,
  useMcpStore,
} from "../state/mcpStore";

describe("MCP connection preferences", () => {
  beforeEach(() => {
    useMcpStore.setState({ preferences: { ...DEFAULT_MCP_PREFERENCES }, status: "disabled", error: null });
    localStorage.clear();
  });

  it("starts disabled and sanitizes persisted credentials and nonlocal addresses", () => {
    expect(DEFAULT_MCP_PREFERENCES.switchedOn).toBe(false);
    expect(sanitizeMcpPreferences(null)).toEqual(DEFAULT_MCP_PREFERENCES);
    expect(sanitizeMcpPreferences({ enabled: true, token: "" }).enabled).toBe(false);
    expect(sanitizeMcpPreferences({ enabled: true, token: "secret", url: "ws://remote.test/bridge" }))
      .toEqual(DEFAULT_MCP_PREFERENCES);
    expect(sanitizeMcpPreferences({ enabled: true, token: " secret " }))
      .toMatchObject({ enabled: true, token: "secret" });
  });

  it("keeps a bridge connected before the switch existed on, and honours an explicit switch", () => {
    // A v1 record with no switchedOn: a live pairing stays on, anything else is off.
    expect(sanitizeMcpPreferences({ enabled: true, token: "secret" }).switchedOn).toBe(true);
    expect(sanitizeMcpPreferences({ enabled: false, token: "secret" }).switchedOn).toBe(false);
    expect(sanitizeMcpPreferences({ enabled: true, token: "" }).switchedOn).toBe(false);
    expect(sanitizeMcpPreferences({ switchedOn: false, enabled: true, token: "secret" }))
      .toMatchObject({ switchedOn: false, enabled: true, token: "secret" });
    expect(sanitizeMcpPreferences({ switchedOn: true, token: "" }))
      .toMatchObject({ switchedOn: true, enabled: false });
  });

  it("switching off drops the connection state but keeps the pairing", () => {
    useMcpStore.getState().requestConnect(DEFAULT_MCP_PREFERENCES.url, "test-secret");
    expect(useMcpStore.getState().preferences.switchedOn).toBe(true);
    useMcpStore.getState().setConnection({ status: "error", error: "boom" });
    useMcpStore.getState().setSwitchedOn(false);
    expect(useMcpStore.getState()).toMatchObject({
      preferences: { switchedOn: false, enabled: true, token: "test-secret" },
      status: "disabled",
      error: null,
    });
    expect(JSON.parse(localStorage.getItem(MCP_STORAGE_KEY)!).state.preferences.switchedOn).toBe(false);
  });

  it("persists pairing preferences but not transient connection state or commands", () => {
    useMcpStore.getState().requestConnect(DEFAULT_MCP_PREFERENCES.url, "test-secret");
    useMcpStore.getState().setConnection({ status: "connected", error: null });
    const state = JSON.parse(localStorage.getItem(MCP_STORAGE_KEY)!).state;
    expect(state).toEqual({
      preferences: { ...DEFAULT_MCP_PREFERENCES, switchedOn: true, enabled: true, token: "test-secret" },
    });
  });

  it("keeps credentials when disconnected and removes them when forgotten", () => {
    useMcpStore.getState().requestConnect(DEFAULT_MCP_PREFERENCES.url, "test-secret");
    useMcpStore.getState().disconnect();
    expect(useMcpStore.getState().preferences).toMatchObject({ enabled: false, token: "test-secret" });
    useMcpStore.getState().forget();
    // Forgetting the pairing is not turning MCP off.
    expect(useMcpStore.getState().preferences).toEqual({ ...DEFAULT_MCP_PREFERENCES, switchedOn: true });
    expect(JSON.parse(localStorage.getItem(MCP_STORAGE_KEY)!).state.preferences.token).toBe("");
  });

  it("rejects invalid input without enabling a connection", () => {
    expect(() => useMcpStore.getState().requestConnect(DEFAULT_MCP_PREFERENCES.url, " ")).toThrow();
    expect(() => useMcpStore.getState().requestConnect("ws://remote.test/bridge", "secret")).toThrow();
    expect(useMcpStore.getState().preferences).toEqual(DEFAULT_MCP_PREFERENCES);
  });
});
