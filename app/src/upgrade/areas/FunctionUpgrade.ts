// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Functions area: moves a behavior pack's commands to the target's command version together with its
 * min_engine_version, or leaves both exactly as they are.
 *
 * WHY THEY MOVE TOGETHER
 *   min_engine_version selects the command version a behavior pack's commands run at
 *   (manager/EngineVersionCommandGuard.ts). Current syntax doesn't parse at an old command version and old
 *   syntax doesn't parse at a new one, so a pack's commands can only change along with its version.
 *
 * THE RULE (conservative by default)
 *   A behavior pack with commands and a min_engine_version below the target is upgraded only when:
 *     - its manifest states min_engine_version, and nothing apart from commands stops the version being
 *       raised (ManifestUpgrade.ts engineRaiseBlock: a format 1 manifest, Molang that uses
 *       query.block_property, or a manifest that can't be rewritten safely);
 *     - no file with commands also counts as a command file of another behavior pack, which happens when a
 *       pack sits inside another pack's command folder: which version it runs at isn't clear;
 *     - the target is no newer than COMMAND_CHANGES_REVIEWED_THROUGH, so every change on the way is in the
 *       table (CommandVersionChanges.ts), and for a pack before BAD_LINE_FAILS_FUNCTION_FROM it's the bundled
 *       grammar's version, since such a pack skips a line its game can't read and only that grammar is known;
 *     - every .mcfunction command comes back from CommandUpgrader as unchanged or `equivalent`, checked
 *       against every change between the two versions (and the hold entries after the target, since commands are
 *       read with the newest grammar). The area tells it which functions can't move or
 *       remove their executor, counting every definition in the input's behavior packs since active packs share
 *       function names (executorCheck); which functions the pack itself defines; and which custom ids the pack
 *       or its dependencies define outside a subpack (definitionLookup);
 *     - every command in its JSON (animation controllers, animations, entity and item events, dialogue) comes
 *       back unchanged. JSON commands aren't rewritten, and the command version they run at isn't confirmed,
 *       so one that would need any change holds the pack;
 *     - every file with commands can be read.
 *   Then the rewritten functions are written, each rewritten line is reported as `equivalent`, and
 *   min_engine_version is raised to the target as `versionRaised` (other behavior Minecraft versions by it
 *   can change too, so the pack goes on the playtest checklist). Otherwise its commands and min_engine_version
 *   stay as they are (other areas can still change the pack): lines
 *   that need the creator are `manualReview`, rewrites that were possible are `blocked` so the creator can
 *   see them, and the manifests area keeps the version (`blocked`).
 *
 * Function files keep their bytes except for rewritten lines: line endings, a byte order mark, comments, and
 * blank lines stay as they were.
 */

import UpgradeContext, { IPackInfo, versionArrayToString } from "../UpgradeContext";
import { compareBedrockVersions } from "../../knowledge/BedrockKnowledgeBuilder";
import {
  collectJsonCommands,
  commandFileKind,
  fileHasVersionedCommands,
  functionTextHasCommands,
  jsonTextHasCommands,
} from "../../manager/EngineVersionCommandGuard";
import { parseJsonWithComments } from "../../core/JsonUtilities";
import { commandLevels, ICommandUpgradeResult, upgradeCommand } from "../CommandUpgrader";
import {
  BAD_LINE_FAILS_FUNCTION_FROM,
  COMMAND_CHANGES_REVIEWED_THROUGH,
  commandGrammarVersion,
  CustomIdKind,
  ICommandContext,
} from "../CommandVersionChanges";
import { engineRaiseBlock, raiseEngineVersionTo } from "./ManifestUpgrade";

interface ICommandFile {
  path: string;
  kind: "function" | "json";
  text: string;
  /** Whether the file starts with a UTF-8 byte order mark, kept when it's rewritten. */
  bom: boolean;
}

interface ICommandSite {
  path: string;
  line?: number;
  location?: string;
  before: string;
  result: ICommandUpgradeResult;
  json: boolean;
}

interface IPackScan {
  sites: ICommandSite[];
  writes: Map<string, string>;
  commandCount: number;
}

const LOOSE_UTF8 = new TextDecoder("utf-8");

/**
 * Commands that can't move or remove an entity. Since 1.20.50, a function run through execute follows its
 * executor, so it only behaves the same at both versions when nothing in it moves or removes the executor
 * (CommandVersionChanges.ts, executeFunctionPosition). On a dedicated server, tp, ride, and kill all made a
 * difference, so this is a list of what's safe rather than of what isn't.
 */
const KEEPS_EXECUTOR = new Set([
  "camera",
  "camerashake",
  "clear",
  "clearspawnpoint",
  "clone",
  "daylock",
  "difficulty",
  "enchant",
  "fill",
  "fog",
  "gamemode",
  "gamerule",
  "give",
  "hud",
  "inputpermission",
  "list",
  "locate",
  "loot",
  "me",
  "mobevent",
  "music",
  "particle",
  "place",
  "playanimation",
  "playsound",
  "recipe",
  "replaceitem",
  "say",
  "schedule",
  "scoreboard",
  "setblock",
  "setworldspawn",
  "spawnpoint",
  "stopsound",
  "structure",
  "summon",
  "tag",
  "tell",
  "tellraw",
  "testfor",
  "testforblock",
  "testforblocks",
  "tickingarea",
  "time",
  "title",
  "titleraw",
  "weather",
  "xp",
]);

/**
 * The first folder of a pack-relative path, and the rest, with a subpack's own folder (subpacks/<name>/) taken
 * off; `subpack` says whether it was. Minecraft loads a subpack's folders only when the manifest declares the
 * subpack and the player picks it.
 */
function packRootPath(relativePath: string): { segments: string[]; subpack: boolean } {
  const segments = relativePath.split("/");
  const subpack = segments[0]?.toLowerCase() === "subpacks" && segments.length > 3;
  return { segments: subpack ? segments.slice(2) : segments, subpack };
}

/**
 * The name /function calls a file by: functions/race/tick.mcfunction is race/tick, and so is
 * subpacks/hard/functions/race/tick.mcfunction. Only the functions folder at the pack root or a subpack root
 * defines names, so a functions folder deeper in the pack can't stand in for a real function.
 */
function functionName(segments: string[]): string | undefined {
  if (segments[0]?.toLowerCase() !== "functions" || segments.length < 2) return undefined;
  return segments
    .slice(1)
    .join("/")
    .replace(/\.mcfunction$/i, "")
    .toLowerCase();
}

/** The functions the pack itself defines, which exist whichever subpack is picked. */
function rootFunctionNames(files: ICommandFile[], packPrefix: string): Set<string> {
  const names = new Set<string>();
  for (const file of files) {
    const { segments, subpack } = packRootPath(file.path.substring(packPrefix.length));
    const name = file.kind === "function" && !subpack ? functionName(segments) : undefined;
    if (name !== undefined) names.add(name);
  }
  return names;
}

interface IFunctionDefinition {
  /** Undefined for a file that can't be read. */
  lines?: string[];
  /** The command version the function runs at: its pack's min_engine_version, when that's a version. */
  version?: string;
}

type FunctionDefinitions = Map<string, IFunctionDefinition[]>;

/** A pack's min_engine_version as a version string, or undefined when it doesn't state one. */
function packCommandVersion(pack: IPackInfo): string | undefined {
  const engine = versionArrayToString(pack.manifest?.header?.min_engine_version);
  return engine && /^\d+(\.\d+)*$/.test(engine) ? engine : undefined;
}

/**
 * Every definition of every function in the input's behavior packs, by name: each pack's own, each subpack's, and
 * names that differ only in letter case. Function names are shared by every active behavior pack, so a call can
 * run another pack's function of the same name. Each is read at its own pack's command version.
 */
async function allFunctionDefinitions(ctx: UpgradeContext): Promise<FunctionDefinitions> {
  const definitions: FunctionDefinitions = new Map();
  for (const pack of ctx.packs) {
    if (pack.kind !== "behavior") continue;
    const prefix = pack.folder ? pack.folder + "/" : "";
    const version = packCommandVersion(pack);
    for (const path of ctx.filesUnder(pack.folder, ".mcfunction")) {
      const name = functionName(packRootPath(path.substring(prefix.length)).segments);
      if (name === undefined) continue;
      let lines: string[] | undefined;
      try {
        lines = (await ctx.readText(path)).split(/\r?\n/);
      } catch {
        lines = undefined;
      }
      definitions.set(name, [...(definitions.get(name) ?? []), { lines, version }]);
    }
  }
  return definitions;
}

/**
 * Whether every definition of the function with this name, and of every function it calls, only uses
 * KEEPS_EXECUTOR commands, read at the command version of the pack that defines it. A function that isn't in the
 * input, a file or line that can't be read, or a pack without a min_engine_version counts as moving its executor.
 * With `available`, so does a function it says isn't available, whether it's called directly or through another.
 */
function executorCheck(
  functions: FunctionDefinitions,
  available?: (name: string) => boolean
): (name: string) => boolean {
  const results = new Map<string, boolean>();
  return (name: string) => {
    const root = name.replace(/^"|"$/g, "").toLowerCase();
    if (!results.has(root)) {
      const pending = [root];
      const seen = new Set(pending);
      let keeps = true;
      while (keeps && pending.length) {
        const current = pending.pop()!;
        const definitions = functions.get(current);
        if (available && !available(current)) keeps = false;
        if (!definitions?.length || definitions.some((d) => !d.lines || !d.version)) keeps = false;
        const lines = keeps ? definitions!.flatMap((d) => d.lines!.map((line) => ({ line, version: d.version! }))) : [];
        for (const { line, version } of lines) {
          const trimmed = line.trim();
          if (!keeps || !trimmed || trimmed.startsWith("#")) continue;
          for (const level of commandLevels(line, version) ?? [{ name: "", args: [] }]) {
            if (level.name === "function") {
              const callee = (level.args[0] ?? "").replace(/^"|"$/g, "").toLowerCase();
              if (!seen.has(callee)) {
                seen.add(callee);
                pending.push(callee);
              }
            } else if (level.name !== "execute" && !KEEPS_EXECUTOR.has(level.name)) {
              keeps = false;
            }
          }
        }
      }
      results.set(root, keeps);
    }
    return results.get(root)!;
  };
}

function hasBom(bytes: Uint8Array) {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

/** Another behavior pack that also counts this file as one of its command files: a pack inside another's folder. */
function sharedCommandFile(ctx: UpgradeContext, pack: IPackInfo, path: string): IPackInfo | undefined {
  return ctx.packs.find(
    (other) =>
      other !== pack &&
      other.kind === "behavior" &&
      (other.folder === "" || path.startsWith(other.folder + "/")) &&
      commandFileKind(other.folder ? path.substring(other.folder.length + 1) : path) !== undefined
  );
}

interface ICommandFileScan {
  files: ICommandFile[];
  /** Files that may have commands but can't be read. */
  unreadable: string[];
  /** A file with commands that another behavior pack counts as its own too, and that pack. */
  shared?: { path: string; other: IPackInfo };
}

/**
 * The files under the pack's folder with commands, the same files EngineVersionCommandGuard counts, so files in a
 * pack nested inside this one are included.
 */
async function findCommandFiles(ctx: UpgradeContext, pack: IPackInfo): Promise<ICommandFileScan> {
  const prefix = pack.folder ? pack.folder + "/" : "";
  const scan: ICommandFileScan = { files: [], unreadable: [] };
  const { files, unreadable } = scan;
  for (const path of ctx.filesUnder(pack.folder, ".mcfunction", ".json")) {
    const relative = path.substring(prefix.length);
    const kind = commandFileKind(relative);
    if (!kind) continue;
    let bytes: Uint8Array;
    try {
      bytes = await ctx.source.readBytes(path);
    } catch {
      unreadable.push(path);
      continue;
    }
    let text: string;
    try {
      text = await ctx.readText(path);
    } catch {
      if (fileHasVersionedCommands(relative, LOOSE_UTF8.decode(bytes))) unreadable.push(path);
      continue;
    }
    const hasCommands = kind === "function" ? functionTextHasCommands(text) : jsonTextHasCommands(text);
    if (!hasCommands) continue;
    const other = sharedCommandFile(ctx, pack, path);
    if (other) scan.shared ??= { path, other };
    else files.push({ path, kind, text, bom: hasBom(bytes) });
  }
  return scan;
}

/**
 * A function line that starts with "/". Functions don't allow that: before 1.16.0 Minecraft skips the line, and
 * from 1.16.0 the whole function fails to load (checked on a dedicated server). Either way the line isn't
 * rewritten, so the creator decides what it should do.
 */
function slashLine(line: string, from: string): ICommandUpgradeResult {
  return {
    kind: "manualReview",
    text: line,
    reasons: [
      compareBedrockVersions(from, BAD_LINE_FAILS_FUNCTION_FROM) < 0
        ? "It starts with \"/\", which functions don't allow. At the pack's version Minecraft skips the line, but " +
          `from ${BAD_LINE_FAILS_FUNCTION_FROM} it stops the whole function from loading.`
        : "It starts with \"/\", which functions don't allow, so the whole function doesn't load.",
    ],
  };
}

function scanFunction(file: ICommandFile, from: string, to: string, scan: IPackScan, context: ICommandContext) {
  // Odd indexes are the line endings, so rejoining keeps them exactly.
  const parts = file.text.split(/(\r?\n)/);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    scan.commandCount++;
    const result = trimmed.startsWith("/") ? slashLine(line, from) : upgradeCommand(line, { from, to }, context);
    if (result.kind === "unchanged") continue;
    scan.sites.push({ path: file.path, line: i / 2 + 1, before: trimmed, result, json: false });
    if (result.kind === "equivalent") {
      parts[i] = result.text;
      changed = true;
    }
  }
  if (changed) scan.writes.set(file.path, (file.bom ? "\ufeff" : "") + parts.join(""));
}

/** JSON commands are only checked; any that would change, or that can't be read, holds the pack. */
function scanJson(file: ICommandFile, from: string, to: string, scan: IPackScan, context: ICommandContext): boolean {
  let parsed: unknown;
  try {
    parsed = parseJsonWithComments(file.text, false);
  } catch {
    return false;
  }
  for (const command of collectJsonCommands(parsed)) {
    scan.commandCount++;
    const result = upgradeCommand(command.text, { from, to }, context);
    if (result.kind !== "unchanged") {
      scan.sites.push({ path: file.path, location: command.location, before: command.text, result, json: true });
    }
  }
  return true;
}

function holdPack(
  ctx: UpgradeContext,
  pack: IPackInfo,
  kind: "manualReview" | "blocked",
  message: string,
  suggestion: string
) {
  pack.commands = "held";
  ctx.add({ area: "functions", kind, path: pack.manifestPath, message, suggestion });
}

function reportHeld(ctx: UpgradeContext, pack: IPackInfo, scan: IPackScan, unreadable: string[], to: string) {
  pack.commands = "held";
  for (const path of unreadable) {
    ctx.add({
      area: "functions",
      kind: "manualReview",
      path,
      message: "This file may have commands, but it couldn't be read as text or JSON, so they couldn't be checked.",
      suggestion: "Fix the file so it's valid UTF-8 (and valid JSON for a .json file), then upgrade again.",
    });
  }
  for (const site of scan.sites) {
    const where = { area: "functions" as const, path: site.path, line: site.line, location: site.location };
    if (site.result.kind === "manualReview") {
      ctx.add({
        ...where,
        kind: "manualReview",
        before: site.before,
        message: `Left as it is, because it can't be shown to work the same at ${to}. ${site.result.reasons[0]}`,
        suggestion:
          `Remove it and upgrade again. Or, in the copy, rewrite this pack's commands for Minecraft ${to} by hand ` +
          "and raise min_engine_version in the same change, since the new syntax doesn't load at the old version, " +
          "then playtest them.",
      });
    } else if (site.json) {
      ctx.add({
        ...where,
        kind: "manualReview",
        before: site.before,
        after: site.result.text,
        message:
          `This command needs a change to work at ${to}, and commands in behavior pack JSON aren't rewritten ` +
          `automatically. ${site.result.reasons.join(" ")}`,
        suggestion:
          "Move the command into a function and call that with /function here, then upgrade again: the upgrade " +
          "converts functions. The new syntax only works once min_engine_version is raised, so a hand edit has " +
          "to change both together.",
      });
    } else {
      ctx.add({
        ...where,
        kind: "blocked",
        before: site.before,
        after: site.result.text,
        message:
          `Not applied: other commands in "${pack.name}" need review, so its commands and min_engine_version stay ` +
          `as they are. ${site.result.reasons.join(" ")}`,
        suggestion:
          "Deal with the commands marked for review first. If you rewrite the pack's commands by hand, use this " +
          "text for this one.",
      });
    }
  }
}

function applyUpgrade(ctx: UpgradeContext, pack: IPackInfo, scan: IPackScan, from: string, to: string) {
  pack.commands = "upgraded";
  for (const [path, text] of scan.writes) ctx.writeText(path, text);
  for (const site of scan.sites) {
    ctx.add({
      area: "functions",
      kind: "equivalent",
      path: site.path,
      line: site.line,
      before: site.before,
      after: site.result.text.trim(),
      message: site.result.reasons.join(" "),
    });
  }

  raiseEngineVersionTo(ctx, pack, to);
  const rewritten = scan.sites.length ? `, and rewrote ${scan.sites.length} of them in current syntax` : "";
  ctx.add({
    area: "functions",
    kind: "versionRaised",
    path: pack.manifestPath,
    location: "header.min_engine_version",
    before: from,
    after: to,
    message:
      `Raised min_engine_version from ${from} to ${to} together with the pack's commands: checked all ` +
      `${scan.commandCount} against the command changes between those versions${rewritten}. They now run at ` +
      `${to}'s command version, other behavior Minecraft versions by this setting now follows ${to}, and players ` +
      `need ${to} or later.`,
  });
  ctx.checklist.add(
    `Playtest "${pack.name}": run its functions and check they do what they did before, spawn its entities, use ` +
      "its items and blocks, and check the content log for errors."
  );
}

const DEFINITION_FOLDERS: Readonly<Record<string, { kinds: CustomIdKind[]; key: string }>> = {
  entities: { kinds: ["entity"], key: "minecraft:entity" },
  items: { kinds: ["item"], key: "minecraft:item" },
  blocks: { kinds: ["block", "item"], key: "minecraft:block" },
};

type CustomIds = Map<CustomIdKind, Set<string>>;

/**
 * The custom entities, items, and blocks each behavior pack defines, from description.identifier in its root
 * definition folders. Subpacks don't count, since which one loads isn't known. A file that isn't valid JSON
 * (comments are fine) defines nothing, so a command that uses its id is held.
 */
async function customIds(ctx: UpgradeContext): Promise<Map<IPackInfo, CustomIds>> {
  const byPack = new Map<IPackInfo, CustomIds>();
  for (const pack of ctx.packs) {
    if (pack.kind !== "behavior") continue;
    const ids: CustomIds = new Map([
      ["entity", new Set()],
      ["item", new Set()],
      ["block", new Set()],
    ]);
    byPack.set(pack, ids);
    const prefix = pack.folder ? pack.folder + "/" : "";
    for (const path of ctx.filesUnder(pack.folder, ".json")) {
      if (ctx.packFor(path) !== pack) continue;
      const segments = path.substring(prefix.length).toLowerCase().split("/");
      const folder = segments.length > 1 ? DEFINITION_FOLDERS[segments[0]] : undefined;
      if (!folder) continue;
      let identifier: unknown;
      try {
        identifier = (parseJsonWithComments(await ctx.readText(path), false) as any)?.[folder.key]?.description
          ?.identifier;
      } catch {
        continue;
      }
      if (typeof identifier === "string") folder.kinds.forEach((kind) => ids.get(kind)!.add(identifier as string));
    }
  }
  return byPack;
}

/** A pack's dependencies, as "uuid" or "uuid@version" (Minecraft matches a dependency by both). */
function dependencyKeys(pack: IPackInfo): string[] {
  const dependencies = pack.manifest?.dependencies;
  if (!Array.isArray(dependencies)) return [];
  return dependencies
    .filter((d) => typeof d?.uuid === "string")
    .map((d) => {
      const version = versionArrayToString(d.version);
      return d.uuid.toLowerCase() + (version ? "@" + version : "");
    });
}

function satisfies(pack: IPackInfo, key: string): boolean {
  const [uuid, version] = key.split("@");
  return (
    pack.kind === "behavior" &&
    pack.uuid?.toLowerCase() === uuid &&
    (version === undefined || versionArrayToString(pack.manifest?.header?.version) === version)
  );
}

/**
 * Whether an id is defined where the pack can count on it: in the pack itself, or in a behavior pack it depends on
 * (by uuid and version), directly or through its dependencies. When the input has several copies that match a
 * dependency, every copy has to define it, and only dependencies they all declare are followed. An unrelated pack
 * in the input doesn't count, since the pack can be used without it.
 */
function definitionLookup(
  ctx: UpgradeContext,
  pack: IPackInfo,
  ids: Map<IPackInfo, CustomIds>
): (kind: CustomIdKind, id: string) => boolean {
  const groups = dependencyGroups(ctx, pack);
  return (kind, id) => groups.some((copies) => copies.every((copy) => ids.get(copy)!.get(kind)!.has(id)));
}

/**
 * The pack, then each behavior pack it depends on (directly or through its dependencies) as the group of input
 * copies that match the dependency. Something counts as available when every copy in one group has it.
 */
function dependencyGroups(ctx: UpgradeContext, pack: IPackInfo): IPackInfo[][] {
  const groups: IPackInfo[][] = [[pack]];
  const seen = new Set<string>();
  const pending = dependencyKeys(pack);
  while (pending.length) {
    const key = pending.pop()!;
    if (seen.has(key)) continue;
    seen.add(key);
    const copies = ctx.packs.filter((p) => satisfies(p, key));
    if (!copies.length) continue;
    groups.push(copies);
    pending.push(...dependencyKeys(copies[0]).filter((k) => copies.every((c) => dependencyKeys(c).includes(k))));
  }
  return groups;
}

/** The functions a behavior pack defines at its root (not in a subpack), by lowercase name. */
function packFunctionNames(ctx: UpgradeContext, pack: IPackInfo): Set<string> {
  const prefix = pack.folder ? pack.folder + "/" : "";
  const names = new Set<string>();
  for (const path of ctx.filesUnder(pack.folder, ".mcfunction")) {
    const { segments, subpack } = packRootPath(path.substring(prefix.length));
    const name = ctx.packFor(path) === pack && !subpack ? functionName(segments) : undefined;
    if (name !== undefined) names.add(name);
  }
  return names;
}

/** What the input as a whole defines, read once and only when a pack's commands need it. */
export interface IInputFacts {
  ids: () => Promise<Map<IPackInfo, CustomIds>>;
  functions: () => Promise<FunctionDefinitions>;
}

/** Lazily reads the input's custom ids and function definitions, once each. */
export function inputFacts(ctx: UpgradeContext): IInputFacts {
  let ids: Promise<Map<IPackInfo, CustomIds>> | undefined;
  let functions: Promise<FunctionDefinitions> | undefined;
  return {
    ids: () => (ids ??= customIds(ctx)),
    functions: () => (functions ??= allFunctionDefinitions(ctx)),
  };
}

/**
 * What a command in a command block can count on, when the block is in a structure in `pack`: the functions and
 * custom ids the pack or the packs it depends on define outside a subpack, and whether a function keeps its
 * executor. A function only counts when the pack or a dependency defines it, and so does every function it calls,
 * directly or not; then every definition of each name in the input has to keep its executor, since active packs
 * share function names. A structure outside a behavior pack can be loaded with any packs, so nothing is known to
 * exist and commands that call a function or use a custom id are held.
 */
export async function commandBlockContext(
  ctx: UpgradeContext,
  pack: IPackInfo | undefined,
  inputs: IInputFacts
): Promise<ICommandContext> {
  if (!pack || pack.kind !== "behavior") return {};
  const groups = dependencyGroups(ctx, pack);
  const names = new Map(groups.flat().map((p) => [p, packFunctionNames(ctx, p)]));
  const available = (name: string) => {
    const lower = name.replace(/^"|"$/g, "").toLowerCase();
    return groups.some((copies) => copies.every((copy) => names.get(copy)!.has(lower)));
  };
  const keeps = executorCheck(await inputs.functions(), available);
  return {
    functionKeepsExecutor: keeps,
    functionExists: available,
    definesId: definitionLookup(ctx, pack, await inputs.ids()),
  };
}

async function upgradePackCommands(ctx: UpgradeContext, pack: IPackInfo, inputs: IInputFacts) {
  const to = ctx.options.target.version;
  const from = packCommandVersion(pack);
  if (from && compareBedrockVersions(from, to) >= 0) return;

  const { files, unreadable, shared } = await findCommandFiles(ctx, pack);
  if (!files.length && !unreadable.length && !shared) return;

  const block = await engineRaiseBlock(ctx, pack, from);
  if (block) {
    holdPack(
      ctx,
      pack,
      block.kind,
      `"${pack.name}"'s commands stay as they are, because they can only change together with min_engine_version. ` +
        block.message,
      block.suggestion
    );
    return;
  }
  if (shared) {
    const [outer, inner] =
      shared.other.folder.length < pack.folder.length ? [shared.other, pack] : [pack, shared.other];
    holdPack(
      ctx,
      pack,
      "manualReview",
      `"${pack.name}"'s commands stay as they are, because ${shared.path} counts as a command file of both ` +
        `"${outer.name}" and "${inner.name}", which is inside it, so which command version it runs at isn't clear.`,
      `Move "${inner.name}" (${inner.folder}) out of "${outer.name}"'s folder, then upgrade again.`
    );
    return;
  }
  if (!from) {
    holdPack(
      ctx,
      pack,
      "manualReview",
      `"${pack.name}" has no min_engine_version, so which command version its commands run at isn't known. Its ` +
        "commands stay as they are.",
      "Set min_engine_version to the Minecraft version the pack was made for, then upgrade again."
    );
    return;
  }
  const grammar = commandGrammarVersion();
  const skipsBadLines = compareBedrockVersions(from, BAD_LINE_FAILS_FUNCTION_FROM) < 0;
  const why =
    `At its version, Minecraft skips a command it can't read, and from ${BAD_LINE_FAILS_FUNCTION_FROM} that command ` +
    `stops its whole function loading. Creator Tools checks commands against Minecraft ${grammar}`;
  if (skipsBadLines && compareBedrockVersions(grammar, COMMAND_CHANGES_REVIEWED_THROUGH) > 0) {
    holdPack(
      ctx,
      pack,
      "blocked",
      `"${pack.name}"'s commands and min_engine_version stay as they are. ${why}, but knows the command changes only ` +
        `up to ${COMMAND_CHANGES_REVIEWED_THROUGH}, so no target can be checked for this pack.`,
      "Use a newer Creator Tools, then upgrade again."
    );
    return;
  }
  if (compareBedrockVersions(to, COMMAND_CHANGES_REVIEWED_THROUGH) > 0) {
    holdPack(
      ctx,
      pack,
      "blocked",
      `Creator Tools knows the command changes up to Minecraft ${COMMAND_CHANGES_REVIEWED_THROUGH}, and ${to} is ` +
        `newer, so "${pack.name}"'s commands and min_engine_version stay as they are.`,
      `Upgrade to ${COMMAND_CHANGES_REVIEWED_THROUGH} instead, or use a newer Creator Tools.`
    );
    return;
  }
  if (skipsBadLines && compareBedrockVersions(to, grammar) < 0) {
    // Commands are only checked against the newest grammar, which knows ids and commands the target's game doesn't.
    holdPack(
      ctx,
      pack,
      "blocked",
      `"${pack.name}"'s commands and min_engine_version stay as they are. ${why}, which can read ids and commands ` +
        `that ${to} can't.`,
      `Upgrade to ${grammar} instead.`
    );
    return;
  }

  const ids = await inputs.ids();
  const definitions = await inputs.functions();
  const scan: IPackScan = { sites: [], writes: new Map(), commandCount: 0 };
  const ownFunctions = rootFunctionNames(files, pack.folder ? pack.folder + "/" : "");
  const context: ICommandContext = {
    functionKeepsExecutor: executorCheck(definitions),
    functionExists: (name) => ownFunctions.has(name.toLowerCase()),
    definesId: definitionLookup(ctx, pack, ids),
  };
  for (const file of files) {
    if (file.kind === "function") scanFunction(file, from, to, scan, context);
    else if (!scanJson(file, from, to, scan, context)) unreadable.push(file.path);
  }

  const held = unreadable.length > 0 || scan.sites.some((s) => s.json || s.result.kind === "manualReview");
  if (held) reportHeld(ctx, pack, scan, unreadable, to);
  else applyUpgrade(ctx, pack, scan, from, to);
}

/** Moves each behavior pack's commands and min_engine_version to the target, or leaves both (see the rule above). */
export async function upgradeFunctions(ctx: UpgradeContext) {
  const inputs = inputFacts(ctx);
  for (const pack of ctx.packs) {
    if (pack.kind === "behavior") await upgradePackCommands(ctx, pack, inputs);
  }
}
