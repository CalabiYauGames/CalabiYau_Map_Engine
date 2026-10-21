// 中文：UGCP 预制件交换格式的公共导出入口（编解码、归档、导入与预览）。
export {
  canonicalUgcpBytes,
  decodeUgcp,
  decodeUgcpStandalone,
  encodeUgcp,
  MAX_UGCP_PREVIEW_DIMENSION,
  MAX_UGCP_PREVIEW_PIXELS,
  normalizeUgcpDependencies,
  normalizeUgcpTemplate,
} from "./ugcpCodec";
export {
  applyUgcpImportPlan,
  deterministicUgcpImportName,
  EMPTY_UGCP_IMPORT_STATE,
  importUgcp,
  planUgcpImport,
} from "./ugcpImport";
export {
  inspectUgcpArchive,
  MAX_UGCP_ARCHIVE_ENTRIES,
  MAX_UGCP_COMPRESSED_BYTES,
  MAX_UGCP_COMPRESSION_RATIO,
  MAX_UGCP_ENTRY_BYTES,
  MAX_UGCP_EXPANDED_BYTES,
} from "./ugcpArchive";
export * from "./projectUgcp";
export * from "./ugcpPreview";
export * from "./ugcpTypes";
