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
export function useMapFileAccessMode(): MapFileAccessMode {
  return resolveMapFileAccessMode(useDefaultInputInterfaceMode(), fileSystemAccessSupported());
}
