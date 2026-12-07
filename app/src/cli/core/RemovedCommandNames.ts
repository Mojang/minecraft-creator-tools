// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Root command names `mct` no longer has, with the command that replaced each one. They're unknown
 * commands, but the unknown-command error (formatUnknownCommandError in CommandHelpWriter.ts) names
 * the replacement, so a script that still calls an old name learns what to run instead. Fuzzy
 * suggestions can't do that for short names such as `rm`.
 *
 * Each replacement takes the same arguments and flags as the name it replaced. CommandRegistry
 * refuses to register a root command, root alias, or group that reuses one of these names.
 */
export const REMOVED_COMMAND_NAMES: Readonly<Record<string, string>> = {
  rendermodel: "render model",
  rm: "render model",
  renderstructure: "render structure",
  renstruct: "render structure",
  renderst: "render structure",
  rendervanilla: "render vanilla",
  rv: "render vanilla",
  renderbatch: "render batch",
  rb: "render batch",
  exportaddon: "export addon",
  exportworld: "export world",
};

/** The command that replaced a removed root command name, or undefined for any other name. */
export function getRemovedCommandReplacement(name: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(REMOVED_COMMAND_NAMES, name) ? REMOVED_COMMAND_NAMES[name] : undefined;
}
