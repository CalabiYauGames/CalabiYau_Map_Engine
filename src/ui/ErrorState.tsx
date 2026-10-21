// 中文：顶部错误提示条；无错误时不渲染。
export function ErrorState({ error, onDismiss }: { error: string | null; onDismiss(): void }) {
  if (!error) return null;
  return <div className="error-state" role="alert"><span>{error}</span><button onClick={onDismiss} aria-label="关闭错误">关闭</button></div>;
}
