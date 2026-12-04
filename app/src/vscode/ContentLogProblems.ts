// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Turns content log entries into problems on pack files, for the Minecraft Debugger integration
 * (MinecraftDebuggerIntegration.ts). Reading and parsing content log files, and parsing entry headers, is
 * left to app/src/local/ContentLog.ts, the reader the CLI and server use; this module only finds the pack
 * file an entry is about and where in it.
 *
 * Entries name files in two shapes, and anything else is ignored:
 *   [Json][error]-my_bp | entities/pig.json | minecraft:entity | components | message
 *   [Scripting][error]-Error: boom\n    at tick (scripts/main.js:12)
 *
 * The Minecraft Debugger prints entries without the leading timestamp, and prints script errors without a
 * header at all; it rewrites script frames to the source-mapped file first, as `(./src/main.ts:5)
 * (scripts/main.js:12)`. DebuggerOutputReader handles that stream.
 *
 * This module doesn't import "vscode", so it can be unit tested.
 */

import { constants as fsConstants, promises as fsPromises } from "fs";
import { Node as JsonNode, ParseError, parseTree } from "jsonc-parser";
import {
  ContentLogLineSplitter,
  IContentLogEntry,
  IContentLogFileInfo,
  IContentLogFileSystem,
  listContentLogFiles,
  MAX_CONTENT_LOG_TEXT_LENGTH,
  nodeContentLogFileSystem,
  parseContentLogEntryStart,
  parseContentLogText,
} from "../local/ContentLog";

export interface IContentLogProblem {
  level: "error" | "warning";
  /** Area the engine reported, such as "Json" or "Scripting", when there is one. */
  category?: string;
  /** Pack name or folder the engine reported, when there is one. */
  pack?: string;
  /** The file as the entry names it, using "/" separators: pack-relative, workspace-relative, or absolute. */
  file: string;
  /**
   * Whether `file` is relative to the workspace rather than to a pack. The Debugger rewrites a script frame
   * to its source-mapped file as "(./<path>:<line>) (<generated file>:<line>)", with the workspace folder's
   * name first in a multi-root workspace. Only that shape counts; a lone "./" frame stays pack-relative.
   */
  workspaceRelative?: boolean;
  /** JSON keys between the file and the message, such as ["minecraft:entity", "components"]. */
  jsonPath: string[];
  /** 1-based line, when the entry names one (script frames). */
  line?: number;
  message: string;
}

/** Longest segment taken for a file path. */
const MAX_PATH_LENGTH = 1024;
/** Characters no file path has: control characters, and the ones Windows doesn't allow in names. */
const NOT_PATH_CHARACTERS = /[\u0000-\u001f<>"|?*]/;
const PACK_FILE_ENDING = /[^\s/\\]\.(json|mcfunction|lang|js|material|fragment|vertex|png|tga)$/i;

/**
 * Whether a segment of an entry is a pack file path. It's checked by what a path can't contain and how it
 * ends, not by a list of allowed characters, so folder names in any language work. Simple patterns only: one
 * with overlapping repeats backtracks for seconds on a long line, and the Debugger's output is read in the
 * extension host's event loop.
 */
function isFilePath(segment: string): boolean {
  return segment.length <= MAX_PATH_LENGTH && !NOT_PATH_CHARACTERS.test(segment) && PACK_FILE_ENDING.test(segment);
}

/** The end of a script frame: `.js:12)` or `.ts:12:3)`. The frame starts at the matching "(". */
const SCRIPT_FRAME_END = /\.(?:js|ts|mjs|cjs):(\d+)(?::\d+)?\)/g;

/** Most frame ends looked at in one entry, so a line full of them can't take long. */
const MAX_FRAME_ATTEMPTS = 20;

interface IScriptFrame {
  path: string;
  line: number;
  /** Index of the frame's opening "(". */
  start: number;
  /** Index just past the frame's closing ")". */
  end: number;
}

/**
 * The first script frame in parentheses, as QuickJS and the Debugger print them: `(scripts/main.js:12)`, or
 * `(./My (Work)/src/main.ts:5)` after the Debugger's source-map rewrite, whose workspace folder name can
 * contain any characters. The path runs back from the line number to the "(" that matches the frame's ")".
 */
function findScriptFrame(message: string): IScriptFrame | undefined {
  SCRIPT_FRAME_END.lastIndex = 0;

  for (let attempt = 0; attempt < MAX_FRAME_ATTEMPTS; attempt++) {
    const match = SCRIPT_FRAME_END.exec(message);

    if (!match) {
      return undefined;
    }

    const close = match.index + match[0].length - 1;
    let depth = 0;

    for (let i = close; i >= 0 && close - i <= MAX_PATH_LENGTH; i--) {
      const c = message[i];

      if (c === "\n") {
        break;
      }

      if (c === ")") {
        depth++;
      } else if (c === "(" && --depth === 0) {
        const path = message.slice(i + 1, match.index + match[0].indexOf(":"));

        if (path.trim().length > 0 && !NOT_PATH_CHARACTERS.test(path)) {
          return { path, line: parseInt(match[1], 10), start: i, end: close + 1 };
        }

        break;
      }
    }
  }

  return undefined;
}

/** The end of a syntax error's location: `.js:13`, or `.js:13:5`. */
const LOCATION_END = /\.(?:js|ts|mjs|cjs):(\d+)(?::\d+)?/g;

/** Whether a bare location ends where the engine ends one: at a line break, the wrapper's "]", or the end. */
function endsLocation(message: string, index: number): boolean {
  const c = message[index];

  return c === undefined || c === "\n" || c === "\r" || c === "]";
}

/** A syntax error's message: at the start of the entry, or in the engine's "ran with error: [...]" wrapper. */
const SYNTAX_ERROR_MESSAGE = /(?:^|\[)SyntaxError: /;

/** Whether the "at " at `index` is indented like an engine location: after a line break, or two or more spaces. */
function isIndentedAt(message: string, index: number): boolean {
  let spaces = 0;

  for (let i = index - 1; i >= 0; i--) {
    const c = message[i];

    if (c === "\n") {
      return true;
    }

    if (c !== " " && c !== "\t") {
      break;
    }

    spaces++;
  }

  return spaces >= 2;
}

/**
 * Where a script failed to compile. QuickJS reports a syntax error's location without parentheses, indented
 * after its message: `SyntaxError: unexpected token ...    at Game/Init.js:13`, or on the next line. This is
 * only looked for in Scripting errors and warnings whose message is a `SyntaxError:` (alone, or in the
 * engine's wrapper), and only the first indented "at " counts, so prose like "retrying at a.js:3", a path
 * like "Battle at Dawn/Init.js", or a later call frame isn't taken for a location. Paths can contain spaces. Scanned by hand rather than
 * with a pattern like /[ \t]{2,}at /, which backtracks on long runs of spaces.
 */
function findSyntaxErrorLocation(entry: IContentLogEntry): { path: string; line: number; index: number } | undefined {
  const message = entry.message;
  const syntaxError = SYNTAX_ERROR_MESSAGE.exec(message);

  if ((entry.category ?? "").toLowerCase() !== "scripting" || !syntaxError) {
    return undefined;
  }

  // QuickJS writes the location as the first backtrace line, so only the first indented "at " is looked at.
  // A call frame there ("at load (scripts/main.js:2)", or "at <input>:1" from JSON.parse) isn't a location,
  // and the frame scan handles the entry instead.
  let at = message.indexOf("at ", syntaxError.index);

  while (at >= 0 && !isIndentedAt(message, at)) {
    at = message.indexOf("at ", at + 1);
  }

  if (at < 0) {
    return undefined;
  }

  LOCATION_END.lastIndex = at + 3;
  const match = LOCATION_END.exec(message);

  if (!match) {
    return undefined;
  }

  const path = message.slice(at + 3, match.index + match[0].indexOf(":"));

  if (
    endsLocation(message, match.index + match[0].length) &&
    path.length <= MAX_PATH_LENGTH &&
    path.trim().length > 0 &&
    !path.includes("\n") &&
    !NOT_PATH_CHARACTERS.test(path)
  ) {
    return { path, line: parseInt(match[1], 10), index: at };
  }

  return undefined;
}

/** "/" separators, with "." segments and repeated separators removed (a leading "/", "//" or drive is kept). */
function normalizeFile(file: string): string {
  const slashed = file.trim().replace(/\\/g, "/");
  const root = /^(\/\/(?=[^/])|[A-Za-z]:\/|\/)/.exec(slashed)?.[0] ?? "";
  const parts = slashed
    .slice(root.length)
    .split("/")
    .filter((p) => p.length > 0 && p !== ".");

  return root + parts.join("/");
}

/**
 * Whether a "./" frame is the Debugger's source-map rewrite: followed right away by the generated JavaScript
 * frame it came from, " (<generated>.js:N)", found with the same scanner so either path can have parentheses.
 */
function isSourceMappedFrame(message: string, frame: IScriptFrame): boolean {
  if (!/^\.[\\/]/.test(frame.path)) {
    return false;
  }

  const after = message.slice(frame.end, frame.end + MAX_PATH_LENGTH + 32);
  const generated = after.startsWith(" (") ? findScriptFrame(after) : undefined;

  return generated !== undefined && generated.start === 1 && /\.(?:js|mjs|cjs)$/i.test(generated.path);
}

/**
 * The pack file an error or warning entry is about, or undefined when it names none. A pipe-delimited entry
 * names the file in its first line, and its message is the last part of that line plus any lines after it
 * (an explanation, such as the values that would be valid). When the first line ends in a separator, all of
 * its parts after the file are JSON path and the message is on the lines after it.
 */
export function locateContentLogEntry(entry: IContentLogEntry): IContentLogProblem | undefined {
  if (entry.level !== "error" && entry.level !== "warning") {
    return undefined;
  }

  const lines = entry.message.split("\n");
  const firstLine = lines[0].trim();
  const rest = lines.slice(1).join("\n").trim();
  const category = entry.category || undefined;
  const endsInSeparator = firstLine.endsWith(" |") || firstLine === "|";
  // Drop only the final "|"; trimming each part after splitting handles the spaces, including an empty last part.
  const head = endsInSeparator ? firstLine.slice(0, -1) : firstLine;
  // A literal separator: splitting on a pattern like /\s+\|\s+/ backtracks on long runs of spaces.
  const segments = head.split(" | ").map((s) => s.trim());
  const contextEnd = endsInSeparator ? segments.length : segments.length - 1;
  const fileIndex = segments.findIndex((s, i) => i < contextEnd && isFilePath(s));

  if (fileIndex >= 0) {
    const lead = endsInSeparator ? "" : segments[segments.length - 1];

    return {
      level: entry.level,
      category,
      pack: fileIndex > 0 ? segments[fileIndex - 1] : undefined,
      file: normalizeFile(segments[fileIndex]),
      jsonPath: segments.slice(fileIndex + 1, contextEnd).filter((s) => s.length > 0),
      message: [lead, rest].filter((s) => s.length > 0).join("\n") || firstLine,
    };
  }

  const frame = findScriptFrame(entry.message);
  // QuickJS writes a syntax error's own location before the frames of whatever was running, so the earlier
  // one is where the error is.
  const syntaxError = findSyntaxErrorLocation(entry);

  if (frame && !(syntaxError && syntaxError.index < frame.start)) {
    return {
      level: entry.level,
      category,
      file: normalizeFile(frame.path),
      ...(isSourceMappedFrame(entry.message, frame) ? { workspaceRelative: true } : {}),
      jsonPath: [],
      line: frame.line,
      message: firstLine,
    };
  }

  if (syntaxError) {
    return {
      level: entry.level,
      category,
      file: normalizeFile(syntaxError.path),
      jsonPath: [],
      line: syntaxError.line,
      message: firstLine,
    };
  }

  return undefined;
}

/**
 * The latest content log file across `folders`: the newest file (in the order ContentLog.ts gives, by the
 * session its name records) of the folder written to most recently. Folders are compared by their most
 * recently modified file, because Minecraft can still write to an older file after starting a new one.
 */
export function findNewestContentLog(
  folders: string[],
  fileSystem: IContentLogFileSystem = nodeContentLogFileSystem
): IContentLogFileInfo | undefined {
  let newest: { file: IContentLogFileInfo; lastWrite: number } | undefined;

  for (const folder of folders) {
    const files = listContentLogFiles(fileSystem, folder);

    if (files.length === 0) {
      continue;
    }

    const lastWrite = Math.max(...files.map((f) => f.mtimeMs));

    if (!newest || lastWrite > newest.lastWrite) {
      newest = { file: files[files.length - 1], lastWrite };
    }
  }

  return newest?.file;
}

/** Most of a content log file read for Problems; a longer file is read from this far before its end. */
export const MAX_CONTENT_LOG_PROBLEM_BYTES = 4 * 1024 * 1024;

/**
 * The problems in a content log file, reading at most `maxBytes` from its end. When reading starts partway
 * in, the byte before the start says whether the first line is whole; a cut-off first line is dropped.
 * Continuation lines before the first whole entry have no level, so they're ignored.
 */
export function readContentLogProblems(
  file: IContentLogFileInfo,
  fileSystem: IContentLogFileSystem = nodeContentLogFileSystem,
  maxBytes = MAX_CONTENT_LOG_PROBLEM_BYTES
): IContentLogProblem[] {
  const start = Math.max(0, file.size - maxBytes);
  const readFrom = start > 0 ? start - 1 : 0;
  let bytes = Buffer.from(fileSystem.read(file.filePath, readFrom, file.size - readFrom));

  if (start > 0) {
    const startsLine = bytes[0] === 0x0a;
    bytes = bytes.subarray(1);

    if (!startsLine) {
      const newline = bytes.indexOf(0x0a);
      bytes = newline < 0 ? Buffer.alloc(0) : bytes.subarray(newline + 1);
    }
  }

  return parseContentLogText(bytes.toString("utf8"))
    .map(locateContentLogEntry)
    .filter((problem): problem is IContentLogProblem => problem !== undefined);
}

export type ContentLogPathKind =
  | { kind: "relative"; path: string }
  | { kind: "absolute"; path: string }
  | { kind: "rejected" };

/**
 * How to find the file a problem names: an absolute path as is, or a pack- or workspace-relative path
 * (with "/" separators) to search the workspace for. A relative path that leaves its folder ("..") is
 * rejected.
 */
export function classifyContentLogPath(file: string): ContentLogPathKind {
  const normalized = normalizeFile(file);

  if (/^([A-Za-z]:)?\//.test(normalized)) {
    return { kind: "absolute", path: normalized };
  }

  const parts = normalized.split("/");

  if (normalized.length === 0 || parts.some((p) => p === "..")) {
    return { kind: "rejected" };
  }

  return { kind: "relative", path: normalized };
}

/**
 * The 0-based line of the deepest property a content log JSON path leads to, or 0 when none is found. Each
 * key is looked for among the properties of the value found for the one before it, and only if it isn't
 * there, deeper down when exactly one property has that name, because the engine's path can skip levels. In
 * an array, a number selects an element. Only property names match, not values or comments. Pass `root` when
 * the text has already been parsed.
 */
export function findJsonPathLine(
  text: string,
  jsonPath: string[],
  root: JsonNode | undefined = parseTree(text),
  starts?: number[]
): number {
  let current: JsonNode | undefined = root;
  let found: JsonNode | undefined;

  for (const segment of jsonPath) {
    const key = segment.replace(/^"|"$/g, "");

    if (!current || !key) {
      continue;
    }

    // A number is an array index only in an array; in an object it's a property name, like an animation's
    // keyframe times ("0", "2.5").
    if (current.type === "array" && /^\d+$/.test(key)) {
      const element: JsonNode | undefined = current.children?.[Number(key)];

      if (!element) {
        break;
      }

      current = element;
      found = element;
      continue;
    }

    const property = findChildProperty(current, key) ?? findOnlyDescendantProperty(current, key);

    if (!property) {
      break;
    }

    found = property.children?.[0];
    current = property.children?.[1];
  }

  return found ? lineAt(starts ?? lineStarts(text), found.offset) : 0;
}

/** Offsets where each line of `text` starts. */
function lineStarts(text: string): number[] {
  const starts = [0];

  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }

  return starts;
}

/** The 0-based line an offset is on. */
function lineAt(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;

  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= offset) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }

  return low;
}

function findChildProperty(node: JsonNode, key: string): JsonNode | undefined {
  return node.type === "object"
    ? node.children?.find((child) => child.type === "property" && child.children?.[0]?.value === key)
    : undefined;
}

/** The one property named `key` under `node`, at any depth, or undefined when there's none or more than one. */
function findOnlyDescendantProperty(node: JsonNode, key: string): JsonNode | undefined {
  const found: JsonNode[] = [];
  const visit = (parent: JsonNode) => {
    for (const child of parent.children ?? []) {
      if (found.length > 1) {
        return;
      }
      if (child.type === "property" && child.children?.[0]?.value === key) {
        found.push(child);
      }
      visit(child);
    }
  };

  visit(node);

  return found.length === 1 ? found[0] : undefined;
}

/** Largest pack file read to find a problem's line; a larger file's problems go on its first line. */
export const MAX_JSON_SOURCE_BYTES = 1024 * 1024;

/** Most pack file text read for one batch of problems; files past it put their problems on line 0. */
export const MAX_JSON_BATCH_BYTES = 8 * 1024 * 1024;

/** The parts of an open file readTextIfSmall uses; injectable for tests. */
export interface IReadableFile {
  stat(): Promise<{ size: number; isFile(): boolean }>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** Opens for reading without blocking on a FIFO or device that replaced the file after it was checked. */
function openForReading(filePath: string): Promise<IReadableFile> {
  return fsPromises.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
}

/**
 * Reads a file's text when it's a regular file of at most `maxBytes`, or returns undefined otherwise. The
 * size and type are checked on the open file, then the file is read to its end in growing chunks, stopping as
 * soon as more than `maxBytes` have been read, so a file that grows meanwhile is never read past the limit or
 * cut short. `onRead` is told every byte count read, including from a file that turns out too large.
 */
export async function readTextIfSmall(
  filePath: string,
  maxBytes: number,
  options: { open?: (filePath: string) => Promise<IReadableFile>; onRead?: (bytes: number) => void } = {}
): Promise<string | undefined> {
  const file = await (options.open ?? openForReading)(filePath);

  try {
    const stat = await file.stat();

    if (!stat.isFile() || stat.size > maxBytes) {
      return undefined;
    }

    const size = stat.size;

    let buffer = Buffer.alloc(Math.min(size, maxBytes) + 1);
    let total = 0;

    for (;;) {
      if (total === buffer.length) {
        if (total > maxBytes) {
          return undefined;
        }
        const larger = Buffer.alloc(Math.min(buffer.length * 2, maxBytes + 1));
        buffer.copy(larger, 0, 0, total);
        buffer = larger;
      }

      const { bytesRead } = await file.read(buffer, total, buffer.length - total, total);
      options.onRead?.(bytesRead);

      if (bytesRead === 0) {
        return buffer.subarray(0, total).toString("utf8");
      }

      total += bytesRead;
    }
  } finally {
    await file.close();
  }
}

/**
 * Parses pack JSON for finding lines, or returns undefined when it has errors: a partial tree from broken
 * JSON could point at the wrong property. Comments and trailing commas are allowed, as the game allows them.
 */
export function parseJsonForLines(text: string): JsonNode | undefined {
  const errors: ParseError[] = [];
  // A byte-order mark becomes a space rather than being removed, so offsets still match the text's lines.
  const root = parseTree(text.startsWith("\uFEFF") ? " " + text.slice(1) : text, errors, { allowTrailingComma: true });

  return errors.length === 0 ? root : undefined;
}

/**
 * Finds the lines of content log JSON paths in pack files, reading and parsing each file at most once. A
 * file larger than `maxBytes`, one that can't be read, or one that doesn't parse puts its problems on line 0
 * rather than losing them. The reader and parser are injectable for tests.
 */
export class JsonPathLineFinder {
  #trees = new Map<string, { text: string; root: JsonNode; starts: number[] } | undefined>();
  /** Bytes left to read in this batch. */
  #budget: number;

  constructor(
    private readonly readText: (
      filePath: string,
      maxBytes: number,
      onRead: (bytes: number) => void
    ) => Promise<string | undefined> = (filePath, maxBytes, onRead) => readTextIfSmall(filePath, maxBytes, { onRead }),
    private readonly parse: (text: string) => JsonNode | undefined = parseJsonForLines,
    private readonly maxBytes = MAX_JSON_SOURCE_BYTES,
    totalBytes = MAX_JSON_BATCH_BYTES
  ) {
    this.#budget = totalBytes;
  }

  async lineOf(filePath: string, jsonPath: string[]): Promise<number> {
    if (!this.#trees.has(filePath)) {
      let tree: { text: string; root: JsonNode; starts: number[] } | undefined;

      try {
        const limit = Math.min(this.maxBytes, this.#budget);
        // Every byte read counts, including those of a file that turns out too large.
        const text = limit > 0 ? await this.readText(filePath, limit, (bytes) => (this.#budget -= bytes)) : undefined;
        const root = text === undefined ? undefined : this.parse(text);
        tree = text !== undefined && root ? { text, root, starts: lineStarts(text) } : undefined;
      } catch {
        tree = undefined;
      }

      this.#trees.set(filePath, tree);
    }

    const tree = this.#trees.get(filePath);

    if (!tree) {
      return 0;
    }

    try {
      return findJsonPathLine(tree.text, jsonPath, tree.root, tree.starts);
    } catch {
      return 0;
    }
  }
}

/**
 * Chooses which candidate workspace file a problem is about. Candidates are absolute paths with "/"
 * separators that end with the problem's file. A single match is used as is. With several (for example
 * scripts/main.js in two behavior packs), the one in the reported pack is used; when the problem names no
 * pack, or no single match is in it, it's left unmapped rather than attached to an arbitrary pack.
 */
export function pickContentLogFile(problem: IContentLogProblem, candidates: string[]): string | undefined {
  const normalized = (c: string) => c.replace(/\\/g, "/").toLowerCase();
  const file = normalized(problem.file);

  if (/^(\/|[a-z]:\/)/.test(file)) {
    const exact = candidates.find((c) => normalized(c) === file);

    if (exact) {
      return exact;
    }
  }

  const suffix = "/" + file.replace(/^([a-z]:)?\/+/, "");
  const matches = candidates.filter((c) => ("/" + normalized(c)).endsWith(suffix));

  if (matches.length <= 1) {
    return matches[0];
  }

  if (!problem.pack) {
    return undefined;
  }

  const pack = normalized(problem.pack);
  const packName =
    pack
      .split("/")
      .filter((p) => p.length > 0)
      .pop() ?? pack;
  const inPack = matches.filter((c) => normalized(c).includes("/" + packName + "/"));

  return inPack.length === 1 ? inPack[0] : undefined;
}

/** Most problems a session's reader queues before handing them over; more printed meanwhile are dropped. */
const MAX_PENDING_PROBLEMS = 500;

/** Timer calls DebuggerOutputReader uses; injectable so tests don't wait. */
export interface IOutputFlushTimer {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

const realFlushTimer: IOutputFlushTimer = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Level of a script error the Debugger printed without a content log header, from the output event's
 * category: the Debugger sends error prints as "stderr" and warnings as "console". Other headerless output
 * (logs) is ignored. A line with a content log header is read whatever its category, so a script can still
 * print text that becomes a problem; the integration only ever attaches problems to workspace files.
 */
function levelForOutputCategory(category: string | undefined): "error" | "warning" | undefined {
  if (category === "stderr") {
    return "error";
  }

  return category === "console" ? "warning" : undefined;
}

/**
 * Reads one debug session's output events and hands problems to `onProblems` in batches, `delayMs` after
 * the first one queued. A line with a content log header starts an entry; lines after it in the same output
 * event continue it. Lines before any header form one entry whose level comes from the event's category.
 * reset() drops a partial line and queued problems and cancels the pending flush, so output from one
 * session can't appear after the next one starts.
 */
export class DebuggerOutputReader {
  #splitter = new ContentLogLineSplitter();
  /** Whether a partial line is held, and the output category of the event it started in. */
  #partial: { category: string | undefined } | undefined;
  #current: IContentLogEntry | undefined;
  /** True while continuation lines belong to an ignored entry (a log print or an info entry). */
  #ignoring = false;
  #pending: IContentLogProblem[] = [];
  #timer: unknown;

  constructor(
    private readonly onProblems: (problems: IContentLogProblem[]) => void,
    private readonly delayMs = 300,
    private readonly timer: IOutputFlushTimer = realFlushTimer,
    private readonly maxPending = MAX_PENDING_PROBLEMS
  ) {}

  append(output: string, category?: string): void {
    const lines = this.#splitter.push(output);
    // A partial line keeps the category of the event it started in.
    const held = this.#partial;

    lines.forEach((line, i) => this.#addLine(line, i === 0 && held ? held.category : category));
    this.#partial = this.#splitter.hasPartial ? (lines.length === 0 && held ? held : { category }) : undefined;

    // The Debugger sends each print as one event ending in a newline, so the entry ends with the event.
    if (!this.#splitter.hasPartial) {
      this.#endEntry();
    }

    if (this.#pending.length > 0 && this.#timer === undefined) {
      this.#timer = this.timer.set(() => this.flush(), this.delayMs);
    }
  }

  /** Hands queued problems over now. A partial line is kept, since more output may complete it. */
  flush(): void {
    this.#cancelTimer();
    const problems = this.#pending;
    this.#pending = [];

    if (problems.length > 0) {
      this.onProblems(problems);
    }
  }

  /** Call when the session ends: reads any unterminated last line, then hands everything over. */
  finish(): void {
    for (const line of this.#splitter.flush()) {
      this.#addLine(line, this.#partial?.category);
    }
    this.#partial = undefined;

    this.#endEntry();
    this.flush();
  }

  reset(): void {
    this.#cancelTimer();
    this.#splitter.reset();
    this.#partial = undefined;
    this.#current = undefined;
    this.#ignoring = false;
    this.#pending = [];
  }

  #addLine(line: string, category: string | undefined) {
    if (line.trim().length === 0) {
      return;
    }

    const start = parseContentLogEntryStart(line.trim());

    if (start) {
      this.#endEntry();
      this.#current = start;
      return;
    }

    if (this.#current) {
      const room = MAX_CONTENT_LOG_TEXT_LENGTH - this.#current.message.length - 1;
      if (room > 0) {
        this.#current.message += "\n" + line.slice(0, room);
      }
      return;
    }

    if (this.#ignoring) {
      return;
    }

    const level = levelForOutputCategory(category);

    if (level) {
      this.#current = { level, category: "Scripting", message: line.trim() };
    } else {
      this.#ignoring = true;
    }
  }

  #endEntry() {
    const entry = this.#current;
    this.#current = undefined;
    this.#ignoring = false;

    const problem = entry ? locateContentLogEntry(entry) : undefined;

    if (problem) {
      if (this.#pending.length < this.maxPending) {
        this.#pending.push(problem);
      } else if (problem.level === "error") {
        // A full queue makes room for an error by dropping its oldest warning.
        const warning = this.#pending.findIndex((p) => p.level === "warning");

        if (warning >= 0) {
          this.#pending.splice(warning, 1);
          this.#pending.push(problem);
        }
      }
    }
  }

  #cancelTimer() {
    if (this.#timer !== undefined) {
      this.timer.clear(this.#timer);
      this.#timer = undefined;
    }
  }
}

/**
 * Runs batches of problem mapping one at a time. A batch is skipped when the generation (see
 * MinecraftDebuggerIntegration.ts) moved on after it was queued, because Problems were cleared or a session
 * started. Unless it's forced (a command the user ran), it's also skipped when `maxQueued` batches are
 * already waiting, so a flood of output can't queue up work. A batch can check the generation as it goes
 * and stop early, so stale batches give up their turn quickly.
 */
export class ProblemBatchQueue {
  #tail: Promise<unknown> = Promise.resolve();
  #queued = 0;

  constructor(
    private readonly currentGeneration: () => number,
    private readonly maxQueued = 20
  ) {}

  /** Runs `batch` after the batches queued before it. Resolves undefined when it's skipped. */
  run<T>(batch: (generation: number) => Promise<T>, options: { force?: boolean } = {}): Promise<T | undefined> {
    if (!options.force && this.#queued >= this.maxQueued) {
      return Promise.resolve(undefined);
    }

    const queuedAt = this.currentGeneration();
    this.#queued++;

    const result = this.#tail.then(() => {
      this.#queued--;
      return queuedAt === this.currentGeneration() ? batch(queuedAt) : undefined;
    });

    this.#tail = result.catch(() => undefined);

    return result;
  }
}
