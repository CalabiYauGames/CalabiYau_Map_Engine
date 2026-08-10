import { create } from "zustand";
import { persist } from "zustand/middleware";
import { sanitizeStamp, type Stamp } from "../editor/stamp";

/**
 * How large a stamp may be and still be written to local storage.
 *
 * The clipboard has to survive switching maps -- that is most of the point of
 * it -- and switching maps does not reload the page, so the store alone is
 * enough for that. Writing it out as well is what makes a stamp survive a
 * refresh, and local storage is a few megabytes shared with everything else the
 * app keeps, so only a stamp small enough to be a fair guest goes in it. A
 * bigger one still works for the whole session; it simply is not there
 * tomorrow.
 */
const PERSIST_ACTOR_LIMIT = 4000;

interface ClipboardState {
  stamp: Stamp | null;
  /** Quarter turns the pending paste is turned by, reset with every copy. */
  rotation: number;
  /** Whether the next click in the viewport drops the stamp. */
  pasting: boolean;
  copy(stamp: Stamp): void;
  clear(): void;
  /** Arm the stamp; false when the clipboard is empty. */
  beginPaste(): boolean;
  endPaste(): void;
  rotatePaste(quarterTurns: number): void;
}

/**
 * The editor's clipboard.
 *
 * Deliberately not part of `editorStore`: that store's model is rebuilt every
 * time a map is compiled, and a clipboard that died with it could never paste
 * into a second map. What is copied is plain data with no ids in it (see
 * `editor/stamp.ts`), so it is as valid in one map as in another.
 */
export const useClipboardStore = create<ClipboardState>()(
  persist(
    (set, get) => ({
      stamp: null,
      rotation: 0,
      pasting: false,

      copy: (stamp) => set({ stamp, rotation: 0 }),
      clear: () => set({ stamp: null, rotation: 0, pasting: false }),
      beginPaste: () => {
        if (!get().stamp) return false;
        set({ pasting: true });
        return true;
      },
      endPaste: () => set({ pasting: false }),
      rotatePaste: (quarterTurns) => set((state) => ({ rotation: ((state.rotation + quarterTurns) % 4 + 4) % 4 })),
    }),
    {
      name: "map-engine.clipboard.v1",
      version: 1,
      partialize: (state) => ({
        stamp: state.stamp && state.stamp.actors.length <= PERSIST_ACTOR_LIMIT ? state.stamp : null,
      }),
      // Through the sanitiser rather than straight in: this is the one store
      // whose contents are a structure rather than a handful of scalars, and a
      // half-written or out-of-date entry would otherwise reach the renderer.
      merge: (persisted, current) => ({
        ...current,
        stamp: sanitizeStamp((persisted as { stamp?: unknown } | null)?.stamp),
      }),
    },
  ),
);
