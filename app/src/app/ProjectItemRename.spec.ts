// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { strict as assert } from "assert";
import CreatorTools from "./CreatorTools";
import Project, { FolderContext } from "./Project";
import { ProjectFocus } from "./IProjectData";
import { ProjectItemType } from "./IProjectItemData";
import BrowserStorage from "../storage/BrowserStorage";
import ZipStorage from "../storage/ZipStorage";
import {
  failNextWrite,
  holdNextWrite,
  releaseMemoryLocalForage,
  useMemoryLocalForage,
} from "../test/MemoryLocalForage";
import TestPaths from "../test/TestPaths";
import ProjectItemInference from "./ProjectItemInference";

const PROJECT_NAME = "renames";
const SCRIPT = "import { world } from '@minecraft/server';\n";

function openCreatorTools() {
  return new CreatorTools(new BrowserStorage("prefs"), new BrowserStorage("projects"), [], null, null, null, null);
}

/** Creates the test project with saved scripts, as a user would before renaming one. */
async function createProject(scripts: string[]): Promise<Project> {
  const project = await openCreatorTools().createNewProject(
    PROJECT_NAME,
    undefined,
    undefined,
    undefined,
    ProjectFocus.general,
    false
  );
  const projectFolder = await project.ensureProjectFolder();

  for (const script of scripts) {
    (await projectFolder.ensureFileFromRelativePath(script)).setContent(SCRIPT);
  }

  await project.inferProjectItemsFromFiles(true);
  await project.save();

  return project;
}

/** Opens the project as a newly loaded page would. */
async function reopenProject(): Promise<Project> {
  const creatorTools = openCreatorTools();

  await creatorTools.load();

  const project = creatorTools.projects.find((candidate) => candidate.name === PROJECT_NAME);
  assert.ok(project, "the project wasn't found");

  await project.ensureInflated();
  await project.inferProjectItemsFromFiles();

  return project;
}

function scriptPaths(project: Project) {
  return project.items
    .map((item) => item.projectPath)
    .filter((path) => path?.endsWith(".ts"))
    .sort();
}

describe("Renaming an item in a browser-storage project", () => {
  before(async () => {
    // Sets up the host services a project needs, such as creating ids.
    await TestPaths.createTestEnvironment();
  });

  beforeEach(async () => {
    await useMemoryLocalForage();
  });

  after(() => {
    releaseMemoryLocalForage();
  });

  const renames: { title: string; rename: (project: Project) => Promise<unknown>; renamedPath: string }[] = [
    {
      title: "a script",
      rename: (project) => project.getItemByProjectPath("/scripts/main.ts")!.rename("renamed"),
      renamedPath: "/scripts/renamed.ts",
    },
    {
      title: "a script's file from the file view",
      rename: async (project) =>
        project.moveFile(
          (await project.projectFolder!.getFileFromRelativePath("/scripts/main.ts"))!,
          project.projectFolder!.storageRelativePath + "scripts/renamed.ts"
        ),
      renamedPath: "/scripts/renamed.ts",
    },
    {
      title: "the folder of a script",
      rename: async (project) =>
        (await project.projectFolder!.ensureFolderFromRelativePath("/scripts/")).rename("code"),
      renamedPath: "/code/main.ts",
    },
  ];

  for (const { title, rename, renamedPath } of renames) {
    it(`leaves one item after renaming ${title}, which reopens with its content before the project is saved`, async () => {
      await createProject(["/scripts/main.ts"]);

      // Reopened, so the item isn't bound to its file until something loads it.
      const project = await reopenProject();
      const item = project.getItemByProjectPath("/scripts/main.ts");

      await rename(project);

      // Inference finds the renamed file's existing item rather than adding a second one.
      await project.inferProjectItemsFromFiles(true);
      assert.deepEqual(scriptPaths(project), [renamedPath]);
      assert.equal(project.getItemByProjectPath(renamedPath), item);

      const reopened = await reopenProject();
      const reopenedItem = reopened.getItemByProjectPath(renamedPath);

      assert.deepEqual(scriptPaths(reopened), [renamedPath]);
      await reopenedItem?.loadContent();
      assert.equal(reopenedItem?.primaryFile?.content, SCRIPT);
    });
  }

  const deletes: { title: string; remove: (project: Project) => Promise<unknown> }[] = [
    { title: "a script", remove: (project) => project.getItemByProjectPath("/scripts/main.ts")!.deleteItem() },
    {
      title: "a script's file from the file view",
      remove: async (project) =>
        project.deleteFile((await project.projectFolder!.getFileFromRelativePath("/scripts/main.ts"))!),
    },
  ];

  for (const { title, remove } of deletes) {
    it(`leaves no item after deleting ${title}, before or after reopening`, async () => {
      const project = await createProject(["/scripts/main.ts", "/scripts/other.ts"]);

      await remove(project);

      assert.deepEqual(scriptPaths(project), ["/scripts/other.ts"]);
      assert.deepEqual(scriptPaths(await reopenProject()), ["/scripts/other.ts"]);
    });
  }

  it("refuses to delete or rename through a removed item, leaving a newer file at its path alone", async () => {
    await createProject(["/scripts/main.ts"]);

    // Reopened, so the item isn't bound to a file object and would find one by its path.
    const project = await reopenProject();
    const removedItem = project.getItemByProjectPath("/scripts/main.ts")!;

    await project.deleteFile((await project.projectFolder!.getFileFromRelativePath("/scripts/main.ts"))!);
    (await project.projectFolder!.ensureFileFromRelativePath("/scripts/main.ts")).setContent("replacement");
    await project.inferProjectItemsFromFiles(true);
    await project.save();

    await assert.rejects(removedItem.deleteItem(), /no longer in the project/);
    await assert.rejects(removedItem.rename("renamed"), /no longer in the project/);

    const reopened = await reopenProject();
    const item = reopened.getItemByProjectPath("/scripts/main.ts");

    assert.deepEqual(scriptPaths(reopened), ["/scripts/main.ts"]);
    await item?.loadContent();
    assert.equal(item?.primaryFile?.content, "replacement");
  });

  const midRenameInferences = [
    { ...renames[0], isReopened: false },
    { ...renames[2], isReopened: false },
    { ...renames[2], title: "the folder of a script nothing has opened since reopening", isReopened: true },
  ];

  for (const { title, rename, renamedPath, isReopened } of midRenameInferences) {
    it(`leaves one item when inference finds the script while ${title} is being renamed`, async () => {
      let project = await createProject(["/scripts/main.ts"]);

      if (isReopened) {
        project = await reopenProject();
      }

      const item = project.getItemByProjectPath("/scripts/main.ts")!;
      const file = (await project.projectFolder!.getFileFromRelativePath("/scripts/main.ts"))!;

      // Hold the rename after the file has its new path in memory, but before the item follows it.
      const oldKeyRemoval = holdNextWrite((key) => key.endsWith("/scripts/main.ts"));
      const renamed = rename(project);
      const releaseRemoval = await oldKeyRemoval;

      project.ensureItemFromFile(file, ProjectItemType.ts, FolderContext.unknown);
      releaseRemoval();
      await renamed;
      // A folder rename saves the item list without waiting for it; this waits for a save of it.
      await project.persistItemList();

      assert.deepEqual(scriptPaths(project), [renamedPath]);
      assert.equal(project.getItemByProjectPath(renamedPath), item);
      assert.deepEqual(scriptPaths(await reopenProject()), [renamedPath]);
    });
  }

  it("binds an item opened while its folder is being renamed to the file at its new path", async () => {
    await createProject(["/scripts/main.ts"]);

    // Reopened, so the item finds its file by its path when it's opened.
    const project = await reopenProject();
    const item = project.getItemByProjectPath("/scripts/main.ts")!;
    const oldKeyRemoval = holdNextWrite((key) => key.endsWith("/scripts/main.ts"));
    const renamed = (await project.projectFolder!.ensureFolderFromRelativePath("/scripts/")).rename("code");
    const releaseRemoval = await oldKeyRemoval;
    const opened = item.loadContent();
    releaseRemoval();
    await renamed;
    await opened;

    item.primaryFile!.setContent(SCRIPT + "// edited\n");
    await project.save();

    const reopened = await reopenProject();
    const reopenedItem = reopened.getItemByProjectPath("/code/main.ts");
    assert.deepEqual(scriptPaths(reopened), ["/code/main.ts"]);
    await reopenedItem?.loadContent();
    assert.equal(reopenedItem?.primaryFile?.content, SCRIPT + "// edited\n");
  });

  for (const { renamesIndexedItem, deletes } of [
    { renamesIndexedItem: true, deletes: false },
    { renamesIndexedItem: false, deletes: false },
    { renamesIndexedItem: true, deletes: true },
  ]) {
    const which = renamesIndexedItem ? "indexed" : "other";

    it(`keeps one item per file when the ${which} one of two scripts whose paths differ only in case is ${deletes ? "deleted" : "renamed"}`, async () => {
      await createProject(["/other/main.ts", "/Pack/main.ts"]);

      // Reopened, so neither item is bound to its file.
      const project = await reopenProject();
      await (await project.projectFolder!.ensureFolderFromRelativePath("/other/")).rename("pack");
      await project.persistItemList();

      assert.deepEqual(scriptPaths(project), ["/Pack/main.ts", "/pack/main.ts"]);
      assert.deepEqual(scriptPaths(await reopenProject()), ["/Pack/main.ts", "/pack/main.ts"]);

      // The path index ignores case, so it has only one of the two.
      const indexedPath = project.getItemByProjectPath("/pack/main.ts")!.projectPath!;
      const path = renamesIndexedItem
        ? indexedPath
        : indexedPath === "/pack/main.ts"
          ? "/Pack/main.ts"
          : "/pack/main.ts";
      const otherPath = path === "/pack/main.ts" ? "/Pack/main.ts" : "/pack/main.ts";
      const renamedPath = path.replace("main.ts", "renamed.ts");
      const file = (await project.projectFolder!.getFileFromRelativePath(path))!;

      if (deletes) {
        await project.deleteFile(file);
        await project.inferProjectItemsFromFiles(true);
        assert.deepEqual(scriptPaths(project), [otherPath]);
        assert.deepEqual(scriptPaths(await reopenProject()), [otherPath]);
        return;
      }

      // Inference finds the file at its new path while the rename finishes.
      const oldKeyRemoval = holdNextWrite((key) => key.endsWith(path));
      const renamed = project.moveFile(file, project.projectFolder!.storageRelativePath + renamedPath.substring(1));
      const releaseRemoval = await oldKeyRemoval;
      project.ensureItemFromFile(file, ProjectItemType.ts, FolderContext.unknown);
      releaseRemoval();
      await renamed;

      await project.inferProjectItemsFromFiles(true);
      assert.deepEqual(scriptPaths(project), [otherPath, renamedPath].sort());
      assert.deepEqual(scriptPaths(await reopenProject()), [otherPath, renamedPath].sort());

      // Its item is still found by its file, to delete it.
      await project.deleteFile((await project.projectFolder!.getFileFromRelativePath(renamedPath))!);
      assert.deepEqual(scriptPaths(project), [otherPath]);
    });
  }

  const filesReadByInference: {
    title: string;
    folderPath: string;
    fileName: string;
    content: string;
    newFolderPath?: string;
  }[] = [
    { title: "a JSON file", folderPath: "/docs/", fileName: "data.json", content: "{}", newFolderPath: "/notices/" },
    { title: "a JSON file", folderPath: "/docs/", fileName: "data.json", content: "{}" },
    {
      title: "a pack manifest",
      folderPath: "/behavior_packs/bp/",
      fileName: "manifest.json",
      content: JSON.stringify({
        format_version: 2,
        header: { name: "bp", uuid: "1d0b5c33-3a5e-4d6b-8b1f-0b4d1b6a7c11", version: [1, 0, 0] },
        modules: [{ type: "data", uuid: "2e1c6d44-4b6f-4e7c-9c2a-1c5e2c7b8d22", version: [1, 0, 0] }],
      }),
      newFolderPath: "/behavior_packs/renamed/",
    },
  ];

  for (const { title, folderPath, fileName, content, newFolderPath } of filesReadByInference) {
    const change = newFolderPath ? "whose folder was renamed" : "deleted";

    it(`leaves out ${title} ${change} while inference read it`, async () => {
      const project = await createProject(["/scripts/main.ts"]);
      const file = await project.projectFolder!.ensureFileFromRelativePath(folderPath + fileName);
      file.setContent(content);
      await project.projectFolder!.saveAll();

      // As if the project had just been opened, and the file's content not read yet.
      file.lastLoadedOrSaved = null;
      file.modified = null;

      // Inference reads the file's content, which waits for the rename or delete.
      const folder = await project.projectFolder!.ensureFolderFromRelativePath(folderPath);
      const commitStarted = holdNextWrite(
        (key) => key === (newFolderPath ? folder.parentFolder!.fullPath : folder.fullPath) + "/"
      );
      const changed = newFolderPath ? folder.rename(newFolderPath.split("/").at(-2)!) : file.deleteThisFile();
      const releaseCommit = await commitStarted;
      const inferred = ProjectItemInference.inferProjectItemsFromFolder(
        project,
        folder,
        "",
        FolderContext.unknown,
        undefined,
        false,
        project.projectFolder!,
        1
      );
      releaseCommit();
      await changed;
      await inferred;

      const filePaths = () =>
        project.items
          .map((item) => item.projectPath)
          .filter((path) => path === folderPath + fileName || path === newFolderPath + fileName);

      assert.deepEqual(filePaths(), []);
      await project.inferProjectItemsFromFiles(true);
      assert.deepEqual(filePaths(), newFolderPath ? [newFolderPath + fileName] : []);
    });
  }

  it("keeps variants' paths in step with their files, and refuses '#' in new names", async () => {
    const project = await createProject(["/scripts/main.ts"]);
    const root = project.projectFolder!.storageRelativePath;
    const variantFile = await project.projectFolder!.ensureFileFromRelativePath("/scripts/variant.ts");
    variantFile.setContent(SCRIPT);
    await project.projectFolder!.saveAll();

    const item = project.getItemByProjectPath("/scripts/main.ts")!;
    item.ensureVariant("sub").projectPath = "/scripts/variant.ts";

    // A variant's path follows its file, also when the file's folder is renamed.
    await project.moveFile(variantFile, root + "scripts/moved.ts");
    assert.equal(item.itemData.variants?.["sub"]?.projectPath, "/scripts/moved.ts");
    await (await project.projectFolder!.ensureFolderFromRelativePath("/scripts/")).rename("code");
    assert.equal(item.itemData.variants?.["sub"]?.projectPath, "/code/moved.ts");

    // Item paths use '#' to mark a file inside an archive.
    await assert.rejects(item.rename("main#2"), /'#'/);
    await assert.rejects(project.moveFile(item.primaryFile!, root + "code/main#2.ts"), /'#'/);
  });

  const manifest = JSON.stringify({
    format_version: 2,
    header: { name: "bp", uuid: "1d0b5c33-3a5e-4d6b-8b1f-0b4d1b6a7c11", version: [1, 0, 0] },
    modules: [{ type: "data", uuid: "2e1c6d44-4b6f-4e7c-9c2a-1c5e2c7b8d22", version: [1, 0, 0] }],
  });
  const resourceManifest = JSON.stringify({
    format_version: 2,
    header: { name: "rp", uuid: "3f2d7e55-5c7a-4f8d-ad3b-2d6f3d8c9e33", version: [1, 0, 0] },
    modules: [{ type: "resources", uuid: "4a3e8f66-6d8b-4a9e-be4c-3e7a4e9daf44", version: [1, 0, 0] }],
  });
  const entity = JSON.stringify({
    format_version: "1.20.0",
    "minecraft:entity": { description: { identifier: "test:pig" }, components: {} },
  });
  const roleRenames: {
    from: string;
    to: string;
    content: string;
    keepsItem: boolean;
    files?: Record<string, string>;
    /** The type an editor gave the item, when inference wouldn't. */
    type?: ProjectItemType;
  }[] = [
    { from: "/package.json", to: "/backup.json", content: "{}", keepsItem: false },
    { from: "/package.json", to: "/package.json.bak", content: "{}", keepsItem: false },
    { from: "/package.json", to: "/Package.json", content: "{}", keepsItem: false },
    { from: "/backup.json", to: "/package.json", content: "{}", keepsItem: false },
    { from: "/backup.json", to: "/package.JSON", content: "{}", keepsItem: false },
    { from: "/tools/main.js", to: "/tools/index.js", content: "", keepsItem: true },
    {
      from: "/behavior_packs/bp/scripts/main.js",
      to: "/behavior_packs/bp/scripts/main.ts",
      content: "",
      keepsItem: false,
    },
    {
      from: "/resource_packs/rp/textures/stone.png",
      to: "/resource_packs/rp/textures/stone.tga",
      content: "",
      keepsItem: true,
    },
    {
      from: "/resource_packs/rp/sounds/sound_definitions.json",
      to: "/resource_packs/rp/sounds/backup.json",
      content: JSON.stringify({ format_version: "1.14.0", sound_definitions: {} }),
      keepsItem: false,
    },
    {
      from: "/behavior_packs/b/scripts/main.js",
      to: "/behavior_packs/b/scripts/index.js",
      content: "",
      keepsItem: true,
      files: { "/behavior_packs/a/scripts/index.js": "" },
    },
    {
      from: "/demo/sounds/sound_definitions.json",
      to: "/demo/sounds/backup.json",
      content: JSON.stringify({ format_version: "1.14.0", sound_definitions: {} }),
      keepsItem: false,
      files: { "/demo/manifest.json": resourceManifest },
    },
    {
      from: "/resource_packs/texture_sets/sounds/sound_definitions.json",
      to: "/resource_packs/texture_sets/sounds/backup.json",
      content: JSON.stringify({ format_version: "1.14.0", sound_definitions: {} }),
      keepsItem: false,
    },
    {
      from: "/demo_rp/sounds/sound_definitions.json",
      to: "/demo_rp/sounds/backup.json",
      content: JSON.stringify({ format_version: "1.14.0", sound_definitions: {} }),
      keepsItem: false,
    },
    {
      from: "/resource_packs/rp/sounds/sound_definitions1.json",
      to: "/resource_packs/rp/sounds/backup.json",
      content: JSON.stringify({ format_version: "1.14.0", sound_definitions: {} }),
      keepsItem: false,
      type: ProjectItemType.soundDefinitionCatalog,
    },
    {
      from: "/resource_packs/rp/sounds/sound_definitions1.json",
      to: "/resource_packs/rp/sounds/sound_definitions.json",
      content: JSON.stringify({ format_version: "1.14.0", sound_definitions: {} }),
      keepsItem: true,
      type: ProjectItemType.soundDefinitionCatalog,
    },
    {
      from: "/resource_packs/texture_sets/sounds/sound_definitions1.json",
      to: "/resource_packs/texture_sets/sounds/backup.json",
      content: JSON.stringify({ format_version: "1.14.0", sound_definitions: {} }),
      keepsItem: false,
      type: ProjectItemType.soundDefinitionCatalog,
    },
    {
      from: "/resource_packs/rp/textures/backup.json",
      to: "/resource_packs/rp/textures/terrain_texture.json",
      content: JSON.stringify({ resource_pack_name: "rp", texture_name: "atlas.terrain", texture_data: {} }),
      keepsItem: false,
      type: ProjectItemType.ninesliceJson,
    },
    { from: "/data/backup.json", to: "/data/restored.zip", content: "{}", keepsItem: false },
    { from: "/tools/main.js", to: "/tools/pack_icon.js", content: "", keepsItem: true },
    {
      from: "/resource_packs/rp/textures/blocks/stone.png",
      to: "/resource_packs/rp/textures/blocks/pack_icon.png",
      content: "",
      keepsItem: true,
    },
    {
      from: "/resource_packs/rp/models/entity/pig.geo.json",
      to: "/resource_packs/rp/models/entity/pig.json",
      content: JSON.stringify({ format_version: "1.12.0", "minecraft:geometry": [] }),
      keepsItem: true,
    },
    {
      from: "/resource_packs/rp/texture_sets/stone.texture_set.json",
      to: "/resource_packs/rp/texture_sets/stone.json",
      content: JSON.stringify({ format_version: "1.16.100", "minecraft:texture_set": {} }),
      keepsItem: true,
    },
    {
      from: "/behavior_packs/bp/manifest.json",
      to: "/behavior_packs/bp/pack_manifest.json",
      content: manifest,
      keepsItem: true,
    },
    {
      from: "/behavior_packs/bp/entities/pig.json",
      to: "/behavior_packs/bp/entities/settings.json",
      content: entity,
      keepsItem: true,
      files: { "/behavior_packs/bp/manifest.json": manifest },
    },
  ];

  for (const { from, to, content, keepsItem, files, type } of roleRenames) {
    it(`gives ${from} renamed to ${to} in the file view the type it has under that name`, async () => {
      const setUp = async (project: Project, path: string) => {
        for (const [extraPath, extraContent] of Object.entries(files ?? {})) {
          (await project.projectFolder!.ensureFileFromRelativePath(extraPath)).setContent(extraContent);
        }

        (await project.projectFolder!.ensureFileFromRelativePath(path)).setContent(content);
        await project.projectFolder!.saveAll();
        await project.inferProjectItemsFromFiles(true);
      };

      const project = await createProject(["/scripts/main.ts"]);
      await setUp(project, from);

      const item = project.getItemByProjectPath(from)!;
      item.ensureVariant("preview").projectPath = "/preview.json";

      if (type !== undefined) {
        item.itemType = type;
      }
      const file = (await project.projectFolder!.getFileFromRelativePath(from))!;
      await project.moveFile(file, project.projectFolder!.storageRelativePath + to.substring(1));

      // As the next inference pass does.
      await project.inferProjectItemsFromFiles(true);

      // The type a new file at that path gets.
      const other = await openCreatorTools().createNewProject(
        "other",
        undefined,
        undefined,
        undefined,
        ProjectFocus.general,
        false
      );
      await other.ensureProjectFolder();
      await setUp(other, to);
      // Paths matched exactly: the path index ignores case.
      const typeAt = (opened: Project, path: string) => opened.items.find((i) => i.projectPath === path)?.itemType;
      const expectedType = typeAt(other, to);

      for (const opened of [project, await reopenProject()]) {
        assert.ok(!opened.items.some((i) => i.projectPath === from));
        assert.equal(typeAt(opened, to), expectedType);
      }

      // An item whose type stays keeps its variants.
      assert.equal(project.items.includes(item), keepsItem);

      if (keepsItem) {
        assert.equal(item.itemData.variants?.["preview"]?.projectPath, "/preview.json");
      }
    });
  }

  it("keeps saving edits inside an archive renamed to a name with a role, then to another archive name", async () => {
    const project = await createProject(["/scripts/main.ts"]);
    const zip = new ZipStorage();
    (await zip.rootFolder.ensureFileFromRelativePath("/data.json")).setContent("{}");
    await zip.rootFolder.saveAll();
    const archive = await project.projectFolder!.ensureFileFromRelativePath("/packs/example.zip");
    archive.setContent(await zip.generateUint8ArrayAsync());
    await project.projectFolder!.saveAll();
    await project.inferProjectItemsFromFiles(true);

    const member = project.items.find((item) => item.projectPath?.endsWith("#/data.json"))!;
    await member.loadContent();
    member.primaryFile!.setContent('{"edited":true}');
    await project.moveFile(archive, project.projectFolder!.storageRelativePath + "packs/package.json");
    await project.moveFile(archive, project.projectFolder!.storageRelativePath + "packs/example.mcpack");
    await project.save();

    const stored = new ZipStorage();
    await stored.loadFromUint8Array(archive.content as Uint8Array);
    const storedMember = await stored.rootFolder.getFileFromRelativePath("/data.json");
    await storedMember!.loadContent();
    assert.equal(storedMember!.content, '{"edited":true}');
  });

  it("doesn't add a second set of items for an archive's contents when it's renamed in the file view", async () => {
    const project = await createProject(["/scripts/main.ts"]);
    const zip = new ZipStorage();
    (await zip.rootFolder.ensureFileFromRelativePath("/data.json")).setContent("{}");
    await zip.rootFolder.saveAll();
    const archive = await project.projectFolder!.ensureFileFromRelativePath("/packs/example.zip");
    archive.setContent(await zip.generateUint8ArrayAsync());
    await project.projectFolder!.saveAll();
    await project.inferProjectItemsFromFiles(true);

    await project.moveFile(archive, project.projectFolder!.storageRelativePath + "packs/renamed.zip");

    assert.equal(project.items.filter((item) => item.projectPath?.endsWith("#/data.json")).length, 1);
  });

  it("warns about leaving while a rename's item list save is going or after it failed, until a save succeeds", async () => {
    const project = await createProject(["/scripts/main.ts", "/scripts/other.ts"]);
    const isPreferencesFile = (key: string) => key.startsWith("fs.prefs/");

    const listSaveStarted = holdNextWrite(isPreferencesFile);
    const renamed = project.getItemByProjectPath("/scripts/main.ts")!.rename("renamed");
    const releaseListSave = await listSaveStarted;
    assert.ok(project.hasUnsavedChanges());
    releaseListSave();
    await renamed;
    assert.ok(!project.hasUnsavedChanges());

    failNextWrite(isPreferencesFile);
    await assert.rejects(project.getItemByProjectPath("/scripts/other.ts")!.rename("moved"), /item list/);
    assert.ok(project.hasUnsavedChanges());

    await project.save();
    assert.ok(!project.hasUnsavedChanges());
  });

  it("keeps saving the rest of the project when an item's write fails, and reports the failure", async () => {
    const project = await createProject(["/scripts/main.ts", "/scripts/other.ts"]);
    const paths = ["/scripts/main.ts", "/scripts/other.ts"];

    for (const path of paths) {
      const item = project.getItemByProjectPath(path)!;
      await item.loadContent();
      item.primaryFile!.setContent(SCRIPT + "// edited\n");
    }

    // Fails whichever script is saved first, and holds the folder save's retry of it.
    failNextWrite((key) => key.endsWith(".ts"));
    let scriptWrites = 0;
    const retryStarted = holdNextWrite((key) => key.endsWith(".ts") && ++scriptWrites === 3);
    const save = project.save();
    const releaseRetry = await retryStarted;

    // Leaving the page warns while the save is still going, and after it fails.
    assert.ok(project.hasUnsavedChanges());
    releaseRetry();
    await assert.rejects(save, /write failed/);
    assert.ok(project.hasUnsavedChanges());

    const reopened = await reopenProject();
    const contents = [];

    for (const path of paths) {
      const item = reopened.getItemByProjectPath(path);
      await item?.loadContent();
      contents.push(item?.primaryFile?.content);
    }

    // The rest of the save went on, so the folder save wrote the failed script again.
    assert.deepEqual(contents, [SCRIPT + "// edited\n", SCRIPT + "// edited\n"]);
  });

  it("refuses a name that differs only in case from another item's", async () => {
    const project = await createProject(["/scripts/main.ts", "/scripts/other.ts"]);

    await assert.rejects(project.getItemByProjectPath("/scripts/main.ts")!.rename("OTHER"), /already an item/);

    assert.deepEqual(scriptPaths(await reopenProject()), ["/scripts/main.ts", "/scripts/other.ts"]);
  });
});
