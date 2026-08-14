import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDropSurface, droppedFiles, firstDroppedFile, hasFilePayload } from "../ui/tools/FileDropSurface";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mount(onFile: (file: File) => void, disabled = false): HTMLElement {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(
    FileDropSurface,
    { className: "target", disabled, dropLabel: "放下", onFile },
    createElement("span", null, "内容"),
  )));
  return holder.firstElementChild as HTMLElement;
}

function mountMany(onFiles: (files: File[]) => void): HTMLElement {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(
    FileDropSurface,
    { className: "target", dropLabel: "放下", onFiles },
    createElement("span", null, "内容"),
  )));
  return holder.firstElementChild as HTMLElement;
}

function dispatch(target: Element, type: string, files: File[] = [], types: string[] = ["Files"]): Event & { dataTransfer: DataTransfer } {
  const event = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: DataTransfer };
  const dataTransfer = { files, types, dropEffect: "none" } as unknown as DataTransfer;
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  act(() => target.dispatchEvent(event));
  return event;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("file drop helpers", () => {
  it("distinguishes external files from text and takes one source", () => {
    const first = new File(["a"], "first.png", { type: "image/png" });
    const second = new File(["b"], "second.png", { type: "image/png" });
    expect(hasFilePayload(["text/plain", "Files"])).toBe(true);
    expect(hasFilePayload(["text/plain"])).toBe(false);
    expect(firstDroppedFile([first, second])).toBe(first);
    expect(firstDroppedFile([])).toBeNull();
    expect(droppedFiles([first, second])).toEqual([first, second]);
  });
});

describe("file drop surface", () => {
  it("highlights nested file drags and imports the first dropped file", () => {
    const onFile = vi.fn();
    const target = mount(onFile);
    const file = new File(["map"], "map.png", { type: "image/png" });
    expect(dispatch(target, "dragenter").defaultPrevented).toBe(true);
    dispatch(target, "dragenter");
    expect(target.classList.contains("is-file-dragging")).toBe(true);
    const dragged = dispatch(target, "dragover");
    expect(dragged.dataTransfer.dropEffect).toBe("copy");
    dispatch(target, "dragleave");
    expect(target.classList.contains("is-file-dragging")).toBe(true);
    const dropped = dispatch(target, "drop", [file]);
    expect(dropped.defaultPrevented).toBe(true);
    expect(target.classList.contains("is-file-dragging")).toBe(false);
    expect(onFile).toHaveBeenCalledOnce();
    expect(onFile).toHaveBeenCalledWith(file);
  });

  it("accepts a populated drop even when the browser omits its type list", () => {
    const onFile = vi.fn();
    const target = mount(onFile);
    const file = new File(["map"], "map.png", { type: "image/png" });
    expect(dispatch(target, "drop", [file], []).defaultPrevented).toBe(true);
    expect(onFile).toHaveBeenCalledWith(file);
  });

  it("hands every dropped sidecar to a multi-file consumer", () => {
    const onFiles = vi.fn();
    const target = mountMany(onFiles);
    const files = [new File(["o"], "mesh.obj"), new File(["m"], "mesh.mtl"), new File(["p"], "albedo.png")];
    dispatch(target, "drop", files);
    expect(onFiles).toHaveBeenCalledWith(files);
  });

  it("ignores non-file drags and refuses files while disabled", () => {
    const onFile = vi.fn();
    const target = mount(onFile, true);
    expect(dispatch(target, "dragenter", [], ["text/plain"]).defaultPrevented).toBe(false);
    expect(target.classList.contains("is-file-dragging")).toBe(false);
    expect(dispatch(target, "drop", [new File(["x"], "x.png")]).defaultPrevented).toBe(true);
    expect(onFile).not.toHaveBeenCalled();
  });
});
