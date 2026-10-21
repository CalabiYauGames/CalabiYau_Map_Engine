// 中文：底部状态栏：阶段文案、当前项目/编辑信息与渲染统计。
import type { ReactNode } from "react";
import type { ViewerMetrics, ViewerPhase } from "../api/contracts";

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
  return <footer className="status-bar"><span className="status-primary"><i className={`status-dot${phase === "error" ? " is-error" : ""}`} />{phaseLabel[phase]}</span>
    {project ? <span className="status-project mono">{project}</span> : null}
    {/* First after the phase, because while building it is the one readout
        being watched: it says where the next click lands. */}
    {edit ? <span className="status-edit mono">{edit}</span> : null}
    <span>chunks {metrics.visibleChunks}/{metrics.totalChunks}</span><span>draw {metrics.drawCalls}</span><span>tris {metrics.triangles.toLocaleString()}</span><span>FPS {metrics.fps}</span><span className="mono">{metrics.camera.map((value) => value.toFixed(1)).join(", ")}</span>
    {children}
  </footer>;
}
