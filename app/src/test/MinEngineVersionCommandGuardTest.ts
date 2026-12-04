// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * min_engine_version is never raised for a behavior pack that has commands, because it also sets the
 * command version they run at. Its older-version finding explains that instead of offering the update,
 * and `mct fix setnewestminengineversion` leaves the pack alone with a warning. A behavior pack without
 * commands in the same in-memory project is the control.
 */

import { assert } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import ZipStorage from "../storage/ZipStorage";
import IFile from "../storage/IFile";
import NodeStorage from "../local/NodeStorage";
import StorageUtilities from "../storage/StorageUtilities";
import ContentIndex from "../core/ContentIndex";
import ProjectInfoItem from "../info/ProjectInfoItem";
import MinEngineVersionManager, {
  engineVersionCommandsNote,
  isEngineVersionHeldForCommands,
  MinEngineVersionManagerTest,
} from "../manager/MinEngineVersionManager";
import { findVersionedCommandFile } from "../manager/EngineVersionCommandGuard";
import { fixCommand } from "../cli/commands/project/FixCommand";
import { MockLogger, createMockContext } from "./stubs/cli/MockCommandContext";
import TestPaths, { ITestEnvironment } from "./TestPaths";
import { TEST_PINNED_MC_VERSION } from "./TestVersionPin";

let env: ITestEnvironment | undefined;

(async () => {
  env = await TestPaths.createTestEnvironment();
})();

function manifestText(uuid: string, formatVersion = 2, minEngineVersion: number[] | string = [1, 14, 0]) {
  return JSON.stringify({
    format_version: formatVersion,
    header: { name: "pack", uuid, version: [1, 0, 0], min_engine_version: minEngineVersion },
    modules: [{ type: "data", uuid: uuid.slice(0, -2) + "bb", version: [1, 0, 0] }],
  });
}

async function createProject() {
  assert(env, "Test environment should be initialized");
  const storage = new ZipStorage();
  const write = async (path: string, content: string) => {
    const file = await storage.rootFolder.ensureFileFromRelativePath(path);
    file.setContent(content);
    await file.saveContent();
    return file;
  };

  const commandsManifest = await write(
    "/behavior_packs/commands_bp/manifest.json",
    manifestText("6d2f1e3a-8b9c-4d5e-af10-3b4c5d6e7f01")
  );
  await write("/behavior_packs/commands_bp/functions/setup.mcfunction", "scoreboard objectives add laps dummy\n");
  const plainManifest = await write(
    "/behavior_packs/plain_bp/manifest.json",
    manifestText("6d2f1e3a-8b9c-4d5e-af10-3b4c5d6e7f02")
  );
  // Already at the target, in format 3's string form: nothing to hold even though it has commands.
  await write(
    "/behavior_packs/current_bp/manifest.json",
    manifestText("6d2f1e3a-8b9c-4d5e-af10-3b4c5d6e7f03", 3, TEST_PINNED_MC_VERSION)
  );
  await write("/behavior_packs/current_bp/functions/tick.mcfunction", "say hi\n");
  await write(
    "/behavior_packs/newer_bp/manifest.json",
    manifestText("6d2f1e3a-8b9c-4d5e-af10-3b4c5d6e7f04", 2, [1, 99, 0])
  );
  await write("/behavior_packs/newer_bp/functions/tick.mcfunction", "say hi\n");

  const project = new Project(env.creatorTools, "engine-version-commands", null);
  project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
  project.setProjectFolder(storage.rootFolder);
  await project.inferProjectItemsFromFiles();
  return { project, commandsManifest, plainManifest };
}

function minEngineVersion(file: IFile) {
  return JSON.parse(file.content as string).header.min_engine_version.join(".");
}

describe("min_engine_version for behavior packs with commands", () => {
  it("explains the older version instead of offering the update", async () => {
    const { project } = await createProject();
    const items = await new MinEngineVersionManager().generate(project, new ContentIndex());
    const older = items.filter(
      (item) => item.generatorIndex === MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorLowerThanCurrent
    );

    const held = older.find((item) => item.projectItemPath?.includes("commands_bp"));
    const plain = older.find((item) => item.projectItemPath?.includes("plain_bp"));
    assert(held && plain, "Both packs should get an older-version finding");
    assert(isEngineVersionHeldForCommands(held.dataObject));
    assert.equal(held.content, "functions/setup.mcfunction");
    assert(held.message?.endsWith(". " + engineVersionCommandsNote("functions/setup.mcfunction")));
    assert(!isEngineVersionHeldForCommands(plain.dataObject));
    assert(!plain.message?.includes("This pack has commands"));

    const newer = items.find(
      (item) => item.generatorIndex === MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorHigherThanCurrent
    );
    assert(newer && isEngineVersionHeldForCommands(newer.dataObject), "A newer pack with commands is held too");
    assert(newer.message?.endsWith(engineVersionCommandsNote("functions/tick.mcfunction", "lower")));

    // The web editor validates in a worker; the held marker must survive its result, as serialized there.
    const itemsByPath = new Map(project.getItemsCopy().map((item) => [item.projectPath!, item]));
    const [heldAgain, plainAgain] = [held, plain].map((item) =>
      ProjectInfoItem.fromSerializable(
        {
          itemType: item.itemType,
          generatorId: item.generatorId,
          generatorIndex: item.generatorIndex,
          message: item.message,
          projectItemStoragePath: item.projectItem?.projectPath ?? undefined,
          data: item.data,
          content: item.content,
        },
        itemsByPath
      )
    );
    assert(isEngineVersionHeldForCommands(heldAgain.dataObject));
    assert.equal(heldAgain.dataObject.iId, undefined);
    assert(!isEngineVersionHeldForCommands(plainAgain.dataObject));
  });

  it("fix keeps the pack's version, warns, and still updates the pack without commands", async () => {
    const { project, commandsManifest, plainManifest } = await createProject();
    const log = new MockLogger();
    const context = createMockContext({
      log,
      subCommand: "setnewestminengineversion",
      projects: [project],
      projectCount: 1,
    });

    await fixCommand.execute(context);

    assert.equal(minEngineVersion(commandsManifest), "1.14.0");
    assert.equal(minEngineVersion(plainManifest), TEST_PINNED_MC_VERSION);
    assert(
      log.hasMessage(
        "warn",
        "behavior_packs/commands_bp/manifest.json: Kept behavior pack min_engine_version at '1.14.0'"
      )
    );
    assert(log.hasMessage("warn", "(in functions/setup.mcfunction)"));
    assert(!log.hasMessage("warn", "current_bp"));
    assert(log.hasMessage("success", "Updated 1 min_engine_version(s)"));
    assert.equal(context.exitCode ?? 0, 0);
  });

  it("treats functions/test/ and subpacks/test/ as content in listings, copies and inference, but not a root test/", async () => {
    const pack = fs.mkdtempSync(path.join(os.tmpdir(), "engine-version-commands-"));
    try {
      fs.mkdirSync(path.join(pack, "functions", "test"), { recursive: true });
      fs.writeFileSync(path.join(pack, "functions", "test", "run.mcfunction"), "say hi\n");
      fs.mkdirSync(path.join(pack, "test"));
      fs.writeFileSync(path.join(pack, "test", "notes.txt"), "not pack content");
      const root = new NodeStorage(pack, "").rootFolder;

      assert.equal(await findVersionedCommandFile(root), "functions/test/run.mcfunction");
      assert.isFalse(root.folders["functions"]!.folders["test"]!.canIgnore);
      assert.isUndefined(root.folders["test"]);

      const copy = new ZipStorage();
      await StorageUtilities.syncFolderTo(root, copy.rootFolder, true, true, false);
      assert.equal(await findVersionedCommandFile(copy.rootFolder), "functions/test/run.mcfunction");

      fs.rmSync(path.join(pack, "functions"), { recursive: true });
      fs.mkdirSync(path.join(pack, "subpacks", "test", "functions"), { recursive: true });
      fs.writeFileSync(path.join(pack, "subpacks", "test", "functions", "run.mcfunction"), "say hi\n");
      assert.equal(
        await findVersionedCommandFile(new NodeStorage(pack, "").rootFolder),
        "subpacks/test/functions/run.mcfunction"
      );
    } finally {
      fs.rmSync(pack, { recursive: true, force: true });
    }
  });
});
