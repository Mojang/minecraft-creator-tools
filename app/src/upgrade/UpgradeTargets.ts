// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * UpgradeTargets - which Minecraft versions content can be upgraded to.
 *
 * Targets are stable releases from MIN_UPGRADE_TARGET up to the latest stable release Creator Tools
 * knows. With the network, that's Database.getLatestVersionInfo on the main track. Without it (a dry
 * run, --offline, or --isolated), it's Database.fallbackMinecraftVersion, the version bundled with
 * Creator Tools, so a target newer than that is refused rather than trusted unchecked.
 *
 * A target is a release: the version a release's format versions and script module betas are published
 * for, such as 1.21.100. Release numbers are 1.21.0, then 1.21.20 to 1.21.130 in steps of 10; after that,
 * 1.26.0 and up in steps of 10 (from the public block and item format histories at wiki.bedrock.dev).
 * Anything else, such as 1.21.10 or 1.21.999, isn't a release and is refused. A hotfix number (1.21.101) is
 * refused with its release named, because hotfixes share their release's formats and Creator Tools can't
 * tell which hotfix numbers shipped. The latest version a lookup returns may be a hotfix (1.26.63.1); it
 * resolves to its release. Preview builds (four-part versions with a build
 * number above 19) are refused too, because preview behavior can still change before release.
 */

import Database from "../minecraft/Database";
import { MinecraftTrack } from "../app/ICreatorToolsData";
import { compareBedrockVersions } from "../knowledge/BedrockKnowledgeBuilder";

export const MIN_UPGRADE_TARGET = "1.21.0";

/** The last release of each minor version before the current one, and minors that had no releases. */
const LAST_RELEASE_OF_MINOR = new Map<number, number | undefined>([
  [21, 130],
  [22, undefined],
  [23, undefined],
  [24, undefined],
  [25, undefined],
]);

export interface IUpgradeTarget {
  /** Three-part release version, e.g. "1.26.60". */
  version: string;
  isLatest: boolean;
  /** The latest stable release Creator Tools knew, and where that came from. */
  latestStable: string;
  latestSource: LatestSource;
}

/**
 * - online: looked up from the network.
 * - fallback: the lookup was tried but failed, so it's the bundled version.
 * - bundled: the network wasn't used.
 */
export type LatestSource = "online" | "fallback" | "bundled";

export class UpgradeTargetError extends Error {}

export interface ILatestStableVersion {
  version: string;
  source: LatestSource;
}

/** The release a version belongs to: hotfixes (1.21.101) belong to their release (1.21.100). */
export function toRelease(version: string): string {
  const [major, minor, patch] = version.split(".").map((n) => parseInt(n, 10) || 0);
  return `${major}.${minor}.${patch < 10 ? 0 : patch - (patch % 10)}`;
}

/** Whether a release version (already passed through toRelease) is a Minecraft release up to `latest`. */
function isKnownRelease(release: string, latest: string): boolean {
  const [major, minor, patch] = release.split(".").map((n) => parseInt(n, 10));
  const [, latestMinor] = latest.split(".").map((n) => parseInt(n, 10));
  if (major !== 1 || compareBedrockVersions(release, latest) > 0) return false;
  if (minor === 21 && patch === 10) return false;
  if (minor < latestMinor && LAST_RELEASE_OF_MINOR.has(minor)) {
    const last = LAST_RELEASE_OF_MINOR.get(minor);
    return last !== undefined && patch <= last;
  }
  return true;
}

/**
 * Latest stable release. With the network it's looked up online (Database falls back to the bundled
 * version, with a warning, when the lookup fails); without it, it's the bundled version.
 */
export async function getLatestStableVersion(useNetwork: boolean): Promise<ILatestStableVersion> {
  const bundled = toRelease(Database.fallbackMinecraftVersion);
  if (useNetwork) {
    const latest = await Database.getLatestVersionInfo(MinecraftTrack.main);
    if (latest && !Database.latestVersionIsFallback) return { version: toRelease(latest), source: "online" };
    return { version: bundled, source: "fallback" };
  }
  return { version: bundled, source: "bundled" };
}

/**
 * Resolve a requested target ("latest", undefined, or a stable version such as "1.21.90") against the
 * latest stable release. Throws UpgradeTargetError with a message meant for creators when the target
 * isn't supported.
 */
export function resolveUpgradeTarget(requested: string | undefined, latest: ILatestStableVersion): IUpgradeTarget {
  const text = (requested ?? "latest").trim().toLowerCase();
  let version = latest.version;

  if (text !== "latest") {
    if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(text)) {
      throw new UpgradeTargetError(
        `"${requested}" isn't a version. Use a stable version like ${latest.version}, or "latest".`
      );
    }
    if (Database.getVersionIsPreview(text)) {
      throw new UpgradeTargetError(
        `${requested} is a preview build. Upgrade to a stable release instead; the latest is ${latest.version}.`
      );
    }
    version = toRelease(text);
    if (compareBedrockVersions(version, MIN_UPGRADE_TARGET) < 0) {
      throw new UpgradeTargetError(`Upgrades target ${MIN_UPGRADE_TARGET} or newer; ${requested} is older.`);
    }
    if (compareBedrockVersions(version, latest.version) > 0) {
      const why =
        latest.source === "bundled"
          ? ` Without the network (a dry run, --offline, or --isolated), Creator Tools only knows the version it ` +
            `was built with. Apply the upgrade with network access, or update Creator Tools.`
          : "";
      throw new UpgradeTargetError(
        `${requested} is newer than the latest stable release Creator Tools knows (${latest.version}).${why}`
      );
    }
    if (!isKnownRelease(version, latest.version)) {
      throw new UpgradeTargetError(
        `${requested} isn't a Minecraft release. Releases are 1.21.0, 1.21.20 to 1.21.130, and 1.26.0 onward, ` +
          `in steps of 10.`
      );
    }
    // Checked last, so the release it names is one this command accepts.
    if (text.split(".").length > 3) {
      throw new UpgradeTargetError(`${requested} is a build number. Use its release version, ${version}, or "latest".`);
    }
    if (version !== text.replace(/\.0+(\d)/g, ".$1")) {
      throw new UpgradeTargetError(
        `${requested} is a hotfix. Upgrade to its release, ${version}, which has the same formats.`
      );
    }
  }

  return {
    version,
    isLatest: compareBedrockVersions(version, latest.version) === 0,
    latestStable: latest.version,
    latestSource: latest.source,
  };
}
