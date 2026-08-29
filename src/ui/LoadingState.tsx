import { X } from "lucide-react";
import type { ViewerPhase } from "../api/contracts";

const cancellablePhases: ViewerPhase[] = ["importing", "loading-manifest", "fetching-artifacts", "decoding", "building-scene"];

export function LoadingState({ phase, onCancel }: { phase: ViewerPhase; onCancel(): void }) {
  if (["source-ready", "ready", "error", "export-ready", "saving-project", "exporting-data"].includes(phase)) return null;
  const label = phase === "importing" ? "正在解析地图" : "正在准备场景";
  return <div className="viewport-state"><div className="progress-indicator" /><span>{label}</span>{cancellablePhases.includes(phase) ? <button className="loading-cancel" type="button" title="取消" aria-label="取消" onClick={onCancel}><X size={15} /></button> : null}</div>;
}
