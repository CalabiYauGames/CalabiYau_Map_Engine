import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MCP_BRIDGE_URL,
  McpBridgeClient,
  mcpHealthUrl,
  normalizeMcpBridgeUrl,
  readLoopbackPermission,
  type McpBridgeEnvironment,
  type McpConnectionState,
} from "../mcp/client";

class FakeSocket {
  readyState = 0;
  onopen: WebSocket["onopen"] = null;
  onmessage: WebSocket["onmessage"] = null;
  onerror: WebSocket["onerror"] = null;
  onclose: WebSocket["onclose"] = null;
  sent: string[] = [];
  closeCode: number | null = null;
  send(payload: string) { this.sent.push(payload); }
  close(code = 1000) {
    this.readyState = 3;
    this.closeCode = code;
    this.onclose?.call(this as unknown as WebSocket, { code } as CloseEvent);
  }
  open() {
    this.readyState = 1;
    this.onopen?.call(this as unknown as WebSocket, {} as Event);
  }
  receive(value: unknown) {
    this.onmessage?.call(this as unknown as WebSocket, {
      data: typeof value === "string" ? value : JSON.stringify(value),
    } as MessageEvent);
  }
  frames() { return this.sent.map((value) => JSON.parse(value)); }
}

async function settle(): Promise<void> {
  for (let step = 0; step < 8; step += 1) await Promise.resolve();
}

function harness(overrides: Partial<McpBridgeEnvironment> = {}) {
  const sockets: FakeSocket[] = [];
  const states: McpConnectionState[] = [];
  const adapter = { handle: vi.fn((_action: string, _params: unknown): unknown => ({ changed: true })) };
  const permission = vi.fn(async (): Promise<PermissionState | "unsupported"> => "granted");
  const fetchHealth = vi.fn(async () => ({ ok: true, status: 200 }));
  const environment: McpBridgeEnvironment = {
    createSocket: vi.fn(() => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    }),
    fetchHealth,
    permission,
    isLocalPage: () => false,
    isTopLevel: () => true,
    ...overrides,
  };
  const client = new McpBridgeClient({
    url: DEFAULT_MCP_BRIDGE_URL,
    token: "test-pairing-secret",
    sessionId: "tab-1",
    label: "Test map",
    adapter,
    environment,
    onState: (state) => states.push(state),
  });
  return { client, sockets, states, adapter, environment, permission, fetchHealth };
}

function welcome(socket: FakeSocket) {
  socket.open();
  socket.receive({ type: "welcome", version: 1, session_id: "tab-1" });
}

function request(socket: FakeSocket, id: string, action = "move_actors", params: unknown = {}) {
  socket.receive({ type: "request", version: 1, id, action, params });
}

describe("MCP bridge URLs and browser permissions", () => {
  it("allows only credential-free loopback bridge addresses", () => {
    expect(normalizeMcpBridgeUrl("  ws://127.0.0.1:8765/bridge  ")).toBe(DEFAULT_MCP_BRIDGE_URL);
    expect(normalizeMcpBridgeUrl("ws://localhost:8765/bridge")).toBe("ws://localhost:8765/bridge");
    expect(mcpHealthUrl(DEFAULT_MCP_BRIDGE_URL)).toBe("http://127.0.0.1:8765/healthz");
    for (const url of [
      "https://127.0.0.1/bridge", "ws://example.com/bridge", "ws://127.0.0.2/bridge",
      "ws://127.0.0.1:8765/bridge?token=secret", "ws://user:secret@localhost/bridge",
      "ws://localhost/elsewhere", "ws://localhost/bridge#secret",
    ]) expect(() => normalizeMcpBridgeUrl(url)).toThrow();
  });

  it("queries only loopback-network and treats unsupported descriptors as needing a click", async () => {
    const query = vi.fn().mockRejectedValue(new TypeError("Unsupported permission"));
    const original = Object.getOwnPropertyDescriptor(navigator, "permissions");
    Object.defineProperty(navigator, "permissions", { configurable: true, value: { query } });
    try {
      await expect(readLoopbackPermission()).resolves.toBe("unsupported");
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith({ name: "loopback-network" });
    } finally {
      if (original) Object.defineProperty(navigator, "permissions", original);
      else Reflect.deleteProperty(navigator, "permissions");
    }
  });
});

describe("MCP WebSocket bridge", () => {
  const clients: McpBridgeClient[] = [];
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const client of clients) client.dispose();
    clients.length = 0;
    vi.useRealTimers();
  });

  function setup(overrides: Partial<McpBridgeEnvironment> = {}) {
    const result = harness(overrides);
    clients.push(result.client);
    return result;
  }

  it("probes health without a token, authenticates in a frame, and answers ping", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    expect(h.fetchHealth).toHaveBeenCalledWith("http://127.0.0.1:8765/healthz", expect.any(AbortSignal));
    expect(h.permission).not.toHaveBeenCalled();
    welcome(h.sockets[0]);
    expect(h.sockets[0].frames()[0]).toEqual({
      type: "hello", version: 1, token: "test-pairing-secret", session_id: "tab-1", label: "Test map",
    });
    expect(h.states.at(-1)).toEqual({ status: "connected", error: null });
    h.sockets[0].receive({ type: "ping", version: 1 });
    expect(h.sockets[0].frames().at(-1)).toEqual({ type: "pong", version: 1 });
  });

  it("does not automatically prompt a remote page without a granted permission", async () => {
    const h = setup({ permission: async () => "prompt" });
    h.client.start(false);
    await settle();
    expect(h.fetchHealth).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(0);
    expect(h.states.at(-1)?.status).toBe("permission-required");
  });

  it("allows remembered local-page connections and refuses embedded pages", async () => {
    const local = setup({ permission: async () => "unsupported", isLocalPage: () => true });
    local.client.start(false);
    await settle();
    expect(local.sockets).toHaveLength(1);
    const embedded = setup({ isTopLevel: () => false });
    embedded.client.start(true);
    await settle();
    expect(embedded.sockets).toHaveLength(0);
    expect(embedded.states.at(-1)?.status).toBe("error");
  });

  it("requires welcome before executing any request", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    h.sockets[0].open();
    request(h.sockets[0], "write-1");
    await settle();
    expect(h.adapter.handle).not.toHaveBeenCalled();
    expect(h.sockets[0].closeCode).toBe(1002);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
  });

  it("rejects malformed frames and arbitrary actions without reaching the adapter", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    request(h.sockets[0], "bad-action", "eval", { code: "anything" });
    expect(h.sockets[0].frames().at(-1)?.error.code).toBe("UNSUPPORTED_ACTION");
    request(h.sockets[0], "bad-params", "move_actors", []);
    expect(h.sockets[0].closeCode).toBe(1002);
    expect(h.adapter.handle).not.toHaveBeenCalled();
  });

  it("forwards the link actions to the adapter", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    for (const action of ["list_links", "connect_actors", "disconnect_actors"]) {
      request(h.sockets[0], `link-${action}`, action, {});
      await settle();
      expect(h.adapter.handle).toHaveBeenCalledWith(action, {});
    }
  });

  it("forwards place_actors and never replays revision conflicts", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    request(h.sockets[0], "batch", "place_actors", { placements: [] });
    await settle();
    expect(h.adapter.handle).toHaveBeenCalledWith("place_actors", { placements: [] });
    h.adapter.handle.mockReset().mockImplementation(() => {
      throw Object.assign(new Error("stale"), { code: "REVISION_CONFLICT" });
    });
    request(h.sockets[0], "conflict", "move_actors", { expected_revision: 1 });
    await settle();
    expect(h.adapter.handle).toHaveBeenCalledTimes(1);
    expect(h.sockets[0].frames().at(-1)?.error.code).toBe("REVISION_CONFLICT");
  });

  it("deduplicates pending and completed writes while preserving domain errors", async () => {
    const h = setup();
    let resolve!: (value: unknown) => void;
    h.adapter.handle.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    request(h.sockets[0], "write-1");
    request(h.sockets[0], "write-1");
    expect(h.adapter.handle).toHaveBeenCalledTimes(1);
    resolve({ changed: true, revision: 2 });
    await settle();
    request(h.sockets[0], "write-1");
    expect(h.adapter.handle).toHaveBeenCalledTimes(1);
    expect(h.sockets[0].frames().slice(-2)).toEqual([
      { type: "response", version: 1, id: "write-1", ok: true, result: { changed: true, revision: 2 } },
      { type: "response", version: 1, id: "write-1", ok: true, result: { changed: true, revision: 2 } },
    ]);
    h.adapter.handle.mockImplementationOnce(() => {
      throw Object.assign(new Error("地图版本已改变。"), { code: "REVISION_CONFLICT", details: { revision: 3 } });
    });
    request(h.sockets[0], "write-2");
    await settle();
    expect(h.sockets[0].frames().at(-1)?.error).toEqual({
      code: "REVISION_CONFLICT", message: "地图版本已改变。", details: { revision: 3 },
    });
  });

  it("reconnects after network loss without replaying a command", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    request(h.sockets[0], "write-1");
    await settle();
    h.sockets[0].close(1006);
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(2);
    welcome(h.sockets[1]);
    expect(h.sockets[1].frames()).toHaveLength(1);
    expect(h.adapter.handle).toHaveBeenCalledTimes(1);
    request(h.sockets[1], "write-1");
    await settle();
    expect(h.adapter.handle).toHaveBeenCalledTimes(1);
    expect(h.sockets[1].frames().at(-1)?.result).toEqual({ changed: true });
  });

  it("stops retrying after authentication rejection or browser permission denial", async () => {
    const auth = setup();
    auth.client.start(true);
    await settle();
    auth.sockets[0].open();
    auth.sockets[0].close(4001);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(auth.sockets).toHaveLength(1);
    expect(auth.states.at(-1)?.status).toBe("error");

    const permission = setup({
      fetchHealth: async () => { throw new TypeError("Network denied"); },
      permission: async () => "denied",
    });
    permission.client.start(true);
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(permission.sockets).toHaveLength(0);
    expect(permission.states.at(-1)?.status).toBe("permission-required");
  });

  it("times out requests without accepting late completions", async () => {
    const h = setup();
    let resolve!: (value: unknown) => void;
    h.adapter.handle.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    request(h.sockets[0], "write-slow");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.sockets[0].frames().at(-1)?.error.code).toBe("TIMEOUT");
    const count = h.sockets[0].frames().length;
    resolve({ changed: true });
    await settle();
    expect(h.sockets[0].frames()).toHaveLength(count);
  });

  it("evicts the least-recently-used completed response but never an in-flight request", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    for (let index = 0; index < 512; index += 1) {
      request(h.sockets[0], `cache-${index}`, "get_state");
      await settle();
    }
    request(h.sockets[0], "cache-0", "get_state");
    request(h.sockets[0], "cache-512", "get_state");
    await settle();
    const before = h.adapter.handle.mock.calls.length;
    request(h.sockets[0], "cache-1", "get_state");
    expect(h.adapter.handle.mock.calls.length).toBe(before + 1);

    const pending = setup();
    pending.adapter.handle.mockImplementation(() => new Promise(() => {}));
    pending.client.start(true);
    await settle();
    welcome(pending.sockets[0]);
    for (let index = 0; index < 512; index += 1) request(pending.sockets[0], `pending-${index}`);
    request(pending.sockets[0], "pending-overflow");
    expect(pending.sockets[0].frames().at(-1)?.error.code).toBe("BUSY");
  });

  it("expires completed request cache entries instead of retaining them indefinitely", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    request(h.sockets[0], "read-cache", "get_state");
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up health requests, sockets, pending work and reconnect timers on disposal", async () => {
    const h = setup();
    h.client.start(true);
    await settle();
    welcome(h.sockets[0]);
    h.sockets[0].close(1006);
    await settle();
    h.client.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    const signal: { value: AbortSignal | null } = { value: null };
    const waiting = setup({ fetchHealth: async (_url, pendingSignal) => {
      signal.value = pendingSignal;
      return await new Promise(() => {});
    } });
    waiting.client.start(true);
    waiting.client.dispose();
    expect(signal.value?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
