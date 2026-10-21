// 中文：预制件独立编辑顶栏：显示名称/脏状态，并提供应用/保存/取消。
import { Check, Package, Save, X } from "lucide-react";

export interface PrefabStageBarProps {
  readonly name: string;
  readonly dirty: boolean;
  readonly busy?: boolean;
  readonly mode?: "edit" | "preview";
  onApply?(): void;
  onSave?(): void;
  onCancel(): void;
}

export function PrefabStageBar({
  name,
  dirty,
  busy = false,
  mode = "edit",
  onApply,
  onSave,
  onCancel,
}: PrefabStageBarProps) {
  const preview = mode === "preview";
  return <div className="prefab-stage-bar" role="region" aria-label={preview ? "UGCP 预制件独立编辑" : "预制件独立编辑"}>
    <div className="prefab-stage-identity">
      <Package size={15} aria-hidden="true" />
      {preview ? <span className="prefab-stage-mode">UGCP 独立编辑</span> : null}
      <strong title={name}>{name}</strong>
      <span className={`prefab-stage-status${dirty ? " is-dirty" : ""}`}>
        {preview
          ? dirty ? "有未保存修改" : "已与原文件同步"
          : dirty ? "有未应用修改" : "无修改"}
      </span>
    </div>
    <div className="prefab-stage-actions">
      {preview && onSave ? <button className="primary-command" type="button" aria-label="保存 UGCP 原文件" title="保存 UGCP 原文件" disabled={busy || !dirty} onClick={onSave}>
        <Save size={14} aria-hidden="true" /><span>保存</span>
      </button> : null}
      {!preview && onApply ? <button className="primary-command" type="button" aria-label="应用预制件修改" title="应用预制件修改" disabled={busy || !dirty} onClick={onApply}>
        <Check size={14} aria-hidden="true" /><span>应用</span>
      </button> : null}
      <button
        className="secondary-command"
        type="button"
        aria-label={preview ? "关闭 UGCP 独立编辑" : "取消预制件编辑"}
        title={preview ? "关闭 UGCP 独立编辑" : "取消预制件编辑"}
        disabled={busy}
        onClick={onCancel}
      >
        <X size={14} aria-hidden="true" /><span>{preview ? "关闭" : "取消"}</span>
      </button>
    </div>
  </div>;
}
