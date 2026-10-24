// 中文：各版本轴（产品、容器、schema、原生档案）的集中声明。
import packageMetadata from "../../package.json";
import { WASM_PROTOCOL_VERSION } from "../data/ugc/wasmProtocol";

/** Product releases are labels, not serialization or protocol versions. */
export const SUPPORTED_PRODUCT_RELEASES = ["V0.0.2", "V0.0.3"] as const;
export type ProductRelease = (typeof SUPPORTED_PRODUCT_RELEASES)[number];
export const CURRENT_PRODUCT_RELEASE: ProductRelease = "V0.0.3";

/** Independently versioned persistence/protocol axes. */
export const CUGC_CONTAINER_VERSION = 1 as const;
export const CUGC_SCHEMA_VERSION = "2.0.0" as const;
export const LEGACY_CUGC_SCHEMA_VERSION = "1.0.0" as const;
export const UGCP_SCHEMA_VERSION = 2 as const;
export const WORKSPACE_STORE_VERSION = 3 as const;
export const NATIVE_PROFILE = Object.freeze({
  profileId: "native-v7-default",
  profileRevision: 1,
  dataFileVersion: 7,
  /** Existing map-settings modes covered by native read/write round-trip tests. */
  supportedGameModes: [2, 13, 15, 21, 23, 27, 36, 39] as readonly number[],
});

export interface ReleaseCapabilities {
  readonly cugc: true;
  readonly projectObjects: true;
  readonly projectPrefabs: true;
  readonly ugcpExchange: boolean;
}

const RELEASE_CAPABILITIES: Readonly<Record<ProductRelease, ReleaseCapabilities>> = Object.freeze({
  "V0.0.2": Object.freeze({
    cugc: true,
    projectObjects: true,
    projectPrefabs: true,
    ugcpExchange: false,
  }),
  "V0.0.3": Object.freeze({
    cugc: true,
    projectObjects: true,
    projectPrefabs: true,
    ugcpExchange: true,
  }),
});

export function capabilitiesForRelease(release: ProductRelease): ReleaseCapabilities {
  return RELEASE_CAPABILITIES[release];
}

export interface BuildVersionManifest {
  readonly productRelease: ProductRelease;
  readonly packageVersion: string;
  readonly cugc: {
    readonly containerVersion: typeof CUGC_CONTAINER_VERSION;
    readonly schemaVersion: typeof CUGC_SCHEMA_VERSION;
  };
  readonly ugcp: {
    readonly enabled: boolean;
    /** Absent for V0.0.2: that release must not allocate or accept an UGCP schema. */
    readonly schemaVersion?: typeof UGCP_SCHEMA_VERSION;
  };
  readonly wasmProtocolVersion: number;
  readonly workspaceStoreVersion: typeof WORKSPACE_STORE_VERSION;
  readonly nativeProfile: typeof NATIVE_PROFILE;
}

// 中文：各版本轴独立递增，产品标签变更不会静默改变文件格式。
/**
 * Stamp every version axis explicitly.  No value is derived from another axis,
 * which prevents a product-label change from silently changing a file format.
 */
export function buildVersionManifest(
  release: ProductRelease = CURRENT_PRODUCT_RELEASE,
): BuildVersionManifest {
  const capabilities = capabilitiesForRelease(release);
  return Object.freeze({
    productRelease: release,
    packageVersion: packageMetadata.version,
    cugc: Object.freeze({
      containerVersion: CUGC_CONTAINER_VERSION,
      schemaVersion: CUGC_SCHEMA_VERSION,
    }),
    ugcp: Object.freeze(capabilities.ugcpExchange
      ? { enabled: true, schemaVersion: UGCP_SCHEMA_VERSION }
      : { enabled: false }),
    wasmProtocolVersion: WASM_PROTOCOL_VERSION,
    workspaceStoreVersion: WORKSPACE_STORE_VERSION,
    nativeProfile: NATIVE_PROFILE,
  });
}

export class UnsupportedReleaseFeatureError extends Error {
  readonly code = "RELEASE_FEATURE_UNSUPPORTED";

  constructor(
    readonly release: ProductRelease,
    readonly feature: keyof ReleaseCapabilities,
  ) {
    super(`${release} does not support ${feature}`);
    this.name = "UnsupportedReleaseFeatureError";
  }
}

export function requireReleaseFeature(
  release: ProductRelease,
  feature: keyof ReleaseCapabilities,
): void {
  if (!capabilitiesForRelease(release)[feature]) {
    throw new UnsupportedReleaseFeatureError(release, feature);
  }
}
