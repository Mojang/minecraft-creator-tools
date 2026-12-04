// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import CooperativeAddOnRequirementsGenerator, {
  CooperativeAddOnRequirementsGeneratorTest,
} from "./CooperativeAddOnRequirementsGenerator";
import { createStubProject } from "../../../test/stubs/app/projects/StubProject";
import { createStubProjectItem } from "../../../test/stubs/app/projects/StubProjectItem";
import { createStubFile } from "../../../test/stubs/app/io/StubFile";
import { ProjectItemType } from "../../../app/IProjectItemData";
import { InfoItemType } from "../../IInfoItemData";
import IFolder from "../../../storage/IFolder";
import ProjectInfoItem from "../../ProjectInfoItem";

function makeFolder(name: string, fileNames: string[] = [], children: IFolder[] = []): IFolder {
  const files: { [name: string]: any } = {};
  for (const fileName of fileNames) {
    files[fileName] = { name: fileName };
  }

  const folders: { [name: string]: IFolder } = {};
  for (const child of children) {
    folders[child.name] = child;
  }

  return { name, isLoaded: true, files, folders, load: async () => {} } as unknown as IFolder;
}

// Stable UUIDs for testing cross-dependencies
const BP_UUID = "11111111-1111-1111-1111-111111111111";
const RP_UUID = "22222222-2222-2222-2222-222222222222";
const OTHER_UUID = "33333333-3333-3333-3333-333333333333";

function makeBpManifestJson(uuid: string, deps?: { uuid: string }[]): string {
  const obj: any = {
    format_version: 2,
    header: { uuid, name: "TestBP", description: "", version: [1, 0, 0] },
    modules: [],
  };
  if (deps !== undefined) {
    obj.dependencies = deps;
  }
  return JSON.stringify(obj);
}

function makeRpManifestJson(uuid: string, deps?: { uuid: string }[]): string {
  const obj: any = {
    format_version: 2,
    header: { uuid, name: "TestRP", description: "", version: [1, 0, 0] },
    modules: [],
  };
  if (deps !== undefined) {
    obj.dependencies = deps;
  }
  return JSON.stringify(obj);
}

describe("CooperativeAddOnRequirementsGenerator", () => {
  const gen = new CooperativeAddOnRequirementsGenerator();

  it("has expected id and title", () => {
    assert.strictEqual(gen.id, "CADDONREQ");
    assert.strictEqual(gen.title, "Cooperative Add-On Requirements");
  });

  it("reports missing BP and RP manifests for empty project", async () => {
    const project = createStubProject([], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });
    const results = await gen.generate(project, {} as any);

    const errorIds = results.map((r) => r.generatorIndex);
    assert.include(
      errorIds,
      CooperativeAddOnRequirementsGeneratorTest.behaviorPackManifestNotValid,
      "should report missing BP manifest"
    );
    assert.include(
      errorIds,
      CooperativeAddOnRequirementsGeneratorTest.resourcePackManifestNotValid,
      "should report missing RP manifest"
    );
  });

  it("reports missing RP manifest and foundBehaviorPack when only BP present", async () => {
    const bpFile = createStubFile({ name: "manifest.json", content: makeBpManifestJson(BP_UUID, [{ uuid: RP_UUID }]) });
    const bpItem = createStubProjectItem({
      itemType: ProjectItemType.behaviorPackManifestJson,
      file: bpFile,
    });
    const project = createStubProject([bpItem], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });

    const results = await gen.generate(project, {} as any);
    const errorIds = results.map((r) => r.generatorIndex);

    assert.include(errorIds, CooperativeAddOnRequirementsGeneratorTest.foundBehaviorPack);
    assert.include(errorIds, CooperativeAddOnRequirementsGeneratorTest.resourcePackManifestNotValid);
  });

  it("reports notOneBehaviorPackManifest when two BP manifests found", async () => {
    const bpFile1 = createStubFile({
      name: "manifest.json",
      content: makeBpManifestJson(BP_UUID, [{ uuid: RP_UUID }]),
    });
    const bpFile2 = createStubFile({
      name: "manifest.json",
      content: makeBpManifestJson(OTHER_UUID, [{ uuid: RP_UUID }]),
    });
    const bpItem1 = createStubProjectItem({
      itemType: ProjectItemType.behaviorPackManifestJson,
      file: bpFile1,
      name: "manifest.json",
    });
    const bpItem2 = createStubProjectItem({
      itemType: ProjectItemType.behaviorPackManifestJson,
      file: bpFile2,
      name: "manifest2.json",
    });
    const project = createStubProject([bpItem1, bpItem2], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });

    const results = await gen.generate(project, {} as any);
    const errorIds = results.map((r) => r.generatorIndex);
    assert.include(errorIds, CooperativeAddOnRequirementsGeneratorTest.notOneBehaviorPackManifest);
  });

  it("reports notOneResourcePackManifest when two RP manifests found", async () => {
    const rpFile1 = createStubFile({
      name: "manifest.json",
      content: makeRpManifestJson(RP_UUID, [{ uuid: BP_UUID }]),
    });
    const rpFile2 = createStubFile({
      name: "manifest.json",
      content: makeRpManifestJson(OTHER_UUID, [{ uuid: BP_UUID }]),
    });
    const rpItem1 = createStubProjectItem({
      itemType: ProjectItemType.resourcePackManifestJson,
      file: rpFile1,
      name: "manifest.json",
    });
    const rpItem2 = createStubProjectItem({
      itemType: ProjectItemType.resourcePackManifestJson,
      file: rpFile2,
      name: "manifest2.json",
    });
    const project = createStubProject([rpItem1, rpItem2], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });

    const results = await gen.generate(project, {} as any);
    const errorIds = results.map((r) => r.generatorIndex);
    assert.include(errorIds, CooperativeAddOnRequirementsGeneratorTest.notOneResourcePackManifest);
  });

  it("produces only foundBehaviorPack info when BP and RP have correct cross-dependencies", async () => {
    const bpFile = createStubFile({ name: "manifest.json", content: makeBpManifestJson(BP_UUID, [{ uuid: RP_UUID }]) });
    const rpFile = createStubFile({ name: "manifest.json", content: makeRpManifestJson(RP_UUID, [{ uuid: BP_UUID }]) });
    const bpItem = createStubProjectItem({
      itemType: ProjectItemType.behaviorPackManifestJson,
      file: bpFile,
    });
    const rpItem = createStubProjectItem({
      itemType: ProjectItemType.resourcePackManifestJson,
      file: rpFile,
    });
    const project = createStubProject([bpItem, rpItem], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });

    const results = await gen.generate(project, {} as any);

    const errors = results.filter((r) => r.itemType === InfoItemType.error);
    assert.lengthOf(errors, 0, "should have no errors with valid cross-dependencies");

    const infoIds = results.map((r) => r.generatorIndex);
    assert.include(infoIds, CooperativeAddOnRequirementsGeneratorTest.foundBehaviorPack);
  });

  it("reports notOneDependencyFromBehaviorPackToResourcePack when BP has no dependencies", async () => {
    const bpFile = createStubFile({ name: "manifest.json", content: makeBpManifestJson(BP_UUID) });
    const rpFile = createStubFile({ name: "manifest.json", content: makeRpManifestJson(RP_UUID, [{ uuid: BP_UUID }]) });
    const bpItem = createStubProjectItem({
      itemType: ProjectItemType.behaviorPackManifestJson,
      file: bpFile,
    });
    const rpItem = createStubProjectItem({
      itemType: ProjectItemType.resourcePackManifestJson,
      file: rpFile,
    });
    const project = createStubProject([bpItem, rpItem], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });

    const results = await gen.generate(project, {} as any);
    const errorIds = results.map((r) => r.generatorIndex);
    assert.include(errorIds, CooperativeAddOnRequirementsGeneratorTest.notOneDependencyFromBehaviorPackToResourcePack);
  });

  it("reports dependencyFromBehaviorPackToResourcePackNotValid when BP dep uuid does not match RP header", async () => {
    const bpFile = createStubFile({
      name: "manifest.json",
      content: makeBpManifestJson(BP_UUID, [{ uuid: OTHER_UUID }]),
    });
    const rpFile = createStubFile({ name: "manifest.json", content: makeRpManifestJson(RP_UUID, [{ uuid: BP_UUID }]) });
    const bpItem = createStubProjectItem({
      itemType: ProjectItemType.behaviorPackManifestJson,
      file: bpFile,
    });
    const rpItem = createStubProjectItem({
      itemType: ProjectItemType.resourcePackManifestJson,
      file: rpFile,
    });
    const project = createStubProject([bpItem, rpItem], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });

    const results = await gen.generate(project, {} as any);
    const errorIds = results.map((r) => r.generatorIndex);
    assert.include(
      errorIds,
      CooperativeAddOnRequirementsGeneratorTest.dependencyFromBehaviorPackToResourcePackNotValid
    );
  });

  it("reports notOneDependencyFromResourcePackToBehaviorPack when RP has no dependencies", async () => {
    const bpFile = createStubFile({ name: "manifest.json", content: makeBpManifestJson(BP_UUID, [{ uuid: RP_UUID }]) });
    const rpFile = createStubFile({ name: "manifest.json", content: makeRpManifestJson(RP_UUID) });
    const bpItem = createStubProjectItem({
      itemType: ProjectItemType.behaviorPackManifestJson,
      file: bpFile,
    });
    const rpItem = createStubProjectItem({
      itemType: ProjectItemType.resourcePackManifestJson,
      file: rpFile,
    });
    const project = createStubProject([bpItem, rpItem], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });

    const results = await gen.generate(project, {} as any);
    const errorIds = results.map((r) => r.generatorIndex);
    assert.include(errorIds, CooperativeAddOnRequirementsGeneratorTest.notOneDependencyFromResourcePackToBehaviorPack);
  });

  it("reports dependencyFromResourcePackToBehaviorPackNotValid when RP dep uuid does not match BP header", async () => {
    const bpFile = createStubFile({ name: "manifest.json", content: makeBpManifestJson(BP_UUID, [{ uuid: RP_UUID }]) });
    const rpFile = createStubFile({
      name: "manifest.json",
      content: makeRpManifestJson(RP_UUID, [{ uuid: OTHER_UUID }]),
    });
    const bpItem = createStubProjectItem({
      itemType: ProjectItemType.behaviorPackManifestJson,
      file: bpFile,
    });
    const rpItem = createStubProjectItem({
      itemType: ProjectItemType.resourcePackManifestJson,
      file: rpFile,
    });
    const project = createStubProject([bpItem, rpItem], [], {
      getDefaultBehaviorPackFolder: async () => null,
      getDefaultResourcePackFolder: async () => null,
    });

    const results = await gen.generate(project, {} as any);
    const errorIds = results.map((r) => r.generatorIndex);
    assert.include(
      errorIds,
      CooperativeAddOnRequirementsGeneratorTest.dependencyFromResourcePackToBehaviorPackNotValid
    );
  });

  describe("worldgen folders", () => {
    const cases: { name: string; worldgen: IFolder; expectedMessages: string[] }[] = [
      {
        name: "accepts structures, template_pools and structure_sets namespaced in one <studio>_<game> folder",
        worldgen: makeFolder(
          "worldgen",
          [],
          [
            makeFolder("structures", [], [makeFolder("its_bd", ["bigdungeon1.json"])]),
            makeFolder("template_pools", [], [makeFolder("its_bd", ["bigdungeon_start.json"])]),
            makeFolder("structure_sets", [], [makeFolder("its_bd", ["bigdungeon_set.json"])]),
          ]
        ),
        expectedMessages: [],
      },
      {
        name: "flags loose files under worldgen/structures without treating 'structures' as a creator folder",
        worldgen: makeFolder("worldgen", [], [makeFolder("structures", ["bigdungeon1.json"])]),
        expectedMessages: [
          "error: Found a loose file in the worldgen\\structures folder. Should only see files in the folder worldgen\\structures\\creatorshortname_gamename\\",
        ],
      },
      {
        name: "warns, rather than errors, on loose files at the worldgen root and in non-structures subfolders",
        worldgen: makeFolder(
          "worldgen",
          ["start.mcstructure"],
          [
            makeFolder("structures", [], [makeFolder("its_bd", ["bigdungeon1.json"])]),
            makeFolder("template_pools", ["bigdungeon_start.json"]),
          ]
        ),
        expectedMessages: [
          "warning: Found a loose file in the worldgen folder. Should only see files in the folder worldgen\\<type>\\creatorshortname_gamename\\",
          "warning: Found a loose file in the worldgen\\template_pools folder. Should only see files in the folder worldgen\\template_pools\\creatorshortname_gamename\\",
        ],
      },
      {
        name: "flags common-term and malformed creator folder names with the folder's severity",
        worldgen: makeFolder(
          "worldgen",
          [],
          [
            makeFolder("structures", [], [makeFolder("animals", ["a.json"]), makeFolder("aa_b", ["b.json"])]),
            makeFolder("template_pools", [], [makeFolder("aa_b", ["c.json"])]),
          ]
        ),
        expectedMessages: [
          "error: Found an add-on-blocked folder 'animals' in a parent folder pack\\worldgen\\structures. Should be named 'creatorshortname_gamename' and not a common term",
          "error: Found an add-on-blocked folder 'aa_b' in a parent folder pack\\worldgen\\structures. Should be named 'creatorshortname_gamename' and not a common term",
          "error: Folder 'worldgen\\structures' has more than one subfolder, which is not supported. There should only be one folder in pack\\worldgen\\structures\\<studioname>_<mygamename>",
          "warning: Found an add-on-blocked folder 'aa_b' in a parent folder pack\\worldgen\\template_pools. Should be named 'creatorshortname_gamename' and not a common term",
        ],
      },
    ];

    for (const testCase of cases) {
      it(testCase.name, async () => {
        const project = { getItemByExtendedOrProjectPath: () => undefined } as any;
        const items: ProjectInfoItem[] = [];

        await gen.generateFromBehaviorPackFolder(project, makeFolder("bp", [], [testCase.worldgen]), items);

        assert.deepEqual(
          items.map((item) => `${InfoItemType[item.itemType]}: ${item.message}`),
          testCase.expectedMessages
        );
      });
    }
  });
});
