/**
 * A generator dialog's footer: what it is about to write, and where to put it.
 *
 * The buttons come from `generatorActions`, so the two generators offer the same
 * set in the same order and neither can quietly grow a third meaning of 保存.
 */

// 中文：生成器弹窗底部：说明即将写入的目标，并统一提供预览/保存/覆盖按钮。
import { Download, Eye, SaveAll } from "lucide-react";
import type { ReactNode } from "react";
import {
  generatorActions,
  generatorTargetNote,
  type BuildTarget,
  type GeneratorAction,
} from "../../tools/generatorOutput";

const ICONS: Record<GeneratorAction, ReactNode> = {
  preview: <Eye size={15} />,
  save: <SaveAll size={15} />,
  overwrite: <Download size={15} />,
};

interface GeneratorFooterProps {
  target: BuildTarget;
  /** Whether the open map has a file this app can write back to. */
  writable: boolean;
  /** The open map's name, for the buttons that are about to write to it. */
  mapLabel: string;
  /** What is being written, or what is still missing; the left-hand note. */
  status: string;
  disabled: boolean;
  onRun(action: GeneratorAction): void;
}

export function GeneratorFooter(props: GeneratorFooterProps) {
  const actions = generatorActions(props.target, props.writable, props.mapLabel);
  return <footer className="dialog-footer">
    <span className="tool-footer-note tool-footer-note--stacked">
      <span>{props.status}</span>
      {/* Said here as well as in 输出, because this is the row the click happens
          in and with an append 保存 has two possible meanings above it. */}
      <small>{generatorTargetNote(props.target, props.writable, props.mapLabel)}</small>
    </span>
    <span className="settings-actions">
      {actions.map((button) => <button
        key={button.action}
        className={button.primary ? "primary-command" : "secondary-command"}
        type="button"
        title={button.title}
        disabled={props.disabled}
        onClick={() => props.onRun(button.action)}
      >{ICONS[button.action]}{button.label}</button>)}
    </span>
  </footer>;
}
