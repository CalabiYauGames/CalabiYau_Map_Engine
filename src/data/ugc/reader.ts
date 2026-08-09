/**
 * Bounds-checked little-endian reader, mirroring `tools/ugc_map.BinaryReader`.
 *
 * Errors carry the byte offset and a label so a malformed map fails with the
 * same diagnostics the canonical Python parser produces.
 */

export class UgcMapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UgcMapError";
  }
}

const DECODER_UTF8 = new TextDecoder("utf-8", { fatal: true });
const DECODER_UTF16 = new TextDecoder("utf-16le", { fatal: true });

export class BinaryReader {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  private cursor = 0;

  constructor(data: Uint8Array, readonly name: string) {
    this.bytes = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  get size(): number {
    return this.bytes.length;
  }

  get offset(): number {
    return this.cursor;
  }

  get remaining(): number {
    return this.bytes.length - this.cursor;
  }

  private require(size: number, label: string): void {
    if (size < 0) throw new UgcMapError(`negative read size for ${label}: ${size}`);
    if (size > this.remaining) {
      throw new UgcMapError(
        `truncated ${this.name} at 0x${this.cursor.toString(16)} while reading ${label}: ` +
          `need ${size} bytes, have ${this.remaining}`,
      );
    }
  }

  readBytes(size: number, label: string): Uint8Array {
    this.require(size, label);
    const start = this.cursor;
    this.cursor += size;
    return this.bytes.subarray(start, start + size);
  }

  readRemaining(label = "remaining data"): Uint8Array {
    return this.readBytes(this.remaining, label);
  }

  skip(size: number, label: string): void {
    this.require(size, label);
    this.cursor += size;
  }

  readU8(label: string): number {
    this.require(1, label);
    return this.view.getUint8(this.cursor++);
  }

  readU16(label: string): number {
    this.require(2, label);
    const value = this.view.getUint16(this.cursor, true);
    this.cursor += 2;
    return value;
  }

  readU32(label: string): number {
    this.require(4, label);
    const value = this.view.getUint32(this.cursor, true);
    this.cursor += 4;
    return value;
  }

  readI32(label: string): number {
    this.require(4, label);
    const value = this.view.getInt32(this.cursor, true);
    this.cursor += 4;
    return value;
  }

  readU64(label: string): bigint {
    this.require(8, label);
    const value = this.view.getBigUint64(this.cursor, true);
    this.cursor += 8;
    return value;
  }

  readF32(label: string): number {
    this.require(4, label);
    const value = this.view.getFloat32(this.cursor, true);
    this.cursor += 4;
    return value;
  }

  readVec3(label: string): [number, number, number] {
    return [this.readF32(`${label}.x`), this.readF32(`${label}.y`), this.readF32(`${label}.z`)];
  }

  readCount(label: string, maximum: number, minimumItemSize = 0): number {
    const at = this.cursor;
    const count = this.readI32(label);
    if (count < 0) throw new UgcMapError(`negative ${label} ${count} at 0x${at.toString(16)} in ${this.name}`);
    if (count > maximum) {
      throw new UgcMapError(`${label} ${count} exceeds safety limit ${maximum} at 0x${at.toString(16)} in ${this.name}`);
    }
    if (minimumItemSize && count > Math.floor(this.remaining / minimumItemSize)) {
      throw new UgcMapError(
        `impossible ${label} ${count} at 0x${at.toString(16)} in ${this.name}: only ${this.remaining} bytes remain`,
      );
    }
    return count;
  }

  readFString(label: string, maxUnits = 1_000_000): string {
    const at = this.cursor;
    const serializedLength = this.readI32(`${label} length`);
    if (serializedLength === 0) return "";
    const unitCount = Math.abs(serializedLength);
    if (unitCount > maxUnits) {
      throw new UgcMapError(`${label} length ${serializedLength} exceeds safety limit ${maxUnits} at 0x${at.toString(16)} in ${this.name}`);
    }
    if (serializedLength > 0) {
      const raw = this.readBytes(unitCount, label);
      if (raw[raw.length - 1] !== 0) throw new UgcMapError(`unterminated ANSI ${label} at 0x${at.toString(16)} in ${this.name}`);
      try {
        return DECODER_UTF8.decode(raw.subarray(0, raw.length - 1));
      } catch {
        throw new UgcMapError(`invalid UTF-8 in ${label} at 0x${at.toString(16)} in ${this.name}`);
      }
    }
    const raw = this.readBytes(unitCount * 2, label);
    if (raw[raw.length - 1] !== 0 || raw[raw.length - 2] !== 0) {
      throw new UgcMapError(`unterminated UTF-16LE ${label} at 0x${at.toString(16)} in ${this.name}`);
    }
    try {
      return DECODER_UTF16.decode(raw.subarray(0, raw.length - 2));
    } catch {
      throw new UgcMapError(`invalid UTF-16LE in ${label} at 0x${at.toString(16)} in ${this.name}`);
    }
  }
}
