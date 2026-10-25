// MCP状态指示器：显示在状态栏的简洁小灯
import { useMcpStore } from "../state/mcpStore";
import type { McpConnectionStatus } from "../mcp/client";

const STATUS_LABELS: Record<McpConnectionStatus, string> = {
  disabled: "MCP 未启用",
  "permission-required": "MCP 需要授权",
  connecting: "MCP 连接中",
  connected: "MCP 运行中",
  reconnecting: "MCP 重连中",
  error: "MCP 连接失败",
};

interface McpStatusIndicatorProps {
  onClick: () => void;
}

export function McpStatusIndicator({ onClick }: McpStatusIndicatorProps) {
  const status = useMcpStore((state) => state.status);
  
  return (
    <button 
      className="status-mcp-indicator"
      onClick={onClick}
      title="点击打开 MCP 设置"
      type="button"
    >
      <i className={`status-dot status-dot--mcp-${status}`} />
      <span>{STATUS_LABELS[status]}</span>
    </button>
  );
}
