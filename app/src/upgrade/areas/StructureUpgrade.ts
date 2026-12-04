// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Structures area: moves the command blocks in .mcstructure files to the target's command version, rewriting
 * each command where the result does the same thing, or leaves the block exactly as it was.
 *
 * WHY EACH BLOCK STANDS ALONE
 *   A command block stores the command version its command runs at (its Version tag), and keeps running by those
 *   rules whatever version its pack or world says, until someone edits it in game. So old blocks work today, and
 *   break when edited: saving the block moves it to the game's current version, where old syntax doesn't parse.
 *   Each block runs at its own version, so each is upgraded on its own; there's no all-or-nothing rule as there is
 *   for a pack's functions. Nor does FunctionUpgrade's hold for packs before 1.16.0 apply: it exists because one
 *   line a raised pack's game can't read stops its whole function loading, and a command block holds one command.
 *
 * THE RULE (conservative by default)
 *   A command block's Command and Version change only when:
 *     - the target has a known command block Version (CommandBlockVersions.ts commandBlockTarget), which needs it
 *       to be no newer than COMMAND_CHANGES_REVIEWED_THROUGH;
 *     - the block's saved Version is from 1 up to, but not including, the target's. Nothing ran at Version 0 on a
 *       dedicated server, and a block at the target's Version or newer is left alone (versions never go down). A
 *       block without a Version runs at the game's current version, so it's left alone too;
 *     - its Command and Version can be read: valid UTF-8, and one of each;
 *     - if it was saved before Version 7, its command uses no selector and no relative or local position:
 *       selectors measured from the block's corner then, and from its center since, and only the block's own
 *       origin was measured;
 *     - CommandUpgrader rewrites the command as `equivalent`, checked against every change between the two
 *       Versions (commandBlockChanges), and the forms the table lists as added after the target, since commands
 *       are read with the newest grammar (holdsAfter). A change at or before the target whose first Version isn't known always
 *       counts;
 *     - the rewritten command still fits in an NBT string.
 *   Then only the Command string and the Version int change (CommandBlockNbt.ts keeps every other byte), the
 *   finding is `equivalent`, and the structure goes on the playtest checklist. A command that needs no change is
 *   left at its Version: it already does the same at both, so moving it gains nothing. Anything else stays
 *   exactly as it was, as `manualReview` with the reason; the suggestion warns against editing it in game.
 *
 *   Commands in entities (command block minecarts) are never changed; one saved at an older Version is
 *   reported. Command blocks in worlds (a world's db folder) aren't read or changed. Every kept command's Version
 *   counts toward the report's minimum Minecraft version, and one newer than the target's gets a note.
 *
 * Commands are checked as functions are (CommandUpgrader.ts), with the same context: functions and custom ids
 * of the behavior pack the structure is in, and its dependencies (FunctionUpgrade.ts commandBlockContext). A
 * structure outside a behavior pack can be loaded with any packs, so a command in it that calls a function or uses a
 * custom id is held. As for functions, a pack outside the input with a function of the same name can change what
 * `execute … function` runs, so that needs the playtest.
 */

import UpgradeContext from "../UpgradeContext";
import { upgradeCommand } from "../CommandUpgrader";
import {
  blockPosition,
  CommandBlockNbtError,
  findStructureCommands,
  fitsInNbtString,
  ICommandHolder,
  ICommandHolderEdit,
  IStructureCommands,
  mayContainCommands,
  patchCommandHolders,
} from "../CommandBlockNbt";
import {
  commandBlockChanges,
  commandBlockRelease,
  commandBlockReleaseBound,
  commandBlockTarget,
  COMMAND_BLOCK_VERSIONS_MEASURED_ON,
  dependsOnPosition,
  ICommandBlockTarget,
  NEWEST_KNOWN_COMMAND_BLOCK_VERSION,
  SELECTOR_CENTER_VERSION,
} from "../CommandBlockVersions";
import { COMMAND_CHANGES_REVIEWED_THROUGH, ICommandContext } from "../CommandVersionChanges";
import { commandBlockContext, IInputFacts, inputFacts } from "./FunctionUpgrade";

const COMMAND_BLOCK_ID = "CommandBlock";

interface ITally {
  structures: number;
  blocks: number;
  upgraded: number;
  /** Already at the target's Version or newer. */
  newer: number;
  /** Below the target's Version, with a command that needs no change, or empty. */
  current: number;
}

function describe(holder: ICommandHolder, size: IStructureCommands["size"]): string {
  let where = holder.path;
  if (holder.kind === "block" && holder.blockIndex !== undefined && size) {
    where = `command block at ${blockPosition(holder.blockIndex, size).join(" ")}`;
  } else if (holder.kind === "entity") {
    where = `${holder.id ?? "entity"} (${holder.path})`;
  }
  return holder.customName ? `${where} ("${holder.customName}")` : where;
}

const KEEP_SUGGESTION =
  "Don't edit this command block in game: saving it there moves it to the current command version, where its " +
  "command can act differently or stop working. To change it, rewrite the command for the target by hand and " +
  "test it, or move it into a function and run that with /function.";

const RESAVE_SUGGESTION =
  "Load the structure in Minecraft and save it again with /structure save, check the block's command there, then " +
  "upgrade again.";

/** Why a block can't be upgraded before its command is even checked, and what to do, or undefined. */
function precheck(
  holder: ICommandHolder,
  target: ICommandBlockTarget
): { message: string; suggestion: string } | undefined {
  if (holder.unreadable)
    return { message: `${holder.unreadable} It was left as it is.`, suggestion: RESAVE_SUGGESTION };
  const version = holder.version!;
  if (version <= 0) {
    return {
      message:
        `It's saved at command version ${version}, where no command ran on a dedicated server ` +
        `(${COMMAND_BLOCK_VERSIONS_MEASURED_ON}), so it does nothing today. It was left as it is.`,
      suggestion:
        "If the block should run its command, open it in game, check the command works at the current version, and " +
        "save it there.",
    };
  }
  if (version < SELECTOR_CENTER_VERSION && dependsOnPosition(holder.command!)) {
    return {
      message:
        `It's saved at command version ${version}, when selectors measured from the block's corner; from version ` +
        `${SELECTOR_CENTER_VERSION} they measure from its center (checked on a dedicated server). Its command uses ` +
        `a selector or a relative position, so at command version ${target.version} it could act on different ` +
        "entities or places. It was left as it is.",
      suggestion: KEEP_SUGGESTION,
    };
  }
  return undefined;
}

/** Plans the edit for one command block, or records why it's left as it is. */
function planBlock(
  ctx: UpgradeContext,
  path: string,
  holder: ICommandHolder,
  size: IStructureCommands["size"],
  target: ICommandBlockTarget,
  context: ICommandContext,
  tally: ITally
): ICommandHolderEdit | undefined {
  const to = ctx.options.target.version;
  const location = describe(holder, size);
  const problem = precheck(holder, target);
  if (problem) {
    ctx.add({ area: "structures", kind: "manualReview", path, location, before: holder.command, ...problem });
    return undefined;
  }

  const saved = holder.version!;
  const result = upgradeCommand(
    holder.command!,
    {
      from: String(saved),
      to,
      changes: commandBlockChanges(saved, to),
      holder: "commandBlock",
      // Every block that gets this far is below the target's Version, so some measured change bounds it.
      releaseFrom: commandBlockReleaseBound(saved) ?? to,
    },
    context
  );
  if (result.kind === "unchanged") {
    tally.current++;
    return undefined;
  }
  if (result.kind === "manualReview") {
    ctx.add({
      area: "structures",
      kind: "manualReview",
      path,
      location,
      before: holder.command,
      message:
        `Left as it is, at command version ${saved}, because it can't be shown to work the same at ${to}. ` +
        result.reasons[0],
      suggestion: KEEP_SUGGESTION,
    });
    return undefined;
  }

  if (!fitsInNbtString(result.text)) {
    ctx.add({
      area: "structures",
      kind: "manualReview",
      path,
      location,
      before: holder.command,
      message: `Left as it is: in current syntax its command is longer than a command block can store.`,
      suggestion: KEEP_SUGGESTION,
    });
    return undefined;
  }

  tally.upgraded++;
  ctx.add({
    area: "structures",
    kind: "equivalent",
    path,
    location,
    before: holder.command,
    after: result.text,
    message:
      `Moved from command version ${saved} to ${target.version}, which Minecraft ${target.release} and later run. ` +
      result.reasons.join(" "),
  });
  return { holder, command: result.text, version: target.version };
}

function reportEntity(ctx: UpgradeContext, path: string, holder: ICommandHolder, size: IStructureCommands["size"]) {
  const keeps =
    holder.version === undefined
      ? "It keeps running as before."
      : `It keeps running at command version ${holder.version}, as before.`;
  ctx.add({
    area: "structures",
    kind: "manualReview",
    path,
    location: describe(holder, size),
    before: holder.command,
    message: `Commands in entities, such as command block minecarts, aren't upgraded. ${keeps}`,
    suggestion: KEEP_SUGGESTION,
  });
}

/**
 * Counts the client version each saved command needs (the release of the newest measured change its Version has),
 * whether or not the upgrade changes it, and returns the newest Version.
 */
function requireSavedVersions(ctx: UpgradeContext, holders: ICommandHolder[]): number {
  let newest = 0;
  for (const holder of holders) {
    if (holder.unreadable || holder.version === undefined || !holder.command?.trim()) continue;
    const release = commandBlockRelease(holder.version);
    if (release) ctx.requireClient(release);
    newest = Math.max(newest, holder.version);
  }
  return newest;
}

/** Notes commands saved at a Version newer than the target's, which the upgrade never lowers. */
function noteNewerVersions(ctx: UpgradeContext, path: string, newest: number, target: ICommandBlockTarget) {
  if (newest <= target.version) return;
  const release = commandBlockRelease(newest)!;
  const unknown =
    newest > NEWEST_KNOWN_COMMAND_BLOCK_VERSION
      ? `, newer than any Creator Tools knows (${NEWEST_KNOWN_COMMAND_BLOCK_VERSION} is the newest it has checked)`
      : "";
  ctx.notes.push(
    `${path} has commands saved at command version ${newest}${unknown}, newer than ${ctx.options.target.version}'s ` +
      `(${target.version}). The upgrade never lowers a version, so they stay, and players need Minecraft ${release} ` +
      "or later."
  );
}

async function upgradeStructure(
  ctx: UpgradeContext,
  path: string,
  target: ICommandBlockTarget | undefined,
  inputs: IInputFacts,
  tally: ITally
) {
  let bytes: Uint8Array;
  try {
    bytes = await ctx.source.readBytes(path);
  } catch {
    ctx.notes.push(`${path} couldn't be read, so its command blocks weren't checked. It's copied unchanged.`);
    return;
  }
  if (!mayContainCommands(bytes)) return;

  let found: IStructureCommands;
  try {
    found = findStructureCommands(bytes);
  } catch (e) {
    if (!(e instanceof CommandBlockNbtError)) throw e;
    ctx.add({
      area: "structures",
      kind: "manualReview",
      path,
      message: `It may have command blocks, but it couldn't be read as a structure (${e.message}), so they weren't checked. It's copied unchanged.`,
      suggestion: "Load it in Minecraft and save it again with /structure save, then upgrade again.",
    });
    return;
  }

  const blocks = found.holders.filter((h) => h.kind === "block" && h.id === COMMAND_BLOCK_ID);
  const newest = requireSavedVersions(ctx, found.holders);
  if (target) noteNewerVersions(ctx, path, newest, target);
  const stale = (h: ICommandHolder) =>
    !!h.unreadable || (h.version !== undefined && (!target || h.version < target.version) && !!h.command?.trim());
  if (!blocks.length && !found.holders.some((h) => h.kind === "entity" && stale(h))) return;
  tally.structures++;
  tally.blocks += blocks.length;

  if (!target) {
    if (blocks.some(stale)) {
      ctx.add({
        area: "structures",
        kind: "blocked",
        path,
        message:
          `Creator Tools knows the command changes up to Minecraft ${COMMAND_CHANGES_REVIEWED_THROUGH}, and ` +
          `${ctx.options.target.version} is newer, so this structure's command blocks stay as they are.`,
        suggestion: `Upgrade to ${COMMAND_CHANGES_REVIEWED_THROUGH} instead, or use a newer Creator Tools.`,
      });
    }
    return;
  }

  const context = await commandBlockContext(ctx, ctx.packFor(path), inputs);
  const edits: ICommandHolderEdit[] = [];
  for (const holder of found.holders) {
    if (!stale(holder)) {
      if (holder.kind === "block" && holder.id === COMMAND_BLOCK_ID) {
        if (holder.version !== undefined && holder.version >= target.version) tally.newer++;
        else tally.current++;
      }
      continue;
    }
    if (holder.kind === "entity") {
      reportEntity(ctx, path, holder, found.size);
    } else if (holder.id === COMMAND_BLOCK_ID) {
      const edit = planBlock(ctx, path, holder, found.size, target, context, tally);
      if (edit) edits.push(edit);
    }
  }
  if (!edits.length) return;

  ctx.writeBytes(path, patchCommandHolders(bytes, edits));
  ctx.requireClient(target.release);
  ctx.checklist.add(
    `Load ${path} with /structure load, trigger its upgraded command blocks, and check they do what they did before.`
  );
}

/** Upgrades the command blocks in every .mcstructure file in the input (see the rule above). */
export async function upgradeStructures(ctx: UpgradeContext) {
  const target = commandBlockTarget(ctx.options.target.version);
  const inputs = inputFacts(ctx);
  const tally: ITally = { structures: 0, blocks: 0, upgraded: 0, newer: 0, current: 0 };
  for (const path of ctx.filesUnder("", ".mcstructure")) {
    await upgradeStructure(ctx, path, target, inputs, tally);
  }
  if (tally.blocks && target) {
    const review = tally.blocks - tally.upgraded - tally.newer - tally.current;
    ctx.notes.push(
      `Checked ${tally.blocks} command block${tally.blocks === 1 ? "" : "s"} in ${tally.structures} ` +
        `structure${tally.structures === 1 ? "" : "s"}: ${tally.upgraded} moved to command version ` +
        `${target.version}, ${tally.newer} already at that version or newer, ${tally.current} needed no change, ` +
        `and ${review} ${review === 1 ? "is" : "are"} listed for review.`
    );
  }
}
