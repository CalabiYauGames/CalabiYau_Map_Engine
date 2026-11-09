// 中文：把任意异常整理成可直接展示给用户的中文提示。
import type { ApiError } from "./contracts";

// 中文：判断是否为用户主动取消（AbortError）。
export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

interface ErrorDetail {
  readonly code?: unknown;
  readonly name?: unknown;
  readonly message?: unknown;
  readonly stage?: unknown;
  readonly cause?: unknown;
}

/** Keep platform evidence without following malformed or cyclic cause chains forever. */
function errorChain(error: ErrorDetail): readonly ErrorDetail[] {
  const chain: ErrorDetail[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current) && chain.length < 32) {
    seen.add(current);
    const detail = current as ErrorDetail;
    chain.push(detail);
    current = detail.cause;
  }
  if (typeof current === "string" && current.trim() && chain.length < 32) chain.push({ message: current });
  return chain;
}

const SAVE_MESSAGES = {
  SAVE_CANDIDATE_INVALID: "项目内容未通过保存校验。请保留当前页面，尝试“另存为”；仍失败时请提供错误详情以便排查。",
  SAVE_CANDIDATE_IDENTITY_MISMATCH: "保存快照与当前项目不一致。请等待当前编辑操作结束后重新保存，或“另存为”保留副本。",
  SAVE_REVISION_INVALID: "项目的保存版本状态异常。请保留当前页面，尝试“另存为”备份，并提供错误详情以便排查。",
  SAVE_TARGET_EXTERNALLY_MODIFIED: "目标文件已在外部修改或删除。请先“另存为”保留当前修改，再打开原文件核对。",
  SAVE_TARGET_IDENTITY_CHANGED: "保存目标已移动或更换。请重新选择保存目录，或使用“另存为”。",
  SAVE_PERMISSION_REQUIRED: "未能取得目录的读写授权。请重新选择保存目录并允许读写，或使用“另存为”。",
  SAVE_PERMISSION_DENIED: "目录的读写权限被拒绝或已撤销。请重新选择保存目录并允许读写，或使用“另存为”。",
  SAVE_TARGET_EXISTS: "保存目录中已有同名文件。请“另存为”并更换文件名；若从 .data 导入且已有同名 .cugc，可打开已有 .cugc 继续编辑。",
  SAVE_TARGET_UNAVAILABLE: "保存文件或目录已移动、删除或无法访问。请重新选择目录并允许读写，或“另存为”到可访问的位置。",
  SAVE_WRITE_UNSUPPORTED: "当前环境不支持写入本地目录。请使用“另存为”保存副本。",
  SAVE_TARGET_LOCKED: "目标文件被占用或暂时不可写。请关闭其他程序或标签页对此文件的操作后重试，或使用“另存为”。",
  SAVE_COMMIT_VERIFY_FAILED: "无法确认目标文件与本次保存的内容一致。请先“另存为”保留当前修改，再重新打开目标文件核对。",
  SAVE_RACE_DETECTED: "保存期间目标文件或内容发生变化。请先“另存为”保留当前修改，再打开目标文件核对。",
  SAVE_STALE_COMPLETION: "当前保存请求已过期，已有较新的保存记录。请检查最新修改的保存状态，必要时重新保存。",
  SAVE_COMMIT_UNCERTAIN: "保存结果尚未确认。请保留当前页面，先“另存为”备份，再重新打开目标文件核对。",
  STORAGE_FULL: "可用存储空间或浏览器存储配额不足。请释放空间，或“另存为”到有足够空间的位置。",
  TARGET_UNREADABLE: "目标文件无法读取。请关闭其他程序对此文件的操作，先“另存为”保留当前修改，再重新打开目标文件核对。",
} as const;

type SaveMessageKind = keyof typeof SAVE_MESSAGES;

function platformSaveKind(chain: readonly ErrorDetail[]): SaveMessageKind | null {
  // Prefer a concrete nested platform error over its generic filesystem wrapper.
  for (const detail of [...chain].reverse()) {
    switch (detail.name) {
      case "QuotaExceededError": return "STORAGE_FULL";
      case "SecurityError": return "SAVE_PERMISSION_REQUIRED";
      case "NotAllowedError": return "SAVE_PERMISSION_DENIED";
      case "NotFoundError": return "SAVE_TARGET_UNAVAILABLE";
      case "NotReadableError": return "TARGET_UNREADABLE";
      case "InvalidStateError":
      case "NoModificationAllowedError":
      case "AbortError": return "SAVE_TARGET_LOCKED";
    }
    switch (detail.code) {
      case "ENOSPC":
      case "EDQUOT": return "STORAGE_FULL";
      case "WRITE_PERMISSION_REQUIRED": return "SAVE_PERMISSION_REQUIRED";
      case "WRITE_PERMISSION_DENIED": return "SAVE_PERMISSION_DENIED";
      case "NAME_TAKEN": return "SAVE_TARGET_EXISTS";
      case "DIRECTORY_CHANGED":
      case "DIRECTORY_NOT_FOUND": return "SAVE_TARGET_UNAVAILABLE";
      case "UNSUPPORTED": return "SAVE_WRITE_UNSUPPORTED";
      case "FILE_READ_FAILED": return "TARGET_UNREADABLE";
    }
  }
  return null;
}

function detailMessage(detail: ErrorDetail | undefined): string | null {
  return typeof detail?.message === "string" && detail.message.trim() ? detail.message.trim() : null;
}

function saveMessage(error: ErrorDetail, code: string): string {
  const chain = errorChain(error);
  const known = Object.hasOwn(SAVE_MESSAGES, code) ? code as SaveMessageKind : null;
  const kind = known && known !== "SAVE_COMMIT_UNCERTAIN" && known !== "SAVE_TARGET_UNAVAILABLE"
    ? known
    : platformSaveKind(chain) ?? known ?? "SAVE_COMMIT_UNCERTAIN";
  let message: string = SAVE_MESSAGES[kind];
  if (kind === "SAVE_TARGET_EXISTS") {
    const collision = chain.find((detail) => detail.code === "NAME_TAKEN");
    const namedReason = detailMessage(collision);
    if (namedReason) message = `${namedReason} ${message}`;
  }
  if (error.stage === "post-verify") {
    if (kind === "SAVE_CANDIDATE_INVALID") {
      message = "回读的项目内容未通过校验。请先“另存为”保留当前修改，再重新打开目标文件核对。";
    } else if (kind === "SAVE_COMMIT_UNCERTAIN") {
      message = "请保留当前页面，先“另存为”备份，再重新打开目标文件核对。";
    }
    message = `文件写入步骤已完成，但回读确认失败，尚未确认保存。${message}`;
  } else if (error.stage === "reconcile") {
    message = `上次保存结果仍无法确认。${message}`;
  }
  if (kind === "SAVE_COMMIT_UNCERTAIN" || kind === "SAVE_CANDIDATE_INVALID"
    || kind === "SAVE_REVISION_INVALID" || kind === "SAVE_TARGET_UNAVAILABLE") {
    const causeDetail = [...chain.slice(1)].reverse().map(detailMessage).find((value) => value !== null);
    const detail = causeDetail ?? (known === null ? detailMessage(error) : null);
    if (detail) message += ` 详细原因：${detail}`;
  }
  return message;
}

// 中文：优先使用 ApiError 的 code/message，其余情况回退到异常自身信息。
export function messageFor(error: unknown): string {
  if (isAbortError(error)) return "操作已取消";
  const api = error as ApiError;
  if (typeof api?.code === "string" && api.code.startsWith("SAVE_")) return saveMessage(api, api.code);
  if (typeof api?.code === "string") return `${api.code}: ${api.message}`;
  return error instanceof Error ? error.message : "发生未知错误";
}
