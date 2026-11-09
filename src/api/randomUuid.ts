// 中文：随机 UUID v4，非安全上下文（局域网 HTTP）下也可用。

/**
 * Return a random RFC 4122 version-4 UUID in every browser context.
 *
 * `crypto.randomUUID` is restricted to secure contexts, so a LAN page such as
 * `http://192.168.x.x` has `crypto` but no `randomUUID` -- calling it there
 * threw during the first commit and unmounted the whole app (a grey page on
 * phones). `crypto.getRandomValues` has no such restriction and draws from the
 * same CSPRNG, so the fallback yields ids indistinguishable from native ones.
 */
// 中文：优先使用原生 randomUUID；缺失时用 getRandomValues 按 RFC 4122 拼出同格式的 v4。
export function randomUuid(): string {
  const native = globalThis.crypto?.randomUUID;
  if (typeof native === "function") return native.call(globalThis.crypto);
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
