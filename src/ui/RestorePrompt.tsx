// 中文：刷新后恢复地图/未保存项目的引导条，恢复需用户点击授权。
import { FolderOpen, RotateCcw, X } from "lucide-react";

interface RestorePromptProps {
  /** The map the last session was on. */
  name: string;
  detail: string;
  busy: boolean;
  kind?: "source" | "recovery";
  onRestore(): void;
  onDismiss(): void;
}

/**
 * The way back into the map a reload interrupted.
 *
 * The workspace keeps its list across a reload, so after F5 the panel says a
 * map is open while the viewport is empty -- which reads as the app having
 * lost it. When the browser still holds the directory grant the map simply
 * comes back and this is never shown; this is for the other case, where
 * reading the folder again needs a permission prompt and a prompt needs a
 * click. So the click is offered, next to the empty viewport it explains,
 * rather than left for the user to guess at.
 */
export function RestorePrompt({ name, detail, busy, kind = "source", onRestore, onDismiss }: RestorePromptProps) {
  const recovery = kind === "recovery";
  return <div className="restore-prompt" role="status">
    <span className="restore-icon" aria-hidden="true"><FolderOpen size={18} /></span>
    <span className="restore-copy">
      <strong title={name}>{name}</strong>
      <small title={detail}>{detail}</small>
      <span>{recovery
        ? "发现该未保存项目的本地 Recovery。恢复后项目仍为 Dirty，需手动保存 .cugc 才会标记为 Clean。"
        : "刷新后需要重新授权本地目录才能读取地图文件，浏览器只接受由点击发起的授权。"}</span>
    </span>
    <button className="primary-command" type="button" disabled={busy} onClick={onRestore}>
      <RotateCcw size={15} />{recovery ? "恢复未保存项目" : "继续编辑"}
    </button>
    <button className="icon-button" type="button" title="不再提示" aria-label="不再提示" onClick={onDismiss}><X size={16} /></button>
  </div>;
}
