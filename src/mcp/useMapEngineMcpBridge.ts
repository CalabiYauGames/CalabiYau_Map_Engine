import { useEffect, useRef } from "react";
import { McpBridgeClient, type McpCommandAdapter } from "./client";
import { useMcpStore } from "../state/mcpStore";

let tabSessionId: string | null = null;

export function useMapEngineMcpBridge(adapter: McpCommandAdapter): void {
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;

  useEffect(() => {
    tabSessionId ??= crypto.randomUUID();
    let client: McpBridgeClient | null = null;
    let active = true;
    const connect = (manual: boolean) => {
      client?.dispose();
      client = null;
      const { preferences } = useMcpStore.getState();
      if (!preferences.enabled) {
        useMcpStore.getState().setConnection({ status: "disabled", error: null });
        return;
      }
      client = new McpBridgeClient({
        url: preferences.url,
        token: preferences.token,
        sessionId: tabSessionId!,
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
