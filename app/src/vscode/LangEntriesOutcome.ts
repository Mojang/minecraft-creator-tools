// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Decides whether "Add missing localization entries" applies its edit and how it describes the result, after the
 * client has dropped planned keys the editor text already has. Registering a language in texts/languages.json is
 * worth applying on its own: Minecraft ignores a complete .lang file whose language isn't listed there.
 */
export function describeLangEntriesOutcome(
  added: number,
  registeredLanguages: string[]
): { apply: boolean; summary: string } {
  const languages = [...new Set(registeredLanguages)].sort().join(", ");
  if (added <= 0 && languages.length === 0) {
    return { apply: false, summary: "Every custom entity, block, and item already has a localized name" };
  }
  if (languages.length === 0) {
    return { apply: true, summary: `Added ${added} localization entries` };
  }
  if (added <= 0) {
    return {
      apply: true,
      summary: `No localization entries were missing, but ${languages} wasn't in languages.json, so it was registered there`,
    };
  }
  return { apply: true, summary: `Added ${added} localization entries and registered ${languages} in languages.json` };
}
