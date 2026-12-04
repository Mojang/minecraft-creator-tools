// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { strict as assert } from "assert";
import ZipStorage from "../storage/ZipStorage";
import FileSystemStorage from "../storage/FileSystemStorage";
import ElectronStorage from "../electronclient/ElectronStorage";
import AppServiceProxy, { AppServiceProxyCommands } from "../core/AppServiceProxy";
import StorageProxy from "../storage/StorageProxy";
import MessageProxy from "../vscodeweb/MessageProxy";
import MessageProxyStorage from "../vscodeweb/MessageProxyStorage";
import CreatorToolsHost from "../app/CreatorToolsHost";
import { fileHasVersionedCommands, findVersionedCommandFile } from "./EngineVersionCommandGuard";

const item = (event: object) => JSON.stringify({ "minecraft:item": { events: { "race:reset": event } } });

describe("EngineVersionCommandGuard", () => {
  it("finds commands in functions and behavior pack JSON, and nothing else", () => {
    const cases: [string, string, boolean][] = [
      ["functions/tick.mcfunction", "\uFEFF# comment\n\nsay hi\n", true],
      ["functions/empty.mcfunction", "# only a comment\r\n   \r\n", false],
      ["items/wand.json", item({ run_command: { command: ["scoreboard players set @s laps 0"] } }), true],
      ["entities/a.json", item({ sequence: [{ queue_command: { command: "say hi" } }] }), true],
      ["dialogue/d.json", JSON.stringify({ scenes: [{ buttons: [{ commands: ["tag @s add x"] }] }] }), true],
      ["animation_controllers/c.json", JSON.stringify({ states: { a: { on_entry: ["/say hi"] } } }), true],
      ["animations/a.json", JSON.stringify({ animations: { a: { timeline: { "0.0": "/say hi" } } } }), true],
      ["animation_controllers/c.json", JSON.stringify({ states: { a: { on_entry: ["@s ev", "v.x = 1;"] } } }), false],
      ["items/commented.json", '{\n  // a comment\n  "run_command": { "command": "say hi" },\n}', true],
      ["items/broken.json", '{ "events": { "e": { "run_command": { "command": "say hi" ', true],
      ["entities/plain.json", item({ add_mob_effect: { effect: "speed" } }), false],
      ["functions\\win\\tick.mcfunction", "say hi", true],
      ["subpacks/hard/entities/a.json", item({ queue_command: { command: "say hi" } }), true],
      ["scripts/items/config.json", JSON.stringify({ commands: ["say hi"] }), false],
      ["scripts/functions/example.mcfunction", "say hi", false],
      ["scripts/main.js", 'world.getDimension("overworld").runCommand("say hi");', false],
    ];
    for (const [path, text, expected] of cases) {
      assert.equal(fileHasVersionedCommands(path, text), expected, path);
    }
  });

  it("names the first file with commands in a pack folder by its real name, skipping node_modules", async () => {
    const storage = new ZipStorage();
    const write = async (path: string, content: string) => {
      const file = await storage.rootFolder.ensureFileFromRelativePath(path);
      file.setContent(content);
      await file.saveContent();
    };
    await write("/bp/manifest.json", '{ "format_version": 2, "header": { "description": "/not a command" } }');
    await write("/bp/node_modules/x/functions/run.mcfunction", "say hi");
    await write("/bp/functions/notes.mcfunction", "# todo");
    const pack = await storage.rootFolder.ensureFolderFromRelativePath("/bp");

    assert.equal(await findVersionedCommandFile(pack), undefined);

    await write("/bp/items/wand.json", item({ run_command: { command: "say hi" } }));
    await write("/bp/functions/constructor/tick.mcfunction", "say hi");
    assert.equal(await findVersionedCommandFile(pack), "functions/constructor/tick.mcfunction");
  });

  it("reports a command folder or file it couldn't read, so the pack is held", async () => {
    const storage = new ZipStorage();
    const file = await storage.rootFolder.ensureFileFromRelativePath("/bp/functions/notes.mcfunction");
    file.setContent("# only a comment");
    await file.saveContent();
    const pack = await storage.rootFolder.ensureFolderFromRelativePath("/bp");
    assert.equal(await findVersionedCommandFile(pack), undefined);

    pack.folders["functions"]!.loadFailed = true;
    assert.equal(await findVersionedCommandFile(pack), "functions/");

    pack.folders["functions"]!.loadFailed = false;
    await storage.rootFolder.ensureFileFromRelativePath("/bp/functions/missing.mcfunction");
    assert.equal(await findVersionedCommandFile(pack), "functions/missing.mcfunction");

    // A folder link that loops back nests without end; past a depth no real pack reaches, it's held.
    const deep = new ZipStorage();
    const deepPath = "/functions/" + "d/".repeat(40);
    await deep.rootFolder.ensureFolderFromRelativePath(deepPath);
    assert.equal(await findVersionedCommandFile(deep.rootFolder), "functions/" + "d/".repeat(32));
  });

  it("holds a pack whose browser folder listing fails", async () => {
    const functions = {
      kind: "directory",
      name: "functions",
      entries: async function* () {
        throw new Error("The request is not allowed");
      },
    };
    const bp = {
      kind: "directory",
      name: "bp",
      entries: async function* () {
        yield ["functions", functions];
      },
    };
    const pack = new FileSystemStorage(bp as unknown as FileSystemDirectoryHandle, "bp").rootFolder;

    assert.equal(await findVersionedCommandFile(pack), "functions/");
  });

  it("holds a pack whose desktop folder listing fails, until a complete listing", async () => {
    let functionsListing: string | undefined = undefined;
    const reply = (command: string, path: string): string | undefined => {
      const isFunctions = path.endsWith("functions");
      switch (command) {
        case AppServiceProxyCommands.fsReaddir:
          return isFunctions ? functionsListing : JSON.stringify(["manifest.json", "functions"]);
        case AppServiceProxyCommands.fsStat:
          return JSON.stringify({ isDirectory: isFunctions, isFile: !isFunctions, mtime: "2026-01-01" });
        default:
          return "true";
      }
    };
    const sendAsync = AppServiceProxy.sendAsync;
    AppServiceProxy.sendAsync = (async (command: string, data: string) => reply(command, data)) as typeof sendAsync;
    try {
      const pack = new ElectronStorage("<guard-test>", "bp").rootFolder;
      assert.equal(await findVersionedCommandFile(pack), "functions/");

      functionsListing = "[]";
      await pack.folders["functions"]!.load(true);
      assert.equal(await findVersionedCommandFile(pack), undefined);
    } finally {
      AppServiceProxy.sendAsync = sendAsync;
      delete ElectronStorage.electronStorages["<guard-test>"];
    }
  });

  it("reads listings across the VS Code storage bridge: dotted folders count, and failed listings hold", async () => {
    let proxy: StorageProxy | undefined;
    let reply: unknown;
    const sendAsync = MessageProxy.sendAsync;
    MessageProxy.sendAsync = async (command: string, _channel: string, data: string) => {
      await proxy!.processMessage(undefined, command, "bridge", data);
      return reply;
    };
    const storages: MessageProxyStorage[] = [];
    const bridge = (backing: ZipStorage) => {
      proxy = new StorageProxy(backing, "bridge", (_sender, _command, _id, message) => (reply = message), {
        getSubscribers: () => [],
      });
      storages.push(new MessageProxyStorage("bridge", "/"));
      return storages[storages.length - 1].rootFolder;
    };
    const write = async (storage: ZipStorage, path: string, content: string) => {
      const file = await storage.rootFolder.ensureFileFromRelativePath(path);
      file.setContent(content);
      await file.saveContent();
    };

    try {
      const dotted = new ZipStorage();
      await write(dotted, "/functions/legacy.v1/run.mcfunction", "say hi");
      await write(dotted, "/functions/notes.xyz", "not a pack file");
      await write(dotted, "/functions/constructor/notes.mcfunction", "# no commands");
      const dottedPack = bridge(dotted);
      assert.equal(await findVersionedCommandFile(dottedPack), "functions/legacy.v1/run.mcfunction");
      assert.equal(dottedPack.folders["functions"]!.files["notes.xyz"], undefined);
      assert.equal(dottedPack.folders["functions"]!.folders["__constructor"]!.name, "constructor");

      const failing = new ZipStorage();
      const failingFunctions = await failing.rootFolder.ensureFolderFromRelativePath("/functions");
      await failingFunctions.load();
      failingFunctions.loadFailed = true;
      const failingPack = bridge(failing);
      assert.equal(await findVersionedCommandFile(failingPack), "functions/");

      failingFunctions.loadFailed = false;
      await failingPack.folders["functions"]!.load(true);
      assert.equal(await findVersionedCommandFile(failingPack), undefined);
    } finally {
      MessageProxy.sendAsync = sendAsync;
      for (const storage of storages) {
        CreatorToolsHost.onMessage.unsubscribe(
          (storage as unknown as { _handleNewMessage: () => void })._handleNewMessage
        );
      }
    }
  });
});
