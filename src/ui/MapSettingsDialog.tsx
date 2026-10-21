// 中文：地图设置弹窗：编辑尺寸、玩法、地板/天空预设，并联动视口预览。
import { useEffect, useId } from "react";
import { Loader2, RotateCcw, TriangleAlert, X } from "lucide-react";
import type { ImportedMap } from "../api/contracts";
import { cellsForMapSize } from "../tools/imageMap/paintBlocks";
import { isPrimaryButton } from "./pointerGuards";
import {
  gameModeLabel,
  groundLabel,
  mapNameError,
  skyLabel,
  GAME_MODE_OPTIONS,
  GROUND_OPTIONS,
  MAP_NAME_MAX_LENGTH,
  MAP_SIZE_OPTIONS,
  SKY_OPTIONS,
  type EnvironmentPreview,
  type MapSettings,
  type MapSettingChoice,
} from "../tools/mapSettings";

interface MapSettingsDialogProps {
  open: boolean;
  settings: MapSettings;
  /** The open map's own settings, or null when no map is open. */
  current: MapSettings | null;
  /** Read-only identity of the open map; it is not part of the editable header. */
  map: Pick<ImportedMap, "revision" | "sceneKey"> | null;
  /** Whether a header change is waiting in the pending edit. */
  staged: boolean;
  /** Whether the form says anything other than what it started from. */
  canReset: boolean;
  busy: boolean;
  /** Which halves of the environment the viewport is currently drawing. */
  preview: EnvironmentPreview;
  /** True while the baked sky and ground library is still being fetched. */
  previewLoading: boolean;
  /** Why the preview cannot be drawn, or null when it can. */
  previewBlocked: string | null;
  onPatch(patch: Partial<MapSettings>): void;
  onPreview(patch: Partial<EnvironmentPreview>): void;
  /** Put the settings back to the open map's own, or to the defaults. */
  onReset(): void;
  onClose(): void;
}

/**
 * A select that can always show what it is given.
 *
 * A map may carry a mode or a preset index this app has no name for -- the game
 * has already shipped a fourth map size the dumped enum never named -- and a
 * value silently absent from the list would read as "the first option", which
 * is exactly the kind of quiet rewrite a settings panel must not do.
 */
function optionsFor(options: MapSettingChoice[], value: number, label: (value: number) => string): MapSettingChoice[] {
  // 中文：未知取值也补进列表，防止下拉框默默显示成第一项。
  return options.some((option) => option.value === value) ? options : [...options, { value, label: label(value) }];
}

function Field(props: { id: string; label: string; action?: React.ReactNode; children: React.ReactNode }) {
  return <div className="map-setting">
    <div className="map-setting-head">
      <label htmlFor={props.id}>{props.label}</label>
      {props.action}
    </div>
    {props.children}
  </div>;
}

/**
 * The switch that puts the game's own picture on screen.
 *
 * One switch for both dropdowns, because there is no such thing in the game as
 * a sky without a ground -- and because what it now turns on is not a backdrop
 * but the whole of the chosen sky's renderer: its sun, its shadows, its fog,
 * its ambient probe and its film curve. It sits on the sky field, which is the
 * one that decides all of that.
 */
function WorldToggle(props: {
  id: string;
  checked: boolean;
  loading: boolean;
  blocked: string | null;
  onChange(value: boolean): void;
}) {
  return <label className="map-setting-preview" htmlFor={props.id} title={props.blocked ?? "按游戏的画面绘制这张地图"}>
    <input
      id={props.id}
      className="setting-checkbox"
      type="checkbox"
      checked={props.checked}
      disabled={props.blocked !== null}
      onChange={(event) => props.onChange(event.target.checked)}
    />
    <span>游戏预设预览</span>
    {props.loading ? <Loader2 className="map-setting-spinner" size={11} aria-label="正在加载环境素材" /> : null}
  </label>;
}

/**
 * The map-wide settings the game's own 地图设置 dialog edits.
 *
 * A dialog off the top toolbar rather than a section of the tools column: what
 * it describes is the map itself -- the thing every generator writes into and
 * every open file already is -- so it belongs beside the file commands rather
 * than inside one of the side views, and it can be reached whatever that column
 * happens to be showing.
 *
 * With a map open it edits *that map*: the fields are filled from it when it
 * loads, and a change joins the same pending edit the blocks are in, to be
 * written by the same save. So there is no "apply" here, and nothing is written
 * from this dialog -- only staged, and only undone by 重置原设置.
 *
 * It covers the viewport while it is up, which is the trade for being a dialog:
 * the two preset dropdowns and the 游戏预设预览 switch do change what is drawn
 * behind it, and only closing it shows the change in full. The same is already
 * true of the viewer's own 画质 page, where the master switch for that renderer
 * lives.
 */
export function MapSettingsDialog(props: MapSettingsDialogProps) {
  const fieldId = useId();
  const { settings, current, open, onClose } = props;
  const nameError = mapNameError(settings.mapName);
  const shrinking = current !== null && cellsForMapSize(settings.mapSize) < cellsForMapSize(current.mapSize);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event)) onClose(); }}>
    <section
      className="map-settings-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="地图设置"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <header className="dialog-header">
        <div><h2>地图设置</h2></div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={onClose}><X size={18} /></button>
      </header>

      <div className="map-settings">
        <Field
          id={`${fieldId}-name`}
          label={current ? "新地图名" : "地图名"}
        >
          <input
            id={`${fieldId}-name`}
            className="setting-text"
            type="text"
            value={settings.mapName}
            maxLength={MAP_NAME_MAX_LENGTH}
            placeholder="请输入 2 - 20 个字符"
            spellCheck={false}
            onChange={(event) => props.onPatch({ mapName: event.target.value })}
          />
        </Field>
        {nameError ? <p className="settings-error">{nameError}</p> : null}

        <Field id={`${fieldId}-size`} label="地图尺寸">
          <select
            id={`${fieldId}-size`}
            className="setting-select"
            value={settings.mapSize}
            onChange={(event) => props.onPatch({ mapSize: Number(event.target.value) })}
          >
            {optionsFor(MAP_SIZE_OPTIONS, settings.mapSize, (value) => `未知尺寸 ${value}`)
              .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </Field>

        <Field id={`${fieldId}-mode`} label="玩法模式">
          <select
            id={`${fieldId}-mode`}
            className="setting-select"
            value={settings.gameMode}
            onChange={(event) => props.onPatch({ gameMode: Number(event.target.value) })}
          >
            {optionsFor(GAME_MODE_OPTIONS, settings.gameMode, gameModeLabel)
              .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </Field>

        <Field id={`${fieldId}-ground`} label="地板预设">
          <select
            id={`${fieldId}-ground`}
            className="setting-select"
            value={settings.groundNameIndex}
            onChange={(event) => props.onPatch({ groundNameIndex: Number(event.target.value) })}
          >
            {optionsFor(GROUND_OPTIONS, settings.groundNameIndex, groundLabel)
              .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </Field>

        <Field
          id={`${fieldId}-sky`}
          label="天空预设"
          action={<WorldToggle
            id={`${fieldId}-world-preview`}
            checked={props.preview.world}
            loading={props.previewLoading && props.preview.world}
            blocked={props.previewBlocked}
            onChange={(world) => props.onPreview({ world })}
          />}
        >
          <select
            id={`${fieldId}-sky`}
            className="setting-select"
            value={settings.skyLevelNameIndex}
            onChange={(event) => props.onPatch({ skyLevelNameIndex: Number(event.target.value) })}
          >
            {optionsFor(SKY_OPTIONS, settings.skyLevelNameIndex, skyLabel)
              .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </Field>

        {props.previewBlocked ? <p className="map-settings-note">{props.previewBlocked}</p> : null}

        {current
          ? <div className="map-settings-current">
            <p>
              当前地图：<strong>{current.mapName}</strong>
              <br />文件里是 {gameModeLabel(current.gameMode)} · {cellsForMapSize(current.mapSize)}×{cellsForMapSize(current.mapSize)} · {groundLabel(current.groundNameIndex)} · {skyLabel(current.skyLevelNameIndex)}
            </p>
            {props.map ? <dl className="settings-facts">
              <div><dt>版本</dt><dd>r{props.map.revision}</dd></div>
              <div><dt>Scene</dt><dd className="mono" title={props.map.sceneKey} style={{ overflowWrap: "anywhere" }}>{props.map.sceneKey}</dd></div>
            </dl> : null}
            {shrinking
              ? <p className="map-settings-warning"><TriangleAlert size={12} aria-hidden="true" />改小尺寸后，超出新范围的方块仍在文件里，但游戏内可能无法编辑。</p>
              : null}
            <p className="map-settings-note">
              {props.staged
                ? "上面的改动已进入暂存，和方块的改动一起等待保存，出生点与导航网格原样保留。"
                : "改动这里的设置会进入暂存，和方块的改动一起保存。"}
            </p>
          </div>
          : null}
      </div>

      <footer className="dialog-footer">
        <button
          className="secondary-command"
          type="button"
          title={current ? "把设置改回当前地图自己的" : "把设置改回默认值"}
          disabled={props.busy || !props.canReset}
          onClick={props.onReset}
        ><RotateCcw size={15} />重置原设置</button>
        <button className="primary-command" type="button" onClick={onClose}>完成</button>
      </footer>
    </section>
  </div>;
}
