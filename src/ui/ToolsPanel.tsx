import { useRef } from "react";
import { Boxes, Image, Wrench } from "lucide-react";
import { PanelResizer } from "./PanelResizer";
import { MapSettingsSection } from "./MapSettingsSection";
import type { MapSettings } from "../tools/mapSettings";

/** One entry in the tool list. Grows as tools are added. */
interface ToolEntry {
  id: string;
  name: string;
  summary: string;
  icon: React.ReactNode;
  /** Why the tool cannot run right now, or null when it can. */
  blocked: string | null;
  onOpen(): void;
}

interface ToolsPanelProps {
  width: number;
  /** A scene import or export is in flight, so a generator would fight it. */
  busy: boolean;
  librariesMissing: string[] | null;
  /** Settings every generated map is written with. */
  mapSettings: MapSettings;
  /** The open map's own settings, or null when no map is open. */
  currentMapSettings: MapSettings | null;
  onWidthChange(width: number): void;
  onOpenImageToMap(): void;
  onOpenModelToBlocks(): void;
  onPatchMapSettings(patch: Partial<MapSettings>): void;
  onAdoptMapSettings(): void;
  onApplyMapSettings(): void;
}

/**
 * The tools column.
 *
 * A sibling view of the workspace rather than a section inside it: the
 * workspace answers "which map am I looking at", and a generator answers
 * "make me a new one", which is a different question with a different lifetime.
 * The activity bar switches between the two.
 */
export function ToolsPanel(props: ToolsPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const tools: ToolEntry[] = [
    {
      id: "image-to-map",
      name: "图片转地图画",
      summary: "把一张图片铺成一面染色方块墙，按方块材质反解染色，导出为 .data。",
      icon: <Image size={16} />,
      blocked: props.busy ? "正在读写地图，请稍候。" : null,
      onOpen: props.onOpenImageToMap,
    },
    {
      id: "model-to-blocks",
      name: "模型转像素人",
      summary: "把 3D 模型体素化，用普通方块和可旋转缩放方块染色堆出来，导出为 .data。",
      icon: <Boxes size={16} />,
      blocked: props.busy ? "正在读写地图，请稍候。" : null,
      onOpen: props.onOpenModelToBlocks,
    },
  ];

  return <aside className="workspace-panel" style={{ width: props.width }} ref={panelRef} aria-label="工具">
    <header>
      <h2>工具</h2>
    </header>

    <MapSettingsSection
      settings={props.mapSettings}
      current={props.currentMapSettings}
      busy={props.busy}
      onPatch={props.onPatchMapSettings}
      onAdoptCurrent={props.onAdoptMapSettings}
      onApplyToCurrent={props.onApplyMapSettings}
    />

    <section className="workspace-section workspace-section--tree">
      <h3>生成器</h3>
      <ul className="tool-list">
        {tools.map((tool) => <li key={tool.id} className="tool-card">
          <button className="tool-card-button" type="button" disabled={tool.blocked !== null} onClick={tool.onOpen}>
            <span className="tool-card-icon" aria-hidden="true">{tool.icon}</span>
            <span className="tool-card-copy">
              <strong>{tool.name}</strong>
              <small>{tool.summary}</small>
            </span>
          </button>
          {tool.blocked ? <p className="tool-card-note">{tool.blocked}</p> : null}
        </li>)}
      </ul>
      {props.librariesMissing?.length
        ? <p className="tool-panel-note"><Wrench size={12} aria-hidden="true" /> 缺少{props.librariesMissing.join("、")}，生成的地图仍然有效，但预览里的方块会画成占位块。</p>
        : null}
    </section>

    <PanelResizer panelRef={panelRef} width={props.width} onWidthChange={props.onWidthChange} />
  </aside>;
}
