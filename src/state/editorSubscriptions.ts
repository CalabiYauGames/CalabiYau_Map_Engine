/**
 * Keep React's editor snapshot stable while a streamed job publishes partial
 * progress. The renderer consumes that progress outside React; editor UI only
 * needs a fresh snapshot when the job starts and when its final revision lands.
 */
export function editorUiRevision(state: { revision: number; editJobActive: boolean }): number {
  return state.editJobActive ? -1 : state.revision;
}

/** Changes that require the imperative scene overlay subscriber to run. */
export function editorRenderStateChanged(
  state: { model: unknown; renderToken: number },
  previous: { model: unknown; renderToken: number },
): boolean {
  return state.model !== previous.model || state.renderToken !== previous.renderToken;
}
