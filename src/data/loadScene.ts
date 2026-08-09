import type { SceneManifest } from "../api/contracts";

/**
 * A scene ready to render.
 *
 * In the pure-frontend build this is produced entirely in the browser by the
 * protected compiler (`data/ugc`), not fetched from a server, so the actor and
 * navmesh artifacts are already in memory.  The shape is unchanged so
 * `SceneController` consumes browser-compiled scenes exactly as before.
 */
export interface LoadedScene {
  manifestUrl: string;
  manifest: SceneManifest;
  actors: ArrayBuffer;
  navmesh: ArrayBuffer | null;
}
