import { describe, expect, it } from "vitest";
import {
  buildVersionManifest,
  capabilitiesForRelease,
  CUGC_CONTAINER_VERSION,
  CUGC_SCHEMA_VERSION,
  requireReleaseFeature,
  UGCP_SCHEMA_VERSION,
  UnsupportedReleaseFeatureError,
  WORKSPACE_STORE_VERSION,
} from "../project/versionRegistry";

describe("independent version registry", () => {
  it("keeps package, container, schema, protocol and store axes explicit", () => {
    const manifest = buildVersionManifest("V0.0.3");
    expect(manifest).toMatchObject({
      productRelease: "V0.0.3",
      packageVersion: "0.1.0",
      cugc: {
        containerVersion: CUGC_CONTAINER_VERSION,
        schemaVersion: CUGC_SCHEMA_VERSION,
      },
      ugcp: { enabled: true, schemaVersion: UGCP_SCHEMA_VERSION },
      wasmProtocolVersion: 4,
      workspaceStoreVersion: WORKSPACE_STORE_VERSION,
      nativeProfile: { dataFileVersion: 7 },
    });
    expect(manifest.packageVersion).not.toBe(manifest.productRelease.replace(/^V/, ""));
    expect(CUGC_CONTAINER_VERSION).not.toBe(WORKSPACE_STORE_VERSION);
  });

  it("version-gates the V0.0.3 exchange feature", () => {
    expect(capabilitiesForRelease("V0.0.2").ugcpExchange).toBe(false);
    expect(capabilitiesForRelease("V0.0.3").ugcpExchange).toBe(true);
    expect(buildVersionManifest("V0.0.2").ugcp).toEqual({ enabled: false });
    expect(() => requireReleaseFeature("V0.0.2", "ugcpExchange"))
      .toThrow(UnsupportedReleaseFeatureError);
    expect(() => requireReleaseFeature("V0.0.3", "ugcpExchange")).not.toThrow();
  });
});
