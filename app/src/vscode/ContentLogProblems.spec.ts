// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as path from "path";
import { IContentLogFileSystem } from "../local/ContentLog";
import {
  classifyContentLogPath,
  DebuggerOutputReader,
  findJsonPathLine,
  findNewestContentLog,
  IContentLogProblem,
  IOutputFlushTimer,
  IReadableFile,
  JsonPathLineFinder,
  locateContentLogEntry,
  parseJsonForLines,
  pickContentLogFile,
  ProblemBatchQueue,
  readContentLogProblems,
  readTextIfSmall,
} from "./ContentLogProblems";

/** In-memory log folders: folder path to file name to text and modification time. */
function memoryFileSystem(folders: Record<string, Record<string, { text: string; mtimeMs: number }>>) {
  const fileSystem: IContentLogFileSystem = {
    list: (folder) => Object.keys(folders[folder] ?? {}),
    stat: (filePath) => {
      const file = folders[path.dirname(filePath)]?.[path.basename(filePath)];
      return file ? { size: Buffer.byteLength(file.text), mtimeMs: file.mtimeMs } : undefined;
    },
    read: (filePath, start, length) =>
      Buffer.from(folders[path.dirname(filePath)][path.basename(filePath)].text).subarray(start, start + length),
  };
  return fileSystem;
}

/** A timer the test fires by hand. */
function manualTimer() {
  const pending = new Set<() => void>();
  const timer: IOutputFlushTimer = {
    set: (callback) => {
      pending.add(callback);
      return callback;
    },
    clear: (handle) => pending.delete(handle as () => void),
  };
  return { timer, fire: () => [...pending].forEach((callback) => callback()), pending };
}

describe("ContentLogProblems", () => {
  it("reads the latest session's content log from the most recently written folder", () => {
    const retail = path.join(path.sep, "logs", "retail");
    const preview = path.join(path.sep, "logs", "preview");
    const head =
      "09:00:01[Json][error]-my_bp | entities/pig.json | minecraft:entity | components | bad component\r\n" +
      "09:00:02[Scripting][warning]-Slow tick\r\n";
    const tail =
      "09:00:03[Scripting][error]-Error: boom\r\n    at tick (scripts/main.js:40)\r\n" +
      // QuickJS reports where a script failed to compile without parentheses, here on the next line.
      "09:00:04[Scripting][error]-SyntaxError: unexpected token in expression: ')'\r\n    at Game/Init.js:13\r\n" +
      "09:00:05[Json][inform]-bp | items/a.json | x | fine\r\n";
    const fileSystem = memoryFileSystem({
      [retail]: {
        // Written after Preview's latest file was, but before Preview's late write.
        "ContentLog__Mon_Jan_01.txt": { text: "10:00:00[Json][error]-bp | items/old.json | x | old\r\n", mtimeMs: 5.5 },
        "notes.txt": { text: "", mtimeMs: 9 },
      },
      [preview]: {
        "ContentLog2026-01-02_09-00-00_1.txt": { text: head + tail, mtimeMs: 5 },
        // A late write to an earlier session's file doesn't make it the latest.
        "ContentLog2026-01-01_08-00-00_1.txt": { text: "", mtimeMs: 6 },
      },
    });

    const newest = findNewestContentLog([retail, preview, path.join(path.sep, "missing")], fileSystem);
    expect(newest?.filePath).to.equal(path.join(preview, "ContentLog2026-01-02_09-00-00_1.txt"));

    const problems = readContentLogProblems(newest!, fileSystem);
    expect(problems).to.deep.equal([
      {
        level: "error",
        category: "Json",
        pack: "my_bp",
        file: "entities/pig.json",
        jsonPath: ["minecraft:entity", "components"],
        message: "bad component",
      },
      {
        level: "error",
        category: "Scripting",
        file: "scripts/main.js",
        jsonPath: [],
        line: 40,
        message: "Error: boom",
      },
      {
        level: "error",
        category: "Scripting",
        file: "Game/Init.js",
        jsonPath: [],
        line: 13,
        message: "SyntaxError: unexpected token in expression: ')'",
      },
    ]);

    // Reading only the end of a long file drops a cut-off first line, but keeps one that starts at the cut.
    for (const maxBytes of [Buffer.byteLength(tail) + 5, Buffer.byteLength(tail)]) {
      expect(readContentLogProblems(newest!, fileSystem, maxBytes).map((p) => p.file)).to.deep.equal([
        "scripts/main.js",
        "Game/Init.js",
      ]);
    }
  });

  it("maps a path to one workspace file, using the reported pack when several match", () => {
    const twoPacks = ["c:/w/pack_a/scripts/main.js", "c:/w/pack_b/scripts/main.js"];
    const problem: IContentLogProblem = { level: "error", file: "scripts/main.js", jsonPath: [], message: "boom" };

    expect(pickContentLogFile(problem, twoPacks)).to.equal(undefined);
    expect(pickContentLogFile(problem, [twoPacks[1]])).to.equal(twoPacks[1]);
    expect(pickContentLogFile({ ...problem, pack: "pack_b" }, twoPacks)).to.equal(twoPacks[1]);
    expect(pickContentLogFile({ ...problem, file: "C:/w/pack_b/scripts/main.js" }, twoPacks)).to.equal(twoPacks[1]);

    // Only paths that stay inside a folder are searched for; absolute paths are checked separately.
    expect(classifyContentLogPath("./src/./main.ts")).to.deep.equal({ kind: "relative", path: "src/main.ts" });
    expect(classifyContentLogPath("..\\..\\secret.json")).to.deep.equal({ kind: "rejected" });
    expect(classifyContentLogPath("C:\\w\\x.json")).to.deep.equal({ kind: "absolute", path: "C:/w/x.json" });
  });

  it("keeps a file entry's explanation, and takes paths in any language", () => {
    const entry = (message: string) => locateContentLogEntry({ category: "Json", level: "error", message });

    expect(entry("bp | entities/pig.json | components | Invalid value:\n  Expected one of: a, b")).to.deep.include({
      file: "entities/pig.json",
      jsonPath: ["components"],
      message: "Invalid value:\nExpected one of: a, b",
    });
    // When the first line ends in a separator, the message is on the lines after it; an empty last part is dropped.
    expect(entry("bp | items/b.json | minecraft:item |  |\n  Missing name")).to.deep.include({
      file: "items/b.json",
      jsonPath: ["minecraft:item"],
      message: "Missing name",
    });
    expect(entry("bp | C:\\Users\\Élise\\ws\\bp\\items\\a.json | x | bad")).to.deep.include({
      file: "C:/Users/Élise/ws/bp/items/a.json",
    });

    // Long runs of spaces or tabs before a final separator took seconds with a backtracking pattern.
    const started = Date.now();
    entry("a" + " ".repeat(60 * 1024) + "b |");
    entry("a" + "\t".repeat(60 * 1024) + "b |");
    expect(Date.now() - started).to.be.below(500);
  });

  it("finds the line of a JSON path by property names, skipping levels the path leaves out", () => {
    const text = [
      "{",
      '  "format_version": "1.21.0",',
      '  "minecraft:entity": {',
      '    "description": { "identifier": "components", "scripts": { "components": [] } },',
      '    "components": {',
      '      "minecraft:health": { "value": 10 }',
      "    }",
      "  },",
      '  "bones": [{ "name": "a" }, {',
      '    "name": "b" }],',
      '  "position": {',
      '    "0": [0, 1, 0],',
      '    "2": {',
      '      "post": [0, 0, 0] }',
      "  }",
      "}",
    ].join("\n");

    // Neither the value "components" nor the nested property on line 3 is the entity's components.
    expect(findJsonPathLine(text, ["minecraft:entity", "components"])).to.equal(4);
    expect(findJsonPathLine(text, ["minecraft:health"])).to.equal(5);
    // A skipped level is only searched when one property has the name; two are named "components".
    expect(findJsonPathLine(text, ["components"])).to.equal(0);
    expect(findJsonPathLine(text, ["missing"])).to.equal(0);
    // Numbers index arrays, but name properties in objects, quoted or not.
    expect(findJsonPathLine(text, ["bones", "1", "name"])).to.equal(9);
    expect(findJsonPathLine(text, ["bones", "5", "name"])).to.equal(8);
    expect(findJsonPathLine(text, ["position", "0"])).to.equal(11);
    expect(findJsonPathLine(text, ["position", '"2"', "post"])).to.equal(13);
  });

  it("reads each pack file once, within a size limit, and puts problems in unparsable files on line 0", async () => {
    // Each file's size as stat reports it, and its contents: grows.json grows past the limit after the stat.
    const files: Record<string, { size?: number; text: string }> = {
      "/w/grows.json": { size: 12, text: '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}' },
      "/w/broken.json": { text: '{\n  "a": 1\n' },
      "/w/throws.json": { text: '{ "a": 1 }' },
      "/w/ok.json": { text: '{\n  "a": 1\n}' },
      // "a" at the start of its line: dropping the byte-order mark would shift it onto the line before.
      "/w/bom.json": { text: '\uFEFF{\n"a": 1\n}' },
    };
    /** The furthest byte each read could reach, the largest buffer read into, and all bytes read. */
    let furthest = 0;
    let bytesRead = 0;
    const open = async (file: string): Promise<IReadableFile> => {
      const data = Buffer.from(files[file].text);
      return {
        stat: async () => ({ size: files[file].size ?? data.length, isFile: () => true }),
        read: async (buffer, offset, length, position) => {
          furthest = Math.max(furthest, position + length, buffer.length);
          const copied = data.copy(buffer, offset, position, Math.min(data.length, position + length));
          bytesRead += copied;
          return { bytesRead: copied };
        },
        close: async () => undefined,
      };
    };
    const opened: string[] = [];
    const parsed: string[] = [];
    const finder = new JsonPathLineFinder(
      (file, maxBytes, onRead) => {
        opened.push(file);
        return readTextIfSmall(file, maxBytes, { open, onRead });
      },
      (text) => {
        parsed.push(text);
        if (text === files["/w/throws.json"].text) throw new Error("parser failed");
        return parseJsonForLines(text);
      },
      24
    );

    const lines = [];
    for (const file of [
      "/w/grows.json",
      "/w/broken.json",
      "/w/throws.json",
      "/w/ok.json",
      "/w/ok.json",
      "/w/bom.json",
    ]) {
      lines.push(await finder.lineOf(file, ["a"]));
    }

    // A partial tree from broken JSON would put "a" on line 1; a byte-order mark isn't an error.
    expect(lines).to.deep.equal([0, 0, 0, 1, 1, 1]);
    expect(opened).to.deep.equal(["/w/grows.json", "/w/broken.json", "/w/throws.json", "/w/ok.json", "/w/bom.json"]);
    // Not even the part read before it grew past the limit, and nothing past the limit's one-byte probe was read.
    expect(parsed.filter((text) => files["/w/grows.json"].text.startsWith(text))).to.deep.equal([]);
    expect(furthest).to.be.at.most(25);

    // A batch reads at most its total budget (plus one probe byte), counting a file that grew too large: grows.json
    // uses 21 of 20 bytes, so ok.json isn't read.
    bytesRead = 0;
    const budgeted = new JsonPathLineFinder(
      (file, maxBytes, onRead) => readTextIfSmall(file, maxBytes, { open, onRead }),
      undefined,
      24,
      20
    );
    expect([await budgeted.lineOf("/w/grows.json", ["a"]), await budgeted.lineOf("/w/ok.json", ["a"])]).to.deep.equal([
      0, 0,
    ]);
    expect(bytesRead).to.equal(21);
  });
});

describe("DebuggerOutputReader", () => {
  it("turns each printed entry into one problem and ignores log prints", () => {
    const flushed: IContentLogProblem[][] = [];
    const { timer, fire } = manualTimer();
    const reader = new DebuggerOutputReader((problems) => flushed.push(problems), 300, timer);

    // A content log entry split across two output events.
    reader.append("[Json][error]-bp | items/a.json | minecraft:item ", "stderr");
    reader.append("| bad\n", "stderr");
    // A script error the Debugger printed without a header, with its source-mapped frame first. The workspace
    // folder's name can have any characters, including parentheses.
    reader.append("Error: boom\n    at tick (./Création (dev)/@src/main.ts:5) (scripts/(dev)/main.js:12)\n", "stderr");
    // A frame that only starts with "./" is still relative to its pack.
    reader.append("Error: bang\n    at tick (./scripts/other.js:3)\n", "stderr");
    // A script's console.log that happens to contain a frame.
    reader.append("Tick at (scripts/main.js:3)\n", "stdout");
    // A syntax error's location, in the wrapper the engine prints it in; other text with "at x.js:3" isn't one.
    reader.append(
      "[Scripting][error]-Plugin [pack - 1.0.0] - [main.js] ran with error: [SyntaxError: unexpected token in " +
        "expression: ')'    at Battle at Dawn/Init.js:13\n]\n",
      "stderr"
    );
    reader.append("[Scripting][error]-Recovered from SyntaxError: retrying at scripts/a.js:3\n", "stderr");
    // A syntax error with only call frames maps to the script's frame, not to a bare location read out of one:
    // here, JSON.parse failing in a script.
    reader.append(
      "[Scripting][error]-SyntaxError: bad call\n    at <input>:1\n    at scripts/helper.js:7\n    at load (scripts/loader.js:2)\n",
      "stderr"
    );
    // A syntax error raised while a script runs: its own location comes before the running script's frame.
    reader.append(
      "[Scripting][error]-SyntaxError: bad token\n    at scripts/broken.js:7\n    at load (scripts/main.js:2)\n",
      "stderr"
    );
    // A path-like segment nearly as long as the line limit, which a backtracking pattern would take seconds over.
    reader.append("[Json][error]-" + "a".repeat(60 * 1024) + " | x\n", "stderr");
    fire();

    expect(flushed).to.have.length(1);
    expect(
      flushed[0].map((p) => [p.level, p.file, p.line ?? null, p.message, p.workspaceRelative ?? false])
    ).to.deep.equal([
      ["error", "items/a.json", null, "bad", false],
      // The Debugger's rewritten frame is relative to the workspace, not to a pack.
      ["error", "Création (dev)/@src/main.ts", 5, "Error: boom", true],
      ["error", "scripts/other.js", 3, "Error: bang", false],
      [
        "error",
        "Battle at Dawn/Init.js",
        13,
        "Plugin [pack - 1.0.0] - [main.js] ran with error: [SyntaxError: unexpected token in expression: ')'    at Battle at Dawn/Init.js:13",
        false,
      ],
      ["error", "scripts/loader.js", 2, "SyntaxError: bad call", false],
      ["error", "scripts/broken.js", 7, "SyntaxError: bad token", false],
    ]);
  });

  it("keeps errors when a burst of warnings fills the queue", () => {
    const flushed: IContentLogProblem[][] = [];
    const reader = new DebuggerOutputReader((problems) => flushed.push(problems), 300, manualTimer().timer, 2);

    reader.append("[Json][warning]-bp | items/a.json | x | one\n[Json][warning]-bp | items/b.json | x | two\n");
    reader.append("[Json][warning]-bp | items/c.json | x | three\n[Json][error]-bp | items/d.json | x | four\n");
    reader.flush();

    expect(flushed.map((batch) => batch.map((p) => p.message))).to.deep.equal([["two", "four"]]);
  });

  it("drops queued output on reset and emits an unterminated last line once at the end", () => {
    const flushed: IContentLogProblem[][] = [];
    const { timer, pending } = manualTimer();
    const reader = new DebuggerOutputReader((problems) => flushed.push(problems), 300, timer);

    reader.append("[Json][error]-bp | items/old.json | x | old\n");
    reader.append("[Json][error]-bp | items/partial");
    expect(pending.size).to.equal(1);
    reader.reset();
    expect(pending.size).to.equal(0);

    // The rest of the dropped partial line doesn't complete it.
    reader.append(".json | x | y\n[Json][warning]-bp | items/new.json | x | new\n");
    // An unterminated warning print keeps the level of the event it came in.
    reader.append("Warning: slow at (scripts/tick.js:7)", "console");
    reader.flush();
    expect(flushed.map((batch) => batch.map((p) => [p.level, p.file]))).to.deep.equal([
      [["warning", "items/new.json"]],
    ]);

    reader.finish();
    reader.finish();
    expect(flushed.slice(1).map((batch) => batch.map((p) => [p.level, p.file]))).to.deep.equal([
      [["warning", "scripts/tick.js"]],
    ]);
  });
});

describe("ProblemBatchQueue", () => {
  it("runs batches one at a time and drops those queued before the generation moved on", async () => {
    let generation = 1;
    const queue = new ProblemBatchQueue(() => generation, 2);
    const ran: string[] = [];
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));

    const first = queue.run(async () => {
      await slow;
      ran.push("first");
      return 1;
    });
    const second = queue.run(async () => {
      ran.push("second");
      return 2;
    });
    // Too many already waiting.
    expect(await queue.run(async () => 3)).to.equal(undefined);

    // Problems are cleared while the first batch is still running.
    generation++;
    const third = queue.run(async (queuedAt) => {
      ran.push(`third@${queuedAt}`);
      return 3;
    });

    // A command the user ran isn't turned away by a queue full of output.
    const forced = queue.run(async () => 4, { force: true });
    expect(await queue.run(async () => 5)).to.equal(undefined);
    release();

    expect([await first, await second, await third, await forced]).to.deep.equal([1, undefined, 3, 4]);
    expect(ran).to.deep.equal(["first", "third@2"]);
  });
});
