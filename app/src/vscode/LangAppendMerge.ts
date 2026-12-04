// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { parseLangFile } from "../langcore/lang/LangLanguage";

/**
 * Reconciles planned .lang entries with the file's current text. The server plans entries from its index,
 * so a key added since (for example, an unsaved edit) is dropped rather than appended a second time.
 * Returns the text to insert at the end of the file (empty when nothing is left) and how many entries it adds.
 */
export function mergeLangAppend(currentText: string, plannedText: string): { text: string; insertedCount: number } {
  const existing = new Set(parseLangFile(currentText).entries.map((e) => e.key.trim()));
  const kept = parseLangFile(plannedText)
    .entries.filter((e) => !existing.has(e.key.trim()))
    .map((e) => `${e.key}=${e.value}`);
  if (kept.length === 0) {
    return { text: "", insertedCount: 0 };
  }
  const eol = currentText.includes("\r\n") ? "\r\n" : "\n";
  const needsLeadingNewline = currentText.length > 0 && !currentText.endsWith("\n");
  return { text: (needsLeadingNewline ? eol : "") + kept.join(eol) + eol, insertedCount: kept.length };
}
