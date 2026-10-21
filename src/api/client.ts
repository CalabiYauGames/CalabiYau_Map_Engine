// 中文：统一的 HTTP 请求封装，非 2xx 响应会被转换成 ApiError。
import { ApiError, type ApiErrorPayload } from "./contracts";

// 中文：尽力读取错误响应体，读取失败时仍用状态码构造错误。
async function toApiError(response: Response): Promise<ApiError> {
  let payload: ApiErrorPayload | undefined;
  try {
    payload = (await response.json()) as ApiErrorPayload;
  } catch {
    // A proxy or browser failure can legitimately have no JSON body.
  }
  return new ApiError(response.status, payload);
}

// 中文：请求并解析 JSON；HTTP 失败时抛出 ApiError。
export async function requestJson<T>(
  url: string,
  init?: RequestInit,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(url, { ...init, signal });
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as T;
}

// 中文：取回原始响应，供二进制载荷按需读取。
export async function requestBuffer(url: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw await toApiError(response);
  return response;
}
