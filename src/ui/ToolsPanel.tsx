// 中文：工具侧栏：列出生成器与实用优化工具，并说明哪些暂不可用。
import { useRef } from "react";
import { Boxes, Cuboid, Image, ScanSearch, Type, Wrench } from "lucide-react";
import { ContextHelp } from "./ContextHelp";
import { PanelResizer } from "./PanelResizer";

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
  hasScene: boolean;
  librariesMissing: string[] | null;
  onWidthChange(width: number): void;
  onOpenImageToMap(): void;
  onOpenTextToModel(): void;
  onOpenModelToBlocks(): void;
  onOpenDeduplicate(): void;
  onOpenModelOptimization(): void;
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
  const generators: ToolEntry[] = [
    {
      id: "image-to-map",
      name: "图片转地图画",
      summary: "把一张图片铺成一面染色方块墙，按方块材质反解染色，导出为 .data。",
      icon: <Image size={16} />,
      blocked: props.busy ? "正在读写地图，请稍候。" : null,
      onOpen: props.onOpenImageToMap,
    },
    {
      id: "text-to-model",
      name: "文字转模型",
      summary: "把一行文字逐像素铺成染色方块，可设置字号、字体、厚度与朝向，直接添加进当前地图并整合成对象。",
      icon: <Type size={16} />,
      blocked: props.busy ? "正在读写地图，请稍候。" : null,
      onOpen: props.onOpenTextToModel,
    },
    {
      id: "model-to-blocks",
      name: "模型转像素方块",
      summary: "混合斜坡与普通块塑形，支持三轴尺寸、垂直旋转和全尺寸模式。",
      icon: <Boxes size={16} />,
      blocked: props.busy ? "正在读写地图，请稍候。" : null,
      onOpen: props.onOpenModelToBlocks,
    },
  ];
  const optimizationBlocked = props.busy
    ? "正在读写地图，请稍候。"
    : props.hasScene ? null : "请先打开一张地图。";
  const optimizers: ToolEntry[] = [
    {
      id: "deduplicate-blocks",
      name: "方块重叠去重",
      summary: "扫描选中内容或全图的完全重叠方块，按名单筛选并选择每组保留项。",
      icon: <ScanSearch size={16} />,
      blocked: optimizationBlocked,
      onOpen: props.onOpenDeduplicate,
    },
    {
      id: "optimize-model",
      name: "模型调优",
      summary: "抽空模型内部方块，或只保留与外部空气相邻的一层外壳。",
      icon: <Cuboid size={16} />,
      blocked: optimizationBlocked,
      onOpen: props.onOpenModelOptimization,
    },
  ];

  const renderTools = (tools: readonly ToolEntry[]) => <ul className="tool-list">
    {tools.map((tool) => <li key={tool.id} className="tool-card">
      <button className="tool-card-button" type="button" disabled={tool.blocked !== null} onClick={tool.onOpen}>
        <span className="tool-card-icon" aria-hidden="true">{tool.icon}</span>
        <span className="tool-card-copy">
          <strong>{tool.name}</strong>
        </span>
      </button>
      <ContextHelp className="tool-card-help" label={`查看${tool.name}的详细说明`}>
        <strong>{tool.name}</strong>
        <span>{tool.summary}</span>
      </ContextHelp>
      {tool.blocked ? <p className="tool-card-note">{tool.blocked}</p> : null}
    </li>)}
  </ul>;

  return <aside className="workspace-panel" style={{ width: props.width }} ref={panelRef} aria-label="工具">
    <header className="tool-panel-header">
      <h2>工具</h2>
    </header>

    <section className="workspace-section workspace-section--tree tool-panel-section">
      <h3>生成器</h3>
      {renderTools(generators)}
      {props.librariesMissing?.length
        ? <p className="tool-panel-note"><Wrench size={12} aria-hidden="true" /> 缺少{props.librariesMissing.join("、")}，生成的地图仍然有效，但预览里的方块会画成占位块。</p>
        : null}
      <h3>实用优化工具</h3>
      {renderTools(optimizers)}
    </section>

    <PanelResizer panelRef={panelRef} width={props.width} onWidthChange={props.onWidthChange} />
  </aside>;
}
