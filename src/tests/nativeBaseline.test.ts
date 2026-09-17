import { describe, expect, it } from "vitest";
import { sha256Hex } from "../api/sha256";
import { GAME_MODE_OPTIONS } from "../tools/mapSettings";
import {
  createNativeBaseline,
  NativeBaselineError,
  NATIVE_V6_COMPAT_PROFILE,
  NATIVE_V7_DEFAULT_PROFILE,
  OpaqueNativeBaseline,
  nativeProfileForDataFileVersion,
  SUPPORTED_NATIVE_PROFILES,
  validateNativeBaseline,
  validateNativeBaselineApplicability,
  validateNativeBaselineSupport,
  validateNativeBaselineValidity,
  type NativeBaselineDescriptor,
} from "../project/nativeBaseline";

const nativeBytes = Uint8Array.from([7, 13, 0, 1, 2, 3]);

function parser(bytes: Uint8Array) {
  if (bytes[0] !== 7) throw new Error("broken native fixture");
  return {
    dataFileVersion: bytes[0],
    gameMode: bytes[1],
    actorCount: bytes[2],
    parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
  };
}

async function descriptorFor(bytes = nativeBytes): Promise<NativeBaselineDescriptor> {
  return {
    source: "generated",
    profileId: NATIVE_V7_DEFAULT_PROFILE.profileId,
    profileRevision: NATIVE_V7_DEFAULT_PROFILE.profileRevision,
    gameBuildId: NATIVE_V7_DEFAULT_PROFILE.gameBuildId,
    dataFileVersion: 7,
    baseGameMode: 13,
    path: "native/base.data",
    byteLength: bytes.byteLength,
    sha256: await sha256Hex(Uint8Array.from(bytes).buffer),
    writerBuildId: NATIVE_V7_DEFAULT_PROFILE.writerBuildId,
    parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
  };
}

async function expectCode(action: () => unknown | Promise<unknown>, code: string): Promise<void> {
  try {
    await action();
    throw new Error("expected action to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(NativeBaselineError);
    expect((error as NativeBaselineError).code).toBe(code);
  }
}

describe("opaque NativeBaseline", () => {
  it("copies builder input and every byte read while completing Valid/Supported/Applicable", async () => {
    const builderOwned = Uint8Array.from(nativeBytes);
    const baseline = await createNativeBaseline({
      source: "generated",
      gameMode: 13,
      builder: () => builderOwned,
      parser,
    });
    builderOwned.fill(99);
    const first = baseline.copyBytes();
    first.fill(88);
    expect([...baseline.copyBytes()]).toEqual([...nativeBytes]);
    await expect(validateNativeBaseline(baseline, {
      parser,
      projectSettings: { gameMode: 13, mapName: "overlay only" },
    })).resolves.toMatchObject({ dataFileVersion: 7, gameMode: 13, actorCount: 0 });
  });

  it("detects descriptor length, digest and parser-fact mismatches with stable codes", async () => {
    const good = await descriptorFor();
    await expectCode(
      () => validateNativeBaselineValidity(
        new OpaqueNativeBaseline({ ...good, byteLength: good.byteLength + 1 }, nativeBytes),
        { parser },
      ),
      "NATIVE_BASELINE_LENGTH_MISMATCH",
    );
    await expectCode(
      () => validateNativeBaselineValidity(
        new OpaqueNativeBaseline({ ...good, sha256: "0".repeat(64) }, nativeBytes),
        { parser },
      ),
      "NATIVE_BASELINE_DIGEST_MISMATCH",
    );
    await expectCode(
      () => validateNativeBaselineValidity(
        new OpaqueNativeBaseline(good, nativeBytes),
        { parser: () => ({ dataFileVersion: 6, gameMode: 13 }) },
      ),
      "NATIVE_BASELINE_FACT_MISMATCH",
    );
  });

  it("strictly validates optional descriptor facts when present", async () => {
    const good = await descriptorFor();
    const complete = new OpaqueNativeBaseline({
      ...good,
      baseMapSize: 128,
      sourceActorCount: 0,
      sourceAnchorDigest: "a".repeat(64),
    }, nativeBytes);
    expect(complete.descriptor).toMatchObject({
      baseMapSize: 128,
      sourceActorCount: 0,
      sourceAnchorDigest: "a".repeat(64),
    });
    await expect(validateNativeBaselineValidity(complete, {
      parser: () => ({
        dataFileVersion: 7,
        gameMode: 13,
        mapSize: 128,
        actorCount: 0,
        sourceAnchorDigest: "a".repeat(64),
      }),
    })).resolves.toMatchObject({ mapSize: 128, actorCount: 0 });
    await expectCode(
      () => validateNativeBaselineValidity(complete, {
        parser: () => ({ dataFileVersion: 7, gameMode: 13, mapSize: 64, actorCount: 0 }),
      }),
      "NATIVE_BASELINE_FACT_MISMATCH",
    );

    for (const descriptor of [
      { ...good, baseMapSize: -1 },
      { ...good, sourceActorCount: 1.5 },
      { ...good, sourceAnchorDigest: "not-a-sha256" },
    ]) {
      await expectCode(
        () => new OpaqueNativeBaseline(descriptor, nativeBytes),
        "NATIVE_BASELINE_DESCRIPTOR_INVALID",
      );
    }
  });

  it("separates profile support from project-settings applicability", async () => {
    const good = await descriptorFor();
    expect(validateNativeBaselineSupport(good)).toEqual(NATIVE_V7_DEFAULT_PROFILE);
    await expectCode(
      () => validateNativeBaselineSupport({ ...good, profileRevision: 2 }),
      "NATIVE_PROFILE_REVISION_UNSUPPORTED",
    );
    await expectCode(
      () => validateNativeBaselineSupport({ ...good, dataFileVersion: 6 }),
      "NATIVE_FILE_VERSION_UNSUPPORTED",
    );
    const baseline = new OpaqueNativeBaseline(good, nativeBytes);
    await expectCode(
      () => validateNativeBaselineApplicability(baseline, { gameMode: 255 }),
      "NATIVE_GAME_MODE_UNSUPPORTED",
    );
    await expectCode(
      () => validateNativeBaselineApplicability(baseline, { dataFileVersion: 6 }),
      "NATIVE_BASELINE_IMMUTABLE",
    );
    expect([...baseline.copyBytes()]).toEqual([...nativeBytes]);
  });

  it.each(SUPPORTED_NATIVE_PROFILES)(
    "accepts every existing map-settings mode with $profileId before the first save",
    async (profile) => {
      const good = await descriptorFor();
      expect([...profile.supportedGameModes].sort((a, b) => a - b))
        .toEqual(GAME_MODE_OPTIONS.map(({ value }) => value).sort((a, b) => a - b));
      for (const { value: gameMode } of GAME_MODE_OPTIONS) {
        const bytes = Uint8Array.of(profile.dataFileVersion, gameMode, 0);
        const descriptor: NativeBaselineDescriptor = {
          ...good,
          source: "imported",
          profileId: profile.profileId,
          profileRevision: profile.profileRevision,
          gameBuildId: profile.gameBuildId,
          dataFileVersion: profile.dataFileVersion,
          baseGameMode: gameMode,
          byteLength: bytes.byteLength,
          sha256: await sha256Hex(bytes.buffer),
        };
        const baseline = new OpaqueNativeBaseline(descriptor, bytes);
        await expect(validateNativeBaseline(baseline, {
          parser: (source) => ({
            dataFileVersion: source[0],
            gameMode: source[1],
            actorCount: source[2],
            parserBuildId: profile.parserBuildId,
          }),
          projectSettings: { gameMode },
        })).resolves.toMatchObject({ dataFileVersion: profile.dataFileVersion, gameMode });
        expect(baseline.copyBytes()).toEqual(bytes);
        expect(() => validateNativeBaselineSupport({ ...descriptor, baseGameMode: 255 }))
          .toThrow(/Native game mode 255 is unsupported/);
      }
    },
  );

  it("keeps imported V6 baselines write-capable through the explicit compatibility profile", async () => {
    const good = await descriptorFor();
    const v6 = {
      ...good,
      profileId: NATIVE_V6_COMPAT_PROFILE.profileId,
      profileRevision: NATIVE_V6_COMPAT_PROFILE.profileRevision,
      gameBuildId: NATIVE_V6_COMPAT_PROFILE.gameBuildId,
      dataFileVersion: 6,
      writerBuildId: NATIVE_V6_COMPAT_PROFILE.writerBuildId,
      parserBuildId: NATIVE_V6_COMPAT_PROFILE.parserBuildId,
    };
    expect(nativeProfileForDataFileVersion(6)).toEqual(NATIVE_V6_COMPAT_PROFILE);
    expect(nativeProfileForDataFileVersion(7)).toEqual(NATIVE_V7_DEFAULT_PROFILE);
    expect(nativeProfileForDataFileVersion(5)).toBeNull();
    expect(validateNativeBaselineSupport(v6)).toEqual(NATIVE_V6_COMPAT_PROFILE);
  });

  it("rejects a non-empty generated baseline before publishing it", async () => {
    const nonEmpty = Uint8Array.from([7, 13, 2]);
    await expectCode(
      () => createNativeBaseline({
        source: "generated",
        gameMode: 13,
        builder: () => nonEmpty,
        parser,
      }),
      "NATIVE_BASELINE_NOT_EMPTY",
    );
  });
});
