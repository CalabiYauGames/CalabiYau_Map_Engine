import { useEffect, useRef } from "react";
import { McpBridgeClient, type McpCommandAdapter } from "./client";
import { randomUuid } from "../api/randomUuid";
import { useMcpStore } from "../state/mcpStore";

const MCP_SESSION_KEY = "map-engine.mcp.tab-session-id";

/** The persistent session id, minted only once a connection is actually made. */
// 中文：会话 id 只在真正连接时生成，MCP 关闭时不碰 localStorage。
function tabSessionId(): string {
  let id = localStorage.getItem(MCP_SESSION_KEY);
  if (!id) {
    id = randomUuid();
    localStorage.setItem(MCP_SESSION_KEY, id);
  }
  return id;
}

export function useMapEngineMcpBridge(adapter: McpCommandAdapter): void {
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;

  useEffect(() => {
    let client: McpBridgeClient | null = null;
    let active = true;
    const connect = (manual: boolean) => {
      client?.dispose();
      client = null;
      const { preferences } = useMcpStore.getState();
      if (!preferences.switchedOn || !preferences.enabled) {
        useMcpStore.getState().setConnection({ status: "disabled", error: null });
        return;
      }
      client = new McpBridgeClient({
        url: preferences.url,
        token: preferences.token,
        sessionId: tabSessionId(),
        label: document.title.slice(0, 120) || "CalabiYau Map Engine",
        adapter: { handle: (action, params) => adapterRef.current.handle(action, params) },
        onState: (state) => {
          if (active) useMcpStore.getState().setConnection(state);
        },
      });
      client.start(manual);
    };
    const unsubscribe = useMcpStore.subscribe((state, previous) => {
      if (state.preferences !== previous.preferences || state.connectAttempt !== previous.connectAttempt) {
        connect(state.connectAttempt !== previous.connectAttempt);
      }
    });
    connect(false);
    return () => {
      active = false;
      unsubscribe();
      client?.dispose();
    };
  }, []);
}
