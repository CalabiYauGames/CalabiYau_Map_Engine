import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MCP_BRIDGE_URL, type McpCommandAdapter } from "../mcp/client";
import { useMapEngineMcpBridge } from "../mcp/useMapEngineMcpBridge";
import { DEFAULT_MCP_PREFERENCES, useMcpStore } from "../state/mcpStore";
import { McpSettingsPane } from "../ui/McpSettingsPane";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class UiSocket {
  static sockets: UiSocket[] = [];
  readyState = 0;
  onopen: WebSocket["onopen"] = null;
  onmessage: WebSocket["onmessage"] = null;
  onerror: WebSocket["onerror"] = null;
  onclose: WebSocket["onclose"] = null;
  sent: string[] = [];
  constructor(readonly url: string) { UiSocket.sockets.push(this); }
  send(payload: string) { this.sent.push(payload); }
  close() { this.readyState = 3; }
  open() {
    this.readyState = 1;
    this.onopen?.call(this as unknown as WebSocket, {} as Event);
  }
  receive(frame: unknown) {
    this.onmessage?.call(this as unknown as WebSocket, { data: JSON.stringify(frame) } as MessageEvent);
  }
}

function Bridge({ adapter }: { adapter: McpCommandAdapter }) {
  useMapEngineMcpBridge(adapter);
  return null;
}

let root: Root | null = null;

function resetMcp() {
  useMcpStore.setState({ preferences: { ...DEFAULT_MCP_PREFERENCES }, status: "disabled", error: null });
}

beforeEach(() => {
  UiSocket.sockets = [];
  resetMcp();
  localStorage.clear();
  vi.stubGlobal("WebSocket", UiSocket);
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200 })));
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  resetMcp();
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let step = 0; step < 8; step += 1) await Promise.resolve();
}

describe("MCP bridge React lifecycle", () => {
  it("cleans StrictMode's first health probe and creates only one live socket", async () => {
    useMcpStore.getState().requestConnect(DEFAULT_MCP_BRIDGE_URL, "test-token");
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, options: RequestInit) => {
      signals.push(options.signal as AbortSignal);
      return { ok: true, status: 200 };
    }));
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    await act(async () => {
      root?.render(createElement(StrictMode, null, createElement(Bridge, { adapter: { handle: vi.fn() } })));
      await settle();
    });
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(UiSocket.sockets).toHaveLength(1);
    act(() => root?.unmount());
    root = null;
    expect(UiSocket.sockets[0].readyState).toBe(3);
    expect(UiSocket.sockets[0].onmessage).toBeNull();
  });

  it("responds to explicit connections synchronously and uses the latest adapter", async () => {
    const first = { handle: vi.fn(() => ({ adapter: 1 })) };
    const second = { handle: vi.fn(() => ({ adapter: 2 })) };
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(Bridge, { adapter: first })));
    expect(UiSocket.sockets).toHaveLength(0);
    await act(async () => {
      useMcpStore.getState().requestConnect(DEFAULT_MCP_BRIDGE_URL, "test-token");
      expect(fetch).toHaveBeenCalledTimes(1);
      await settle();
    });
    const socket = UiSocket.sockets[0];
    socket.open();
    const hello = JSON.parse(socket.sent[0]);
    act(() => socket.receive({ type: "welcome", version: 1, session_id: hello.session_id }));
    act(() => root?.render(createElement(Bridge, { adapter: second })));
    expect(UiSocket.sockets).toHaveLength(1);
    await act(async () => {
      socket.receive({ type: "request", version: 1, id: "read-1", action: "get_state", params: {} });
      await settle();
    });
    expect(first.handle).not.toHaveBeenCalled();
    expect(second.handle).toHaveBeenCalledTimes(1);
    act(() => useMcpStore.getState().disconnect());
    expect(socket.readyState).toBe(3);
    expect(useMcpStore.getState().status).toBe("disabled");
  });

  it("opens nothing and mints no session id while MCP is switched off", async () => {
    useMcpStore.setState({ preferences: { ...DEFAULT_MCP_PREFERENCES, enabled: true, token: "test-token" } });
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    await act(async () => {
      root?.render(createElement(StrictMode, null, createElement(Bridge, { adapter: { handle: vi.fn() } })));
      await settle();
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(UiSocket.sockets).toHaveLength(0);
    expect(localStorage.getItem("map-engine.mcp.tab-session-id")).toBeNull();
    expect(useMcpStore.getState().status).toBe("disabled");
  });

  it("switching off closes a live socket and switching on resumes the pairing", async () => {
    useMcpStore.getState().requestConnect(DEFAULT_MCP_BRIDGE_URL, "test-token");
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    await act(async () => {
      root?.render(createElement(Bridge, { adapter: { handle: vi.fn() } }));
      await settle();
    });
    expect(UiSocket.sockets).toHaveLength(1);
    act(() => useMcpStore.getState().setSwitchedOn(false));
    expect(UiSocket.sockets[0].readyState).toBe(3);
    expect(useMcpStore.getState().status).toBe("disabled");
    await act(async () => {
      useMcpStore.getState().setSwitchedOn(true);
      await settle();
    });
    expect(UiSocket.sockets).toHaveLength(2);
    expect(UiSocket.sockets[1].url).toBe(UiSocket.sockets[0].url);
  });
});

describe("MCP settings pane", () => {
  it("keeps tokens masked and offers disconnect and forget without changing viewer settings", () => {
    useMcpStore.getState().requestConnect(DEFAULT_MCP_BRIDGE_URL, "sensitive-token");
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(McpSettingsPane)));
    const token = holder.querySelector('input[type="password"]') as HTMLInputElement;
    expect(token.value).toBe("sensitive-token");
    expect(holder.textContent).not.toContain("sensitive-token");
    const disconnect = [...holder.querySelectorAll("button")].find((button) => button.textContent === "断开")!;
    act(() => disconnect.click());
    expect(useMcpStore.getState().preferences.enabled).toBe(false);
    expect(useMcpStore.getState().preferences.token).toBe("sensitive-token");
    const forget = [...holder.querySelectorAll("button")].find((button) => button.textContent === "忘记配对")!;
    act(() => forget.click());
    expect(useMcpStore.getState().preferences.token).toBe("");
    expect(token.value).toBe("");
    // Forgetting puts every MCP preference back to its default and nothing
    // else: the address returns to the shipped one and the primary button
    // offers a first-time pairing again.
    expect(useMcpStore.getState().preferences).toEqual({
      switchedOn: true,
      enabled: false,
      url: DEFAULT_MCP_BRIDGE_URL,
      token: "",
    });
    expect(holder.textContent).toContain("连接并配对");
  });

  it("starts with only the 使用 MCP switch, off, and reveals the connection fields when on", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(McpSettingsPane)));
    const toggle = holder.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(holder.textContent).toContain("使用 MCP");
    expect(holder.querySelector('input[type="password"]')).toBeNull();
    expect(holder.textContent).not.toContain("连接并配对");
    act(() => toggle.click());
    expect(useMcpStore.getState().preferences.switchedOn).toBe(true);
    expect(holder.querySelector('input[type="password"]')).not.toBeNull();
    expect(holder.textContent).toContain("连接并配对");
    act(() => toggle.click());
    expect(useMcpStore.getState().preferences.switchedOn).toBe(false);
    expect(holder.querySelector('input[type="password"]')).toBeNull();
  });
});
