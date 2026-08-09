import { PanelRightOpen } from "lucide-react";

/**
 * The collapsed form of the inspector.
 *
 * The left panel is toggled from the activity bar, which has no counterpart on
 * the right; without a handle the inspector would leave nothing behind but an
 * empty edge. It is absolutely positioned, so collapsing still hands the
 * viewport every pixel the panel held.
 */
export function PanelHandle({ label, title, onExpand }: { label: string; title: string; onExpand(): void }) {
  return <button className="panel-handle" type="button" title={title} aria-label={title} aria-expanded={false} onClick={onExpand}>
    <PanelRightOpen size={14} />
    <span className="panel-handle-label">{label}</span>
  </button>;
}
