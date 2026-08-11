import { SquareDashed } from "lucide-react";

interface RegionToggleProps {
  /** Whether a drag draws a box instead of stroking along one layer. */
  region: boolean;
  onRegion(value: boolean): void;
}

/**
 * The region switch, floating over the map's bottom-right corner.
 *
 * It belongs with the tools -- it changes what a drag with any of them does --
 * but not in the row of them: the four are a choice of one, and this is a
 * modifier on whichever is chosen, which is a different kind of control and
 * would read as a fifth tool anywhere in that row.
 *
 * Over the viewport rather than in the bar because it is answered by looking at
 * the map: a builder flips it, drags, and sees whether a box came out. The
 * bottom right is the one corner nothing else claims -- the tabs take the top,
 * the inspector's handle the top right, and the status bar reads along the
 * bottom of the window, below the stage.
 *
 * Only while editing, like the tools it modifies.
 */
export function RegionToggle(props: RegionToggleProps) {
  return <div className="viewport-dock">
    <button
      type="button"
      className={`viewport-dock-button${props.region ? " is-active" : ""}`}
      aria-pressed={props.region}
      title="区域模式（B）：拖拽拉出一个方框，松手后框留在场景里等你调整。按住 Shift 可临时用一次"
      onClick={() => props.onRegion(!props.region)}
    >
      <SquareDashed size={15} />
      <span>区域</span>
      <kbd>B</kbd>
    </button>
  </div>;
}
