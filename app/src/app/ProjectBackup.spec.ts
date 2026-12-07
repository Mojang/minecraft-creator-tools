// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import AppServiceProxy from "../core/AppServiceProxy";
import IStorage from "../storage/IStorage";
import Storage from "../storage/Storage";
import ZipStorage from "../storage/ZipStorage";
import CreatorTools from "./CreatorTools";
import CreatorToolsHost from "./CreatorToolsHost";
import { ProjectFocus } from "./IProjectData";
import ProjectBackup, { BackupRestoreError } from "./ProjectBackup";

const manifest = JSON.stringify({ format_version: 2, header: { name: "pack", uuid: "x", version: [1, 0, 0] } });

async function zipWith(files: { [path: string]: string }) {
  const zip = new ZipStorage();

  for (const path in files) {
    if (path.endsWith("/")) {
      await zip.rootFolder.ensureFolderFromRelativePath("/" + path);
    } else {
      (await zip.rootFolder.ensureFileFromRelativePath("/" + path)).setContent(files[path]);
    }
  }

  await zip.rootFolder.saveAll();

  const loaded = new ZipStorage();
  await loaded.loadFromUint8Array(await zip.generateUint8ArrayAsync());

  return loaded.rootFolder;
}

describe("ProjectBackup", () => {
  const creatorToolsToDispose: CreatorTools[] = [];
  let originalRandom: typeof CreatorToolsHost.generateCryptoRandomNumber;

  before(() => {
    originalRandom = CreatorToolsHost.generateCryptoRandomNumber;
    CreatorToolsHost.generateCryptoRandomNumber = (toVal: number) => Math.floor(Math.random() * toVal);
  });

  after(() => {
    CreatorToolsHost.generateCryptoRandomNumber = originalRandom;
  });

  async function newCreatorTools(projectsStorage: IStorage = new ZipStorage()) {
    const creatorTools = new CreatorTools(new ZipStorage(), projectsStorage, [], null, null, null, null);
    creatorToolsToDispose.push(creatorTools);
    await creatorTools.load();
    return creatorTools;
  }

  afterEach(() => {
    for (const creatorTools of creatorToolsToDispose.splice(0)) {
      AppServiceProxy.onMessage.unsubscribe(creatorTools._handleMessageFromAppService);
    }
  });

  const detectionCases: {
    name: string;
    fileName: string;
    files: { [path: string]: string };
    expected: string[] | undefined;
  }[] = [
    {
      name: "restores each folder of a home backup, skipping empty and system folders",
      fileName: "mctbackup.12.4.26.16.19.37.zip",
      files: {
        "Alpha/behavior_packs/a/manifest.json": manifest,
        "Beta/package.json": "{}",
        "Dragons/Dragons BP/manifest.json": manifest,
        "My Pack/manifest.json": manifest,
        "Mob Pack/manifest.json": manifest,
        "Empty/scripts/": "",
        "__MACOSX/Alpha/._x": "",
        ".DS_Store": "",
      },
      expected: ["Alpha", "Beta", "Dragons", "Mob Pack", "My Pack"],
    },
    {
      name: "opens a zipped project folder as that project",
      fileName: "my addon.zip",
      files: { "My Addon/behavior_packs/a/manifest.json": manifest, "My Addon/scripts/main.ts": "" },
      expected: ["My Addon"],
    },
    {
      name: "restores a backup that was unzipped and zipped again",
      fileName: "backups.zip",
      files: {
        "mctbackup.12.4.26.16.19.37/Alpha/scripts/main.ts": "",
        "mctbackup.12.4.26.16.19.37/Beta/package.json": "{}",
      },
      expected: ["Alpha", "Beta"],
    },
    {
      name: "opens a project zip with only folders at its root as one project, even with a backup's name",
      fileName: "mctbackup.12.4.26.16.19.37.zip",
      files: { "behavior_packs/a/manifest.json": manifest, "scripts/main.ts": "" },
      expected: undefined,
    },
    {
      name: "ignores a backup list that no longer matches the zip",
      fileName: "addon.zip",
      files: {
        "mctbackup.json": JSON.stringify({ format: 1, projects: ["custom_bp"] }),
        "custom_bp/manifest.json": manifest,
        "custom_rp/manifest.json": manifest,
      },
      expected: undefined,
    },
    {
      name: "keeps an add-on named like a backup together",
      fileName: "mctbackup.12.4.26.16.19.37.zip",
      files: { "custom_bp/manifest.json": manifest, "rp/custom_rp/manifest.json": manifest, "docs/package.json": "{}" },
      expected: undefined,
    },
    {
      name: "keeps a project folder with other files beside it in one project",
      fileName: "example.zip",
      files: { "Example/behavior_packs/a/manifest.json": manifest, ".vscode/launch.json": "{}" },
      expected: undefined,
    },
    {
      name: "keeps several folders together in one project unless the zip is a backup",
      fileName: "demo.zip",
      files: { "Gameplay/behavior_packs/a/manifest.json": manifest, "Art/resource_packs/a/manifest.json": manifest },
      expected: undefined,
    },
  ];

  for (const { name, fileName, files, expected } of detectionCases) {
    it(name, async () => {
      const folders = await ProjectBackup.getBackupProjectFolders(await zipWith(files), fileName);

      expect(folders?.map((folder) => folder.name).sort()).to.deep.equal(expected);
    });
  }

  it("restores each project in a home backup as its own project that can find its packs and scripts", async () => {
    const original = await newCreatorTools();

    // syncFolderTo leaves out folders named "test", a "/" in a name would nest the project's folder,
    // and the backup list keeps "scripts" and "__MACOSX" from reading as a project's own folder or metadata.
    for (const name of ["Alpha", "Test", "Adventure/Season 1", "scripts", "__MACOSX"]) {
      const project = await original.createNewProject(
        name,
        undefined,
        undefined,
        undefined,
        ProjectFocus.general,
        false
      );
      const folder = await project.ensureProjectFolder();
      (await folder.ensureFileFromRelativePath("/behavior_packs/pack/manifest.json")).setContent(manifest);
      (await folder.ensureFileFromRelativePath("/scripts/main.ts")).setContent("// " + name);
      await folder.saveAll();
    }

    const backup = await (await original.getExportZip()).generateUint8ArrayAsync();

    const restoredInto = await newCreatorTools();
    await restoredInto.createNewProject("Alpha", undefined, undefined, undefined, ProjectFocus.general, false);

    // Backups list their projects, so a renamed backup still restores.
    const restored = await ProjectBackup.tryRestoreBackupZip(restoredInto, backup, "my projects.zip");
    const scripts: { [projectName: string]: unknown } = {};

    for (const project of restored ?? []) {
      const behaviorPackFolder = await project.getDefaultBehaviorPackFolder();
      expect(behaviorPackFolder?.parentFolder?.name, project.name + " behavior pack").to.equal("behavior_packs");

      scripts[project.name] = (await project.getMainScriptsFolder())?.files["main.ts"]?.content;
    }

    expect(scripts).to.deep.equal({
      "Alpha 1": "// Alpha",
      Test: "// Test",
      "Adventure-Season 1": "// Adventure/Season 1",
      scripts: "// scripts",
      __MACOSX: "// __MACOSX",
    });
  });

  it("keeps restoring after a project fails, and reports the failures", async () => {
    const creatorTools = await newCreatorTools();
    const backup = new Storage();
    (await backup.rootFolder.ensureFileFromRelativePath("/Healthy/empty.txt")).setContent("");
    // A zip entry that can't be read loads as no content.
    await backup.rootFolder.ensureFileFromRelativePath("/Damaged/textures/blocks/a.png");

    const error = await ProjectBackup.restoreProjects(
      creatorTools,
      [backup.rootFolder.folders["Damaged"]!, backup.rootFolder.folders["Healthy"]!],
      1
    ).catch((e) => e);

    expect(error).to.be.instanceOf(BackupRestoreError);
    expect([error.restoredCount, error.projectCount, error.failedCount]).to.deep.equal([1, 3, 2]);
    expect(error.causeMessage).to.contain("1 of its projects");
    expect(creatorTools.projects.map((project) => project.name)).to.deep.equal(["Healthy"]);
    expect((await creatorTools.projects[0].ensureProjectFolder()).files["empty.txt"]?.content).to.equal("");

    const damagedOnly = await ProjectBackup.restoreProjects(creatorTools, [
      backup.rootFolder.folders["Damaged"]!,
    ]).catch((e) => e);
    expect(damagedOnly.causeMessage).to.contain("Damaged/textures/blocks/a.png");
  });

  const missingProjectCases: { name: string; files: { [path: string]: string }; counts: number[] }[] = [
    { name: "some", files: { "Alpha/scripts/main.ts": "" }, counts: [1, 2, 1] },
    { name: "all", files: {}, counts: [0, 2, 2] },
    { name: "all, in a re-zipped backup's folder,", files: {}, counts: [0, 2, 2] },
  ];

  for (const { name, files, counts } of missingProjectCases) {
    it(`counts ${name} of the listed projects that a backup no longer holds as failed`, async () => {
      const prefix = name.includes("re-zipped") ? "My Backup/" : "";
      const zip = await zipWith({
        [prefix + "mctbackup.json"]: JSON.stringify({ format: 1, projects: ["Alpha", "Beta"] }),
        ...files,
      });
      const zipBytes = await (zip.storage as ZipStorage).generateUint8ArrayAsync();
      const creatorTools = await newCreatorTools();

      const error = await ProjectBackup.tryRestoreBackupZip(creatorTools, zipBytes, "backup.zip").catch((e) => e);

      expect([error.restoredCount, error.projectCount, error.failedCount]).to.deep.equal(counts);
      expect(creatorTools.projects.length).to.equal(counts[0]);
    });
  }

  it("reports a project list that couldn't be saved without counting restored projects as failed", async () => {
    const creatorTools = await newCreatorTools();
    const backup = new Storage();
    (await backup.rootFolder.ensureFileFromRelativePath("/Alpha/scripts/main.ts")).setContent("");
    creatorTools.save = async () => {
      throw new Error("storage is full");
    };

    const error = await ProjectBackup.restoreProjects(creatorTools, [backup.rootFolder.folders["Alpha"]!]).catch(
      (e) => e
    );

    expect([error.restoredCount, error.failedCount]).to.deep.equal([1, 0]);
    expect(error.causeMessage).to.contain("project list");
  });

  it("gives a project named like the projects storage root its own folder", async () => {
    // Like browser storage, in-memory storage names its root folder "root".
    const creatorTools = await newCreatorTools(new Storage());
    const projectsRoot = creatorTools.projectsStorage.rootFolder;
    const backup = new ZipStorage();
    (await backup.rootFolder.ensureFileFromRelativePath("/" + projectsRoot.name + "/scripts/main.ts")).setContent("");

    const restored = await ProjectBackup.restoreProjects(creatorTools, [backup.rootFolder.folders[projectsRoot.name]!]);

    expect((await restored[0].ensureProjectFolder()).parentFolder).to.equal(projectsRoot);
  });
});
