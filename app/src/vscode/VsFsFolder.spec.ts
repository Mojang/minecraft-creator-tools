// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { strict as assert } from "assert";
import type VsFsFolderType from "./VsFsFolder";
import { findVersionedCommandFile } from "../manager/EngineVersionCommandGuard";

/**
 * VsFsFolder.load() against an in-memory stand-in for the `vscode` module, so the real loader runs
 * without a VS Code process. Paths are folder URIs ending in "/" and file URIs without one.
 */
const nodeModule = require("module") as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const resolveFilename = nodeModule._resolveFilename;
const files: { [uri: string]: string } = {};
const FileType = { File: 1, Directory: 2, SymbolicLink: 64 };
/** Entry types to report instead of plain File or Directory, such as links. */
const entryTypes: { [uri: string]: number } = {};
const notFound = () => Object.assign(new Error("FileNotFound"), { code: "FileNotFound" });
const children = (folderUri: string) =>
  Object.keys(files)
    .filter((uri) => uri.startsWith(folderUri) && uri !== folderUri)
    .map((uri) => uri.substring(folderUri.length).split("/")[0])
    .filter((name, index, names) => names.indexOf(name) === index);
const fakeVscode = {
  FileType,
  Uri: { parse: (path: string) => ({ path, toString: () => path }) },
  workspace: {
    fs: {
      readDirectory: async (uri: { path: string }) => {
        const names = children(uri.path);
        if (!names.length) throw notFound();
        return names.map((name) => [
          name,
          entryTypes[uri.path + name] ?? (files[uri.path + name] !== undefined ? FileType.File : FileType.Directory),
        ]);
      },
      stat: async (uri: { path: string }) => {
        if (files[uri.path] === undefined && !children(uri.path + "/").length) throw notFound();
        return { mtime: 0 };
      },
      readFile: async (uri: { path: string }) => new TextEncoder().encode(files[uri.path]),
    },
  },
};

describe("VsFsFolder", () => {
  let VsFsFolder: typeof VsFsFolderType;

  before(async () => {
    nodeModule._resolveFilename = (request: string, ...rest: unknown[]) =>
      request === "vscode" ? "vscode" : resolveFilename(request, ...rest);
    require.cache["vscode"] = { id: "vscode", filename: "vscode", loaded: true, exports: fakeVscode } as NodeModule;
    VsFsFolder = (await import("./VsFsFolder")).default;
  });

  after(() => {
    nodeModule._resolveFilename = resolveFilename;
    delete require.cache["vscode"];
  });

  it("lists folders by their real names, so commands in functions/constructor/ are found", async () => {
    files["file:///pack/manifest.json"] = "{}";
    files["file:///pack/functions/constructor/run.mcfunction"] = "say hi";
    files["file:///empty/manifest.json"] = "{}";
    const folder = (path: string) => new VsFsFolder(undefined as never, null, path);

    assert.equal(await findVersionedCommandFile(folder("file:///pack/")), "functions/constructor/run.mcfunction");
    assert.equal(await findVersionedCommandFile(folder("file:///empty/")), undefined);
  });

  it("keeps linked files and folders, and holds a pack with a link it can't resolve", async () => {
    files["file:///linked/functions/run.mcfunction"] = "say hi";
    entryTypes["file:///linked/functions"] = FileType.Directory | FileType.SymbolicLink;
    files["file:///linkedfile/functions/run.mcfunction"] = "say hi";
    entryTypes["file:///linkedfile/functions/run.mcfunction"] = FileType.File | FileType.SymbolicLink;
    files["file:///dangling/functions/broken/x"] = "";
    entryTypes["file:///dangling/functions/broken"] = FileType.SymbolicLink;
    const folder = (path: string) => new VsFsFolder(undefined as never, null, path);

    assert.equal(await findVersionedCommandFile(folder("file:///linked/")), "functions/run.mcfunction");
    assert.equal(await findVersionedCommandFile(folder("file:///linkedfile/")), "functions/run.mcfunction");
    assert.equal(await findVersionedCommandFile(folder("file:///dangling/")), "functions/");
  });
});
