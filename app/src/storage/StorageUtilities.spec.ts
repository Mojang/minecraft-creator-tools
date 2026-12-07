// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import JSZip from "jszip";
import JsonUtilities from "../core/JsonUtilities";
import StorageUtilities, { UnsafeDeployNameError } from "./StorageUtilities";
import ZipStorage from "./ZipStorage";

describe("StorageUtilities.setJsonObjectWithComments", () => {
  const original = `{
  // Header comment
  "format_version": 2,
  "header": {
    "name": "pack", // inline comment
    "min_engine_version": [1, 20, 10] /* block comment */
  }
}`;

  function fileWithContent(content: string) {
    const file = new ZipStorage().rootFolder.ensureFile("manifest.json");
    file.setContent(content);

    return file;
  }

  it("writes edits made to the file's cached object and keeps every comment", () => {
    const file = fileWithContent(original);
    const manifest = StorageUtilities.getJsonObjectWithComments(file);
    manifest.header.min_engine_version = [1, 26, 50];

    assert.isTrue(StorageUtilities.setJsonObjectWithComments(file, manifest));

    const content = file.content as string;
    for (const comment of ["// Header comment", "// inline comment", "/* block comment */"]) {
      assert.include(content, comment);
    }
    const written = JsonUtilities.parseJsonWithComments(content) as unknown as {
      header: { min_engine_version: number[] };
    };
    assert.deepEqual([...written.header.min_engine_version], [1, 26, 50]);
  });

  it("keeps comments that only appear inside nested objects", () => {
    const file = fileWithContent(
      '{\n  "header": {\n    // nested comment\n    "min_engine_version": "1.21.100"\n  }\n}'
    );
    const manifest = StorageUtilities.getJsonObjectWithComments(file);
    manifest.header.min_engine_version = "1.26.50";

    assert.isTrue(StorageUtilities.setJsonObjectWithComments(file, manifest));
    assert.include(file.content as string, "// nested comment");
    assert.include(file.content as string, '"1.26.50"');
  });

  it("leaves the file alone when the data is unchanged", () => {
    const file = fileWithContent(original);
    const manifest = StorageUtilities.getJsonObjectWithComments(file);

    assert.isFalse(StorageUtilities.setJsonObjectWithComments(file, manifest));
    assert.equal(file.content, original);
  });
});

describe("StorageUtilities container paths", () => {
  async function archive(entries: { [name: string]: string | Uint8Array }) {
    const zip = new JSZip();

    for (const name in entries) {
      zip.file(name, entries[name]);
    }

    return zip.generateAsync({ type: "uint8array" });
  }

  /** A project folder holding demo.mcaddon, which holds demo_bp.mcpack (the usual .mcaddon layout). */
  async function addonOfPacks() {
    const projectFolder = new ZipStorage().rootFolder;
    const addonFile = projectFolder.ensureFile("demo.mcaddon");

    addonFile.setContent(await archive({ "demo_bp.mcpack": await archive({ "manifest.json": "{}" }) }));

    const addonRoot = await StorageUtilities.getFileStorageFolder(addonFile);
    assert(addonRoot && typeof addonRoot !== "string", "the .mcaddon should open");

    const packFile = addonRoot.files["demo_bp.mcpack"];
    assert(packFile, "the .mcaddon should hold demo_bp.mcpack");

    const packRoot = await StorageUtilities.getFileStorageFolder(packFile);
    assert(packRoot && typeof packRoot !== "string", "the .mcpack should open");

    return { projectFolder, addonRoot, packRoot };
  }

  it("keeps the whole archive chain in the paths of an archive inside another archive", async () => {
    const { packRoot } = await addonOfPacks();

    assert.equal(packRoot.storage.storagePath, "/demo.mcaddon#/demo_bp.mcpack#");
    assert.equal(packRoot.extendedPath, "/demo.mcaddon#/demo_bp.mcpack#/");
    assert.equal(packRoot.files["manifest.json"]?.extendedPath, "/demo.mcaddon#/demo_bp.mcpack#/manifest.json");
  });

  it("gives an archive inside another archive the project path inference gives its items", async () => {
    const { projectFolder, packRoot } = await addonOfPacks();

    assert.equal(packRoot.getFolderRelativePath(projectFolder), "/demo.mcaddon#/demo_bp.mcpack#/");
  });

  it("keeps paths relative to a project opened from the .mcaddon itself", async () => {
    const { addonRoot, packRoot } = await addonOfPacks();

    assert.equal(packRoot.getFolderRelativePath(addonRoot), "/demo_bp.mcpack#/");
  });

  it("leaves the paths of a top-level archive unchanged", async () => {
    const { projectFolder, addonRoot } = await addonOfPacks();

    assert.equal(addonRoot.storage.storagePath, "/demo.mcaddon#");
    assert.equal(addonRoot.getFolderRelativePath(projectFolder), "/demo.mcaddon#/");
  });

  it("names an archive's root folder after the innermost archive", async () => {
    const { addonRoot, packRoot } = await addonOfPacks();

    assert.equal(StorageUtilities.getAvailableFolderName(addonRoot), "demo");
    assert.equal(StorageUtilities.getAvailableFolderName(packRoot), "demo_bp");
  });

  it("keeps identically named nested packs distinct while reusing each container's cached storage", async () => {
    const projectFolder = new ZipStorage().rootFolder;
    const manifestFiles = [];

    for (const name of ["first", "second"]) {
      const backup = projectFolder.ensureFile(name + ".zip");
      backup.setContent(
        await archive({
          "addon.mcaddon": await archive({ "same_bp.mcpack": await archive({ "manifest.json": name }) }),
        })
      );
      let folder = await StorageUtilities.getFileStorageFolder(backup);
      assert(folder && typeof folder !== "string");
      assert.strictEqual(await StorageUtilities.getFileStorageFolder(backup), folder);

      for (const containerName of ["addon.mcaddon", "same_bp.mcpack"]) {
        const container = folder.files[containerName];
        assert(container);
        const inner = await StorageUtilities.getFileStorageFolder(container);
        assert(inner && typeof inner !== "string");
        folder = inner;
      }

      const manifest = folder.files["manifest.json"];
      assert(manifest);
      assert.equal(
        manifest.getFolderRelativePath(projectFolder),
        `/${name}.zip#/addon.mcaddon#/same_bp.mcpack#/manifest.json`
      );
      await manifest.loadContent();
      assert.equal(manifest.content, name);
      manifestFiles.push(manifest);
    }

    assert.notStrictEqual(manifestFiles[0], manifestFiles[1]);
  });

  it("doesn't extract an archive whose name would leave the target folder", async () => {
    const source = new ZipStorage();
    await source.loadFromUint8Array(
      await archive({
        " ...mcpack": await archive({ "escaped.json": "{}" }),
        "pack.mcpack": await archive({ "manifest.json": "{}" }),
      })
    );
    const target = new ZipStorage().rootFolder;

    // extractContainers is the eleventh argument.
    await StorageUtilities.syncFolderTo(
      source.rootFolder,
      target,
      false,
      false,
      false,
      undefined,
      undefined,
      undefined,
      false,
      false,
      true
    );

    assert.deepEqual(Object.keys(target.folders), ["pack"]);
  });

  it("names a pack's deploy folder only when the name is one safe folder name", async () => {
    // A ZIP accepts " .. " and " ...mcpack" as names: neither starts with "..". Trimmed, or without the extension,
    // they'd name the folder above the packs folder (or, on Windows, the packs folder itself). A name of only
    // spaces trims to "", which would put the pack's files in the packs folder itself.
    const upload = new ZipStorage();
    await upload.loadFromUint8Array(
      await archive({
        " .. /manifest.json": "{}",
        "   /manifest.json": "{}",
        " ...mcpack": await archive({ "manifest.json": "{}" }),
        "pack.mcpack": await archive({ "manifest.json": "{}" }),
      })
    );
    const openArchive = async (name: string) => {
      // Files are keyed by canonicalized (trimmed) name, so look them up by their own name.
      const file = Object.values(upload.rootFolder.files).find((candidate) => candidate?.name === name);
      const folder = file && (await StorageUtilities.getFileStorageFolder(file));
      assert(folder && typeof folder !== "string", name + " should open");
      return folder;
    };

    const refused = [...Object.values(upload.rootFolder.folders), await openArchive(" ...mcpack")];
    assert.equal(refused.length, 3);
    for (const packFolder of refused) {
      assert.throws(
        () => StorageUtilities.getDeployPackFolderName(packFolder!, "the behavior pack"),
        UnsafeDeployNameError,
        /Can't deploy the behavior pack: .* can't be used as a file or folder name/
      );
    }

    assert.equal(StorageUtilities.getDeployPackFolderName(await openArchive("pack.mcpack"), "the pack"), "pack");
    // A pack at the root of an upload has no name, and deploys into the packs folder itself, as it always has.
    assert.equal(StorageUtilities.getDeployPackFolderName(new ZipStorage().rootFolder, "the pack"), "");
  });
});

describe("StorageUtilities.getContainerPathParts", () => {
  const cases: { path: string; parts: string[] }[] = [
    { path: "/behavior_packs/demo_bp/manifest.json", parts: ["/behavior_packs/demo_bp/manifest.json"] },
    {
      path: "/demo.mcaddon#/demo_bp.mcpack#/manifest.json",
      parts: ["/demo.mcaddon", "/demo_bp.mcpack", "/manifest.json"],
    },
    {
      path: "/behavior_packs/demo_bp/demo_bp.mcpack#/blocks/ruby.json",
      parts: ["/behavior_packs/demo_bp/demo_bp.mcpack", "/blocks/ruby.json"],
    },
    { path: "/Backup.ZIP#/design_packs/notes.json", parts: ["/Backup.ZIP", "/design_packs/notes.json"] },
    // A "#" in an ordinary folder name isn't an archive boundary.
    { path: "/notes#/readme.json", parts: ["/notes#/readme.json"] },
    { path: "/notes#/demo.zip#/readme.json", parts: ["/notes#/demo.zip", "/readme.json"] },
  ];

  for (const testCase of cases) {
    it(`splits ${testCase.path}`, () => {
      assert.deepEqual(StorageUtilities.getContainerPathParts(testCase.path), testCase.parts);
    });
  }
});

describe("StorageUtilities.getBaseRelativePath", () => {
  it("resolves pack root and subpack files to the same content path, from either root", () => {
    const packRoot = new ZipStorage().rootFolder.ensureFolder("RP");
    const rootFile = packRoot.ensureFolder("textures").ensureFolder("entity").ensureFile("Pig.png");
    const subpackFile = packRoot
      .ensureFolder("subpacks")
      .ensureFolder("0_e")
      .ensureFolder("textures")
      .ensureFolder("entity")
      .ensureFile("pig.png");

    assert.equal(StorageUtilities.getBaseRelativePath(rootFile, packRoot), "textures/entity/pig");
    assert.equal(StorageUtilities.getBaseRelativePath(subpackFile, packRoot), "textures/entity/pig");
    assert.equal(
      StorageUtilities.getBaseRelativePath(rootFile, packRoot.ensureFolder("subpacks").ensureFolder("0_e")),
      "textures/entity/pig"
    );
  });

  it("does not resolve a file in a sibling subpack", () => {
    const subpacks = new ZipStorage().rootFolder.ensureFolder("RP").ensureFolder("subpacks");
    const subpackA = subpacks.ensureFolder("a");
    const ownFile = subpackA.ensureFolder("textures").ensureFile("own.png");
    const siblingFile = subpacks.ensureFolder("b").ensureFolder("textures").ensureFile("sibling.png");

    assert.equal(StorageUtilities.getBaseRelativePath(ownFile, subpackA), "textures/own");
    assert.isUndefined(StorageUtilities.getBaseRelativePath(siblingFile, subpackA));
  });
});

describe("StorageUtilities.resolvePackPathCandidates", () => {
  it("links every override from the pack root, and own-or-parent copies from a subpack", async () => {
    const packRoot = new ZipStorage().rootFolder.ensureFolder("RP");
    const subpacks = packRoot.ensureFolder("subpacks");
    const asItem = (file: any) => ({
      ensureAllFiles: async () => [file],
      ensureStorage: async () => {},
      loadContent: async () => {},
    });
    const texture = (folder: any, name: string) => {
      const file = folder.ensureFolder("textures").ensureFile(name + ".png");
      file.setContent(new Uint8Array([1]));
      return asItem(file);
    };
    const rootPig = texture(packRoot, "pig");
    const lowPig = texture(subpacks.ensureFolder("low"), "pig");
    const highPig = texture(subpacks.ensureFolder("high"), "pig");
    const highCow = texture(subpacks.ensureFolder("high"), "cow");
    const items = [highCow, highPig, lowPig, rootPig];
    const resolve = (folder: any, paths: string[]) =>
      StorageUtilities.resolvePackPathCandidates(items, folder, paths, (file) =>
        StorageUtilities.getBaseRelativePath(file, folder)
      );

    const fromRoot = await resolve(packRoot, ["textures/pig", "textures/sheep"]);
    assert.sameMembers(fromRoot.matches, [rootPig, lowPig, highPig]);
    assert.deepEqual(fromRoot.unmatched, ["textures/sheep"]);

    const fromLow = await resolve(subpacks.ensureFolder("low"), ["textures/pig", "textures/cow"]);
    assert.deepEqual(fromLow.matches, [lowPig]);
    assert.deepEqual(fromLow.unmatched, ["textures/cow"]);

    const high = subpacks.ensureFolder("high");
    const fromHighWithoutOverride = await StorageUtilities.resolvePackPathCandidates(
      [lowPig, highCow, rootPig],
      high,
      ["textures/pig"],
      (file) => StorageUtilities.getBaseRelativePath(file, high)
    );
    assert.deepEqual(fromHighWithoutOverride.matches, [rootPig]);
  });
});

describe("StorageUtilities.addMissingJsonValues", () => {
  const base = {
    resource_pack_name: "mine",
    padding: 4,
    texture_data: { lamp: { textures: "textures/blocks/lamp" }, crate: { textures: "old" } },
  };
  const additions = {
    padding: 8,
    texture_data: { crate: { textures: "new" }, die: { textures: "textures/blocks/die" } },
  };

  it("adds missing keys at any depth, keeping base's values and key order", () => {
    const merged = StorageUtilities.addMissingJsonValues(base, additions);

    assert.deepEqual(merged, {
      resource_pack_name: "mine",
      padding: 4,
      texture_data: {
        lamp: { textures: "textures/blocks/lamp" },
        crate: { textures: "old" },
        die: { textures: "textures/blocks/die" },
      },
    });
    assert.deepEqual(Object.keys(merged), ["resource_pack_name", "padding", "texture_data"]);
  });

  it("takes additions' value only at the paths it's told to replace", () => {
    const merged = StorageUtilities.addMissingJsonValues(
      { ...base, crate: "top level" },
      { ...additions, crate: "other" },
      (path) => path.join("/") === "texture_data/crate"
    );

    assert.equal(merged.padding, 4);
    assert.equal(merged.crate, "top level");
    assert.deepEqual(merged.texture_data.crate, { textures: "new" });
  });
});
