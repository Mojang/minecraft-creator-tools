/**
 * ProjectNameAndVersionTest - Checks the project's name and version settings, which the project property editor
 * applies through ProjectUtilities.applyName and applyVersion.
 *
 *   - applyVersion writes the version into the default pack manifests' header.version, keeping each version's
 *     format and the creator's comments, and moves dependencies and world pack references that matched the old
 *     version. A reference to another version, another pack's own version, a world's own copy of the pack and its
 *     references to it, and archives in the project are left alone, and a world that has loaded its pack list doesn't
 *     write the old list back. The version is saved with the project's settings.
 *   - applyName changes only the name: the title and manifests stay as they are, and storageName (and so the
 *     project's files and CreatorTools.getProjectByStorageName) keeps the original name. The new name is saved with the
 *     project's settings, and a blank name is ignored.
 *   - Lowering the version also moves an older reference the new version would be too old for, and nothing changes
 *     when the default packs aren't in the same package (one inside an archive, or in a world the other isn't in).
 *   - A version change that fails before anything is written, or meets an invalid default manifest, is undone, and a
 *     file whose save failed is written before an export copies the packs, or by the next change.
 *   - A browser save that fails is reported, and making the same rename or version change again writes it.
 *   - A world generated with references to the packs waits for pending version changes, including ones queued
 *     while it waits, so it doesn't reference a version that is then refused, and a version change waits for an
 *     export that's copying the packs, which records the versions it copied.
 *   - A pack UUID change finishes writing its manifests before an export copies them.
 *   - Reading the settings for the home page's project list while an edit is still saving doesn't undo the edit.
 */

import { assert } from "chai";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import ProjectUtilities, { ICommittedDefaultPacks } from "../app/ProjectUtilities";
import ProjectExporter, { FolderDeploy } from "../app/ProjectExporter";
import ProjectBuild from "../app/ProjectBuild";
import { ProjectEditPreference } from "../app/IProjectData";
import ZipStorage from "../storage/ZipStorage";
import IFile from "../storage/IFile";
import IStorage from "../storage/IStorage";
import BrowserStorage from "../storage/BrowserStorage";
import { failNextWrite, releaseMemoryLocalForage, storedKeys, useMemoryLocalForage } from "./MemoryLocalForage";
import TestPaths, { ITestEnvironment } from "./TestPaths";
import { archiveBytes } from "./validationRulePairs/PairFixtureBuilders";
import MCWorld from "../minecraft/MCWorld";

let env: ITestEnvironment | undefined;

(async () => {
  env = await TestPaths.createTestEnvironment();
})();

const defaultBpUuid = "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7f01";
const otherBpUuid = "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7f02";
const defaultRpUuid = "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7f03";
const comment = "// creator comment that must survive edits";
const originalName = "Original Name";

const behaviorManifestText = `{
  ${comment}
  "format_version": 2,
  "header": { "name": "Original BP", "description": "BP", "uuid": "${defaultBpUuid}", "version": [1, 0, 0], "min_engine_version": [1, 21, 0] },
  "modules": [{ "type": "data", "uuid": "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7faa", "version": [1, 0, 0] }],
  "dependencies": [
    { "uuid": "${defaultRpUuid}", "version": [1, 0, 0] },
    { "module_name": "@minecraft/server", "version": "2.0.0" }
  ]
}`;

// a world that applies the default behavior pack, and another release of it
const worldBehaviorPacksText = JSON.stringify([
  { pack_id: defaultBpUuid, version: [1, 0, 0] },
  { pack_id: defaultBpUuid, version: [0, 9, 0] },
]);

// a format 3 style manifest, with string versions
const resourceManifestText = `{
  "format_version": 3,
  "header": { "name": "Original RP", "description": "RP", "uuid": "${defaultRpUuid}", "version": "1.0.0", "min_engine_version": "1.21.0" },
  "modules": [{ "type": "resources", "uuid": "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7fbb", "version": "1.0.0" }],
  "dependencies": [{ "uuid": "${defaultBpUuid}", "version": "1.0.0" }]
}`;

const otherBehaviorManifestText = `{
  "format_version": 2,
  "header": { "name": "Other BP", "description": "Other", "uuid": "${otherBpUuid}", "version": [1, 0, 0], "min_engine_version": [1, 21, 0] },
  "modules": [{ "type": "data", "uuid": "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7fcc", "version": [1, 0, 0] }],
  "dependencies": [{ "uuid": "${defaultBpUuid}", "version": [1, 0, 0] }]
}`;

interface ITestProject {
  project: Project;
  preferencesFile: IFile;
  bpManifest: IFile;
  rpManifest: IFile;
  otherBpManifest: IFile;
  worldBehaviorPacks: IFile;
  snapshotWorldPacks: IFile;
  snapshotBpManifest: IFile;
}

async function createTestProject(
  editPreference: ProjectEditPreference,
  storage: IStorage = new ZipStorage(),
  preferencesStorage: IStorage = new ZipStorage(),
  moreFiles: { [path: string]: string } = {}
): Promise<ITestProject> {
  assert(env, "Test environment should be initialized");

  const write = async (relativePath: string, content: string | Uint8Array) => {
    const file = await storage.rootFolder.ensureFileFromRelativePath(relativePath);
    file.setContent(content);
    await file.saveContent();
    return file;
  };

  const bpManifest = await write("/behavior_packs/default_bp/manifest.json", behaviorManifestText);
  const rpManifest = await write("/resource_packs/default_rp/manifest.json", resourceManifestText);
  const otherBpManifest = await write("/behavior_packs/other_bp/manifest.json", otherBehaviorManifestText);
  const worldBehaviorPacks = await write("/worlds/test_world/world_behavior_packs.json", worldBehaviorPacksText);
  // a world with its own copy of the default behavior pack, at the version the project had
  const snapshotWorldPacks = await write("/worlds/snapshot_world/world_behavior_packs.json", worldBehaviorPacksText);
  const snapshotBpManifest = await write(
    "/worlds/snapshot_world/behavior_packs/default_bp/manifest.json",
    behaviorManifestText
  );
  await write("/backups/release_bp.mcpack", archiveBytes({ "manifest.json": behaviorManifestText }));

  for (const path in moreFiles) {
    await write(path, moreFiles[path]);
  }

  const preferencesFile = preferencesStorage.rootFolder.ensureFile(originalName + ".json");

  const project = new Project(env.creatorTools, originalName, preferencesFile);
  project.setProjectFolder(storage.rootFolder);
  await project.loadPreferencesAndFolder();

  project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;
  project.editPreference = editPreference;

  await project.inferProjectItemsFromFiles();

  // inference picks whichever behavior pack it scans last; pin the defaults so the other packs are bystanders
  project.defaultBehaviorPackUniqueId = defaultBpUuid;
  project.defaultResourcePackUniqueId = defaultRpUuid;
  project.defaultBehaviorPackFolder = bpManifest.parentFolder;
  project.defaultResourcePackFolder = rpManifest.parentFolder;

  // the settings as they were saved before the test's edits
  await project.saveToFile();

  return {
    project,
    preferencesFile,
    bpManifest,
    rpManifest,
    otherBpManifest,
    worldBehaviorPacks,
    snapshotWorldPacks,
    snapshotBpManifest,
  };
}

/** Reads the manifest inside the project's backup archive. */
async function readArchivedManifest(project: Project) {
  const item = project.getItemsCopy().find((pi) => pi.projectPath?.startsWith("/backups/release_bp.mcpack#/manifest"));
  assert(item, "Expected the archived manifest to be a project item");

  await item.loadFileContent();

  return readJson(item.primaryFile as IFile).json;
}

/** Loads the saved settings into a new Project, as reopening the project does. */
async function reopen(test: ITestProject) {
  assert(env, "Test environment should be initialized");

  const reopened = new Project(env.creatorTools, originalName, test.preferencesFile);
  await reopened.ensurePreferencesLoaded();

  return reopened;
}

function packVersions(packs: { version?: number[] }[] | undefined) {
  return (packs ?? []).map((pack) => pack.version);
}

function readJson(file: IFile) {
  const text = file.content as string;
  return { text, json: JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) };
}

describe("Project name and version", function () {
  it("applyVersion moves the default packs and references to their old version to the new version, and saves it", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);

    // a world that has loaded its pack list keeps its own copy, and writes it back when it saves
    const world = await MCWorld.ensureMCWorldOnFolder(test.worldBehaviorPacks.parentFolder, test.project);
    assert(world, "Expected the world to load");

    // editors showing the files the change rewrites are told before any of them is saved
    const events: string[] = [];
    test.project.onFilesRewritten.subscribe((_project, files) =>
      events.push(
        "rewritten " +
          files
            .map((file) => file.storageRelativePath)
            .sort()
            .join(", ")
      )
    );
    const saveContent = test.bpManifest.saveContent.bind(test.bpManifest);
    test.bpManifest.saveContent = async (force?: boolean) => {
      events.push("saved");
      return saveContent(force);
    };

    // an earlier edit to a manifest the version change touches
    const history = test.bpManifest.parentFolder.storage;
    test.bpManifest.setContent((test.bpManifest.content as string) + "\n");
    assert.isTrue(history.priorVersions.some((priorVersion) => priorVersion.file === test.bpManifest));

    await ProjectUtilities.applyVersion(test.project, 2, 3, 4);
    await world.saveWorldBehaviorPacks();

    // Undo can't take one manifest back to before the version change, which would split it from the others
    assert.isFalse(history.priorVersions.some((priorVersion) => priorVersion.file === test.bpManifest));

    const bp = readJson(test.bpManifest);
    assert.deepEqual(bp.json.header.version, [2, 3, 4]);
    assert.deepEqual(bp.json.dependencies[0].version, [2, 3, 4], "dependency on the default resource pack");
    assert.equal(bp.json.dependencies[1].version, "2.0.0", "a script module dependency isn't a pack version");
    assert.include(bp.text, comment);

    const rp = readJson(test.rpManifest).json;
    assert.equal(rp.header.version, "2.3.4");
    assert.equal(rp.dependencies[0].version, "2.3.4", "dependency on the default behavior pack");

    const otherBp = readJson(test.otherBpManifest).json;
    assert.deepEqual(otherBp.header.version, [1, 0, 0], "another pack keeps its own version");
    assert.deepEqual(otherBp.dependencies[0].version, [2, 3, 4], "another pack's dependency on the default pack");

    const worldPacks = readJson(test.worldBehaviorPacks).json;
    assert.deepEqual(worldPacks[0].version, [2, 3, 4], "a world applying the default pack");
    assert.deepEqual(worldPacks[1].version, [0, 9, 0], "a world reference to another release");

    assert.deepEqual(readJson(test.snapshotBpManifest).json.header.version, [1, 0, 0], "a world's own copy");
    assert.deepEqual(readJson(test.snapshotWorldPacks).json[0].version, [1, 0, 0], "a world using its own copy");
    assert.deepEqual((await readArchivedManifest(test.project)).header.version, [1, 0, 0], "an archive is separate");

    assert.deepEqual(test.project.defaultBehaviorPackVersion, [2, 3, 4]);
    assert.deepEqual(test.project.defaultResourcePackVersion, [2, 3, 4]);

    const reopened = await reopen(test);
    assert.deepEqual([reopened.versionMajor, reopened.versionMinor, reopened.versionPatch], [2, 3, 4]);

    assert.deepEqual(events.slice(0, 2), [
      "rewritten " +
        [test.bpManifest, test.otherBpManifest, test.rpManifest, test.snapshotBpManifest, test.worldBehaviorPacks]
          .map((file) => file.storageRelativePath)
          .sort()
          .join(", "),
      "saved",
    ]);
  });

  it("lowering the version also moves an older reference the new version would be too old for", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);

    await ProjectUtilities.applyVersion(test.project, 0, 5, 0);

    assert.deepEqual(
      readJson(test.worldBehaviorPacks).json.map((reference: { version: number[] }) => reference.version),
      [
        [0, 5, 0],
        [0, 5, 0],
      ]
    );
  });

  it("a version change made while a pack's UUID changes still matches the dependency to the pack", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);
    const newRpUuid = "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7f99";

    // hold the UUID change once it has rewritten the behavior pack's dependency, before it reaches the resource pack
    let saveReached: () => void = () => {};
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (saveReached = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const saveContent = test.bpManifest.saveContent.bind(test.bpManifest);
    test.bpManifest.saveContent = async (force?: boolean) => {
      test.bpManifest.saveContent = saveContent;
      saveReached();
      await gate;
      return saveContent(force);
    };

    const uuidChanged = ProjectUtilities.applyResourcePackUniqueId(test.project, newRpUuid);
    await held;
    const versionChanged = ProjectUtilities.applyVersion(test.project, 0, 5, 0);
    release();
    await Promise.all([uuidChanged, versionChanged]);

    const rp = readJson(test.rpManifest).json.header;
    const dependency = readJson(test.bpManifest).json.dependencies[0];
    assert.equal(rp.uuid, newRpUuid);
    assert.equal(dependency.uuid, newRpUuid);
    assert.equal(rp.version, "0.5.0");
    assert.deepEqual(dependency.version, [0, 5, 0]);
  });

  it("a version change moves the references in every version slice of a pack or world", async () => {
    const slicedManifest = (version: string) =>
      otherBehaviorManifestText
        .replace(otherBpUuid, "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7f97")
        .replace('"version": [1, 0, 0], "min', '"version": ' + version + ', "min')
        .replace(
          `{ "uuid": "${defaultBpUuid}", "version": [1, 0, 0] }`,
          `{ "uuid": "${defaultRpUuid}", "version": "1.0.0" }`
        );
    const worldPackList = JSON.stringify([{ pack_id: defaultBpUuid, version: [1, 0, 0] }]);
    const test = await createTestProject(ProjectEditPreference.editors, undefined, undefined, {
      "/behavior_packs/sliced_bp_1.0.0/manifest.json": slicedManifest("[1, 0, 0]"),
      "/behavior_packs/sliced_bp_1.1.0/manifest.json": slicedManifest("[1, 1, 0]"),
      // two releases of a world, folded into one path: only the older has its own copy of the pack
      "/worlds/vanilla_1.20.0/world_behavior_packs.json": worldPackList,
      "/worlds/vanilla_1.20.0/behavior_packs/default_bp/manifest.json": behaviorManifestText,
      "/worlds/vanilla_1.21.0/world_behavior_packs.json": worldPackList,
    });
    const folder = test.bpManifest.parentFolder.parentFolder!;
    const slices = ["sliced_bp_1.0.0", "sliced_bp_1.1.0"].map((name) => folder.folders[name]!.files["manifest.json"]!);
    assert.equal(
      test.project.getItemsCopy().filter((pi) => pi.projectPath?.startsWith("/behavior_packs/sliced_bp")).length,
      1,
      "Expected the slices to fold into one item"
    );

    await ProjectUtilities.applyVersion(test.project, 0, 5, 0);

    assert.deepEqual(
      slices.map((slice) => readJson(slice).json.dependencies[0].version),
      ["0.5.0", "0.5.0"]
    );
    assert.deepEqual(
      slices.map((slice) => readJson(slice).json.header.version),
      [
        [1, 0, 0],
        [1, 1, 0],
      ]
    );
    const worlds = test.worldBehaviorPacks.parentFolder.parentFolder!;
    assert.deepEqual(
      ["vanilla_1.20.0", "vanilla_1.21.0"].map(
        (name) => readJson(worlds.folders[name]!.files["world_behavior_packs.json"]!).json[0].version
      ),
      [
        [1, 0, 0],
        [0, 5, 0],
      ],
      "a world using its own copy keeps its reference, and the other world's moves with the project's pack"
    );

    const foldedPathFile = folder.folders["sliced_bp"]?.files["manifest.json"];
    assert.isFalse(!!foldedPathFile?.content, "no manifest is written at the folded item's own path");
  });

  it("a default pack manifest no project item stands for keeps the world it's in", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);
    const worldRpManifest =
      await test.snapshotBpManifest.parentFolder.parentFolder!.parentFolder!.ensureFileFromRelativePath(
        "/resource_packs/default_rp/manifest.json"
      );
    worldRpManifest.setContent(resourceManifestText);
    await test.project.inferProjectItemsFromFiles(true);

    // the world's own packs are the defaults, and the behavior pack's manifest was recreated after inference
    const bpItem = test.project.getItemsCopy().find((pi) => pi.primaryFile === test.snapshotBpManifest);
    assert(bpItem, "Expected the world's behavior pack manifest to be a project item");
    assert(
      test.project.getItemsCopy().some((pi) => pi.primaryFile === worldRpManifest && pi.isInWorld),
      "Expected the world's resource pack manifest to be a project item in the world"
    );
    test.project.removeItem(bpItem);
    test.project.defaultBehaviorPackFolder = test.snapshotBpManifest.parentFolder;
    test.project.defaultResourcePackFolder = worldRpManifest.parentFolder;

    await ProjectUtilities.applyVersion(test.project, 0, 5, 0);

    const bp = readJson(test.snapshotBpManifest).json;
    assert.deepEqual(bp.header.version, [0, 5, 0]);
    assert.deepEqual(bp.dependencies[0].version, [0, 5, 0], "the dependency on the world's resource pack");
    assert.equal(readJson(worldRpManifest).json.header.version, "0.5.0");
    assert.deepEqual(readJson(test.bpManifest).json.header.version, [1, 0, 0], "the project's own pack is separate");
  });

  it("a pack UUID change in summarized mode finishes writing its manifests before an export copies them", async () => {
    const test = await createTestProject(ProjectEditPreference.summarized);
    const newBpUuid = "7d2e1f3a-8b9c-4d0e-a1f2-3b4c5d6e7f98";
    const events: string[] = [];

    // hold the save of the world's copy of the pack, which the change makes after the default pack's own
    let saveReached: () => void = () => {};
    let releaseSave: () => void = () => {};
    const reached = new Promise<void>((resolve) => (saveReached = resolve));
    const released = new Promise<void>((resolve) => (releaseSave = resolve));
    const saveContent = test.snapshotBpManifest.saveContent.bind(test.snapshotBpManifest);
    test.snapshotBpManifest.saveContent = async (force?: boolean) => {
      test.snapshotBpManifest.saveContent = saveContent;
      saveReached();
      await released;
      events.push("manifest saved");
      return saveContent(force);
    };

    let changeFinished = false;
    const changed = ProjectUtilities.applyBehaviorPackUniqueId(test.project, newBpUuid).then(
      () => (changeFinished = true)
    );
    await reached;
    const copied = ProjectUtilities.holdManifests(test.project, async (packs) => {
      events.push("copy started");
      return packs.behaviorPackUniqueId;
    });

    // let everything run that can while the save is held
    await new Promise((resolve) => setImmediate(resolve));
    assert.isFalse(changeFinished, "the change waits for its manifest saves");
    assert.deepEqual(events, []);

    releaseSave();
    await changed;

    assert.equal(await copied, newBpUuid);
    assert.deepEqual(events, ["manifest saved", "copy started"]);
    assert.equal(readJson(test.snapshotBpManifest).json.header.uuid, newBpUuid);
  });

  it("applyVersion changes nothing when the default packs aren't in the same package", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);
    const archived = test.project
      .getItemsCopy()
      .find((pi) => pi.projectPath?.startsWith("/backups/release_bp.mcpack#/manifest"));
    assert(archived?.primaryFile, "Expected the archived manifest to be a project item");

    // a behavior pack inside an archive, or in a world while the resource pack isn't
    for (const defaultBehaviorPackFolder of [archived.primaryFile.parentFolder, test.snapshotBpManifest.parentFolder]) {
      test.project.defaultBehaviorPackFolder = defaultBehaviorPackFolder;
      const before = [test.bpManifest, test.rpManifest, test.snapshotBpManifest].map((file) => file.content);

      let error: unknown;
      await ProjectUtilities.applyVersion(test.project, 2, 3, 4).catch((e: unknown) => (error = e));

      assert.instanceOf(error, Error);
      assert.deepEqual([test.project.versionMajor, test.project.versionMinor, test.project.versionPatch], [1, 0, 0]);
      assert.deepEqual(
        [test.bpManifest, test.rpManifest, test.snapshotBpManifest].map((file) => file.content),
        before
      );
      assert.deepEqual((await readArchivedManifest(test.project)).header.version, [1, 0, 0]);
    }
  });

  it("a version change that fails before writing is undone, and a failed save is retried before an export", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);

    // a world's pack list can't be read: nothing has been written yet, so the version goes back
    const worldItem = test.project.getItemsCopy().find((pi) => pi.primaryFile === test.worldBehaviorPacks);
    assert(worldItem, "Expected the world's pack list to be a project item");
    const loadFileContent = worldItem.loadFileContent.bind(worldItem);
    worldItem.loadFileContent = async () => {
      throw new Error("can't read");
    };

    // two changes queued one after the other both fail: the version goes back to the one the manifests have
    await Promise.all([
      ProjectUtilities.applyVersion(test.project, 2, 3, 4).catch(() => {}),
      ProjectUtilities.applyVersion(test.project, 3, 0, 0).catch(() => {}),
    ]);
    assert.deepEqual([test.project.versionMajor, test.project.versionMinor, test.project.versionPatch], [1, 0, 0]);
    assert.deepEqual(test.project.defaultBehaviorPackVersion, [1, 0, 0]);
    assert.deepEqual((await reopen(test)).versionMajor, 1);
    worldItem.loadFileContent = loadFileContent;

    // the behavior pack manifest can't be saved once: the next change writes it, though its text already matches
    const saveContent = test.bpManifest.saveContent.bind(test.bpManifest);
    const forcedSaves: (boolean | undefined)[] = [];
    test.bpManifest.saveContent = async (force?: boolean) => {
      forcedSaves.push(force);

      if (forcedSaves.length === 1) {
        throw new Error("can't write");
      }

      return saveContent(force);
    };

    await ProjectUtilities.applyVersion(test.project, 2, 3, 4).catch(() => {});

    // a world that references the packs saves it first, so the stored pack has the version the world requires
    const world = await ProjectExporter.generateBetaApisWorldWithPackRefs(
      test.project,
      "Ref",
      archiveBytes({ "levelname.txt": "Reference World" })
    );

    assert.deepEqual(forcedSaves, [false, true]);
    assert.deepEqual(readJson(test.bpManifest).json.header.version, [2, 3, 4]);
    assert.deepEqual(packVersions(world.worldBehaviorPacks), [[2, 3, 4]]);
  });

  it("a world that references the packs waits for version changes, even ones queued while it waits", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);
    const worldTemplate = archiveBytes({ "levelname.txt": "Reference World" });
    const worldItem = test.project.getItemsCopy().find((pi) => pi.primaryFile === test.worldBehaviorPacks);
    assert(worldItem, "Expected the world's pack list to be a project item");

    // hold each version change at reading a world's pack list, before it writes anything, then let it read or fail
    const loadFileContent = worldItem.loadFileContent.bind(worldItem);
    let readReached: () => void = () => {};
    let finishRead: (fail: boolean) => void = () => {};
    const nextRead = () => new Promise<void>((resolve) => (readReached = resolve));
    worldItem.loadFileContent = async () => {
      const fail = await new Promise<boolean>((resolve) => {
        finishRead = resolve;
        readReached();
      });

      if (fail) {
        throw new Error("can't read");
      }

      return loadFileContent();
    };

    // signals when the world starts waiting to read the packs' versions
    const holdManifests = ProjectUtilities.holdManifests;
    let waitReached: () => void = () => {};
    const waiting = new Promise<void>((resolve) => (waitReached = resolve));
    ProjectUtilities.holdManifests = <T>(project: Project, copy: (packs: ICommittedDefaultPacks) => Promise<T>) => {
      waitReached();
      return holdManifests.call(ProjectUtilities, project, copy) as Promise<T>;
    };

    try {
      const firstRead = nextRead();
      const applied = ProjectUtilities.applyVersion(test.project, 2, 0, 0);
      await firstRead;

      const generation = ProjectExporter.generateBetaApisWorldWithPackRefs(test.project, "Ref", worldTemplate);
      await waiting;

      // a newer change, queued while the world waits for the first, is refused once the first has been made
      const secondRead = nextRead();
      const refused = ProjectUtilities.applyVersion(test.project, 3, 0, 0).catch(() => {});
      finishRead(false);
      await applied;
      await secondRead;
      finishRead(true);
      await refused;

      const world = await generation;
      assert.deepEqual(readJson(test.bpManifest).json.header.version, [2, 0, 0]);
      assert.equal(readJson(test.rpManifest).json.header.version, "2.0.0");
      assert.deepEqual(
        world.worldBehaviorPacks?.map((pack) => pack.pack_id),
        [defaultBpUuid]
      );
      assert.deepEqual(packVersions(world.worldBehaviorPacks), [[2, 0, 0]]);
      assert.deepEqual(packVersions(world.worldResourcePacks), [[2, 0, 0]]);
    } finally {
      ProjectUtilities.holdManifests = holdManifests;
      finishRead(true);
    }
  });

  it("an export records the versions of the packs it copied, as a version change waits for it", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);
    const worldItem = test.project.getItemsCopy().find((pi) => pi.primaryFile === test.worldBehaviorPacks);
    assert(worldItem, "Expected the world's pack list to be a project item");
    const target = new ZipStorage().rootFolder;
    const world = new MCWorld();
    await world.loadFromBytes(archiveBytes({ "levelname.txt": "Export World" }));
    const events: string[] = [];

    // hold the export once it has copied the behavior pack, before it records the pack in the world
    const build = new ProjectBuild(test.project);
    let behaviorPackCopied: () => void = () => {};
    let resumeExport: () => void = () => {};
    const copied = new Promise<void>((resolve) => (behaviorPackCopied = resolve));
    const resume = new Promise<void>((resolve) => (resumeExport = resolve));
    const syncToBehaviorPack = build.syncToBehaviorPack.bind(build);
    build.syncToBehaviorPack = async (folder) => {
      behaviorPackCopied();
      await resume;
      return syncToBehaviorPack(folder);
    };

    // a version change requested meanwhile, which can't read a world's pack list and so is refused
    worldItem.loadFileContent = async () => {
      events.push("version change started");
      throw new Error("can't read");
    };

    const exported = ProjectExporter.deployProjectPacks(
      test.project,
      build,
      target,
      world,
      FolderDeploy.noFolders
    ).then(() => events.push("export done"));
    await copied;
    const refused = ProjectUtilities.applyVersion(test.project, 2, 0, 0).catch(() => {});
    resumeExport();
    await Promise.all([exported, refused]);

    assert.deepEqual(events, ["export done", "version change started"]);
    const copiedBp = await target.getFileFromRelativePath("/default_bp_bp/manifest.json");
    const copiedRp = await target.getFileFromRelativePath("/default_rp_rp/manifest.json");
    assert(copiedBp && copiedRp, "Expected the export to copy both packs");
    assert.deepEqual(readJson(copiedBp).json.header.version, [1, 0, 0]);
    assert.equal(readJson(copiedRp).json.header.version, "1.0.0");
    assert.deepEqual(packVersions(world.worldBehaviorPacks), [[1, 0, 0]]);
    assert.deepEqual(packVersions(world.worldResourcePacks), [[1, 0, 0]]);
  });

  it("applyVersion changes nothing while a default pack's manifest is invalid or missing", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);
    const bpBefore = test.bpManifest.content;

    for (const invalidText of ['{ "header": ', '{ "format_version": 2, "header": { "name": "No UUID" } }']) {
      test.rpManifest.setContent(invalidText);

      let error: unknown;
      await ProjectUtilities.applyVersion(test.project, 2, 3, 4).catch((e: unknown) => (error = e));

      assert.instanceOf(error, Error);
      assert.deepEqual([test.project.versionMajor, test.project.versionMinor, test.project.versionPatch], [1, 0, 0]);
      assert.equal(test.bpManifest.content, bpBefore);
      assert.equal(test.rpManifest.content, invalidText);
    }

    // a default pack folder whose manifest is gone
    const rpItem = test.project.getItemsCopy().find((pi) => pi.primaryFile === test.rpManifest);
    assert(rpItem, "Expected the resource pack manifest to be a project item");
    test.project.removeItem(rpItem);
    // in-memory storage can't delete files, so take the manifest out of its folder's listing
    delete test.rpManifest.parentFolder.files["manifest.json"];

    let missingError: unknown;
    await ProjectUtilities.applyVersion(test.project, 2, 3, 4).catch((e: unknown) => (missingError = e));

    assert.instanceOf(missingError, Error);
    assert.deepEqual([test.project.versionMajor, test.project.versionMinor, test.project.versionPatch], [1, 0, 0]);
    assert.equal(test.bpManifest.content, bpBefore);

    const restoredRp = await test.rpManifest.parentFolder.ensureFileFromRelativePath("/manifest.json");
    restoredRp.setContent(resourceManifestText);
    await ProjectUtilities.applyVersion(test.project, 2, 3, 4);

    assert.equal(readJson(restoredRp).json.header.version, "2.3.4");
    assert.deepEqual(readJson(test.bpManifest).json.header.version, [2, 3, 4]);
  });

  it("a browser save that fails is reported, and making the same change again writes it", async () => {
    // browser storage over an in-memory store
    await useMemoryLocalForage();

    try {
      const test = await createTestProject(
        ProjectEditPreference.editors,
        new BrowserStorage("name-version-project"),
        new BrowserStorage("name-version-settings")
      );
      const persisted = (file: IFile) => String(storedKeys.get(file.fullPath));

      failNextWrite((key) => key === test.preferencesFile.fullPath);
      let error: unknown;
      await ProjectUtilities.applyName(test.project, "Renamed").catch((e: unknown) => (error = e));
      assert.instanceOf(error, Error);
      assert.notInclude(persisted(test.preferencesFile), "Renamed");

      await ProjectUtilities.applyName(test.project, "Renamed");
      assert.include(persisted(test.preferencesFile), "Renamed");

      failNextWrite((key) => key === test.bpManifest.fullPath);
      error = undefined;
      await ProjectUtilities.applyVersion(test.project, 2, 3, 4).catch((e: unknown) => (error = e));
      assert.instanceOf(error, Error);
      assert.include(persisted(test.bpManifest), '"version": [1, 0, 0]');

      await ProjectUtilities.applyVersion(test.project, 2, 3, 4);
      const bp = JSON.parse(persisted(test.bpManifest).replace(/^\s*\/\/.*$/gm, ""));
      assert.deepEqual(bp.header.version, [2, 3, 4]);
      assert.equal(bp.header.uuid, defaultBpUuid);
      assert.include(persisted(test.bpManifest), comment);
      assert.equal(test.project.storageName, originalName);
    } finally {
      releaseMemoryLocalForage();
    }
  });

  it("applyName renames only the project, keeps its storage name, and saves the new name", async () => {
    assert(env, "Test environment should be initialized");

    const test = await createTestProject(ProjectEditPreference.editors);
    const title = test.project.title;
    const bpBefore = test.bpManifest.content;

    await ProjectUtilities.applyName(test.project, "  Renamed Pack ");

    assert.equal(test.project.name, "Renamed Pack");
    assert.equal(test.project.title, title);
    assert.equal(test.project.storageName, originalName);
    assert.equal(test.bpManifest.content, bpBefore, "the name isn't written into the manifests");

    await ProjectUtilities.applyName(test.project, "   ");
    assert.equal(test.project.name, "Renamed Pack", "a blank name is ignored");

    env.creatorTools.projects.push(test.project);
    try {
      assert.equal(env.creatorTools.getProjectByStorageName(originalName), test.project);
      assert.isUndefined(env.creatorTools.getProjectByStorageName("Renamed Pack"));
    } finally {
      env.creatorTools.removeProject(test.project);
    }

    const reopened = await reopen(test);
    assert.equal(reopened.name, "Renamed Pack");
    assert.equal(reopened.title, title);
    assert.equal(reopened.storageName, originalName);
  });

  it("reading the settings for the home page while edits are saving doesn't undo them", async () => {
    const test = await createTestProject(ProjectEditPreference.editors);

    const edits = Promise.all([
      ProjectUtilities.applyVersion(test.project, 2, 3, 4),
      ProjectUtilities.applyName(test.project, "Renamed Pack"),
    ]);

    // what the home page's project list does for every project, including the one just edited
    await test.project.ensurePreferencesLoaded();
    await edits;

    for (const project of [test.project, await reopen(test)]) {
      assert.equal(project.name, "Renamed Pack");
      assert.deepEqual([project.versionMajor, project.versionMinor, project.versionPatch], [2, 3, 4]);
    }
  });
});
