// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * LangLanguage - parsing, diagnostics, and completions for Bedrock .lang localization files.
 *
 * Bedrock .lang rules:
 * - Each entry is "key=value" on a single line.
 * - Full-line comments start with "##".
 * - An inline comment must be separated from the value by a tab: "key=value\t## comment".
 *   Without the tab, the "##..." text becomes part of the displayed value.
 * - When a key appears more than once, the last definition wins.
 */

import { DiagnosticSeverity, IDiagnostic } from "../json/JsonDiagnostics";
import { CompletionItemKind, ICompletionItem } from "../json/JsonCompletionItems";
import { IHoverContent } from "../json/JsonHoverContent";

export interface ILangEntry {
  key: string;
  value: string;
  /** 1-based line number. */
  line: number;
  /** 0-based column where the key starts. */
  keyStart: number;
  /** 0-based column after the key. */
  keyEnd: number;
  /** 0-based column where the value starts. */
  valueStart: number;
  comment?: string;
}

export interface IParsedLangFile {
  entries: ILangEntry[];
  /** Last definition for each key. */
  byKey: Map<string, ILangEntry>;
}

function splitLines(content: string): string[] {
  return content.split(/\r?\n/);
}

export function parseLangFile(content: string): IParsedLangFile {
  const entries: ILangEntry[] = [];
  const byKey = new Map<string, ILangEntry>();
  const lines = splitLines(content);

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const trimmed = text.trimStart();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const eq = text.indexOf("=");
    if (eq < 0) {
      continue;
    }
    const keyStart = text.length - trimmed.length;
    const rawValue = text.substring(eq + 1);
    const tabComment = rawValue.indexOf("\t##");
    const value = tabComment >= 0 ? rawValue.substring(0, tabComment) : rawValue;
    const entry: ILangEntry = {
      key: text.substring(keyStart, eq),
      value,
      line: i + 1,
      keyStart,
      keyEnd: eq,
      valueStart: eq + 1,
      comment: tabComment >= 0 ? rawValue.substring(tabComment + 3).trim() : undefined,
    };
    entries.push(entry);
    byKey.set(entry.key, entry);
  }

  return { entries, byKey };
}

export class LangDiagnosticGenerator {
  public analyze(content: string): IDiagnostic[] {
    const diagnostics: IDiagnostic[] = [];
    const lines = splitLines(content);
    const seen = new Map<string, number>();

    const push = (
      line: number,
      start: number,
      end: number,
      message: string,
      severity: DiagnosticSeverity,
      code: string
    ) =>
      diagnostics.push({
        startLine: line,
        startColumn: start + 1,
        endLine: line,
        endColumn: Math.max(end, start + 1) + 1,
        message,
        severity,
        source: "MCTools-Lang",
        code,
      });

    for (let i = 0; i < lines.length; i++) {
      const line = i + 1;
      const text = lines[i];
      const trimmed = text.trimStart();
      const indent = text.length - trimmed.length;

      if (trimmed.length === 0 || trimmed.startsWith("##")) {
        continue;
      }

      if (trimmed.startsWith("#")) {
        push(
          line,
          indent,
          text.length,
          'Comments in .lang files must start with "##". A single "#" is not treated as a comment.',
          DiagnosticSeverity.Warning,
          "LANG_SINGLE_HASH_COMMENT"
        );
        continue;
      }

      const eq = text.indexOf("=");
      if (eq < 0) {
        push(
          line,
          indent,
          text.length,
          'Missing "=" between the key and value. Each entry must be "key=value".',
          DiagnosticSeverity.Error,
          "LANG_MISSING_SEPARATOR"
        );
        continue;
      }

      const key = text.substring(indent, eq);
      if (key.length === 0) {
        push(line, indent, eq + 1, "Localization key is empty.", DiagnosticSeverity.Error, "LANG_EMPTY_KEY");
        continue;
      }

      if (indent > 0 || /\s$/.test(key)) {
        push(
          line,
          0,
          eq,
          `Key "${key.trim()}" has surrounding whitespace, which becomes part of the key and prevents it from matching.`,
          DiagnosticSeverity.Warning,
          "LANG_KEY_WHITESPACE"
        );
      }

      const value = text.substring(eq + 1);
      const inlineHash = value.indexOf("##");
      if (inlineHash >= 0 && value[inlineHash - 1] !== "\t") {
        const col = eq + 1 + inlineHash;
        push(
          line,
          col,
          text.length,
          'Inline comments must be separated from the value by a tab ("\\t##"); otherwise this text is shown in game.',
          DiagnosticSeverity.Warning,
          "LANG_INLINE_COMMENT_NEEDS_TAB"
        );
      }

      const previous = seen.get(key);
      if (previous !== undefined) {
        push(
          line,
          indent,
          eq,
          `Duplicate key "${key}" (first defined on line ${previous}). The last definition wins.`,
          DiagnosticSeverity.Warning,
          "LANG_DUPLICATE_KEY"
        );
      } else {
        seen.set(key, line);
      }
    }

    return diagnostics;
  }
}

export interface ILangCompletionContext {
  lineText: string;
  /** 0-based cursor column. */
  cursorOffset: number;
  /** Full document text, used to skip keys that already exist. */
  documentText: string;
  /** Content identifiers in the project that should have localization keys. */
  entities?: string[];
  blocks?: string[];
  items?: string[];
  includeComments?: boolean;
  includeDynamicKeys?: boolean;
}

/** Formatting codes usable in localized text (including the material colors used by armor trims). */
export const LANG_FORMAT_CODES: { code: string; name: string }[] = [
  { code: "0", name: "Black" },
  { code: "1", name: "Dark Blue" },
  { code: "2", name: "Dark Green" },
  { code: "3", name: "Dark Aqua" },
  { code: "4", name: "Dark Red" },
  { code: "5", name: "Dark Purple" },
  { code: "6", name: "Gold" },
  { code: "7", name: "Gray" },
  { code: "8", name: "Dark Gray" },
  { code: "9", name: "Blue" },
  { code: "a", name: "Green" },
  { code: "b", name: "Aqua" },
  { code: "c", name: "Red" },
  { code: "d", name: "Light Purple" },
  { code: "e", name: "Yellow" },
  { code: "f", name: "White" },
  { code: "g", name: "Minecoin Gold" },
  { code: "h", name: "Material Quartz" },
  { code: "i", name: "Material Iron" },
  { code: "j", name: "Material Netherite" },
  { code: "m", name: "Material Redstone" },
  { code: "n", name: "Material Copper" },
  { code: "p", name: "Material Gold" },
  { code: "q", name: "Material Emerald" },
  { code: "s", name: "Material Diamond" },
  { code: "t", name: "Material Lapis" },
  { code: "u", name: "Material Amethyst" },
  { code: "v", name: "Material Resin" },
  { code: "k", name: "Obfuscated" },
  { code: "l", name: "Bold" },
  { code: "o", name: "Italic" },
  { code: "r", name: "Reset" },
];

/** Localization keys the game looks up for custom content. */
export function getExpectedLangKeys(content: { entities?: string[]; blocks?: string[]; items?: string[] }): {
  key: string;
  description: string;
}[] {
  const keys: { key: string; description: string }[] = [];
  for (const id of content.entities ?? []) {
    keys.push({ key: `entity.${id}.name`, description: `Display name of entity ${id}` });
    keys.push({ key: `item.spawn_egg.entity.${id}.name`, description: `Spawn egg name for entity ${id}` });
  }
  for (const id of content.blocks ?? []) {
    keys.push({ key: `tile.${id}.name`, description: `Display name of block ${id}` });
  }
  for (const id of content.items ?? []) {
    keys.push({ key: `item.${id}.name`, description: `Display name of item ${id}` });
  }
  return keys;
}

export class LangCompletionGenerator {
  public generateCompletions(context: ILangCompletionContext): ICompletionItem[] {
    const { lineText, cursorOffset } = context;
    const before = lineText.substring(0, cursorOffset);

    if (before.trimStart().startsWith("#")) {
      return [];
    }

    if (before.includes("=")) {
      return LANG_FORMAT_CODES.map((f, i) => ({
        label: `§${f.code} ${f.name}`,
        kind: CompletionItemKind.Value,
        detail: f.name,
        insertText: `§${f.code}`,
        filterText: `§${f.code} ${f.name}`,
        sortText: String(i).padStart(2, "0"),
      }));
    }

    const items: ICompletionItem[] = [];
    if (context.includeComments !== false && before.trim().length === 0) {
      items.push({ label: "##", kind: CompletionItemKind.Snippet, detail: "Comment", insertText: "## " });
      items.push({
        label: "##region",
        kind: CompletionItemKind.Snippet,
        detail: "Comment region",
        insertText: "## region ${1:name}\n$0\n## endregion",
        isSnippet: true,
      });
    }

    if (context.includeDynamicKeys !== false) {
      const existing = parseLangFile(context.documentText).byKey;
      for (const { key, description } of getExpectedLangKeys(context)) {
        if (!existing.has(key)) {
          items.push({
            label: key,
            kind: CompletionItemKind.Property,
            detail: description,
            insertText: `${key}=`,
            sortText: `0_${key}`,
          });
        }
      }
    }

    return items;
  }
}

export class LangHoverGenerator {
  /** Describe the key on this line, plus its values in other language files. */
  public generateHover(
    lineText: string,
    otherLanguages: { language: string; value: string }[] = []
  ): IHoverContent | null {
    const eq = lineText.indexOf("=");
    if (eq < 0 || lineText.trimStart().startsWith("#")) {
      return null;
    }
    const key = lineText.substring(0, eq).trim();
    const sections = [{ markdown: `**${key}**` }];
    if (otherLanguages.length > 0) {
      sections.push({
        markdown: otherLanguages.map((o) => `- \`${o.language}\`: ${o.value || "_(empty)_"}`).join("\n"),
      });
    }
    return { sections };
  }
}

export const langDiagnosticGenerator = new LangDiagnosticGenerator();
export const langCompletionGenerator = new LangCompletionGenerator();
export const langHoverGenerator = new LangHoverGenerator();
