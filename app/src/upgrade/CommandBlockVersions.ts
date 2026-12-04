// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * CommandBlockVersions - what a command block's saved Version number means, for upgrading command blocks in
 * structures (areas/StructureUpgrade.ts).
 *
 * A command block stores the command version its command runs at (the Version tag). It keeps running by those
 * rules, whatever version its pack or world says, until someone edits it in game; then it takes the game's
 * current version. So old command blocks keep working, and break only when they're edited.
 *
 * WHERE THE NUMBERS COME FROM
 *   They aren't documented, so each one was measured on Bedrock Dedicated Server 1.26.66.1, a hotfix of 1.26.60.
 *   Command blocks loaded from .mcstructure files with every Version from 0 to 70 ran one probe command each, and
 *   their LastOutput, saved back with /structure save, showed whether the command parsed and what it did.
 *   - The server saves Version 55 for a new command block, and for one loaded without a Version tag. It keeps any
 *     other Version it loads (0, 10, and 1000 came back unchanged).
 *   - At Version 0 nothing parsed, not even setblock. Above 55, current execute syntax didn't parse either, so a
 *     Version the server doesn't know isn't safe to write. Only Versions from 1 up to the target's are changed.
 *   - FIRST_COMMAND_BLOCK_VERSIONS: the first Version with each change in CommandVersionChanges.ts that a probe
 *     could show. The old form worked up to the Version before, and the new form from it.
 *   - Selectors measured positions (r and rm, and x, y, and z with ~) from the block's corner at Versions 1 to 6,
 *     and from its center from 7 (SELECTOR_CENTER_VERSION). Positions outside selectors, such as summon ~ ~1 ~,
 *     used the center at every Version.
 *   - A change is only in effect from the Version where every part of it is: summon parsed a rotation from 31, but
 *     an entity it summoned through execute faced the executor's way at 24 to 31, as 1.19.40 to 1.19.60 packs do,
 *     and the default direction from 32. Hold entries that depend on the old version get a release the block is
 *     known to predate (commandBlockReleaseBound), since a Version doesn't name its release.
 *
 * HOW THE UPGRADE USES THEM
 *   - commandBlockTarget(target): the Version an upgraded block gets, the first Version of the newest measured
 *     change at or before the target. Every change at or before the target is in effect there, and any client of
 *     the target release or later understands it, since that release shipped the change. For 1.26.60 it's 55,
 *     what the server writes.
 *   - commandBlockChanges(saved, target): the changes a block crosses when it moves from `saved` to that Version.
 *     A change at or before the target whose first Version isn't known always counts, so a command it affects is
 *     left as it is. A change after the target is in effect at neither Version.
 *   Versions only ever go up: a block already at the target's Version or newer is left alone.
 */

import { compareBedrockVersions } from "../knowledge/BedrockKnowledgeBuilder";
import {
  COMMAND_CHANGES_REVIEWED_THROUGH,
  COMMAND_VERSION_CHANGES,
  CommandChangeId,
  ICommandVersionChange,
} from "./CommandVersionChanges";

/** The dedicated server the numbers were measured on. */
export const COMMAND_BLOCK_VERSIONS_MEASURED_ON = "1.26.66.1";

/** From this Version, selectors measure from the block's center; before it, from its corner. */
export const SELECTOR_CENTER_VERSION = 7;

/**
 * The first command block Version with each change, where a probe could show it. Not listed: clone's 1.17.0
 * change (the notes don't say what changed), formatted text's % handling (output text only), and three changes
 * that didn't depend on the Version at all on this server: old recipe syntax, a message over 512 characters, and
 * a biome without its namespace failed at every Version. Those count as crossed by every block, so a command
 * they affect is left as it is.
 */
export const FIRST_COMMAND_BLOCK_VERSIONS: Readonly<Partial<Record<CommandChangeId, number>>> = {
  locateStructure: 21,
  executeSyntax: 25,
  blockData: 29,
  selectorVolume: 30,
  // summon parsed a rotation from 31, but an entity summoned through execute faced its executor at 24 to 31 and
  // the default direction from 32, so the whole change is in effect from 32.
  summonRotation: 32,
  blockStateSyntax: 35,
  executeFunctionPosition: 35,
  damageCause: 38,
  groupNameTests: 43,
  timeMarkers: 55,
};

export interface ICommandBlockTarget {
  /** The Version an upgraded command block gets. */
  version: number;
  /** The release whose change that Version is the first with, so the oldest Minecraft that understands it. */
  release: string;
}

/**
 * The Version to give command blocks upgraded to `target`, or undefined when the target is newer than the command
 * changes Creator Tools has reviewed, or older than every measured change.
 */
export function commandBlockTarget(target: string): ICommandBlockTarget | undefined {
  if (compareBedrockVersions(target, COMMAND_CHANGES_REVIEWED_THROUGH) > 0) return undefined;
  let best: ICommandBlockTarget | undefined;
  for (const change of COMMAND_VERSION_CHANGES) {
    const first = FIRST_COMMAND_BLOCK_VERSIONS[change.id];
    if (first === undefined || compareBedrockVersions(change.version, target) > 0) continue;
    if (!best || first > best.version) best = { version: first, release: change.version };
  }
  return best;
}

/** The changes a command block saved at Version `saved` crosses when it's upgraded to `target`. */
export function commandBlockChanges(saved: number, target: string): ICommandVersionChange[] {
  return COMMAND_VERSION_CHANGES.filter((change) => {
    if (compareBedrockVersions(change.version, target) > 0) return false;
    const first = FIRST_COMMAND_BLOCK_VERSIONS[change.id];
    return first === undefined || saved < first;
  });
}

/**
 * Whether a command could depend on where it runs from, for blocks saved before SELECTOR_CENTER_VERSION: any
 * selector (also escaped in JSON as \u0040), or any relative or local coordinate. Only the block's own origin was
 * measured, so a selector or position read from an entity inside execute could have changed too. It errs toward
 * true: text inside messages and JSON counts, since it's only used to leave a block as it is.
 */
export function dependsOnPosition(command: string): boolean {
  return /@(?:a|e|p|r|s|n|initiator)(?!\w)|\\u0040|[~^]/i.test(command);
}

/**
 * The release a command block's Version belongs to at the earliest: the release of the newest measured change it
 * already has. Undefined when it has none, or the Version is below 1.
 */
export function commandBlockRelease(version: number): string | undefined {
  let best: { version: number; release: string } | undefined;
  for (const change of COMMAND_VERSION_CHANGES) {
    const first = FIRST_COMMAND_BLOCK_VERSIONS[change.id];
    if (first === undefined || first > version || version < 1) continue;
    if (!best || first > best.version) best = { version: first, release: change.version };
  }
  return best?.release;
}

/**
 * A release a command block saved at `version` is known to predate: the release of the first measured change its
 * Version doesn't have yet. Hold rules that depend on the old version compare against it, which errs toward holding.
 * Undefined when the Version already has every measured change.
 */
export function commandBlockReleaseBound(version: number): string | undefined {
  let bound: { version: number; release: string } | undefined;
  for (const change of COMMAND_VERSION_CHANGES) {
    const first = FIRST_COMMAND_BLOCK_VERSIONS[change.id];
    if (first === undefined || first <= version) continue;
    if (!bound || first < bound.version) bound = { version: first, release: change.version };
  }
  return bound?.release;
}

/** The newest Version the measurements cover: what the server wrote. */
export const NEWEST_KNOWN_COMMAND_BLOCK_VERSION = 55;
