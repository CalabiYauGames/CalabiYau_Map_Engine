// 中文：工作区记住的相机视角（按文件键持久化，重命名/移动时同步改键）。
import { isCameraPose, type CameraPose } from "../../scene/camera/frameBounds";
import type { PathChange } from "../../fs/mapRoots";
import { remapIdThrough } from "./treeSelection";

/**
 * The camera views the workspace remembers, keyed by the file each was of.
 *
 * A plain record rather than a Map because it is persisted: this is the one
 * piece of viewer state that has to survive a reload, since a refresh is
 * exactly the moment a builder does *not* want to be put back at the whole-map
 * view of something they were three hundred blocks inside.
 */
export type CameraViews = Record<string, CameraPose>;

/**
 * How many views are kept.
 *
 * Bounded because it is persisted and the keys are file paths: a session that
 * opens forty maps should not leave forty poses in localStorage for ever.
 * Oldest written out first, which for this is oldest *left* first -- a view is
 * written on the way out of a scene.
 */
export const CAMERA_VIEW_MEMORY = 32;

/** Remember one view, dropping the oldest once the record is full. */
export function rememberCameraView(views: CameraViews, key: string, pose: CameraPose): CameraViews {
  // 中文：只保留最近 32 条，超出后丢最旧的一条。
  const kept = Object.entries(views)
    .filter(([current]) => current !== key)
    .slice(-(CAMERA_VIEW_MEMORY - 1));
  return Object.fromEntries([...kept, [key, pose]]);
}

/** The view for a map, or null when there is none this build can use. */
export function cameraViewFor(views: CameraViews, key: string): CameraPose | null {
  const pose = views[key];
  return isCameraPose(pose) ? pose : null;
}

/**
 * Follow the views of files that have been renamed or moved.
 *
 * Same prefix rewrite the workspace entries get: a view is filed under the
 * file's id, and a renamed folder changes the id of everything inside it.
 */
export function remapCameraViews(views: CameraViews, changes: readonly PathChange[]): CameraViews {
  if (!changes.length) return { ...views };
  return Object.fromEntries(Object.entries(views).map(([key, pose]) => [remapIdThrough(key, changes), pose]));
}
