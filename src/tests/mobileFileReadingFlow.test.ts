import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const APP = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");

function bodyFrom(start: string, end: string): string {
  const from = APP.indexOf(start);
  const to = APP.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThanOrEqual(0);
  expect(to, end).toBeGreaterThan(from);
  return APP.slice(from, to);
}

describe("mobile file App flow", () => {
  it("keeps picker sources out of writable origin and camera path keys", () => {
    const importing = bodyFrom("const importSource = useCallback", "const importMobileFiles = useCallback");
    expect(importing).toContain('sourceKind === "directory" ? source.sourceId : null');
    expect(importing).toContain("adoptOrigin(writableSource(workspaceOrigin))");
    expect(importing).toContain('kind: "mobile"');

    const activation = bodyFrom("const activateWorkspaceMap = useCallback", "useEffect(() => {");
    expect(activation).toContain('entry.origin.kind === "source" ? sourceId : null');
    expect(activation).toContain("adoptOrigin(writableSource(entry.origin))");
  });

  it("downloads a picker project copy without acknowledging or acquiring overwrite access", () => {
    const save = bodyFrom("const saveEdits = useCallback", "const saveEditsRef = useRef");
    expect(save).toContain('if (mode !== "recovery" && (mode === "copy" || !session.target))');
    expect(save).toContain("session.coordinator.downloadCopy");
    const copyBranch = save.slice(
      save.indexOf('if (mode !== "recovery" && (mode === "copy" || !session.target))'),
      save.indexOf("const result = await session.coordinator.save"),
    );
    expect(copyBranch).not.toContain("markSaved(model, contentRevision)");
    expect(copyBranch).not.toContain("adoptOrigin(");
  });

  it("releases replaced same-content picker files and every unclaimed multi-select file", () => {
    const importing = bodyFrom("const importSource = useCallback", "const createNewProject = useCallback");
    expect(importing).toContain('replaced?.origin.kind === "mobile"');
    expect(importing).toContain("releaseMobileMapFile(replaced.origin.sourceId)");
    expect(importing).toContain("sources.slice(completed)");
  });
});
