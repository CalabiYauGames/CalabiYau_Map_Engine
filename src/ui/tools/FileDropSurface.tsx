// 中文：可复用的文件拖放区域：保留点击/键盘文件输入，并显示拖放遮罩。
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { FileUp } from "lucide-react";

interface FileDropSurfaceProps {
  className?: string;
  disabled?: boolean;
  dropLabel: string;
  onFile?(file: File): void;
  onFiles?(files: File[]): void;
  children?: ReactNode;
}

/** Whether a browser drag carries files rather than text or an internal node. */
export function hasFilePayload(types: ArrayLike<string>): boolean {
  return Array.from(types).includes("Files");
}

/** A generator consumes one source at a time, just like its file input. */
export function firstDroppedFile(files: ArrayLike<File>): File | null {
  return files.length > 0 ? files[0] : null;
}

/** Snapshot a live FileList before the drop event returns. */
export function droppedFiles(files: ArrayLike<File>): File[] {
  return Array.from(files);
}

/** A reusable file drop target that keeps click/keyboard file inputs intact. */
export function FileDropSurface(props: FileDropSurfaceProps) {
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

  useEffect(() => {
    if (!props.disabled) return;
    dragDepth.current = 0;
    setDragging(false);
  }, [props.disabled]);

  const handles = (event: DragEvent<HTMLDivElement>): boolean => (
    dragDepth.current > 0
    || hasFilePayload(event.dataTransfer.types)
    || event.dataTransfer.files.length > 0
  );
  const stopFileDrag = (event: DragEvent<HTMLDivElement>): boolean => {
    if (!handles(event)) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };

  return <div
    className={`${props.className ?? ""}${dragging ? " is-file-dragging" : ""}`.trim()}
    onDragEnter={(event) => {
      if (!stopFileDrag(event) || props.disabled) return;
      dragDepth.current += 1;
      setDragging(true);
    }}
    onDragOver={(event) => {
      if (!stopFileDrag(event)) return;
      event.dataTransfer.dropEffect = props.disabled ? "none" : "copy";
      if (!props.disabled && dragDepth.current === 0) {
        dragDepth.current = 1;
        setDragging(true);
      }
    }}
    onDragLeave={(event) => {
      if (!stopFileDrag(event)) return;
      // 中文：用进入/离开计数避免子元素间移动时遮罩闪烁。
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    }}
    onDrop={(event) => {
      if (!stopFileDrag(event)) return;
      dragDepth.current = 0;
      setDragging(false);
      if (props.disabled) return;
      const files = droppedFiles(event.dataTransfer.files);
      if (files.length === 0) return;
      if (props.onFiles) props.onFiles(files);
      else props.onFile?.(files[0]);
    }}
  >
    {props.children}
    {dragging ? <div className="file-drop-overlay" aria-hidden="true">
      <FileUp size={30} />
      <strong>{props.dropLabel}</strong>
    </div> : null}
  </div>;
}
