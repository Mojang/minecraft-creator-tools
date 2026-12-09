// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { strict as assert } from "assert";
import CreatorTools from "./CreatorTools";
import Project from "./Project";
import { ProjectFocus } from "./IProjectData";
import ProjectBackup from "./ProjectBackup";
import ProjectEditorUtilities from "../UX/project/ProjectEditorUtilities";
import BrowserStorage from "../storage/BrowserStorage";
import IFolder from "../storage/IFolder";
import ZipStorage from "../storage/ZipStorage";
import { failNextWrite, readsSoFar, releaseMemoryLocalForage, useMemoryLocalForage } from "../test/MemoryLocalForage";
import TestPaths from "../test/TestPaths";

const FILE_COUNT = 300;
const MANIFEST = JSON.stringify({ format_version: 2, header: { name: "pack", uuid: "x", version: [1, 0, 0] } });

/** A zip with a behavior pack whose scripts folder holds FILE_COUNT files, under `prefix`. */
async function zipOfManyFiles(prefix: string) {
  const zip = new ZipStorage();

  (await zip.rootFolder.ensureFileFromRelativePath(prefix + "behavior_packs/bp/manifest.json")).setContent(MANIFEST);

  for (let i = 0; i < FILE_COUNT; i++) {
    (await zip.rootFolder.ensureFileFromRelativePath(prefix + "behavior_packs/bp/scripts/s" + i + ".js")).setContent(
      "// " + i
    );
  }

  await zip.rootFolder.saveAll();

  return zip.generateUint8ArrayAsync();
}

/** The content of every script that the stored listings of a project's folder reach, as a reopened page reads them. */
async function readListedScripts(projectFolderName: string) {
  const scripts: Record<string, string> = {};

  async function read(folder: IFolder, path: string) {
    await folder.load();

    for (const name in folder.files) {
      const file = folder.files[name];

      if (file && path.endsWith("/scripts/")) {
        await file.loadContent();
        scripts[path + file.name] = file.content as string;
      }
    }

    for (const name in folder.folders) {
      const child = folder.folders[name];

      if (child) {
        await read(child, path + child.name + "/");
      }
    }
  }

  await read(new BrowserStorage("projects").rootFolder.ensureFolder(projectFolderName), "/");

  return scripts;
}

async function openCreatorTools() {
  const creatorTools = new CreatorTools(
    new BrowserStorage("prefs"),
    new BrowserStorage("projects"),
    [],
    null,
    null,
    null,
    null
  );
  await creatorTools.load();

  return creatorTools;
}

function expectedScripts() {
  const expected: Record<string, string> = {};

  for (let i = 0; i < FILE_COUNT; i++) {
    expected["/behavior_packs/bp/scripts/s" + i + ".js"] = "// " + i;
  }

  return expected;
}

async function extractIntoNewProject(creatorTools: CreatorTools) {
  const content = await zipOfManyFiles("/");
  const project = await creatorTools.createNewProject(
    "bulk",
    undefined,
    undefined,
    undefined,
    ProjectFocus.general,
    false
  );

  await ProjectEditorUtilities.extractZipContentsToProject(project, new File([], "bulk.zip"), content);

  return project;
}

describe("Importing many files into a browser-storage project", () => {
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

  const imports: { title: string; run: (creatorTools: CreatorTools) => Promise<Project> }[] = [
    {
      title: "extracting an archive into a new project",
      run: async (creatorTools) => {
        // As the web app does: extract, then save the project.
        const project = await extractIntoNewProject(creatorTools);
        await project.save(true);

        return project;
      },
    },
    {
      title: "restoring a home backup",
      run: async (creatorTools) => {
        const content = await zipOfManyFiles("/Bulk/");
        const projects = await ProjectBackup.tryRestoreBackupZip(
          creatorTools,
          content,
          "mctbackup.12.4.26.16.19.37.zip"
        );

        assert.equal(projects?.length, 1);

        return projects![0];
      },
    },
  ];

  for (const { title, run } of imports) {
    it(`reads about one key per file when ${title}, and lists every file`, async () => {
      const creatorTools = await openCreatorTools();

      const readsBefore = readsSoFar();
      const project = await run(creatorTools);

      // Saving each file with its folder's listing would read about FILE_COUNT²/2 (45,000) keys.
      const reads = readsSoFar() - readsBefore;
      assert.ok(reads <= 2 * FILE_COUNT, "read " + reads + " keys to save " + FILE_COUNT + " files");

      assert.deepEqual(await readListedScripts(project.projectFolder!.name), expectedScripts());
    });
  }

  it("finishes extracting an archive when a file can't be written yet, and the project save writes it", async () => {
    const creatorTools = await openCreatorTools();

    failNextWrite((key) => key.endsWith("/scripts/s150.js"));
    const project = await extractIntoNewProject(creatorTools);

    assert.deepEqual(creatorTools.activeOperations, []);

    await project.save(true);

    assert.deepEqual(await readListedScripts(project.projectFolder!.name), expectedScripts());
  });
});
