// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Deploys keep what they write inside the folder they deploy to: a dedicated server's development_*_packs (from an
 * upload, as POST /api/{slot}/deploy and MCP sessions deploy), and the target of `mct deploy`. These are real
 * deploys to temporary folders, in process: starting the server afterwards needs BDS, so it's stubbed.
 */

import "../app/CreatorToolsHost";
import "./TestDataDir";
import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import JSZip from "jszip";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import ProjectExporter from "../app/ProjectExporter";
import DedicatedServer, { DedicatedServerStatus } from "../local/DedicatedServer";
import NodeStorage from "../local/NodeStorage";
import ServerManager from "../local/ServerManager";
import SecurityUtilities from "../core/SecurityUtilities";
import ZipStorage from "../storage/ZipStorage";
import { deployCommand } from "../cli/commands/project/DeployCommand";
import { createMockContext } from "./stubs/cli/MockCommandContext";
import { DebugTestScope, FAST_SERVER_TIMINGS } from "./DebugTestHelpers";
import TestPaths, { ITestEnvironment } from "./TestPaths";

const OUTSIDE = "outside the deploy folder";

function manifest(name: string, uuidDigit: string) {
  return JSON.stringify({
    format_version: 2,
    header: { name, uuid: `${uuidDigit.repeat(8)}-1111-4111-8111-111111111111`, version: [1, 0, 0] },
    modules: [{ type: "data", uuid: `${uuidDigit.repeat(8)}-2222-4222-8222-222222222222`, version: [1, 0, 0] }],
  });
}

async function zipOf(entries: { [name: string]: string | Uint8Array }) {
  const zip = new JSZip();

  for (const name in entries) {
    zip.file(name, entries[name]);
  }

  return zip.generateAsync({ type: "uint8array" });
}

async function upload(entries: { [name: string]: string }) {
  const storage = new ZipStorage();
  await storage.loadFromUint8Array(await zipOf(entries));

  return storage;
}

/** Every file and folder under `root`, relative to it, without following links. */
function listTree(root: string): string[] {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const relative = entry.name;
    const full = path.join(root, entry.name);

    return entry.isDirectory() && !entry.isSymbolicLink()
      ? [relative + "/", ...listTree(full).map((child) => path.join(relative, child))]
      : [relative];
  });
}

/** Creates a folder link, or skips the test where this user can't (Windows without Developer Mode). */
function linkOrSkip(context: Mocha.Context, target: string, linkPath: string) {
  try {
    fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      context.skip();
    }
    throw error;
  }
}

async function expectRejection(promise: Promise<unknown>, message: string) {
  try {
    await promise;
  } catch (error) {
    expect((error as Error).message).to.contain(message);
    return;
  }
  throw new Error(`Expected a rejection containing "${message}"`);
}

describe("deploy path containment", function () {
  let env: ITestEnvironment;
  let scope: DebugTestScope;
  let tempRoot: string;
  let outside: string;

  before(async function () {
    env = await TestPaths.createTestEnvironment({ isLocalNode: true });
  });

  beforeEach(function () {
    scope = new DebugTestScope();
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mct-deploy-")));
    outside = path.join(tempRoot, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.json"), OUTSIDE);
  });

  afterEach(async function () {
    await scope.dispose();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  /** A dedicated server in a temporary folder whose deploys stop short of starting BDS. */
  function createServer() {
    const serverPath = path.join(tempRoot, "server") + path.sep;
    fs.mkdirSync(path.join(serverPath, "development_behavior_packs"), { recursive: true });
    const backups = new NodeStorage(path.join(tempRoot, "backups"), "").rootFolder;
    const server = new DedicatedServer(
      "deploy-test",
      scope.createServerManager(env),
      env.localEnv,
      serverPath,
      backups,
      {
        timings: FAST_SERVER_TIMINGS,
      }
    );

    scope.replace(server, "startServer", async () => true);
    scope.replace(server, "waitUntilStarted", async () => {});
    scope.defer(() => {
      server.cancelDebuggerWork("deploy containment test cleanup");
      server.stopPlayerPositionPolling();
    });

    return { server, packsPath: path.join(serverPath, "development_behavior_packs") };
  }

  it("refuses an uploaded pack whose folder name trims to '..', before changing the server", async function () {
    const { server, packsPath } = createServer();
    fs.mkdirSync(path.join(packsPath, "earlier_bp"));
    fs.writeFileSync(path.join(packsPath, "earlier_bp", "manifest.json"), "{}");
    const before = listTree(tempRoot);

    // getAvailableFolderName trims " .. " to "..", the server folder itself.
    const pack = await upload({
      "behavior_packs/ .. /manifest.json": manifest("escape", "1"),
      "behavior_packs/ .. /escaped.json": "{}",
    });

    await expectRejection(server.deploy(pack.rootFolder, false, false), `".." can't be used as a file or folder name`);
    expect(listTree(tempRoot)).to.deep.equal(before);
  });

  it("refuses a name deep in an uploaded pack that can't be created, before clearing the server's packs", async function () {
    const { server, packsPath } = createServer();
    fs.mkdirSync(path.join(packsPath, "earlier_bp"));
    fs.writeFileSync(path.join(packsPath, "earlier_bp", "manifest.json"), "{}");
    // 128 characters, but 256 bytes: Linux and macOS limit a name to 255 bytes.
    const pack = await upload({
      "behavior_packs/my_bp/manifest.json": manifest("mine", "a"),
      [`behavior_packs/my_bp/items/${"é".repeat(128)}/item.json`]: "{}",
    });

    await expectRejection(server.deploy(pack.rootFolder, false, false), "can't be used as a file or folder name");
    expect(fs.readdirSync(packsPath)).to.deep.equal(["earlier_bp"]);
    expect(fs.readFileSync(path.join(packsPath, "earlier_bp", "manifest.json"), "utf8")).to.equal("{}");
  });

  it("runs deploys one at a time", async function () {
    const { server, packsPath } = createServer();
    let releaseStart!: () => void;
    const started = new Promise<void>((resolve) => (releaseStart = resolve));
    const events: string[] = [];
    // The first deploy ends by starting the server; hold it there while the second is requested.
    scope.replace(server, "startServer", async () => {
      events.push("first starts the server");
      await started;
      return true;
    });
    const firstUpload = await upload({ "behavior_packs/my_bp/manifest.json": manifest("mine", "b") });
    const secondUpload = await upload({ "behavior_packs/ .. /manifest.json": manifest("escape", "c") });
    // A deploy reads its upload first, so this shows when the second one starts.
    const loadSecond = secondUpload.rootFolder.load.bind(secondUpload.rootFolder);
    secondUpload.rootFolder.load = (force?: boolean) => {
      if (!events.includes("second starts")) {
        events.push("second starts");
      }
      return loadSecond(force);
    };

    const first = server.deploy(firstUpload.rootFolder, false, false);
    const second = server.deploy(secondUpload.rootFolder, true, false).then(
      () => events.push("second succeeded"),
      () => events.push("second refused")
    );

    while (!events.includes("first starts the server")) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(events).to.deep.equal(["first starts the server"]);

    releaseStart();
    await first;
    events.push("first finished");
    await second;

    expect(events).to.deep.equal(["first starts the server", "first finished", "second starts", "second refused"]);
    expect(fs.readdirSync(path.join(packsPath, "my_bp"))).to.include("manifest.json");
  });

  it("deploys an uploaded pack and keeps the server's links to cached packs", async function () {
    const { server, packsPath } = createServer();
    // ServerManager links the packs a world references (such as the Creator Tools in-game pack) from its cache.
    linkOrSkip(this, outside, path.join(packsPath, "cached_bp"));
    const pack = await upload({
      "behavior_packs/my_bp/manifest.json": manifest("mine", "2"),
      "behavior_packs/my_bp/items/thing.json": "{}",
    });

    await server.deploy(pack.rootFolder, false, false);

    expect(fs.readdirSync(path.join(packsPath, "my_bp")).sort()).to.deep.equal(["items", "manifest.json"]);
    expect(fs.lstatSync(path.join(packsPath, "cached_bp")).isSymbolicLink()).to.equal(true);
    expect(fs.readdirSync(outside)).to.deep.equal(["keep.json"]);
  });

  it("refuses an upload that would write through a link in the server's packs folder, before clearing it", async function () {
    // The link's name in the upload's development_behavior_packs, or at the root of a pack with no folder of its own.
    const uploads: { [name: string]: string }[] = [
      {
        "behavior_packs/my_bp/manifest.json": manifest("mine", "3"),
        "development_behavior_packs/cached_bp/keep.json": "replaced",
      },
      { "manifest.json": manifest("root", "8"), "cached_bp/keep.json": "replaced" },
    ];

    for (const entries of uploads) {
      const { server, packsPath } = createServer();
      fs.mkdirSync(path.join(packsPath, "earlier_bp"), { recursive: true });
      fs.writeFileSync(path.join(packsPath, "earlier_bp", "manifest.json"), "{}");
      linkOrSkip(this, outside, path.join(packsPath, "cached_bp"));

      await expectRejection(
        server.deploy((await upload(entries)).rootFolder, false, false),
        `"cached_bp" is a link to other content on this server`
      );
      expect(server.status).to.equal(DedicatedServerStatus.stopped);
      expect(fs.readdirSync(path.join(packsPath, "earlier_bp"))).to.deep.equal(["manifest.json"]);
      expect(fs.readFileSync(path.join(outside, "keep.json"), "utf8")).to.equal(OUTSIDE);
      fs.rmSync(path.join(tempRoot, "server"), { recursive: true });
    }

    expect(fs.readdirSync(outside)).to.deep.equal(["keep.json"]);
  });

  it("refuses to deploy into a server whose packs or worlds folder is a link, before clearing anything", async function () {
    for (const linked of ["development_behavior_packs", "worlds"]) {
      const { server } = createServer();
      // The resource packs folder isn't linked, so it shows whether anything was cleared.
      const earlierPack = path.join(tempRoot, "server", "development_resource_packs", "earlier_rp");
      fs.mkdirSync(earlierPack, { recursive: true });
      fs.rmSync(path.join(tempRoot, "server", linked), { recursive: true, force: true });
      linkOrSkip(this, outside, path.join(tempRoot, "server", linked));
      const pack = await upload({ "behavior_packs/my_bp/manifest.json": manifest("mine", "6") });

      await expectRejection(server.deploy(pack.rootFolder, false, false), "it's a symbolic link");
      expect(fs.readdirSync(outside)).to.deep.equal(["keep.json"]);
      expect(fs.existsSync(earlierPack)).to.equal(true);
      fs.rmSync(path.join(tempRoot, "server"), { recursive: true });
    }
  });

  it("doesn't write what a refused deploy copied when the next deploy saves, and reads those files from disk", async function () {
    const { server, packsPath } = createServer();
    fs.mkdirSync(path.join(packsPath, "a_bp"));
    fs.writeFileSync(path.join(packsPath, "a_bp", "existing.json"), "on disk");
    fs.mkdirSync(path.join(packsPath, "b_bp"));
    linkOrSkip(this, outside, path.join(packsPath, "b_bp", "sub"));
    // a_bp is copied, then b_bp/sub is refused: deploys write files only when they finish.
    const refused = await upload({
      "development_behavior_packs/a_bp/existing.json": "refused",
      "development_behavior_packs/a_bp/refused.json": "{}",
      "development_behavior_packs/b_bp/sub/y.json": "{}",
    });

    await expectRejection(server.deploy(refused.rootFolder, true, false), "it's a symbolic link");
    await server.deploy((await upload({ "development_behavior_packs/c_bp/next.json": "{}" })).rootFolder, true, false);

    expect(fs.existsSync(path.join(packsPath, "c_bp", "next.json"))).to.equal(true);
    expect(fs.existsSync(path.join(packsPath, "a_bp", "refused.json"))).to.equal(false);
    expect(fs.readFileSync(path.join(packsPath, "a_bp", "existing.json"), "utf8")).to.equal("on disk");
    const existing = server.behaviorPacksFolder!.folders["a_bp"]!.files["existing.json"]!;
    await existing.loadContent(false);
    expect(existing.content).to.equal("on disk");
    expect(fs.readdirSync(outside)).to.deep.equal(["keep.json"]);
  });

  /** A project on disk at tempRoot/project, with the files given. */
  async function projectWith(files: { [relativePath: string]: string | Uint8Array }) {
    const projectPath = path.join(tempRoot, "project");

    for (const relativePath in files) {
      fs.mkdirSync(path.dirname(path.join(projectPath, relativePath)), { recursive: true });
      fs.writeFileSync(path.join(projectPath, relativePath), files[relativePath]);
    }

    const project = new Project(env.creatorTools, "containment", null);
    project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
    project.localFolderPath = projectPath + path.sep;
    await project.inferProjectItemsFromFiles();

    return project;
  }

  it("mct deploy doesn't write a pack through a link in the target folder", async function () {
    const target = path.join(tempRoot, "target");
    fs.mkdirSync(path.join(target, "development_behavior_packs"), { recursive: true });
    linkOrSkip(this, outside, path.join(target, "development_behavior_packs", "my_bp"));
    const project = await projectWith({ "behavior_packs/my_bp/manifest.json": manifest("mine", "4") });
    const context = createMockContext({
      mode: "folder",
      outputFolder: target,
      projects: [project],
      projectCount: 1,
      creatorTools: env.creatorTools,
    });

    await expectRejection(deployCommand.execute(context), "it's a symbolic link");
    expect(fs.readdirSync(outside)).to.deep.equal(["keep.json"]);
  });

  it("mct deploy retail follows a moved development_behavior_packs in com.mojang, but a folder target doesn't", async function () {
    const target = path.join(tempRoot, "target");
    const moved = path.join(tempRoot, "moved_packs");
    fs.mkdirSync(target);
    fs.mkdirSync(moved);
    linkOrSkip(this, moved, path.join(target, "development_behavior_packs"));
    const project = await projectWith({ "behavior_packs/my_bp/manifest.json": manifest("mine", "9") });
    // com.mojang is the target folder here.
    Object.defineProperty(env.creatorTools.local!, "minecraftPath", { value: target, configurable: true });
    scope.defer(() => {
      delete (env.creatorTools.local as any).minecraftPath;
    });
    const contextFor = (mode: string) =>
      createMockContext({
        mode,
        outputFolder: target,
        projects: [project],
        projectCount: 1,
        creatorTools: env.creatorTools,
      });

    await expectRejection(deployCommand.execute(contextFor("folder")), "it's a symbolic link");
    expect(fs.readdirSync(moved)).to.deep.equal([]);

    await deployCommand.execute(contextFor("retail"));
    expect(fs.readdirSync(path.join(moved, "my_bp"))).to.include("manifest.json");
  });

  it("refuses a pack whose archive name, without its extension, can't be a folder name", async function () {
    // A ZIP accepts " ...mcpack" (no name starts with ".."), and the pack's folder would be named " ..".
    const project = await projectWith({
      "addon.mcaddon": await zipOf({ " ...mcpack": await zipOf({ "manifest.json": manifest("archived", "5") }) }),
    });
    const target = NodeStorage.createConfined(path.join(tempRoot, "target"));

    await expectRejection(
      ProjectExporter.deployProject(env.creatorTools, project, target.rootFolder),
      `Can't deploy the behavior pack: " .." can't be used as a file or folder name`
    );
    expect(fs.existsSync(path.join(tempRoot, "target"))).to.equal(false);
  });

  it("deploys a project whose name can't be a folder name, under a safe version of it", async function () {
    const project = await projectWith({
      "behavior_packs/my_bp/manifest.json": manifest("mine", "7"),
      "resource_packs/my_rp/manifest.json": JSON.stringify({
        format_version: 2,
        header: { name: "rp", uuid: "77777777-3333-4333-8333-333333333333", version: [1, 0, 0] },
        modules: [{ type: "resources", uuid: "77777777-4444-4444-8444-444444444444", version: [1, 0, 0] }],
      }),
    });
    const named = new Project(env.creatorTools, "Mob Pack: Halloween", null);
    named.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
    named.localFolderPath = project.localFolderPath;
    await named.inferProjectItemsFromFiles();
    const target = NodeStorage.createConfined(path.join(tempRoot, "target"));

    await ProjectExporter.deployProject(env.creatorTools, named, target.rootFolder);

    const resourcePacks = fs.readdirSync(path.join(tempRoot, "target", "development_resource_packs")).sort();
    expect(resourcePacks).to.have.length(2);
    expect(resourcePacks[0]).to.match(/^Mob Pack_ Halloween_[0-9a-f]{8}$/);
    expect(resourcePacks[1]).to.equal("my_rp");
  });

  it("names world backup and deploy folders safely, without two worlds sharing one", function () {
    expect(ServerManager.getWorldBackupFolderName(undefined)).to.equal("world");
    expect(ServerManager.getWorldBackupFolderName("Survival S2")).to.equal("Survival S2");

    const backupNames = ["..", ".. ", ". ", "Survival: S2", "Survival? S2", "con", "..\\escape"].map((name) =>
      ServerManager.getWorldBackupFolderName(name)
    );

    for (const name of backupNames) {
      expect(SecurityUtilities.isSafePathSegment(name), name).to.equal(true);
    }
    expect(new Set(backupNames).size).to.equal(backupNames.length);

    const date = new Date(2026, 11, 6, 13, 45);
    const later = new Date(2026, 11, 6, 13, 46);
    const long = "é".repeat(127);
    const deployNames = [
      ProjectExporter.getWorldDeployFolderName("World:A", date),
      ProjectExporter.getWorldDeployFolderName("World?A", date),
      ProjectExporter.getWorldDeployFolderName(long, date),
      ProjectExporter.getWorldDeployFolderName(long, later),
    ];

    for (const name of deployNames) {
      expect(SecurityUtilities.isSafePathSegment(name), name).to.equal(true);
    }
    expect(new Set(deployNames).size).to.equal(deployNames.length);
  });

  it("replaces a saved deploy world ID that can't name a folder", function () {
    const project = new Project(env.creatorTools, "worldid", null);

    project.deployWorldId = "my-test-world";
    expect(project.deployWorldId).to.equal("my-test-world");

    project.deployWorldId = "../../escape";
    expect(project.deployWorldId).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });
});
