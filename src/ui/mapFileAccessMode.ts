// 中文：文件访问模式：桌面用目录句柄，触屏/不支持时退回系统文件选择器。
import { fileSystemAccessSupported } from "../fs/mapRoots";
import {
  defaultInputInterfaceMode,
  useDefaultInputInterfaceMode,
  type InputInterfaceMode,
} from "./inputInterface";

/** Directory handles on desktop, ordinary system file input everywhere else. */
export type MapFileAccessMode = "directory" | "picker";

export function resolveMapFileAccessMode(
  inputMode: InputInterfaceMode,
  directoryAccessSupported: boolean,
): MapFileAccessMode {
  return inputMode === "touch" || !directoryAccessSupported ? "picker" : "directory";
}

export function defaultMapFileAccessMode(): MapFileAccessMode {
  return resolveMapFileAccessMode(defaultInputInterfaceMode(), fileSystemAccessSupported());
}

/**
 * Storage routing is capability-only: a touch on a hybrid PC changes gesture
 * wording, but cannot make its mounted directories disappear from the UI.
 */
// 中文：只按能力判定，触屏操作不会让混合设备的目录从界面消失。
export function useMapFileAccessMode(): MapFileAccessMode {
  return resolveMapFileAccessMode(useDefaultInputInterfaceMode(), fileSystemAccessSupported());
}
