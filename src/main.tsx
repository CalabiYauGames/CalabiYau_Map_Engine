// 中文：浏览器入口——安装页面级输入守卫，并挂载 React 根节点。
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installKeyboardGuards } from "./ui/keyboardGuards";
import { installPointerGuards } from "./ui/pointerGuards";
import { RootErrorBoundary } from "./ui/RootErrorBoundary";
import "./styles/app.css";

// 中文：守卫永不卸载，生命周期属于页面而非组件。
// Never uninstalled: the guards belong to the page, and outlive every
// component that relies on them.
installPointerGuards();
installKeyboardGuards();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </StrictMode>,
);
