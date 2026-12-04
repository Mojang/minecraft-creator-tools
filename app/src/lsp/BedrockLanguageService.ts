// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * BedrockLanguageService - editor-neutral language intelligence for Bedrock add-on projects.
 *
 * Combines the engine-derived knowledge used by langcore with the cross-pack WorkspaceIndex to provide
 * diagnostics, completions, hover, go-to-definition, and code actions for:
 * - .mcfunction files
 * - .lang localization files
 * - .molang files, and Molang expressions embedded in JSON
 * - commands embedded in JSON (entity events, animation controllers, dialogue)
 * - project configuration files (.mcattributes, .mcdefinitions)
 *
 * Validation is version-aware: each file is checked against its pack's min_engine_version.
 * The service has no VS Code or Node dependencies, so it runs in the language server, the browser,
 * and the CLI. Positions passed in are 0-based; diagnostics are returned in langcore's 1-based form.
 */

import { Node as JsonNode, parseTree, visit } from "jsonc-parser";
import { CompletionItemKind, ICompletionItem } from "../langcore/json/JsonCompletionItems";
import { DiagnosticSeverity, IDiagnostic } from "../langcore/json/JsonDiagnostics";
import { IHoverContent } from "../langcore/json/JsonHoverContent";
import { commandDiagnosticGenerator } from "../langcore/mcfunction/CommandDiagnostics";
import { commandHoverGenerator } from "../langcore/mcfunction/CommandHover";
import {
  getCoordinateComponents,
  getNextParameterCandidates,
  getOverloadProgress,
  isLegacyExecuteSyntax,
  matchCommandOverloads,
  toMatchTokens,
} from "../langcore/mcfunction/CommandOverloadMatcher";
import {
  ICommandArgument,
  MINECRAFT_COMMANDS,
  SELECTOR_ARGUMENTS,
  SELECTOR_TYPES,
} from "../langcore/mcfunction/CommandParser";
import { getExecutedCommandSegments, ICommandSegment } from "../langcore/mcfunction/CommandSegments";
import { molangCompletionGenerator } from "../langcore/molang/MolangCompletions";
import { molangDiagnosticGenerator } from "../langcore/molang/MolangDiagnostics";
import { molangHoverGenerator } from "../langcore/molang/MolangHover";
import { molangParser } from "../langcore/molang/MolangParser";
import {
  langCompletionGenerator,
  langDiagnosticGenerator,
  langHoverGenerator,
  parseLangFile,
} from "../langcore/lang/LangLanguage";
import {
  DEFAULT_PROJECT_FEATURE_SETTINGS,
  filterSuppressedDiagnostics,
  getDisabledCodes,
  IProjectFeatureSettings,
  MC_DEFINITION_KINDS,
  parseDisableDirectives,
  parseMcIgnore,
  resolveProjectFeatureSettings,
} from "../langcore/project/McProjectConfig";
import {
  DEFAULT_MOLANG_QUERY_SET,
  findCommand,
  getBedrockKnowledge,
  getCommandEnumValues,
} from "../knowledge/BedrockKnowledge";
import { IKnowledgeCommandParam } from "../knowledge/IBedrockKnowledge";
import {
  DECLARED_DEFINITION_PATH,
  decodeOffsets,
  IDefinitionLocation,
  IPackInfo,
  isCommandPath,
  IWorkspaceIndexProvider,
  normalizePath,
  WorkspaceIndex,
} from "./WorkspaceIndex";
import {
  findOptionStrings,
  findStaticScriptStrings,
  IDecodedScriptString,
  IScriptScan,
  SCRIPT_COMMAND_CALL,
  scanScript,
} from "../langcore/javascript/ScriptCodeScan";
import {
  analyzeScriptApi,
  followsMemberDot,
  isIdentifierStart,
  IScriptApiScope,
} from "../langcore/javascript/ScriptApiProvenance";

export type BedrockDocumentLanguage = "mcfunction" | "lang" | "molang" | "json" | "project" | "other";

export interface IPosition {
  /** 0-based line. */
  line: number;
  /** 0-based character. */
  character: number;
}

export interface IRange {
  start: IPosition;
  end: IPosition;
}

export interface ITextEdit {
  range: IRange;
  newText: string;
}

export interface ICodeActionResult {
  title: string;
  kind: "quickfix" | "source.fixAll";
  isPreferred?: boolean;
  /** Codes of the diagnostics this action resolves. */
  diagnosticCodes?: string[];
  /** Edits to the current document. */
  edits?: ITextEdit[];
  /** A client command to run instead of (or in addition to) edits. */
  command?: { command: string; title: string; arguments: unknown[] };
}

/** Language IDs, including those registered by the Blockception extension, mapped to our languages. */
const LANGUAGE_ID_MAP: { [languageId: string]: BedrockDocumentLanguage } = {
  mcfunction: "mcfunction",
  "bc-mcfunction": "mcfunction",
  "minecraft-lang": "lang",
  "bc-minecraft-language": "lang",
  molang: "molang",
  "bc-minecraft-molang": "molang",
  "minecraft-project": "project",
  "bc-minecraft-project": "project",
  json: "json",
  jsonc: "json",
};

/** The line comment each language's grammar accepts, used by mc-disable quick fixes; undefined offers none. */
const SUPPRESSION_COMMENT_PREFIX: { [language in BedrockDocumentLanguage]: string | undefined } = {
  mcfunction: "#",
  lang: "##",
  molang: "//",
  json: "//",
  project: "#",
  other: undefined,
};

/** Replaces `//` comments in a .molang file with spaces (outside 'strings'), keeping columns unchanged. */
function blankMolangLineComments(text: string): string {
  let result = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\n" || c === "\r") inString = false;
    else if (c === "'") inString = !inString;
    else if (!inString && c === "/" && text[i + 1] === "/") {
      let end = i;
      while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end++;
      result += " ".repeat(end - i);
      i = end - 1;
      continue;
    }
    result += c;
  }
  return result;
}

export function getDocumentLanguage(path: string, languageId?: string): BedrockDocumentLanguage {
  if (languageId && LANGUAGE_ID_MAP[languageId]) {
    return LANGUAGE_ID_MAP[languageId];
  }
  const lower = path.toLowerCase();
  if (lower.endsWith(".mcfunction")) return "mcfunction";
  if (lower.endsWith(".lang")) return "lang";
  if (lower.endsWith(".molang")) return "molang";
  if (lower.endsWith(".json")) return "json";
  if (/(^|[\\/])\.(mcattributes|mcdefinitions|mcignore)$/.test(lower)) return "project";
  return "other";
}

// ---- Command text helpers ----

export interface ICommandToken {
  value: string;
  start: number;
  end: number;
}

/** Split command text on spaces, keeping [...], {...}, and quoted strings intact (as the engine does). */
export function tokenizeCommand(text: string): ICommandToken[] {
  const tokens: ICommandToken[] = [];
  let depth = 0;
  let quoted = false;
  let start = -1;
  let backslashes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === " " && depth === 0 && !quoted) {
      if (start >= 0) {
        tokens.push({ value: text.substring(start, i), start, end: i });
        start = -1;
      }
      backslashes = 0;
      continue;
    }
    if (start < 0) start = i;
    // Only an odd run of backslashes escapes a quote; "\\" before a quote is an encoded backslash.
    if (c === '"' && backslashes % 2 === 0) quoted = !quoted;
    else if (!quoted && (c === "[" || c === "{")) depth++;
    else if (!quoted && (c === "]" || c === "}")) depth = Math.max(0, depth - 1);
    backslashes = c === "\\" ? backslashes + 1 : 0;
  }
  if (start >= 0) {
    tokens.push({ value: text.substring(start), start, end: text.length });
  }
  return tokens;
}

/** Engine tokens: a selector's closing "]" ends the token even without a following space. */
function splitSelectorTokens(tokens: ICommandToken[]): ICommandToken[] {
  const result: ICommandToken[] = [];
  for (const token of tokens) {
    if (token.value.startsWith("@") && token.value.includes("[")) {
      const close = findSelectorClose(token.value);
      if (close >= 0 && close < token.value.length - 1) {
        result.push({ value: token.value.substring(0, close + 1), start: token.start, end: token.start + close + 1 });
        result.push({ value: token.value.substring(close + 1), start: token.start + close + 1, end: token.end });
        continue;
      }
    }
    result.push(token);
  }
  return result;
}

function findSelectorClose(value: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i;
  }
  return -1;
}

/** Index in a partial selector where the argument being typed starts (after "[" or the last top-level ","). */
function selectorPairStart(partial: string, open: number): number {
  let depth = 0;
  let pairStart = open + 1;
  for (let i = open + 1; i < partial.length; i++) {
    const c = partial[i];
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) pairStart = i + 1;
  }
  return pairStart;
}

/** Index in a partial selector where the text that selector completions replace begins. */
function selectorReplaceStart(partial: string): number {
  const open = partial.indexOf("[");
  if (open < 0) return 0;
  const skip = (i: number, chars: RegExp) => {
    while (i < partial.length && chars.test(partial[i])) i++;
    return i;
  };
  const pairStart = selectorPairStart(partial, open);
  const eq = partial.indexOf("=", pairStart);
  if (eq < 0) return skip(pairStart, /\s/);
  if (partial.substring(pairStart, eq).trim() === "scores") {
    // Objective names inside scores={a=1,b...} start after the brace or the last comma.
    return skip(Math.max(eq, partial.indexOf("{", eq), partial.lastIndexOf(",")) + 1, /\s/);
  }
  return skip(eq + 1, /[\s!]/);
}

/** Character in a command line where the token that command completions replace begins. */
function commandReplaceStart(line: string, character: number): number {
  const bodyStart = commandBodyStart(line);
  if (character < bodyStart) return character;
  const body = line.substring(bodyStart);
  const offset = character - bodyStart;
  const before = body.substring(innermostCommandStart(body, offset), offset);
  if (before.length === 0 || before.endsWith(" ")) return character;
  const tokens = tokenizeCommand(before);
  const partial = tokens[tokens.length - 1].value;
  const start = character - partial.length;
  return partial.startsWith("@") ? start + selectorReplaceStart(partial) : start;
}

/** Characters that end a command token's replaceable text: spaces, selector and JSON delimiters, and quotes. */
const COMMAND_TOKEN_END = /[\s,=[\]{}"!@]/;
const MOLANG_TOKEN_CHAR = /[\w.]/;

/** Where the token under the cursor ends: the cursor, or the end of the identifier-like text after it. */
function tokenReplaceEnd(text: string, character: number, isTokenChar: (c: string) => boolean): number {
  let end = character;
  while (end < text.length && isTokenChar(text[end])) end++;
  return end;
}

/** Character in a command line where the token that command completions replace ends. */
function commandReplaceEnd(line: string, character: number): number {
  return tokenReplaceEnd(line, character, (c) => !COMMAND_TOKEN_END.test(c));
}

function molangReplaceEnd(expression: string, offset: number): number {
  return tokenReplaceEnd(expression, offset, (c) => MOLANG_TOKEN_CHAR.test(c));
}

/**
 * Where an item's replacement ends. A suggestion that ends with a delimiter the text already has after the token
 * ("type=" before "=zombie") replaces that delimiter too, so accepting it doesn't double it. When the replaced text
 * opens a quote before the cursor, it runs to the closing quote, since the start already includes the opening one.
 */
function itemReplaceEnd(item: ICompletionItem, text: string, start: number, end: number, cursor: number): number {
  if (text[start] === '"' && start < cursor) {
    // The token's own closing quote; if the cursor is already past it, nothing after the cursor is replaced.
    const close = closingQuote(text, start + 1);
    return close >= 0 ? Math.max(close + 1, end) : end;
  }
  const insert = item.isSnippet ? undefined : (item.insertText ?? item.label);
  const last = insert?.[insert.length - 1];
  return last !== undefined && "=[{".includes(last) && text[end] === last ? end + 1 : end;
}

/**
 * Offset of the quote that closes a quoted argument whose content starts at from, or -1 when it isn't closed. The
 * first unescaped quote closes it only if an argument can end there (a space, delimiter, or the end of the text);
 * otherwise the argument was left open and that quote starts something else, such as JSON later on the line.
 */
function closingQuote(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
    } else if (text[i] === '"') {
      return i + 1 >= text.length || /[\s,\]}]/.test(text[i + 1]) ? i : -1;
    }
  }
  return -1;
}

/** Escape completion text for insertion between the quotes of a JSON string. */
export function escapeJsonStringContent(text: string, isSnippet?: boolean): string {
  if (!isSnippet) return text.replace(/[\\"]/g, (c) => "\\" + c);
  // Snippet escapes (\$, \}) stay snippet escapes. A character that inserts as a literal backslash or quote
  // must become \\ or \" in the JSON text, written as \\\\ or \\" so the snippet engine keeps both characters.
  let result = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && (text[i + 1] === "$" || text[i + 1] === "}")) {
      result += c + text[++i];
    } else if (c === "\\") {
      if (text[i + 1] === "\\") i++;
      result += "\\\\\\\\";
    } else if (c === '"') {
      result += '\\\\"';
    } else {
      result += c;
    }
  }
  return result;
}

/** Offset where the command body begins (after leading whitespace and an optional "/"). */
function commandBodyStart(line: string): number {
  const indent = line.length - line.trimStart().length;
  return line[indent] === "/" ? indent + 1 : indent;
}

/**
 * Start of the executed command that contains the offset: the line's command, or the command nested after
 * a grammar-confirmed "execute ... run", so hover and completions describe the innermost command. A word
 * spelled "run" inside free text (say run ...) does not start a command.
 */
function innermostCommandStart(body: string, offset: number): number {
  const prefix = body.substring(0, offset);
  // A placeholder lets the grammar confirm "run" (or "run /") before the nested command is typed.
  const probe = prefix.length === 0 || /[\s/]$/.test(prefix) ? prefix + "x" : prefix;
  const segments = getExecutedCommandSegments(probe);
  return segments.length > 0 ? Math.min(segments[segments.length - 1].offset, offset) : 0;
}

/** Consume coordinate tokens starting at index; returns the next index and the joined position, or undefined. */
function readPosition(tokens: ICommandToken[], index: number): { next: number; text: string } | undefined {
  let components = 0;
  const parts: string[] = [];
  let i = index;
  let tokenComponents: string[] | undefined;
  while (components < 3 && i < tokens.length && (tokenComponents = getCoordinateComponents(tokens[i].value))) {
    components += tokenComponents.length;
    parts.push(tokens[i].value);
    i++;
  }
  return components === 3 ? { next: i, text: parts.join(" ") } : undefined;
}

/**
 * Convert legacy "execute <target> <position> [detect <position> <block> -1] <command>" to the
 * 1.19.50+ syntax. Nested legacy execute commands are folded into one chain. Returns undefined when the
 * command cannot be converted without changing behavior (for example, detect with a specific data value).
 */
export function upgradeLegacyExecute(commandText: string): string | undefined {
  const tokens = splitSelectorTokens(tokenizeCommand(commandText.trim()));
  if (tokens.length < 5 || !isLegacyExecuteTokens(tokens)) {
    return undefined;
  }

  const target = tokens[1].value;
  const position = readPosition(tokens, 2);
  if (!position) return undefined;

  let chain = `as ${target} at @s`;
  const relativeOrigin = /^~\s*~\s*~$/.test(position.text.replace(/\s+/g, " ").replace(/~0?(?=\s|$)/g, "~"));
  if (!relativeOrigin) chain += ` positioned ${position.text}`;

  let i = position.next;
  if (tokens[i]?.value === "detect") {
    const detectPosition = readPosition(tokens, i + 1);
    if (!detectPosition) return undefined;
    const block = tokens[detectPosition.next]?.value;
    const data = tokens[detectPosition.next + 1]?.value;
    if (!block || data !== "-1") return undefined;
    chain += ` if block ${detectPosition.text} ${block}`;
    i = detectPosition.next + 2;
  }

  if (i >= tokens.length) return undefined;
  const rest = commandText.trim().substring(tokens[i].start).replace(/^\//, "");
  if (/^execute\s/.test(rest)) {
    const inner = upgradeLegacyExecute(rest);
    if (inner) return `execute ${chain} ${inner.substring("execute ".length)}`;
    // A nested legacy execute that can't be converted would stay invalid after "run", so offer nothing.
    if (isLegacyExecuteTokens(splitSelectorTokens(tokenizeCommand(rest)))) return undefined;
  }
  return `execute ${chain} run ${rest}`;
}

function isLegacyExecuteTokens(tokens: ICommandToken[]): boolean {
  if (tokens[0]?.value.replace(/^\//, "") !== "execute") return false;
  const execute = findCommand("execute");
  return (
    !!execute &&
    isLegacyExecuteSyntax(
      execute,
      tokens.slice(1).map((t) => t.value)
    )
  );
}

// ---- Embedded languages in JSON ----

interface IEmbeddedRegion {
  kind: "molang" | "command";
  value: string;
  /** Offset of the opening quote. */
  offset: number;
  /** Length including quotes. */
  length: number;
  /** 0-based line / character of the first character inside the quotes. */
  line: number;
  character: number;
  /**
   * For each index of the decoded value (and one past the end), the offset of that character in the
   * raw source between the quotes. Escapes such as \" or \u0041 make the two differ.
   */
  sourceOffsets: number[];
  /** For an array element, the JSON path of the array, so sibling lines can be read together. */
  arrayKey?: string;
  /** For Molang, the query set the engine evaluates it in ("default", "world_gen", or "tags"). */
  querySet?: string;
}

/** Source offset (in the document) of a 0-based index into the region's decoded value. */
function regionToSourceOffset(region: IEmbeddedRegion, valueIndex: number): number {
  const offsets = region.sourceOffsets;
  return region.offset + 1 + offsets[Math.max(0, Math.min(valueIndex, offsets.length - 1))];
}

/** Index into the region's decoded value for a document offset inside the quotes. */
function sourceToRegionOffset(region: IEmbeddedRegion, documentOffset: number): number {
  const raw = documentOffset - region.offset - 1;
  const offsets = region.sourceOffsets;
  let index = 0;
  while (index + 1 < offsets.length && offsets[index + 1] <= raw) index++;
  return index;
}

/** The embedded region containing a document offset (strictly inside the quotes). */
function findRegionAt(
  text: string,
  offset: number,
  kind?: IEmbeddedRegion["kind"],
  includeClosingQuote = false,
  forCompletion = false
): IEmbeddedRegion | undefined {
  return findEmbeddedRegions(text, forCompletion).find(
    (r) =>
      (!kind || r.kind === kind) && offset > r.offset && offset < r.offset + r.length - (includeClosingQuote ? 0 : 1)
  );
}

const MOLANG_HINT = /(?:^|[^\w.])(?:q|query|v|variable|t|temp|c|context|math)\.[a-z_]/i;
/** Molang keywords that make an expression without a namespace, such as "this * 2" or "return 1;". */
const MOLANG_KEYWORD = /(?:^|[^\w.])(?:this|return|loop|for_each|break|continue)(?![\w.:])/i;
/** A hint that also accepts a namespace still being typed, such as "q." (completion only). */
const PARTIAL_MOLANG_HINT = /(?:^|[^\w.])(?:q|query|v|variable|t|temp|c|context|math)\./i;
/** A namespaced ID such as "minecraft:stick" is text, even in a field that may hold Molang. */
const NAMESPACED_ID = /\w:\w/;
/** Numbers and operators only, such as "1 / 0" or "-0.5 * 2". */
const LITERAL_MOLANG = /^(?=.*\d)[\d\s.+\-*/%()<>=!&|?:]+$/;
const NON_MOLANG_VALUE =
  /\.(png|tga|jpg|jpeg|json|ogg|fsb|wav|mcstructure)$|^(textures|sounds|geometry|animation|controller)[./]/i;

/** Keys whose string values (or array elements) are Molang. */
const MOLANG_VALUE_KEYS = new Set([
  "condition",
  "rotation",
  "position",
  "scale",
  "scalex",
  "scaley",
  "scalez",
  "pre_animation",
  "initialize",
  "anim_time_update",
  "blend_weight",
  "start_delay",
  "loop_delay",
  "input",
  "pre_effect_script",
  "expression",
  "light_color_multiplier",
  "should_update_bones_and_effects_offscreen",
  "should_update_effects_offscreen",
  "iterations",
  "scatter_chance",
]);
/** Objects and arrays whose string values, at any depth, are Molang. */
const MOLANG_CONTAINER_KEYS = new Set([
  "transitions",
  "animate",
  "render_controllers",
  "part_visibility",
  "bone_visibility",
  "set_property",
  "color",
  "overlay_color",
  "on_fire_color",
  "is_hurt_color",
  "uv_anim",
  "distribution",
]);
/**
 * Top-level keys of Bedrock documents that can hold Molang. Generic field names such as "condition" are
 * only read as Molang under one of these roots, so arbitrary JSON elsewhere in a pack is left alone.
 */
const BEDROCK_DOCUMENT_ROOTS =
  /^(?:minecraft:[\w.]+|animations|animation_controllers|render_controllers|particle_effect)$/;
/** Top-level keys of file types whose component values are mostly Molang (particles, features). */
const MOLANG_DOCUMENT_ROOTS = /^(?:particle_effect|minecraft:\w+_feature)$/;
/** Top-level keys of world-generation files, whose Molang uses the world_gen query set. */
const WORLD_GEN_ROOTS = /^minecraft:(?:\w+_feature|feature_rules)$/;
/** Keys that hold names or text, never Molang, even inside a Molang container. */
const NON_MOLANG_KEYS = new Set(["identifier", "texture", "geometry", "material", "event", "name", "value"]);

/**
 * Whether a JSON string at this path is a Molang expression. Only known Molang fields qualify, so
 * Molang-looking prose (for example a display name) is never parsed as Molang. A field that always holds
 * Molang is parsed even without a query or variable (so "1 / 0" and "this + 1" are checked); fields that may also hold
 * names or tags ("tags", property defaults, containers) still need a Molang hint.
 *
 * For completion, input that is still being typed also counts: an empty or partial value in a field that
 * always holds Molang, and a bare "q." anywhere a hinted value would. Diagnostics never use this mode.
 */
function isMolangPath(path: (string | number)[], value: string, forCompletion = false): boolean {
  if (value.startsWith("/") || value.startsWith("@")) return false;
  if (NON_MOLANG_VALUE.test(value)) return false;
  const hinted = (forCompletion ? PARTIAL_MOLANG_HINT : MOLANG_HINT).test(value);
  // Without a hint, only plain numeric expressions count, so IDs such as a recipe's "input" item stay text.
  const literal = LITERAL_MOLANG.test(value);
  const partial = forCompletion && !NAMESPACED_ID.test(value);
  // Keyword expressions ("this * 2", "return 1;") are Molang in fields that always hold it.
  const keyword = MOLANG_KEYWORD.test(value) && !NAMESPACED_ID.test(value);
  if (!hinted && !literal && !partial && !keyword) return false;
  const keys = path.filter((p): p is string => typeof p === "string");
  if (typeof path[0] !== "string" || !BEDROCK_DOCUMENT_ROOTS.test(path[0])) return false;
  const last = keys[keys.length - 1];
  if (last === undefined || NON_MOLANG_KEYS.has(last)) return false;
  if (last === "on_entry" || last === "on_exit" || last === "timeline" || keys.includes("timeline")) return true;
  if (isKeyframedTransform(keys)) return true;
  if (MOLANG_VALUE_KEYS.has(last)) return true;
  if (!hinted) return false;
  // Block descriptors such as { "tags": "q.any_tag('wood')" } hold a tag expression.
  if (last === "tags") return true;
  if (keys.includes("properties") && last === "default") return true;
  // A state's "animations" list may hold { "name": "condition" } objects.
  if (keys.includes("states") && keys[keys.length - 2] === "animations") return true;
  if (keys.some((k) => MOLANG_CONTAINER_KEYS.has(k))) return true;
  return MOLANG_DOCUMENT_ROOTS.test(keys[0] ?? "");
}

/** Keyframes of an animation bone transform: bones → bone → rotation → "0.5" → optional pre/post. */
function isKeyframedTransform(keys: string[]): boolean {
  const bones = keys.indexOf("bones");
  if (keys[0] !== "animations" || bones < 0 || !/^(?:rotation|position|scale)$/.test(keys[bones + 2] ?? "")) {
    return false;
  }
  const rest = keys.slice(bones + 3);
  return (
    rest.length > 0 && rest.every((k, i) => (i === 0 ? /^\d*\.?\d+$/.test(k) : i === 1 && /^(?:pre|post)$/.test(k)))
  );
}

/** The Molang query set for an expression at this JSON path. */
function getMolangQuerySet(path: (string | number)[]): string {
  const keys = path.filter((p): p is string => typeof p === "string");
  if (keys[keys.length - 1] === "tags") return "tags";
  return WORLD_GEN_ROOTS.test(keys[0] ?? "") ? "world_gen" : DEFAULT_MOLANG_QUERY_SET;
}

/** The document's top-level "format_version", which versions embedded Molang. */
function getDocumentFormatVersion(text: string): string | undefined {
  let version: string | undefined;
  visit(
    text,
    {
      onLiteralValue: (value, _offset, _length, _line, _character, pathSupplier) => {
        if (version !== undefined || typeof value !== "string") return;
        const path = pathSupplier();
        if (path.length === 1 && path[0] === "format_version") version = value;
      },
    },
    { allowTrailingComma: true, disallowComments: false }
  );
  return version;
}

/**
 * Command and Molang strings in a JSON document. With forCompletion, empty and partially typed values in
 * known fields are included too, so completion works before the value looks like a command or expression.
 */
function findEmbeddedRegions(text: string, forCompletion = false): IEmbeddedRegion[] {
  const regions: IEmbeddedRegion[] = [];
  visit(
    text,
    {
      onLiteralValue: (value, offset, length, startLine, startCharacter, pathSupplier) => {
        if (typeof value !== "string" || (value.length === 0 && !forCompletion)) return;
        const path = pathSupplier();
        const raw = text.substring(offset + 1, offset + length - 1);
        let kind: IEmbeddedRegion["kind"] | undefined;
        if (isCommandPath(path, value)) {
          kind = "command";
        } else if (isMolangPath(path, value, forCompletion)) {
          kind = "molang";
        }
        if (kind) {
          regions.push({
            kind,
            value,
            offset,
            length,
            line: startLine,
            character: startCharacter + 1,
            sourceOffsets: decodeOffsets(raw),
            arrayKey: typeof path[path.length - 1] === "number" ? JSON.stringify(path.slice(0, -1)) : undefined,
            querySet: kind === "molang" ? getMolangQuerySet(path) : undefined,
          });
        }
      },
    },
    { allowTrailingComma: true, disallowComments: false }
  );
  return regions;
}

/**
 * Arrays of strings whose joined text has balanced (), [], and {}. The engine joins a Molang
 * array such as pre_animation into one expression, so a block can open on one line and close
 * on a later one; a single line of such an array isn't unbalanced on its own.
 */
function findBalancedStringArrays(text: string): Set<string> {
  const joined = new Map<string, string>();
  visit(
    text,
    {
      onLiteralValue: (value, _offset, _length, _line, _character, pathSupplier) => {
        const path = pathSupplier();
        if (typeof value !== "string" || typeof path[path.length - 1] !== "number") return;
        const key = JSON.stringify(path.slice(0, -1));
        joined.set(key, (joined.get(key) ?? "") + value + "\n");
      },
    },
    { allowTrailingComma: true, disallowComments: false }
  );
  const balanced = new Set<string>();
  for (const [key, value] of joined) {
    if (hasBalancedDelimiters(value)) balanced.add(key);
  }
  return balanced;
}

const DELIMITER_PAIRS: { [closer: string]: string } = { ")": "(", "]": "[", "}": "{" };

/**
 * True when every (, [, and { is closed by its own kind in order. Delimiters inside Molang single-quoted
 * strings are skipped; Molang strings have no escapes and end at the line (array element) break.
 */
function hasBalancedDelimiters(text: string): boolean {
  const stack: string[] = [];
  let inString = false;
  for (const ch of text) {
    if (inString) {
      if (ch === "'" || ch === "\n") inString = false;
    } else if (ch === "'") {
      inString = true;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      stack.push(ch);
    } else if (DELIMITER_PAIRS[ch]) {
      if (stack.pop() !== DELIMITER_PAIRS[ch]) return false;
    }
  }
  return stack.length === 0;
}

const BALANCE_ERROR = /^(?:Missing \d+ closing|Unmatched closing)/;

function positionToOffset(text: string, position: IPosition): number {
  let line = 0;
  let i = 0;
  while (line < position.line && i < text.length) {
    if (text.charCodeAt(i) === 10) line++;
    i++;
  }
  return Math.min(i + position.character, text.length);
}

function getLine(text: string, line: number): string {
  return text.split(/\r?\n/)[line] ?? "";
}

function shiftDiagnostics(diagnostics: IDiagnostic[], region: IEmbeddedRegion): IDiagnostic[] {
  // Columns are 1-based indexes into the decoded value; map them to the escaped source text.
  const column = (valueColumn: number) =>
    region.character +
    region.sourceOffsets[Math.max(0, Math.min(valueColumn - 1, region.sourceOffsets.length - 1))] +
    1;
  return diagnostics.map((d) => ({
    ...d,
    startLine: region.line + 1,
    endLine: region.line + 1,
    startColumn: column(d.startColumn),
    endColumn: column(d.endColumn),
  }));
}

// ---- References, rename, symbols ----

export type ReferenceKind = "function" | "entity" | "item" | "block" | "tag" | "objective" | "langKey";

/** A workspace definition to resolve; path (any file under a workspace root) selects that root. */
export interface IWorkspaceSymbolQuery {
  kind: ReferenceKind;
  name: string;
  path?: string;
}

export interface ISymbolAtPosition {
  kind: ReferenceKind;
  name: string;
  /** Range of the name in the document that was queried. */
  range: IRange;
  /** File the symbol was found in; selects the workspace root its definition is resolved in. */
  path?: string;
}

export interface ILocationRange {
  path: string;
  range: IRange;
}

export interface IWorkspaceEditResult {
  changes: { path: string; edits: ITextEdit[] }[];
  /** Files to move (function renames); getOrderedWorkspaceEdit gives the order to apply them in. */
  fileRenames: { oldPath: string; newPath: string }[];
}

export type WorkspaceEditOperation =
  | { kind: "rename"; oldPath: string; newPath: string }
  | { kind: "edit"; path: string; edits: ITextEdit[] };

/**
 * A rename's operations in the order to apply them: file moves first, then text edits, with edits to a moved
 * file addressed to its new path. If a move fails, the client stops before changing any text. A move may
 * target a folder that doesn't exist yet ("foo" to "sub/foo"): VS Code's file service creates the missing
 * parent folders when it moves a file.
 */
export function getOrderedWorkspaceEdit(result: IWorkspaceEditResult): WorkspaceEditOperation[] {
  const moved = new Map(result.fileRenames.map((r) => [r.oldPath, r.newPath]));
  return [
    ...result.fileRenames.map((r): WorkspaceEditOperation => ({ kind: "rename", ...r })),
    ...result.changes.map(
      (c): WorkspaceEditOperation => ({
        kind: "edit",
        path: moved.get(c.path) ?? c.path,
        edits: c.edits,
      })
    ),
  ];
}

export interface ISymbolResult {
  name: string;
  kind: ReferenceKind;
  detail?: string;
  path: string;
  range: IRange;
  selectionRange: IRange;
  containerName?: string;
}

export interface ISignatureHelpResult {
  signatures: {
    label: string;
    documentation?: string;
    parameters: { label: [number, number] }[];
    /** Index of the parameter the next token fills; equals parameters.length when all are filled. */
    activeParameter: number;
  }[];
  activeSignature: number;
  activeParameter: number;
}

const WORD_CHAR = "[\\w:./-]";
/** Function paths are relative to functions/; no segment may start with "." (so "..", "." and absolute paths fail). */
const FUNCTION_NAME = /^[\w-]+(?:\/[\w-][\w.-]*)*$/;

export function isValidFunctionName(name: string): boolean {
  return FUNCTION_NAME.test(name);
}

/** True for diagnostics this service reports ("MCTools", "MCTools-Lang", "MCTools-Molang"). */
export function isMcToolsDiagnosticSource(source: string | undefined): boolean {
  return source === "MCTools" || !!source?.startsWith("MCTools-");
}

/**
 * Core validator Problems (the extension's McDiagnosticProvider) also say "MCTools", with codes shaped
 * "<generatorId>.<index>"; this service's codes have no such suffix. Their suppressions live elsewhere, so this
 * service must not offer fixes for them.
 */
const CORE_VALIDATOR_CODE = /^[^.\s]+\.\d+$/;

/** Whether a diagnostic is one this service reported, so its fixes and suppressions apply. */
export function isLanguageServiceDiagnostic(source: string | undefined, code: string | number | undefined): boolean {
  return code !== undefined && isMcToolsDiagnosticSource(source) && !CORE_VALIDATOR_CODE.test(String(code));
}

/** Problems for .mcignore lines that aren't valid patterns; the index skips those lines. */
function getMcIgnoreDiagnostics(text: string): IDiagnostic[] {
  const lines = text.split(/\r?\n/);
  return parseMcIgnore(text).errors.map((error) => ({
    startLine: error.line + 1,
    startColumn: 1,
    endLine: error.line + 1,
    endColumn: (lines[error.line]?.length ?? 0) + 1,
    message: error.message,
    severity: DiagnosticSeverity.Warning,
    source: "MCTools",
    code: "MCIGNORE_INVALID_PATTERN",
  }));
}

const VALID_NEW_NAME: { [kind in ReferenceKind]: RegExp } = {
  function: FUNCTION_NAME,
  entity: /^[\w.-]+:[\w./-]+$/,
  item: /^[\w.-]+:[\w./-]+$/,
  block: /^[\w.-]+:[\w./-]+$/,
  tag: /^[^\s"\\=,\]]+$/,
  objective: /^[^\s"\\=,{}]+$/,
  langKey: /^[^\s=#]+$/,
};
/**
 * Tags, objectives, and lang keys are referenced inside JSON strings and JS/TS string literals, and rename
 * writes the new name verbatim, so quote, backtick, backslash, and control characters would break those files,
 * and "${" would start an interpolation inside a template literal.
 */
const STRING_UNSAFE_NAME = /["'`\\\x00-\x1f\x7f]|\$\{/;
// Anchored to the start of an executed command segment (see getExecutedCommandSegments).
const MCFUNCTION_TAG_ADD = /^tag\s+(?:@[aeprsn](?:\[[^\]]*\])?|"[^"]*"|\S+)\s+add\s+("[^"]*"|[^\s"]+)/;
const MCFUNCTION_OBJECTIVE_ADD = /^scoreboard\s+objectives\s+add\s+("[^"]*"|[^\s"]+)/;
/** Parameter types that take the rest of the command verbatim (say messages, kick reasons, ...). */
const FREE_TEXT_PARAM_TYPES = new Set(["MESSAGE_ROOT", "RAWTEXT"]);
const MAX_WORKSPACE_SYMBOLS = 1000;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---- Tag, objective, and function references in commands ----

type CommandReferenceKind = "function" | "tag" | "objective";

/**
 * Script API methods whose first string argument names a tag or objective. Patterns match the code view,
 * and a call only counts when ScriptApiProvenance proves its receiver comes from @minecraft/server.
 */
const SCRIPT_REFERENCE_CALLS = {
  tag: /\??\.\s*(?:addTag|removeTag|hasTag)\s*\(\s*/g,
  objective: /\??\.\s*(?:addObjective|getObjective|removeObjective)\s*\(\s*/g,
};
/** A translate property of a script RawMessage; a quoted key's contents are blank in the code view. */
const SCRIPT_TRANSLATE_KEY = /(?:\btranslate|(["'])\s{9}\1)\s*:\s*/g;
/** Recorded for a file whose later read during a rename differed from its first (fingerprints are never empty). */
const CHANGED_SINCE_FIRST_READ = "";

/** A short fingerprint of a file's text, to notice that the file changed without keeping its text. */
function textFingerprint(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return `${text.length}:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}`;
}

/**
 * has_tag entity filters in JSON ({ "test": "has_tag", "value": "<tag>" }, in either key order) whose decoded value is
 * name, read from the parsed JSON so comments and neighboring objects can't be mistaken for one. Any object of that
 * shape counts, wherever it is: components hold filters under many keys (filters, entity_filter, nuisance_filter,
 * celebration_targets, ...), and missing one would leave a renamed tag's filter on the old name. The range covers the
 * value's raw content, so a name written with escapes is replaced whole.
 */
function collectHasTagFilterOffsets(text: string, name: string, add: (start: number, end: number) => void) {
  const visitNode = (node: JsonNode | undefined) => {
    if (!node) return;
    if (node.type === "object") {
      const property = (key: string) => node.children?.find((p) => p.children?.[0]?.value === key)?.children?.[1];
      const value = property("value");
      if (property("test")?.value === "has_tag" && value?.type === "string" && value.value === name) {
        add(value.offset + 1, value.offset + value.length - 1);
      }
    }
    node.children?.forEach(visitNode);
  };
  visitNode(parseTree(text, [], { allowTrailingComma: true, disallowComments: false }));
}
/** Objective names in a selector's scores={...} argument. */
const scoresReferencePattern = (n: string) =>
  new RegExp(String.raw`(?<=\bscores\s*=\s*\{[^}]*)(?<=[{,]\s*)${n}(?=\s*=)`, "g");
interface ISelectorArgument {
  key: string;
  start: number;
  end: number;
}

/**
 * The comma-separated entries of the [...] or {...} group that opens at text[open], as [start, end)
 * offsets, with the key before any "=". Commas inside quoted strings or nested {} / [] don't split an entry.
 */
function groupEntries(text: string, open: number): ISelectorArgument[] {
  const result: ISelectorArgument[] = [];
  let start = open + 1;
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && depth > 0) depth--;
    else if (depth === 0 && (c === "," || c === "]" || c === "}")) {
      const equals = text.indexOf("=", start);
      const key = equals >= 0 && equals < i ? text.slice(start, equals).trim() : "";
      if (text.slice(start, i).trim()) result.push({ key, start, end: i });
      start = i + 1;
      if (c !== ",") break;
    }
  }
  return result;
}

/** The top-level key=value arguments of a selector such as @e[name="a,b",scores={x=1},tag=t]. */
function selectorArguments(selector: string): ISelectorArgument[] {
  const open = selector.indexOf("[");
  return open < 0 ? [] : groupEntries(selector, open).filter((a) => a.key);
}

/** The whole value of a key=value entry (quoted or not, after any "!") and its offset in text, if it's a plain value. */
function entryValue(text: string, entry: ISelectorArgument): { value: string; start: number } | undefined {
  const match = /=\s*!?\s*(?:"((?:[^"\\]|\\.)*)"\s*|([^"{[]*))$/.exec(text.slice(entry.start, entry.end));
  if (!match) return undefined;
  const quoted = match[1] !== undefined;
  const prefix = /^=\s*!?\s*"?/.exec(match[0])![0].length;
  return { value: quoted ? match[1] : match[2].trimEnd(), start: entry.start + match.index + prefix };
}

/** Offsets within a selector of tag= values whose whole name (quoted or not, after any "!") is name. */
function selectorTagOffsets(selector: string, name: string, add: (start: number) => void) {
  for (const arg of selectorArguments(selector)) {
    const value = arg.key === "tag" ? entryValue(selector, arg) : undefined;
    if (value?.value === name) add(value.start);
  }
}

/** Offsets within a selector of objective names in its top-level scores={...} argument. */
function selectorObjectiveOffsets(selector: string, n: string, add: (start: number) => void) {
  for (const arg of selectorArguments(selector)) {
    if (arg.key === "scores") {
      addMatches(scoresReferencePattern(n), selector.slice(arg.start, arg.end), (s) => add(arg.start + s));
    }
  }
}

/** Offset of the name within a command argument (allowing quotes), or -1. */
function argumentNameOffset(arg: ICommandArgument | undefined, name: string): number {
  if (!arg) return -1;
  if (arg.value === name) return arg.start;
  return arg.value === `"${name}"` ? arg.start + 1 : -1;
}

/** Arguments of one executed command that name an objective. */
function objectiveArguments(segment: ICommandSegment): (ICommandArgument | undefined)[] {
  const a = segment.args;
  const at = (i: number) => a[i]?.value;
  if (segment.name === "scoreboard" && at(0) === "objectives") {
    if (at(1) === "add" || at(1) === "remove") return [a[2]];
    if (at(1) === "setdisplay") return [a[3]];
  } else if (segment.name === "scoreboard" && at(0) === "players") {
    if (at(1) === "operation") return [a[3], a[6]];
    if (["set", "add", "remove", "reset", "test", "random", "get"].includes(at(1) ?? "")) return [a[3]];
  } else if (segment.name === "execute") {
    // execute (if|unless) score <target> <objective> (matches <range> | <op> <source> <objective>)
    const result: (ICommandArgument | undefined)[] = [];
    a.forEach((arg, i) => {
      if (arg.value !== "score" || (at(i - 1) !== "if" && at(i - 1) !== "unless")) return;
      result.push(a[i + 2]);
      if (a[i + 3] && at(i + 3) !== "matches") result.push(a[i + 5]);
    });
    return result;
  }
  return [];
}

/**
 * Arguments of a "schedule" command that the grammar reads as its function path. Each candidate must be
 * where an overload expects a PATHCOMMAND and the whole command must match, so a ticking area or other
 * argument that happens to share the function's name isn't renamed.
 */
function scheduleFunctionArguments(segment: ICommandSegment): ICommandArgument[] {
  const schedule = findCommand("schedule");
  if (!schedule) return [];
  const tokens = toMatchTokens(segment.args.map((a) => a.value));
  const values = tokens.map((t) => t.value);
  if (!matchCommandOverloads(schedule, values).matched) return [];
  const result: ICommandArgument[] = [];
  tokens.forEach((token, i) => {
    const arg = segment.args[token.argumentIndex];
    if (arg.value !== token.value) return;
    const candidates = getNextParameterCandidates(schedule, values.slice(0, i));
    if (candidates.params.some((p) => p.type === "PATHCOMMAND")) result.push(arg);
  });
  return result;
}

/**
 * Ranges (within the command string) of references in the commands it executes: the line's command
 * and each command after a grammar-confirmed "execute ... run". Free text such as "say function tick"
 * is not a command, so it never matches.
 */
function collectCommandReferenceOffsets(
  kind: CommandReferenceKind,
  name: string,
  command: string,
  add: (start: number, end: number) => void
) {
  if (!command.includes(name)) return;
  const n = escapeRegExp(name);
  for (const segment of getExecutedCommandSegments(command)) {
    const addArg = (arg: ICommandArgument | undefined) => {
      const offset = argumentNameOffset(arg, name);
      if (offset >= 0) add(segment.offset + offset, segment.offset + offset + name.length);
    };
    if (kind === "function") {
      if (segment.name === "function") addArg(segment.args[0]);
      else if (segment.name === "schedule") scheduleFunctionArguments(segment).forEach(addArg);
      continue;
    }
    for (const arg of segment.args) {
      if (arg.value.startsWith("@")) {
        const addAt = (s: number) => {
          const start = segment.offset + arg.start + s;
          add(start, start + name.length);
        };
        if (kind === "tag") selectorTagOffsets(arg.value, name, addAt);
        else selectorObjectiveOffsets(arg.value, n, addAt);
      }
    }
    if (kind === "tag") {
      const action = segment.args[1]?.value;
      if (segment.name === "tag" && (action === "add" || action === "remove")) addArg(segment.args[2]);
    } else {
      objectiveArguments(segment).forEach(addArg);
    }
  }
}

interface IScriptContext {
  text: string;
  scan: IScriptScan;
  /** Undefined when the script doesn't import @minecraft/server, so no call can be an API call. */
  api?: IScriptApiScope;
}

function scriptContext(text: string): IScriptContext {
  const scan = scanScript(text);
  return { text, scan, api: analyzeScriptApi(text, scan) };
}

/** Static string arguments of calls matching pattern whose receiver is proven to be a Script API value. */
function apiCallArguments({ text, scan, api }: IScriptContext, pattern: RegExp): IDecodedScriptString[] {
  return api ? findStaticScriptStrings(text, scan, pattern, (m) => api.isApiCall(m.index)) : [];
}

/** The command each Script API runCommand/runCommandAsync call runs, with a map from its offsets to the source. */
function forEachScriptCommand(
  script: IScriptContext,
  callback: (command: string, toSource: (offset: number) => number) => void
) {
  for (const command of apiCallArguments(script, SCRIPT_COMMAND_CALL)) {
    callback(command.value, (offset) => command.offsets[offset]);
  }
}

/**
 * Script API calls that take an entity filter (EntityQueryOptions, or EntityRaycastOptions, which extends it), and the
 * position of that argument.
 */
const SCRIPT_ENTITY_FILTER_CALLS: [RegExp, number][] = [
  [/\??\.\s*(?:getEntities|getPlayers|matches|getEntitiesFromViewDirection)\s*\(\s*/g, 0],
  [/\??\.\s*getEntitiesFromRay\s*\(\s*/g, 2],
];
/** Entity filter properties that name entity types, tags, and scoreboard objectives. */
const ENTITY_FILTER_PATHS = {
  entity: [["type"], ["excludeTypes"]],
  tag: [["tags"], ["excludeTags"]],
  objective: [["scoreOptions", "objective"]],
};

/** Static strings at the chosen entity filter paths of Script API calls whose receiver is proven. */
function entityFilterStrings({ text, scan, api }: IScriptContext, paths: string[][]): IDecodedScriptString[] {
  if (!api) return [];
  return SCRIPT_ENTITY_FILTER_CALLS.flatMap(([pattern, argument]) =>
    findOptionStrings(text, scan, pattern, paths, argument, (m) => api.isApiCall(m.index))
  );
}

/** Calls add with the source range of each static string whose value is name. */
function addDecodedMatches(strings: IDecodedScriptString[], name: string, add: (start: number, end: number) => void) {
  for (const string of strings) if (string.value === name) add(string.offsets[0], string.offsets[name.length]);
}

/** A reference's start and end offsets in the document's raw text. */
interface IOffsetRange {
  start: number;
  end: number;
}

/**
 * Raw-text ranges of tag, objective, or function-call references in commands the game runs: .mcfunction
 * lines, command strings embedded in JSON, and Script API runCommand strings. Tags and objectives also
 * match Script API calls (addTag, getObjective, ...) and JSON has_tag filters. Comments, other strings,
 * and look-alike calls on project objects are ignored. Both ends of a JSON reference are mapped through
 * escapes, so a name written as "\u0074ick" is replaced whole.
 */
function collectCommandNameOffsets(
  kind: CommandReferenceKind,
  name: string,
  path: string,
  text: string
): IOffsetRange[] {
  const lower = path.toLowerCase();
  const ranges: IOffsetRange[] = [];
  const add = (start: number, end = start + name.length) => ranges.push({ start, end });
  if (lower.endsWith(".mcfunction")) {
    let lineStart = 0;
    for (const line of text.split("\n")) {
      const start = lineStart;
      collectCommandReferenceOffsets(kind, name, line.replace(/\r$/, ""), (s, e) => add(start + s, start + e));
      lineStart += line.length + 1;
    }
  } else if (lower.endsWith(".json")) {
    for (const region of findEmbeddedRegions(text)) {
      if (region.kind !== "command") continue;
      collectCommandReferenceOffsets(kind, name, region.value, (s, e) =>
        add(regionToSourceOffset(region, s), regionToSourceOffset(region, e))
      );
    }
    if (kind === "tag") collectHasTagFilterOffsets(text, name, add);
  } else if (/\.(js|mjs|ts)$/.test(lower)) {
    const script = scriptContext(text);
    forEachScriptCommand(script, (command, toSource) =>
      collectCommandReferenceOffsets(kind, name, command, (s, e) => add(toSource(s), toSource(e)))
    );
    if (kind !== "function") addDecodedMatches(apiCallArguments(script, SCRIPT_REFERENCE_CALLS[kind]), name, add);
    if (kind !== "function") addDecodedMatches(entityFilterStrings(script, ENTITY_FILTER_PATHS[kind]), name, add);
  }
  return ranges;
}

// ---- Function and localization key references ----

/** Commands that take a rawtext JSON message, and the index of that argument. */
const RAWTEXT_ARGUMENT_INDEX: { [command: string]: number } = { tellraw: 1, titleraw: 2 };

/**
 * Ranges (within the command string) of rawtext translate values naming the key. Only the JSON message
 * of a command that the line actually runs and that takes rawtext (tellraw, titleraw) counts, so "say"
 * prose and rawtext text nodes that spell translate:"key" are left alone. A range covers the whole
 * string content, so a key written with JSON escapes is replaced whole.
 */
function collectRawtextTranslateOffsets(command: string, name: string, add: (start: number, end: number) => void) {
  for (const segment of getExecutedCommandSegments(command)) {
    const index = RAWTEXT_ARGUMENT_INDEX[segment.name];
    const arg = index === undefined ? undefined : segment.args[index];
    if (!arg || segment.text[arg.start] !== "{") continue;
    const base = segment.offset + arg.start;
    visit(
      segment.text.substring(arg.start, segment.ownLength),
      {
        onLiteralValue: (value, offset, length, _line, _character, pathSupplier) => {
          if (value !== name) return;
          const path = pathSupplier();
          if (path[0] === "rawtext" && path[path.length - 1] === "translate") {
            add(base + offset + 1, base + offset + length - 1);
          }
        },
      },
      { allowTrailingComma: true, disallowComments: false }
    );
  }
}

/** Whether a SCRIPT_TRANSLATE_KEY match is the translate key (a quoted key only shows its quotes in code). */
function isTranslateKey(text: string, match: RegExpExecArray): boolean {
  return !match[1] || text.substring(match.index + 1, match.index + 10) === "translate";
}

/**
 * @minecraft/server methods that take a RawMessage (world/player sendMessage, ScreenDisplay setActionBar,
 * setTitle, updateSubtitle), matched against the code view just before the call's "(". Forms from
 * @minecraft/server-ui also take RawMessages, but provenance only covers @minecraft/server, so they're omitted.
 */
const SCRIPT_RAW_MESSAGE_CALL = /\??\.\s*(?:sendMessage|setActionBar|setTitle|updateSubtitle)\s*$/;
/** Properties whose value nests another RawMessage (or an array of them). */
const RAW_MESSAGE_NESTING_KEYS = new Set(["rawtext", "with", "subtitle"]);

/** Offset of the innermost unclosed (, [, or { before offset in the code view, or -1. */
function enclosingOpen(code: string, offset: number): number {
  let depth = 0;
  for (let i = offset - 1; i >= 0; i--) {
    const ch = code[i];
    if (ch === ")" || ch === "]" || ch === "}") depth++;
    else if (ch === "(" || ch === "[" || ch === "{") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

function previousNonSpace(code: string, offset: number): number {
  let i = offset - 1;
  while (i >= 0 && /\s/.test(code[i])) i--;
  return i;
}

/** The property name before the ":" at colon: an identifier, or a quoted key read from the source. */
function propertyNameBefore(text: string, code: string, colon: number): string | undefined {
  const end = previousNonSpace(code, colon);
  const quote = code[end];
  if (quote === '"' || quote === "'") {
    const open = code.lastIndexOf(quote, end - 1);
    return open < 0 ? undefined : text.substring(open + 1, end);
  }
  return /[\w$]+$/.exec(code.substring(Math.max(0, end - 100), end + 1))?.[0];
}

/**
 * Whether the translate property at offset sits in an object literal written straight into a RawMessage
 * argument of a provenance-proven @minecraft/server call, possibly nested under rawtext, with, or
 * subtitle (`world.sendMessage({ rawtext: [{ translate: "k" }] })`). Object literals stored in variables,
 * returned from functions, or passed to other calls can't be proven, so they're refused: renaming a .lang
 * key must not rewrite an unrelated `{ translate: ... }` config object.
 */
function isScriptRawMessageTranslate({ text, scan, api }: IScriptContext, offset: number): boolean {
  if (!api) return false;
  const code = scan.code;
  let open = enclosingOpen(code, offset);
  if (code[open] !== "{") return false;
  let viaSubtitle = false;
  for (;;) {
    const before = previousNonSpace(code, open);
    const parent = enclosingOpen(code, open);
    if (before < 0 || parent < 0) return false;
    if (code[before] === ":") {
      const key = propertyNameBefore(text, code, before);
      if (code[parent] !== "{" || !key || !RAW_MESSAGE_NESTING_KEYS.has(key)) return false;
      if (key === "subtitle") viaSubtitle = true;
    } else if (code[before] === "(" || code[before] === "[" || code[before] === ",") {
      if (code[parent] === "(") {
        // Only the first argument is a RawMessage, except setTitle's options.subtitle.
        if (code[before] === "," && !viaSubtitle) return false;
        const start = Math.max(0, parent - 100);
        const call = SCRIPT_RAW_MESSAGE_CALL.exec(code.substring(start, parent));
        return !!call && api.isApiCall(start + call.index);
      }
      if (code[parent] !== "[") return false;
    } else {
      return false;
    }
    open = parent;
  }
}

function addMatches(pattern: RegExp, text: string, add: (start: number) => void) {
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    add(match.index);
    if (match[0].length === 0) pattern.lastIndex++;
  }
}

/** Whether a JSON string at this path names a localization key (rawtext translate, display_name). */
function isLangKeyJsonPath(path: (string | number)[]): boolean {
  const last = path[path.length - 1];
  return (
    last === "translate" ||
    last === "minecraft:display_name" ||
    (last === "value" && path[path.length - 2] === "minecraft:display_name")
  );
}

/**
 * Start offsets of function or lang key references. Only places the game reads them count: function calls
 * in commands (.mcfunction, commands embedded in JSON, script runCommand) and tick.json values; lang key
 * declarations in .lang files and translate/display_name values. Prose, comments, script identifiers, and
 * other strings that happen to match are left alone.
 */
function collectNameReferenceOffsets(
  kind: "function" | "langKey",
  name: string,
  path: string,
  text: string
): IOffsetRange[] {
  const n = escapeRegExp(name);
  const lower = path.toLowerCase().replace(/\\/g, "/");
  const ranges = new Map<number, number>();
  const starts = { add: (start: number, end = start + name.length) => ranges.set(start, end) };

  if (lower.endsWith(".lang")) {
    if (kind === "langKey")
      addMatches(new RegExp(String.raw`(?<=^\uFEFF?[ \t]*)${n}(?=[ \t]*=)`, "gm"), text, (s) => starts.add(s));
  } else if (lower.endsWith(".mcfunction")) {
    // Function calls come from collectCommandNameOffsets.
    if (kind === "langKey") {
      let lineStart = 0;
      for (const line of text.split("\n")) {
        const start = lineStart;
        collectRawtextTranslateOffsets(line.replace(/\r$/, ""), name, (s, e) => starts.add(start + s, start + e));
        lineStart += line.length + 1;
      }
    }
  } else if (lower.endsWith(".json")) {
    for (const region of findEmbeddedRegions(text)) {
      if (region.kind !== "command" || kind !== "langKey") continue;
      collectRawtextTranslateOffsets(region.value, name, (s, e) =>
        starts.add(regionToSourceOffset(region, s), regionToSourceOffset(region, e))
      );
    }
    const isTick = /(^|\/)functions\/tick\.json$/.test(lower);
    visit(
      text,
      {
        onLiteralValue: (value, offset, length, _line, _character, pathSupplier) => {
          // value is decoded, so "\u0074ick" matches "tick"; the range covers the raw literal's content.
          if (value !== name) return;
          const valuePath = pathSupplier();
          const matches =
            kind === "function"
              ? isTick && valuePath.length === 2 && valuePath[0] === "values"
              : isLangKeyJsonPath(valuePath);
          if (matches) starts.add(offset + 1, offset + length - 1);
        },
      },
      { allowTrailingComma: true, disallowComments: false }
    );
  } else if (/\.(js|mjs|ts)$/.test(lower) && kind === "langKey") {
    const script = scriptContext(text);
    const translateKeys = findStaticScriptStrings(
      text,
      script.scan,
      SCRIPT_TRANSLATE_KEY,
      (m) => isTranslateKey(text, m) && isScriptRawMessageTranslate(script, m.index)
    );
    addDecodedMatches(translateKeys, name, starts.add);
    forEachScriptCommand(script, (command, toSource) =>
      collectRawtextTranslateOffsets(command, name, (s, e) => starts.add(toSource(s), toSource(e)))
    );
  }
  return Array.from(ranges, ([start, end]) => ({ start, end }));
}

// ---- Entity, item, and block identifiers ----

export type IdentifierKind = "entity" | "item" | "block";

export interface IIdentifierReference {
  kind: IdentifierKind;
  name: string;
  /** Offsets of the identifier in the file text. */
  start: number;
  end: number;
}

/** Command parameter enums whose values are identifiers of a registry. */
const ENUM_IDENTIFIER_KINDS: { [enumName: string]: IdentifierKind } = {
  EntityType: "entity",
  Item: "item",
  Block: "block",
};
/** description.identifier under these top-level keys declares (or refers to) an identifier. */
const ROOT_IDENTIFIER_KINDS: { [root: string]: IdentifierKind } = {
  "minecraft:entity": "entity",
  "minecraft:client_entity": "entity",
  "minecraft:spawn_rules": "entity",
  "minecraft:item": "item",
  "minecraft:attachable": "item",
  "minecraft:block": "block",
};
/** JSON keys whose string value is an identifier of one registry. */
const JSON_IDENTIFIER_KEYS: { [key: string]: IdentifierKind } = {
  entity_type: "entity",
  spawn_entity: "entity",
  item: "item",
  spawn_item: "item",
  block: "block",
  places_block: "block",
};
/**
 * Component fields whose value (a string or an array of strings) references a definition. Matched only
 * directly under that component, because field names such as "into" mean other things elsewhere.
 */
/**
 * Component fields that hold an identifier, as the keys under the component (array indices aren't listed, so
 * "breeds_with" matches both its object and array forms). Only these paths count, so a field such as "entity" or
 * "def" elsewhere isn't taken for a reference.
 */
const COMPONENT_IDENTIFIER_FIELDS: [component: string, fields: string[], kind: IdentifierKind][] = [
  ["minecraft:transformation", ["into"], "entity"],
  ["minecraft:breedable", ["breed_items"], "item"],
  ["minecraft:breedable", ["breeds_with", "baby_type"], "entity"],
  ["minecraft:breedable", ["breeds_with", "mate_type"], "entity"],
  ["minecraft:tameable", ["tame_items"], "item"],
  ["minecraft:entity_placer", ["entity"], "entity"],
  ["minecraft:shooter", ["def"], "entity"],
];

function componentReferenceKind(path: (string | number)[]): IdentifierKind | undefined {
  const keys = path.filter((p): p is string => typeof p === "string");
  return COMPONENT_IDENTIFIER_FIELDS.find(([component, fields]) => {
    const start = keys.length - fields.length - 1;
    return start >= 0 && keys[start] === component && fields.every((f, i) => keys[start + 1 + i] === f);
  })?.[2];
}
/** .lang key prefixes followed by "<identifier>.name". */
const LANG_IDENTIFIER_PREFIXES: [string, IdentifierKind][] = [
  ["item.spawn_egg.entity.", "entity"],
  ["entity.", "entity"],
  ["item.", "item"],
  ["tile.", "block"],
];
/**
 * Script API calls whose first string argument is an identifier, matched against the code view. Each
 * call counts only when ScriptApiProvenance proves the receiver or class comes from @minecraft/server.
 */
const SCRIPT_IDENTIFIER_CALLS: [
  RegExp,
  IdentifierKind,
  (api: IScriptApiScope, m: RegExpExecArray, code: string) => boolean,
][] = [
  [/\??\.\s*spawnEntity\s*\(\s*/g, "entity", (api, m) => api.isApiCall(m.index)],
  [/\bnew\s+(?:([\w$]+)\s*\.\s*)?([\w$]+)\s*\(\s*/g, "item", (api, m) => api.isApiClass(m[1], m[2], "ItemStack")],
  [
    /(?<![\w$])(?<!(?<!\.\.)\.)(?:([\w$]+)\s*\.\s*)?([\w$]+)\s*\.\s*resolve\s*\(\s*/g,
    "block",
    (api, m, code) =>
      isIdentifierStart(code, m.index) &&
      !followsMemberDot(code, m.index) &&
      api.isApiClass(m[1], m[2], "BlockPermutation"),
  ],
  [/\??\.\s*setType\s*\(\s*/g, "block", (api, m) => api.isApiCall(m.index)],
];

type AddIdentifier = (kind: IdentifierKind, name: string, start: number, end: number) => void;

/** Identifiers in a selector's top-level type= (entity) and hasitem item= (item) arguments. */
function collectSelectorIdentifiers(token: ICommandToken, shift: number, add: AddIdentifier) {
  const text = token.value;
  const base = shift + token.start;
  const addValue = (kind: IdentifierKind, entry: ISelectorArgument) => {
    const value = entryValue(text, entry);
    if (value?.value) add(kind, value.value, base + value.start, base + value.start + value.value.length);
  };
  const addItems = (object: number) => {
    for (const field of groupEntries(text, object)) if (field.key === "item") addValue("item", field);
  };
  for (const arg of selectorArguments(text)) {
    if (arg.key === "type") {
      addValue("entity", arg);
    } else if (arg.key === "hasitem") {
      // hasitem={item=...} or hasitem=[{item=...},{item=...}]
      const group = firstNonSpace(text, text.indexOf("=", arg.start) + 1);
      if (text[group] === "{") addItems(group);
      else if (text[group] === "[") {
        for (const element of groupEntries(text, group)) {
          const brace = firstNonSpace(text, element.start);
          if (text[brace] === "{") addItems(brace);
        }
      }
    }
  }
}

function firstNonSpace(text: string, from: number): number {
  while (from < text.length && /\s/.test(text[from])) from++;
  return from;
}

/** Offset in a JSON string literal's raw content (between its quotes) of the decoded character at index. */
function jsonRawContentOffset(raw: string, index: number): number {
  let offset = 0;
  for (let decoded = 0; decoded < index && offset < raw.length; decoded++) {
    offset += raw[offset] !== "\\" ? 1 : raw[offset + 1] === "u" ? 6 : 2;
  }
  return offset;
}

/** Identifiers in each executed command of a line, typed by the command parameter each token fills. */
function collectCommandIdentifiers(line: string, shift: number, name: string | undefined, add: AddIdentifier) {
  if ((name && !line.includes(name)) || line.trimStart().startsWith("#")) return;
  for (const segment of getExecutedCommandSegments(line)) {
    const command = findCommand(segment.name);
    if (!command) continue;
    const base = shift + segment.offset;
    const tokens = splitSelectorTokens(tokenizeCommand(segment.text.substring(0, segment.ownLength)));
    const values = tokens.map((t) => t.value);
    for (let i = 1; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.value.startsWith("@") && token.value.includes("[")) {
        collectSelectorIdentifiers(token, base, add);
        continue;
      }
      if (name && token.value !== name) continue;
      const kinds = new Set<IdentifierKind>();
      for (const param of getNextParameterCandidates(command, values.slice(1, i)).params) {
        const kind = param.enumName ? ENUM_IDENTIFIER_KINDS[param.enumName] : undefined;
        if (kind) kinds.add(kind);
      }
      if (kinds.size === 1) add(kinds.values().next().value!, token.value, base + token.start, base + token.end);
    }
  }
}

/**
 * Recipe fields whose string value is an item (or a block's item form), as the keys below the recipe's root key at the
 * top of the file, with "*" for any key. A shapeless recipe's ingredients are an array of them. The object forms
 * ({ "item": ... }) are found by their "item" key.
 */
const RECIPE_ITEM_FIELDS: [recipe: string, fields: string[]][] = [
  ["minecraft:recipe_furnace", ["input"]],
  ["minecraft:recipe_furnace", ["output"]],
  ["minecraft:recipe_smithing_transform", ["template"]],
  ["minecraft:recipe_smithing_transform", ["base"]],
  ["minecraft:recipe_smithing_transform", ["addition"]],
  ["minecraft:recipe_smithing_transform", ["result"]],
  ["minecraft:recipe_smithing_trim", ["template"]],
  ["minecraft:recipe_smithing_trim", ["base"]],
  ["minecraft:recipe_smithing_trim", ["addition"]],
  ["minecraft:recipe_brewing_container", ["input"]],
  ["minecraft:recipe_brewing_container", ["reagent"]],
  ["minecraft:recipe_brewing_container", ["output"]],
  ["minecraft:recipe_brewing_mix", ["reagent"]],
  ["minecraft:recipe_shaped", ["key", "*"]],
  ["minecraft:recipe_shaped", ["result"]],
  ["minecraft:recipe_shapeless", ["ingredients"]],
  ["minecraft:recipe_shapeless", ["result"]],
];

function recipeReferenceKind(path: (string | number)[]): IdentifierKind | undefined {
  const last = path.length - 1;
  const keys = typeof path[last] === "number" && path[last - 1] === "ingredients" ? path.slice(0, last) : path;
  const matches = RECIPE_ITEM_FIELDS.some(
    ([recipe, fields]) =>
      keys[0] === recipe && keys.length === fields.length + 1 && fields.every((f, i) => f === "*" || keys[i + 1] === f)
  );
  return matches ? "item" : undefined;
}

function jsonIdentifierKind(path: (string | number)[], parent: JsonNode | undefined): IdentifierKind | undefined {
  const componentKind = componentReferenceKind(path) ?? recipeReferenceKind(path);
  if (componentKind) return componentKind;
  const last = path[path.length - 1];
  if (typeof last !== "string") return undefined;
  if (path.length === 3 && path[1] === "description" && last === "identifier") {
    return ROOT_IDENTIFIER_KINDS[path[0] as string];
  }
  if (JSON_IDENTIFIER_KEYS[last]) return JSON_IDENTIFIER_KEYS[last];
  // Loot table entries: { "type": "item", "name": "<item>" }.
  if (last === "name" && parent) {
    const type = parent.children?.find((p) => p.children?.[0]?.value === "type")?.children?.[1]?.value;
    if (type === "item") return "item";
  }
  return undefined;
}

function collectJsonIdentifiers(path: string, text: string, name: string | undefined, add: AddIdentifier) {
  const tree = parseTree(text, [], { allowTrailingComma: true, disallowComments: false });
  // A resource pack's blocks.json catalog is keyed by block identifier: { "ns:ore": { "sound": "stone" } }.
  // Block definitions (BP/blocks/*.json) have a "minecraft:block" root instead, so they are not catalogs.
  const isBlockCatalog =
    /(^|\/)blocks\.json$/i.test(path.replace(/\\/g, "/")) &&
    tree?.type === "object" &&
    !tree.children?.some((p) => p.children?.[0]?.value === "minecraft:block");
  if (tree && isBlockCatalog) {
    for (const prop of tree.children ?? []) {
      const key = prop.children?.[0];
      if (!key || key.value === "format_version" || prop.children?.[1]?.type !== "object") continue;
      if (typeof key.value !== "string" || (name && key.value !== name)) continue;
      add("block", key.value, key.offset + 1, key.offset + key.length - 1);
    }
  }
  const walk = (node: JsonNode, path: (string | number)[], parent: JsonNode | undefined) => {
    if (node.type === "object") {
      for (const prop of node.children ?? []) {
        const key = prop.children?.[0]?.value;
        const value = prop.children?.[1];
        if (typeof key === "string" && value) walk(value, [...path, key], node);
      }
    } else if (node.type === "array") {
      node.children?.forEach((child, i) => walk(child, [...path, i], parent));
    } else if (node.type === "string" && (!name || node.value === name || node.value.startsWith(name + "<"))) {
      const kind = jsonIdentifierKind(path, parent);
      // An entity reference may name a spawn event after it ("ns:mob<ns:event>"), which stays unchanged.
      // node.value is decoded, so the identifier's end is mapped back through any escapes in the raw text.
      const id = kind === "entity" ? node.value.replace(/<[^<>]*>$/, "") : node.value;
      if (kind) {
        const raw = text.substring(node.offset + 1, node.offset + node.length - 1);
        add(kind, id, node.offset + 1, node.offset + 1 + jsonRawContentOffset(raw, id.length));
      }
    }
  };
  if (tree) walk(tree, [], undefined);

  for (const region of findEmbeddedRegions(text)) {
    if (region.kind !== "command") continue;
    collectCommandIdentifiers(region.value, 0, name, (kind, id, start, end) =>
      add(kind, id, regionToSourceOffset(region, start), regionToSourceOffset(region, end))
    );
  }
}

function collectLangIdentifiers(text: string, name: string | undefined, add: AddIdentifier) {
  let lineStart = 0;
  for (const line of text.split("\n")) {
    const entry = parseLangFile(line).entries[0];
    const key = entry?.key.trimEnd();
    if (key && key.endsWith(".name") && (!name || key.includes(name))) {
      const prefix = LANG_IDENTIFIER_PREFIXES.find(([p]) => key.startsWith(p));
      if (prefix) {
        const id = key.substring(prefix[0].length, key.length - ".name".length);
        const start = lineStart + entry.keyStart + prefix[0].length;
        add(prefix[1], id, start, start + id.length);
      }
    }
    lineStart += line.length + 1;
  }
}

/**
 * Entity, item, and block identifiers in a file, each typed by where it appears: the command parameter
 * it fills, its JSON field, or its .lang key. An ID shared by two registries (an entity and an item named
 * "ns:x") is only reported for the registry that the context selects. When name is given, only
 * identifiers with that name are returned.
 */
export function collectIdentifierReferences(path: string, text: string, name?: string): IIdentifierReference[] {
  const lower = path.toLowerCase();
  const isScript = /\.(js|mjs|ts)$/.test(lower);
  // JSON and script strings can spell a name with escapes ("\u0077and"), so only skip such a file without any.
  if (name && !text.includes(name) && !((lower.endsWith(".json") || isScript) && text.includes("\\"))) return [];
  const results: IIdentifierReference[] = [];
  const add: AddIdentifier = (kind, id, start, end) => {
    if (!name || id === name) results.push({ kind, name: id, start, end });
  };
  if (lower.endsWith(".mcfunction")) {
    let lineStart = 0;
    for (const line of text.split("\n")) {
      collectCommandIdentifiers(line.replace(/\r$/, ""), lineStart, name, add);
      lineStart += line.length + 1;
    }
  } else if (lower.endsWith(".json")) {
    collectJsonIdentifiers(path, text, name, add);
  } else if (lower.endsWith(".lang")) {
    collectLangIdentifiers(text, name, add);
  } else if (isScript) {
    const script = scriptContext(text);
    const { scan, api } = script;
    for (const [pattern, kind, isApi] of api ? SCRIPT_IDENTIFIER_CALLS : []) {
      for (const { value, offsets } of findStaticScriptStrings(text, scan, pattern, (m) => isApi(api!, m, scan.code))) {
        if (/^[^"'`\s]+$/.test(value)) add(kind, value, offsets[0], offsets[value.length]);
      }
    }
    for (const { value, offsets } of entityFilterStrings(script, ENTITY_FILTER_PATHS.entity)) {
      if (/^[^"'`\s]+$/.test(value)) add("entity", value, offsets[0], offsets[value.length]);
    }
    forEachScriptCommand(script, (command, toSource) =>
      collectCommandIdentifiers(command, 0, name, (kind, id, start, end) =>
        add(kind, id, toSource(start), toSource(end))
      )
    );
  }
  return results;
}

function comparePositions(a: IPosition, b: IPosition): number {
  return a.line - b.line || a.character - b.character;
}

class LineMap {
  private readonly starts: number[] = [0];
  constructor(text: string) {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1);
  }
  public positionAt(offset: number): IPosition {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return { line: low, character: offset - this.starts[low] };
  }
}

/** Whether a "major.minor.patch" version is at least the minimum; a missing version satisfies anything. */
function satisfiesVersion(version: string | undefined, minimum: string | undefined): boolean {
  if (!version || !minimum) return true;
  const have = version.split(".").map(Number);
  const want = minimum.split(".").map(Number);
  for (let i = 0; i < Math.max(have.length, want.length); i++) {
    if ((have[i] ?? 0) !== (want[i] ?? 0)) return (have[i] ?? 0) > (want[i] ?? 0);
  }
  return true;
}

/**
 * Whether the pack holding definitionPath is always loaded when the pack holding fromPath is: the same pack, or one
 * it depends on, directly or through other packs, at a version the dependency accepts. A file outside any pack can
 * see every pack. Packs that a world applies together aren't modeled, so those links aren't followed.
 */
function isAlwaysLoadedWith(index: WorkspaceIndex, definitionPath: string, fromPath: string): boolean {
  const from = index.getPackForFile(fromPath);
  const target = index.getPackForFile(definitionPath);
  if (!from || !target) return true;
  const loaded = new Set<IPackInfo>([from]);
  const pending = [from];
  for (let pack = pending.shift(); pack; pack = pending.shift()) {
    if (pack === target) return true;
    for (const uuid of pack.dependencies ?? []) {
      for (const dependency of index.packs) {
        if (
          dependency.uuid === uuid &&
          !loaded.has(dependency) &&
          satisfiesVersion(dependency.version, pack.dependencyVersions?.[uuid])
        ) {
          loaded.add(dependency);
          pending.push(dependency);
        }
      }
    }
  }
  return false;
}

/**
 * Whether a definition is visible from a file: its pack is always loaded with the file's pack, or, for a file in a
 * resource pack, the definition's pack loads that resource pack (a behavior pack depends on its resource pack, so an
 * attachable for a block's item lives in a pack the block's pack depends on).
 */
function isVisibleFrom(index: WorkspaceIndex, definitionPath: string, fromPath: string): boolean {
  if (definitionPath === DECLARED_DEFINITION_PATH) return true;
  if (isAlwaysLoadedWith(index, definitionPath, fromPath)) return true;
  return index.getPackForFile(fromPath)?.type === "resource" && isAlwaysLoadedWith(index, fromPath, definitionPath);
}

/** Whether a reference starts at a definition location; JSON identifier locations point at the opening quote. */
function isAt(reference: ILocationRange, definition: IDefinitionLocation): boolean {
  const { line, character } = reference.range.start;
  return (
    reference.path === definition.path &&
    line === definition.line &&
    (character === definition.character || character === definition.character + 1)
  );
}

/** Ranges of every reference to a definition within a file's text. */
export function findReferenceRanges(kind: ReferenceKind, name: string, path: string, text: string): IRange[] {
  if (!name) return [];
  const map = new LineMap(text);
  if (kind === "entity" || kind === "item" || kind === "block") {
    return collectIdentifierReferences(path, text, name)
      .filter((r) => r.kind === kind)
      .map((r) => ({ start: map.positionAt(r.start), end: map.positionAt(r.end) }))
      .sort((a, b) => a.start.line - b.start.line || a.start.character - b.start.character);
  }
  const seen = new Set<number>();
  const ranges: IRange[] = [];
  const addRange = ({ start, end }: IOffsetRange) => {
    if (!seen.has(start)) {
      seen.add(start);
      ranges.push({ start: map.positionAt(start), end: map.positionAt(end) });
    }
  };
  if (kind === "function" || kind === "langKey") {
    collectNameReferenceOffsets(kind, name, path, text).forEach(addRange);
  }
  if (kind === "function" || kind === "tag" || kind === "objective") {
    collectCommandNameOffsets(kind, name, path, text).forEach(addRange);
  }
  return ranges.sort((a, b) => a.start.line - b.start.line || a.start.character - b.start.character);
}

function wordRangeAt(line: string, character: number): { word: string; start: number } {
  const head = new RegExp(`${WORD_CHAR}*$`).exec(line.substring(0, character))?.[0] ?? "";
  const tail = new RegExp(`^${WORD_CHAR}*`).exec(line.substring(character))?.[0] ?? "";
  return { word: head + tail, start: character - head.length };
}

/**
 * The content of the quoted argument around a character ("on duty" in tag="on duty"), for names that are written in
 * quotes because they contain spaces. Undefined outside quotes, or when the content has escapes.
 */
function quotedArgumentAt(line: string, character: number): { word: string; start: number } | undefined {
  let open = -1;
  let backslashes = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && backslashes % 2 === 0) {
      if (open < 0) {
        open = i;
      } else {
        const word = line.substring(open + 1, i);
        if (character > open && character <= i)
          return word && !word.includes("\\") ? { word, start: open + 1 } : undefined;
        open = -1;
      }
    }
    backslashes = c === "\\" ? backslashes + 1 : 0;
  }
  return undefined;
}

/** Collapse runs of spaces outside quoted strings. */
function collapseSpaces(command: string): string {
  let result = "";
  let quoted = false;
  let backslashes = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    // Only an odd run of backslashes escapes a quote; "\\" before a quote is an encoded backslash.
    if (c === '"' && backslashes % 2 === 0) quoted = !quoted;
    backslashes = c === "\\" ? backslashes + 1 : 0;
    const ch = !quoted && c === "\t" ? " " : c;
    if (!quoted && ch === " " && result.endsWith(" ")) continue;
    result += ch;
  }
  return result;
}

/**
 * Offset in body where the executed command's free-text argument begins (just after the preceding
 * token, so its leading spacing is kept too), or -1 when it has none.
 */
function freeTextStart(body: string): number {
  const segment = getExecutedCommandSegments(body).pop();
  const command = segment ? findCommand(segment.name) : undefined;
  if (!segment || !command) return -1;
  const values = segment.args.map((a) => a.value);
  for (const { params } of command.overloads) {
    const last = params.length - 1;
    if (last < 0 || !FREE_TEXT_PARAM_TYPES.has(params[last].type) || segment.args.length <= last) continue;
    if (!getOverloadProgress(params, values.slice(0, last)).compatible) continue;
    return segment.offset + (last === 0 ? segment.name.length : segment.args[last - 1].end);
  }
  return -1;
}

function subsequenceMatch(query: string, value: string): boolean {
  let q = 0;
  for (let i = 0; i < value.length && q < query.length; i++) if (value[i] === query[q]) q++;
  return q === query.length;
}

// ---- Service ----

export class BedrockLanguageService {
  /** Editor-level settings; folder settings and then project .mcattributes values take precedence. */
  public editorSettings: Partial<IProjectFeatureSettings> = {};
  /** Editor settings scoped to a workspace folder (keyed by the folder path), overriding editorSettings. */
  public folderEditorSettings = new Map<string, Partial<IProjectFeatureSettings>>();

  constructor(public readonly indexes: IWorkspaceIndexProvider) {}

  /** The project index that owns a path (the first project when no path is given). */
  public indexFor(path?: string): WorkspaceIndex {
    return this.indexes.indexFor(path);
  }

  /** Settings for a file: defaults, editor settings, its folder's settings, then its project's .mcattributes. */
  public getSettings(path?: string): IProjectFeatureSettings {
    const index = this.indexFor(path);
    const root = index.roots[0];
    let folder: Partial<IProjectFeatureSettings> | undefined;
    if (root !== undefined) {
      this.folderEditorSettings.forEach((value, key) => {
        if (index.pathKey(key) === index.pathKey(root)) folder = value;
      });
    }
    return resolveProjectFeatureSettings(index.attributes, {
      ...DEFAULT_PROJECT_FEATURE_SETTINGS,
      ...this.editorSettings,
      ...folder,
    });
  }

  // ---- Diagnostics ----

  public getDiagnostics(path: string, text: string, languageId?: string): IDiagnostic[] {
    const index = this.indexFor(path);
    const settings = this.getSettings(path);
    if (!settings.diagnosticsEnabled || index.isExcluded(path)) {
      return [];
    }
    const language = getDocumentLanguage(path, languageId);
    const minEngineVersion = index.getPackForFile(path)?.minEngineVersion;
    let diagnostics: IDiagnostic[] = [];

    switch (language) {
      case "mcfunction":
        if (settings.mcfunctionDiagnostics) {
          diagnostics = commandDiagnosticGenerator.analyzeFile(text, { minEngineVersion });
          text
            .split(/\r?\n/)
            .forEach((line, i) =>
              diagnostics.push(...this.getCommandReferenceDiagnostics(line, i + 1, 0, settings, index))
            );
        }
        break;
      case "lang":
        if (settings.langDiagnostics) diagnostics = langDiagnosticGenerator.analyze(text);
        break;
      case "molang":
        diagnostics = this.getMolangFileDiagnostics(text, minEngineVersion);
        break;
      case "json":
        if (settings.jsonDiagnostics && index.getPackForFile(path)) {
          diagnostics = this.getEmbeddedJsonDiagnostics(text, minEngineVersion, settings, index);
        }
        break;
      case "project":
        if (/(^|[\\/])\.mcignore$/i.test(path)) diagnostics = getMcIgnoreDiagnostics(text);
        break;
    }

    return filterSuppressedDiagnostics(diagnostics, parseDisableDirectives(text), getDisabledCodes(index.attributes));
  }

  private getMolangFileDiagnostics(text: string, minEngineVersion?: string): IDiagnostic[] {
    // Molang statements may span lines; analyze the whole file and map flat columns back to lines.
    const flat = blankMolangLineComments(text).replace(/[\r\n]/g, " ");
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
    const toPosition = (column: number) => {
      const offset = column - 1;
      let line = 0;
      while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) line++;
      return { line: line + 1, column: offset - lineStarts[line] + 1 };
    };
    return molangDiagnosticGenerator.analyze(flat, 1, 0, { minEngineVersion }).map((d) => {
      const start = toPosition(d.startColumn);
      const end = toPosition(d.endColumn);
      return { ...d, startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column };
    });
  }

  private getEmbeddedJsonDiagnostics(
    text: string,
    minEngineVersion: string | undefined,
    settings: IProjectFeatureSettings,
    index: WorkspaceIndex
  ): IDiagnostic[] {
    const diagnostics: IDiagnostic[] = [];
    // The engine versions embedded Molang by the document's format_version; commands follow the pack.
    const molangVersion = getDocumentFormatVersion(text) ?? minEngineVersion;
    let balancedArrays: Set<string> | undefined;
    for (const region of findEmbeddedRegions(text)) {
      if (region.kind === "molang") {
        let found = molangDiagnosticGenerator.analyze(region.value, 1, 0, {
          minEngineVersion: molangVersion,
          querySet: region.querySet,
        });
        if (region.arrayKey && found.some((d) => d.code === "MOLANG_PARSE_ERROR" && BALANCE_ERROR.test(d.message))) {
          balancedArrays ??= findBalancedStringArrays(text);
          if (balancedArrays.has(region.arrayKey)) {
            found = found.filter((d) => !(d.code === "MOLANG_PARSE_ERROR" && BALANCE_ERROR.test(d.message)));
          }
        }
        diagnostics.push(...shiftDiagnostics(found, region));
      } else if (settings.mcfunctionDiagnostics) {
        const found = [
          ...commandDiagnosticGenerator.analyzeLine(region.value, 1, { minEngineVersion }),
          ...this.getCommandReferenceDiagnostics(region.value, 1, 0, settings, index),
        ];
        diagnostics.push(...shiftDiagnostics(found, region));
      }
    }
    return diagnostics;
  }

  /**
   * Project-aware checks for a single command line: referenced functions must exist, and tags,
   * objectives, and custom entities should be defined somewhere in the project (or in .mcdefinitions).
   */
  public getCommandReferenceDiagnostics(
    line: string,
    lineNumber: number,
    columnShift: number,
    settings: IProjectFeatureSettings = this.getSettings(),
    index: WorkspaceIndex = this.indexFor()
  ): IDiagnostic[] {
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.startsWith("#") || !index.packs.some((p) => p.type === "behavior")) {
      return [];
    }
    const diagnostics: IDiagnostic[] = [];
    const report = (start: number, end: number, message: string, severity: DiagnosticSeverity, code: string) =>
      diagnostics.push({
        startLine: lineNumber,
        startColumn: columnShift + start + 1,
        endLine: lineNumber,
        endColumn: columnShift + end + 1,
        message,
        severity,
        source: "MCTools",
        code,
      });

    for (const segment of getExecutedCommandSegments(line)) {
      const target = segment.args[0];
      const start = (arg: ICommandArgument) => segment.offset + arg.start;
      if (segment.name === "function" && target) {
        const name = target.value.replace(/^"|"$/g, "");
        if (!index.functions.has(name)) {
          report(
            start(target),
            start(target) + target.value.length,
            `Function "${name}" was not found in any behavior pack.`,
            DiagnosticSeverity.Error,
            "FUNCTION_NOT_FOUND"
          );
        }
      }
      if (segment.name === "summon" && target) this.checkEntity(index, target.value, start(target), report);
      // "scoreboard objectives ..." declares or displays objectives rather than reading them.
      if (settings.objectiveDiagnostics && !(segment.name === "scoreboard" && target?.value === "objectives")) {
        for (const objective of objectiveArguments(segment)) {
          if (objective) this.checkObjective(index, objective.value, start(objective), report);
        }
      }
    }

    for (const token of splitSelectorTokens(tokenizeCommand(line))) {
      if (token.value.startsWith("@") && token.value.includes("[")) {
        this.checkSelector(index, token, settings, report);
      }
    }
    return diagnostics;
  }

  private checkObjective(
    index: WorkspaceIndex,
    value: string,
    start: number,
    report: (s: number, e: number, m: string, sev: DiagnosticSeverity, c: string) => void
  ) {
    const name = value.replace(/^"|"$/g, "");
    if (name && name !== "*" && !index.objectives.has(name)) {
      report(
        start,
        start + value.length,
        `Scoreboard objective "${name}" is never created with "scoreboard objectives add". Add it to .mcdefinitions if it is created elsewhere.`,
        DiagnosticSeverity.Warning,
        "OBJECTIVE_UNDEFINED"
      );
    }
  }

  private checkEntity(
    index: WorkspaceIndex,
    value: string,
    start: number,
    report: (s: number, e: number, m: string, sev: DiagnosticSeverity, c: string) => void
  ) {
    // Selector values may be negated and/or quoted (type=!"ns:id"); the range covers just the id.
    let idStart = value.startsWith("!") ? 1 : 0;
    let idEnd = value.length;
    if (idEnd - idStart >= 2 && value[idStart] === '"' && value[idEnd - 1] === '"') {
      idStart++;
      idEnd--;
    }
    const id = value.substring(idStart, idEnd);
    const colon = id.indexOf(":");
    if (colon <= 0 || id.substring(0, colon) === "minecraft" || index.entities.has(id)) {
      return;
    }
    report(
      start + idStart,
      start + idEnd,
      `Entity "${id}" is not defined in any behavior pack in this workspace.`,
      DiagnosticSeverity.Warning,
      "ENTITY_UNDEFINED"
    );
  }

  private checkSelector(
    index: WorkspaceIndex,
    token: ICommandToken,
    settings: IProjectFeatureSettings,
    report: (s: number, e: number, m: string, sev: DiagnosticSeverity, c: string) => void
  ) {
    // A selector still being typed has no "]" yet; close it so its last argument is checked too.
    const selector = findSelectorClose(token.value) >= 0 ? token.value : token.value + "]";
    for (const arg of selectorArguments(selector)) {
      const pair = selector.slice(arg.start, arg.end);
      const rawValue = pair.substring(pair.indexOf("=") + 1);
      const valueStart =
        token.start + arg.start + pair.indexOf("=") + 1 + (rawValue.length - rawValue.trimStart().length);
      if (arg.key === "tag" && settings.tagDiagnostics) {
        const value = entryValue(selector, arg)?.value;
        if (value && !index.tags.has(value)) {
          report(
            valueStart,
            valueStart + rawValue.trim().length,
            `Tag "${value}" is never added with "tag ... add". Add it to .mcdefinitions if it is added elsewhere.`,
            DiagnosticSeverity.Warning,
            "TAG_UNDEFINED"
          );
        }
      } else if (arg.key === "type") {
        this.checkEntity(index, rawValue.trim(), valueStart, report);
      } else if (arg.key === "scores" && settings.objectiveDiagnostics) {
        const brace = selector.indexOf("{", arg.start);
        if (brace < 0 || brace >= arg.end) continue;
        for (const entry of groupEntries(selector, brace)) {
          const objective = selector.slice(entry.start, entry.end).split("=")[0];
          const leading = objective.length - objective.trimStart().length;
          if (objective.trim())
            this.checkObjective(index, objective.trim(), token.start + entry.start + leading, report);
        }
      }
    }
  }

  // ---- Completions ----

  public getCompletions(path: string, text: string, position: IPosition, languageId?: string): ICompletionItem[] {
    const language = getDocumentLanguage(path, languageId);
    const index = this.indexFor(path);
    if (language === "json" && !index.getPackForFile(path)) return [];
    const line = getLine(text, position.line);

    switch (language) {
      case "mcfunction": {
        // VS Code's word pattern for mcfunction includes "!", so without an explicit range a negated
        // selector value (type=!test:gh) would be filtered against "!test:gh" and lose its "!". The range covers
        // the rest of the token too: accepting an identifier in the middle of one replaces it, rather than
        // leaving the old suffix ("minecraft:zombiembie"), whichever insert mode the editor uses.
        const start = { line: position.line, character: commandReplaceStart(line, position.character) };
        const end = commandReplaceEnd(line, position.character);
        return this.getCommandCompletions(line, position.character, index).map((item) =>
          item.replaceRange
            ? item
            : {
                ...item,
                replaceRange: {
                  start,
                  end: {
                    line: position.line,
                    character: itemReplaceEnd(item, line, start.character, end, position.character),
                  },
                },
              }
        );
      }
      case "lang": {
        const settings = this.getSettings(path);
        const custom = (ids: string[]) => ids.filter((id) => !id.startsWith("minecraft:"));
        return langCompletionGenerator.generateCompletions({
          lineText: line,
          cursorOffset: position.character,
          documentText: text,
          entities: custom(index.getIds("entity")),
          blocks: custom(index.getIds("block")),
          items: custom(index.getIds("item")),
          includeComments: settings.langCommentCompletion,
          includeDynamicKeys: settings.langDynamicCompletion,
        });
      }
      case "molang":
        return this.getMolangCompletions(line, position.character);
      case "json":
        return this.getSettings(path).jsonCompletion ? this.getJsonEmbeddedCompletions(text, position, index) : [];
      case "project":
        return this.getProjectFileCompletions(path, line, position.character);
      default:
        return [];
    }
  }

  private getMolangCompletions(expression: string, offset: number, querySet?: string): ICompletionItem[] {
    const context = molangParser.getCursorContext(expression, offset);
    const prefix = /[\w.]*$/.exec(expression.substring(0, offset))?.[0] ?? context.prefix;
    return molangCompletionGenerator.generateCompletions({
      expression,
      cursorOffset: offset,
      prefix,
      inFunction: context.inFunction,
      functionName: context.functionName,
      querySet,
    });
  }

  private getJsonEmbeddedCompletions(text: string, position: IPosition, index: WorkspaceIndex): ICompletionItem[] {
    const offset = positionToOffset(text, position);
    const region = findRegionAt(text, offset, undefined, true, true);
    if (!region) return [];
    const inner = sourceToRegionOffset(region, offset);
    const items =
      region.kind === "command"
        ? this.getCommandCompletions(region.value, inner, index)
        : this.getMolangCompletions(region.value, inner, region.querySet);

    // The host JSON language would pick its own word range (breaking at ":" and "."), so give each item an
    // explicit range covering the embedded token, with both ends mapped back through any escapes. A JSON string
    // is on one line, so a source offset maps to a character on the cursor's line.
    if (regionToSourceOffset(region, inner) !== offset) return items;
    const start =
      region.kind === "command"
        ? commandReplaceStart(region.value, inner)
        : inner - (/[\w.]*$/.exec(region.value.substring(0, inner))?.[0].length ?? 0);
    const end =
      region.kind === "command" ? commandReplaceEnd(region.value, inner) : molangReplaceEnd(region.value, inner);
    const at = (regionOffset: number): IPosition => ({
      line: position.line,
      character: position.character + (regionToSourceOffset(region, regionOffset) - offset),
    });
    return items.map((item) => ({
      ...item,
      insertText: escapeJsonStringContent(item.insertText ?? item.label, item.isSnippet),
      replaceRange: { start: at(start), end: at(itemReplaceEnd(item, region.value, start, end, inner)) },
    }));
  }

  private getProjectFileCompletions(path: string, line: string, character: number): ICompletionItem[] {
    const before = line.substring(0, character);
    const name = normalizePath(path).toLowerCase();
    if (before.includes("=")) return [];
    if (name.endsWith(".mcdefinitions")) {
      return MC_DEFINITION_KINDS.map((kind) => ({
        label: kind,
        kind: CompletionItemKind.Property,
        insertText: `${kind}=`,
      }));
    }
    if (name.endsWith(".mcattributes")) {
      return [
        "education.enable",
        "diagnostic.enable",
        "diagnostic.json",
        "diagnostic.lang",
        "diagnostic.mcfunction",
        "diagnostic.objective",
        "diagnostic.tags",
        "diagnostic.disable.",
        "completion.json",
        "completion.lang.comments",
        "completion.lang.dynamic",
      ].map((key) => ({
        label: key,
        kind: CompletionItemKind.Property,
        insertText: key.endsWith(".") ? key : `${key}=`,
      }));
    }
    return [];
  }

  /** Engine-driven completions for a command line (or command string) at a 0-based character. */
  public getCommandCompletions(
    line: string,
    character: number,
    index: WorkspaceIndex = this.indexFor()
  ): ICompletionItem[] {
    if (line.trimStart().startsWith("#")) return [];
    const bodyStart = commandBodyStart(line);
    if (character < bodyStart) return [];
    const body = line.substring(bodyStart);
    const offset = character - bodyStart;
    const nestedStart = innermostCommandStart(body, offset);
    const before = body.substring(nestedStart, offset);

    const tokens = tokenizeCommand(before);
    const endsWithSpace = before.length === 0 || before.endsWith(" ");
    const partial = endsWithSpace ? "" : (tokens[tokens.length - 1]?.value ?? "");
    const complete = endsWithSpace ? tokens : tokens.slice(0, -1);

    // Selector arguments: @e[ty|  or  @e[tag=|
    if (partial.startsWith("@")) {
      return this.getSelectorCompletions(partial, index);
    }

    if (complete.length === 0) {
      return this.getCommandNameCompletions();
    }

    const command = findCommand(complete[0].value.replace(/^\//, ""));
    if (!command) return [];
    const argumentTokens = splitSelectorTokens(complete.slice(1)).map((t) => t.value);
    const candidates = getNextParameterCandidates(command, argumentTokens);

    const items: ICompletionItem[] = [];
    if (candidates.expectsCommandName) items.push(...this.getCommandNameCompletions());
    for (const param of candidates.params) items.push(...this.getParameterCompletions(param, index));

    const seen = new Set<string>();
    return items.filter((item) => !seen.has(item.label) && seen.add(item.label));
  }

  private getCommandNameCompletions(): ICompletionItem[] {
    const knowledge = getBedrockKnowledge();
    return MINECRAFT_COMMANDS.filter((c) => !c.aliasOf).map((cmd) => ({
      label: cmd.name,
      kind: CompletionItemKind.Keyword,
      detail: cmd.description,
      documentation: (cmd.usages ?? [cmd.syntax]).map((u) => `\`${u}\``).join("\n\n"),
      insertText: cmd.name,
      sortText: knowledge.commands.some((k) => k.name === cmd.name && k.permissionLevel <= 1)
        ? `0_${cmd.name}`
        : `1_${cmd.name}`,
    }));
  }

  private getParameterCompletions(param: IKnowledgeCommandParam, index: WorkspaceIndex): ICompletionItem[] {
    const detail = `${param.name}: ${param.enumName ?? param.type}${param.optional ? " (optional)" : ""}`;
    const values = (labels: readonly string[], kind: CompletionItemKind, sortPrefix = "1") =>
      labels.map((label) => ({ label, kind, detail, sortText: `${sortPrefix}_${label}` }));

    switch (param.type) {
      case "SELECTION":
      case "WILDCARDSELECTION": {
        const selectors = Object.entries(SELECTOR_TYPES).map(([type, info]) => ({
          label: `@${type}`,
          kind: CompletionItemKind.Value,
          detail: info.description,
          sortText: `0_@${type}`,
        }));
        return param.type === "WILDCARDSELECTION"
          ? [
              ...selectors,
              { label: "*", kind: CompletionItemKind.Value, detail: "Every tracked score holder", sortText: "1_*" },
            ]
          : selectors;
      }
      case "POSITION":
      case "POSITION_FLOAT":
        return [
          {
            label: "~ ~ ~",
            kind: CompletionItemKind.Value,
            detail: `${param.name}: relative position`,
            sortText: "0_~",
          },
          { label: "^ ^ ^", kind: CompletionItemKind.Value, detail: `${param.name}: local position`, sortText: "1_^" },
        ];
      case "RVAL":
        return [{ label: "~", kind: CompletionItemKind.Value, detail, sortText: "0_~" }];
      case "PATHCOMMAND":
        return values(index.getIds("function"), CompletionItemKind.Function, "0");
    }

    if (!param.enumName) return [];

    const items: ICompletionItem[] = [];
    switch (param.enumName) {
      case "EntityType":
        items.push(...values(index.getIds("entity"), CompletionItemKind.Entity, "0"));
        break;
      case "Block":
        items.push(...values(index.getIds("block"), CompletionItemKind.Block, "0"));
        break;
      case "Item":
        items.push(...values(index.getIds("item"), CompletionItemKind.Item, "0"));
        break;
      case "EntityEvents":
        items.push(...values(index.getIds("event"), CompletionItemKind.Event, "0"));
        break;
      case "ScoreboardObjectives":
        items.push(...values(index.getIds("objective"), CompletionItemKind.Variable, "0"));
        break;
      case "TagValues":
        items.push(...values(index.getIds("tag"), CompletionItemKind.Constant, "0"));
        break;
    }
    items.push(...values(getCommandEnumValues(param.enumName), CompletionItemKind.EnumMember));
    return items;
  }

  private getSelectorCompletions(partial: string, index: WorkspaceIndex): ICompletionItem[] {
    const open = partial.indexOf("[");
    if (open < 0) {
      return Object.entries(SELECTOR_TYPES).map(([type, info]) => ({
        label: `@${type}`,
        kind: CompletionItemKind.Value,
        detail: info.description,
      }));
    }
    if (findSelectorClose(partial) >= 0) return [];

    // The argument being typed starts after the last comma outside scores={...} and hasitem=[...].
    const lastPair = partial.substring(selectorPairStart(partial, open));
    const eq = lastPair.indexOf("=");
    if (eq < 0) {
      return SELECTOR_ARGUMENTS.map((arg) => ({
        label: arg.name,
        kind: CompletionItemKind.Property,
        detail: arg.description,
        documentation: `**Example:** \`${arg.example}\``,
        insertText: `${arg.name}=`,
      }));
    }

    const key = lastPair.substring(0, eq).trim();
    const negatable = (ids: string[], kind: CompletionItemKind) => ids.map((label) => ({ label, kind }));
    switch (key) {
      case "tag":
        return negatable(index.getIds("tag"), CompletionItemKind.Constant);
      case "family":
        return negatable(index.getIds("family"), CompletionItemKind.Constant);
      case "type":
        return negatable([...index.getIds("entity"), ...getCommandEnumValues("EntityType")], CompletionItemKind.Entity);
      case "scores": {
        // Inside scores={a=1,b=2,...}: complete an objective name unless its "=value" is being typed.
        const value = lastPair.substring(eq + 1).trimStart();
        const body = value.startsWith("{") ? value.substring(1) : value;
        const entry = body.substring(body.lastIndexOf(",") + 1);
        if (entry.includes("=") || entry.includes("}")) return [];
        return index
          .getIds("objective")
          .map((label) => ({ label, kind: CompletionItemKind.Variable, insertText: `${label}=` }));
      }
      case "m":
        return ["survival", "creative", "adventure", "spectator"].map((label) => ({
          label,
          kind: CompletionItemKind.EnumMember,
        }));
      default:
        return [];
    }
  }

  // ---- Hover ----

  public getHover(path: string, text: string, position: IPosition, languageId?: string): IHoverContent | null {
    const language = getDocumentLanguage(path, languageId);
    const index = this.indexFor(path);
    if (language === "json" && !index.getPackForFile(path)) return null;
    const line = getLine(text, position.line);

    switch (language) {
      case "mcfunction":
        return this.getCommandHover(line, position.character, index);
      case "molang":
        return molangHoverGenerator.generateHover(line, position.character);
      case "lang": {
        const key = line.substring(0, Math.max(0, line.indexOf("="))).trim();
        const others: { language: string; value: string }[] = [];
        index.langKeys.forEach((keys, lang) => {
          if (keys.has(key)) others.push({ language: lang, value: this.readLangValue(keys.get(key)!) ?? "" });
        });
        return langHoverGenerator.generateHover(line, others);
      }
      case "json": {
        const offset = positionToOffset(text, position);
        const region = findRegionAt(text, offset);
        if (!region) return null;
        const inner = sourceToRegionOffset(region, offset);
        return region.kind === "molang"
          ? molangHoverGenerator.generateHover(region.value, inner)
          : this.getCommandHover(region.value, inner, index);
      }
      default:
        return null;
    }
  }

  /** Returns the text of the line at a definition location; lets hover show values from other .lang files. */
  public langLineReader?: (location: IDefinitionLocation) => string | undefined;

  private readLangValue(location: IDefinitionLocation): string | undefined {
    const lineText = this.langLineReader?.(location);
    if (lineText === undefined) return undefined;
    return parseLangFile(lineText).entries[0]?.value;
  }

  private getCommandHover(line: string, character: number, index: WorkspaceIndex): IHoverContent | null {
    const bodyStart = commandBodyStart(line);
    if (character < bodyStart) return null;
    const body = line.substring(bodyStart);
    const nestedStart = innermostCommandStart(body, character - bodyStart);
    const nested = body.substring(nestedStart);
    const offset = character - bodyStart - nestedStart;

    const token = tokenizeCommand(nested).find((t) => offset >= t.start && offset <= t.end);
    const command = tokenizeCommand(nested)[0]?.value;
    if (token && command === "function" && token.start > 0) {
      const name = token.value.replace(/^"|"$/g, "");
      const location = index.functions.get(name);
      return {
        sections: [
          {
            markdown: location
              ? `**function** \`${name}\`\n\n${index.getPackRelativePath(location.path) ?? location.path}`
              : `**function** \`${name}\` _(not found)_`,
          },
        ],
      };
    }
    return commandHoverGenerator.generateLineHover(nested, offset);
  }

  // ---- Definitions ----

  public getDefinition(path: string, text: string, position: IPosition, languageId?: string): IDefinitionLocation[] {
    const language = getDocumentLanguage(path, languageId);
    const index = this.indexFor(path);
    if (language === "json" && !index.getPackForFile(path)) return [];
    let line = getLine(text, position.line);
    let character = position.character;

    if (language === "json") {
      const offset = positionToOffset(text, position);
      const region = findRegionAt(text, offset, "command");
      if (!region) return this.getJsonFieldDefinitions(path, text, position);
      line = region.value;
      character = sourceToRegionOffset(region, offset);
    } else if (language !== "mcfunction") {
      return [];
    }

    const head = /[\w:./-]*$/.exec(line.substring(0, character))?.[0] ?? "";
    const tail = /^[\w:./-]*/.exec(line.substring(character))?.[0] ?? "";
    // A quoted name ("on duty") is tried whole first, as rename does (see getSymbolAt).
    for (const candidate of [
      quotedArgumentAt(line, character),
      { word: head + tail, start: character - head.length },
    ]) {
      const locations = candidate?.word ? this.getCommandDefinitions(path, line, candidate.word, candidate.start) : [];
      if (locations.length > 0) return locations;
    }
    return [];
  }

  private getCommandDefinitions(path: string, line: string, word: string, wordStart: number): IDefinitionLocation[] {
    const index = this.indexFor(path);
    const isReferenceAt = (kind: ReferenceKind) =>
      findReferenceRanges(kind, word, "command.mcfunction", line).some(
        (r) => r.start.line === 0 && r.start.character === wordStart
      );
    if (isReferenceAt("function")) {
      const location = index.functions.get(word);
      return location ? [location] : [];
    }
    // Entity, item, and block IDs resolve by the command parameter they fill, so a shared ID isn't ambiguous.
    const identifier = collectIdentifierReferences("command.mcfunction", line, word).find((r) => r.start === wordStart);
    if (identifier) {
      const kind = this.resolveIdentifierKind(identifier.kind, word, path);
      const location = this.getDefinitionLocation({ kind, name: word, path });
      return location ? [location] : [];
    }
    // Tags and objectives resolve only where the command grammar expects one, so message text doesn't navigate.
    const results: IDefinitionLocation[] = [];
    for (const [kind, map] of [
      ["tag", index.tags],
      ["objective", index.objectives],
    ] as const) {
      const location = map.get(word);
      if (location && isReferenceAt(kind)) results.push(location);
    }
    return results.filter((r) => r.path !== DECLARED_DEFINITION_PATH);
  }

  /**
   * Definitions for a reference field in ordinary pack JSON (spawn_entity, item, places_block, translate,
   * display_name, tick.json functions, ...). The field decides the registry, so an ID shared by an entity and an item resolves to
   * the right one; a localization key resolves to its entry in every .lang file.
   */
  private getJsonFieldDefinitions(path: string, text: string, position: IPosition): IDefinitionLocation[] {
    const symbol = this.getSymbolAt(path, text, position, "json");
    if (!symbol) return [];
    if (symbol.kind === "langKey") {
      const results: IDefinitionLocation[] = [];
      this.indexFor(path).langKeys.forEach((keys) => {
        const location = keys.get(symbol.name);
        if (location) results.push(location);
      });
      return results;
    }
    if (symbol.kind === "tag" || symbol.kind === "objective") return [];
    const location = this.getDefinitionLocation(symbol);
    return location ? [location] : [];
  }

  // ---- Code actions ----

  /**
   * Quick fixes for the given diagnostics, and source actions. only is the editor's requested action kinds, if any;
   * Fix All needs the whole file's diagnostics, so it's computed only when requested or when a legacy execute
   * problem is at the cursor, not on every cursor move.
   */
  public getCodeActions(
    path: string,
    text: string,
    diagnostics: IDiagnostic[],
    languageId?: string,
    only?: string[]
  ): ICodeActionResult[] {
    const language = getDocumentLanguage(path, languageId);
    const actions: ICodeActionResult[] = [];
    const lines = text.split(/\r?\n/);
    const commentPrefix = SUPPRESSION_COMMENT_PREFIX[language];

    // The client sends every diagnostic at the cursor, including other extensions' ones; only fix ours.
    for (const diagnostic of diagnostics) {
      if (!isLanguageServiceDiagnostic(diagnostic.source, diagnostic.code)) continue;
      const code = String(diagnostic.code);
      const lineIndex = diagnostic.startLine - 1;
      const lineText = lines[lineIndex] ?? "";

      if (code === "LEGACY_EXECUTE_SYNTAX" && language === "mcfunction") {
        const bodyStart = commandBodyStart(lineText);
        const upgraded = upgradeLegacyExecute(lineText.substring(bodyStart));
        if (upgraded) {
          actions.push({
            title: "Convert to the current execute syntax",
            kind: "quickfix",
            isPreferred: true,
            diagnosticCodes: [code],
            edits: [
              {
                range: {
                  start: { line: lineIndex, character: bodyStart },
                  end: { line: lineIndex, character: lineText.length },
                },
                newText: upgraded,
              },
            ],
          });
        }
      }

      if (code === "FUNCTION_NOT_FOUND") {
        const index = this.indexFor(path);
        // Only behavior packs define functions, so a command in a resource pack file creates one in a behavior pack.
        const own = index.getPackForFile(path);
        const pack = own?.type === "behavior" ? own : index.packs.find((p) => p.type === "behavior");
        const name = /"?([^"\s]+)"?/.exec(
          lineText.substring(diagnostic.startColumn - 1, diagnostic.endColumn - 1)
        )?.[1];
        const target = pack && name ? `${pack.root}/functions/${name}.mcfunction` : undefined;
        // A file that .mcignore excludes wouldn't define the function, so the fix would leave the problem.
        if (pack && name && target && isValidFunctionName(name) && !index.isExcluded(target)) {
          actions.push({
            title: `Create function "${name}"`,
            kind: "quickfix",
            diagnosticCodes: [code],
            command: {
              command: "mctools.createFunctionFile",
              title: "Create function file",
              arguments: [target],
            },
          });
        }
      }

      if (["OBJECTIVE_UNDEFINED", "TAG_UNDEFINED", "ENTITY_UNDEFINED"].includes(code)) {
        const value = lineText
          .substring(diagnostic.startColumn - 1, diagnostic.endColumn - 1)
          .replace(/^!\s*/, "")
          .replace(/^"(.*)"$/, "$1");
        const kind = code === "OBJECTIVE_UNDEFINED" ? "objective" : code === "TAG_UNDEFINED" ? "tag" : "entity";
        actions.push({
          title: `Declare ${kind} "${value}" in .mcdefinitions`,
          kind: "quickfix",
          diagnosticCodes: [code],
          command: {
            command: "mctools.addProjectDefinition",
            title: "Add to .mcdefinitions",
            // The document path comes first so the client edits the diagnostic's project, not the active editor's.
            arguments: [path, kind, value],
          },
        });
      }

      if (commentPrefix) {
        const indent = /^\s*/.exec(lineText)?.[0] ?? "";
        actions.push({
          title: `Disable ${code} for this line`,
          kind: "quickfix",
          diagnosticCodes: [code],
          edits: [
            {
              range: { start: { line: lineIndex, character: 0 }, end: { line: lineIndex, character: 0 } },
              newText: `${indent}${commentPrefix} mc-disable-next-line ${code}\n`,
            },
          ],
        });
        actions.push({
          title: `Disable ${code} for this file`,
          kind: "quickfix",
          diagnosticCodes: [code],
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              newText: `${commentPrefix} mc-disable ${code}\n`,
            },
          ],
        });
      }
      actions.push({
        title: `Disable ${code} in this project (.mcattributes)`,
        kind: "quickfix",
        diagnosticCodes: [code],
        command: {
          command: "mctools.disableDiagnosticInProject",
          title: "Disable in project",
          arguments: [path, code],
        },
      });
    }

    const wantsFixAll = only
      ? only.some((kind) => "source.fixAll".startsWith(kind))
      : diagnostics.some((d) => d.code === "LEGACY_EXECUTE_SYNTAX");
    if (language === "mcfunction" && wantsFixAll) {
      const fixAll = this.getUpgradeAllExecuteEdits(text, path, languageId);
      if (fixAll.length > 1) {
        actions.push({
          title: `Convert all ${fixAll.length} legacy execute commands`,
          kind: "source.fixAll",
          edits: fixAll,
        });
      }
    }
    return actions;
  }

  /**
   * Edits that convert every convertible legacy execute command that the file's diagnostics report, so a pack that
   * targets an engine version before the syntax change (where legacy execute is correct) gets none.
   */
  public getUpgradeAllExecuteEdits(text: string, path: string, languageId?: string): ITextEdit[] {
    const edits: ITextEdit[] = [];
    const lines = text.split(/\r?\n/);
    const reported = new Set(
      this.getDiagnostics(path, text, languageId)
        .filter((d) => d.code === "LEGACY_EXECUTE_SYNTAX")
        .map((d) => d.startLine - 1)
    );
    lines.forEach((lineText, line) => {
      if (!reported.has(line)) return;
      const bodyStart = commandBodyStart(lineText);
      const body = lineText.substring(bodyStart);
      if (!body.startsWith("execute ")) return;
      const upgraded = upgradeLegacyExecute(body);
      if (upgraded) {
        edits.push({
          range: { start: { line, character: bodyStart }, end: { line, character: lineText.length } },
          newText: upgraded,
        });
      }
    });
    return edits;
  }

  // ---- References and rename ----

  /** Text of open documents, which takes precedence over disk when searching for references. */
  public documentTextProvider?: (path: string) => string | undefined;

  /**
   * Whether a path stays inside a root after following links. Hosts with a real file system set this (the
   * language server uses isRealPathWithin) so a rename can't edit or move files outside the workspace root
   * through a link; without it only the lexical name checks apply.
   */
  public isPathWithin?: (root: string, target: string) => Promise<boolean>;

  /** The workspace definition (function, tag, objective, entity, item, block, or lang key) at a position. */
  public getSymbolAt(
    path: string,
    text: string,
    position: IPosition,
    languageId?: string
  ): ISymbolAtPosition | undefined {
    const language = getDocumentLanguage(path, languageId);
    const lineText = getLine(text, position.line);

    if (language === "lang") {
      const entry = parseLangFile(lineText).entries[0];
      if (!entry || position.character < entry.keyStart || position.character > entry.keyEnd) return undefined;
      const name = entry.key.trimEnd();
      return {
        kind: "langKey",
        name,
        path,
        range: {
          start: { line: position.line, character: entry.keyStart },
          end: { line: position.line, character: entry.keyStart + name.length },
        },
      };
    }
    if (language !== "mcfunction" && language !== "json") return undefined;
    const index = this.indexFor(path);
    if (language === "json" && !index.getPackForFile(path)) return undefined;

    // Search within the command line (mcfunction or a command string in JSON), or the JSON line.
    const offset = positionToOffset(text, position);
    const lineStart = offset - position.character;
    let searchText = lineText;
    let character = position.character;
    let toDocument = (i: number) => lineStart + i;
    let isCommand = language === "mcfunction";
    if (language === "json") {
      const region = findRegionAt(text, offset, "command", true);
      if (region) {
        searchText = region.value;
        character = sourceToRegionOffset(region, offset);
        toDocument = (i) => regionToSourceOffset(region, i);
        isCommand = true;
      }
    }

    // A quoted name is tried whole first, then the word at the cursor.
    const candidates = [
      isCommand ? quotedArgumentAt(searchText, character) : undefined,
      wordRangeAt(searchText, character),
    ];
    const lines = new LineMap(text);
    for (const candidate of candidates) {
      const symbol =
        candidate && this.symbolForWord(path, text, language, candidate, searchText, isCommand, toDocument, lines);
      if (symbol) return symbol;
    }
    return undefined;
  }

  /** The workspace definition named by a word of a command or JSON line (see getSymbolAt). */

  private symbolForWord(
    path: string,
    text: string,
    language: string,
    { word, start }: { word: string; start: number },
    searchText: string,
    isCommand: boolean,
    toDocument: (i: number) => number,
    lines: LineMap
  ): ISymbolAtPosition | undefined {
    if (!word) return undefined;
    const index = this.indexFor(path);
    const wordStart = toDocument(start);
    const range: IRange = {
      start: lines.positionAt(wordStart),
      end: lines.positionAt(toDocument(start + word.length)),
    };
    const isAt = (kind: ReferenceKind) =>
      isCommand
        ? findReferenceRanges(kind, word, "command.mcfunction", searchText).some(
            (r) => r.start.line === 0 && r.start.character === start
          )
        : findReferenceRanges(kind, word, path, text).some(
            (r) => r.start.line === range.start.line && r.start.character === range.start.character
          );

    if (index.functions.has(word) && isAt("function")) return { kind: "function", name: word, range, path };
    if (isAt("tag")) return { kind: "tag", name: word, range, path };
    if (isCommand && isAt("objective")) return { kind: "objective", name: word, range, path };
    if (language === "json" && !isCommand && isAt("langKey")) return { kind: "langKey", name: word, range, path };
    const identifier = collectIdentifierReferences(path, text, word).find((r) => r.start === wordStart);
    return identifier
      ? { kind: this.resolveIdentifierKind(identifier.kind, word, path), name: word, range, path }
      : undefined;
  }

  /**
   * The registry an identifier reference resolves in. Every block also exists as an item with the same identifier,
   * so an item reference (a recipe ingredient, a loot table entry, give) names the block's item form when the block
   * is visible from the referring file and no item with that name is (see itemReferenceTarget).
   */
  private resolveIdentifierKind(kind: IdentifierKind, name: string, fromPath: string): IdentifierKind {
    return kind === "item" && this.itemReferenceTarget(this.indexFor(fromPath), name, fromPath) === "block"
      ? "block"
      : kind;
  }

  /**
   * What an item reference in fromPath to name means: a visible item, the item form of a visible block, or undefined
   * when neither or both are visible. Visibility follows pack loading (see isVisibleFrom), so an item or block with
   * the same ID in an unrelated pack doesn't count.
   */
  private itemReferenceTarget(index: WorkspaceIndex, name: string, fromPath: string): "item" | "block" | undefined {
    const { item, block } = this.visibleItemForms(index, name, fromPath);
    return item === block ? undefined : item ? "item" : "block";
  }

  /** Whether an item, and a block (whose item form shares its ID), named name are visible from a file. */
  private visibleItemForms(index: WorkspaceIndex, name: string, fromPath: string): { item: boolean; block: boolean } {
    const visible = (kind: "item" | "block") =>
      !!index.definitions.get(kind)?.include.has(name) ||
      index.getDefinitionLocations(kind, name).some((l) => isVisibleFrom(index, l.path, fromPath));
    return { item: visible("item"), block: visible("block") };
  }

  /** The symbol to rename at a position, or undefined when it is not a renameable workspace definition. */
  public prepareRename(
    path: string,
    text: string,
    position: IPosition,
    languageId?: string
  ): ISymbolAtPosition | undefined {
    const symbol = this.getSymbolAt(path, text, position, languageId);
    if (!symbol) return undefined;
    return this.getDefinitionLocation(symbol) || symbol.kind === "tag" || symbol.kind === "objective"
      ? symbol
      : undefined;
  }

  public getDefinitionLocation(symbol: IWorkspaceSymbolQuery): IDefinitionLocation | undefined {
    const index = this.indexFor(symbol.path);
    let location: IDefinitionLocation | undefined;
    switch (symbol.kind) {
      case "function":
        location = index.functions.get(symbol.name);
        break;
      case "entity":
        location = index.entities.get(symbol.name)?.location;
        break;
      case "item":
        location = index.items.get(symbol.name);
        break;
      case "block":
        location = index.blocks.get(symbol.name);
        break;
      case "tag":
        location = index.tags.get(symbol.name);
        break;
      case "objective":
        location = index.objectives.get(symbol.name);
        break;
      case "langKey":
        index.langKeys.forEach((keys) => (location = location ?? keys.get(symbol.name)));
        break;
    }
    return location && location.path !== DECLARED_DEFINITION_PATH ? location : undefined;
  }

  private allDefinitionLocations(symbol: IWorkspaceSymbolQuery): IDefinitionLocation[] {
    const index = this.indexFor(symbol.path);
    if (symbol.kind !== "langKey") return index.getDefinitionLocations(symbol.kind, symbol.name);
    const locations: IDefinitionLocation[] = [];
    index.langKeys.forEach((keys) => {
      const location = keys.get(symbol.name);
      if (location) locations.push(location);
    });
    return locations;
  }

  /** Every reference to a definition across the files of the workspace root the symbol belongs to. */
  public async findReferences(symbol: IWorkspaceSymbolQuery, includeDeclaration = true): Promise<ILocationRange[]> {
    return (await this.collectReferences(symbol, includeDeclaration)).references;
  }

  /**
   * References to a definition, and the indexed files that couldn't be read, so may hold more of them. For a block,
   * item references to its item form count too; unresolvedItemForms lists files whose item references use the
   * block's name from a pack that can't be shown to load the block. A fingerprint of each file's first read from disk
   * (files not open in the editor) is recorded in diskReads, if given, or CHANGED_SINCE_FIRST_READ once a later read
   * differs, so a rename can check that every scan saw the same text and that the files it edits still have it.
   */
  private async collectReferences(
    symbol: IWorkspaceSymbolQuery,
    includeDeclaration: boolean,
    diskReads?: Map<string, string>
  ): Promise<{ references: ILocationRange[]; unreadable: string[]; unresolvedItemForms: string[] }> {
    const index = this.indexFor(symbol.path);
    const results: ILocationRange[] = [];
    const unreadable: string[] = [];
    const unresolvedItemForms: string[] = [];
    const isBlock = symbol.kind === "block";
    for (const path of Array.from(index.files)) {
      if (index.isExcluded(path)) continue;
      const open = this.documentTextProvider?.(path);
      const text = open ?? (await index.readText(path));
      if (open === undefined && text !== undefined && diskReads) {
        const fingerprint = textFingerprint(text);
        const first = diskReads.get(path);
        if (first === undefined) diskReads.set(path, fingerprint);
        else if (first !== fingerprint) diskReads.set(path, CHANGED_SINCE_FIRST_READ);
      }
      // A file deleted since it was indexed (its watcher event not seen yet) has no references to miss.
      if (text === undefined && (await index.exists(path)) !== false) unreadable.push(path);
      if (!text) continue;
      let ranges = findReferenceRanges(symbol.kind, symbol.name, path, text);
      // Item references can mean an item or a block's item form, decided per referring pack. A block's display name
      // uses tile.<id>.name, so an item.<id>.name key in a .lang file is only ever an item's.
      const isLang = /\.lang$/i.test(path);
      if (isBlock && !isLang) {
        const itemForms = findReferenceRanges("item", symbol.name, path, text);
        const target = itemForms.length > 0 ? this.itemReferenceTarget(index, symbol.name, path) : "item";
        if (target === "block") ranges.push(...itemForms);
        else if (target === undefined) unresolvedItemForms.push(path);
      } else if (symbol.kind === "item" && !isLang && ranges.length > 0) {
        const { item, block } = this.visibleItemForms(index, symbol.name, path);
        // Neither visible happens when a world applies the packs together, which isn't modeled; then a block with the
        // same ID is as likely to be meant as the item, so that's unclear too.
        if (block && item) unresolvedItemForms.push(path);
        else if (block) ranges = [];
        else if (!item && index.blocks.has(symbol.name)) unresolvedItemForms.push(path);
      }
      ranges.sort((a, b) => comparePositions(a.start, b.start));
      for (const range of ranges) results.push({ path, range });
    }
    return { references: this.withDeclaration(symbol, results, includeDeclaration), unreadable, unresolvedItemForms };
  }

  private withDeclaration(
    symbol: IWorkspaceSymbolQuery,
    results: ILocationRange[],
    includeDeclaration: boolean
  ): ILocationRange[] {
    const definition = this.getDefinitionLocation(symbol);
    if (!definition) return results;
    if (!includeDeclaration) return results.filter((r) => !isAt(r, definition));
    if (symbol.kind === "function") {
      const start = { line: 0, character: 0 };
      results.unshift({ path: definition.path, range: { start, end: start } });
    }
    return results;
  }

  /** Edits that rename a definition and every reference to it; returns an error message when not allowed. */
  public async getRenameEdits(
    symbol: IWorkspaceSymbolQuery,
    newName: string,
    supportsFileRename: boolean
  ): Promise<IWorkspaceEditResult | string> {
    // The declaration as indexed when the rename started; reading the files below awaits, and the index can change.
    const declaration = this.getDefinitionLocation(symbol);
    // Rename can't update .mcdefinitions, and those names come from outside the project anyway.
    if (this.indexFor(symbol.path).definitions.get(symbol.kind)?.include.has(symbol.name)) {
      return "Names declared in .mcdefinitions come from outside the project and can't be renamed.";
    }
    if (
      (symbol.kind === "tag" || symbol.kind === "objective" || symbol.kind === "langKey") &&
      STRING_UNSAFE_NAME.test(newName)
    ) {
      return 'Names used in JSON or script strings can\'t contain quotes, backticks, backslashes, "${", or control characters.';
    }
    // A selector reads tag=!name as "without name", and rename keeps each reference's own "!", so a new name that
    // starts with "!" would flip the meaning of every unquoted tag=name reference.
    if (symbol.kind === "tag" && newName.startsWith("!")) {
      return 'A tag name can\'t start with "!": in a selector, tag=!name means entities without the tag.';
    }
    if (!VALID_NEW_NAME[symbol.kind].test(newName)) {
      return `"${newName}" is not a valid ${symbol.kind === "langKey" ? "localization key" : symbol.kind} name.`;
    }
    const result: IWorkspaceEditResult = { changes: [], fileRenames: [] };
    if (newName === symbol.name) return result;
    // getDefinitionLocation() hides .mcdefinitions names, so check them directly: an included name would
    // merge with the external one, and an excluded name drops the renamed definition from the index.
    const declared = this.indexFor(symbol.path).definitions.get(symbol.kind);
    if (declared?.include.has(newName)) {
      return `"${newName}" is declared in .mcdefinitions as an existing ${symbol.kind} from outside the project.`;
    }
    if (declared?.exclude.has(newName)) {
      return `"${newName}" is excluded in .mcdefinitions, so a ${symbol.kind} with that name would be treated as undefined.`;
    }
    if (this.getDefinitionLocation({ kind: symbol.kind, name: newName, path: symbol.path })) {
      return `A ${symbol.kind === "langKey" ? "localization key" : symbol.kind} named "${newName}" already exists.`;
    }
    // A block's item form shares its identifier, so a block can't take an item's name, nor an item a block's: item
    // references that meant the other one would change meaning.
    if (symbol.kind === "block" && this.indexFor(symbol.path).items.has(newName)) {
      return `An item named "${newName}" already exists, and a block's item form uses the block's name.`;
    }
    if (symbol.kind === "item" && this.indexFor(symbol.path).blocks.has(newName)) {
      return `A block named "${newName}" already exists, and its item form uses that name.`;
    }
    // References can't tell which copy of a duplicated definition they mean (two packs may both define
    // "util/init"), so renaming one copy would rewrite callers of the other.
    if (symbol.kind === "function" || symbol.kind === "entity" || symbol.kind === "item" || symbol.kind === "block") {
      const definitions = this.indexFor(symbol.path).getDefinitionLocations(symbol.kind, symbol.name);
      if (definitions.length > 1) {
        return `The ${symbol.kind} "${symbol.name}" is defined in ${definitions.length} files, so it can't be renamed safely. Remove or rename the duplicates first.`;
      }
    }

    if (symbol.kind === "function") {
      const index = this.indexFor(symbol.path);
      const definition = index.functions.get(symbol.name);
      const pack = definition ? index.getPackForFile(definition.path) : undefined;
      if (!definition || !pack) return `Function "${symbol.name}" is not defined in this workspace.`;
      if (!supportsFileRename) return "This editor cannot rename files, so functions cannot be renamed.";
      const newPath = `${pack.root}/functions/${newName}.mcfunction`;
      result.fileRenames.push({ oldPath: definition.path, newPath });
    }

    const byPath = new Map<string, ITextEdit[]>();
    const seen = new Set<string>();
    const addEdit = (path: string, range: IRange, newText: string) => {
      const key = `${path}|${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`;
      if (seen.has(key)) return;
      seen.add(key);
      const edits = byPath.get(path) ?? [];
      edits.push({ range, newText });
      byPath.set(path, edits);
    };
    const diskReads = new Map<string, string>();
    const couldntRead = (path: string) =>
      `Couldn't read ${path}, so renaming "${symbol.name}" might miss references in it. Check that the file can be opened, then try again.`;
    const { references, unreadable, unresolvedItemForms } = await this.collectReferences(symbol, true, diskReads);
    if (unreadable.length > 0) return couldntRead(unreadable[0]);
    // A declaration deleted or changed since it was indexed, or removed from the index meanwhile, would leave a rename
    // that edits only the references, so the declaration must still be indexed where it was, and be among the
    // references found. A name can have several definitions (a tag added in two functions) whose order changes when
    // a file is reindexed, so the declaration is looked for among all of them, not compared with the first.
    const definition = this.getDefinitionLocation(symbol);
    const indexed = declaration ?? definition;
    const moved =
      !!declaration &&
      !this.allDefinitionLocations(symbol).some(
        (d) => d.path === declaration.path && d.line === declaration.line && d.character === declaration.character
      );
    if (moved || (indexed && symbol.kind !== "function" && !references.some((r) => isAt(r, indexed)))) {
      const where = indexed!.path;
      return `"${symbol.name}" is no longer defined in ${where} as indexed. Save your files, or run Minecraft: Reindex Project, then try again.`;
    }
    if (
      definition &&
      symbol.kind === "function" &&
      (await this.indexFor(symbol.path).exists(definition.path)) === false
    ) {
      return `${definition.path} no longer exists. Run Minecraft: Reindex Project, then try again.`;
    }
    if (unresolvedItemForms.length > 0) {
      return (
        `${unresolvedItemForms[0]} names "${symbol.name}" as an item, and it's unclear whether that means this ` +
        `${symbol.kind}: its pack can't be shown to load it, or both an item and a block with that ID are visible ` +
        `there. Update that reference by hand, or fix the pack dependencies.`
      );
    }
    for (const reference of references) {
      const { start, end } = reference.range;
      if (start.line === end.line && start.character === end.character) continue;
      addEdit(reference.path, reference.range, newName);
    }

    // Localization keys derived from the identifier ("item.<id>.name") are also read by display_name,
    // rawtext translate, and script messages, so those uses move with the .lang entry.
    for (const [prefix, kind] of LANG_IDENTIFIER_PREFIXES) {
      if (kind !== symbol.kind) continue;
      const oldKey = `${prefix}${symbol.name}.name`;
      const langSymbol = { kind: "langKey" as const, name: oldKey, path: symbol.path };
      const lang = await this.collectReferences(langSymbol, true, diskReads);
      if (lang.unreadable.length > 0) return couldntRead(lang.unreadable[0]);
      const references = lang.references;
      if (references.length === 0) continue;
      const newKey = `${prefix}${newName}.name`;
      if (this.getDefinitionLocation({ kind: "langKey", name: newKey, path: symbol.path })) {
        return `Renaming "${symbol.name}" would rename the localization key "${oldKey}" to "${newKey}", which already exists.`;
      }
      // Each range is mapped to the source text, which may spell the key with JSON escapes, so the whole key is
      // replaced rather than a slice measured in decoded characters.
      for (const reference of references) {
        const { start, end } = reference.range;
        if (start.line === end.line && start.character === end.character) continue;
        addEdit(reference.path, reference.range, newKey);
      }
    }
    // A whole-key edit replaces the identifier-only edit that collectLangIdentifiers made inside the same key.
    const contains = (outer: IRange, inner: IRange) =>
      outer !== inner && comparePositions(outer.start, inner.start) <= 0 && comparePositions(inner.end, outer.end) <= 0;
    byPath.forEach((edits, path) =>
      result.changes.push({
        path,
        edits: edits.filter((edit) => !edits.some((other) => contains(other.range, edit.range))),
      })
    );

    // Check against the workspace root, not the pack root: a linked pack resolves both to the same outside tree.
    if (this.isPathWithin) {
      const root = this.indexFor(symbol.path).roots[0];
      const targets = [
        ...result.fileRenames.flatMap((r) => [r.oldPath, r.newPath]),
        ...result.changes.map((c) => c.path),
      ];
      for (const target of targets) {
        if (!root || !(await this.isPathWithin(root, target))) {
          return `Renaming "${symbol.name}" would change ${target}, which links outside the workspace.`;
        }
      }
    }
    // Last, after every other wait: a file read from disk that a build or checkout rewrote meanwhile would get edits
    // computed from text that isn't there any more, or miss references the scans saw only in part. A file the scans
    // read differently is refused even if it has no edits, or changed back.
    for (const [path, read] of diskReads) {
      if (read === CHANGED_SINCE_FIRST_READ) {
        return `${path} changed while the rename was being prepared. Try the rename again.`;
      }
    }
    for (const change of result.changes) {
      const read = diskReads.get(change.path);
      const now = read === undefined ? undefined : await this.indexFor(symbol.path).readText(change.path);
      if (read !== undefined && (now === undefined || textFingerprint(now) !== read)) {
        return `${change.path} changed while the rename was being prepared. Try the rename again.`;
      }
    }
    return result;
  }

  // ---- Symbols ----

  /** Outline symbols: tags and objectives created by an .mcfunction file, or the keys of a .lang file. */
  public getDocumentSymbols(path: string, text: string, languageId?: string): ISymbolResult[] {
    const language = getDocumentLanguage(path, languageId);
    const lines = text.split(/\r?\n/);
    const symbols: ISymbolResult[] = [];
    const lineRange = (line: number): IRange => ({
      start: { line, character: 0 },
      end: { line, character: lines[line]?.length ?? 0 },
    });

    if (language === "lang") {
      for (const entry of parseLangFile(text).entries) {
        const line = entry.line - 1;
        const name = entry.key.trimEnd();
        symbols.push({
          name,
          kind: "langKey",
          detail: entry.value,
          path,
          range: lineRange(line),
          selectionRange: {
            start: { line, character: entry.keyStart },
            end: { line, character: entry.keyStart + name.length },
          },
        });
      }
    } else if (language === "mcfunction") {
      const seen = new Set<string>();
      lines.forEach((lineText, line) => {
        // Only executed commands define names, so "say tag @s add x" is not a symbol.
        for (const segment of getExecutedCommandSegments(lineText)) {
          const own = segment.text.substring(0, segment.ownLength);
          const definitions: [ReferenceKind, RegExp][] = [
            ["objective", MCFUNCTION_OBJECTIVE_ADD],
            ["tag", MCFUNCTION_TAG_ADD],
          ];
          for (const [kind, pattern] of definitions) {
            const match = pattern.exec(own);
            if (!match) continue;
            const name = match[1].replace(/^"|"$/g, "");
            if (seen.has(`${kind}:${name}`)) continue;
            seen.add(`${kind}:${name}`);
            const start = segment.offset + match[0].length - match[1].length + (match[1].startsWith('"') ? 1 : 0);
            symbols.push({
              name,
              kind,
              detail: kind,
              path,
              range: lineRange(line),
              selectionRange: { start: { line, character: start }, end: { line, character: start + name.length } },
            });
          }
        }
      });
    }
    return symbols;
  }

  /** Workspace definitions whose names fuzzy-match a query. */
  public getWorkspaceSymbols(query: string): ISymbolResult[] {
    const q = query.toLowerCase();
    const results: ISymbolResult[] = [];
    let index = this.indexFor();
    const add = (kind: ReferenceKind, name: string, location: IDefinitionLocation, length: number) => {
      if (results.length >= MAX_WORKSPACE_SYMBOLS || location.path === DECLARED_DEFINITION_PATH) return;
      if (q && !subsequenceMatch(q, name.toLowerCase())) return;
      const range: IRange = {
        start: { line: location.line, character: location.character },
        end: { line: location.line, character: location.character + length },
      };
      results.push({
        name,
        kind,
        path: location.path,
        range,
        selectionRange: range,
        containerName: index.getPackRelativePath(location.path),
      });
    };
    for (index of this.indexes.all()) {
      index.functions.forEach((loc, name) => add("function", name, loc, 0));
      index.entities.forEach((entity, name) => add("entity", name, entity.location, name.length + 2));
      index.items.forEach((loc, name) => add("item", name, loc, name.length + 2));
      index.blocks.forEach((loc, name) => add("block", name, loc, name.length + 2));
      index.tags.forEach((loc, name) => add("tag", name, loc, name.length));
      index.objectives.forEach((loc, name) => add("objective", name, loc, name.length));
    }
    return results;
  }

  // ---- Signature help ----

  /** Command overloads that still match what has been typed, with the parameter being filled. */
  public getSignatureHelp(
    path: string,
    text: string,
    position: IPosition,
    languageId?: string
  ): ISignatureHelpResult | null {
    const language = getDocumentLanguage(path, languageId);
    let line = getLine(text, position.line);
    let character = position.character;
    if (language === "json") {
      if (!this.indexFor(path).getPackForFile(path)) return null;
      const offset = positionToOffset(text, position);
      const region = findRegionAt(text, offset, "command", true);
      if (!region) return null;
      line = region.value;
      character = sourceToRegionOffset(region, offset);
    } else if (language !== "mcfunction") {
      return null;
    }
    if (line.trimStart().startsWith("#")) return null;

    const bodyStart = commandBodyStart(line);
    if (character < bodyStart) return null;
    const body = line.substring(bodyStart);
    const offset = character - bodyStart;
    const before = body.substring(innermostCommandStart(body, offset), offset);
    const tokens = tokenizeCommand(before);
    const endsWithSpace = before.endsWith(" ");
    if (tokens.length === 0 || (tokens.length === 1 && !endsWithSpace)) return null;
    const command = findCommand(tokens[0].value.replace(/^\//, ""));
    if (!command || command.overloads.length === 0) return null;
    const argumentTokens = splitSelectorTokens(endsWithSpace ? tokens.slice(1) : tokens.slice(1, -1)).map(
      (t) => t.value
    );

    const all = command.overloads.map((overload) => {
      const progress = getOverloadProgress(overload.params, argumentTokens);
      let label = command.name;
      const parameters: { label: [number, number] }[] = [];
      for (const param of overload.params) {
        const inner = `${param.name}: ${param.enumName ?? param.type}`;
        const part = param.optional ? `[${inner}]` : `<${inner}>`;
        parameters.push({ label: [label.length + 1, label.length + 1 + part.length] });
        label += " " + part;
      }
      return {
        compatible: progress.compatible,
        signature: {
          label,
          documentation: command.description || undefined,
          parameters,
          activeParameter: progress.activeParameter < 0 ? parameters.length : progress.activeParameter,
        },
      };
    });
    const compatible = all.filter((s) => s.compatible);
    const signatures = (compatible.length > 0 ? compatible : all).map((s) => s.signature);
    return { signatures, activeSignature: 0, activeParameter: signatures[0].activeParameter };
  }

  // ---- Formatting ----

  /**
   * Whitespace-only formatting. .mcfunction: trim lines, drop a leading "/", and collapse repeated spaces
   * outside quotes (except in commands that print their text). .lang: remove indentation before keys and
   * trailing whitespace on comment and blank lines (values are never changed).
   */
  public getFormattingEdits(path: string, text: string, languageId?: string): ITextEdit[] {
    const language = getDocumentLanguage(path, languageId);
    if (language !== "mcfunction" && language !== "lang") return [];
    const edits: ITextEdit[] = [];
    text.split(/\r?\n/).forEach((lineText, line) => {
      let formatted: string;
      const trimmed = lineText.trim();
      if (language === "mcfunction") {
        if (trimmed === "" || trimmed.startsWith("#")) {
          formatted = trimmed;
        } else {
          const body = trimmed.startsWith("/") ? trimmed.substring(1).trimStart() : trimmed;
          const textStart = freeTextStart(body);
          formatted =
            textStart < 0
              ? collapseSpaces(body)
              : collapseSpaces(body.substring(0, textStart)) + body.substring(textStart);
        }
      } else {
        const entry = parseLangFile(lineText).entries[0];
        formatted = entry ? lineText.substring(entry.keyStart) : lineText.trimEnd();
      }
      if (formatted !== lineText) {
        edits.push({
          range: { start: { line, character: 0 }, end: { line, character: lineText.length } },
          newText: formatted,
        });
      }
    });
    return edits;
  }
}
