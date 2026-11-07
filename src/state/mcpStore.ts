import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DEFAULT_MCP_BRIDGE_URL,
  normalizeMcpBridgeUrl,
  type McpConnectionState,
} from "../mcp/client";

export const MCP_STORAGE_KEY = "map-engine.mcp.v1";

export interface McpPreferences {
  /**
   * 使用 MCP -- the master switch, off by default. While off the bridge opens
   * no socket, sends no health probe and does not even mint a tab session id,
   * whatever `enabled` and `token` say; turning it back on resumes them.
   */
  // 中文：总开关，默认关闭；关闭时不建立任何连接，打开后按 enabled/token 恢复。
  switchedOn: boolean;
  /** Whether a connection was requested (连接) and not since dropped (断开). */
  enabled: boolean;
  url: string;
  token: string;
}

export const DEFAULT_MCP_PREFERENCES: McpPreferences = {
  switchedOn: false,
  enabled: false,
  url: DEFAULT_MCP_BRIDGE_URL,
  token: "",
};

export function sanitizeMcpPreferences(value: unknown): McpPreferences {
  const raw = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  let url = DEFAULT_MCP_BRIDGE_URL;
  try {
    if (typeof raw.url === "string") url = normalizeMcpBridgeUrl(raw.url);
  } catch {
    return { ...DEFAULT_MCP_PREFERENCES };
  }
  const token = typeof raw.token === "string" && raw.token.length <= 4096 ? raw.token.trim() : "";
  const enabled = raw.enabled === true && token.length > 0;
  // A record from before the switch existed has no `switchedOn`; a bridge the
  // user had connected then stays on rather than silently going dark.
  // 中文：旧记录没有该字段——之前已连接的保持开启，其余默认关闭。
  const switchedOn = typeof raw.switchedOn === "boolean" ? raw.switchedOn : enabled;
  return { switchedOn, url, token, enabled };
}

interface McpState extends McpConnectionState {
  preferences: McpPreferences;
  connectAttempt: number;
  setSwitchedOn(on: boolean): void;
  requestConnect(url: string, token: string): void;
  disconnect(): void;
  forget(): void;
  setConnection(state: McpConnectionState): void;
}

export const useMcpStore = create<McpState>()(
  persist(
    (set) => ({
      preferences: { ...DEFAULT_MCP_PREFERENCES },
      connectAttempt: 0,
      status: "disabled",
      error: null,
      setSwitchedOn: (on) => set((state) => ({
        preferences: { ...state.preferences, switchedOn: on },
        ...(on ? {} : { status: "disabled" as const, error: null }),
      })),
      // An explicit 连接 is a decision to use MCP, so it turns the switch on.
      requestConnect: (url, token) => {
        const normalized = normalizeMcpBridgeUrl(url);
        if (!token.trim() || token.length > 4096) throw new Error("请输入有效的 MCP 配对令牌。");
        set((state) => ({
          preferences: { switchedOn: true, url: normalized, token: token.trim(), enabled: true },
          connectAttempt: state.connectAttempt + 1,
          status: "connecting",
          error: null,
        }));
      },
      disconnect: () => set((state) => ({
        preferences: { ...state.preferences, enabled: false }, status: "disabled", error: null,
      })),
      // 忘记配对 drops the pairing, not the decision to use MCP: the switch stays.
      forget: () => set((state) => ({
        preferences: { ...DEFAULT_MCP_PREFERENCES, switchedOn: state.preferences.switchedOn },
        status: "disabled",
        error: null,
      })),
      setConnection: (connection) => set(connection),
    }),
    {
      name: MCP_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({ preferences: state.preferences }),
      merge: (persisted, current) => ({
        ...current,
        preferences: sanitizeMcpPreferences((persisted as { preferences?: unknown } | null)?.preferences),
      }),
    },
  ),
);
