// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * CommandSegments - the commands a command line actually runs: the line's own command, then each
 * command nested after a grammar-confirmed "execute ... run" (or legacy "execute <target> <x> <y> <z>").
 * Words inside free text (for example "say scoreboard objectives add x dummy") are never segments, so
 * indexers and reference search can anchor patterns to real command boundaries.
 */

import { findCommand } from "../../knowledge/BedrockKnowledge";
import { commandParser, ICommandArgument } from "./CommandParser";
import { findExecuteRunTokenIndex, getLegacyExecuteCommandIndex, toMatchTokens } from "./CommandOverloadMatcher";

const MAX_SEGMENT_DEPTH = 16;

export interface ICommandSegment {
  /** Command text from its name to the end of the source, so it includes any nested command. */
  text: string;
  /** Offset of text[0] in the original source string. */
  offset: number;
  /** Command name, lowercased and without "/". */
  name: string;
  /** Length of this command's own text, before a nested command (text.length when there is none). */
  ownLength: number;
  /** This command's own arguments, with offsets relative to text. */
  args: ICommandArgument[];
}

/** Index of the argument that starts the command nested in an execute chain, or -1. */
function findNestedCommandArgument(args: ICommandArgument[]): number {
  const execute = findCommand("execute");
  if (!execute) return -1;
  const tokens = toMatchTokens(args.map((a) => a.value));
  const values = tokens.map((t) => t.value);
  let next = getLegacyExecuteCommandIndex(execute, values);
  if (next < 0) {
    const run = findExecuteRunTokenIndex(execute, values);
    if (run >= 0) next = run + 1;
  }
  const token = next >= 0 ? tokens[next] : undefined;
  // A token split from a selector (such as "@s[...]x") does not start a whole argument.
  return token && args[token.argumentIndex].value === token.value ? token.argumentIndex : -1;
}

/** The commands executed by one command string, outermost first. Comments and blank text yield none. */
export function getExecutedCommandSegments(command: string, offset = 0, depth = 0): ICommandSegment[] {
  let start = command.length - command.trimStart().length;
  if (command[start] === "/") start++;
  const text = command.substring(start).trimEnd();
  if (!text || depth > MAX_SEGMENT_DEPTH) return [];
  const parsed = commandParser.parseLine(text, 0);
  if (parsed.isComment || parsed.hasSlashPrefix || !parsed.command) return [];

  const name = parsed.command.toLowerCase();
  const nested = findCommand(name)?.name === "execute" ? findNestedCommandArgument(parsed.arguments) : -1;
  if (nested < 0) {
    return [{ text, offset: offset + start, name, ownLength: text.length, args: parsed.arguments }];
  }
  const nestedStart = parsed.arguments[nested].start;
  return [
    {
      text,
      offset: offset + start,
      name,
      ownLength: nestedStart,
      args: parsed.arguments.slice(0, nested),
    },
    ...getExecutedCommandSegments(text.substring(nestedStart), offset + start + nestedStart, depth + 1),
  ];
}
