/**
 * Build and protect the UGC core.
 *
 * Pipeline: Cargo compiles a release `wasm32-unknown-unknown` cdylib, this
 * script removes every custom section, reduces the public ABI to `m/a/f/r`,
 * rejects host imports and source-bearing artifacts, then AES-256-GCM encrypts
 * the binary into `src/generated/ugc.pack`. The browser never ships a naked
 * `.wasm` file; the compiler worker decrypts and instantiates it in memory.
 *
 * This is deterrence, not DRM: client-side code must eventually hold its key.
 * 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
 */

import { spawnSync } from "node:child_process";
import { randomBytes, webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const manifestPath = resolve(root, "wasm/ugc-core/Cargo.toml");
const lockPath = resolve(root, "wasm/ugc-core/Cargo.lock");
const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(root, process.env.CARGO_TARGET_DIR)
  : resolve(root, "wasm/ugc-core/target");
const wasmPath = resolve(targetDir, "wasm32-unknown-unknown/release/ugc_core.wasm");
const generatedDir = resolve(root, "src/generated");
const packPath = resolve(generatedDir, "ugc.pack");
const keyModulePath = resolve(generatedDir, "packKey.ts");
const EXPECTED_EXPORTS = new Map([
  ["a", "function"],
  ["f", "function"],
  ["m", "memory"],
  ["r", "function"],
]);
const EXPORT_KINDS = new Map([
  ["a", 0], // function
  ["f", 0], // function
  ["m", 2], // memory
  ["r", 0], // function
]);

function runCargo() {
  const args = [
    "build",
    "--manifest-path", manifestPath,
    "--target", "wasm32-unknown-unknown",
    "--release",
  ];
  if (existsSync(lockPath)) args.push("--locked");
  const remap = `--remap-path-prefix=${root}=.`;
  const inheritedFlags = process.env.RUSTFLAGS?.trim();
  const result = spawnSync("cargo", args, {
    cwd: root,
    env: {
      ...process.env,
      CARGO_INCREMENTAL: "0",
      RUSTFLAGS: inheritedFlags ? `${inheritedFlags} ${remap}` : remap,
    },
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cargo exited with status ${result.status ?? "unknown"}`);
  if (!existsSync(wasmPath)) throw new Error(`cargo did not produce ${wasmPath}`);
}

function readU32(bytes, start) {
  let value = 0;
  let shift = 0;
  let offset = start;
  while (offset < bytes.length && shift < 35) {
    const byte = bytes[offset];
    value |= (byte & 0x7f) << shift;
    offset += 1;
    if ((byte & 0x80) === 0) return { value: value >>> 0, offset };
    shift += 7;
  }
  throw new Error(`invalid unsigned LEB128 at byte ${start}`);
}

function u32(value) {
  const encoded = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining) byte |= 0x80;
    encoded.push(byte);
  } while (remaining);
  return Uint8Array.from(encoded);
}

function bytesOf(...parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function section(id, payload) {
  return bytesOf(Uint8Array.of(id), u32(payload.length), payload);
}

function skipLeb128(bytes, start, maximumBytes, label) {
  let offset = start;
  for (let count = 0; count < maximumBytes && offset < bytes.length; count += 1) {
    const byte = bytes[offset++];
    if ((byte & 0x80) === 0) return offset;
  }
  throw new Error(`invalid ${label} LEB128 at byte ${start}`);
}

function skipConstExpression(bytes, start) {
  let offset = start;
  while (offset < bytes.length) {
    const opcode = bytes[offset++];
    if (opcode === 0x0b) return offset; // end
    if (opcode === 0x41) offset = skipLeb128(bytes, offset, 5, "i32.const");
    else if (opcode === 0x42) offset = skipLeb128(bytes, offset, 10, "i64.const");
    else if (opcode === 0x43) offset += 4;
    else if (opcode === 0x44) offset += 8;
    else if (opcode === 0x23 || opcode === 0xd2) offset = readU32(bytes, offset).offset;
    else if (opcode === 0xd0) offset = skipLeb128(bytes, offset, 5, "ref.null");
    else throw new Error(`unsupported opcode 0x${opcode.toString(16)} in data offset expression`);
    if (offset > bytes.length) throw new Error("truncated data offset expression");
  }
  throw new Error("unterminated data offset expression");
}

function rustSourcePathRuns(bytes, start = 0, end = bytes.length) {
  const runs = [];
  let offset = start;
  while (offset < end) {
    if (bytes[offset] < 0x20 || bytes[offset] > 0x7e) {
      offset += 1;
      continue;
    }
    const runStart = offset;
    while (offset < end && bytes[offset] >= 0x20 && bytes[offset] <= 0x7e) offset += 1;
    const value = Buffer.from(bytes.subarray(runStart, offset)).toString("ascii");
    if ((value.includes("/") || value.includes("\\")) && /\.rs(?:$|[^a-z0-9_])/i.test(value)) {
      runs.push({ start: runStart, end: offset, value });
    }
  }
  return runs;
}

/** Scrub panic-location paths only inside initialized data-segment byte vectors. */
function scrubDataSection(payload) {
  const output = payload.slice();
  const count = readU32(output, 0);
  let offset = count.offset;
  let scrubbed = 0;
  for (let index = 0; index < count.value; index += 1) {
    const flags = readU32(output, offset);
    offset = flags.offset;
    if (flags.value === 0) offset = skipConstExpression(output, offset);
    else if (flags.value === 2) {
      offset = readU32(output, offset).offset;
      offset = skipConstExpression(output, offset);
    } else if (flags.value !== 1) {
      throw new Error(`unsupported WASM data segment flags ${flags.value}`);
    }
    const size = readU32(output, offset);
    const dataStart = size.offset;
    const dataEnd = dataStart + size.value;
    if (dataEnd > output.length) throw new Error(`truncated WASM data segment ${index}`);
    for (const run of rustSourcePathRuns(output, dataStart, dataEnd)) {
      output.fill(0x5f, run.start, run.end); // `_`, preserving every encoded length and offset.
      scrubbed += 1;
    }
    offset = dataEnd;
  }
  if (offset !== output.length) throw new Error("unexpected trailing bytes in WASM data section");
  return { bytes: output, scrubbed };
}

function hardenExports(payload) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  const count = readU32(payload, 0);
  let offset = count.offset;
  const entries = [];
  for (let index = 0; index < count.value; index += 1) {
    const length = readU32(payload, offset);
    const nameEnd = length.offset + length.value;
    if (nameEnd + 1 > payload.length) throw new Error("truncated WASM export section");
    const sourceName = decoder.decode(payload.subarray(length.offset, nameEnd));
    const kind = payload[nameEnd];
    const itemIndex = readU32(payload, nameEnd + 1);
    offset = itemIndex.offset;

    // rustc/wasm-ld also exports bookkeeping globals such as `__data_end` and
    // `__heap_base`. Rebuild the section from an explicit ABI allowlist so
    // those globals, and any future compiler-added exports, cannot leak out.
    const name = kind === 2 && sourceName === "memory" ? "m" : sourceName;
    if (EXPORT_KINDS.get(name) !== kind) continue;
    if (entries.some((entry) => entry.name === name)) {
      throw new Error(`duplicate protected WASM export ${name}`);
    }
    const encodedName = encoder.encode(name);
    entries.push({
      name,
      bytes: bytesOf(u32(encodedName.length), encodedName, Uint8Array.of(kind), u32(itemIndex.value)),
    });
  }
  if (offset !== payload.length) throw new Error("unexpected trailing bytes in WASM export section");
  const missing = [...EXPORT_KINDS.keys()].filter((name) => !entries.some((entry) => entry.name === name));
  if (missing.length) throw new Error(`protected WASM is missing required exports: ${missing.join(", ")}`);
  return bytesOf(u32(entries.length), ...entries.map((entry) => entry.bytes));
}

/** Remove custom sections and normalize Rust's default `memory` export to `m`. */
function hardenWasm(input) {
  if (input.length < 8 || !input.subarray(0, 8).every((byte, index) => byte === [0, 97, 115, 109, 1, 0, 0, 0][index])) {
    throw new Error("cargo output is not a WebAssembly 1 module");
  }
  const output = [input.subarray(0, 8)];
  let offset = 8;
  let customSections = 0;
  let sourcePathsScrubbed = 0;
  while (offset < input.length) {
    const id = input[offset];
    const size = readU32(input, offset + 1);
    const end = size.offset + size.value;
    if (end > input.length) throw new Error(`truncated WASM section ${id}`);
    const payload = input.subarray(size.offset, end);
    if (id === 0) customSections += 1;
    else if (id === 7) output.push(section(id, hardenExports(payload)));
    else if (id === 11) {
      const hardened = scrubDataSection(payload);
      sourcePathsScrubbed += hardened.scrubbed;
      output.push(section(id, hardened.bytes));
    } else output.push(section(id, payload));
    offset = end;
  }
  return { bytes: bytesOf(...output), customSections, sourcePathsScrubbed };
}

function auditWasm(bytes) {
  const module = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  if (imports.length) {
    throw new Error(`WASM must not import host capabilities: ${imports.map(({ module: owner, name, kind }) => `${owner}.${name}:${kind}`).join(", ")}`);
  }

  const exports = WebAssembly.Module.exports(module);
  const actual = new Map(exports.map(({ name, kind }) => [name, kind]));
  const duplicate = exports.find(({ name }, index) => exports.findIndex((candidate) => candidate.name === name) !== index);
  if (duplicate || actual.size !== EXPECTED_EXPORTS.size
      || [...EXPECTED_EXPORTS].some(([name, kind]) => actual.get(name) !== kind)) {
    throw new Error(`unexpected WASM ABI; wanted a:function, f:function, m:memory, r:function; got ${exports.map(({ name, kind }) => `${name}:${kind}`).join(", ")}`);
  }

  // Custom sections are where rustc stores names, producers and source paths.
  // Parse the hardened binary independently and reject every custom section,
  // including names a future toolchain may introduce that this script does
  // not know in advance.
  let offset = 8;
  while (offset < bytes.length) {
    const id = bytes[offset];
    const size = readU32(bytes, offset + 1);
    const end = size.offset + size.value;
    if (end > bytes.length) throw new Error(`truncated hardened WASM section ${id}`);
    if (id === 0) throw new Error("custom section remains in hardened WASM");
    offset = end;
  }

  const sourcePathLeaks = rustSourcePathRuns(bytes);
  if (sourcePathLeaks.length) {
    throw new Error(`WASM contains Rust source paths after hardening: ${sourcePathLeaks.map(({ value }) => value).join(", ")}`);
  }

  const printable = Buffer.from(bytes).toString("latin1");
  const normalized = printable.replaceAll("\\", "/").toLowerCase();
  const sourcePaths = [
    root.replaceAll("\\", "/").toLowerCase(),
    "wasm/ugc-core/src/",
    "src/binary.rs",
    "src/crypto.rs",
    "src/lib.rs",
    "src/map.rs",
    "src/protocol.rs",
    "src/scene.rs",
    "src/writer.rs",
  ];
  const leakedPath = sourcePaths.find((path) => normalized.includes(path));
  if (leakedPath) {
    throw new Error(`WASM contains a source path after path remapping: ${leakedPath}`);
  }
}

/** The encrypted asset directory must never become a route to naked code. */
function auditGeneratedArtifacts(directory) {
  if (!existsSync(directory)) return;
  const forbidden = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/\.(?:wasm|map)$/i.test(entry.name)) forbidden.push(path);
    }
  };
  visit(directory);
  if (forbidden.length) {
    throw new Error(`generated protected assets contain naked WASM or source maps: ${forbidden.join(", ")}`);
  }
}

async function encrypt(bytes) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cryptoKey = await webcrypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, bytes));
  return { pack: bytesOf(iv, ciphertext), key };
}

/** Scatter the 32-byte key across four masked fragments with misleading names. */
function keyModule(key) {
  const masks = [0x5a, 0xa5, 0x3c, 0xc3];
  const chunks = [];
  for (let chunk = 0; chunk < 4; chunk += 1) {
    const bytes = [];
    for (let index = 0; index < 8; index += 1) {
      const absolute = chunk * 8 + index;
      bytes.push(key[absolute] ^ masks[chunk] ^ absolute);
    }
    chunks.push(bytes);
  }
  const names = ["TELEMETRY_SALT", "LOCALE_TABLE", "GRID_OFFSETS", "COLOR_RAMP"];
  return [
    "// AUTO-GENERATED by obfuscate/build-wasm.mjs. Do not edit or commit.",
    "/* eslint-disable */",
    ...names.map((name, index) => `const ${name} = [${chunks[index].join(",")}];`),
    "const M = [0x5a, 0xa5, 0x3c, 0xc3];",
    "const SRC = [TELEMETRY_SALT, LOCALE_TABLE, GRID_OFFSETS, COLOR_RAMP];",
    "export function assembleKey() {",
    "  const out = new Uint8Array(32);",
    "  for (let c = 0; c < 4; c += 1) {",
    "    for (let i = 0; i < 8; i += 1) {",
    "      out[c * 8 + i] = SRC[c][i] ^ M[c] ^ ((c * 8 + i) & 0xff);",
    "    }",
    "  }",
    "  return out;",
    "}",
    "",
  ].join("\n");
}

async function main() {
  runCargo();
  const original = new Uint8Array(readFileSync(wasmPath));
  const hardened = hardenWasm(original);
  auditWasm(hardened.bytes);
  const { pack, key } = await encrypt(hardened.bytes);
  mkdirSync(generatedDir, { recursive: true });
  writeFileSync(packPath, pack);
  writeFileSync(keyModulePath, keyModule(key));
  auditGeneratedArtifacts(generatedDir);
  console.log(
    `ugc.pack: ${pack.length} bytes (WASM ${original.length} -> ${hardened.bytes.length}; `
      + `removed ${hardened.customSections} custom sections; scrubbed ${hardened.sourcePathsScrubbed} source paths) -> ${packPath}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
