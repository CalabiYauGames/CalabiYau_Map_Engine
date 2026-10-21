// 中文：视口顶部的已打开地图标签条，支持中键关闭。
import { X } from "lucide-react";
import type { WorkspaceMapEntry } from "./workspace/workspaceMaps";

interface MapTabsProps {
  entries: WorkspaceMapEntry[];
  activeSceneKey: string | null;
  /**
   * Whether the active map has edits that have not been written out.
   *
   * One flag rather than one per entry, because there is only ever one edit
   * session: the model belongs to the map the renderer is drawing, and closing
   * a map ends it. An inactive tab has nothing to lose.
   */
  dirty: boolean;
  busy: boolean;
  onActivate(entry: WorkspaceMapEntry): void;
  onClose(entry: WorkspaceMapEntry): void;
}

function tabTitle(entry: WorkspaceMapEntry): string {
  if (entry.unavailable) return entry.origin.kind === "mobile"
    ? `${entry.map.name}（系统文件授权已失效，请重新选择）`
    : `${entry.map.name}（产物已失效，点击重新导入）`;
  const origin = entry.origin.kind === "source" ? entry.origin.relativePath : entry.origin.fileName;
  return `${entry.map.name}\n${origin}`;
}

/**
 * The open maps, as tabs across the top of the viewport.
 *
 * The workspace panel lists the same maps and keeps doing so -- it is also the
 * file tree, and it is where a map is opened from in the first place. What it
 * cannot be is always visible: the side column shows one panel at a time, so
 * switching maps while the editor or the tools are up meant leaving the panel
 * you were working in, changing map, and coming back. A tab strip is the answer
 * every editor with documents has settled on, and it costs the viewport one row.
 *
 * Nothing is drawn when no map is open, rather than an empty bar: the strip is
 * the list, and an empty list is better said by the workspace panel, which has
 * the room to explain how to fill it.
 */
export function MapTabs(props: MapTabsProps) {
  if (props.entries.length === 0) return null;
  return <div className="map-tabs" role="tablist" aria-label="已打开的地图">
    {props.entries.map((entry) => {
      const active = entry.map.sceneKey === props.activeSceneKey;
      // Only the active tab can be dirty, so only it shows the dot in place of
      // its close cross.
      // 中文：只有活动标签可能有未保存修改，因此只有它用圆点代替关闭叉。
      const dirty = active && props.dirty;
      return <div
        key={entry.map.sceneKey}
        className={`map-tab${active ? " is-active" : ""}${entry.unavailable ? " is-unavailable" : ""}${dirty ? " is-dirty" : ""}`}
      >
        <button
          className="map-tab-button"
          type="button"
          role="tab"
          aria-selected={active}
          disabled={props.busy}
          title={tabTitle(entry)}
          // Middle click closes, as it does on a browser tab. The press has to
          // be cancelled as well as the click: on Windows a bare middle press
          // starts the page's autoscroll, which would leave a scroll cursor
          // stuck over the viewport.
          // 中文：需同时取消 pointerdown，避免 Windows 中键触发页面自动滚动。
          onPointerDown={(event) => { if (event.button === 1) event.preventDefault(); }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            props.onClose(entry);
          }}
          onClick={() => props.onActivate(entry)}
        >
          <span className="map-tab-name">{entry.map.name}</span>
        </button>
        <button
          className="map-tab-close"
          type="button"
          title={dirty ? "关闭（有未保存的更改）" : "从工作区移除"}
          aria-label={`从工作区移除 ${entry.map.name}`}
          onClick={() => props.onClose(entry)}
        >
          <X className="map-tab-x" size={13} />
          {dirty ? <span className="map-tab-dot" aria-hidden="true" /> : null}
        </button>
      </div>;
    })}
  </div>;
}
