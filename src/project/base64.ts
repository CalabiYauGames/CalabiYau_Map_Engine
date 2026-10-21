// 中文：标准 Base64 字母表与线性时间的填充格式校验。
export const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function isAlphabetCode(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x2b
    || code === 0x2f;
}

// 中文：校验标准带填充的 Base64，禁用正则以避免回溯开销。
/** Validate standard padded base64 in linear time and constant stack space. */
export function isBase64Bytes(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  let contentLength = value.length;
  if (contentLength > 0 && value.charCodeAt(contentLength - 1) === 0x3d) {
    contentLength -= 1;
    if (contentLength > 0 && value.charCodeAt(contentLength - 1) === 0x3d) contentLength -= 1;
  }
  for (let index = 0; index < contentLength; index += 1) {
    if (!isAlphabetCode(value.charCodeAt(index))) return false;
  }
  for (let index = contentLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 0x3d) return false;
  }
  return true;
}
