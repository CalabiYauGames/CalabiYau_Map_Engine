import { ApiError, type ApiErrorPayload } from "./contracts";

async function toApiError(response: Response): Promise<ApiError> {
  let payload: ApiErrorPayload | undefined;
  try {
    payload = (await response.json()) as ApiErrorPayload;
  } catch {
    // A proxy or browser failure can legitimately have no JSON body.
  }
  return new ApiError(response.status, payload);
}

export async function requestJson<T>(
  url: string,
  init?: RequestInit,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(url, { ...init, signal });
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as T;
}

export async function requestBuffer(url: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw await toApiError(response);
  return response;
}
