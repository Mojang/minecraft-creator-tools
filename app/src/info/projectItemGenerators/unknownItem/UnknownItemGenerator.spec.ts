// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import UnknownItemGenerator from "./UnknownItemGenerator";
import { UnknownItemGeneratorTest } from "./UnknownItemData";
import { createStubProjectItem } from "../../../test/stubs/app/projects/StubProjectItem";
import { createStubProject } from "../../../test/stubs/app/projects/StubProject";
import { ProjectItemType } from "../../../app/IProjectItemData";
import { InfoItemType } from "../../IInfoItemData";

const noOpContentIndex = { insert: () => {} } as any;

describe("UnknownItemGenerator", () => {
  const gen = new UnknownItemGenerator();

  it("has expected id and title", () => {
    assert.strictEqual(gen.id, "UNKJSON");
    assert.strictEqual(gen.title, "Unknown JSON");
  });

  it("returns [] for a non-unknown-json item type", async () => {
    const item = createStubProjectItem({ itemType: ProjectItemType.entityTypeBehavior });
    const results = await gen.generate(item, noOpContentIndex);
    assert.deepEqual(results, []);
  });

  it("emits unknownItemTypeFound error for unknownJson item", async () => {
    const item = createStubProjectItem({ itemType: ProjectItemType.unknownJson });
    const results = await gen.generate(item, noOpContentIndex);

    assert.lengthOf(results, 1);
    assert.strictEqual(results[0].itemType, InfoItemType.error);
    assert.strictEqual(results[0].generatorIndex, UnknownItemGeneratorTest.unknownItemTypeFound);
  });

  // Creator Tools keeps its own working files in design_packs/ and .mct/ beside the packs, at a workspace
  // root: the root of the project, or of an archive saved in it. Anywhere in a pack, same-named folders
  // ship with the pack: inside a pack's folder, or beside the manifest.json of a root that's itself a
  // pack or world template.
  const creatorToolsFolderCases: {
    projectPath: string;
    /** Manifest items in the project, by project path. */
    manifests?: { [projectPath: string]: ProjectItemType };
    flagged: boolean;
  }[] = [
    { projectPath: "/design_packs/glow_beetle.design.json", flagged: false },
    { projectPath: "/design_packs/contoso_work_dp/glow_beetle.design.json", flagged: false },
    { projectPath: "/Design_Packs/contoso_work_dp/notes.json", flagged: false },
    { projectPath: "/.mct/mcp/prefs.json", flagged: false },
    { projectPath: "/design_packs/old_designs.zip#/glow_beetle.design.json", flagged: false },
    { projectPath: "/backup.zip#/design_packs/glow_beetle.design.json", flagged: false },
    { projectPath: "/addon.mcaddon#/.mct/mcp/prefs.json", flagged: false },
    { projectPath: "/behavior_packs/demo_bp/design_packs/bad.json", flagged: true },
    { projectPath: "/resource_packs/demo_rp/design_packs/bad.json", flagged: true },
    { projectPath: "/resource_packs/demo_rp/design_packs/contoso_demo_dp/model.json", flagged: true },
    { projectPath: "/backup.zip#/behavior_packs/demo_bp/design_packs/bad.json", flagged: true },
    { projectPath: "/behavior_packs/demo_bp/misc/notes.json", flagged: true },
    { projectPath: "/behavior_packs/demo_bp/my_design_packs/notes.json", flagged: true },
    { projectPath: "/behavior_packs/demo_bp/.mct_notes.json", flagged: true },
    // A "#" in an ordinary folder name isn't an archive boundary, so this isn't an archive root.
    { projectPath: "/behavior_packs/demo_bp/notes#/design_packs/bad.json", flagged: true },
    // A root that holds a pack's or world template's manifest.json is the pack itself.
    {
      projectPath: "/design_packs/notes.json",
      manifests: { "/manifest.json": ProjectItemType.behaviorPackManifestJson },
      flagged: true,
    },
    {
      projectPath: "/addon.mcaddon#/demo_bp.mcpack#/design_packs/bad.json",
      manifests: { "/addon.mcaddon#/demo_bp.mcpack#/manifest.json": ProjectItemType.behaviorPackManifestJson },
      flagged: true,
    },
    {
      projectPath: "/demo_rp.mcpack#/.mct/prefs.json",
      manifests: { "/demo_rp.mcpack#/manifest.json": ProjectItemType.resourcePackManifestJson },
      flagged: true,
    },
    {
      projectPath: "/world.mctemplate#/design_packs/notes.json",
      manifests: { "/world.mctemplate#/manifest.json": ProjectItemType.worldTemplateManifestJson },
      flagged: true,
    },
    // Manifests anywhere else don't make the root a pack, and neither do design packs or other files
    // named manifest.json.
    {
      projectPath: "/addon.mcaddon#/design_packs/notes.json",
      manifests: { "/addon.mcaddon#/demo_bp.mcpack#/manifest.json": ProjectItemType.behaviorPackManifestJson },
      flagged: false,
    },
    {
      projectPath: "/design_packs/contoso_dp/model.json",
      manifests: {
        "/behavior_packs/demo_bp/manifest.json": ProjectItemType.behaviorPackManifestJson,
        "/design_packs/contoso_dp/manifest.json": ProjectItemType.designPackManifestJson,
      },
      flagged: false,
    },
    {
      projectPath: "/design_packs/notes.json",
      manifests: { "/manifest.json": ProjectItemType.unknownJson },
      flagged: false,
    },
  ];

  for (const testCase of creatorToolsFolderCases) {
    const manifests = testCase.manifests ?? {};
    const besideManifests = Object.keys(manifests).length
      ? ` with ${Object.entries(manifests)
          .map(([projectPath, itemType]) => `${projectPath} (${ProjectItemType[itemType]})`)
          .join(", ")}`
      : "";

    it(`${testCase.flagged ? "flags" : "skips"} unknown JSON at ${testCase.projectPath}${besideManifests}`, async () => {
      const manifestItems = Object.entries(manifests).map(([projectPath, itemType]) =>
        createStubProjectItem({ itemType, projectPath })
      );
      const item = createStubProjectItem({
        itemType: ProjectItemType.unknownJson,
        projectPath: testCase.projectPath,
        project: createStubProject(manifestItems),
      });
      const results = await gen.generate(item, noOpContentIndex);

      assert.lengthOf(results, testCase.flagged ? 1 : 0);
    });
  }
});
