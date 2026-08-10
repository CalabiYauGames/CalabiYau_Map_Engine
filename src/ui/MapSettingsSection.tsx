import { useId } from "react";
import { Download, TriangleAlert } from "lucide-react";
import { cellsForMapSize } from "../tools/imageMap/paintBlocks";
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
  type MapSettings,
  type MapSettingChoice,
} from "../tools/mapSettings";

interface MapSettingsSectionProps {
  settings: MapSettings;
  /** The open map's own settings, or null when no map is open. */
  current: MapSettings | null;
  busy: boolean;
  onPatch(patch: Partial<MapSettings>): void;
  /** Copy the open map's settings into the form. */
  onAdoptCurrent(): void;
  /** Write these settings into a copy of the open map and save it. */
  onApplyToCurrent(): void;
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
  return options.some((option) => option.value === value) ? options : [...options, { value, label: label(value) }];
}

function Field(props: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return <div className="map-setting">
    <label htmlFor={props.id}>{props.label}</label>
    {props.children}
    {props.hint ? <small>{props.hint}</small> : null}
  </div>;
}

/**
 * The map-wide settings the game's own 地图设置 dialog edits.
 *
 * It sits above the generators because it describes the map they write into,
 * not any one of them, and it is inline rather than a dialog of its own: the
 * generators are already modal, and a setting you have to leave the tool to
 * change is a setting you change with the tool's dialog covering it.
 */
export function MapSettingsSection(props: MapSettingsSectionProps) {
  const fieldId = useId();
  const { settings, current } = props;
  const nameError = mapNameError(settings.mapName);
  const shrinking = current !== null && cellsForMapSize(settings.mapSize) < cellsForMapSize(current.mapSize);

  return <section className="workspace-section workspace-section--scroll">
    <h3>地图设置</h3>
    <div className="map-settings">
      <Field id={`${fieldId}-name`} label="地图名" hint={`按游戏的规则保存为 ${settings.gameMode}_日期-时间_${settings.mapName || "地图名"}.data，名字只存在文件名里。`}>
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

      <Field id={`${fieldId}-sky`} label="天空预设">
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

      <p className="map-settings-note">新建的地图按这里写入；地板与天空只是预设编号，本查看器不会渲染它们。</p>

      {current
        ? <div className="map-settings-current">
          <p>
            当前地图：<strong>{current.mapName}</strong>
            <br />{gameModeLabel(current.gameMode)} · {cellsForMapSize(current.mapSize)}×{cellsForMapSize(current.mapSize)} · {groundLabel(current.groundNameIndex)} · {skyLabel(current.skyLevelNameIndex)}
          </p>
          {shrinking
            ? <p className="map-settings-warning"><TriangleAlert size={12} aria-hidden="true" />改小尺寸后，超出新范围的方块仍在文件里，但游戏内可能无法编辑。</p>
            : null}
          <div className="map-settings-actions">
            <button className="secondary-command" type="button" disabled={props.busy} onClick={props.onAdoptCurrent}>读取</button>
            <button className="primary-command" type="button" disabled={props.busy || nameError !== null} onClick={props.onApplyToCurrent}>
              <Download size={14} />应用并另存
            </button>
          </div>
          <p className="map-settings-note">「应用并另存」把上面的设置写进当前地图的副本，方块、出生点与导航网格原样保留。</p>
        </div>
        : <p className="map-settings-note">打开一张地图后，这里可以读取它的设置，或把设置写进它的副本。</p>}
    </div>
  </section>;
}
