// 中文：编辑器订阅辅助——流式任务进行中时保持 React 快照稳定。
/**
 * Keep React's editor snapshot stable while a streamed job publishes partial
 * progress. The renderer consumes that progress outside React; editor UI only
 * needs a fresh snapshot when the job starts and when its final revision lands.
 */
// 中文：任务进行中返回固定值 -1，避免每个分块都触发 UI 重渲染。
export function editorUiRevision(state: { revision: number; editJobActive: boolean }): number {
  return state.editJobActive ? -1 : state.revision;
}

/** Changes that require the imperative scene overlay subscriber to run. */
// 中文：模型或渲染令牌变化时判定需要重绘场景覆盖层。
export function editorRenderStateChanged(
  state: { model: unknown; renderToken: number },
  previous: { model: unknown; renderToken: number },
): boolean {
  return state.model !== previous.model || state.renderToken !== previous.renderToken;
}
