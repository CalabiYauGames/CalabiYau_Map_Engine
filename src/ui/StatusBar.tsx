// 中文：底部状态栏：阶段文案、当前项目/编辑信息与渲染统计。
import type { ReactNode } from "react";
import type { ViewerMetrics, ViewerPhase } from "../api/contracts";
import { useMcpStore } from "../state/mcpStore";
import type { McpConnectionStatus } from "../mcp/client";
import { gameAxesOf } from "../editor/cells";

const AXES = ["X", "Y", "Z"] as const;

// 中文：保留一位小数，并把 "-0.0" 写成 "0.0"。
function axisValue(value: number): string {
  const text = value.toFixed(1);
  return text === "-0.0" ? "0.0" : text;
}

const phaseLabel: Record<ViewerPhase, string> = {
  "booting-api": "正在连接服务",
  "loading-config": "正在读取配置",
  "listing-sources": "正在刷新目录",
  "source-ready": "等待打开项目",
  importing: "正在解析地图",
  "loading-manifest": "正在读取场景",
  "fetching-artifacts": "正在下载产物",
  decoding: "正在解码 Actor",
  "building-scene": "正在构建场景",
  ready: "场景已就绪",
  "saving-project": "正在保存 .cugc 项目",
  "exporting-data": "正在验证导出",
  "export-ready": "导出已准备",
  error: "发生错误",
};

const mcpStatusLabel: Record<McpConnectionStatus, string> = {
  disabled: "MCP 未启用",
  "permission-required": "MCP 需要授权",
  connecting: "MCP 连接中",
  connected: "MCP 运行中",
  reconnecting: "MCP 重连中",
  error: "MCP 连接失败",
};

export function StatusBar({
  phase,
  metrics,
  edit,
  project,
  children,
}: {
  phase: ViewerPhase;
  metrics: ViewerMetrics;
  edit?: string | null;
  project?: string | null;
  children?: ReactNode;
}) {
  const mcpSwitchedOn = useMcpStore((state) => state.preferences.switchedOn);
  const mcpStatus = useMcpStore((state) => state.status);
  const mcpError = useMcpStore((state) => state.error);
  
  // 确定状态指示灯的错误状态：场景错误或MCP非正常状态都会显示错误指示
  // MCP正常状态只有connected和connecting，其他都算错误；MCP 总开关关闭时完全不参与
  const mcpHasError = mcpSwitchedOn && mcpStatus !== "connected" && mcpStatus !== "connecting";
  const hasError = phase === "error" || mcpHasError;
  
  // 状态文本：场景状态 + MCP状态（仅在使用 MCP 时显示）
  let statusText = phaseLabel[phase];
  if (mcpSwitchedOn) {
    statusText += mcpError
      ? ` | ${mcpStatusLabel[mcpStatus]}: ${mcpError}`
      : ` | ${mcpStatusLabel[mcpStatus]}`;
  }
  
  // The camera metric is in scene space (Y-up); the readout speaks the game's
  // axes, like the hover cell beside it, so its Z is the one that means height.
  const cameraAxes = gameAxesOf(metrics.camera);

  return <footer className="status-bar"><span className="status-primary"><i className={`status-dot${hasError ? " is-error" : ""}`} />{statusText}</span>
    {project ? <span className="status-project mono">{project}</span> : null}
    {/* First after the phase, because while building it is the one readout
        being watched: it says where the next click lands. */}
    {edit ? <span className="status-edit mono">{edit}</span> : null}
    <span>chunks {metrics.visibleChunks}/{metrics.totalChunks}</span><span>draw {metrics.drawCalls}</span><span>tris {metrics.triangles.toLocaleString()}</span><span>FPS {metrics.fps}</span><span
      className="status-camera mono"
      title="相机位置（游戏坐标，单位：米 = 格）：X、Y 为水平方向，Z 为高度"
      aria-label={`相机位置 ${cameraAxes.map((value, index) => `${AXES[index]} ${axisValue(value)}`).join("，")}`}
    >相机 {cameraAxes.map((value, index) => <span key={AXES[index]} className="status-axis">
      <b className={`status-axis-label status-axis-label--${AXES[index].toLowerCase()}`}>{AXES[index]}</b>{axisValue(value)}
    </span>)}</span>
    {children}
  </footer>;
}
