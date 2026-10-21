// 中文：Three.js 视口容器：挂载/卸载 SceneController 及其 WebGL 上下文。
import { useEffect, useRef } from "react";
import { SceneController, type SceneControllerCallbacks } from "../scene/SceneController";
import { useSettingsStore } from "../state/settingsStore";
import { useViewPreferencesStore } from "../state/viewPreferencesStore";

interface SceneViewportProps {
  controllerRef: React.MutableRefObject<SceneController | null>;
  callbacks: SceneControllerCallbacks;
}

export function SceneViewport({ controllerRef, callbacks }: SceneViewportProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!viewportRef.current) return;
    // Read rather than subscribe: a settings change must re-sync the controller,
    // never rebuild it, since a new controller means a new WebGL context and a
    // dropped scene. `App` owns that re-sync.
    // 中文：只读取设置而不订阅，避免重建 WebGL 上下文；重新同步由 App 负责。
    const controller = new SceneController(viewportRef.current, callbacks, useSettingsStore.getState().settings);
    controller.setGridVisible(useViewPreferencesStore.getState().gridVisible);
    controllerRef.current = controller;
    return () => {
      if (controllerRef.current === controller) controllerRef.current = null;
      controller.dispose();
    };
  }, [callbacks, controllerRef]);
  return <main className="scene-viewport" ref={viewportRef} />;
}
