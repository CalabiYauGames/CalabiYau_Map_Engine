// 中文：根错误边界——渲染或 effect 抛错时显示错误信息，而不是整页卸载成灰屏。
import { Component, type ErrorInfo, type ReactNode } from "react";
import "./rootErrorBoundary.css";

interface State {
  error: Error | null;
}

/**
 * Without a boundary React 18 unmounts the whole tree on an uncaught render or
 * effect error, which on a phone (no console in reach) reads as an empty grey
 * page. Show what failed instead, with a reload, so the next such fault is
 * reported rather than guessed at. Event-handler and async errors never reach
 * a boundary and are unaffected.
 */
// 中文：只兜住渲染/effect 阶段的错误；事件与异步错误不经过这里。
export class RootErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("Map Engine crashed", error, info.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <div className="root-error" role="alert">
      <h1>页面加载失败</h1>
      <p>应用遇到未处理的错误，已停止渲染。请刷新重试；若问题持续，请将以下信息反馈给开发者。</p>
      <pre className="mono">{`${error.name}: ${error.message}`}</pre>
      <button className="primary-command" type="button" onClick={() => window.location.reload()}>刷新页面</button>
    </div>;
  }
}
