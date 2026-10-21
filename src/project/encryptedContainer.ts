// 中文：CUGC/UGCP 外层 .data 加密容器封装，兼容旧明文 ZIP。
import {
  openArchiveEnvelope,
  sealArchiveEnvelope,
  type ArchiveEnvelopeKind,
} from "../data/ugc/archiveEnvelope";

const INNER_HEADER_BYTES = 16;
const DATA_HEADER_BYTES = 1 + 4 + 20;
const AES_BLOCK_BYTES = 16;
const ZIP_LOCAL_PREFIX = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);

export const MAX_ENCRYPTED_CONTAINER_OVERHEAD = DATA_HEADER_BYTES + INNER_HEADER_BYTES + AES_BLOCK_BYTES - 1;

export type EncryptedContainerErrorCode =
  | "ENCRYPTED_CONTAINER_INVALID"
  | "ENCRYPTED_CONTAINER_INTEGRITY"
  | "ENCRYPTED_CONTAINER_KIND_MISMATCH";

export class EncryptedContainerError extends Error {
  constructor(
    readonly code: EncryptedContainerErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "EncryptedContainerError";
  }
}

export interface OpenedEncryptedContainer {
  readonly archive: Uint8Array<ArrayBuffer>;
  readonly encrypted: boolean;
}

function copiedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes);
}

export function isLegacyPlainArchive(bytes: Uint8Array): boolean {
  return bytes.byteLength >= ZIP_LOCAL_PREFIX.byteLength
    && ZIP_LOCAL_PREFIX.every((byte, index) => bytes[index] === byte);
}

/** Exact encrypted file size for an archive of `archiveBytes` bytes. */
export function encryptedContainerByteLength(archiveBytes: number): number {
  if (!Number.isSafeInteger(archiveBytes) || archiveBytes < 0 || archiveBytes > 0xffff_ffff) {
    throw new RangeError("Encrypted container archive length is outside uint32.");
  }
  const plaintextBytes = INNER_HEADER_BYTES + archiveBytes;
  return DATA_HEADER_BYTES + Math.ceil(plaintextBytes / AES_BLOCK_BYTES) * AES_BLOCK_BYTES;
}

// 中文：新文件一律走加密封装；明文 ZIP 仅在迁移旧文件时出现。
/** New files always take this branch; the worker keeps `.data` crypto inside WASM. */
export async function sealEncryptedContainer(
  kind: ArchiveEnvelopeKind,
  archive: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isLegacyPlainArchive(archive)) {
    throw new EncryptedContainerError("ENCRYPTED_CONTAINER_INVALID", `${kind.toUpperCase()} payload is not a ZIP archive.`);
  }
  try {
    return await sealArchiveEnvelope(kind, archive);
  } catch (error) {
    throw new EncryptedContainerError(
      "ENCRYPTED_CONTAINER_INVALID",
      `${kind.toUpperCase()} outer .data envelope could not be created.`,
      error,
    );
  }
}

// 中文：解密并校验外层信封，返回内部 ZIP 字节。
/** Plain ZIP input is accepted only to migrate existing CUGC/UGCP files. */
export async function openEncryptedContainer(
  kind: ArchiveEnvelopeKind,
  input: Uint8Array,
): Promise<OpenedEncryptedContainer> {
  if (isLegacyPlainArchive(input)) {
    return Object.freeze({ archive: copiedBytes(input), encrypted: false });
  }
  let archive: Uint8Array<ArrayBuffer>;
  try {
    archive = await openArchiveEnvelope(kind, input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = /integrity|完整性/i.test(message)
      ? "ENCRYPTED_CONTAINER_INTEGRITY"
      : /kind|类型|format marker/i.test(message)
        ? "ENCRYPTED_CONTAINER_KIND_MISMATCH"
        : "ENCRYPTED_CONTAINER_INVALID";
    throw new EncryptedContainerError(code, `${kind.toUpperCase()} outer .data envelope is invalid.`, error);
  }
  if (!isLegacyPlainArchive(archive)) {
    throw new EncryptedContainerError(
      "ENCRYPTED_CONTAINER_INVALID",
      `${kind.toUpperCase()} decrypted payload is not a ZIP archive.`,
    );
  }
  return Object.freeze({ archive: copiedBytes(archive), encrypted: true });
}

