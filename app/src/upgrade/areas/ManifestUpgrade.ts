// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Manifests area, plus the pack version bookkeeping every area relies on.
 *
 * - upgradeManifests raises behavior and resource pack min_engine_version to the target, keeping the
 *   array or string form, and never lowers it. A raise is `versionRaised`: Minecraft versions some
 *   behavior by this setting, so the pack can act differently and needs a playtest. It's `blocked` when:
 *     - a behavior pack has commands (EngineVersionCommandGuard.ts), because min_engine_version also
 *       selects the command version they run at;
 *     - the pack's Molang uses query.block_property and the raise crosses 1.20.50, because Molang follows
 *       min_engine_version and stopped supporting block_property there.
 *   engineRaiseBlock holds the reasons that don't depend on commands. The functions area (FunctionUpgrade.ts)
 *   runs first and raises a behavior pack together with its commands when it can show they work the same and
 *   engineRaiseBlock finds nothing, using raiseEngineVersionTo, so this area then finds nothing to raise.
 * - A world template's base_game_version changes vanilla behavior (world generation, mob AI, redstone),
 *   so it's raised only when the caller opts in.
 * - A manifest that only parses leniently (for example with a raw tab inside a string) isn't rewritten,
 *   because the lenient fixes can also change text inside strings; its changes are left for review.
 * - finalizePacks runs after all areas. It raises header.version of every changed pack, cascading to packs
 *   that depend on it, world pack lists that reference it, and the world templates that hold either. It
 *   writes a manifest only when an area edited it or its version was raised. Bumps are keyed by uuid and
 *   old version, and every copy of a pack with that uuid and version gets the same new version (a project
 *   can hold a pack and a world with its own copy): the next patch version no pack with that uuid already
 *   uses, so references never become ambiguous. If any copy's manifest, a manifest that depends on it
 *   (including one that didn't become a pack), or a world pack list that refers to it can't be rewritten, no
 *   copy with that uuid and version is bumped, so references stay consistent, and the finding names that file. Each reference keeps its own form (array or
 *   string). A changed pack whose version can't be raised is reported for the creator to raise by hand.
 */

import UpgradeContext, { baseName, IPackInfo, versionArrayToString } from "../UpgradeContext";
import { parseJsonWithComments } from "../../core/JsonUtilities";
import { compareBedrockVersions } from "../../knowledge/BedrockKnowledgeBuilder";

const MOLANG_BLOCK_PROPERTY_REMOVED = "1.20.50";

function lowest(a: string | undefined, b: string) {
  return !a || compareBedrockVersions(b, a) < 0 ? b : a;
}

/** "x.y.z" for a version of three non-negative integers, as an array or string; otherwise undefined. */
function canonicalVersion(version: unknown): string | undefined {
  if (Array.isArray(version)) {
    return version.length === 3 && version.every((n) => Number.isInteger(n) && n >= 0) ? version.join(".") : undefined;
  }
  return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
}

/** A canonical "x.y.z" version in the same form (array or string) as `like`. */
function inFormOf(like: unknown, version: string): unknown {
  return typeof like === "string" ? version : version.split(".").map((n) => parseInt(n));
}

function nextPatch(version: string): string {
  const [major, minor, patch] = version.split(".").map((n) => parseInt(n));
  return `${major}.${minor}.${patch + 1}`;
}

export function withTargetVersion(existing: unknown, target: string): unknown {
  return typeof existing === "string" ? target : target.split(".").map((n) => parseInt(n));
}

function bumpKey(uuid: unknown, version: unknown): string | undefined {
  const v = versionArrayToString(version);
  return typeof uuid === "string" && v !== undefined ? `${uuid.toLowerCase()}@${v}` : undefined;
}

const NOT_REWRITABLE_MESSAGE =
  "The manifest only reads as JSON after fixes, such as replacing a raw tab inside a string, and those fixes can change " +
  "text elsewhere in it, so it wasn't changed.";
const NOT_REWRITABLE_SUGGESTION = "Make the manifest valid JSON (comments are fine), then upgrade again.";

function notRewritable(ctx: UpgradeContext, pack: IPackInfo, location: string, before: string | undefined) {
  ctx.add({
    area: "manifests",
    kind: "manualReview",
    path: pack.manifestPath,
    location,
    before,
    message: NOT_REWRITABLE_MESSAGE,
    suggestion: NOT_REWRITABLE_SUGGESTION,
  });
}

/** Why a pack's min_engine_version can't be raised, apart from its commands. */
export interface IEngineRaiseBlock {
  kind: "manualReview" | "blocked";
  /** The finding's message for header.min_engine_version. */
  message: string;
  suggestion: string;
}

/**
 * Why this pack's min_engine_version can't be raised from `current`, not counting commands, or undefined if it
 * can: a format 1 manifest, Molang that uses query.block_property when the raise crosses 1.20.50, or a manifest
 * that can't be rewritten safely.
 */
export async function engineRaiseBlock(
  ctx: UpgradeContext,
  pack: IPackInfo,
  current: string | undefined
): Promise<IEngineRaiseBlock | undefined> {
  const format = pack.manifest?.format_version;
  if (format === undefined || format === 1 || format === "1") {
    return {
      kind: "manualReview",
      message: `min_engine_version stays ${current ?? "unset"}: the manifest uses format_version 1, which predates min_engine_version.`,
      suggestion: "Move the manifest to format_version 2, then upgrade again.",
    };
  }

  // Molang follows the pack's min_engine_version, and stopped supporting block_property at 1.20.50.
  if (!current || compareBedrockVersions(current, MOLANG_BLOCK_PROPERTY_REMOVED) < 0) {
    const molangFile = await ctx.findBlockPropertyQueryFile(pack);
    if (molangFile) {
      return {
        kind: "blocked",
        message:
          `min_engine_version stays ${current ?? "unset"} because Molang in the pack uses query.block_property ` +
          `(for example in ${molangFile}). Molang follows min_engine_version, and from 1.20.50 it no longer ` +
          "supports block_property, so raising it would break those expressions.",
        suggestion:
          "Replace query.block_property with query.block_state (and has_block_property with has_block_state), playtest, then upgrade again.",
      };
    }
  }

  if (!pack.rewritable) {
    return { kind: "manualReview", message: NOT_REWRITABLE_MESSAGE, suggestion: NOT_REWRITABLE_SUGGESTION };
  }
  return undefined;
}

/** Sets min_engine_version to the target, in the form it had, and marks the manifest for writing. */
export function raiseEngineVersionTo(ctx: UpgradeContext, pack: IPackInfo, target: string) {
  const header = pack.manifest.header;
  header.min_engine_version = withTargetVersion(header.min_engine_version, target);
  pack.manifestChanged = true;
  pack.manifestEdited = true;
  ctx.requireClient(target);
}

export function detectPackVersions(ctx: UpgradeContext) {
  for (const pack of ctx.packs) {
    const header = pack.manifest?.header ?? {};
    if (pack.kind === "worldTemplate") {
      const base = versionArrayToString(header.base_game_version);
      if (base && base !== "*") ctx.detected.baseGameVersion = lowest(ctx.detected.baseGameVersion, base);
    } else {
      const engine = versionArrayToString(header.min_engine_version);
      if (engine) ctx.detected.minEngineVersion = lowest(ctx.detected.minEngineVersion, engine);
    }
  }
}

async function raiseEngineVersion(ctx: UpgradeContext, pack: IPackInfo) {
  const target = ctx.options.target.version;
  const header = pack.manifest?.header;
  if (!header || typeof header !== "object") return;
  const current = versionArrayToString(header.min_engine_version);
  if (current && compareBedrockVersions(current, target) >= 0) return;

  const where = { area: "manifests" as const, path: pack.manifestPath, location: "header.min_engine_version" };
  const block = await engineRaiseBlock(ctx, pack, current);
  if (block) {
    ctx.add({
      ...where,
      kind: block.kind,
      before: current,
      after: block.kind === "blocked" ? target : undefined,
      message: block.message,
      suggestion: block.suggestion,
    });
    return;
  }

  if (pack.kind === "behavior") {
    const commandFile = await ctx.findCommandFile(pack);
    if (commandFile) {
      const held = pack.commands === "held";
      ctx.add({
        ...where,
        kind: "blocked",
        before: current,
        after: target,
        message: held
          ? `min_engine_version stays ${current ?? "unset"} because some of the pack's commands can't be shown to ` +
            `work the same at ${target}; the functions findings say which. It also sets the command version those ` +
            `commands run at, so raising it without them could change what they do or stop them working.`
          : `min_engine_version stays ${current ?? "unset"} because the pack has commands (for example in ` +
            `${commandFile}). It also sets the command version those commands run at, so raising it can change ` +
            `what they do or stop them working.`,
        suggestion: held
          ? "Fix the commands marked for review, then upgrade again."
          : "Upgrade with the functions area too: it raises the version along with the commands when every " +
            "command works the same at the target.",
      });
      return;
    }
  }

  raiseEngineVersionTo(ctx, pack, target);
  ctx.add({
    ...where,
    kind: "versionRaised",
    before: current,
    after: target,
    message:
      `Raised min_engine_version from ${current ?? "unset"} to ${target}. Behavior that Minecraft versions by ` +
      `this setting now follows ${target}, and players need ${target} or later.`,
  });
  ctx.checklist.add(
    pack.kind === "behavior"
      ? `Playtest "${pack.name}": spawn its entities, use its items and blocks, and check the content log for errors.`
      : `Load "${pack.name}" and check its textures, models, sounds, and UI look and play the same.`
  );
}

function raiseBaseGameVersion(ctx: UpgradeContext, pack: IPackInfo) {
  const target = ctx.options.target.version;
  const header = pack.manifest?.header;
  if (!header || typeof header !== "object") return;
  const current = versionArrayToString(header.base_game_version);
  if (!current || current === "*" || compareBedrockVersions(current, target) >= 0) return;
  const where = { area: "manifests" as const, path: pack.manifestPath, location: "header.base_game_version" };
  if (!ctx.options.includeBaseGameVersion) {
    ctx.add({
      ...where,
      kind: "manualReview",
      before: current,
      message: `base_game_version stays ${current}. Raising it switches vanilla world generation, mobs, and redstone to ${target} behavior, which can change how the world plays.`,
      suggestion: "If you want current vanilla behavior, upgrade again with the base game version option and playtest.",
    });
    return;
  }
  if (!pack.rewritable) {
    notRewritable(ctx, pack, "header.base_game_version", current);
    return;
  }
  header.base_game_version = withTargetVersion(header.base_game_version, target);
  pack.manifestChanged = true;
  pack.manifestEdited = true;
  ctx.requireClient(target);
  ctx.add({
    ...where,
    kind: "versionRaised",
    before: current,
    after: target,
    message: `Raised base_game_version from ${current} to ${target}; vanilla behavior in this world now follows ${target}.`,
  });
  ctx.checklist.add("Explore the world template: check new terrain generation, mob behavior, and redstone builds.");
}

export async function upgradeManifests(ctx: UpgradeContext) {
  for (const pack of ctx.packs) {
    if (pack.kind === "worldTemplate") raiseBaseGameVersion(ctx, pack);
    else await raiseEngineVersion(ctx, pack);
  }
}

const WORLD_PACK_LISTS = ["world_behavior_packs.json", "world_resource_packs.json"];

/** The world pack lists in the content, parsed; lists that can't be read are left out (with a note). */
async function readWorldPackLists(ctx: UpgradeContext): Promise<Map<string, any[]>> {
  const lists = new Map<string, any[]>();
  for (const path of ctx.files) {
    if (!WORLD_PACK_LISTS.includes(baseName(path).toLowerCase())) continue;
    const refs = await ctx.readJson(path);
    if (Array.isArray(refs)) lists.set(path, refs);
  }
  return lists;
}

function refKey(ref: any): string | undefined {
  return ref && typeof ref === "object" ? bumpKey(ref.pack_id, ref.version) : undefined;
}

/**
 * Raise changed packs' versions, cascade to dependencies, world pack lists, and the world templates that hold
 * them, and write manifests. See the file header.
 */
export async function finalizePacks(ctx: UpgradeContext) {
  // Keys use each pack's version before the upgrade; headers change only at the end, so keys stay stable.
  const originalKey = new Map<IPackInfo, string | undefined>();
  const usedVersions = new Map<string, Set<string>>();
  // A uuid@version with a copy whose manifest can't be rewritten isn't bumped anywhere, so every copy and
  // reference stays consistent. The value names the file that holds it.
  const held = new Map<string, string>();
  for (const pack of ctx.packs) {
    const header = pack.manifest?.header;
    const key = bumpKey(header?.uuid, header?.version);
    originalKey.set(pack, key);
    if (key && !pack.rewritable && !held.has(key)) held.set(key, pack.manifestPath);
    const version = canonicalVersion(header?.version);
    if (typeof header?.uuid === "string" && version) {
      const uuid = header.uuid.toLowerCase();
      usedVersions.set(uuid, (usedVersions.get(uuid) ?? new Set()).add(version));
    }
  }
  const worldLists = await readWorldPackLists(ctx);
  // Nor is one that something which can't be rewritten refers to: a manifest that only parses leniently, a
  // manifest that didn't become a pack (not UTF-8, or not a known pack kind), or such a world pack list. A
  // manifest that didn't become a pack also holds (and reserves) its own uuid and version, because it may be
  // another copy of a pack that is bumped elsewhere.
  const hold = (key: string | undefined, path: string) => {
    if (key && !held.has(key)) held.set(key, path);
  };
  const readLeniently = async (path: string): Promise<any> => {
    try {
      return parseJsonWithComments(new TextDecoder().decode(await ctx.source.readBytes(path)), true);
    } catch {
      return undefined;
    }
  };
  const packManifests = new Set(ctx.packs.map((p) => p.manifestPath));
  for (const path of ctx.files) {
    const name = baseName(path).toLowerCase();
    let dependencies: unknown;
    if (name === "manifest.json") {
      const pack = ctx.packs.find((p) => p.manifestPath === path);
      if (pack?.rewritable) continue;
      if (packManifests.has(path)) {
        dependencies = pack?.manifest?.dependencies;
      } else {
        const lenient = await readLeniently(path);
        dependencies = lenient?.dependencies;
        const header = lenient?.header;
        hold(bumpKey(header?.uuid, header?.version), path);
        const version = canonicalVersion(header?.version);
        if (typeof header?.uuid === "string" && version) {
          const uuid = header.uuid.toLowerCase();
          usedVersions.set(uuid, (usedVersions.get(uuid) ?? new Set()).add(version));
        }
      }
      for (const dep of Array.isArray(dependencies) ? dependencies : []) {
        hold(dep && typeof dep === "object" ? bumpKey(dep.uuid, dep.version) : undefined, path);
      }
    } else if (WORLD_PACK_LISTS.includes(name) && !worldLists.has(path)) {
      const refs = await readLeniently(path);
      for (const ref of Array.isArray(refs) ? refs : []) hold(refKey(ref), path);
    }
  }

  // uuid@oldVersion -> new canonical version
  const bumped = new Map<string, string>();
  const handled = new Set<IPackInfo>();
  const updatedDependencies = new Set<object>();
  const unbumpable = new Set<IPackInfo>();
  // Packs held because of another file, and that file.
  const heldPacks = new Map<IPackInfo, string>();

  const changedNow: IPackInfo[] = [];
  const markChanged = (pack: IPackInfo) => {
    pack.manifestChanged = true;
    if (!handled.has(pack) && !changedNow.includes(pack)) changedNow.push(pack);
    // A world template changes when any pack inside it does.
    const template = ctx.worldTemplateFor(pack.manifestPath);
    if (template && template !== pack && !template.manifestChanged) markChanged(template);
  };
  for (const pack of ctx.packs.filter((p) => p.manifestChanged)) markChanged(pack);

  while (changedNow.length) {
    const queue = changedNow.splice(0);
    for (const pack of queue) {
      handled.add(pack);
      const header = pack.manifest?.header;
      const key = originalKey.get(pack);
      const version = canonicalVersion(header?.version);
      if (!key || !version || typeof header?.uuid !== "string" || held.has(key)) {
        if (key && held.has(key)) heldPacks.set(pack, held.get(key)!);
        unbumpable.add(pack);
        continue;
      }
      if (bumped.has(key)) continue;
      const used = usedVersions.get(header.uuid.toLowerCase())!;
      let next = nextPatch(version);
      while (used.has(next)) next = nextPatch(next);
      used.add(next);
      bumped.set(key, next);
    }

    for (const pack of ctx.packs) {
      const key = originalKey.get(pack);
      if (key && bumped.has(key)) markChanged(pack);
      const dependencies = Array.isArray(pack.manifest?.dependencies) ? pack.manifest.dependencies : [];
      for (let i = 0; i < dependencies.length; i++) {
        const dep = dependencies[i];
        const depKey = dep && typeof dep === "object" ? bumpKey(dep.uuid, dep.version) : undefined;
        const next = depKey && bumped.get(depKey);
        if (!next || updatedDependencies.has(dep)) continue;
        updatedDependencies.add(dep);
        if (!pack.rewritable) {
          notRewritable(ctx, pack, `dependencies/${i}`, versionArrayToString(dep.version));
          continue;
        }
        const before = versionArrayToString(dep.version);
        dep.version = inFormOf(dep.version, next);
        pack.manifestEdited = true;
        ctx.add({
          area: "manifests",
          kind: "equivalent",
          path: pack.manifestPath,
          location: `dependencies/${i}`,
          before,
          after: next,
          message: "Pointed the dependency at the upgraded version of the pack it needs.",
        });
        markChanged(pack);
      }
    }
    // A world template's pack list changing changes the template too.
    for (const [path, refs] of worldLists) {
      if (!refs.some((ref) => bumped.has(refKey(ref) ?? ""))) continue;
      const template = ctx.worldTemplateFor(path);
      if (template && !template.manifestChanged) markChanged(template);
    }
  }

  for (const pack of ctx.packs) {
    const header = pack.manifest?.header;
    const key = originalKey.get(pack);
    const next = key && bumped.get(key);
    if (next) {
      const before = versionArrayToString(header.version);
      header.version = inFormOf(header.version, next);
      pack.manifestEdited = true;
      ctx.add({
        area: "manifests",
        kind: "equivalent",
        path: pack.manifestPath,
        location: "header.version",
        before,
        after: next,
        message: "Raised the pack version, so Minecraft treats the upgraded pack as a new version of it.",
      });
    } else if (unbumpable.has(pack)) {
      const heldBy = heldPacks.get(pack);
      const cause =
        heldBy && heldBy !== pack.manifestPath
          ? `${heldBy} refers to this version and can't be rewritten safely (it isn't valid UTF-8 JSON, or only ` +
            "parses after fixes that change text), so raising it would leave that reference behind"
          : !pack.rewritable
            ? "its manifest can't be rewritten safely"
            : "its version isn't three numbers";
      ctx.add({
        area: "manifests",
        kind: "manualReview",
        path: pack.manifestPath,
        location: "header.version",
        before: versionArrayToString(header?.version),
        message:
          `This pack changed, but its version wasn't raised: ${cause}. Minecraft can keep using an installed ` +
          "copy with the same version.",
        suggestion:
          heldBy && heldBy !== pack.manifestPath
            ? `Fix ${heldBy}, then upgrade again.`
            : "Raise header.version by hand, and update anything that depends on it.",
      });
    }
    if (pack.manifestEdited && pack.rewritable) ctx.writeJson(pack.manifestPath, pack.manifest);
  }

  for (const [path, refs] of worldLists) {
    let changed = false;
    for (const ref of refs) {
      const next = bumped.get(refKey(ref) ?? "");
      if (next) {
        ref.version = inFormOf(ref.version, next);
        changed = true;
      }
    }
    if (changed) {
      ctx.writeJson(path, refs);
      ctx.add({
        area: "manifests",
        kind: "equivalent",
        path,
        message: "Pointed the world's pack references at the upgraded pack versions.",
      });
    }
  }
}
