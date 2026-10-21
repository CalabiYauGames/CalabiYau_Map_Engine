// 中文：把任意异常整理成可直接展示给用户的中文提示。
import type { ApiError } from "./contracts";

// 中文：判断是否为用户主动取消（AbortError）。
export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

// 中文：优先使用 ApiError 的 code/message，其余情况回退到异常自身信息。
export function messageFor(error: unknown): string {
  if (isAbortError(error)) return "操作已取消";
  const api = error as ApiError;
  if (typeof api?.code === "string") return `${api.code}: ${api.message}`;
  return error instanceof Error ? error.message : "发生未知错误";
}
