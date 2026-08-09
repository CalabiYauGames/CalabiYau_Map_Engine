import { useEffect, useRef } from "react";
import { SceneController, type SceneControllerCallbacks } from "../scene/SceneController";

interface SceneViewportProps {
  controllerRef: React.MutableRefObject<SceneController | null>;
  callbacks: SceneControllerCallbacks;
}

export function SceneViewport({ controllerRef, callbacks }: SceneViewportProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!viewportRef.current) return;
    const controller = new SceneController(viewportRef.current, callbacks);
    controllerRef.current = controller;
    return () => {
      if (controllerRef.current === controller) controllerRef.current = null;
      controller.dispose();
    };
  }, [callbacks, controllerRef]);
  return <main className="scene-viewport" ref={viewportRef} />;
}
