// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ScriptApiProvenance - decides whether a script call really targets the @minecraft/server API.
 *
 * Find References and Rename read the string argument of calls such as addTag("x"), spawnEntity("ns:x"),
 * runCommand("..."), and new ItemStack("ns:x"). A method or class name alone proves nothing: a project can
 * define its own addTag or ItemStack. This is a small, conservative data-flow pass over the code view from
 * scanScript() (comments and literal text blanked), without a TypeScript program:
 *
 * - Roots are bindings imported from "@minecraft/server" (named, aliased, type, or namespace imports).
 * - Every binding site of a name is collected: imports, const/let/var (including destructuring and
 *   for-of), reassignments and destructuring assignments (a compound one, or a default in a parameter list or
 *   destructuring pattern, is never proven), function, method, arrow, and catch parameters, class, function,
 *   interface, enum, namespace, and type alias declarations, TypeScript import aliases, and type parameters. A
 *   file with a type-parameter list that can't be read proves nothing through type annotations. Patterns and parameter lists are read through the matching brackets, so
 *   nesting, defaults, and parentheses can't hide a name. An imported binding can't be assigned, so an apparent
 *   write to a name bound only by imports is a type annotation (`p: Player = ...`, `t: Entity | Player = ...`);
 *   when the name has another binding, the write is recorded, unproven. A write after ":" (a ternary or label,
 *   `c ? a : t = x`) is unproven. A parameter with a default, or with a type that's a union with a non-API arm, is
 *   unproven, and only a callback's first parameter takes the callee's proof. Scopes aren't modeled, so a name is an API value only when every
 *   binding site of it in the file is proven: an import from the module, an initializer or type
 *   annotation whose root identifier is an API value (`const dim = world.getDimension("overworld")`,
 *   `player: Player`), or a parameter of a callback passed straight to a method of an API value
 *   (`world.afterEvents.playerSpawn.subscribe((e) => ...)`, `world.getPlayers().forEach((p) => ...)`).
 *   A chain keeps provenance through property and index access, get* getters (not getComponent), and
 *   element-preserving array methods (filter, find, slice, ...); any other call ends it, because its
 *   result type is unknown: `world.getPlayers().map((p) => new LocalActor(p))` and
 *   `world.getPlayers().toActors()` aren't API values. The chain must be the whole initializer:
 *   `world.x ? local : other` and `world.x ?? local` aren't API values either. Callback parameters are API only for element
 *   callbacks (forEach, filter, find, some, every, map, flatMap, ...) and event subscribe.
 * - A method call counts when the root identifier of its receiver chain is an API value
 *   (`world.getDimension("overworld").spawnEntity(...)`, `e.player?.addTag(...)`); a constructor or static
 *   call counts when it names the imported class (`new ItemStack`, `new mc.ItemStack`, `BlockPermutation.resolve`).
 *
 * Mutation isn't tracked: an API array that a script pushes a local value into still counts, as with `players[0]`.
 *
 * Anything unproven is not an API call: receivers from local functions, `this`, parenthesized expressions,
 * names that are also declared locally (an `ItemStack` class, a `world` parameter), and files that don't
 * import the module. Missing a real call only omits a reference; accepting a look-alike would let Rename
 * rewrite unrelated code.
 */

import { IScriptScan } from "./ScriptCodeScan";

export const SCRIPT_API_MODULE = "@minecraft/server";

export interface IScriptApiScope {
  /** Whether the member call whose "." (or "?.") is at offset has a receiver proven to be an API value. */
  isApiCall(offset: number): boolean;
  /** Whether name (or namespace.name) refers to the module's exported class. */
  isApiClass(namespace: string | undefined, name: string, exportName: string): boolean;
}

interface IBindingSite {
  /** Set for imports from the module. */
  proven?: boolean;
  /** Set for every import, from any module. */
  fromImport?: boolean;
  /** Identifiers whose API provenance carries over to this binding (initializer, callee). */
  roots: string[];
  /** The root of its type annotation, which carries provenance only if every type name in the file was read. */
  typeRoot?: string;
}

const ID = String.raw`[A-Za-z_$][\w$]*`;
/**
 * Whether an identifier can start at offset: the code before it doesn't continue one (a Unicode letter, either half of
 * a surrogate pair, a joiner, or a \u escape).
 */
export function isIdentifierStart(code: string, offset: number): boolean {
  const before = code[offset - 1] ?? "";
  if (/[\p{ID_Continue}$\\\u200C\u200D\uD800-\uDFFF]/u.test(before)) return false;
  return !endsUnicodeEscape(code, offset - 1);
}

/** Whether the "}" at i closes a \u{...} identifier escape of any length. */
function endsUnicodeEscape(code: string, i: number): boolean {
  if (code[i] !== "}") return false;
  let j = i - 1;
  while (j >= 0 && /[\da-fA-F]/.test(code[j])) j--;
  return j < i - 1 && code[j] === "{" && code[j - 1] === "u" && code[j - 2] === "\\";
}

/** Whether the code before offset, past whitespace and blanked comments, is a member access "." (not a spread or `1.`). */
export function followsMemberDot(code: string, offset: number): boolean {
  const prev = previousCodeIndex(code, offset);
  if (code[prev] !== "." || (code[prev - 1] === "." && code[prev - 2] === ".")) return false;
  // A number's decimal point (`1.`) isn't a member access, but a name ending in a digit (`模式1.`) is.
  const before = previousCodeIndex(code, prev);
  const word = wordEndingAt(code, before) ?? "";
  const start = before + 1 - word.length;
  return !(/^\d/.test(word) && isIdentifierStart(code, start) && code[previousCodeIndex(code, start)] !== ".");
}

/** name with its \u escapes decoded (`\u0070layer` is `player`). */
function decodeIdentifier(name: string): string {
  return name.replace(/\\u\{([\da-fA-F]+)\}|\\u([\da-fA-F]{4})/g, (escape, braced: string, plain: string) => {
    const point = parseInt(braced ?? plain, 16);
    // An out-of-range escape (mid-edit) stays as written, and so never matches another name.
    return point <= 0x10ffff ? String.fromCodePoint(point) : escape;
  });
}

const ESCAPE = String.raw`\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\})`;
/**
 * A whole ECMAScript identifier, with Unicode letters and \u escapes (`café`, `\u0070layer`), for the u flag. Every
 * binding and write site reads names with it and decodes them, so an escaped or non-ASCII spelling binds the name it
 * means. NAME_START keeps a match from starting inside another identifier or after a member ".".
 */
const NAME = String.raw`(?:[\p{ID_Start}$_]|${ESCAPE})(?:[\p{ID_Continue}$\u200C\u200D]|${ESCAPE})*`;
const NAME_START = String.raw`(?<![\p{ID_Continue}$.\\\u200C\u200D])`;
const DECLARED_NAME = new RegExp(`^${NAME}`, "u");
/** A static import clause: an optional type modifier, default name, and named list or namespace. */
const IMPORT_CLAUSE = new RegExp(
  String.raw`^(?:type\s+)?(?:${NAME}\s*(?:,\s*)?)?(?:\{(?:${ESCAPE}|[^{}])*\}|\*\s*as\s+${NAME})?$`,
  "u"
);
const WHOLE_NAME = new RegExp(`^${NAME}$`, "u");
/**
 * Array methods whose result keeps the receiver's elements. With get* getters (except getComponent,
 * whose result type depends on its argument), these are the only calls an API chain passes through.
 */
const PRESERVING_CALLS = new Set([
  "filter",
  "find",
  "findLast",
  "at",
  "slice",
  "sort",
  "reverse",
  "values",
  "toSorted",
  "toReversed",
]);
/**
 * Methods whose callback's first parameter is the receiver's element (or, for subscribe, the API event).
 * The method's own result isn't an API value unless it's also in PRESERVING_CALLS (map's result isn't).
 */
const ELEMENT_CALLBACKS = new Set([
  "forEach",
  "filter",
  "find",
  "findLast",
  "findIndex",
  "some",
  "every",
  "map",
  "flatMap",
  "subscribe",
]);

function isPreservingCall(method: string): boolean {
  return PRESERVING_CALLS.has(method) || (/^get[A-Z]/.test(method) && method !== "getComponent");
}

/** The scope of a script, or undefined when it doesn't import @minecraft/server. */
export function analyzeScriptApi(text: string, scan: IScriptScan): IScriptApiScope | undefined {
  if (!text.includes(SCRIPT_API_MODULE)) return undefined;
  const code = scan.code;
  const sites = new Map<string, IBindingSite[]>();
  const addSite = (name: string, site: IBindingSite) => {
    const list = sites.get(name);
    if (list) list.push(site);
    else sites.set(name, [site]);
  };
  const exportNames = new Map<string, string>();
  const namespaces = new Set<string>();

  const imported = new Set<string>();
  // The clause ends at a character that isn't a space, so an unterminated literal's blanked run isn't rescanned.
  // A static import's clause starts with "{", "*", or a name; import(...), import.meta, and a side-effect
  // import "x" don't start one, so they can't run on to a later import's from.
  const staticImport =
    /(?<![\p{ID_Continue}$.\\\u200C\u200D])import(?![\p{ID_Continue}$\\\u200C\u200D])(?=\s*[{*\p{ID_Start}$_\\])\s*([^;=()]*?[^\s;=()])\s*from\s*(?=["'])/gu;
  // A match that isn't a static import (a member .import, or a clause that isn't one) resumes the search right after
  // the keyword, so it can't swallow a real import further on.
  for (let m: RegExpExecArray | null; (m = staticImport.exec(code)); ) {
    if (!isIdentifierStart(code, m.index) || followsMemberDot(code, m.index) || !IMPORT_CLAUSE.test(m[1])) {
      staticImport.lastIndex = m.index + "import".length;
      continue;
    }
    const open = m.index + m[0].length;
    const end = scan.literalEnds.get(open);
    const fromApi = end !== undefined && text.substring(open + 1, end) === SCRIPT_API_MODULE;
    // `type` followed by a comma is a default binding named type, not the type-only modifier.
    const clause = m[1].replace(/^type\s+(?![\s,])/, "");
    const add = (raw: string, exported?: string) => {
      const local = decodeIdentifier(raw);
      imported.add(local);
      addSite(local, { proven: fromApi, fromImport: true, roots: [] });
      if (fromApi && exported) exportNames.set(local, decodeIdentifier(exported));
    };
    // The specifier list runs to its "}", past \u{...} escapes; `type` marks a type-only specifier only when a name
    // follows it (`type X`, `type X as Y`), not in `type as player`, which imports a value named type.
    const named = /(?<!\\u)\{((?:\\u\{[\da-fA-F]+\}|[^}])*)\}/.exec(clause);
    for (const spec of named?.[1].split(",") ?? []) {
      const parts = spec
        .trim()
        .replace(/^type\s+(?=\S+(?:\s+as\s+\S+)?$)/, "")
        .split(/(?:\s+|(?<=["']))as\s+/);
      if (parts[0]) add(parts[parts.length - 1], parts[0]);
    }
    const star = new RegExp(String.raw`\*\s*as\s+(${NAME})`, "u").exec(clause);
    if (star) {
      add(star[1]);
      if (fromApi) namespaces.add(decodeIdentifier(star[1]));
    }
    const defaultName = new RegExp(String.raw`^(${NAME})\s*(?:,|$)`, "u").exec(clause);
    if (defaultName) add(defaultName[1]);
  }

  const assignment = new RegExp(
    String.raw`${NAME_START}(${NAME})\s*(\?\?|\|\||&&|\*\*|<<|>>>?|[\-+*/%&|^])?=(?![=>])`,
    "gu"
  );
  const assignments = Array.from(code.matchAll(assignment));
  const patternEnds = Array.from(code.matchAll(/[\]})]\s*(?:\?\?|\|\||&&)?=(?![=>])/g), (m) => m.index!);
  const keywordNames = Array.from(code.matchAll(KEYWORD_NAME), (m) => m.index!);
  const brackets = bracketContext(code, [
    ...assignments.map((m) => m.index!),
    ...patternEnds.map((end) => end + 1),
    ...keywordNames,
  ]);
  const enclosingAt = (offset: number) => brackets.enclosing.get(offset) ?? -1;

  // Each declarator of a const/let/var list (`const a = 0, p: Local = store`, `let { t } = o`) binds its name or
  // pattern to its annotation's type and its initializer's (or for-of collection's) root. A name under a default
  // (`{ a = 1 }`, `{ k: [b] = [] }`) also gets an unproven site from the assignment passes below.
  // `as const` and object keys named const, let, or var don't start one: a list whose first item isn't a
  // declarator ends there.
  for (const m of code.matchAll(/(?<![\w$.])(?<!(?<![\w$])(?:as|satisfies)\s+)(?:const|let|var)(?![\w$])/g)) {
    let i = nextCodeIndex(code, m.index! + m[0].length);
    for (let count = 0; i < code.length && count < 1000; count++) {
      let names: string[] | undefined;
      let k: number;
      if (code[i] === "{" || code[i] === "[") {
        const close = brackets.closeOf.get(i);
        if (close === undefined) break;
        names = patternTargets(code.substring(i, close + 1));
        k = close + 1;
      } else {
        const name = DECLARED_NAME.exec(code.substring(i, i + 100))?.[0];
        if (name) names = [decodeIdentifier(name)];
        k = i + (name?.length ?? 0);
      }
      const nameEnd = k;
      k = nextCodeIndex(code, k);
      // A line break after the binding ends the declaration unless the next line goes on with it.
      const continues = /[,=:!]/.test(code[k] ?? "") || /^(?:of|in)(?![\w$])/.test(code.substring(k, k + 3));
      if (names && code.substring(nameEnd, k).includes("\n") && !continues) {
        for (const name of names) addSite(name, { roots: [] });
        break;
      }
      if (code[k] === "!") k = nextCodeIndex(code, k + 1);
      let annotation: string | undefined;
      if (names && code[k] === ":") {
        // A type is trusted only when the declarator goes on right after it (`T extends U ? X : Y` isn't read).
        const typeEnd = skipType(code, k + 1, brackets.closeOf);
        const after = nextCodeIndex(code, typeEnd);
        const placed =
          typeEnd >= 0 &&
          (/^(?:[=,;)\]}]|$|(?:of|in)(?![\w$]))/.test(code.substring(after, after + 3)) ||
            code.substring(typeEnd, after).includes("\n"));
        annotation = placed ? code.substring(k + 1, typeEnd) : undefined;
        k = placed ? after : nextCodeIndex(code, declaratorEnd(code, k + 1, brackets, scan.literalEnds, true));
      }
      const roots: (string | undefined)[] = [];
      const annotationRoot = typeRoot(annotation);
      const word = /^(?:of|in)(?![\w$])/.exec(code.substring(k, k + 3))?.[0];
      const ends = k >= code.length || /[,;)\]}]/.test(code[k]);
      if (code[k] === "=" && !/[=>]/.test(code[k + 1] ?? "")) roots.push(readRoot(code, k + 1));
      else if (word === "of") roots.push(readRoot(code, k + 2));
      // Anything else after a bare name isn't a declarator (`const enum E`), so it binds nothing.
      else if (!word && !ends && annotation === undefined) names = undefined;
      if (!names && count === 0) break;
      for (const name of names ?? []) addSite(name, { roots: roots.filter(isDefined), typeRoot: annotationRoot });
      if (word) break;
      const end = declaratorEnd(code, k, brackets, scan.literalEnds, false);
      if (code[end] !== ",") break;
      i = nextCodeIndex(code, end + 1);
    }
  }
  // Reassignments, including compound ones (see classifyAssignment). Only a plain or logical (??=, ||=, &&=)
  // assignment statement carries the right-hand side's provenance: a default's value may come from a caller or a
  // destructured object instead, and an arithmetic one doesn't leave an object.
  // A write to an imported name is deferred: it's a type annotation unless the name has another binding.
  const importWrites: string[] = [];
  const addWrite = (name: string, roots: string[]) => {
    if (imported.has(name)) importWrites.push(name);
    else addSite(name, { roots });
  };
  assignments.forEach((m) => {
    // A property write (`holder.player = x`, `holder. /* c */ \u0070layer = x`) rebinds no variable.
    if (!isIdentifierStart(code, m.index!) || followsMemberDot(code, m.index!)) return;
    const kind = classifyAssignment(code, m.index!, enclosingAt(m.index!), brackets);
    if (kind === "skip") return;
    const carries = kind === "statement" && (!m[2] || /^(?:\?\?|\|\||&&)$/.test(m[2]));
    addWrite(decodeIdentifier(m[1]), carries ? [readRoot(code, m.index! + m[0].length)].filter(isDefined) : []);
  });
  // A destructuring or parenthesized assignment ([t] = pair, ({ t, n = 0 } = local), [[t]] = nested, (t) = local)
  // rebinds each variable in it to a value that isn't proven. A bracket after a receiver is an index or call
  // (arr[0] = x; see endsReceiver), and one after const/let/var is a declaration, which the declaration pass reads.
  // After ":", the pattern may be a type literal (`hits: { [k: string]: Player } = {}`); its imported names defer.
  for (const close of patternEnds) {
    const open = brackets.openOf.get(close);
    if (open === undefined || followsKeyword(code, open, DECLARATION)) continue;
    const prev = previousCodeIndex(code, open);
    if (prev >= 0 && endsReceiver(code, prev, brackets.openOf)) continue;
    for (const name of patternTargets(code.substring(open, close + 1))) addWrite(name, []);
  }
  // A for-of or for-in loop over an existing variable or pattern (`for (t of locals)`) rebinds it, unproven.
  for (const m of code.matchAll(/(?<![\w$.])for\s*(?:await\s*)?\(\s*(?!(?:const|let|var)(?![\w$]))/g)) {
    const start = m.index! + m[0].length;
    const close = brackets.closeOf.get(start);
    const name = DECLARED_NAME.exec(code.substring(start, start + 100))?.[0];
    const end = close !== undefined ? close + 1 : name ? start + name.length : -1;
    if (
      end < 0 ||
      !/^(?:of|in)(?![\w$])/.test(code.substring(nextCodeIndex(code, end), nextCodeIndex(code, end) + 3))
    ) {
      continue;
    }
    for (const target of patternTargets(code.substring(start, end))) addWrite(target, []);
  }
  // Type names a file declares shadow an imported API type of the same name: classes, interfaces, enums, type
  // aliases, namespaces, TypeScript import aliases, and type parameters (`function f<Player>(p: Player)`). If a
  // type-parameter list can't be read, no type annotation in the file proves anything.
  let typesUnreadable = false;
  const addTypeParameters = (lt: number) => {
    const names = typeParameterNames(code, lt, brackets.closeOf, scan.literalEnds);
    if (!names) typesUnreadable = true;
    for (const name of names ?? []) addSite(name, { roots: [] });
  };
  const typeNames = new RegExp(
    String.raw`(?<![\w$.])(class|interface|enum|type|namespace|module|import(?:\s+type)?)(\s+)(${NAME})`,
    "gu"
  );
  for (const m of code.matchAll(typeNames)) {
    const after = nextCodeIndex(code, m.index! + m[0].length);
    const assigned = code[after] === "=" && !/[=>]/.test(code[after + 1] ?? "");
    if (m[1].startsWith("import") && !assigned) continue;
    // These are declarations only with the name on the same line (`type` and `module` are also ordinary names).
    if (/^(?:type|namespace|module)$/.test(m[1]) && /[\n\r\u2028\u2029]/.test(m[2])) continue;
    if (m[1] === "type" && code[after] !== "<" && !assigned) continue;
    addSite(decodeIdentifier(m[3]), { roots: [] });
    if (code[after] === "<") addTypeParameters(after);
    if (m[1] === "namespace" || m[1] === "module") {
      // Each segment of a dotted namespace is a namespace too (`namespace Offline.Player`).
      NAMESPACE_SEGMENT.lastIndex = m.index! + m[0].length;
      for (let seg; (seg = NAMESPACE_SEGMENT.exec(code)); ) addSite(decodeIdentifier(seg[1]), { roots: [] });
    }
  }
  // Type parameters of anonymous classes and of any function head, read with balanced brackets.
  const keywordEnd = String.raw`(?![\p{ID_Continue}$\\\u200C\u200D])`;
  const genericHeads = new RegExp(
    String.raw`(?<![\w$.])(?:class${keywordEnd}|function${keywordEnd}(?:\s*\*)?(?:\s*${NAME})?)\s*<`,
    "gu"
  );
  for (const m of code.matchAll(genericHeads)) {
    if (!isIdentifierStart(code, m.index!)) continue;
    addTypeParameters(m.index! + m[0].length - 1);
  }
  // The type parameters before a method's or arrow function's parameter list (`<Player>(p: Player) => ...`,
  // `m<T>(p: T): R {}`). A list after a callee is a generic call's type arguments (`new Map<K, V>()`), unless it
  // heads a method. A list that can't be found makes types unreadable only before a body or arrow.
  const addTypeParametersBefore = (open: number, close: number) => {
    const gt = previousCodeIndex(code, open);
    if (code[gt] !== ">" || code[gt - 1] === "=") return;
    const lt = angleOpen(code, gt, brackets.openOf);
    if (lt >= 0) {
      const before = previousCodeIndex(code, lt);
      const callee = endsReceiver(code, before, brackets.openOf) && wordEndingAt(code, before) !== "async";
      if (!callee || isMethodHead(code, open, brackets, lt)) addTypeParameters(lt);
      return;
    }
    if (lt === -2) {
      typesUnreadable = true;
      return;
    }
    let next = nextCodeIndex(code, close + 1);
    if (code[next] === ":") {
      const typeEnd = skipType(code, nextCodeIndex(code, next + 1), brackets.closeOf);
      next = typeEnd < 0 ? -1 : nextCodeIndex(code, typeEnd);
    }
    if (next >= 0 && /^(?:=>|\{)/.test(code.substring(next, next + 2))) typesUnreadable = true;
  };

  // Parameter lists are read from their "(" to its matching ")", so a default or type with parentheses
  // (`delay = getDelay()`, `done: () => void`) can't hide the parameters. Only the first parameter of a callback
  // passed to an API method takes the callee's proof, and a parameter with a default is never proven. A parameter
  // that can't be read makes every name in it unproven, unless the list itself is uncertain (fallback is false).
  const addParameters = (open: number, callee: string | undefined, proves = true, fallback = true) => {
    const close = brackets.closeOf.get(open);
    if (close === undefined) return;
    // A TypeScript `this: Player` pseudo-parameter types only its own function, so it isn't a file-wide binding.
    const params = splitParameters(code.substring(open + 1, close)).filter((param) => param.pattern.trim() !== "this");
    params.forEach((param, index) => {
      const proven = proves && !param.hasDefault;
      const roots = proven && index === 0 && callee ? [callee] : [];
      const annotationRoot = proven ? typeRoot(param.annotation) : undefined;
      const names = patternTargets(param.pattern);
      for (const name of names) addSite(name, { roots, typeRoot: annotationRoot });
      if (!names.length && fallback) {
        for (const name of param.pattern.match(new RegExp(NAME, "gu")) ?? []) {
          addSite(decodeIdentifier(name), { roots: [] });
        }
      }
    });
  };
  const handled = new Set<number>();
  const functions = new RegExp(
    String.raw`(?<![\w$.])function(?![\w$])\s*(?:\*\s*)?(?:(${NAME})\s*)?(?:<[^()]*?>\s*)?\(`,
    "gu"
  );
  for (const m of code.matchAll(functions)) {
    if (m[1]) addSite(decodeIdentifier(m[1]), { roots: [] });
    handled.add(m.index! + m[0].length - 1);
    addParameters(m.index! + m[0].length - 1, calleeRoot(code, m.index!));
  }
  for (const m of code.matchAll(/(?<![\w$.])catch\s*\(/g)) {
    handled.add(m.index! + m[0].length - 1);
    addParameters(m.index! + m[0].length - 1, undefined, false);
  }
  for (const m of code.matchAll(new RegExp(String.raw`${NAME_START}(${NAME})\s*=>`, "gu"))) {
    addSite(decodeIdentifier(m[1]), { roots: [calleeRoot(code, m.index!)].filter(isDefined) });
  }
  // Any other "(...)" followed by "=>" or a body "{", directly or after a return type, is a parameter list: an arrow
  // function's, when nothing before it could be called, or a method's, where a class member or object-literal method
  // can start (including computed names, `["grant"](p) {}`). A function type (`done: (p: Player) => void`) isn't one.
  for (const [open, close] of brackets.closeOf) {
    if (code[open] !== "(" || handled.has(open)) continue;
    // A generic head is read whatever follows its parameters, so a return type skipType can't place can't hide it.
    const after = nextCodeIndex(code, close + 1);
    if (/^(?:=>|[{:])/.test(code.substring(after, after + 2))) addTypeParametersBefore(open, close);
    const prev = previousCodeIndex(code, open);
    const arrowHead = prev < 0 || !endsReceiver(code, prev, brackets.openOf) || wordEndingAt(code, prev) === "async";
    if (!arrowHead && !isMethodHead(code, open, brackets)) continue;
    let next = after;
    let certain = true;
    if (code[next] === ":") {
      const typeStart = nextCodeIndex(code, next + 1);
      const typeEnd = skipType(code, typeStart, brackets.closeOf);
      if (typeEnd >= 0 && /^(?:=>|\{)/.test(code.substring(nextCodeIndex(code, typeEnd)))) {
        next = nextCodeIndex(code, typeEnd);
      } else if (arrowHead && code[typeStart] === "(") {
        // A return type skipType can't place (`(p): (() => void) => ...`) ends at the next "=>" on its line, but
        // this may be a ternary instead (`c ? (x) : (q) => q`), so a parameter that can't be read is skipped.
        next = nextArrow(code, typeStart, brackets.closeOf);
        certain = false;
      } else {
        continue;
      }
    }
    if (code.startsWith("=>", next)) {
      // An arrow's body can't be a bare void, so `(p: Player) => void` is a function type wherever it appears.
      const word = nextCodeIndex(code, next + 2);
      const after = nextCodeIndex(code, word + 4);
      const voidType =
        /^void(?![\w$])/.test(code.substring(word, word + 5)) && !/[^)\],;|&>}=]/.test(code[after] ?? ")");
      if (arrowHead && !voidType && !isFunctionType(code, open, brackets)) {
        addParameters(open, calleeRoot(code, open), true, certain);
      }
    } else if (code[next] === "{" && isMethodHead(code, open, brackets)) {
      // A method's parameters are always readable, so a statement misread as a method adds nothing.
      addParameters(open, undefined, true, false);
    }
  }
  for (const name of importWrites) {
    if (sites.get(name)?.some((site) => !site.fromImport)) addSite(name, { roots: [] });
  }

  const api = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, list] of sites) {
      if (api.has(name)) continue;
      const typeRootApi = (s: IBindingSite) => !typesUnreadable && s.typeRoot !== name && api.has(s.typeRoot ?? "");
      const isApi = (s: IBindingSite) => s.proven || s.roots.some((r) => r !== name && api.has(r)) || typeRootApi(s);
      const allApi = list.every((s) => isApi(s) || s.roots.includes(name) || s.typeRoot === name);
      if (allApi && list.some(isApi)) {
        api.add(name);
        changed = true;
      }
    }
  }

  return {
    isApiCall: (offset) => {
      const root = chainRoot(code, offset);
      return root !== undefined && api.has(root);
    },
    isApiClass: (namespace, name, exportName) =>
      namespace
        ? namespaces.has(namespace) && api.has(namespace) && name === exportName
        : exportNames.get(name) === exportName && api.has(name),
  };
}

interface IBrackets {
  /** For each queried offset, the innermost bracket enclosing it, if any. */
  enclosing: Map<number, number>;
  closeOf: Map<number, number>;
  openOf: Map<number, number>;
  /** For each opening bracket, the bracket enclosing it, if any. */
  parentOf: Map<number, number>;
}

/** In one pass over the code view, the innermost bracket enclosing each offset, and the matching brackets. */
function bracketContext(code: string, offsets: number[]): IBrackets {
  const queries = Array.from(new Set(offsets)).sort((a, b) => a - b);
  const enclosing = new Map<number, number>();
  const closeOf = new Map<number, number>();
  const openOf = new Map<number, number>();
  const parentOf = new Map<number, number>();
  const stack: number[] = [];
  let next = 0;
  for (let i = 0; i <= code.length; i++) {
    for (; next < queries.length && queries[next] <= i; next++) {
      if (stack.length) enclosing.set(queries[next], stack[stack.length - 1]);
    }
    if (i === code.length) break;
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") {
      if (stack.length) parentOf.set(i, stack[stack.length - 1]);
      stack.push(i);
    } else if (c === ")" || c === "]" || c === "}") {
      const open = stack.pop();
      if (open !== undefined) {
        closeOf.set(open, i);
        openOf.set(i, open);
      }
    }
  }
  return { enclosing, closeOf, openOf, parentOf };
}

/** The offset of the last character before offset that isn't whitespace (comments are blank in the code view). */
function previousCodeIndex(code: string, offset: number): number {
  let i = offset - 1;
  while (i >= 0 && /\s/.test(code[i])) i--;
  return i;
}

/** The offset of the first character at or after offset that isn't whitespace (comments are blanked in the view). */
function nextCodeIndex(code: string, offset: number): number {
  let i = offset;
  while (i < code.length && /\s/.test(code[i])) i++;
  return i;
}

const DECLARATION = /(?<![\w$])(?:const|let|var)$/;

/** Reserved and contextual keywords that can't end an expression a following "[" or "(" would index or call. */
const NOT_RECEIVERS = new RegExp(
  "^(?:" +
    "break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|function|" +
    "if|implements|import|in|instanceof|interface|let|new|of|package|private|protected|public|return|static|switch|" +
    "throw|try|typeof|var|void|while|with|yield|await|as|satisfies|keyof" +
    ")$"
);

/** The word (identifier or keyword) ending at offset i, or undefined. */
function wordEndingAt(code: string, i: number): string | undefined {
  return i >= 0 && /[\w$]/.test(code[i]) ? /[\w$]+$/.exec(code.substring(Math.max(0, i - 99), i + 1))![0] : undefined;
}

/**
 * Whether the code at i ends a receiver that a following "[" or "(" indexes or calls: a name that isn't a keyword,
 * "]", ".", or a ")" that doesn't close an if/while/for/with header. When unsure, a pattern is walked, which only
 * omits references.
 */
function endsReceiver(code: string, i: number, openOf: Map<number, number>): boolean {
  if (code[i] === "]" || code[i] === ".") return true;
  if (code[i] === ")") {
    const open = openOf.get(i);
    return open === undefined || !followsKeyword(code, open, /(?<![\w$])(?:if|while|for|with|await)$/);
  }
  const word = wordEndingAt(code, i);
  return word !== undefined && !NOT_RECEIVERS.test(word);
}

/** Keywords that start a statement or expression with "(", so they name a method only in a class or object literal. */
const KEYWORDS =
  "if|for|while|switch|catch|with|do|else|return|throw|typeof|void|await|yield|case|in|of|instanceof|new|function|super|import";
const NOT_METHOD_NAMES = new RegExp(`^(?:${KEYWORDS})$`);
const KEYWORD_NAME = new RegExp(String.raw`(?<![\w$.])(?:${KEYWORDS})(?![\w$])`, "g");
const MODIFIER = /^(?:async|static|get|set|public|private|protected|readonly|override|abstract|accessor|declare)$/;

/**
 * Whether the "(" at open follows a method name where a class member or object-literal method starts: after "{", ";",
 * "}", ",", "*", a line break, a modifier, or decorators (`grant(p) {`, `["grant"](p) {`, `"grant"(p) {`,
 * `#grant<T extends { id: string }>(p) {`, `grant?(p) {`, `default(p) {`, `@bound grant(p) {`).
 */
function isMethodHead(code: string, open: number, brackets: IBrackets, typeParametersAt?: number): boolean {
  const openOf = brackets.openOf;
  let end = previousCodeIndex(code, open);
  if (code[end] === ">") end = previousCodeIndex(code, typeParametersAt ?? angleOpen(code, end, openOf));
  if (end < 0) return false;
  if (code[end] === "?") end = previousCodeIndex(code, end);
  let start = -1;
  let keywordAt = -1;
  if (code[end] === "]") start = openOf.get(end) ?? -1;
  else if (code[end] === '"' || code[end] === "'") start = code.lastIndexOf(code[end], end - 1);
  else {
    // The whole numeric name (`0x10`, `1.5`) or name, including non-ASCII letters and escapes (`caféSave`).
    const tail = code.substring(Math.max(0, end - 199), end + 1);
    const word = (NUMBER_AT_END.exec(tail) ?? NAME_AT_END.exec(tail))?.[0];
    if (word) start = end + 1 - word.length - (code[end - word.length] === "#" ? 1 : 0);
    if (word && NOT_METHOD_NAMES.test(word)) keywordAt = end + 1 - word.length;
  }
  if (start < 0) return false;
  start = decoratorsStart(code, start, openOf);
  const before = previousCodeIndex(code, start);
  const boundary =
    before < 0 ||
    /[{};,*]/.test(code[before]) ||
    code.substring(before, start).includes("\n") ||
    MODIFIER.test(wordEndingAt(code, before) ?? "");
  if (keywordAt >= 0) {
    // A keyword such as new names a method only directly inside a class body or object literal.
    const enclosing = brackets.enclosing.get(keywordAt) ?? -1;
    return boundary && enclosing >= 0 && code[enclosing] === "{" && isMemberBrace(code, enclosing, brackets);
  }
  return boundary || wordEndingAt(code, before) === "function";
}

/**
 * Whether the "{" at open is a class body or object literal, rather than a block: it follows a class header, "=",
 * "(", ",", "[", "?", "|", "&", return, yield, throw, or export default, or the ":" of a ternary or of a property
 * whose own bracket isn't a block.
 */
function isMemberBrace(code: string, open: number, brackets: IBrackets, depth = 0): boolean {
  if (isDeclarationBody(code, open, brackets.openOf)) return true;
  const prev = previousCodeIndex(code, open);
  if (prev < 0) return false;
  // Not ">", so the body of "=> {" stays a block, and not "/", "+", or "-", which can end a regular expression
  // literal or x++ before a block on the next line. "." ends a spread (`...{ }`).
  if (/[=(,[?|&.]/.test(code[prev])) return true;
  const word = wordEndingAt(code, prev);
  // A line break after return, yield, or throw ends the statement, leaving a block.
  if (/^(?:return|yield|throw)$/.test(word ?? "") && !code.substring(prev, open).includes("\n")) return true;
  if (word === "default" && wordEndingAt(code, previousCodeIndex(code, prev + 1 - word.length)) === "export") {
    return true;
  }
  if (code[prev] !== ":" || depth > 4) return false;
  if (isTernaryColon(code, prev, brackets.openOf)) return true;
  const label = code.substring(Math.max(0, prev - 80), prev);
  if (/(?:^|[;{}\n])\s*(?:case(?![\w$])[^;{}\n]*|default\s*)$/.test(label)) return false;
  const parent = brackets.parentOf.get(open);
  if (parent === undefined) return false;
  return code[parent] !== "{" || isMemberBrace(code, parent, brackets, depth + 1);
}

/**
 * Whether the ":" at colon ends a ternary's true arm: its "?" comes before it in the same expression, pairing nested
 * ternaries (`a ? b ? c : d : e`). A "?" right before a ":" marks an optional name (`cb?: T`) instead.
 */
function isTernaryColon(code: string, colon: number, openOf: Map<number, number>): boolean {
  const optional = (at: number) => code[previousCodeIndex(code, at)] === "?";
  if (optional(colon)) return false;
  let colons = 1;
  for (let i = previousCodeIndex(code, colon); i >= 0 && i > colon - 1000; i--) {
    const c = code[i];
    if (c === ")" || c === "]" || c === "}") {
      const opener = openOf.get(i);
      if (opener === undefined) return false;
      i = opener;
    } else if (c === "?") {
      if (code[i - 1] === "?") i--;
      else if (code[i + 1] !== "." && code[i + 1] !== "?" && code[nextCodeIndex(code, i + 1)] !== ":") {
        if (--colons === 0) return true;
      }
    } else if (c === ":" && !optional(i)) colons++;
    else if (c === ";" || c === "," || c === "(" || c === "[" || c === "{") return false;
  }
  return false;
}

/**
 * Whether the "{" at open is a class or interface body: its header (names, extends and implements clauses, generic
 * arguments, and call arguments like `mixin({ priority: 1 })`) goes back to class or interface.
 */
function isDeclarationBody(code: string, open: number, openOf: Map<number, number>): boolean {
  let i = previousCodeIndex(code, open);
  for (let steps = 0; steps < 30 && i >= 0; steps++) {
    const c = code[i];
    if (c === ")" || c === "]") {
      const opener = openOf.get(i);
      if (opener === undefined) return false;
      i = previousCodeIndex(code, opener);
    } else if (c === ">" && code[i - 1] !== "=") {
      const opener = angleOpen(code, i, openOf);
      if (opener < 0) return false;
      i = previousCodeIndex(code, opener);
    } else if (/[\w$]/.test(c)) {
      const word = wordEndingAt(code, i)!;
      const start = i + 1 - word.length;
      if (word === "class" || word === "interface") return code[previousCodeIndex(code, start)] !== ".";
      i = previousCodeIndex(code, start);
    } else if (c === "." || c === ",") i = previousCodeIndex(code, i);
    else return false;
  }
  return false;
}

/**
 * The offset of the "<" matching the ">" at close, through brackets (`<T extends { id: string }>`): -1 when there's
 * none, or -2 when it isn't found within a bounded number of steps (a bracketed group is one step).
 */
function angleOpen(code: string, close: number, openOf: Map<number, number>): number {
  for (let i = close, depth = 0, steps = 0; i >= 0; i--, steps++) {
    if (steps > 2000) return -2;
    const c = code[i];
    if (c === ")" || c === "]" || c === "}") {
      const opener = openOf.get(i);
      if (opener === undefined) return -1;
      i = opener;
    } else if (c === ">" && code[i - 1] !== "=") depth++;
    else if (c === "<" && --depth === 0) return i;
    else if (c === ";" || c === "(" || c === "[" || c === "{") return -1;
  }
  return -1;
}

/** The start of the type that ends at end (`undefined`, `mc.Player`, `Map<K, V>`, `Player[]`, `(A | B)`), or -1. */
function armStart(code: string, end: number, openOf: Map<number, number>): number {
  for (let i = end, steps = 0; i >= 0 && steps < 20; steps++) {
    const c = code[i];
    let start: number;
    if (c === ")" || c === "]" || c === "}") start = openOf.get(i) ?? -1;
    else if (c === ">" && code[i - 1] !== "=") start = angleOpen(code, i, openOf);
    else if (/[\w$]/.test(c ?? "")) {
      start = i;
      while (start > 0 && /[\w$]/.test(code[start - 1])) start--;
    } else return -1;
    if (start < 0) return -1;
    const before = previousCodeIndex(code, start);
    if (code[before] === ".") i = previousCodeIndex(code, before);
    else if ((c === "]" || c === ">") && /[\w$)\]>]/.test(code[before] ?? "")) i = before;
    else return start;
  }
  return -1;
}

/** The start of any decorators right before start (`@bound`, `@dec(...)`, `@(expr)`), or start. */
function decoratorsStart(code: string, start: number, openOf: Map<number, number>): number {
  for (;;) {
    let i = previousCodeIndex(code, start);
    if (code[i] === ")") {
      const opener = openOf.get(i);
      if (opener === undefined) return start;
      i = previousCodeIndex(code, opener);
      if (code[i] === "@") {
        start = i;
        continue;
      }
      if (code[i] === ">") i = previousCodeIndex(code, angleOpen(code, i, openOf));
    }
    const name = /@[\w$]+(?:\s*\.\s*[\w$]+)*$/.exec(code.substring(Math.max(0, i - 199), i + 1));
    if (!name) return start;
    start = i + 1 - name[0].length;
  }
}

/**
 * Whether the "(...) =>" at open is a function type rather than an arrow function: it's in the annotation of a
 * parameter (`done: (p: Player) => void`) or a const/let/var name, or follows `type X =`.
 */
function isFunctionType(code: string, open: number, brackets: IBrackets): boolean {
  // Step out through grouping parentheses and union or intersection arms (`undefined | ((p: P) => boolean)`).
  for (let steps = 0; steps < 20; steps++) {
    const prev = previousCodeIndex(code, open);
    if (code[prev] === "(") open = prev;
    else if (code[prev] === "|" || code[prev] === "&") {
      const arm = armStart(code, previousCodeIndex(code, prev), brackets.openOf);
      if (arm < 0) return false;
      open = arm;
    } else break;
  }
  const prev = previousCodeIndex(code, open);
  const before = code.substring(Math.max(0, prev - 200), prev);
  if (code[prev] === "=") return /(?<![\w$])type\s+[\w$]+\s*(?:<[^<>]*>)?\s*$/.test(before);
  if (code[prev] !== ":" || isTernaryColon(code, prev, brackets.openOf)) return false;
  if (/(?<![\w$])(?:const|let|var)\s+[\w$]+\s*\??\s*$/.test(before)) return true;
  // Otherwise the ":" must follow a name or pattern that starts a parameter, directly inside a parameter list, or a
  // member, directly inside a class or interface body.
  let start = -1;
  let i = prev - 1;
  for (; i >= 0 && i > prev - 2000; i--) {
    const c = code[i];
    if (c === ")" || c === "]" || c === "}") {
      const opener = brackets.openOf.get(i);
      if (opener === undefined) return false;
      i = opener;
    } else if ((c === "," || c === ";" || c === "\n") && start < 0) start = i + 1;
    else if (c === "(" || c === "[" || c === "{") break;
  }
  if (i < 0) return false;
  const body = code[i] === "{" && isDeclarationBody(code, i, brackets.openOf);
  if (!body && (code[i] !== "(" || !isParameterList(code, i, brackets.closeOf))) return false;
  const param = code.substring(start < 0 ? i + 1 : start, prev);
  return /^\s*(?:(?:public|private|protected|readonly|override|static|declare)\s+)*(?:\.\.\.)?(?:#?[\w$]+|"[^"\n]*"|'[^'\n]*'|[{[][^]*[}\]])\s*\??\s*$/.test(
    param
  );
}

/** Whether the code just before offset (skipping whitespace) ends with a keyword in words. */
function followsKeyword(code: string, offset: number, words: RegExp): boolean {
  const prev = previousCodeIndex(code, offset);
  return words.test(code.substring(Math.max(0, prev - 9), prev + 1));
}

/**
 * What the assignment `name = ...` at offset is, from the innermost bracket enclosing it:
 * - "skip": not a binding of name, because it's the first declarator of const/let/var (which the declaration pass
 *   reads). A write to an imported name, such as the type in `p: Player = ...`, is deferred by the caller;
 * - "default": a default in a destructuring pattern ("[", or a "{" opening a pattern) or a parameter list (a "("
 *   followed by "=>", "{", or a return type), or any other write after ":" (`c ? a : t = x`, or an annotation with a
 *   local type). Its value isn't proven, which can only omit references;
 * - "statement": anything else, including a declarator in a list (`const dim = world.x, p = dim`), a call argument,
 *   a parenthesized expression, or a statement after a case label.
 */
function classifyAssignment(
  code: string,
  offset: number,
  enclosing: number,
  brackets: IBrackets
): "skip" | "default" | "statement" {
  if (followsKeyword(code, offset, DECLARATION)) return "skip";
  const inPattern = isInPattern(code, enclosing);
  const prev = previousCodeIndex(code, offset);
  if (code[prev] === ":") {
    if (inPattern) return "default";
    const label = code.substring(Math.max(0, prev - 80), prev);
    return /(?:^|[;{}\n])\s*(?:case(?![\w$])[^;{}\n]*|default\s*)$/.test(label) ? "statement" : "default";
  }
  if (inPattern) return "default";
  if (enclosing >= 0 && code[enclosing] === "(" && isParameterList(code, enclosing, brackets.closeOf)) {
    return "default";
  }
  return "statement";
}

/** Whether the bracket at enclosing is a destructuring pattern: "[", or a "{" opening a pattern. */
function isInPattern(code: string, enclosing: number): boolean {
  return enclosing >= 0 && (code[enclosing] === "[" || (code[enclosing] === "{" && isPatternBrace(code, enclosing)));
}

/**
 * The variables a destructuring assignment pattern writes, through nesting, defaults, renames, and rest elements;
 * property targets (`{ a: holder.t }`) write no variable.
 */
function patternTargets(pattern: string): string[] {
  let target = pattern.trim();
  while (target[0] === "(" && matchingClose(target, 0) === target.length - 1) target = target.slice(1, -1).trim();
  if (target[0] !== "[" && target[0] !== "{") return WHOLE_NAME.test(target) ? [decodeIdentifier(target)] : [];
  const names: string[] = [];
  for (const part of splitOutsideBrackets(target.slice(1, -1), ",")) {
    let element = part.trim().replace(/^\.\.\./, "");
    // In an object pattern, "key: target" names the target after the first ":" that comes before any default.
    const colon = topLevelIndex(element, ":");
    const equals = topLevelIndex(element, "=");
    if (target[0] === "{" && colon >= 0 && (equals < 0 || colon < equals)) element = element.substring(colon + 1);
    const defaultAt = topLevelIndex(element, "=");
    names.push(...patternTargets(defaultAt < 0 ? element : element.substring(0, defaultAt)));
  }
  return names;
}

/** The first index of ch in text outside brackets, or -1. */
function topLevelIndex(text: string, ch: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if ("([{".includes(text[i])) depth++;
    else if (")]}".includes(text[i])) depth--;
    else if (text[i] === ch && depth === 0) return i;
  }
  return -1;
}

/** text split at each ch outside brackets. */
function splitOutsideBrackets(text: string, ch: string): string[] {
  const parts: string[] = [];
  for (let at = topLevelIndex(text, ch); at >= 0; at = topLevelIndex(text, ch)) {
    parts.push(text.substring(0, at));
    text = text.substring(at + 1);
  }
  parts.push(text);
  return parts;
}

/**
 * Whether the "{" at open starts a destructuring pattern or object literal rather than a block: it follows const,
 * let, var, "(", ",", "[", "=", ":", or "..." (a rest element).
 */
function isPatternBrace(code: string, open: number): boolean {
  const prev = previousCodeIndex(code, open);
  return (prev >= 0 && /[(,[=:.]/.test(code[prev])) || followsKeyword(code, open, DECLARATION);
}

/** Whether the "(" at open starts a parameter list: its ")" is followed by "=>", "{", or ":", and no if/for/while. */
function isParameterList(code: string, open: number, closeOf: Map<number, number>): boolean {
  const close = closeOf.get(open);
  if (close === undefined) return true;
  if (followsKeyword(code, open, /(?<![\w$])(?:if|for|while|switch|with|catch)$/)) return false;
  let next = close + 1;
  while (next < code.length && /\s/.test(code[next])) next++;
  return /^(?:=>|\{|:)/.test(code.substring(next, next + 2));
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

/**
 * The root identifier of a type annotation that's a plain type name (`Player`, `Player[]`, `mc.Player`,
 * `Player | undefined`). A union with another arm, an intersection, or a conditional or generic type has none.
 */
function typeRoot(annotation: string | undefined): string | undefined {
  if (!annotation) return undefined;
  const arms = splitOutsideBrackets(annotation, "|")
    .map((arm) => arm.trim())
    .filter((arm) => arm && !/^(?:undefined|null|void)$/.test(arm));
  if (arms.length !== 1) return undefined;
  const root = new RegExp(String.raw`^(${ID})(?:\s*\.\s*${ID})*(?:\s*\[\s*\])*$`).exec(arms[0])?.[1];
  // The polymorphic `this` type is whatever class encloses it, never a binding.
  return root === "this" ? undefined : root;
}

/**
 * The offset just past the type that starts at or after i (a return type): names with generic arguments, bracketed
 * types, function types, literals, unions, intersections, and `x is T` predicates. -1 when it isn't one.
 */
function skipType(code: string, i: number, closeOf: Map<number, number>): number {
  for (let parts = 0; parts < 50 && i >= 0; parts++) {
    i = nextCodeIndex(code, i);
    const prefix = /^(?:typeof|keyof|readonly|unique|infer|asserts|new)\s+/.exec(code.substring(i, i + 12));
    if (prefix) i = nextCodeIndex(code, i + prefix[0].length);
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") {
      i = (closeOf.get(i) ?? -2) + 1;
      if (i < 0) return -1;
      const arrow = nextCodeIndex(code, i);
      if (c === "(" && code.startsWith("=>", arrow)) {
        i = arrow + 2;
        continue;
      }
    } else if (c === '"' || c === "'" || c === "`") {
      i = code.indexOf(c, i + 1) + 1;
      if (i <= 0) return -1;
    } else {
      const name = new RegExp(String.raw`^(?:${ID}|\d+)(?:\s*\.\s*${ID})*`).exec(code.substring(i, i + 200));
      if (!name) return -1;
      i += name[0].length;
      const angle = nextCodeIndex(code, i);
      if (code[angle] === "<") i = skipAngles(code, angle, closeOf);
    }
    for (let n = nextCodeIndex(code, i); i >= 0 && code[n] === "["; n = nextCodeIndex(code, i)) {
      i = (closeOf.get(n) ?? -2) + 1;
    }
    if (i < 0) return -1;
    const n = nextCodeIndex(code, i);
    if (code[n] === "|" || code[n] === "&") i = n + 1;
    else if (/^is(?![\w$])/.test(code.substring(n, n + 3))) i = n + 2;
    else return i;
  }
  return -1;
}

/**
 * The offset of the "," that ends the declarator containing i, or of what ends its statement (";", a closing bracket,
 * a line break that doesn't continue it, or the end), skipping brackets, string and template literals, and generic
 * calls (`new Map<K, V>()`). With equals, an "=" (not "==" or "=>") ends it too.
 */
function declaratorEnd(
  code: string,
  i: number,
  brackets: IBrackets,
  literalEnds: Map<number, number>,
  equals: boolean
): number {
  for (; i < code.length; i++) {
    const c = code[i];
    const literalEnd = literalEnds.get(i);
    if (literalEnd !== undefined) i = literalEnd;
    else if (c === "(" || c === "[" || c === "{") {
      const close = brackets.closeOf.get(i);
      if (close === undefined) return code.length;
      i = close;
    } else if (c === "<" && /[\w$]/.test(code[i - 1] ?? "")) {
      const after = skipAngles(code, i, brackets.closeOf);
      if (after > 0 && code[nextCodeIndex(code, after)] === "(" && isTypeArguments(code, i, after, brackets.closeOf)) {
        i = after - 1;
      }
    } else if (c === "," || c === ";" || c === ")" || c === "]" || c === "}") return i;
    else if (equals && c === "=" && !/[=>]/.test(code[i + 1] ?? "") && !/[=!<>]/.test(code[i - 1] ?? "")) return i;
    // A declaration can't start inside an expression, so another const, let, or var ends this one. This also keeps
    // a misread line continuation from scanning on through later statements.
    else if (/[clv]/.test(c) && startsDeclaration(code, i)) return i;
    else if (c === "\n") {
      const next = nextCodeIndex(code, i);
      const prev = previousCodeIndex(code, i);
      // The line goes on after an operator or an operator keyword that needs an operand (not a member name such as
      // Array.of), but not after a postfix x++ or x--.
      const before = previousCodeIndex(code, prev - 1);
      const postfix =
        (code[prev] === "+" || code[prev] === "-") &&
        code[prev - 1] === code[prev] &&
        isOperandWord(code, before, brackets.openOf);
      // An operator keyword at a line end continues it, unless it's a member name (Array.of). Reading too far only
      // adds unproven names, and the next declaration keyword stops the scan.
      const word = wordEndingAt(code, prev);
      const keyword =
        word !== undefined &&
        code[previousCodeIndex(code, prev + 1 - word.length)] !== "." &&
        OPERATOR_KEYWORD.test(word);
      const continues =
        (!postfix && /[,=([{?:|&+\-*/%<>!~^.]/.test(code[prev] ?? "")) ||
        keyword ||
        /^(?:[,?|&*/%<>=^.`[(]|!=|\+(?!\+)|-(?!-)|(?:instanceof|in|of|as|satisfies)(?![\w$]))/.test(
          code.substring(next, next + 11)
        );
      if (!continues) return i;
      i = next - 1;
    }
  }
  return code.length;
}

const OPERATOR_KEYWORD = /^(?:instanceof|in|of|as|satisfies|typeof|void|delete|await|new|yield|keyof)$/;

/** Whether a const, let, or var declaration keyword starts at i (not a member name or `as const`). */
function startsDeclaration(code: string, i: number): boolean {
  if (!/^(?:const|let|var)(?![\w$])/.test(code.substring(i, i + 6)) || !isIdentifierStart(code, i)) return false;
  // Only where a statement can start: not in `as const`, a member, or a `<const T>` type parameter.
  const prev = previousCodeIndex(code, i);
  if (prev < 0 || /[;{}):]/.test(code[prev])) return true;
  const word = wordEndingAt(code, prev);
  if (word === "as" || word === "satisfies") return false;
  if (word !== undefined && /^(?:export|declare|else|do)$/.test(word)) return true;
  return !/[.<,]/.test(code[prev]) && code.substring(prev, i).includes("\n");
}

/**
 * Whether the code at i ends an operand: ")", "]", a literal, a name (including a non-ASCII one), or a member named
 * like a keyword (`stats.new`), but not a reserved word such as return.
 */
function isOperandWord(code: string, i: number, openOf?: Map<number, number>): boolean {
  if (/[)\]"'`]/.test(code[i] ?? "")) return true;
  // An object literal's closing brace (its "{" follows an operator other than ">", "(", ",", "[", ":", or a spread)
  // ends an operand, as does a \u{...} escape's; a block's doesn't.
  if (code[i] === "}") {
    if (endsUnicodeEscape(code, i)) return true;
    const open = openOf?.get(i);
    if (open === undefined) return false;
    return /[(,[=:?|&!~+\-*/%<.]/.test(code[previousCodeIndex(code, open)] ?? "") || isPatternBrace(code, open);
  }
  const word = wordEndingAt(code, i);
  if (word === undefined) return /[\p{ID_Continue}\uD800-\uDFFF]/u.test(code[i] ?? "");
  if (/[\p{ID_Continue}\uD800-\uDFFF]/u.test(code[i - word.length] ?? "")) return true;
  return !NOT_RECEIVERS.test(word) || code[previousCodeIndex(code, i + 1 - word.length)] === ".";
}

/** Whether "<...>" from open to end (exclusive) can be type arguments: no "=" (other than "=>"), ":", ";", or "!". */
function isTypeArguments(code: string, open: number, end: number, closeOf: Map<number, number>): boolean {
  for (let i = open + 1; i < end - 1; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") i = closeOf.get(i) ?? end;
    else if ((c === "=" && code[i + 1] !== ">") || c === ":" || c === ";" || c === "!") return false;
  }
  return true;
}

/**
 * The offset of the first "=>" at or after i outside brackets, within 1000 characters and before the statement or
 * bracket ends, or a line ends without the next one continuing the type ("|", "&", "=>"); or -1.
 */
function nextArrow(code: string, i: number, closeOf: Map<number, number>): number {
  for (const limit = i + 1000; i < code.length && i < limit; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") {
      const close = closeOf.get(i);
      if (close === undefined) return -1;
      i = close;
    } else if (c === "=" && code[i + 1] === ">") return i;
    else if (/[;,)\]}]/.test(c)) return -1;
    else if (c === "\n") {
      const line = nextCodeIndex(code, i);
      if (!/^(?:[|&]|=>)/.test(code.substring(line, line + 2))) return -1;
      i = line - 1;
    }
  }
  return -1;
}

/** The offset just past the generic arguments whose "<" is at open, or -1. */
function skipAngles(code: string, open: number, closeOf: Map<number, number>): number {
  let depth = 0;
  for (let i = open; i < code.length && i < open + 1000; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") {
      const close = closeOf.get(i);
      if (close === undefined) return -1;
      i = close;
    } else if (c === "<") depth++;
    else if (c === ">" && code[i - 1] !== "=" && --depth === 0) return i + 1;
    else if (c === ";" || c === ")" || c === "]" || c === "}") return -1;
  }
  return -1;
}

/**
 * The root identifier of the member/call chain that is the whole expression starting at from (after await/new),
 * such as world in world.getPlayers()[0]. Undefined when the chain calls a method that doesn't preserve provenance,
 * or when the expression goes on past the chain (`world.x ? a : b`, `world.x ?? local`), since its value may not be
 * the chain's.
 */
function readRoot(code: string, from: number): string | undefined {
  const lead = new RegExp(String.raw`^\s*(?:(?:await|new)\s+)*${ID}`).exec(code.substring(from, from + 200));
  if (!lead) return undefined;
  let i = from + lead[0].length;
  for (;;) {
    let j = i;
    while (j < code.length && /\s/.test(code[j])) j++;
    const member = new RegExp(String.raw`^(?:\??\.\s*${ID}|\?\.(?=\s*[[(])|!(?!=))`).exec(code.substring(j, j + 100));
    if (member) i = j + member[0].length;
    else if (code[j] === "(" || code[j] === "[") {
      const close = matchingClose(code, j);
      if (close < 0) break;
      i = close + 1;
    } else break;
  }
  // The chain must end the expression, after any type assertions with simple types (`as Player | undefined`): a closing
  // bracket or separator, or a new line before something that can't continue it. A line that starts with ++ or --
  // is a new statement; other operators, including != and a single + or -, continue the expression.
  const simpleType = String.raw`${ID}(?:\s*\.\s*${ID})*(?:\s*<[^<>;(){}=]*>)?(?:\s*\[\s*\])*`;
  const assertion = new RegExp(
    String.raw`^\s*(?:as|satisfies)\s+(?:const(?![\w$])|${simpleType}(?:\s*[|&]\s*${simpleType})*)`
  );
  let end = i;
  for (let m; (m = assertion.exec(code.substring(end, end + 200))); ) end += m[0].length;
  let k = end;
  while (k < code.length && /\s/.test(code[k])) k++;
  const rest = code.substring(k, k + 20);
  const ends =
    k >= code.length ||
    /^[;,)\]}]/.test(rest) ||
    (/\n/.test(code.substring(end, k)) &&
      !/^(?:[?|&*/%<>=^.`[(]|!=|\+(?!\+)|-(?!-)|(?:instanceof|in|as|satisfies)(?![\w$]))/.test(rest));
  return ends ? chainRoot(code, i) : undefined;
}

/** Root of the callee when the function starting at start is the first argument of a call. */
function calleeRoot(code: string, start: number): string | undefined {
  if (start < 0) return undefined;
  const before = /\(\s*(?:async\s+)?$/.exec(code.substring(Math.max(0, start - 50), start));
  return before ? chainRoot(code, start - before[0].length, true) : undefined;
}

/**
 * The root identifier of the member/call chain that ends just before end, for example world in
 * `world.getDimension("overworld").spawnEntity`. Undefined when the chain starts with anything else or
 * calls a method that isn't a preserving call. With callee set, the chain ends at the called method
 * itself, which must be one of ELEMENT_CALLBACKS.
 */
function chainRoot(code: string, end: number, callee = false): string | undefined {
  let i = end;
  let last = callee;
  let called = false;
  for (;;) {
    while (i > 0 && /\s/.test(code[i - 1])) i--;
    if (code[i - 1] === "!") i--;
    const ch = code[i - 1];
    if (ch === ")" || ch === "]") {
      // A call whose callee is computed (`x["map"]()`) or another call's result can't be checked against the
      // methods that keep provenance.
      if (called) return undefined;
      const open = matchingOpen(code, i - 1);
      if (open < 0) return undefined;
      // Optional element access or call: a?.[0], f?.().
      i = code[open - 1] === "." && code[open - 2] === "?" ? open - 2 : open;
      called = ch === ")";
      last = false;
      continue;
    }
    const word = /[\w$]+$/.exec(code.substring(Math.max(0, i - 100), i));
    if (!word || /^\d/.test(word[0])) return undefined;
    // Only a whole identifier is a root: `本地player`, `𠮷player`, or `\u{5409}player` isn't `player`.
    if (!isIdentifierStart(code, i - word[0].length)) return undefined;
    let j = i - word[0].length;
    while (j > 0 && /\s/.test(code[j - 1])) j--;
    // `this` is never a root: a `this: Player` annotation types only its own function, but bindings are file-wide.
    if (code[j - 1] !== ".") return last || word[0] === "this" ? undefined : word[0];
    if (last ? !ELEMENT_CALLBACKS.has(word[0]) : called && !isPreservingCall(word[0])) return undefined;
    last = false;
    called = false;
    i = code[j - 2] === "?" ? j - 2 : j - 1;
  }
}

function matchingClose(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (--depth === 0) return ch === (code[open] === "(" ? ")" : "]") ? i : -1;
    }
  }
  return -1;
}

function matchingOpen(code: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const ch = code[i];
    if (ch === ")" || ch === "]" || ch === "}") depth++;
    else if (ch === "(" || ch === "[" || ch === "{") {
      if (--depth === 0) return ch === (code[close] === ")" ? "(" : "[") ? i : -1;
    }
  }
  return -1;
}

const NAME_AT_END = new RegExp(String.raw`(?:${NAME})$`, "u");
const NUMBER_AT_END =
  /(?<![\p{ID_Continue}$\\.])(?:0[xob][\da-f_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[+-]?\d[\d_]*)?)n?$/iu;
const NAMESPACE_SEGMENT = new RegExp(String.raw`\s*\.\s*(${NAME})`, "uy");
const TYPE_PARAMETER = new RegExp(String.raw`^\s*(?:(?:const|in|out)\s+)*(${NAME})`, "u");

/**
 * The names the type-parameter list opening at lt declares (`<T extends Map<K, V> = U, const K>`), stepping over
 * bracketed groups and literals. Undefined when the list doesn't close within a bounded number of steps.
 */
function typeParameterNames(
  code: string,
  lt: number,
  closeOf: Map<number, number>,
  literalEnds: Map<number, number>
): string[] | undefined {
  const names: string[] = [];
  let start = lt + 1;
  for (let i = lt + 1, depth = 0, steps = 0; i < code.length && steps < 2000; i++, steps++) {
    const skip = closeOf.get(i) ?? literalEnds.get(i);
    if (skip !== undefined) {
      i = skip;
      continue;
    }
    const ch = code[i];
    if (")]};".includes(ch)) return undefined;
    if (ch === "<") depth++;
    else if (ch === ">" && code[i - 1] !== "=") depth--;
    if (depth < 0 || (depth === 0 && ch === ",")) {
      const name = TYPE_PARAMETER.exec(code.substring(start, i))?.[1];
      if (name) names.push(decodeIdentifier(name));
      if (depth < 0) return names;
      start = i + 1;
    }
  }
  return undefined;
}

/** The index of the ">" closing the "<" at the start of text, or text.length - 1. */
function angleEnd(text: string): number {
  for (let i = 0, depth = 0; i < text.length; i++) {
    if (text[i] === "<") depth++;
    else if (text[i] === ">" && text[i - 1] !== "=" && --depth === 0) return i;
  }
  return text.length - 1;
}

/**
 * A parameter list split into each parameter's pattern and type annotation. A comma inside brackets, a type's generic
 * arguments (`Map<string, Player>`), or a default (`n = f(a, b)`, `done = () => {}`) doesn't split it.
 */
function splitParameters(params: string): { pattern: string; annotation?: string; hasDefault: boolean }[] {
  const result: { pattern: string; annotation?: string; hasDefault: boolean }[] = [];
  let depth = 0;
  let angles = 0;
  let start = 0;
  let typeAt = -1;
  let defaultAt = -1;
  const finish = (end: number) => {
    let text = params.substring(start, typeAt >= 0 ? typeAt : defaultAt >= 0 ? defaultAt : end).trim();
    // Decorators, with balanced arguments (`@inject(token()) p`).
    for (let d; (d = /^@[\w$.]*\s*/.exec(text)); ) {
      text = text.substring(d[0].length);
      if (text[0] === "<") text = text.substring(angleEnd(text) + 1).trim();
      if (text[0] === "(") text = text.substring(matchingClose(text, 0) + 1).trim();
    }
    const pattern = text
      .replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, "")
      .replace(/^\.\.\./, "")
      .replace(/\?$/, "")
      .trim();
    const annotation = typeAt >= 0 ? params.substring(typeAt + 1, defaultAt >= 0 ? defaultAt : end) : undefined;
    if (pattern) result.push({ pattern, annotation, hasDefault: defaultAt >= 0 });
  };
  for (let i = 0; i < params.length; i++) {
    const ch = params[i];
    const inType = typeAt >= 0 && defaultAt < 0;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (depth > 0) continue;
    else if (inType && ch === "<") angles++;
    else if (inType && ch === ">" && params[i - 1] !== "=") angles = Math.max(0, angles - 1);
    else if (angles > 0) continue;
    else if (ch === ":" && typeAt < 0 && defaultAt < 0) typeAt = i;
    else if (ch === "=" && defaultAt < 0 && !/[=>]/.test(params[i + 1] ?? "")) defaultAt = i;
    else if (ch === ",") {
      finish(i);
      start = i + 1;
      typeAt = defaultAt = -1;
      angles = 0;
    }
  }
  finish(params.length);
  return result;
}
