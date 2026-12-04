// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Script modules area: move a behavior pack's @minecraft/* module dependencies to newer versions for
 * the target, and keep the pack's package.json in step.
 *
 * Version choice uses the module's published versions (IUpgradeOptions.lookupModule, the npm registry).
 * Without a lookup, as in a dry run or offline, every module is left unchanged for review.
 * - Beta: the newest `X-beta.E-stable` published for the target's release (E belongs to the same release
 *   as the target; see toRelease); the manifest gets `X-beta`. A beta only loads on the release it was
 *   built for, so without one for the target the module is left as it is. Beta APIs can change between
 *   versions, so a move is `versionRaised` with a playtest item. A beta never moves to an older version,
 *   and never across a major version (2.x betas removed 1.x APIs such as
 *   world.beforeEvents.worldInitialize); both are left for review.
 * - Stable: the newest plain x.y.z published no later than two days after the beta for the target's release
 *   (a release ships both together, and stable versions published earlier keep working). npm's `latest`
 *   tag isn't used, because the registry can publish for a release the version lookup doesn't know yet.
 *   Without a beta to date them by, the module is left for review. Stable versions only add APIs within a major
 *   version, so a newer minor keeps existing scripts working; it's still `versionRaised`, because players
 *   then need a Minecraft version that has it. A new major version can remove APIs, so it's left for review.
 * - The pre-1.0 `mojang-*` module names have no in-place upgrade (imports and APIs changed); left for review.
 *
 * package.json: each one belongs to the behavior packs at or below its folder that have no nearer
 * package.json. A dependency is updated only when every pack it belongs to that uses the module ends up
 * on the same version, and only to a newer version. Betas are pinned exactly, because a range can resolve
 * to a beta built for another release. package.json is strict JSON, and an edit replaces only that
 * property's string (findStringValue), so formatting and other sections, such as overrides, stay as they were. Shared package files whose packs disagree
 * get a finding, and package files with no pack are left alone.
 */

import UpgradeContext, { baseName, IPackInfo, parentPath } from "../UpgradeContext";
import { parseJsonWithComments } from "../../core/JsonUtilities";
import NpmModule from "../../devproject/NpmModule";
import { compareBedrockVersions } from "../../knowledge/BedrockKnowledgeBuilder";
import { toRelease } from "../UpgradeTargets";

const BETA_PATTERN = /^(\d+\.\d+\.\d+)-beta\.(\d+\.\d+\.\d+)-stable$/;
const MANIFEST_BETA_PATTERN = /^(\d+\.\d+\.\d+)-beta$/;
const PLAIN_PATTERN = /^\d+\.\d+\.\d+$/;
const NPM_VERSION_PATTERN = /^([\^~]?)(\d+\.\d+\.\d+)(?:-beta\.(\d+\.\d+\.\d+)-[a-z]+(?:\.\d+)?)?$/;
const STABLE_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export interface IModuleVersions {
  /** Manifest version for beta users, e.g. "2.1.0-beta". */
  beta?: string;
  /** Full npm version of that beta, e.g. "2.1.0-beta.1.21.0-stable". */
  betaNpm?: string;
  stable?: string;
}

/**
 * The module versions that match a target release, from a module's registry data: the beta published for
 * the target's release, and the newest stable version published with it (see the file header).
 */
export function pickModuleVersions(module: NpmModule, target: string): IModuleVersions {
  const versions = Object.keys(module.packument?.versions ?? {});
  const release = toRelease(target);
  let bestBeta: { x: string; e: string; npm: string } | undefined;
  for (const v of versions) {
    const m = BETA_PATTERN.exec(v);
    if (!m || compareBedrockVersions(m[2], target) > 0 || toRelease(m[2]) !== release) continue;
    if (
      !bestBeta ||
      compareBedrockVersions(m[2], bestBeta.e) > 0 ||
      (m[2] === bestBeta.e && compareBedrockVersions(m[1], bestBeta.x) > 0)
    ) {
      bestBeta = { x: m[1], e: m[2], npm: v };
    }
  }

  let stable: string | undefined;
  if (bestBeta) {
    const times = (module.packument as any)?.time ?? {};
    const cutoff = Date.parse(times[bestBeta.npm]) + STABLE_WINDOW_MS;
    for (const v of versions) {
      if (!PLAIN_PATTERN.test(v) || !(Date.parse(times[v]) <= cutoff)) continue;
      if (!stable || compareBedrockVersions(v, stable) > 0) stable = v;
    }
  }
  return { beta: bestBeta ? `${bestBeta.x}-beta` : undefined, betaNpm: bestBeta?.npm, stable };
}

function major(version: string) {
  return parseInt(version.split(".")[0]);
}

/** Compares npm versions this area writes: x.y.z, then a beta's engine version. Undefined when either isn't one. */
function compareNpmVersions(a: string, b: string): number | undefined {
  const ma = NPM_VERSION_PATTERN.exec(a);
  const mb = NPM_VERSION_PATTERN.exec(b);
  if (!ma || !mb) return undefined;
  const base = compareBedrockVersions(ma[2], mb[2]);
  if (base !== 0) return base;
  if (!!ma[3] !== !!mb[3]) return ma[3] ? -1 : 1;
  return ma[3] && mb[3] ? compareBedrockVersions(ma[3], mb[3]) : 0;
}

/**
 * The [start, end) offsets of the string value at `path` (object keys from the root) in strict JSON text,
 * or undefined. Only plain objects lead to it; values inside arrays never match. With duplicate keys it's
 * the last one, the value JSON.parse keeps.
 */
export function findStringValue(text: string, path: string[]): [number, number] | undefined {
  const frames: { isObject: boolean; key?: string; awaitingKey: boolean }[] = [];
  let found: [number, number] | undefined;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "{" || c === "[") {
      frames.push({ isObject: c === "{", awaitingKey: c === "{" });
    } else if (c === "}" || c === "]") {
      frames.pop();
    } else if (c === ",") {
      const top = frames[frames.length - 1];
      if (top?.isObject) {
        top.awaitingKey = true;
        top.key = undefined;
      }
    } else if (c === ":") {
      const top = frames[frames.length - 1];
      if (top) top.awaitingKey = false;
    } else if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      const end = i + 1;
      const top = frames[frames.length - 1];
      if (top?.isObject && top.awaitingKey) {
        top.key = JSON.parse(text.slice(start, end));
      } else if (
        frames.length === path.length &&
        frames.every((frame, depth) => frame.isObject && frame.key === path[depth])
      ) {
        found = [start, end];
      }
    }
    i++;
  }
  return found;
}

/** Module name -> the version in the pack's manifest after the upgrade, and the npm version when it moved. */
type PackModulePlan = Map<string, { manifestVersion: string; npmVersion?: string }>;

export async function upgradeScriptModules(ctx: UpgradeContext) {
  const { version: target } = ctx.options.target;
  const lookup = ctx.options.lookupModule;
  const plans = new Map<IPackInfo, PackModulePlan>();
  const modules = new Map<string, NpmModule | undefined>();

  for (const pack of ctx.packs) {
    if (pack.kind !== "behavior" || !Array.isArray(pack.manifest?.dependencies)) continue;
    const plan: PackModulePlan = new Map();
    plans.set(pack, plan);
    if (!pack.rewritable) {
      if (pack.manifest.dependencies.some((d: any) => typeof d?.module_name === "string")) {
        ctx.add({
          area: "scripts",
          kind: "manualReview",
          path: pack.manifestPath,
          location: "dependencies",
          message:
            "Script modules weren't checked: the manifest only reads as JSON after fixes, such as replacing a " +
            "raw tab inside a string, and those fixes can change text elsewhere in it.",
          suggestion: "Make the manifest valid JSON (comments are fine), then upgrade again.",
        });
      }
      // Its modules stay as they are, and a package.json it shares must still agree with them.
      for (const dep of pack.manifest.dependencies) {
        const name = dep?.module_name;
        if (typeof name === "string" && name.startsWith("@minecraft/") && typeof dep.version === "string") {
          plan.set(name, { manifestVersion: dep.version });
        }
      }
      continue;
    }
    for (let i = 0; i < pack.manifest.dependencies.length; i++) {
      const dep = pack.manifest.dependencies[i];
      const name = dep?.module_name;
      if (typeof name !== "string" || typeof dep.version !== "string") continue;
      const where = {
        area: "scripts" as const,
        path: pack.manifestPath,
        location: `dependencies/${i}`,
        before: `${name}@${dep.version}`,
      };

      if (name.startsWith("mojang-")) {
        ctx.add({
          ...where,
          kind: "manualReview",
          message: `${name} is a pre-1.0 module name with no direct upgrade: its replacement under @minecraft/ has different imports and APIs.`,
          suggestion:
            "Port the scripts to the @minecraft/ modules (for example mojang-minecraft to @minecraft/server), then upgrade again.",
        });
        continue;
      }
      if (!name.startsWith("@minecraft/")) continue;
      plan.set(name, { manifestVersion: dep.version });

      if (!lookup) {
        ctx.add({
          ...where,
          kind: "manualReview",
          message: `Left at ${dep.version}: script module versions are looked up online, and this run doesn't use the network (a dry run, --offline, or --isolated).`,
          suggestion:
            "Apply the upgrade with network access to move script modules; it writes a copy, never the input.",
        });
        continue;
      }
      if (!modules.has(name)) modules.set(name, await lookup(name));
      const module = modules.get(name);
      if (!module) {
        ctx.add({
          ...where,
          kind: "manualReview",
          message: `Left at ${dep.version}: couldn't load ${name}'s published versions, so no version can be checked against ${target}.`,
          suggestion: "Upgrade again with network access.",
        });
        continue;
      }
      const picked = pickModuleVersions(module, target);
      const current = dep.version;

      const currentBeta = MANIFEST_BETA_PATTERN.exec(current);
      if (currentBeta) {
        if (!picked.beta) {
          ctx.add({
            ...where,
            kind: "noEquivalent",
            message: `${name} has no beta published for Minecraft ${target}, and a beta only loads on the release it was built for.`,
            suggestion: "Move these scripts to the stable API, or pick a target with a published beta.",
          });
          continue;
        }
        const pickedX = picked.beta.replace(/-beta$/, "");
        const order = compareBedrockVersions(pickedX, currentBeta[1]);
        if (order === 0) {
          // The manifest already names this beta; package.json can still pin an older build of it.
          plan.set(name, { manifestVersion: current, npmVersion: picked.betaNpm });
          continue;
        }
        if (order < 0) {
          ctx.add({
            ...where,
            kind: "manualReview",
            after: `${name}@${picked.beta}`,
            message: `Left at ${current}, which is newer than the beta for ${target} (${picked.beta}). The upgrade never moves a module to an older version, and this beta was built for a newer Minecraft than the target.`,
            suggestion: "Upgrade to a target at least as new as the Minecraft version this beta was built for.",
          });
          continue;
        }
        if (major(pickedX) !== major(currentBeta[1])) {
          ctx.add({
            ...where,
            kind: "manualReview",
            after: `${name}@${picked.beta}`,
            message: `Left at ${current}. The beta for ${target} is ${picked.beta}, a new major version that removes or changes APIs the scripts may use.`,
            suggestion: `Read the ${name} ${major(pickedX)}.0.0 changes, update the scripts, then change the version by hand.`,
          });
          continue;
        }
        dep.version = picked.beta;
        pack.manifestChanged = true;
        pack.manifestEdited = true;
        plan.set(name, { manifestVersion: picked.beta, npmVersion: picked.betaNpm });
        ctx.requireClient(target);
        ctx.add({
          ...where,
          kind: "versionRaised",
          after: `${name}@${picked.beta}`,
          message: `Beta modules only load on the Minecraft version they were built for, so ${current} becomes ${picked.beta}. Beta APIs can change between versions.`,
          suggestion: "Check the module's changelog for renamed or removed beta APIs.",
        });
        ctx.checklist.add(
          `Run every script feature in "${pack.name}" with Beta APIs on, and watch the content log for script errors (${name} moved to ${picked.beta}).`
        );
        continue;
      }

      if (!PLAIN_PATTERN.test(current)) continue;
      if (!picked.stable) {
        ctx.add({
          ...where,
          kind: "manualReview",
          message: picked.beta
            ? `Left at ${current}: none of ${name}'s stable versions was published with its beta for Minecraft ${target}, so none can be tied to that release.`
            : `Left at ${current}: ${name} has no beta published for Minecraft ${target}, so none of its stable versions can be tied to that release.`,
          suggestion: `Check which ${name} version Minecraft ${target} supports, then set it by hand.`,
        });
        continue;
      }
      const stableOrder = compareBedrockVersions(picked.stable, current);
      if (stableOrder === 0) {
        // The manifest is already current; package.json can still name another version.
        plan.set(name, { manifestVersion: current, npmVersion: picked.stable });
        continue;
      }
      if (stableOrder < 0) {
        ctx.add({
          ...where,
          kind: "manualReview",
          after: `${name}@${picked.stable}`,
          message: `Left at ${current}, which is newer than the version published for Minecraft ${target} (${picked.stable}). The upgrade never lowers a version, so players need the Minecraft release ${current} was built for.`,
          suggestion: "Upgrade to a target at least as new as the Minecraft version this module version was built for.",
        });
        continue;
      }
      if (major(picked.stable) !== major(current)) {
        ctx.add({
          ...where,
          kind: "manualReview",
          after: `${name}@${picked.stable}`,
          message: `Left at ${current}, which keeps working. ${picked.stable} is a new major version that can remove or change APIs.`,
          suggestion: `Read the ${name} ${major(picked.stable)}.0.0 changes, update the scripts, then change the version by hand.`,
        });
        continue;
      }
      dep.version = picked.stable;
      pack.manifestChanged = true;
      pack.manifestEdited = true;
      plan.set(name, { manifestVersion: picked.stable, npmVersion: picked.stable });
      ctx.requireClient(target);
      ctx.add({
        ...where,
        kind: "versionRaised",
        after: `${name}@${picked.stable}`,
        message: `Stable ${name} versions only add APIs within a major version, so existing scripts keep working on ${picked.stable}. Players need a Minecraft version that has it.`,
      });
      ctx.checklist.add(`Run the scripts in "${pack.name}" and watch the content log for script errors.`);
    }
  }

  await updatePackageJsons(ctx, plans);
}

/** The folder of the package.json that `folder` belongs to: the nearest one at or above it. */
function owningPackageFolder(folder: string, packageFolders: string[]): string | undefined {
  let best: string | undefined;
  for (const f of packageFolders) {
    const contains = f === "" || folder === f || folder.startsWith(f + "/");
    if (contains && (best === undefined || f.length > best.length)) best = f;
  }
  return best;
}

/** The behavior packs a package.json at `folder` belongs to: at or below it, with no nearer package.json. */
function packsForPackageFolder(ctx: UpgradeContext, folder: string, packageFolders: string[]): IPackInfo[] {
  return ctx.packs.filter((p) => p.kind === "behavior" && owningPackageFolder(p.folder, packageFolders) === folder);
}

/**
 * The @minecraft/ modules named by manifests that didn't become packs (not UTF-8, for example), read
 * leniently. Those manifests stay as they are, so a package.json they share must still agree with them.
 */
async function modulesOfSkippedManifests(ctx: UpgradeContext) {
  const packManifests = new Set(ctx.packs.map((p) => p.manifestPath));
  const skipped: { path: string; folder: string; modules: Map<string, string> }[] = [];
  for (const path of ctx.files) {
    if (baseName(path).toLowerCase() !== "manifest.json" || packManifests.has(path)) continue;
    let manifest: any;
    try {
      manifest = parseJsonWithComments(new TextDecoder().decode(await ctx.source.readBytes(path)), true);
    } catch {
      continue;
    }
    const modules = new Map<string, string>();
    for (const dep of Array.isArray(manifest?.dependencies) ? manifest.dependencies : []) {
      const name = dep?.module_name;
      if (typeof name === "string" && name.startsWith("@minecraft/") && typeof dep.version === "string") {
        modules.set(name, dep.version);
      }
    }
    if (modules.size) skipped.push({ path, folder: parentPath(path), modules });
  }
  return skipped;
}

async function updatePackageJsons(ctx: UpgradeContext, plans: Map<IPackInfo, PackModulePlan>) {
  const packagePaths = ctx.files.filter((p) => baseName(p) === "package.json");
  const packageFolders = packagePaths.map(parentPath);
  const skipped = await modulesOfSkippedManifests(ctx);

  for (const path of packagePaths) {
    const folder = parentPath(path);
    const packs = packsForPackageFolder(ctx, folder, packageFolders);

    // Per module: the manifest versions of the packs that use it, their names, and the npm version if one moved.
    const uses = new Map<string, { versions: Set<string>; packNames: string[]; npmVersion?: string }>();
    for (const pack of packs) {
      for (const [name, result] of plans.get(pack) ?? []) {
        const use = uses.get(name) ?? { versions: new Set<string>(), packNames: [] };
        use.versions.add(result.manifestVersion);
        use.packNames.push(pack.name);
        use.npmVersion = use.npmVersion ?? result.npmVersion;
        uses.set(name, use);
      }
    }
    for (const manifest of skipped.filter((m) => owningPackageFolder(m.folder, packageFolders) === folder)) {
      for (const [name, version] of manifest.modules) {
        const use = uses.get(name) ?? { versions: new Set<string>(), packNames: [] };
        use.versions.add(version);
        use.packNames.push(manifest.path);
        uses.set(name, use);
      }
    }
    if (![...uses.values()].some((u) => u.npmVersion)) continue;

    let text: string;
    try {
      text = await ctx.readText(path);
    } catch {
      ctx.notes.push(
        `${path} isn't valid UTF-8, so its script module versions weren't updated. It's copied unchanged.`
      );
      continue;
    }
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!json || typeof json !== "object") {
      ctx.notes.push(`${path} isn't valid JSON, so its script module versions weren't updated. It's copied unchanged.`);
      continue;
    }

    let updated = text;
    let changed = false;
    for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
      const deps = json[section];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, use] of uses) {
        const existing = deps[name];
        if (typeof existing !== "string" || !use.npmVersion) continue;
        const location = `${section}/${name}`;
        if (use.versions.size > 1) {
          ctx.add({
            area: "scripts",
            kind: "manualReview",
            path,
            location,
            before: existing,
            message: `Left at ${existing}: the packs that share this package.json (${use.packNames.join(", ")}) now use different ${name} versions (${[...use.versions].join(", ")}).`,
            suggestion: "Give each pack its own package.json, or set this dependency to the version you build against.",
          });
          continue;
        }
        const isBeta = BETA_PATTERN.test(use.npmVersion);
        const prefix = !isBeta && /^[\^~]/.test(existing) ? existing[0] : "";
        const next = prefix + use.npmVersion;
        const order = compareNpmVersions(next, existing);
        // The same beta build in a range (^ or ~) is still pinned exactly.
        const pinsRange = isBeta && order === 0 && next !== existing;
        // A spec that can't be compared (such as latest) or is newer than the manifest's version is kept,
        // because versions never go down, but the scripts may then build against a different API.
        if (order === undefined || order < 0) {
          const what = isBeta ? "beta" : "version";
          ctx.add({
            area: "scripts",
            kind: "manualReview",
            path,
            location,
            before: existing,
            after: next,
            message:
              order === undefined
                ? `Left at ${existing}, which can resolve to a different ${what} than the manifest now uses (${next}), so the scripts can build against a different API than the pack loads.`
                : `Left at ${existing}, which is newer than the ${what} the manifest now uses (${next}). The upgrade never lowers a version, but the scripts build against a different API than the pack loads.`,
            suggestion:
              order === undefined
                ? `Set ${name} to ${next} by hand.`
                : `Set ${name} to ${next} by hand, or upgrade to the Minecraft release ${existing} was built for.`,
          });
          continue;
        }
        if (order === 0 && !pinsRange) continue;
        const npmMajor = (spec: string) => major(NPM_VERSION_PATTERN.exec(spec)![2]);
        if (npmMajor(next) !== npmMajor(existing)) {
          ctx.add({
            area: "scripts",
            kind: "manualReview",
            path,
            location,
            before: existing,
            after: next,
            message: `Left at ${existing}, a different major version than the manifest now uses (${next}). A new major version can remove or change APIs the scripts use.`,
            suggestion: `Read the ${name} ${npmMajor(next)}.0.0 changes, update the scripts, then set ${name} to ${next} by hand.`,
          });
          continue;
        }
        const span = findStringValue(updated, [section, name]);
        if (!span) continue;
        updated = updated.slice(0, span[0]) + JSON.stringify(next) + updated.slice(span[1]);
        ctx.add({
          area: "scripts",
          kind: "equivalent",
          path,
          location,
          before: existing,
          after: next,
          message: isBeta
            ? "Pinned the npm dependency to the beta the manifest now uses, so type checking uses the same API. Betas are pinned exactly, because a range can pick a beta built for another release."
            : "Matched the npm dependency to the manifest's module version, so type checking uses the same API.",
        });
        changed = true;
      }
    }
    if (changed) {
      ctx.writeText(path, updated);
      ctx.checklist.add(`Run npm install in ${folder || "the content root"} and rebuild the scripts.`);
    }
  }
}
