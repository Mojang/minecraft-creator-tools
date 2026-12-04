// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * CommandVersionChanges - the command changes a behavior pack crosses when its min_engine_version goes up.
 *
 * A behavior pack's min_engine_version selects the command version its functions run at. Minecraft keeps
 * the old behavior for packs with an older version, so raising it can change what a command does or stop it
 * parsing. This table lists every change to existing commands that Bedrock's public release notes describe,
 * from functions' introduction in 1.8.0 through COMMAND_CHANGES_REVIEWED_THROUGH. Commands that were only
 * added, and fixes to crashes or error messages, aren't listed.
 *
 * Each entry is handled one of two ways (see CommandUpgrader.ts):
 *   - rewrite: CommandUpgrader rewrites an affected command into current syntax when the result does the
 *     same thing, and leaves it for review when it can't show that.
 *   - hold: there's no rewrite that's known to keep the behavior, so a command the entry affects keeps its
 *     whole pack as it is. `affects` is deliberately broad: a false match only holds a pack back, while a
 *     missed one would raise a version under a command that then acts differently.
 *
 * `version` is the first min_engine_version with the change. When the notes don't pin it down, it's the latest
 * version it could be, so every pack the change could affect counts as crossing it. (That only protects the
 * pack's side of the range; it's enough while every such version is older than MIN_UPGRADE_TARGET.)
 *
 * Release notes don't say which changes depend on the command version and which apply to every pack. Treating
 * a change as versioned when it isn't only holds packs back, so every listed change is treated as versioned.
 * Entries checked on a dedicated server say so in `verified`. Two noted changes behaved the same in 1.14.0,
 * 1.18.0, and 1.26.60 packs on a dedicated server (BDS 1.26.66.1), so they aren't entries: scoreboard players
 * operation keeping the old value on overflow (1.21.90), and time set's named times becoming time markers
 * (1.26.60). That check found timeMarkers instead: from 1.26.60, time reads forms it used to reject.
 *
 * KEEPING IT CURRENT
 *   After each stable release, read its release notes for command changes, add entries, and move
 *   COMMAND_CHANGES_REVIEWED_THROUGH to that version. A target newer than it holds every pack with commands,
 *   because changes after it haven't been reviewed.
 */

import { compareBedrockVersions } from "../knowledge/BedrockKnowledgeBuilder";
import { getBedrockKnowledge } from "../knowledge/BedrockKnowledge";
import { isExactPosition } from "../langcore/mcfunction/CommandOverloadMatcher";
import { isUnsplitBlock, vanillaBlockId } from "./LegacyBlockData";

/**
 * From this min_engine_version, a function line Minecraft can't read stops the whole function loading; before it,
 * the line is skipped and the rest runs. Verified on BDS 1.26.66.1 with a selector typo and an out-of-range number:
 * skipped in 1.14.0 and 1.15.0 packs, and the whole function failed in 1.16.0, 1.16.100, 1.16.200, 1.17.0 to
 * 1.17.40, 1.18.0, and every later pack tried.
 */
export const BAD_LINE_FAILS_FUNCTION_FROM = "1.16.0";

/** The newest stable release whose command changes this table covers. */
export const COMMAND_CHANGES_REVIEWED_THROUGH = "1.26.60";

/** One command in a line: an execute nested in another is a level of its own. */
export interface ICommandLevel {
  /** The command's canonical name (aliases resolved), lowercase. */
  name: string;
  /** Argument tokens after the name. */
  args: string[];
  /** The command's text, including any command nested in it. */
  text: string;
  /** For execute, the canonical name of the command it runs, and that command's arguments. */
  nested?: string;
  nestedArgs?: string[];
  /** The block and item ids the command tests, read from its grammar, when it could be read. */
  tested?: string[];
}

/** What a caller knows about the content around a command. */
export interface ICommandContext {
  /**
   * Whether a function in the same pack, and every function it calls, only has commands that can't move or
   * remove an entity (FunctionUpgrade.ts). Without it, every function is assumed to.
   */
  functionKeepsExecutor?: (name: string) => boolean;
  /** Whether a function with this name is in the pack. Without it, no function is known to exist. */
  functionExists?: (name: string) => boolean;
  /**
   * Whether the pack, or a behavior pack it depends on, defines a custom entity, item, or block with this
   * identifier outside a subpack (a block also defines its item). Without it, no custom identifier is known to exist.
   */
  definesId?: (kind: CustomIdKind, id: string) => boolean;
}

export type CustomIdKind = "entity" | "item" | "block";

export type CommandChangeId =
  | "cloneVersioned"
  | "locateStructure"
  | "executeSyntax"
  | "blockData"
  | "summonRotation"
  | "selectorVolume"
  | "blockStateSyntax"
  | "recipeSyntax"
  | "executeFunctionPosition"
  | "messageLength"
  | "damageCause"
  | "groupNameTests"
  | "locateBiome"
  | "formatPercent"
  | "timeMarkers";

export interface ICommandVersionChange {
  id: CommandChangeId;
  /** The first min_engine_version with the change. */
  version: string;
  /** What changed. */
  summary: string;
  handling: "rewrite" | "hold";
  /** For hold entries: whether one level of a command is affected, in a pack whose version is now `from`. */
  affects?: (level: ICommandLevel, context: ICommandContext, from: string) => boolean;
  /** How the entry was checked on a dedicated server, when it was. */
  verified?: string;
  /**
   * For entries that add syntax: the forms a game before `version` doesn't read. A command with one is held when the
   * entry is newer than the target too (holdsAfter), since commands are read with the newest grammar. Entries that
   * only change behavior don't have one, and apply only when the raise crosses them.
   */
  laterSyntax?: (level: ICommandLevel) => boolean;
}

/** A dx, dy, or dz argument anywhere in the text, even nested in another argument or in JSON text. */
const SELECTOR_VOLUME = /\b(?:dx|dy|dz)\s*=/i;
const TIME_NAMES = new Set(["day", "night", "noon", "midnight", "sunrise", "sunset"]);
const TIME_QUERIES = new Set(["daytime", "gametime", "day"]);

/** time set, add, and query as they were before 1.26.60. Anything else is held, even forms not seen yet. */
function isOldTimeForm(args: string[]): boolean {
  if (args.length !== 2) return false;
  const [mode, value] = [args[0].toLowerCase(), args[1]];
  if (mode === "set") return /^[+-]?\d+$/.test(value) || TIME_NAMES.has(value);
  if (mode === "add") return /^[+-]?\d+$/.test(value);
  return mode === "query" && TIME_QUERIES.has(value);
}
const LIMITED_MESSAGES = new Set(["kill", "me", "say", "tell", "title", "titleraw"]);

export const COMMAND_VERSION_CHANGES: readonly ICommandVersionChange[] = [
  {
    id: "cloneVersioned",
    version: "1.17.0",
    summary:
      "clone changed in 1.16.210, and 1.17.0 made that change depend on the command version. The release notes " +
      "don't say what changed.",
    handling: "hold",
    affects: (c) => c.name === "clone",
  },
  {
    id: "locateStructure",
    version: "1.19.30",
    summary: "locate <structure> became locate structure <structure>.",
    handling: "hold",
    affects: (c) => c.name === "locate",
  },
  {
    id: "executeSyntax",
    version: "1.19.50",
    summary:
      "execute uses subcommands (execute as <target> at @s run <command>). The old form, execute <target> " +
      "<position> [detect <position> <block> <data>] <command>, no longer parses.",
    handling: "rewrite",
    verified:
      "BDS 1.26.66.1: an old execute with an offset, nested old executes with detect, and detect after an offset " +
      "in a 1.14.0 pack did the same as their rewrites in a 1.26.60 pack.",
  },
  {
    id: "blockData",
    version: "1.19.70",
    summary:
      "setblock, fill, clone, testforblock, and execute's block tests no longer take a numeric data value; " +
      "blocks are named by id and block states.",
    handling: "rewrite",
    verified:
      "BDS 1.26.66.1: wool, stone, and button data values in setblock, fill (also as the replace filter), filtered " +
      "clone, and detect did the same as their rewrites. A current block test of stone or sandstone also matches " +
      "the blocks split from it, so tests of ids other than single-variant ones are held.",
  },
  {
    id: "summonRotation",
    version: "1.19.70",
    summary:
      "summon takes a rotation (yRot xRot) or facing after the position, and an entity it summons faces the default " +
      "direction. In 1.19.40 to 1.19.60 packs it faced the way the command's executor faced. A facing form that " +
      "didn't load before now runs, and old forms with a spawn event or name aren't confirmed to work the same, so " +
      "only summon with an entity and at most a position, in a pack before 1.19.40, counts as unchanged.",
    handling: "hold",
    affects: (c, _context, from) =>
      c.name === "summon" && (!isPlainSummon(c.args) || compareBedrockVersions(from, SUMMON_FACES_EXECUTOR_FROM) >= 0),
    verified:
      "BDS 1.26.66.1: summon armor_stand ~ ~ ~3 run by an armor stand facing yaw 90 faced yaw 0 in 1.14.0 to 1.19.30 " +
      "and 1.26.60 packs, and yaw 90 in 1.19.40 and 1.19.60 packs. summon pig ~ ~ ~ facing @s failed to load in " +
      "1.18.0 and 1.19.60 packs and loaded at 1.26.60; summon pig facing @s failed in 1.18.0, 1.19.60, and 1.26.60 packs.",
  },
  {
    id: "selectorVolume",
    version: "1.19.70",
    summary:
      "Selectors with dx, dy, or dz select every entity whose hitbox touches the volume, and no longer round the " +
      "selector's position down.",
    handling: "hold",
    affects: (c) => SELECTOR_VOLUME.test(c.text),
    verified:
      "BDS 1.26.66.1: 1.14.0, 1.18.0, and 1.19.60 packs still round the position down and select by position; " +
      "1.19.70 and later packs select by hitbox.",
  },
  {
    id: "blockStateSyntax",
    version: "1.20.10",
    summary: 'Block states are written with "=" instead of ":", as in ["pillar_axis"="x"].',
    handling: "rewrite",
    verified:
      'BDS 1.26.66.1: a function with ":" failed to load in a 1.26.60 pack, and one with "=" failed to load in 1.18.0 ' +
      'and 1.20.0 packs, so a pack before 1.20.10 that writes "=" is held.',
  },
  {
    id: "recipeSyntax",
    version: "1.20.30",
    summary: "recipe <player> give|take <recipe> became recipe give|take <player> <recipe>.",
    handling: "hold",
    affects: (c) => c.name === "recipe",
  },
  {
    id: "executeFunctionPosition",
    version: "1.20.50",
    summary:
      "A function run through execute follows its executor: after the executor moves (tp, ride) the function's " +
      "commands run where it is now, and they keep running after it's killed. Before, they stayed where the " +
      "function was called, and stopped when the executor was killed.",
    handling: "hold",
    affects: (c, context) =>
      c.name === "execute" &&
      c.nested === "function" &&
      !(context.functionKeepsExecutor?.(c.nestedArgs?.[0] ?? "") ?? false),
    verified:
      "BDS 1.26.66.1: a function that teleports, mounts, or kills its executor did this in 1.14.0, 1.19.40, " +
      "1.19.50, 1.19.70, and 1.20.0 packs, and followed the executor in 1.20.50, 1.21.0, 1.21.50, 1.21.90, and " +
      "1.26.60 packs. The pack of the execute that runs the function decides; functions it calls inherit that. " +
      "A function that doesn't move or remove its executor ran the same.",
  },
  {
    id: "messageLength",
    version: "1.20.60",
    summary: "kill, me, say, tell, and title messages are limited to 512 characters.",
    handling: "hold",
    affects: (c) => LIMITED_MESSAGES.has(c.name) && c.text.length > 512,
  },
  {
    id: "damageCause",
    version: "1.20.70",
    summary:
      "damage's suicide cause was renamed self_destruct: a function with either name at the other version doesn't load.",
    handling: "hold",
    affects: (c) => c.name === "damage" && c.args.some((a) => /^(?:suicide|self_destruct)$/i.test(a)),
    laterSyntax: (c) => c.name === "damage" && c.args.some((a) => /^self_destruct$/i.test(a)),
    verified:
      "BDS 1.26.66.1: damage … self_destruct failed to load in 1.20.40 to 1.20.60 packs and loaded from 1.20.70; " +
      "damage … suicide loaded in 1.20.40 to 1.20.60 packs and failed from 1.20.70.",
  },
  {
    id: "groupNameTests",
    version: "1.21.70",
    summary:
      "fill's replace filter, clear, and testforblock read an id that kept the name of a split group (stone, sand) " +
      "as that one block; before, they matched every block split from it.",
    handling: "hold",
    affects: (c) => testedArguments(c).some(isPossibleGroupId),
    verified:
      "BDS 1.26.66.1: fill … replace stone removed andesite in 1.19.70 to 1.21.60 packs, and left it in 1.21.70 and " +
      "1.26.60 packs.",
  },
  {
    id: "locateBiome",
    version: "1.21.100",
    summary: "locate biome needs the biome's namespace, as in minecraft:plains.",
    handling: "hold",
    affects: (c) => c.name === "locate",
    // Whether a game before 1.21.100 reads a namespaced biome isn't known.
    laterSyntax: (c) => c.name === "locate" && c.args[0]?.toLowerCase() === "biome" && !!c.args[1]?.includes(":"),
  },
  {
    id: "formatPercent",
    version: "1.26.30",
    summary: "Formatted text leaves a numbered % form with an invalid parameter as it is.",
    handling: "hold",
    affects: (c) => /%\d/.test(c.text),
  },
  {
    id: "timeMarkers",
    version: "1.26.60",
    summary:
      "time gained new forms (pause, resume, query time, and time set with any marker name and next, previous, or " +
      "stay); a function with one of them didn't load before. Other forms than the old set, add, and query, such as " +
      "time of, haven't been shown to work the same at both versions, so they're held too.",
    handling: "hold",
    affects: (c) => c.name === "time" && !isOldTimeForm(c.args),
    // time of loaded in a 1.26.50 pack on a newer game, but the release notes list it as new in 1.26.60.
    laterSyntax: (c) => c.name === "time" && !isOldTimeForm(c.args),
    verified:
      "BDS 1.26.66.1: functions with time set abc, time set noon next, time pause, time resume, or time query time " +
      "failed to load in 1.26.50 packs and loaded at 1.26.60.",
  },
];

/**
 * The ids fill's replace filter, clear, and testforblock test: as the grammar read them, or, when it couldn't,
 * every argument after fill's "replace" and every argument of the others.
 */
function testedArguments(c: ICommandLevel): string[] {
  if (c.name !== "fill" && c.name !== "clear" && c.name !== "testforblock") return [];
  if (c.tested) return c.tested;
  if (c.name !== "fill") return c.args;
  const replace = c.args.findIndex((a) => a.toLowerCase() === "replace");
  return replace < 0 ? [] : c.args.slice(replace + 1);
}

/** Whether a token is a vanilla block id that might once have named a group of blocks. */
function isPossibleGroupId(token: string): boolean {
  const bare = vanillaBlockId(token);
  if (bare === undefined || isUnsplitBlock(token)) return false;
  return getBedrockKnowledge().vanilla.blocks.some((b) => b.name === bare || b.name === "minecraft:" + bare);
}

/** Whether a three-part position starts at args[start] and more arguments follow it. */
/** From this version until 1.19.70, an entity summon creates faces the way the command's executor faces. */
const SUMMON_FACES_EXECUTOR_FROM = "1.19.40";

/** summon <entity>, or summon <entity> <x y z>: the only forms known to work the same across 1.19.70. */
function isPlainSummon(args: string[]): boolean {
  return args.length === 1 || (args.length > 1 && isExactPosition(args.slice(1)));
}

/** The changes a pack crosses when its min_engine_version moves from `from` to `to`, oldest first. */
export function commandChangesBetween(from: string, to: string): ICommandVersionChange[] {
  return COMMAND_VERSION_CHANGES.filter(
    (c) => compareBedrockVersions(from, c.version) < 0 && compareBedrockVersions(c.version, to) <= 0
  );
}

/**
 * The syntax entries newer than the target. Commands are read with the newest grammar, which accepts forms such as
 * time pause that a target before their version rejects, so a command such an entry affects is held too.
 */
export function holdsAfter(to: string): ICommandVersionChange[] {
  return COMMAND_VERSION_CHANGES.filter((c) => c.laterSyntax && compareBedrockVersions(c.version, to) > 0);
}

/** The Minecraft version of the bundled command grammar commands are checked against, as x.y.z. */
export function commandGrammarVersion(): string {
  return getBedrockKnowledge().gameVersion.split(".").slice(0, 3).join(".");
}

/** The version an entry's change arrived in. */
export function commandChangeVersion(id: CommandChangeId): string {
  return COMMAND_VERSION_CHANGES.find((c) => c.id === id)!.version;
}
