// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * CommandUpgrader - checks one command against the command changes between two command versions
 * (CommandVersionChanges.ts), and rewrites it into current syntax when the rewrite does the same thing.
 *
 * upgradeCommand(line, { from, to }) returns:
 *   - unchanged: no listed change affects the command, and it's valid current syntax.
 *   - equivalent: rewritten; `text` is the new line and `reasons` say what changed.
 *   - manualReview: a change affects the command and no rewrite is known to keep its behavior, or the
 *     command couldn't be read; `reasons[0]` says why. `text` is the line as it was.
 * A result is always one line. Rewrites never expand a command into several, so there are no "any variant"
 * expansions and no temporary tags.
 *
 * HOW A COMMAND IS READ
 *   With langcore's command grammar, which is built from the engine's own command metadata
 *   (knowledge/BedrockKnowledge.ts), never by matching words in the text:
 *   - commandParser splits the arguments, and toMatchTokens splits them the way the engine does.
 *   - Old execute syntax is found with getLegacyExecuteCommandIndex, preferring the old reading, as a
 *     pack below 1.19.50 does ("execute as ~ ~ ~ say hi" targets a player named "as").
 *   - Everything else, including each step of a current execute chain, is bound to the command's
 *     overloads with bindCommandOverloads, which says which token is which argument. The command after
 *     "run", or after an old execute's position, is upgraded as a command of its own, so wrapping an old
 *     form in execute can't hide it.
 *   - Before 1.19.70, block arguments took a data value. Those overloads are derived from the current
 *     ones (oldBlockOverloads): block ids aren't checked against today's list, and block states may be a
 *     data value instead. The old reading says what the command did; the rewrite has to say the same.
 *   - The result has to bind to the current overloads, and a vanilla block's states have to exist for
 *     that block, or the line is left for review. So are commands Minecraft no longer knows.
 *
 * WHAT IT REWRITES
 *   - execute <target> <x y z> [detect <x y z> <block> <data>] <command>
 *       -> execute as <target> at @s [positioned <x y z>] [if block <x y z> <block>] run <command>
 *     The old form ran the command once per target, at the target's position plus the offset, and detect
 *     tested a block relative to that position; as, at, positioned, and if block do the same. Nested old
 *     executes join into one chain. Local (^) coordinates are left for review.
 *   - Block data values, through LegacyBlockData.ts. Without a data value, a placed block meant data
 *     value 0, and a tested block only maps when its id has one variant.
 *   - Block states written with ":" become "=".
 */

import { commandParser } from "../langcore/mcfunction/CommandParser";
import {
  bindCommandOverloads,
  getCoordinateComponents,
  getLegacyExecuteCommandIndex,
  getMatchOverloads,
  IOverloadBinding,
  isOpenEnum,
  toMatchTokens,
} from "../langcore/mcfunction/CommandOverloadMatcher";
import { findCommand, getBedrockKnowledge, isCommandEnumValue } from "../knowledge/BedrockKnowledge";
import { compareBedrockVersions as compareVersions } from "../knowledge/BedrockKnowledgeBuilder";
import { IKnowledgeCommand, IKnowledgeCommandOverload, IKnowledgeCommandParam } from "../knowledge/IBedrockKnowledge";
import {
  CommandChangeId,
  commandChangesBetween,
  commandChangeVersion,
  holdsAfter,
  BAD_LINE_FAILS_FUNCTION_FROM,
  CustomIdKind,
  ICommandContext,
  ICommandLevel,
  ICommandVersionChange,
} from "./CommandVersionChanges";
import {
  BlockStateValue,
  formatModernBlock,
  IModernBlock,
  isSingleVariantBlock,
  isUnsplitBlock,
  modernBlockFor,
  vanillaBlockId,
} from "./LegacyBlockData";

export type CommandUpgradeKind = "unchanged" | "equivalent" | "manualReview";

export interface ICommandUpgradeResult {
  kind: CommandUpgradeKind;
  /** The line, rewritten when kind is "equivalent". */
  text: string;
  /** What changed (equivalent), or why the line is left as it is (manualReview). */
  reasons: string[];
}

export interface ICommandVersionRange {
  /** The pack's min_engine_version now; for a command block, its saved command version, for messages. */
  from: string;
  /** The version it would move to. */
  to: string;
  /**
   * The changes the command crosses. Defaults to commandChangesBetween(from, to). Command blocks pass their own,
   * because a block's command version is a number, not a min_engine_version (CommandBlockVersions.ts).
   */
  changes?: readonly ICommandVersionChange[];
  /** What holds the command, for the wording of reasons: a function line (the default) or a command block. */
  holder?: "function" | "commandBlock";
  /**
   * The release hold entries compare the old version against (ICommandVersionChange.affects). Defaults to `from`.
   * A command block's `from` is its Version number, so it passes a release it's known to predate
   * (CommandBlockVersions.ts commandBlockReleaseBound), which errs toward holding.
   */
  releaseFrom?: string;
}

/** Commands whose block arguments took a data value before 1.19.70. */
const BLOCK_COMMANDS = new Set(["setblock", "fill", "clone", "testforblock"]);

/** Block arguments that place a block; every other block argument tests for one. */
const PLACED_BLOCK_PARAMS: Readonly<Record<string, string>> = { setblock: "tileName", fill: "tileName" };

const DATA_PARAM_SUFFIX = ":data";
/** Readings of one command beyond these aren't searched, and the line is held. */
const MAX_BINDINGS = 8;
const MAX_READINGS = 4;

const MAX_DEPTH = 16;
const ZERO_OFFSET = /^~[+-]?(?:0+(?:\.0*)?|\.0+)?$/;

class CommandHold extends Error {}

function hold(reason: string): never {
  throw new CommandHold(reason);
}

interface IToken {
  value: string;
  /** Offsets in the command's text; end is exclusive. */
  start: number;
  end: number;
}

interface ICommandTokens {
  name: string;
  args: IToken[];
  /** Whether the command started with "/". */
  slash: boolean;
}

interface IEdit {
  start: number;
  end: number;
  text: string;
}

interface IUpgradeState {
  range: ICommandVersionRange;
  changes: readonly ICommandVersionChange[];
  /** Hold entries newer than the target, which the newest grammar the commands are read with already has. */
  later: ICommandVersionChange[];
  context: ICommandContext;
  /** What was rewritten, for the report. */
  reasons: Set<string>;
}

function crosses(state: IUpgradeState, id: CommandChangeId) {
  return state.changes.some((c) => c.id === id);
}

const isCommandBlock = (state: IUpgradeState) => state.range.holder === "commandBlock";

/** The version the command runs at today, as reasons name it. */
function oldVersion(state: IUpgradeState) {
  return isCommandBlock(state) ? "the block's command version" : "the pack's version";
}

/** Why a command that doesn't run today is left as it is: rewriting it would make it start running. */
function notRunningToday(state: IUpgradeState) {
  return isCommandBlock(state) ? "so the block can't run it today." : "so this function may not load today.";
}

/** A command's tokens, with offsets into `text`. */
function tokenize(text: string): ICommandTokens | undefined {
  const parsed = commandParser.parseLine(text, 0);
  if (parsed.isComment || !parsed.command) return undefined;
  // parseLine trims the text and drops a leading "/", and its offsets start after them.
  const base = text.length - text.trimStart().length + (parsed.hasSlashPrefix ? 1 : 0);
  const args: IToken[] = [];
  let previous = -1;
  let offset = 0;
  for (const token of toMatchTokens(parsed.arguments.map((a) => a.value))) {
    if (token.argumentIndex !== previous) offset = base + parsed.arguments[token.argumentIndex].start;
    args.push({ value: token.value, start: offset, end: offset + token.value.length });
    offset += token.value.length;
    previous = token.argumentIndex;
  }
  return { name: parsed.command, args, slash: parsed.hasSlashPrefix };
}

function applyEdits(text: string, edits: IEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let result = text;
  let limit = text.length;
  for (const edit of sorted) {
    if (edit.end > limit) hold("Parts of it overlap, so it couldn't be rewritten.");
    result = result.substring(0, edit.start) + edit.text + result.substring(edit.end);
    limit = edit.start;
  }
  return result;
}

function findKnownCommand(tokens: ICommandTokens, state: IUpgradeState): IKnowledgeCommand {
  const name = tokens.name;
  if (tokens.slash || name.startsWith("/")) hold("A command in it starts with /, which isn't checked.");
  const command = findCommand(name.toLowerCase());
  if (!command) hold(`Minecraft ${state.range.to} doesn't know the command "${name}".`);
  return command;
}

function checkHolds(state: IUpgradeState, level: ICommandLevel) {
  for (const change of state.changes) {
    if (
      change.handling === "hold" &&
      change.affects?.(level, state.context, state.range.releaseFrom ?? state.range.from)
    ) {
      hold(`Changed in ${change.version}: ${change.summary}`);
    }
  }
  for (const change of state.later) {
    if (change.laterSyntax?.(level)) {
      hold(
        `Changed in ${change.version}, after ${state.range.to}: ${change.summary} Whether ${state.range.to} reads ` +
          "this command the way the upgrade does isn't known."
      );
    }
  }
}

/** Index after a three-part position starting at args[start], or -1. Packed positions such as ~~1~ count. */
function positionEnd(args: IToken[], start: number): number {
  let components = 0;
  let i = start;
  while (components < 3 && i < args.length) {
    const parts = getCoordinateComponents(args[i].value);
    if (!parts) return -1;
    components += parts.length;
    i++;
  }
  return components === 3 ? i : -1;
}

function span(text: string, args: IToken[], start: number, end: number) {
  return text.substring(args[start].start, args[end - 1].end);
}

function isZeroOffset(args: IToken[], start: number, end: number) {
  return args.slice(start, end).every((a) => getCoordinateComponents(a.value)!.every((c) => ZERO_OFFSET.test(c)));
}

// ---------------------------------------------------------------------------------------------------------
// Block arguments

interface IParsedState {
  key: string;
  value: BlockStateValue;
}

/** A block state array such as ["color"="red","age"=2]; undefined when it can't be read. */
function parseBlockStates(
  token: string
): { states: IParsedState[]; usesColon: boolean; usesEquals: boolean } | undefined {
  const inner = token.trim().slice(1, -1).trim();
  const states: IParsedState[] = [];
  let usesColon = false;
  let usesEquals = false;
  const entry = /^\s*"((?:[^"\\]|\\.)*)"\s*([:=])\s*("(?:[^"\\]|\\.)*"|true|false|-?\d+)\s*(?:,|$)/;
  let rest = inner;
  while (rest.length) {
    const match = entry.exec(rest);
    if (!match) return undefined;
    usesColon = usesColon || match[2] === ":";
    usesEquals = usesEquals || match[2] === "=";
    const raw = match[3];
    let value: BlockStateValue;
    let key: string;
    try {
      value = raw === "true" ? true : raw === "false" ? false : raw.startsWith('"') ? JSON.parse(raw) : parseInt(raw);
      key = JSON.parse(`"${match[1]}"`);
    } catch {
      return undefined;
    }
    states.push({ key, value });
    rest = rest.substring(match[0].length);
  }
  return { states, usesColon, usesEquals };
}

function formatBlockStates(states: IParsedState[]) {
  const value = (v: BlockStateValue) => (typeof v === "string" ? JSON.stringify(v) : String(v));
  return `[${states.map((s) => `${JSON.stringify(s.key)}=${value(s.value)}`).join(",")}]`;
}

/**
 * Checks block states as the target reads them: written with "=", and, for a vanilla block, states it has with
 * values they take (other namespaces define their own).
 */
function checkBlockStates(id: string, parsed: { states: IParsedState[]; usesColon: boolean }, state: IUpgradeState) {
  if (parsed.usesColon) hold(`Its block states use ":", which Minecraft ${state.range.to} doesn't read.`);
  const states = parsed.states;
  const bare = vanillaBlockId(id);
  if (bare === undefined) return;
  const vanilla = getBedrockKnowledge().vanilla;
  const block = vanilla.blocks.find((b) => b.name === bare || b.name === "minecraft:" + bare);
  if (!block) hold(`Minecraft ${state.range.to} doesn't know the block "${id}".`);
  for (const s of states) {
    const definition = vanilla.blockStates.find((d) => d.name === s.key);
    if (!block.states.includes(s.key) || !definition || !definition.values.includes(s.value)) {
      hold(
        `${bare} has no block state "${s.key}" with the value ${JSON.stringify(s.value)} in Minecraft ${state.range.to}.`
      );
    }
  }
}

/**
 * Overloads as they read before 1.19.70: any block id is accepted, and each block state array can be a data
 * value instead. `only` limits the change to some overloads (execute's block tests).
 */
function oldBlockOverloads(
  overloads: readonly IKnowledgeCommandOverload[],
  only: (o: IKnowledgeCommandOverload) => boolean = () => true
): IKnowledgeCommandOverload[] {
  const result: IKnowledgeCommandOverload[] = [];
  for (const overload of overloads) {
    if (!only(overload)) {
      result.push(overload);
      continue;
    }
    const anyBlock = overload.params.map(
      (p): IKnowledgeCommandParam => (p.type === "BLOCK" ? { ...p, enumName: undefined } : p)
    );
    result.push({ params: anyBlock });
    const withData = anyBlock.map((p, i): IKnowledgeCommandParam => {
      const previous = anyBlock[i - 1];
      return p.type === "BLOCK_STATE_ARRAY" && previous?.type === "BLOCK"
        ? { name: previous.name + DATA_PARAM_SUFFIX, type: "INT", optional: p.optional }
        : p;
    });
    if (withData.some((p, i) => p !== anyBlock[i])) result.push({ params: withData });
  }
  return result;
}

function isExecuteBlockTest(overload: IKnowledgeCommandOverload) {
  return overload.params[1]?.enumName === "Option_Condition_Block";
}

/**
 * The current block for an old block argument (before 1.19.70), or a hold. `data` is undefined when the
 * argument had none: a placed block then meant data value 0, and a tested block meant any variant.
 *   - LegacyBlockData maps the families whose data values are certain.
 *   - A placed block with data value 0, of any other vanilla id that Minecraft still knows with no block
 *     states, is that block: ids that were renamed or split away are gone from the block list, and the
 *     variant that kept a split group's id was always its data value 0 (stone, sand, dirt). A block test
 *     of such an id is held: current execute if block still reads a split group's id as the whole group
 *     (on a dedicated server, "if block ~ ~-1 ~ stone" matches granite, while the old "detect ~ ~-1 ~ stone
 *     0" didn't), so only SINGLE_VARIANT_BLOCKS and the split families' ids are tested.
 *   - "Any variant" (-1) of a single-variant block is that block in a test; anything else is held.
 *   - Other namespaces define their own blocks, which had no data values to map.
 */
/**
 * An old block data value as a number. Holds one Minecraft didn't read even at the pack's version, such as "+14"
 * (checked on a dedicated server), so a line that never ran isn't rewritten into one that does.
 */
function oldDataValue(token: string, state: IUpgradeState): number {
  if (!/^-?\d+$/.test(token) || !integersFit(token)) {
    hold(`The data value "${token}" isn't a number Minecraft reads, so the line doesn't run at ${oldVersion(state)}.`);
  }
  return parseInt(token);
}

function currentBlockFor(id: string, data: number | undefined, placed: boolean, state: IUpgradeState): IModernBlock {
  const bare = vanillaBlockId(id);
  if (bare === undefined) {
    if (data === undefined) return { name: id, states: [] };
    hold(`"${id} ${data}" gives a custom block a data value, and which of its states that meant isn't known.`);
  }
  if (data === undefined) {
    if (placed) data = 0;
    else if (isSingleVariantBlock(id)) return { name: id, states: [] };
    else {
      hold(
        `A test for "${id}" without a data value could match more than one variant at ${oldVersion(state)}, and a ` +
          "current block test matches one block."
      );
    }
  }
  if (data === -1) {
    if (!placed && isSingleVariantBlock(id)) return { name: id, states: [] };
    hold(`"${id} -1" meant any variant of ${id}, which a single current block can't express.`);
  }
  const mapped = modernBlockFor(id, data);
  if (mapped) return mapped;
  if (data === 0) {
    const known = getBedrockKnowledge().vanilla.blocks.find((b) => b.name === bare || b.name === "minecraft:" + bare);
    if (known && !known.states.length) {
      if (placed) return { name: id, states: [] };
      hold(
        `A current block test for "${id}" can also match blocks that were split from it, while "${id} 0" ` +
          "matched only this one."
      );
    }
  }
  hold(`There's no confirmed current block for "${id}" with data value ${data}.`);
}

/**
 * Edits for the block arguments of one binding. `oldReading` means the binding is to the overloads before
 * 1.19.70, so a block without data or states still has to be checked.
 */
function blockEdits(
  commandName: string,
  binding: IOverloadBinding,
  args: IToken[],
  state: IUpgradeState,
  oldReading: boolean
): IEdit[] {
  const edits: IEdit[] = [];
  binding.params.forEach((bound, i) => {
    if (bound.param.type !== "BLOCK") return;
    const block = args[bound.start];
    const next = binding.params[i + 1];
    const placed = PLACED_BLOCK_PARAMS[commandName] === bound.param.name;
    if (next?.param.name.endsWith(DATA_PARAM_SUFFIX)) {
      const dataToken = args[next.start];
      const text = formatModernBlock(currentBlockFor(block.value, oldDataValue(dataToken.value, state), placed, state));
      edits.push({ start: block.start, end: dataToken.end, text });
      state.reasons.add(`"${block.value} ${dataToken.value}" is now ${text}.`);
    } else if (next?.param.type === "BLOCK_STATE_ARRAY") {
      const token = args[next.start];
      const parsed = parseBlockStates(token.value) ?? hold(`The block states ${token.value} couldn't be read.`);
      if (oldReading && !placed && vanillaBlockId(block.value) !== undefined && !isUnsplitBlock(block.value)) {
        hold(
          `A test for "${block.value}" by block states could match more than one variant at ${oldVersion(state)}, ` +
            "and a current block test may not."
        );
      }
      if (parsed.usesEquals && crosses(state, "blockStateSyntax")) {
        hold(
          `It writes block states with "=", which ${oldVersion(state)} doesn't read (checked on a dedicated server), ` +
            (isCommandBlock(state) ? "so the block can't run it today." : "so the line doesn't run today.")
        );
      }
      if (parsed.usesColon && crosses(state, "blockStateSyntax")) {
        edits.push({ start: token.start, end: token.end, text: formatBlockStates(parsed.states) });
        state.reasons.add('Block states are written with "=" instead of ":".');
      }
    } else if (oldReading) {
      const text = formatModernBlock(currentBlockFor(block.value, undefined, placed, state));
      if (text !== block.value) {
        edits.push({ start: block.start, end: block.end, text });
        state.reasons.add(`"${block.value}" (data value 0) is now ${text}.`);
      }
    }
  });
  return edits;
}

/** Every way the tokens from `start` fill one of the overloads; holds rather than trust a truncated list. */
/**
 * Whether a binding fills the overload's parameters in order, leaving optional ones out only at the end. Minecraft
 * doesn't skip an optional parameter to fill a later one (on a dedicated server, give with components but no
 * amount, and playsound with a volume but no position, didn't load), while the binder tries every way. An execute
 * step is the exception: it can leave out its optional arguments and go straight on to the rest of the chain.
 */
function fillsInOrder(binding: IOverloadBinding): boolean {
  let next = 0;
  for (const bound of binding.params) {
    const index = binding.overload.params.indexOf(bound.param);
    if (index !== next && bound.param.type !== "EXECUTECHAINEDOPTION_0") return false;
    next = index + 1;
  }
  return true;
}

function bindAll(overloads: readonly IKnowledgeCommandOverload[], values: string[], start = 0): IOverloadBinding[] {
  const bindings = bindCommandOverloads(overloads, values, start, MAX_BINDINGS + 1, true).filter(fillsInOrder);
  if (bindings.length > MAX_BINDINGS) hold("It can be read too many ways to check.");
  return bindings;
}

/** The block ids a binding tests (block arguments that aren't placed) and the items it names. */
function testedIds(commandName: string, binding: IOverloadBinding, values: string[]): string[] {
  return binding.params
    .filter(
      (b) => b.param.type === "ITEM" || (b.param.type === "BLOCK" && PLACED_BLOCK_PARAMS[commandName] !== b.param.name)
    )
    .map((b) => values[b.start]);
}

/** The binding's edits, when every binding agrees on them; ambiguous tokens are left for review. */
function agreedEdits(editLists: IEdit[][]): IEdit[] {
  const first = JSON.stringify(editLists[0]);
  if (editLists.some((e) => JSON.stringify(e) !== first)) hold("It can be read more than one way.");
  return editLists[0];
}

/** Holds unless the command binds to the current overloads; checks vanilla block states while it's there. */
function checkCurrentSyntax(command: IKnowledgeCommand, text: string, state: IUpgradeState) {
  const args = tokenize(text)?.args ?? [];
  const bindings = bindAll(
    getMatchOverloads(command),
    args.map((a) => a.value)
  );
  if (!bindings.length) hold(`It doesn't match /${command.name}'s syntax in Minecraft ${state.range.to}.`);
  const problems = bindings.map((b) => strictProblem(b, args, text, state));
  const numeric = problems.find((p) => p?.numeric);
  if (numeric) hold(numeric.message);
  if (problems.every((p) => p)) hold(problems[0]!.message);
  for (const binding of bindings) {
    binding.params.forEach((bound, i) => {
      const next = binding.params[i + 1];
      if (bound.param.type === "BLOCK" && next?.param.type === "BLOCK_STATE_ARRAY") {
        const parsed = parseBlockStates(args[next.start].value);
        if (!parsed) hold(`The block states ${args[next.start].value} couldn't be read.`);
        checkBlockStates(args[bound.start].value, parsed, state);
      }
    });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Strict argument checks

/*
 * From BAD_LINE_FAILS_FUNCTION_FROM (1.16.0) a line Minecraft can't read stops the whole function loading; before
 * it the line is skipped and the rest runs (checked on a dedicated server). Binding treats selectors, JSON, and some
 * numbers as any token, so those arguments are checked too, and anything that might not parse at the target holds
 * the line. That applies whatever the pack's version: a line an old pack skips would stop the function, and a line
 * that parses at the pack's version but not at the target would too. A line that doesn't parse at either only
 * keeps an already broken function as it is.
 */

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
/** Whole numbers take no "+" sign: on a dedicated server "+5" stopped a current function loading. */
const INTEGER = /^-?\d+$/;
const RANGE = /^!?(?:-?\d+)?(?:\.\.(?:-?\d+)?)?$/;
/**
 * The range a float holds. On a dedicated server, 3.5e38 written out stopped a current function loading and 3.4e38
 * loaded, and so did 1e-46 written out; the smallest normal float is used as the lower limit.
 */
const FLOAT_MAX = 3.4028234663852886e38;
const FLOAT_MIN_NORMAL = 1.1754943508222875e-38;

/** Whether every number in a float argument (a value, an offset, or a position) fits a float. */
function floatsFit(text: string): boolean {
  for (const [n] of text.matchAll(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)/g)) {
    const size = Math.abs(parseFloat(n));
    // A nonzero literal can round to 0 in parseFloat, so its digits say whether it's zero.
    if (size > FLOAT_MAX || (/[1-9]/.test(n) && size < FLOAT_MIN_NORMAL)) return false;
  }
  return true;
}
/** A name, quoted or as one word, optionally negated with "!". */
const NAME = /^!?(?:"(?:[^"\\]|\\.)*"|[^\s"=,[\]{}]+)$/;
const GAME_MODES = /^!?(?:[0-3]|s|c|a|d|survival|creative|adventure|default|spectator)$/i;
const HASITEM_KEYS = new Set(["item", "data", "quantity", "location", "slot"]);
/**
 * Entity types a current function loads with that the EntityType command enum leaves out. Checked one by one
 * on a dedicated server; other ids the engine lists, such as agent and tripod_camera, stopped the function
 * loading.
 */
const RUNTIME_ENTITY_TYPES = new Set([
  "area_effect_cloud",
  "breeze_wind_charge_projectile",
  "dragon_fireball",
  "ender_pearl",
  "eye_of_ender_signal",
  "falling_block",
  "fireball",
  "fishing_hook",
  "item",
  "lingering_potion",
  "llama_spit",
  "ominous_item_spawner",
  "painting",
  "player",
  "shulker_bullet",
  "small_fireball",
  "thrown_trident",
  "villager_v2",
  "wither_skull",
  "wither_skull_dangerous",
  "zombie_villager_v2",
]);
/** The command enums that name entities, items, and blocks, which a pack's own definitions extend. */
const CUSTOM_ID_ENUMS: Readonly<Record<string, CustomIdKind>> = { EntityType: "entity", Item: "item", Block: "block" };
const COMPARE_OPERATORS = new Set(["<", "<=", "=", ">=", ">"]);
const SCORE_OPERATORS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "<", ">", "><"]);
const POSTFIX_NUMBER: Readonly<Record<string, RegExp>> = {
  postfix_l: /^-?\d+[lL]?$/,
  postfix_t: /^\d+[tT]?$/,
  postfix_s: /^\d+[sS]?$/,
  postfix_d: /^\d+[dD]?$/,
};

/**
 * Whether every whole number in the text fits a signed 32-bit integer, the range Minecraft reads integer arguments
 * in. Compared as digits, so a very long number doesn't lose precision first.
 */
function integersFit(text: string): boolean {
  for (const [, sign, digits] of text.matchAll(/([+-]?)(\d+)/g)) {
    const trimmed = digits.replace(/^0+(?=\d)/, "");
    const limit = sign === "-" ? "2147483648" : "2147483647";
    if (trimmed.length > limit.length || (trimmed.length === limit.length && trimmed > limit)) return false;
  }
  return true;
}

/**
 * The largest rotation a selector argument loads with. On a dedicated server, a count of 0, a negative level or
 * radius, and a rotation past these stopped a current function loading.
 */
const ROTATION_LIMITS: Readonly<Record<string, number>> = { rx: 90, rxm: 90, ry: 180, rym: 180 };

const isInteger = (value: string) => INTEGER.test(value) && integersFit(value);
const isRange = (value: string) => RANGE.test(value) && /\d/.test(value) && integersFit(value);

/** Splits on commas that aren't inside quotes, brackets, or braces; undefined when they don't balance. */
function splitTopLevel(text: string): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      if (--depth < 0) return undefined;
    } else if (c === "," && depth === 0) {
      parts.push(text.substring(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0 || quoted) return undefined;
  parts.push(text.substring(start));
  return parts;
}

/** The key=value entries of a "{...}" selector value, or undefined when it isn't one. */
function braceEntries(value: string): [string, string][] | undefined {
  const inner = /^\{([\s\S]*)\}$/.exec(value.trim())?.[1];
  if (inner === undefined) return undefined;
  if (!inner.trim()) return [];
  const entries: [string, string][] = [];
  for (const part of splitTopLevel(inner) ?? []) {
    const pair = /^\s*("(?:[^"\\]|\\.)*"|[^=\s]+)\s*=\s*([\s\S]*?)\s*$/.exec(part);
    if (!pair) return undefined;
    entries.push([pair[1], pair[2]]);
  }
  return entries.length ? entries : undefined;
}

/** An identifier in a namespace other than minecraft, which only a pack's definitions can make valid. */
function isCustomId(id: string): boolean {
  const colon = id.indexOf(":");
  return colon > 0 && id.substring(0, colon).toLowerCase() !== "minecraft";
}

/**
 * Whether an id names an entity, item, or block Minecraft knows: one in the command enum (or, for entities,
 * RUNTIME_ENTITY_TYPES), or a custom one a behavior pack in the input defines. On a dedicated server an id that's
 * neither, custom or not, stopped a current function loading.
 */
function isKnownId(kind: CustomIdKind, id: string, context: ICommandContext): boolean {
  if (isCustomId(id)) return !!context.definesId?.(kind, id);
  const enumName = Object.keys(CUSTOM_ID_ENUMS).find((name) => CUSTOM_ID_ENUMS[name] === kind)!;
  const bare = id.toLowerCase().replace(/^minecraft:/, "");
  return isCommandEnumValue(enumName, bare) || (kind === "entity" && RUNTIME_ENTITY_TYPES.has(bare));
}

function isHasItemCondition(value: string, context: ICommandContext): boolean {
  const entries = braceEntries(value);
  return (
    !!entries &&
    entries.some(([k]) => k === "item") &&
    // A slot without a location stopped a current function loading.
    (!entries.some(([k]) => k === "slot") || entries.some(([k]) => k === "location")) &&
    entries.every(([k, v]) => {
      if (!HASITEM_KEYS.has(k)) return false;
      if (k === "item")
        return NAME.test(v) && !v.startsWith("!") && isKnownId("item", v.replace(/^"|"$/g, ""), context);
      if (k === "data") return isInteger(v);
      if (k === "location") return isCommandEnumValue("EntityEquipmentSlot", v);
      return isRange(v);
    })
  );
}

/**
 * Whether a selector argument's value is one Minecraft reads. On a dedicated server, a bad score range, hasitem
 * key, haspermission value, or entity type made a current function fail to load.
 */
function isSelectorValue(key: string, value: string, context: ICommandContext): boolean {
  switch (key) {
    case "x":
    case "y":
    case "z":
      return NUMBER.test(value.replace(/^~/, "") || "0") && floatsFit(value);
    case "dx":
    case "dy":
    case "dz":
      return NUMBER.test(value) && floatsFit(value);
    case "r":
    case "rm":
      return NUMBER.test(value) && floatsFit(value) && !value.startsWith("-");
    case "rx":
    case "rxm":
    case "ry":
    case "rym":
      return NUMBER.test(value) && floatsFit(value) && Math.abs(parseFloat(value)) <= ROTATION_LIMITS[key];
    case "c":
      return isInteger(value) && parseInt(value) !== 0;
    case "l":
    case "lm":
      return isInteger(value) && !value.startsWith("-");
    case "m":
      return GAME_MODES.test(value);
    case "type":
      return isKnownId("entity", value.replace(/^!/, "").replace(/^"|"$/g, ""), context);
    case "name":
    case "family":
      return NAME.test(value);
    case "tag":
      return value === "" || value === "!" || NAME.test(value);
    case "scores":
      return (braceEntries(value) ?? [["", ""]]).every(([objective, range]) => NAME.test(objective) && isRange(range));
    case "hasitem": {
      const list = /^\[([\s\S]*)\]$/.exec(value.trim())?.[1];
      return list === undefined
        ? isHasItemCondition(value, context)
        : (splitTopLevel(list) ?? [""]).every((condition) => isHasItemCondition(condition, context));
    }
    case "haspermission":
      return (braceEntries(value) ?? [["", ""]]).every(
        ([permission, setting]) =>
          isCommandEnumValue("permission", permission) && /^(?:enabled|disabled)$/.test(setting)
      );
    default:
      // has_property depends on properties the pack's entities define, which aren't checked here.
      return false;
  }
}

/** Why a target (a selector, player name, or `*` where allowed) might not parse, or undefined. */
function targetProblem(token: string, wildcard: boolean, context: ICommandContext): string | undefined {
  if (!token.startsWith("@")) {
    if (token === "*") return wildcard ? undefined : `"*" isn't a target here.`;
    return NAME.test(token) ? undefined : `The name ${token} might not parse.`;
  }
  const match = /^@(a|e|p|r|s|n|initiator)(?:\[([\s\S]*)\])?$/.exec(token);
  if (!match) return `The selector ${token} might not parse.`;
  if (match[1] === "n") return "It uses @n, which older Minecraft versions don't have.";
  if (match[2] === undefined || match[2].trim() === "") return undefined;
  const entries = splitTopLevel(match[2]);
  if (!entries) return `The selector ${token} might not parse.`;
  for (const entry of entries) {
    const pair = /^\s*(\w+)\s*=\s*([\s\S]*?)\s*$/.exec(entry);
    if (!pair || !isSelectorValue(pair[1].toLowerCase(), pair[2], context)) {
      return `The selector argument "${entry.trim()}" might not parse.`;
    }
  }
  return undefined;
}

/**
 * The selectors in message text ("say hi @a[tag=x]"), each with its brackets. Only a selector variable that isn't
 * followed by a letter counts: on a dedicated server "say @here" loaded, and so did a "]" inside a quoted
 * selector value.
 */
function selectorsInText(text: string): string[] {
  const selectors: string[] = [];
  const start = /@(?:a|e|p|r|s|n|initiator)(?![\w])/g;
  let match;
  while ((match = start.exec(text))) {
    let end = match.index + match[0].length;
    if (text[end] === "[") {
      let depth = 0;
      let quoted = false;
      for (; end < text.length; end++) {
        const c = text[end];
        if (quoted) {
          if (c === "\\") end++;
          else if (c === '"') quoted = false;
        } else if (c === '"') quoted = true;
        else if (c === "[") depth++;
        else if (c === "]" && --depth === 0) break;
      }
      end++;
    }
    selectors.push(text.substring(match.index, end));
    start.lastIndex = end;
  }
  return selectors;
}

/** Whether text has a quote that isn't closed. */
function hasOpenQuote(text: string): boolean {
  let open = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') open = !open;
  }
  return open;
}

function strictSuffix(state: IUpgradeState) {
  if (isCommandBlock(state)) return "If it doesn't parse at the target's command version, the block stops running it.";
  return compareVersions(state.range.from, BAD_LINE_FAILS_FUNCTION_FROM) < 0
    ? `At the pack's version Minecraft skips a line it can't read, but from ${BAD_LINE_FAILS_FUNCTION_FROM} that ` +
        "line stops the whole function from loading."
    : "A line Minecraft can't read stops the whole function from loading.";
}

/** The path parameters that name a function (function's name, schedule's function). */
const FUNCTION_PARAMS = new Set(["name", "function"]);

/** Parameters Minecraft reads as numbers. */
const NUMERIC_PARAMS = new Set([
  "INT",
  "WILDCARDINT",
  "FULLINTEGERRANGE",
  "VAL",
  "RVAL",
  "POSITION",
  "POSITION_FLOAT",
  ...Object.keys(POSTFIX_NUMBER),
]);

interface IStrictProblem {
  message: string;
  /**
   * A token shaped like a number, in a numeric parameter, that Minecraft can't read (out of range, or a "+" on a
   * whole number). Minecraft reads such a token as a number whatever else the line could mean, so this holds the
   * line even when another reading (such as a name, or a skipped optional position) looks fine. A token that
   * isn't shaped like a number only rules out the reading that put it there.
   */
  numeric: boolean;
}

/** Whether a token is shaped like the number a numeric parameter reads, whatever its size or sign. */
function numberShaped(type: string, token: string): boolean {
  switch (type) {
    case "INT":
    case "WILDCARDINT":
      return /^[+-]?\d+$/.test(token);
    case "FULLINTEGERRANGE":
      return /^!?[+-]?\d*(?:\.\.[+-]?\d*)?$/.test(token) && /\d/.test(token);
    case "VAL":
      return NUMBER.test(token);
    case "RVAL":
      // Rotations take "~" offsets; a "^" token belongs to a position.
      return NUMBER.test(token.replace(/^~/, "") || "0");
    case "POSITION":
    case "POSITION_FLOAT":
      return true;
    default:
      return !!POSTFIX_NUMBER[type]?.test(token.replace(/^\+/, ""));
  }
}

/** Why one binding might not parse at the target, or undefined. */
function strictProblem(
  binding: IOverloadBinding,
  args: IToken[],
  text: string,
  state: IUpgradeState
): IStrictProblem | undefined {
  if (hasOpenQuote(text))
    return { message: `It has a quote that isn't closed. ${strictSuffix(state)}`, numeric: false };
  for (const bound of binding.params) {
    const token = args[bound.start]?.value ?? "";
    const rest = () => text.substring(args[bound.start].start).trim();
    let problem: string | undefined;
    switch (bound.param.type) {
      case "SELECTION":
      case "WILDCARDSELECTION":
        problem = targetProblem(token, bound.param.type === "WILDCARDSELECTION", state.context);
        break;
      case "MESSAGE_ROOT":
        problem = selectorsInText(rest())
          .map((selector) => targetProblem(selector, false, state.context))
          .find((p) => p);
        break;
      case "JSON_OBJECT":
      case "RAWTEXT":
        try {
          const value = JSON.parse(rest());
          if (!value || typeof value !== "object" || Array.isArray(value)) problem = "Its JSON isn't an object.";
        } catch {
          problem = "Its JSON doesn't parse.";
        }
        break;
      case "VAL":
        if (!NUMBER.test(token) || !floatsFit(token)) problem = `"${token}" isn't a number Minecraft can read.`;
        break;
      case "RVAL":
        if (!NUMBER.test(token.replace(/^~/, "") || "0") || !floatsFit(token)) {
          problem = `"${token}" isn't a number or ~ offset Minecraft can read.`;
        }
        break;
      case "POSITION":
      case "POSITION_FLOAT": {
        const position = args
          .slice(bound.start, bound.end)
          .map((a) => a.value)
          .join(" ");
        if (!floatsFit(position)) problem = `The position ${position} has a number outside the range Minecraft reads.`;
        break;
      }
      case "INT":
        if (!isInteger(token)) problem = `"${token}" isn't a whole number Minecraft can read.`;
        break;
      case "WILDCARDINT":
        if (token !== "*" && !isInteger(token)) problem = `"${token}" isn't a whole number Minecraft can read.`;
        break;
      case "FULLINTEGERRANGE":
        if (!isRange(token)) problem = `"${token}" isn't a score range Minecraft can read.`;
        break;
      case "COMPAREOPERATOR":
        if (!COMPARE_OPERATORS.has(token)) problem = `"${token}" isn't a comparison.`;
        break;
      case "OPERATOR":
        if (!SCORE_OPERATORS.has(token)) problem = `"${token}" isn't a score operation.`;
        break;
      case "PATHCOMMAND": {
        // function and schedule name a function; place's jigsaw pool is also a path, checked only when it runs.
        const name = token.replace(/^"|"$/g, "");
        if (FUNCTION_PARAMS.has(bound.param.name) && !state.context.functionExists?.(name)) {
          const where = isCommandBlock(state) ? "the structure's pack or a pack it depends on" : "this pack";
          problem = `It calls the function "${name}", which isn't in ${where}.`;
        }
        break;
      }
      default:
        if (
          POSTFIX_NUMBER[bound.param.type] &&
          (!POSTFIX_NUMBER[bound.param.type].test(token) || !integersFit(token))
        ) {
          problem = `"${token}" isn't a number with an allowed suffix.`;
        } else if (bound.param.enumName && !isOpenEnum(bound.param.enumName) && isCustomId(token)) {
          // Binding accepts any custom id for an enum of identifiers (blocks, items, entities, biomes, ...).
          const kind = CUSTOM_ID_ENUMS[bound.param.enumName];
          if (!kind || !state.context.definesId?.(kind, token)) {
            problem = `"${token}" isn't defined by a behavior pack in the input.`;
          }
        }
    }
    if (problem) {
      const type = bound.param.type;
      return {
        message: `${problem} ${strictSuffix(state)}`,
        numeric: NUMERIC_PARAMS.has(type) && numberShaped(type, token),
      };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------
// Commands

function upgradeLevel(text: string, state: IUpgradeState, depth: number): string {
  if (depth > MAX_DEPTH) hold("It nests commands too deeply to check.");
  const tokens = tokenize(text) ?? hold("It couldn't be read as a command.");
  const command = findKnownCommand(tokens, state);
  if (command.name === "execute") {
    if (crosses(state, "executeSyntax")) {
      const rewritten = formatChain(legacyExecuteChain(text, tokens, command, state, depth));
      checkCurrentExecute(command, rewritten, state);
      return rewritten;
    }
    return upgradeExecuteChain(text, tokens, command, state, depth);
  }

  const values = tokens.args.map((a) => a.value);
  const oldReading = BLOCK_COMMANDS.has(command.name) && crosses(state, "blockData");
  const overloads = oldReading ? oldBlockOverloads(getMatchOverloads(command)) : getMatchOverloads(command);
  const bindings = bindAll(overloads, values);
  const tested = bindings.length ? bindings.flatMap((b) => testedIds(command.name, b, values)) : undefined;
  checkHolds(state, { name: command.name, args: values, text, tested });
  let rewritten = text;
  if (BLOCK_COMMANDS.has(command.name)) {
    if (!bindings.length) hold(`It couldn't be read as /${command.name} at ${oldVersion(state)}.`);
    rewritten = applyEdits(
      text,
      agreedEdits(bindings.map((b) => blockEdits(command.name, b, tokens.args, state, oldReading)))
    );
  }
  checkCurrentSyntax(command, rewritten, state);
  return rewritten;
}

interface IExecuteChain {
  parts: string[];
  run: string;
}

function formatChain(chain: IExecuteChain) {
  return `execute ${chain.parts.join(" ")} run ${chain.run}`;
}

/** Rewrites an old execute (and old executes nested in it) as one current execute chain. */
function legacyExecuteChain(
  text: string,
  tokens: ICommandTokens,
  command: IKnowledgeCommand,
  state: IUpgradeState,
  depth: number
): IExecuteChain {
  if (depth > MAX_DEPTH) hold("It nests commands too deeply to check.");
  const args = tokens.args;
  const values = args.map((a) => a.value);
  const nestedIndex = getLegacyExecuteCommandIndex(command, values, true);
  if (nestedIndex < 0) {
    hold(
      `It uses execute syntax from 1.19.50 or later, which doesn't run at ${oldVersion(state)} (${state.range.from}), ` +
        notRunningToday(state)
    );
  }
  const nestedText = text.substring(args[nestedIndex].start);
  const nestedTokens = tokenize(nestedText) ?? hold("The command execute runs couldn't be read.");
  const nested = findKnownCommand(nestedTokens, state);
  checkHolds(state, {
    name: "execute",
    args: values.slice(0, nestedIndex),
    text,
    nested: nested.name,
    nestedArgs: nestedTokens.args.map((a) => a.value),
  });
  if (command.overloads.some((o) => o.params[0]?.enumName && isCommandEnumValue(o.params[0].enumName, values[0]))) {
    hold(`It targets a player named "${values[0]}", which current execute syntax would read as a subcommand.`);
  }

  const posEnd = positionEnd(args, 1);
  const position = span(text, args, 1, posEnd);
  if (position.includes("^")) hold("It uses local (^) coordinates in old execute syntax, which aren't checked.");
  const parts = [`as ${args[0].value}`, "at @s"];
  if (!isZeroOffset(args, 1, posEnd)) parts.push(`positioned ${position}`);

  if (posEnd < nestedIndex) {
    const detectEnd = positionEnd(args, posEnd + 1);
    const detectPosition = span(text, args, posEnd + 1, detectEnd);
    if (detectPosition.includes("^")) hold("It uses local (^) coordinates in execute detect, which aren't checked.");
    const block = args[detectEnd];
    const dataToken = args[detectEnd + 1];
    const blockText = formatModernBlock(
      currentBlockFor(block.value, oldDataValue(dataToken.value, state), false, state)
    );
    parts.push(`if block ${detectPosition} ${blockText}`);
    state.reasons.add(`"${block.value} ${dataToken.value}" is now ${blockText}.`);
  }
  state.reasons.add("Old execute syntax is now execute as <target> at @s … run.");

  if (nested.name === "execute") {
    const inner = legacyExecuteChain(nestedText, nestedTokens, nested, state, depth + 1);
    let innerParts = inner.parts;
    // "as @s at @s" right after "at @s" picks the same entity at the same place again.
    if (parts[parts.length - 1] === "at @s" && innerParts[0] === "as @s" && innerParts[1] === "at @s") {
      innerParts = innerParts.slice(2);
    }
    return { parts: [...parts, ...innerParts], run: inner.run };
  }
  return { parts, run: upgradeLevel(nestedText, state, depth + 1) };
}

interface IChainReading<T> {
  /** Token index of the command after "run", if there is one. */
  run?: number;
  /** What `describe` said about each step, in order. */
  parts: T[];
}

/**
 * The distinct readings of a complete execute chain: where its nested command starts, and what `describe`
 * says about each step's binding. Readings that come out the same are one reading, and each token index is
 * read once, so a step that binds two equivalent ways ("rotated as @s") doesn't multiply the work. More than
 * MAX_READINGS distinct readings holds the line.
 */
function readChain<T>(
  overloads: readonly IKnowledgeCommandOverload[],
  values: string[],
  describe: (binding: IOverloadBinding) => T[]
): IChainReading<T>[] {
  const memo = new Map<number, IChainReading<T>[]>();
  const readFrom = (start: number, depth: number): IChainReading<T>[] => {
    if (depth > MAX_DEPTH) hold("It nests execute subcommands too deeply to check.");
    const known = memo.get(start);
    if (known) return known;
    const readings = new Map<string, IChainReading<T>>();
    for (const binding of bindAll(overloads, values, start)) {
      const last = binding.params[binding.params.length - 1];
      const rests: IChainReading<T>[] =
        last?.param.type === "EXECUTECHAINEDOPTION_0"
          ? readFrom(last.start, depth + 1)
          : [{ run: last?.param.type === "CODEBUILDERARGS" ? last.start : undefined, parts: [] }];
      // A step whose chain can't be read isn't a reading, so it isn't described (which could hold the line).
      if (!rests.length) continue;
      const parts = describe(binding);
      for (const rest of rests) {
        const reading = { run: rest.run, parts: [...parts, ...rest.parts] };
        readings.set(JSON.stringify(reading), reading);
        if (readings.size > MAX_READINGS) hold("It can be read too many ways to check.");
      }
    }
    const result = Array.from(readings.values());
    memo.set(start, result);
    return result;
  };
  return readFrom(0, 0);
}

/** Token indexes of each block argument that has block states after it. */
function blockStatePairs(binding: IOverloadBinding): [number, number][] {
  const pairs: [number, number][] = [];
  binding.params.forEach((bound, i) => {
    const next = binding.params[i + 1];
    if (bound.param.type === "BLOCK" && next?.param.type === "BLOCK_STATE_ARRAY") pairs.push([bound.start, next.start]);
  });
  return pairs;
}

/** Upgrades the block tests in a current execute chain and the command it runs. */
function upgradeExecuteChain(
  text: string,
  tokens: ICommandTokens,
  command: IKnowledgeCommand,
  state: IUpgradeState,
  depth: number
): string {
  const values = tokens.args.map((a) => a.value);
  const oldReading = crosses(state, "blockData");
  const current = getMatchOverloads(command);
  const overloads = oldReading ? oldBlockOverloads(current, isExecuteBlockTest) : current;
  const readings = readChain(overloads, values, (b) => blockEdits("execute", b, tokens.args, state, oldReading));
  if (!readings.length) {
    if (getLegacyExecuteCommandIndex(command, values) >= 0) {
      hold(
        `It uses execute syntax from before 1.19.50, which doesn't run at ${oldVersion(state)} (${state.range.from}), ` +
          notRunningToday(state)
      );
    }
    hold("It couldn't be read as an execute command.");
  }
  if (readings.length > 1) hold("It can be read more than one way.");
  const { run, parts: edits } = readings[0];

  let nested: IKnowledgeCommand | undefined;
  if (run !== undefined) {
    const nestedText = text.substring(tokens.args[run].start);
    nested = findKnownCommand(tokenize(nestedText) ?? hold("The command execute runs couldn't be read."), state);
    edits.push({ start: tokens.args[run].start, end: text.length, text: upgradeLevel(nestedText, state, depth + 1) });
  }
  checkHolds(state, {
    name: "execute",
    args: values.slice(0, run ?? values.length),
    text,
    nested: nested?.name,
    nestedArgs: run === undefined ? undefined : values.slice(run + 1),
  });

  const rewritten = applyEdits(text, edits);
  checkCurrentExecute(command, rewritten, state);
  return rewritten;
}

/** Holds unless an execute chain binds to the current overloads; checks vanilla block states in its tests. */
function checkCurrentExecute(command: IKnowledgeCommand, text: string, state: IUpgradeState) {
  const args = tokenize(text)!.args;
  const values = args.map((a) => a.value);
  let numeric: string | undefined;
  const all = readChain(getMatchOverloads(command), values, (b): (string | [number, number])[] => {
    const problem = strictProblem(b, args, text, state);
    if (problem?.numeric) numeric ??= problem.message;
    return problem ? [problem.message] : blockStatePairs(b);
  });
  if (!all.length) hold(`It doesn't match /execute's syntax in Minecraft ${state.range.to}.`);
  if (numeric) hold(numeric);
  const readings = all.filter((r) => !r.parts.some((p) => typeof p === "string"));
  if (!readings.length) hold(all[0].parts.find((p): p is string => typeof p === "string")!);
  for (const [block, states] of readings.flatMap((r) => r.parts as [number, number][])) {
    const parsed = parseBlockStates(values[states]);
    if (!parsed) hold(`The block states ${values[states]} couldn't be read.`);
    checkBlockStates(values[block], parsed, state);
  }
}

/** A line split into what comes before the command (indentation, "/", spaces), the command, and what follows. */
function splitLine(line: string) {
  const prefix = /^\s*\/?\s*/.exec(line)![0];
  const body = line.substring(prefix.length);
  const trail = /\s*$/.exec(body)![0];
  return { prefix, core: body.substring(0, body.length - trail.length), trail };
}

/**
 * Each command in a line as a pack at `from` reads it: the line's command, then the command each execute
 * runs. Undefined when the line isn't a command, or one of them couldn't be read or isn't known.
 */
export function commandLevels(line: string, from: string): { name: string; args: string[] }[] | undefined {
  const { core } = splitLine(line);
  if (!core || core.startsWith("#")) return undefined;
  const state: IUpgradeState = { range: { from, to: from }, changes: [], later: [], context: {}, reasons: new Set() };
  const levels: { name: string; args: string[] }[] = [];
  const oldExecute = compareVersions(from, commandChangeVersion("executeSyntax")) < 0;
  const oldBlocks = compareVersions(from, commandChangeVersion("blockData")) < 0;
  try {
    let text = core;
    for (let depth = 0; depth <= MAX_DEPTH; depth++) {
      const tokens = tokenize(text) ?? hold("");
      const command = findKnownCommand(tokens, state);
      const values = tokens.args.map((a) => a.value);
      levels.push({ name: command.name, args: values });
      if (command.name !== "execute") return levels;
      let nestedIndex: number | undefined;
      if (oldExecute) {
        nestedIndex = getLegacyExecuteCommandIndex(command, values, true);
        if (nestedIndex < 0) return undefined;
      } else {
        const current = getMatchOverloads(command);
        const overloads = oldBlocks ? oldBlockOverloads(current, isExecuteBlockTest) : current;
        const readings = readChain(overloads, values, () => []);
        if (readings.length !== 1) return undefined;
        nestedIndex = readings[0].run;
      }
      if (nestedIndex === undefined) return levels;
      text = text.substring(tokens.args[nestedIndex].start);
    }
  } catch (e) {
    if (e instanceof CommandHold) return undefined;
    throw e;
  }
  return undefined;
}

/**
 * Checks one command or function line for a pack whose min_engine_version moves from range.from to range.to,
 * and rewrites it when the rewrite does the same thing. Blank lines and comments are unchanged.
 */
export function upgradeCommand(
  line: string,
  range: ICommandVersionRange,
  context: ICommandContext = {}
): ICommandUpgradeResult {
  const { prefix, core, trail } = splitLine(line);
  const unchanged: ICommandUpgradeResult = { kind: "unchanged", text: line, reasons: [] };
  if (!core || core.startsWith("#") || (!range.changes && compareVersions(range.from, range.to) >= 0)) return unchanged;

  // Even with no listed change in range, the command must still parse at the target.
  const state: IUpgradeState = {
    range,
    changes: range.changes ?? commandChangesBetween(range.from, range.to),
    later: holdsAfter(range.to),
    context,
    reasons: new Set(),
  };
  try {
    const upgraded = upgradeLevel(core, state, 0);
    if (upgraded === core) return unchanged;
    return { kind: "equivalent", text: prefix + upgraded + trail, reasons: Array.from(state.reasons) };
  } catch (e) {
    if (e instanceof CommandHold) return { kind: "manualReview", text: line, reasons: [e.message] };
    throw e;
  }
}
