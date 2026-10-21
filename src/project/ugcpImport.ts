// 中文：UGCP 导入规划——包/血脉冲突裁决、ID 重映射与原子应用。
import { decodeUgcp } from "./ugcpCodec";
import {
  UgcpError,
  type DecodedUgcpPackage,
  type UgcpDependencyPolicy,
  type UgcpImportPlan,
  type UgcpImportRequest,
  type UgcpImportResult,
  type UgcpImportState,
  type UgcpImportedDefinition,
  type UgcpPackageReceipt,
  type UgcpProjectTemplate,
  type UgcpProjectTemplateMember,
  type UgcpTypedValue,
} from "./ugcpTypes";

export const EMPTY_UGCP_IMPORT_STATE: UgcpImportState = Object.freeze({
  revision: 0,
  definitions: Object.freeze([]),
  packages: Object.freeze([]),
});

function byteEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function validProjectId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function nameKey(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

/** Choose the first stable `Name (N)` candidate, starting at 2. */
export function deterministicUgcpImportName(name: string, existingNames: readonly string[]): string {
  const occupied = new Set(existingNames.map(nameKey));
  if (!occupied.has(nameKey(name))) return name;
  for (let suffix = 2; suffix <= 1_000_000; suffix += 1) {
    const candidate = `${name} (${suffix})`;
    if (!occupied.has(nameKey(candidate))) return candidate;
  }
  throw new UgcpError("INVALID_REMAP", "无法为导入 Definition 分配确定性名称。\n");
}

function assertState(state: UgcpImportState): void {
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) {
    throw new UgcpError("INVALID_REMAP", "UGCP 导入状态 revision 无效。\n");
  }
  const definitionIds = new Set<string>();
  const lineages = new Set<string>();
  const projectIds = new Set<string>();
  for (const definition of state.definitions) {
    if (!validProjectId(definition.id) || definitionIds.has(definition.id)) {
      throw new UgcpError("INVALID_REMAP", "目标项目包含无效或重复的 Definition ID。\n");
    }
    if (!validProjectId(definition.lineageId) || lineages.has(definition.lineageId)) {
      throw new UgcpError("INVALID_REMAP", "目标项目包含无效或重复的 lineage ID。\n");
    }
    definitionIds.add(definition.id);
    lineages.add(definition.lineageId);
    for (const id of [definition.id, definition.template.rootId, ...definition.template.objects.map((object) => object.id)]) {
      if (!validProjectId(id) || projectIds.has(id)) {
        throw new UgcpError("INVALID_REMAP", "目标项目包含无效或重复的项目 ID。\n");
      }
      projectIds.add(id);
    }
  }
  const packageIds = new Set<string>();
  for (const receipt of state.packages) {
    if (packageIds.has(receipt.packageId)) throw new UgcpError("INVALID_REMAP", "目标项目包含重复的 packageId。\n");
    packageIds.add(receipt.packageId);
  }
}

function cloneTypedValue(value: UgcpTypedValue): UgcpTypedValue {
  if (value.type === "vector3") return { type: "vector3", value: [...value.value] as [number, number, number] };
  if (value.type === "color") return { type: "color", value: [...value.value] as [number, number, number, number] };
  return { ...value };
}

function occupiedProjectIds(
  state: UgcpImportState,
  replacedDefinitionId: string | undefined,
): Set<string> {
  const occupied = new Set<string>();
  for (const definition of state.definitions) {
    if (definition.id === replacedDefinitionId) continue;
    occupied.add(definition.id);
    occupied.add(definition.template.rootId);
    for (const object of definition.template.objects) occupied.add(object.id);
  }
  return occupied;
}

function allocate(
  request: UgcpImportRequest,
  occupied: Set<string>,
  kind: "definition" | "template-root" | "object",
  localId: string,
  ordinal: number,
): string {
  let id: string;
  try {
    id = request.allocateProjectId(kind, localId, ordinal);
  } catch {
    throw new UgcpError("INVALID_REMAP", "项目 ID 分配器失败；导入计划未生成。\n");
  }
  if (typeof id !== "string" || !validProjectId(id) || occupied.has(id)) {
    throw new UgcpError("INVALID_REMAP", "项目 ID 分配器返回无效、重复或已占用的 ID。\n");
  }
  occupied.add(id);
  return id;
}

function remapTemplate(
  source: DecodedUgcpPackage,
  state: UgcpImportState,
  request: UgcpImportRequest,
  replacedDefinitionId: string | undefined,
): { definitionId: string; template: UgcpProjectTemplate; idRemap: Readonly<Record<string, string>> } {
  const occupied = occupiedProjectIds(state, replacedDefinitionId);
  const definitionId = replacedDefinitionId
    ?? allocate(request, occupied, "definition", source.template.localId, 0);
  if (replacedDefinitionId !== undefined) occupied.add(replacedDefinitionId);

  const mutableRemap: Record<string, string> = Object.create(null) as Record<string, string>;
  mutableRemap[source.template.localId] = allocate(request, occupied, "template-root", source.template.localId, 0);
  source.template.objects.forEach((object, index) => {
    mutableRemap[object.localId] = allocate(request, occupied, "object", object.localId, index);
  });

  const objects: UgcpProjectTemplateMember[] = source.template.objects.map((object) => ({
    id: mutableRemap[object.localId],
    native: { ...object.native },
    transform: {
      translation: [...object.transform.translation] as [number, number, number],
      rotation: [...object.transform.rotation] as [number, number, number],
      scale: [...object.transform.scale] as [number, number, number],
    },
    parameters: object.parameters.map((parameter) => ({
      ...parameter,
      value: cloneTypedValue(parameter.value),
    })),
    links: object.links.map((link) => ({
      featureId: link.featureId,
      targetId: mutableRemap[link.targetLocalId],
      ...(link.sourceSlot === undefined ? {} : { sourceSlot: link.sourceSlot }),
      ...(link.targetSlot === undefined ? {} : { targetSlot: link.targetSlot }),
    })),
  }));
  if (objects.some((object) => object.links.some((link) => link.targetId === undefined))) {
    throw new UgcpError("INVALID_REMAP", "局部链接无法完整映射到项目 ID。\n");
  }
  return {
    definitionId,
    template: {
      rootId: mutableRemap[source.template.localId],
      pivot: [...source.template.pivot] as [number, number, number],
      objects,
    },
    idRemap: Object.freeze({ ...mutableRemap }),
  };
}

function receipt(
  source: DecodedUgcpPackage,
  lineageId: string,
  definitionId: string,
): UgcpPackageReceipt {
  return {
    packageId: source.manifest.packageId,
    packageDigest: source.packageDigest,
    canonicalDigest: source.canonicalDigest,
    sourceLineageId: source.manifest.definitionLineageId,
    importedLineageId: lineageId,
    definitionId,
  };
}

function noChangePlan(state: UgcpImportState, status: "already-imported"): UgcpImportPlan {
  return { baseRevision: state.revision, status, idRemap: Object.freeze({}) };
}

// 中文：无写入的导入计划：先完成全部拒绝性校验再分配 ID。
/**
 * Resolve package, lineage, byte equality, and name conflicts without writing.
 * The allocator is deliberately called only after all rejecting checks pass.
 */
export function planUgcpImport(
  source: DecodedUgcpPackage,
  state: UgcpImportState,
  request: UgcpImportRequest,
): UgcpImportPlan {
  assertState(state);
  const packageReceipt = state.packages.find((candidate) => candidate.packageId === source.manifest.packageId);
  if (packageReceipt) {
    if (packageReceipt.packageDigest !== source.packageDigest) {
      throw new UgcpError("PACKAGE_ID_CONFLICT", "同一 packageId 对应不同包摘要；已拒绝导入。\n");
    }
    return noChangePlan(state, "already-imported");
  }

  const sourceLineage = source.manifest.definitionLineageId;
  const lineageDefinition = state.definitions.find((definition) => definition.lineageId === sourceLineage);
  const sameCanonicalBytes = lineageDefinition !== undefined
    && lineageDefinition.canonicalDigest === source.canonicalDigest
    && byteEqual(lineageDefinition.canonicalBytes, source.canonicalBytes);
  if (sameCanonicalBytes) {
    return {
      baseRevision: state.revision,
      status: "idempotent",
      receipt: receipt(source, sourceLineage, lineageDefinition.id),
      idRemap: Object.freeze({}),
    };
  }

  const mode = request.lineageConflict ?? "reject";
  let lineageId = sourceLineage;
  let status: "inserted" | "replaced" | "forked" = "inserted";
  let replacedDefinitionId: string | undefined;
  if (lineageDefinition) {
    if (mode === "reject") {
      throw new UgcpError(
        "LINEAGE_CONTENT_CONFLICT",
        "同一 lineage 的 canonical 内容不同；必须显式选择 replace 或 fork。\n",
      );
    }
    if (mode === "replace") {
      status = "replaced";
      replacedDefinitionId = lineageDefinition.id;
    } else {
      status = "forked";
      lineageId = request.forkLineageId ?? "";
    }
  } else if (mode === "fork") {
    status = "forked";
    lineageId = request.forkLineageId ?? "";
  }

  if (status === "forked") {
    if (!validProjectId(lineageId)
      || lineageId === sourceLineage
      || state.definitions.some((definition) => definition.lineageId === lineageId)) {
      throw new UgcpError("FORK_LINEAGE_CONFLICT", "Fork 必须提供新的、未占用的有效 lineage ID。\n");
    }
  }

  const remapped = remapTemplate(source, state, request, replacedDefinitionId);
  const otherNames = state.definitions
    .filter((definition) => definition.id !== replacedDefinitionId)
    .map((definition) => definition.name);
  const name = deterministicUgcpImportName(source.template.displayName, otherNames);
  const definition: UgcpImportedDefinition = {
    id: remapped.definitionId,
    lineageId,
    name,
    canonicalDigest: source.canonicalDigest,
    canonicalBytes: source.canonicalBytes.slice(),
    template: remapped.template,
  };
  return {
    baseRevision: state.revision,
    status,
    definition,
    ...(replacedDefinitionId === undefined ? {} : { replacedDefinitionId }),
    receipt: receipt(source, lineageId, definition.id),
    idRemap: remapped.idRemap,
  };
}

// 中文：将一个已校验计划作为单次不可变状态变更提交。
/** Apply one validated plan as a single immutable state transition. */
export function applyUgcpImportPlan(state: UgcpImportState, plan: UgcpImportPlan): UgcpImportState {
  if (state.revision !== plan.baseRevision) {
    throw new UgcpError("STALE_IMPORT_PLAN", "目标项目在导入计划生成后已变化；未写入任何内容。\n");
  }
  if (plan.status === "already-imported") return state;

  const packages = plan.receipt === undefined ? state.packages : [...state.packages, plan.receipt];
  if (plan.status === "idempotent") {
    return { revision: state.revision + 1, definitions: state.definitions, packages };
  }
  if (!plan.definition || !plan.receipt) {
    throw new UgcpError("INVALID_REMAP", "UGCP 导入计划缺少原子提交数据。\n");
  }

  let definitions: readonly UgcpImportedDefinition[];
  if (plan.status === "replaced") {
    const replaced = plan.replacedDefinitionId;
    if (!replaced || !state.definitions.some((definition) => definition.id === replaced)) {
      throw new UgcpError("STALE_IMPORT_PLAN", "待替换 Definition 已不存在；未写入任何内容。\n");
    }
    definitions = state.definitions.map((definition) => definition.id === replaced ? plan.definition! : definition);
  } else {
    definitions = [...state.definitions, plan.definition];
  }
  return { revision: state.revision + 1, definitions, packages };
}

// 中文：解码、规划、重映射并原子应用，不修改入参状态。
/** Validate, resolve, remap, and atomically apply without mutating input state. */
export async function importUgcp(
  archive: Uint8Array,
  state: UgcpImportState,
  dependencyPolicy: UgcpDependencyPolicy,
  request: UgcpImportRequest,
): Promise<UgcpImportResult> {
  const decoded = await decodeUgcp(archive, dependencyPolicy);
  const plan = planUgcpImport(decoded, state, request);
  return { package: decoded, plan, state: applyUgcpImportPlan(state, plan) };
}
