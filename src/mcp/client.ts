export const MCP_BRIDGE_VERSION = 1;
export const DEFAULT_MCP_BRIDGE_URL = "ws://127.0.0.1:8765/bridge";
const MAX_FRAME_BYTES = 1_048_576;
const MAX_REQUESTS = 512;
const REQUEST_TIMEOUT_MS = 30_000;
const REQUEST_CACHE_MS = 300_000;
const CONNECT_TIMEOUT_MS = 10_000;

const ACTIONS = new Set([
  "get_state", "list_items", "list_actors", "list_links", "select_actors", "place_actor",
  "move_actors", "delete_actors", "connect_actors", "disconnect_actors", "undo", "redo",
]);

export interface McpCommandAdapter {
  handle(action: string, params: unknown): unknown | Promise<unknown>;
}

export type McpConnectionStatus =
  | "disabled" | "permission-required" | "connecting" | "connected" | "reconnecting" | "error";

export interface McpConnectionState {
  status: McpConnectionStatus;
  error: string | null;
}

type BridgeSocket = Pick<
  WebSocket, "readyState" | "send" | "close" | "onopen" | "onmessage" | "onerror" | "onclose"
>;

export interface McpBridgeEnvironment {
  createSocket(url: string): BridgeSocket;
  fetchHealth(url: string, signal: AbortSignal): Promise<{ ok: boolean; status: number }>;
  permission(): Promise<PermissionState | "unsupported">;
  isLocalPage(): boolean;
  isTopLevel(): boolean;
}

export class McpBridgeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "McpBridgeError";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeMcpBridgeUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new McpBridgeError("INVALID_URL", "MCP 连接地址无效。");
  }
  if (!["ws:", "wss:"].includes(url.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.pathname !== "/bridge" || url.search || url.hash || url.username || url.password) {
    throw new McpBridgeError("INVALID_URL", "MCP 地址必须为本机 /bridge WebSocket，不得包含凭据或查询参数。");
  }
  return url.href;
}

export function mcpHealthUrl(bridgeUrl: string): string {
  const url = new URL(normalizeMcpBridgeUrl(bridgeUrl));
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/healthz";
  return url.href;
}

export async function readLoopbackPermission(): Promise<PermissionState | "unsupported"> {
  try {
    if (!navigator.permissions?.query) return "unsupported";
    // The legacy local-network-access permission name can crash older Chromium.
    const permission = await navigator.permissions.query({ name: "loopback-network" as PermissionName });
    return permission.state;
  } catch {
    return "unsupported";
  }
}

function defaultEnvironment(): McpBridgeEnvironment {
  return {
    createSocket: (url) => new WebSocket(url),
    fetchHealth: (url, signal) => fetch(url, {
      signal, mode: "cors", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
    }),
    permission: readLoopbackPermission,
    isLocalPage: () => ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname),
    isTopLevel: () => window.top === window.self,
  };
}

interface RequestEntry {
  expiresAt: number;
  response: string | null;
  timer: ReturnType<typeof setTimeout> | null;
}

interface BridgeOptions {
  url: string;
  token: string;
  sessionId: string;
  label: string;
  adapter: McpCommandAdapter;
  onState(state: McpConnectionState): void;
  environment?: McpBridgeEnvironment;
}

function errorPayload(cause: unknown): { code: string; message: string; details?: unknown } {
  if (record(cause) && typeof cause.code === "string" && typeof cause.message === "string") {
    return {
      code: cause.code,
      message: cause.message,
      ...(cause.details !== undefined ? { details: cause.details } : {}),
    };
  }
  return { code: "INTERNAL_ERROR", message: "地图操作失败。" };
}

export class McpBridgeClient {
  private readonly environment: McpBridgeEnvironment;
  private socket: BridgeSocket | null = null;
  private healthController: AbortController | null = null;
  private healthTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly requests = new Map<string, RequestEntry>();
  private disposed = false;
  private started = false;
  private authenticated = false;
  private attempts = 0;
  private mayReconnect = false;
  private attemptId = 0;

  constructor(private readonly options: BridgeOptions) {
    this.environment = options.environment ?? defaultEnvironment();
  }

  start(manual = false): void {
    if (this.started || this.disposed) return;
    this.started = true;
    void this.connect(manual);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.attemptId += 1;
    this.healthController?.abort();
    this.healthController = null;
    if (this.healthTimer !== null) clearTimeout(this.healthTimer);
    this.healthTimer = null;
    this.clearConnectTimer();
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const entry of this.requests.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
    }
    this.requests.clear();
    this.closeSocket();
  }

  private state(status: McpConnectionStatus, error: string | null = null): void {
    if (!this.disposed) this.options.onState({ status, error });
  }

  private current(attempt: number): boolean {
    return !this.disposed && this.attemptId === attempt;
  }

  private async connect(manual: boolean): Promise<void> {
    const attempt = ++this.attemptId;
    try {
      const url = normalizeMcpBridgeUrl(this.options.url);
      if (!this.options.token.trim()) throw new McpBridgeError("AUTH_REQUIRED", "请输入配对令牌。");
      if (!this.environment.isTopLevel()) {
        throw new McpBridgeError("TOP_LEVEL_REQUIRED", "请在独立标签页中打开地图编辑器后连接 MCP。");
      }
      if (!manual && !this.mayReconnect && !this.environment.isLocalPage()) {
        const permission = await this.environment.permission();
        if (!this.current(attempt)) return;
        if (permission !== "granted") {
          this.state("permission-required", "需要浏览器本机网络权限，请点击连接后授权。");
          return;
        }
      }
      this.state(this.attempts ? "reconnecting" : "connecting");
      const controller = new AbortController();
      this.healthController = controller;
      const healthTimeout = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
      this.healthTimer = healthTimeout;
      let response: { ok: boolean; status: number };
      try {
        response = await this.environment.fetchHealth(mcpHealthUrl(url), controller.signal);
      } finally {
        clearTimeout(healthTimeout);
        if (this.healthTimer === healthTimeout) this.healthTimer = null;
        if (this.healthController === controller) this.healthController = null;
      }
      if (!this.current(attempt)) return;
      if (response.status === 401 || response.status === 403) {
        throw new McpBridgeError("ORIGIN_DENIED", "本机 MCP 服务拒绝当前页面来源。");
      }
      if (!response.ok) throw new Error("MCP service unavailable");
      const socket = this.environment.createSocket(url);
      this.socket = socket;
      this.authenticated = false;
      this.connectTimer = setTimeout(() => {
        if (this.socket === socket && this.current(attempt)) socket.close(4000, "Handshake timeout");
      }, CONNECT_TIMEOUT_MS);
      socket.onopen = () => {
        if (!this.current(attempt) || this.socket !== socket) return;
        socket.send(JSON.stringify({
          type: "hello", version: MCP_BRIDGE_VERSION, token: this.options.token,
          session_id: this.options.sessionId, label: this.options.label,
        }));
      };
      socket.onmessage = (event) => {
        if (this.current(attempt) && this.socket === socket) this.receive(socket, event.data);
      };
      socket.onerror = () => {};
      socket.onclose = (event) => {
        if (!this.current(attempt) || this.socket !== socket) return;
        this.clearConnectTimer();
        this.socket = null;
        this.authenticated = false;
        if ([1002, 1008, 4001, 4003, 4401, 4403].includes(event.code)) {
          this.state("error", "MCP 配对或来源验证失败，请检查令牌与服务来源白名单。");
          return;
        }
        void this.retry(attempt);
      };
    } catch (cause) {
      if (!this.current(attempt)) return;
      if (cause instanceof McpBridgeError) {
        this.state("error", cause.message);
        return;
      }
      await this.retry(attempt);
    }
  }

  private async retry(attempt: number): Promise<void> {
    const permission = await this.environment.permission();
    if (!this.current(attempt)) return;
    if (permission === "denied") {
      this.state("permission-required", "浏览器已拒绝本机网络权限，请修改站点权限后重新连接。");
      return;
    }
    this.state("reconnecting", "本机 MCP 服务未连接，正在重试。");
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.attempts++, 5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) void this.connect(true);
    }, delay);
  }

  private receive(socket: BridgeSocket, raw: unknown): void {
    let frame: unknown;
    try {
      if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > MAX_FRAME_BYTES) {
        throw new Error("Frame too large");
      }
      frame = JSON.parse(raw);
      if (!record(frame) || frame.version !== MCP_BRIDGE_VERSION) throw new Error("Invalid frame");
    } catch {
      socket.close(1002, "Invalid bridge frame");
      return;
    }
    if (frame.type === "welcome" && frame.session_id === this.options.sessionId) {
      if (this.authenticated) {
        socket.close(1002, "Duplicate welcome");
        return;
      }
      this.clearConnectTimer();
      this.authenticated = true;
      this.mayReconnect = true;
      this.attempts = 0;
      this.state("connected");
      return;
    }
    if (frame.type === "error") {
      const error = record(frame.error) ? frame.error : frame;
      const authError = ["AUTH_REQUIRED", "AUTH_FAILED", "UNAUTHORIZED", "ORIGIN_DENIED", "FORBIDDEN"]
        .includes(String(error.code));
      socket.close(authError ? 4001 : 1002, "Bridge rejected");
      return;
    }
    if (!this.authenticated) {
      socket.close(1002, "Authentication required");
      return;
    }
    if (frame.type === "ping") {
      socket.send(JSON.stringify({ type: "pong", version: MCP_BRIDGE_VERSION }));
      return;
    }
    if (frame.type !== "request" || typeof frame.id !== "string"
      || !/^[A-Za-z0-9_-]{1,128}$/.test(frame.id)
      || typeof frame.action !== "string" || !record(frame.params)) {
      socket.close(1002, "Invalid request");
      return;
    }
    this.pruneRequests();
    const cached = this.requests.get(frame.id);
    if (cached) {
      if (cached.response !== null) this.send(socket, cached.response);
      return;
    }
    if (!ACTIONS.has(frame.action)) {
      this.sendError(socket, frame.id, "UNSUPPORTED_ACTION", "不支持此地图操作。");
      return;
    }
    if (this.requests.size >= MAX_REQUESTS) {
      this.sendError(socket, frame.id, "BUSY", "当前连接的请求缓存已满，请稍后重试。");
      return;
    }
    void this.execute(socket, frame.id, frame.action, frame.params);
  }

  private async execute(socket: BridgeSocket, id: string, action: string, params: unknown): Promise<void> {
    const entry: RequestEntry = { expiresAt: Number.POSITIVE_INFINITY, response: null, timer: null };
    this.requests.set(id, entry);
    const finish = (payload: Record<string, unknown>) => {
      if (entry.response !== null || this.disposed) return;
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.timer = null;
      let serialized: string;
      try {
        serialized = JSON.stringify({ type: "response", version: MCP_BRIDGE_VERSION, id, ...payload });
        if (new TextEncoder().encode(serialized).byteLength > MAX_FRAME_BYTES) {
          throw new Error("Response too large");
        }
      } catch {
        serialized = JSON.stringify({
          type: "response", version: MCP_BRIDGE_VERSION, id, ok: false,
          error: { code: "RESPONSE_LIMIT", message: "操作结果过大或无法序列化。" },
        });
      }
      entry.response = serialized;
      entry.expiresAt = Date.now() + REQUEST_CACHE_MS;
      entry.timer = setTimeout(() => {
        if (this.requests.get(id) === entry) this.requests.delete(id);
        entry.timer = null;
      }, REQUEST_CACHE_MS);
      this.send(socket, serialized);
    };
    entry.timer = setTimeout(() => finish({
      ok: false, error: { code: "TIMEOUT", message: "地图操作超时；请先检查地图状态，不要自动重试修改。" },
    }), REQUEST_TIMEOUT_MS);
    try {
      const result = await this.options.adapter.handle(action, params);
      finish({ ok: true, result: result ?? null });
    } catch (cause) {
      // Auto-retry on REVISION_CONFLICT
      const error = errorPayload(cause);
      if (error.code === "REVISION_CONFLICT") {
        try {
          // Get fresh state to obtain latest revision
          const state = await this.options.adapter.handle("get_state", {});
          // Update params with latest revision if applicable
          const retryParams = params && typeof params === "object" && "expected_revision" in params
            ? { ...params, expected_revision: (state as any)?.revision ?? 0 }
            : params;
          // Retry the operation with updated revision
          const retryResult = await this.options.adapter.handle(action, retryParams);
          finish({ ok: true, result: retryResult ?? null });
          return;
        } catch (retryError) {
          // If retry also fails, return the retry error
          finish({ ok: false, error: errorPayload(retryError) });
          return;
        }
      }
      finish({ ok: false, error });
    }
  }

  private send(socket: BridgeSocket, payload: string): void {
    if (!this.disposed && this.socket === socket && socket.readyState === 1) socket.send(payload);
  }

  private sendError(socket: BridgeSocket, id: string, code: string, message: string): void {
    this.send(socket, JSON.stringify({
      type: "response", version: MCP_BRIDGE_VERSION, id, ok: false, error: { code, message },
    }));
  }

  private pruneRequests(): void {
    const now = Date.now();
    for (const [id, entry] of this.requests) {
      if (entry.expiresAt <= now) {
        if (entry.timer !== null) clearTimeout(entry.timer);
        this.requests.delete(id);
      }
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.authenticated = false;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    socket.close(1000, "Bridge disabled");
  }
}
