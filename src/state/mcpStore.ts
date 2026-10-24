import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DEFAULT_MCP_BRIDGE_URL,
  normalizeMcpBridgeUrl,
  type McpConnectionState,
} from "../mcp/client";

export const MCP_STORAGE_KEY = "map-engine.mcp.v1";

export interface McpPreferences {
  enabled: boolean;
  url: string;
  token: string;
}

export const DEFAULT_MCP_PREFERENCES: McpPreferences = {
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
  return { url, token, enabled: raw.enabled === true && token.length > 0 };
}

interface McpState extends McpConnectionState {
  preferences: McpPreferences;
  connectAttempt: number;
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
      requestConnect: (url, token) => {
        const normalized = normalizeMcpBridgeUrl(url);
        if (!token.trim() || token.length > 4096) throw new Error("请输入有效的 MCP 配对令牌。");
        set((state) => ({
          preferences: { url: normalized, token: token.trim(), enabled: true },
          connectAttempt: state.connectAttempt + 1,
          status: "connecting",
          error: null,
        }));
      },
      disconnect: () => set((state) => ({
        preferences: { ...state.preferences, enabled: false }, status: "disabled", error: null,
      })),
      forget: () => set({
        preferences: { ...DEFAULT_MCP_PREFERENCES }, status: "disabled", error: null,
      }),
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
