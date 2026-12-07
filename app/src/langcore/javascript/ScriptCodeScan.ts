// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ScriptCodeScan - a lightweight JavaScript/TypeScript scanner that separates code from literal text.
 *
 * scanScript() returns a copy of the source where comments and the contents of string, template, and
 * regular expression literals are blanked (offsets, line breaks, and delimiters are kept), plus the span
 * of every string and template literal. Code inside template `${...}` substitutions stays code. Matching
 * API patterns such as `runCommand(` against the code view guarantees the call is real syntax rather
 * than prose inside another string; findScriptStringArguments() then reads the literal argument from
 * the original text.
 *
 * Regular expression literals are recognized from the preceding token, as in most editors' highlighters.
 * A `)` normally means division follows, except when it closes the condition of `if`, `while`, `for`, or
 * `with`, where a regex can start the next statement; a parenthesis stack tracks which `)` those are.
 * An unusual division can be read as a regex, but literals never span lines, so the effect stays local.
 */

export interface IScriptScan {
  /** The source with comments and literal contents replaced by spaces. */
  code: string;
  /** Offset of each string or template literal's opening quote, mapped to its closing quote (or end). */
  literalEnds: Map<number, number>;
}

export interface IScriptStringArgument {
  /** Raw text between the quotes. */
  value: string;
  /** Offset of value[0] in the source. */
  start: number;
}

const REGEX_PRECEDING_CHARS = "(,=:[!&|?{};+-*%<>~^";
const REGEX_PRECEDING_WORDS = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "yield",
  "await",
]);
const CONTROL_KEYWORDS = new Set(["if", "while", "for", "with"]);

export function scanScript(text: string): IScriptScan {
  const out = text.split("");
  const literalEnds = new Map<number, number>();
  let i = 0;
  let previous = -1;
  /** For each open parenthesis, whether it starts a control-flow condition. */
  const parens: boolean[] = [];
  /** Offsets of ")" characters that close a control-flow condition. */
  const controlCloses = new Set<number>();

  const blank = (from: number, to: number) => {
    for (let j = from; j < to && j < text.length; j++) if (out[j] !== "\n" && out[j] !== "\r") out[j] = " ";
  };

  /** The identifier or keyword ending at `previous`, unless it is a property name after ".". */
  // Scans backward from `previous` only, so the cost is the word's length rather than the whole prefix.
  const precedingWord = () => {
    let start = previous + 1;
    while (start > 0 && /[\w$]/.test(text[start - 1])) start--;
    if (start > previous || text[start - 1] === ".") return undefined;
    return text.substring(start, previous + 1);
  };

  const regexAllowed = () => {
    if (previous < 0) return true;
    if (REGEX_PRECEDING_CHARS.includes(text[previous]) || controlCloses.has(previous)) return true;
    const word = precedingWord();
    return !!word && REGEX_PRECEDING_WORDS.has(word);
  };

  const quoted = (quote: string) => {
    const start = i++;
    while (i < text.length && text[i] !== quote && text[i] !== "\n") {
      // A backslash escapes the next character, or continues the string onto the next line (\r\n is one break).
      i += text[i] !== "\\" ? 1 : text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
    }
    i = Math.min(i, text.length);
    blank(start + 1, i);
    literalEnds.set(start, i);
    if (text[i] === quote) i++;
  };

  const regex = () => {
    const start = i++;
    let inClass = false;
    while (i < text.length && text[i] !== "\n" && (inClass || text[i] !== "/")) {
      if (text[i] === "\\") i++;
      else if (text[i] === "[") inClass = true;
      else if (text[i] === "]") inClass = false;
      i++;
    }
    i = Math.min(i, text.length);
    blank(start + 1, i);
    if (text[i] === "/") i++;
  };

  const template = () => {
    const start = i++;
    while (i < text.length && text[i] !== "`") {
      if (text[i] === "\\") {
        blank(i, i + 2);
        i += 2;
      } else if (text[i] === "$" && text[i + 1] === "{") {
        i += 2;
        previous = i - 1;
        code(true);
        i++;
      } else {
        blank(i, i + 1);
        i++;
      }
    }
    i = Math.min(i, text.length);
    literalEnds.set(start, i);
    if (text[i] === "`") i++;
  };

  /** Scan code; when inSubstitution, stop at the "}" that closes a template substitution. */
  const code = (inSubstitution: boolean) => {
    let depth = 0;
    while (i < text.length) {
      const ch = text[i];
      const start = i;
      if (ch === '"' || ch === "'") quoted(ch);
      else if (ch === "`") template();
      else if (ch === "/" && text[i + 1] === "/") {
        const end = text.indexOf("\n", i);
        i = end < 0 ? text.length : end;
        blank(start, i);
        continue;
      } else if (ch === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        i = end < 0 ? text.length : end + 2;
        blank(start, i);
        continue;
      } else if (ch === "/" && regexAllowed()) regex();
      else {
        if (ch === "(") parens.push(CONTROL_KEYWORDS.has(precedingWord() ?? ""));
        else if (ch === ")" && parens.pop()) controlCloses.add(i);
        else if (ch === "{") depth++;
        else if (ch === "}") {
          if (inSubstitution && depth === 0) return;
          depth--;
        }
        i++;
        if (/\s/.test(ch)) continue;
      }
      previous = i - 1;
    }
  };

  code(false);
  return { code: out.join(""), literalEnds };
}

/**
 * String or template literals that immediately follow a match of a code pattern, such as the first
 * argument of an `addTag(` call. The pattern only sees code, so API-shaped prose inside other literals
 * and comments never matches. accept can reject a match after inspecting the original text.
 */
export function findScriptStringArguments(
  text: string,
  scan: IScriptScan,
  pattern: RegExp,
  accept?: (match: RegExpExecArray) => boolean
): IScriptStringArgument[] {
  const results: IScriptStringArgument[] = [];
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
  let match: RegExpExecArray | null;
  while ((match = global.exec(scan.code))) {
    if (match[0].length === 0) global.lastIndex++;
    const open = match.index + match[0].length;
    const end = scan.literalEnds.get(open);
    if (end === undefined || (accept && !accept(match))) continue;
    results.push({ value: text.substring(open + 1, end), start: open + 1 });
  }
  return results;
}

export interface IDecodedScriptString {
  /** The string's value at run time. */
  value: string;
  /** Source offset of each value index; offsets[value.length] is the end of the literal's content. */
  offsets: number[];
}

const SIMPLE_ESCAPES: { [c: string]: string } = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v" };

/**
 * The value of a string literal argument as the script sees it, with each character's source offset, so a range
 * found in the value maps back to the raw text across escape sequences ("tellraw @a {\"rawtext\": ...}").
 * Undefined when the value isn't static: a template literal with a substitution, or a legacy octal escape.
 */
export function decodeScriptString(text: string, arg: IScriptStringArgument): IDecodedScriptString | undefined {
  const isTemplate = text[arg.start - 1] === "`";
  const raw = arg.value;
  let value = "";
  const offsets: number[] = [];
  const push = (decoded: string, at: number) => {
    value += decoded;
    for (let k = 0; k < decoded.length; k++) offsets.push(at);
  };
  for (let i = 0; i < raw.length; ) {
    const at = arg.start + i;
    if (isTemplate && raw[i] === "$" && raw[i + 1] === "{") return undefined;
    if (raw[i] !== "\\") {
      push(raw[i], at);
      i++;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    if (next === "\n" || next === "\r" || next === "\u2028" || next === "\u2029") {
      // A line continuation adds nothing to the value.
      i += next === "\r" && raw[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    let length = 2;
    let decoded: string;
    if (SIMPLE_ESCAPES[next]) {
      decoded = SIMPLE_ESCAPES[next];
    } else if (next === "x") {
      const hex = /^[0-9a-fA-F]{2}/.exec(raw.substring(i + 2))?.[0];
      if (!hex) return undefined;
      decoded = String.fromCharCode(parseInt(hex, 16));
      length = 4;
    } else if (next === "u") {
      const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(raw.substring(i + 2));
      const hex = braced ? braced[1] : /^[0-9a-fA-F]{4}/.exec(raw.substring(i + 2))?.[0];
      if (!hex || parseInt(hex, 16) > 0x10ffff) return undefined;
      decoded = String.fromCodePoint(parseInt(hex, 16));
      length = braced ? 2 + braced[0].length : 6;
    } else if (/[0-9]/.test(next)) {
      if (next !== "0" || /[0-9]/.test(raw[i + 2] ?? "")) return undefined;
      decoded = "\0";
    } else {
      decoded = next;
    }
    push(decoded, at);
    i += length;
  }
  offsets.push(arg.start + raw.length);
  return { value, offsets };
}

/**
 * The static value of every string and template literal in the code, decoded with a map back to the source. Comments
 * hold no literals. An unterminated literal is skipped, and so is a template literal with a substitution, though
 * literals inside the substitution count on their own. So is an operand of "+", such as the literal in
 * `"textures/items/gem" + tier`, because it's only part of a value built at run time.
 */
export function findStaticScriptLiterals(text: string, scan: IScriptScan): IDecodedScriptString[] {
  const results: IDecodedScriptString[] = [];
  for (const [open, end] of scan.literalEnds) {
    if (text[end] !== text[open]) continue;
    if (isConcatenationOperand(scan.code, open, end)) continue;
    const decoded = decodeScriptString(text, { value: text.substring(open + 1, end), start: open + 1 });
    if (decoded) results.push(decoded);
  }
  return results;
}

/** The first character at or after offset in the code view that isn't whitespace (comments are blank there). */
function nextCodeChar(code: string, offset: number): string {
  while (offset < code.length && /\s/.test(code[offset])) offset++;
  return code[offset] ?? "";
}

/** The offset of the last character at or before offset in the code view that isn't whitespace, or -1. */
function previousCodeIndex(code: string, offset: number): number {
  while (offset >= 0 && /\s/.test(code[offset])) offset--;
  return offset;
}

/**
 * Whether the literal from open to end (its quotes) is joined to other text with "+" or "+=", which an increment
 * ("++") beside it isn't. Grouping parentheses around it, as in `("a") + b`, are looked through; a call's argument list
 * isn't, so in `f("a") + b` the literal is only f's argument.
 */
function isConcatenationOperand(code: string, open: number, end: number): boolean {
  let before = previousCodeIndex(code, open - 1);
  let after = nextCodeIndex(code, end + 1);
  while (code[before] === "(" && code[after] === ")") {
    const callee = previousCodeIndex(code, before - 1);
    if (/[\w$)\]]/.test(code[callee] ?? "") && !REGEX_PRECEDING_WORDS.has(wordEndingAt(code, callee))) break;
    before = previousCodeIndex(code, before - 1);
    after = nextCodeIndex(code, after + 1);
  }
  if (code[after] === "+" && code[after + 1] !== "+") return true;
  if (code[before] === "=" && code[before - 1] === "+") return true;
  return code[before] === "+" && code[before - 1] !== "+";
}

/** The offset of the first character at or after offset in the code view that isn't whitespace. */
function nextCodeIndex(code: string, offset: number): number {
  while (offset < code.length && /\s/.test(code[offset])) offset++;
  return offset;
}

/** The identifier or keyword that ends at offset, or "". */
function wordEndingAt(code: string, offset: number): string {
  let start = offset + 1;
  while (start > 0 && /[\w$]/.test(code[start - 1])) start--;
  return code.substring(start, offset + 1);
}

/** Script API runCommand and runCommandAsync calls, matched against the code view. */
export const SCRIPT_COMMAND_CALL = /\??\.\s*runCommand(?:Async)?\s*\(\s*/g;

/**
 * The static values of string arguments that follow a code pattern (see findScriptStringArguments), decoded with a
 * map back to the source. Only a literal that is the whole value counts: in `"add " + name` the literal is just a
 * prefix of what runs, so it's skipped, as is a template literal with a substitution.
 */
export function findStaticScriptStrings(
  text: string,
  scan: IScriptScan,
  pattern: RegExp,
  accept?: (match: RegExpExecArray) => boolean
): IDecodedScriptString[] {
  const results: IDecodedScriptString[] = [];
  for (const arg of findScriptStringArguments(text, scan, pattern, accept)) {
    const close = arg.start + arg.value.length;
    if (text[close] !== text[arg.start - 1] || !/^[,)}\]]$/.test(nextCodeChar(scan.code, close + 1))) continue;
    const decoded = decodeScriptString(text, arg);
    if (decoded) results.push(decoded);
  }
  return results;
}

/**
 * The static string values at chosen property paths of an object literal that is a whole argument of a call matching
 * pattern, such as the type and tags in `dim.getEntities({ type: "ns:mob", tags: ["a"] })` (paths [["type"],
 * ["tags"]]) or the objective in `{ scoreOptions: [{ objective: "kills" }] }` (["scoreOptions", "objective"]). argument
 * is the argument's position; a call is left out when earlier arguments make it uncertain (a spread, or possible type
 * arguments). Arrays along a path are read element by element, and each element that is a whole string literal
 * counts on its own, up to one that may hold type arguments; an object that may hold them is left out. Keys can be
 * quoted. Literals are decoded with a map back to the source. An object or array that isn't a whole value
 * (`{ ... }.options`, `["a"].length ? x : y`) is skipped.
 */
export function findOptionStrings(
  text: string,
  scan: IScriptScan,
  pattern: RegExp,
  paths: string[][],
  argument: number,
  accept?: (match: RegExpExecArray) => boolean
): IDecodedScriptString[] {
  const { code, literalEnds } = scan;
  const skipSpace = (offset: number) => {
    while (offset < code.length && /\s/.test(code[offset])) offset++;
    return offset;
  };
  // The offset of the "," or closing bracket that ends the value starting at offset.
  const valueEnd = (offset: number): number => {
    let depth = 0;
    for (let i = offset; i < code.length; i++) {
      const end = literalEnds.get(i);
      if (end !== undefined) {
        i = end;
      } else if ("{[(".includes(code[i])) {
        depth++;
      } else if ("}])".includes(code[i])) {
        if (depth === 0) return i;
        depth--;
      } else if (code[i] === "," && depth === 0) {
        return i;
      }
    }
    return code.length;
  };
  // The offset of the bracket that closes the one at offset.
  const closeOf = (offset: number): number => {
    let depth = 0;
    for (let i = offset; i < code.length; i++) {
      const end = literalEnds.get(i);
      if (end !== undefined) i = end;
      else if ("{[(".includes(code[i])) depth++;
      else if ("}])".includes(code[i]) && --depth === 0) return i;
    }
    return code.length;
  };
  // The decoded string literal at offset, if it's the whole value (the next code is one of closers).
  const literalAt = (offset: number, closers: string): IDecodedScriptString | undefined => {
    const end = literalEnds.get(offset);
    if (end === undefined || text[end] !== text[offset] || !closers.includes(nextCodeChar(code, end + 1))) return;
    return decodeScriptString(text, { value: text.substring(offset + 1, end), start: offset + 1 });
  };
  const isWhole = (offset: number, closers: string) => closers.includes(nextCodeChar(code, closeOf(offset) + 1));
  // Whether code between the offsets has a "<" or ">" that may open type arguments (f<A, B>()), whose commas aren't the
  // separators they look like, so values split at them can't be trusted.
  const mayHaveTypeArguments = (from: number, to: number) => /[<>]/.test(code.substring(from, to).replace(/=>/g, ""));
  const identifierKey = /[A-Za-z_$][\w$]*(?=\s*:)/y;

  // Reads the value at offset for the remaining paths; an empty path means the value itself is wanted.
  const readValue = (offset: number, closers: string, rest: string[][], found: IDecodedScriptString[]) => {
    const literal = rest.some((p) => p.length === 0) ? literalAt(offset, closers) : undefined;
    if (literal) {
      found.push(literal);
    } else if (code[offset] === "[" && isWhole(offset, closers)) {
      for (let element = skipSpace(offset + 1); element < code.length && code[element] !== "]"; ) {
        const end = valueEnd(element);
        if (mayHaveTypeArguments(element, end)) break;
        readValue(element, ",]", rest, found);
        if (code[end] !== ",") break;
        element = skipSpace(end + 1);
      }
    } else if (code[offset] === "{" && isWhole(offset, closers)) {
      readObject(offset, rest, found);
    }
  };
  // Reads the properties of the object at open along paths; returns its closing brace's offset, or -1.
  const readObject = (open: number, objectPaths: string[][], found: IDecodedScriptString[]): number => {
    let i = skipSpace(open + 1);
    while (i < code.length && code[i] !== "}") {
      // A property: an identifier or string key and its value. Anything else (spread, shorthand, method, computed
      // key) is skipped whole.
      identifierKey.lastIndex = i;
      const quotedKey = literalAt(i, ":");
      const key = quotedKey?.value ?? identifierKey.exec(code)?.[0];
      const end = valueEnd(i);
      if (mayHaveTypeArguments(i, end)) return -1;
      const rest = objectPaths.filter((p) => p[0] === key).map((p) => p.slice(1));
      if (key !== undefined && rest.length > 0) {
        readValue(skipSpace(code.indexOf(":", quotedKey ? literalEnds.get(i)! : i) + 1), ",}", rest, found);
      }
      if (code[end] !== ",") {
        i = end;
        break;
      }
      i = skipSpace(end + 1);
    }
    return code[i] === "}" ? i : -1;
  };

  const results: IDecodedScriptString[] = [];
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
  let match: RegExpExecArray | null;
  while ((match = global.exec(code))) {
    if (match[0].length === 0) global.lastIndex++;
    if (accept && !accept(match)) continue;
    let open = match.index + match[0].length;
    // Earlier arguments are skipped. The position can't be proved after a spread or possible type arguments, so such
    // a call is left out.
    for (let skipped = 0; skipped < argument && open >= 0; skipped++) {
      const end = code.startsWith("...", open) ? -1 : valueEnd(open);
      open = end >= 0 && !mayHaveTypeArguments(open, end) && code[end] === "," ? skipSpace(end + 1) : -1;
    }
    if (open < 0 || code[open] !== "{") continue;
    const found: IDecodedScriptString[] = [];
    const close = readObject(open, paths, found);
    // The object must be the whole argument: "{ ... })" or "{ ... }, more", not "{ ... }.options".
    if (close >= 0 && /^[,)]$/.test(nextCodeChar(code, close + 1))) results.push(...found);
  }
  return results;
}
