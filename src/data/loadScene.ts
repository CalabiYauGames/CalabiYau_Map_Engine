import type { SceneManifest } from "../api/contracts";

// 中文：浏览器内由受保护 WASM 编译器产出的可渲染场景结构。

/**
 * A scene ready to render.
 *
 * In the pure-frontend build this is produced entirely in the browser by the
 * protected WASM compiler, not fetched from a server, so the actor and
 * navmesh artifacts are already in memory.  The shape is unchanged so
 * `SceneController` consumes browser-compiled scenes exactly as before.
 */
// 中文：场景清单加演员/导航网格二进制产物。
export interface LoadedScene {
  manifestUrl: string;
  manifest: SceneManifest;
  actors: ArrayBuffer;
  navmesh: ArrayBuffer | null;
}
