import type { ApiError } from "./contracts";

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export function messageFor(error: unknown): string {
  if (isAbortError(error)) return "操作已取消";
  const api = error as ApiError;
  if (typeof api?.code === "string") return `${api.code}: ${api.message}`;
  return error instanceof Error ? error.message : "发生未知错误";
}
