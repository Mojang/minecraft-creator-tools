// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * McProjectConfig - project configuration files compatible with the community
 * Blockception Minecraft Bedrock Development extension, so existing projects work unchanged:
 *
 * - .mcattributes  key=value project settings (diagnostic toggles, education edition, disabled codes)
 * - .mcdefinitions declarations of tags, objectives, entities, ... that cannot be discovered from files
 * - .mcignore      gitignore-style patterns for files to exclude from the project
 * - "mc-disable" / "mc-disable-next-line" comments that suppress diagnostics in a file
 */

import { IDiagnostic } from "../json/JsonDiagnostics";

// ---- .mcattributes ----

export type McAttributes = Map<string, string>;

export function parseMcAttributes(text: string): McAttributes {
  const attributes: McAttributes = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    attributes.set(line.substring(0, eq).trim().toLowerCase(), line.substring(eq + 1).trim());
  }
  return attributes;
}

/** Read a boolean attribute; returns undefined when the attribute is absent or not a boolean. */
export function getBooleanAttribute(attributes: McAttributes | undefined, key: string): boolean | undefined {
  const value = attributes?.get(key.toLowerCase())?.toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

/** Codes disabled project-wide through "diagnostic.disable.<code>=true". */
export function getDisabledCodes(attributes: McAttributes | undefined): Set<string> {
  const codes = new Set<string>();
  const prefix = "diagnostic.disable.";
  for (const [key, value] of attributes ?? []) {
    if (key.startsWith(prefix) && value.toLowerCase() === "true") {
      codes.add(normalizeCode(key.substring(prefix.length)));
    }
  }
  return codes;
}

// ---- .mcdefinitions ----

export const MC_DEFINITION_KINDS = [
  "tag",
  "objective",
  "name",
  "family",
  "entity",
  "block",
  "item",
  "animation",
  "animation_controller",
  "loot_table",
  "sound",
  "particle",
  "texture",
  "model",
  "fog",
  "material",
] as const;
export type McDefinitionKind = (typeof MC_DEFINITION_KINDS)[number];

export interface IMcDefinitionSet {
  include: Set<string>;
  /** Values excluded with "kind=!value"; matched case-sensitively like the game does. */
  exclude: Set<string>;
}

export type McDefinitions = Map<string, IMcDefinitionSet>;

export function parseMcDefinitions(text: string): McDefinitions {
  const definitions: McDefinitions = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const kind = line.substring(0, eq).trim().toLowerCase();
    let value = line.substring(eq + 1).trim();
    if (!value) {
      continue;
    }
    let set = definitions.get(kind);
    if (!set) {
      set = { include: new Set(), exclude: new Set() };
      definitions.set(kind, set);
    }
    if (value.startsWith("!")) {
      value = value.substring(1);
      set.exclude.add(value);
    } else {
      set.include.add(value);
    }
  }
  return definitions;
}

export function mergeMcDefinitions(target: McDefinitions, source: McDefinitions): McDefinitions {
  for (const [kind, set] of source) {
    const existing = target.get(kind);
    if (!existing) {
      target.set(kind, { include: new Set(set.include), exclude: new Set(set.exclude) });
    } else {
      set.include.forEach((v) => existing.include.add(v));
      set.exclude.forEach((v) => existing.exclude.add(v));
    }
  }
  return target;
}

// ---- .mcignore ----

/** Index of the "]" closing a character class that starts at `open`, or -1 when the "[" is literal. */
function findClassEnd(glob: string, open: number): number {
  let i = open + 1;
  if (glob[i] === "!" || glob[i] === "^") i++;
  // A "]" right after the opening bracket is a literal member of the class.
  if (glob[i] === "]") i++;
  for (; i < glob.length; i++) {
    if (glob[i] === "]") return i;
    if (glob[i] === "/") return -1;
  }
  return -1;
}

/** Index of the "}" closing a brace group at `open` and its top-level comma positions, or undefined when literal. */
function findBraceGroup(glob: string, open: number): { end: number; commas: number[] } | undefined {
  const commas: number[] = [];
  let depth = 0;
  for (let i = open; i < glob.length; i++) {
    const c = glob[i];
    if (c === "[") {
      const classEnd = findClassEnd(glob, i);
      if (classEnd > 0) i = classEnd;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) return commas.length > 0 ? { end: i, commas } : undefined;
    } else if (c === "," && depth === 1) {
      commas.push(i);
    }
  }
  return undefined;
}

type CharTest = (c: string) => boolean;

const ANY_CHAR: CharTest = () => true;
const NOT_SLASH: CharTest = (c) => c !== "/";
const IS_SLASH: CharTest = (c) => c === "/";

/** A parsed glob: single characters, runs of characters ("*" and "**"), any number of folders, and "{a,b}" choices. */
type GlobNode =
  | { kind: "one"; test: CharTest }
  | { kind: "many"; test: CharTest }
  | { kind: "folders" }
  | { kind: "either"; alternatives: GlobNode[][] };

/** Any number of whole folders, as "**" followed by "/" matches; also lets an unanchored pattern start anywhere. */
const ANY_FOLDERS: GlobNode = { kind: "folders" };
/** A matching directory excludes everything beneath it. */
const DIRECTORY_CONTENTS: GlobNode = {
  kind: "either",
  alternatives: [
    [],
    [
      { kind: "one", test: IS_SLASH },
      { kind: "many", test: ANY_CHAR },
    ],
  ],
};

/** A rule that can't be used, with a message for the user. */
class McIgnorePatternError extends Error {}

/** Character test for a "[...]" class body. Expects lowercase input when matching ignores case. */
function parseClass(body: string, caseSensitive: boolean): CharTest {
  const negate = body.startsWith("!") || body.startsWith("^");
  if (negate) body = body.substring(1);
  const ranges: [number, number][] = [];
  for (let i = 0; i < body.length; i++) {
    const first = body.charCodeAt(i);
    if (body[i + 1] === "-" && i + 2 < body.length) {
      const last = body.charCodeAt(i + 2);
      if (first > last) {
        throw new McIgnorePatternError(
          `the character range "${body.substring(i, i + 3)}" is out of order. Write it as "${body[i + 2]}-${body[i]}".`
        );
      }
      ranges.push([first, last]);
      i += 2;
    } else {
      ranges.push([first, first]);
    }
  }
  const inClass = (c: string) => {
    const code = c.charCodeAt(0);
    return ranges.some(([first, last]) => code >= first && code <= last);
  };
  const matches = caseSensitive ? inClass : (c: string) => inClass(c) || inClass(c.toUpperCase());
  return negate ? (c) => c !== "/" && !matches(c) : matches;
}

/**
 * Parse a glob with the picomatch semantics Blockception uses for .mcignore: "*", "?", "**" globstars, "[...]"
 * classes (with "!" or "^" negation and ranges), and "{a,b}" braces.
 */
function parseGlob(glob: string, caseSensitive: boolean): GlobNode[] {
  const nodes: GlobNode[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "[") {
      const end = findClassEnd(glob, i);
      if (end >= 0) {
        nodes.push({ kind: "one", test: parseClass(glob.substring(i + 1, end), caseSensitive) });
        i = end;
        continue;
      }
    } else if (c === "{") {
      const group = findBraceGroup(glob, i);
      if (group) {
        const bounds = [i, ...group.commas, group.end];
        const alternatives: GlobNode[][] = [];
        for (let a = 0; a < bounds.length - 1; a++) {
          alternatives.push(parseGlob(glob.substring(bounds[a] + 1, bounds[a + 1]), caseSensitive));
        }
        nodes.push({ kind: "either", alternatives });
        i = group.end;
        continue;
      }
    } else if (c === "*") {
      if (glob[i + 1] !== "*") {
        nodes.push({ kind: "many", test: NOT_SLASH });
      } else if (glob[i + 2] === "/") {
        nodes.push(ANY_FOLDERS);
        i += 2;
      } else {
        nodes.push({ kind: "many", test: ANY_CHAR });
        i += 1;
      }
      continue;
    } else if (c === "?") {
      nodes.push({ kind: "one", test: NOT_SLASH });
      continue;
    }
    const literal = caseSensitive ? c : c.toLowerCase();
    nodes.push({ kind: "one", test: (ch) => ch === literal });
  }
  return nodes;
}

const ACCEPT = 0;

/**
 * Matches a parsed glob by tracking every position the pattern could be at while reading the path once (a
 * Thompson NFA), instead of with a backtracking RegExp. That keeps matching proportional to path length times
 * pattern length, so a pattern like "**a**a**a**a!" can't hang the language server on a long path.
 */
class GlobMatcher {
  /** States that test a character move to out[0]; the others move to every state in out without reading. */
  private readonly states: { test?: CharTest; out: number[] }[] = [{ out: [] }];
  private readonly start: number;
  private readonly marks: number[];
  private stamp = 0;

  constructor(nodes: GlobNode[]) {
    this.start = this.compileSequence(nodes, ACCEPT);
    this.marks = new Array(this.states.length).fill(0);
  }

  public matches(path: string): boolean {
    this.stamp++;
    let current: number[] = [];
    this.addReachable(current, this.start);
    for (let i = 0; i < path.length && current.length > 0; i++) {
      this.stamp++;
      const next: number[] = [];
      for (const state of current) {
        const { test, out } = this.states[state];
        if (test?.(path[i])) this.addReachable(next, out[0]);
      }
      current = next;
    }
    return current.includes(ACCEPT);
  }

  /** Add `from`, and every state reachable from it without reading a character, to `list` once per step. */
  private addReachable(list: number[], from: number): void {
    const pending = [from];
    while (pending.length > 0) {
      const state = pending.pop() as number;
      if (this.marks[state] === this.stamp) continue;
      this.marks[state] = this.stamp;
      const { test, out } = this.states[state];
      if (test || state === ACCEPT) {
        list.push(state);
      } else {
        pending.push(...out);
      }
    }
  }

  private addState(test: CharTest | undefined, out: number[]): number {
    this.states.push({ test, out });
    return this.states.length - 1;
  }

  /** Compile from the end backwards, so each node's continuation already exists. */
  private compileSequence(nodes: GlobNode[], next: number): number {
    for (let i = nodes.length - 1; i >= 0; i--) {
      next = this.compileNode(nodes[i], next);
    }
    return next;
  }

  private compileNode(node: GlobNode, next: number): number {
    switch (node.kind) {
      case "one":
        return this.addState(node.test, [next]);
      case "many": {
        const loop = this.addState(undefined, []);
        this.states[loop].out.push(this.addState(node.test, [loop]), next);
        return loop;
      }
      case "folders": {
        // Nothing, or any characters followed by "/".
        const loop = this.addState(undefined, []);
        this.states[loop].out.push(this.addState(ANY_CHAR, [loop]), this.addState(IS_SLASH, [next]));
        return this.addState(undefined, [next, loop]);
      }
      case "either":
        return this.addState(
          undefined,
          node.alternatives.map((alternative) => this.compileSequence(alternative, next))
        );
    }
  }
}

export interface IMcIgnoreError {
  /** 0-based line in the .mcignore text. */
  line: number;
  message: string;
}

export interface IMcIgnore {
  /** True when a project-relative path (using "/" or "\\") is excluded. */
  isIgnored(relativePath: string): boolean;
  /** Number of usable patterns. */
  readonly patternCount: number;
  /** Patterns that couldn't be used. They're skipped, and the other patterns still apply. */
  readonly errors: IMcIgnoreError[];
}

/**
 * Compile gitignore-style patterns. The last matching pattern wins, and "!" re-includes paths. Patterns match
 * regardless of case unless caseSensitive is true, which should follow the project's file system. A malformed
 * pattern is skipped and reported in `errors` instead of throwing, so one typo can't stop the project from loading.
 */
export function parseMcIgnore(text: string, caseSensitive: boolean = false): IMcIgnore {
  const rules: { negate: boolean; matcher: GlobMatcher }[] = [];
  const errors: IMcIgnoreError[] = [];
  const lines = text.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const pattern = lines[lineIndex].trim();
    if (!pattern || pattern.startsWith("#")) {
      continue;
    }
    const negate = pattern.startsWith("!");
    let line = negate ? pattern.substring(1) : pattern;
    line = line.replace(/\\/g, "/");
    if (line.endsWith("/")) line = line.substring(0, line.length - 1);
    const anchored = line.startsWith("/") || line.includes("/");
    if (line.startsWith("/")) line = line.substring(1);
    try {
      const body = parseGlob(line, caseSensitive);
      const nodes = anchored ? [...body, DIRECTORY_CONTENTS] : [ANY_FOLDERS, ...body, DIRECTORY_CONTENTS];
      rules.push({ negate, matcher: new GlobMatcher(nodes) });
    } catch (error) {
      const reason = error instanceof McIgnorePatternError ? error.message : "it couldn't be read.";
      errors.push({ line: lineIndex, message: `Invalid pattern "${pattern}": ${reason}` });
    }
  }

  return {
    patternCount: rules.length,
    errors,
    isIgnored(relativePath: string): boolean {
      let path = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!caseSensitive) path = path.toLowerCase();
      for (let i = rules.length - 1; i >= 0; i--) {
        if (rules[i].matcher.matches(path)) {
          return !rules[i].negate;
        }
      }
      return false;
    },
  };
}

// ---- mc-disable comments ----

export interface IDisableDirectives {
  /** Codes disabled for the whole file. */
  file: Set<string>;
  /** Codes disabled per 1-based line number. */
  lines: Map<number, Set<string>>;
}

const DISABLE_DIRECTIVE = /^\s*(?:\/\/|#+)\s*mc-disable(-next-line)?\s+(.+?)\s*$/;

/**
 * Parse "mc-disable <codes>" (whole file) and "mc-disable-next-line <codes>" directives. Both "//"
 * comments (Blockception syntax, valid in JSON) and "#" comments (valid in .mcfunction) are accepted.
 */
export function parseDisableDirectives(text: string): IDisableDirectives {
  const directives: IDisableDirectives = { file: new Set(), lines: new Map() };
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = DISABLE_DIRECTIVE.exec(lines[i]);
    if (!match) {
      continue;
    }
    const codes = match[2]
      .split(",")
      .map((c) => normalizeCode(c))
      .filter((c) => c.length > 0);
    if (match[1]) {
      const target = i + 2;
      const set = directives.lines.get(target) ?? new Set<string>();
      codes.forEach((c) => set.add(c));
      directives.lines.set(target, set);
    } else {
      codes.forEach((c) => directives.file.add(c));
    }
  }
  return directives;
}

/**
 * Blockception diagnostic codes and the equivalent codes reported by this extension, so existing
 * suppressions keep working after migrating.
 */
export const BLOCKCEPTION_CODE_EQUIVALENTS: { [blockceptionCode: string]: string[] } = {
  "minecraft.objective.missing": ["OBJECTIVE_UNDEFINED"],
  "minecraft.tag.missing": ["TAG_UNDEFINED"],
  "behaviorpack.functions.missing": ["FUNCTION_NOT_FOUND"],
  "behaviorpack.entity.missing": ["ENTITY_UNDEFINED"],
  "minecraft.entity.missing": ["ENTITY_UNDEFINED"],
};

function normalizeCode(code: string): string {
  return code.trim().toLowerCase();
}

/** All normalized codes that refer to the same diagnostic as `code`. */
export function getEquivalentCodes(code: string): string[] {
  const normalized = normalizeCode(code);
  const result = [normalized];
  for (const [bc, ours] of Object.entries(BLOCKCEPTION_CODE_EQUIVALENTS)) {
    if (ours.some((o) => normalizeCode(o) === normalized)) {
      result.push(bc);
    }
  }
  return result;
}

/** Remove diagnostics suppressed by mc-disable comments or "diagnostic.disable.<code>" attributes. */
export function filterSuppressedDiagnostics(
  diagnostics: IDiagnostic[],
  directives: IDisableDirectives,
  projectDisabledCodes: Set<string> = new Set()
): IDiagnostic[] {
  return diagnostics.filter((d) => {
    if (!d.code) {
      return true;
    }
    const codes = getEquivalentCodes(d.code);
    const lineCodes = directives.lines.get(d.startLine);
    return !codes.some((c) => directives.file.has(c) || projectDisabledCodes.has(c) || lineCodes?.has(c));
  });
}

// ---- Settings ----

/**
 * Feature switches resolved from .mcattributes (project) with fallback to editor settings, matching
 * Blockception's precedence.
 */
export interface IProjectFeatureSettings {
  diagnosticsEnabled: boolean;
  jsonDiagnostics: boolean;
  langDiagnostics: boolean;
  mcfunctionDiagnostics: boolean;
  objectiveDiagnostics: boolean;
  tagDiagnostics: boolean;
  jsonCompletion: boolean;
  langCommentCompletion: boolean;
  langDynamicCompletion: boolean;
  educationEdition: boolean;
}

export const DEFAULT_PROJECT_FEATURE_SETTINGS: IProjectFeatureSettings = {
  diagnosticsEnabled: true,
  jsonDiagnostics: true,
  langDiagnostics: true,
  mcfunctionDiagnostics: true,
  objectiveDiagnostics: true,
  tagDiagnostics: true,
  jsonCompletion: true,
  langCommentCompletion: true,
  langDynamicCompletion: true,
  educationEdition: false,
};

const ATTRIBUTE_FOR_SETTING: { [K in keyof IProjectFeatureSettings]: string[] } = {
  diagnosticsEnabled: ["diagnostic.enable"],
  jsonDiagnostics: ["diagnostic.json"],
  langDiagnostics: ["diagnostic.lang"],
  mcfunctionDiagnostics: ["diagnostic.mcfunction", "diagnostic.mcfunctions"],
  objectiveDiagnostics: ["diagnostic.objective", "diagnostic.objectives"],
  tagDiagnostics: ["diagnostic.tags"],
  jsonCompletion: ["completion.json"],
  langCommentCompletion: ["completion.lang.comments"],
  langDynamicCompletion: ["completion.lang.dynamic"],
  educationEdition: ["education.enable"],
};

export function resolveProjectFeatureSettings(
  attributes: McAttributes | undefined,
  editorSettings: Partial<IProjectFeatureSettings> = {}
): IProjectFeatureSettings {
  const resolved = { ...DEFAULT_PROJECT_FEATURE_SETTINGS, ...stripUndefined(editorSettings) };
  for (const key of Object.keys(ATTRIBUTE_FOR_SETTING) as (keyof IProjectFeatureSettings)[]) {
    for (const attribute of ATTRIBUTE_FOR_SETTING[key]) {
      const value = getBooleanAttribute(attributes, attribute);
      if (value !== undefined) {
        resolved[key] = value;
        break;
      }
    }
  }
  return resolved;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Blockception VS Code settings and their equivalents in this extension. Used by the
 * "Import settings from Blockception" migration command.
 */
export const BLOCKCEPTION_SETTING_EQUIVALENTS: { [blockceptionSetting: string]: string } = {
  "BC-MC.Diagnostics.Enable": "mctools.diagnostics.enable",
  "BC-MC.Diagnostics.Json": "mctools.diagnostics.json",
  "BC-MC.Diagnostics.Lang": "mctools.diagnostics.lang",
  "BC-MC.Diagnostics.Mcfunctions": "mctools.diagnostics.mcfunction",
  "BC-MC.Diagnostics.Objectives": "mctools.diagnostics.objectives",
  "BC-MC.Diagnostics.Tags": "mctools.diagnostics.tags",
  "BC-MC.Completion.JSON": "mctools.completion.json",
  "BC-MC.Completion.Lang.Comments": "mctools.completion.lang.comments",
  "BC-MC.Completion.Lang.Dynamic": "mctools.completion.lang.dynamic",
};

/** Editor setting (without the "mctools." prefix) for each feature switch. */
export const EDITOR_SETTING_FOR_FEATURE: { [K in keyof IProjectFeatureSettings]: string } = {
  diagnosticsEnabled: "diagnostics.enable",
  jsonDiagnostics: "diagnostics.json",
  langDiagnostics: "diagnostics.lang",
  mcfunctionDiagnostics: "diagnostics.mcfunction",
  objectiveDiagnostics: "diagnostics.objectives",
  tagDiagnostics: "diagnostics.tags",
  jsonCompletion: "completion.json",
  langCommentCompletion: "completion.lang.comments",
  langDynamicCompletion: "completion.lang.dynamic",
  educationEdition: "education.enable",
};
