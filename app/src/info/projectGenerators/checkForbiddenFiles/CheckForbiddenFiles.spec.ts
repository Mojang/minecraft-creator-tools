// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import CheckForbiddenFilesGenerator from "./CheckForbiddenFiles";
import { ForbiddenTests } from "./CheckForbiddenFilesData";
import { createStubProject } from "../../../test/stubs/app/projects/StubProject";
import { createStubProjectItem } from "../../../test/stubs/app/projects/StubProjectItem";
import { createStubPack } from "../../../test/stubs/app/projects/StubPack";
import { PackType } from "../../../minecraft/Pack";
import { ProjectItemType } from "../../../app/IProjectItemData";
import { InfoItemType } from "../../IInfoItemData";
import { ProjectInfoSuite } from "../../IProjectInfoData";
import GeneratorRegistrations from "../../registration/GeneratorRegistrations";

describe("CheckForbiddenFilesGenerator", () => {
  let generator: CheckForbiddenFilesGenerator;

  beforeEach(() => {
    generator = new CheckForbiddenFilesGenerator();
  });

  it("should have correct id and title", () => {
    expect(generator.id).to.equal("FORBFILE");
    expect(generator.title).to.be.a("string").and.have.length.above(0);
  });

  it("should return no results for a project with no packs", async () => {
    const project = createStubProject([], []);
    const results = await generator.generate(project);
    expect(results.length).to.equal(0);
  });

  describe("extension allowlist", () => {
    it("should not flag a .json file in a resource pack", async () => {
      const item = createStubProjectItem({ name: "entity.json", projectPath: "RP/entity.json" });
      const pack = createStubPack({ items: [item], packType: PackType.resource });
      const results = await generator.generate(createStubProject([], [pack]));
      const extErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.ExtNotInAllowList.id);
      expect(extErrors.length).to.equal(0);
    });

    it("should flag a .exe file in a resource pack", async () => {
      const item = createStubProjectItem({ name: "bad.exe", projectPath: "RP/bad.exe" });
      const pack = createStubPack({ items: [item], packType: PackType.resource });
      const results = await generator.generate(createStubProject([], [pack]));
      const extErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.ExtNotInAllowList.id);
      expect(extErrors.length).to.equal(1);
    });

    it("should not flag .js files in a behavior pack (allowed there but not in resource pack)", async () => {
      const item = createStubProjectItem({ name: "script.js", projectPath: "BP/scripts/script.js" });
      const pack = createStubPack({ items: [item], packType: PackType.behavior });
      const results = await generator.generate(createStubProject([], [pack]));
      const extErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.ExtNotInAllowList.id);
      expect(extErrors.length).to.equal(0);
    });

    it("should flag a .js file in a resource pack (not in allowlist)", async () => {
      const item = createStubProjectItem({ name: "script.js", projectPath: "RP/script.js" });
      const pack = createStubPack({ items: [item], packType: PackType.resource });
      const results = await generator.generate(createStubProject([], [pack]));
      const extErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.ExtNotInAllowList.id);
      expect(extErrors.length).to.equal(1);
    });

    it("should not flag any extension for a design pack (allows all)", async () => {
      const item = createStubProjectItem({ name: "anything.xyz", projectPath: "DP/anything.xyz" });
      const pack = createStubPack({ items: [item], packType: PackType.design });
      const results = await generator.generate(createStubProject([], [pack]));
      const extErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.ExtNotInAllowList.id);
      expect(extErrors.length).to.equal(0);
    });

    it("should not flag a folder item (path ending with /) even if extension is not in allowlist", async () => {
      const item = createStubProjectItem({ name: "subfolder", projectPath: "RP/subfolder/" });
      const pack = createStubPack({ items: [item], packType: PackType.resource });
      const results = await generator.generate(createStubProject([], [pack]));
      const extErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.ExtNotInAllowList.id);
      expect(extErrors.length).to.equal(0);
    });
  });

  describe("blocked file names", () => {
    it("reports a warning in the default suite and an error in the marketplace suite", async () => {
      const item = createStubProjectItem({ name: "contents.json", projectPath: "RP/contents.json" });
      const project = createStubProject([], [createStubPack({ items: [item], packType: PackType.resource })]);
      const severityIn = async (suite: ProjectInfoSuite) => {
        GeneratorRegistrations.configureForSuite(generator, suite);
        const results = await generator.generate(project);
        return results.filter((r) => r.generatorIndex === ForbiddenTests.InvalidFileName.id).map((r) => r.itemType);
      };

      expect(await severityIn(ProjectInfoSuite.defaultInDevelopment)).to.deep.equal([InfoItemType.warning]);
      expect(await severityIn(ProjectInfoSuite.marketplace)).to.deep.equal([InfoItemType.error]);
    });

    it("should flag a blocked file name in a resource pack", async () => {
      const item = createStubProjectItem({ name: "Contents.json", projectPath: "RP/Contents.json" });
      const pack = createStubPack({ items: [item], packType: PackType.resource });
      const results = await generator.generate(createStubProject([], [pack]));
      const nameErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.InvalidFileName.id);
      expect(nameErrors.length).to.equal(1);
    });

    const pathCases: { packType: PackType; name: string; projectPath: string; blocked: boolean }[] = [
      {
        packType: PackType.resource,
        name: "end.txt",
        projectPath: "/Content/resource_packs/rp/credits/end.txt",
        blocked: true,
      },
      {
        packType: PackType.resource,
        name: "mcoin.png",
        projectPath: "/Content/resource_packs/rp/UI/MCoin.png",
        blocked: true,
      },
      {
        packType: PackType.resource,
        name: "x.json",
        projectPath: "/Content/resource_packs/rp/shaders/x.json",
        blocked: true,
      },
      {
        packType: PackType.skin,
        name: "contents.json",
        projectPath: "/Content/skin_pack/contents.json",
        blocked: true,
      },
      { packType: PackType.resource, name: "contents.json", projectPath: "contents.json", blocked: true },
      {
        packType: PackType.resource,
        name: "end.txt",
        projectPath: "/Content/resource_packs/rp/texts/end.txt",
        blocked: false,
      },
      {
        packType: PackType.resource,
        name: "mcoin.png.bak",
        projectPath: "/Content/resource_packs/rp/ui/mcoin.png.bak",
        blocked: false,
      },
      {
        packType: PackType.resource,
        name: "foo_contents.json",
        projectPath: "/Content/resource_packs/rp/foo_contents.json",
        blocked: false,
      },
      {
        packType: PackType.resource,
        name: "x.json",
        projectPath: "/Content/resource_packs/rp/my_shaders/x.json",
        blocked: false,
      },
    ];

    for (const c of pathCases) {
      it(`${c.blocked ? "flags" : "allows"} ${c.projectPath}`, async () => {
        const item = createStubProjectItem({ name: c.name, projectPath: c.projectPath });
        // The pack root, such as "/Content/resource_packs/rp/" or "/Content/skin_pack/".
        const packPath = /^\/Content\/(resource_packs\/[^/]+|behavior_packs\/[^/]+|skin_pack)\//.exec(
          c.projectPath
        )?.[0];
        const pack = createStubPack({ items: [item], packType: c.packType, projectPath: packPath });
        const results = await generator.generate(createStubProject([], [pack]));
        const nameErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.InvalidFileName.id);
        expect(nameErrors.length).to.equal(c.blocked ? 1 : 0);
      });
    }

    it("matches inside the pack, so a pack folder named shaders isn't blocked", async () => {
      const item = createStubProjectItem({
        name: "manifest.json",
        projectPath: "/Content/resource_packs/shaders/manifest.json",
      });
      const pack = createStubPack({
        items: [item],
        packType: PackType.resource,
        projectPath: "/Content/resource_packs/shaders/",
      });
      const results = await generator.generate(createStubProject([], [pack]));
      expect(results.filter((r) => r.generatorIndex === ForbiddenTests.InvalidFileName.id)).to.have.length(0);
    });

    it("reports a blocked file in a world's own resource pack once, not again for the world", async () => {
      const worldManifest = createStubProjectItem({
        name: "manifest.json",
        projectPath: "/Content/world_template/manifest.json",
        itemType: ProjectItemType.worldTemplateManifestJson,
      });
      const contents = createStubProjectItem({
        name: "contents.json",
        projectPath: "/Content/world_template/resource_packs/rp/contents.json",
      });
      const pack = createStubPack({
        items: [contents],
        packType: PackType.resource,
        projectPath: "/Content/world_template/resource_packs/rp/",
      });
      const results = await generator.generate(createStubProject([worldManifest, contents], [pack]));
      expect(results.filter((r) => r.generatorIndex === ForbiddenTests.InvalidFileName.id)).to.have.length(1);

      // A file under resource_packs/ that no pack covers is still checked with the world.
      const loose = createStubProjectItem({
        name: "contents.json",
        projectPath: "/Content/world_template/resource_packs/contents.json",
      });
      const looseResults = await generator.generate(createStubProject([worldManifest, loose], []));
      expect(looseResults.filter((r) => r.generatorIndex === ForbiddenTests.InvalidFileName.id)).to.have.length(1);
    });

    it("should not flag an allowed file name", async () => {
      const item = createStubProjectItem({ name: "manifest.json", projectPath: "RP/manifest.json" });
      const pack = createStubPack({ items: [item], packType: PackType.resource });
      const results = await generator.generate(createStubProject([], [pack]));
      const nameErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.InvalidFileName.id);
      expect(nameErrors.length).to.equal(0);
    });
  });

  describe("invalid characters in path", () => {
    it("should flag a file with $ in the project path", async () => {
      const item = createStubProjectItem({ name: "entity.json", projectPath: "RP/$entity.json" });
      const pack = createStubPack({ items: [item], packType: PackType.resource });
      const results = await generator.generate(createStubProject([], [pack]));
      const charErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.ContainsInvalidCharacter.id);
      expect(charErrors.length).to.equal(1);
    });

    it("should not flag a file with a clean path", async () => {
      const item = createStubProjectItem({ name: "entity.json", projectPath: "RP/entities/entity.json" });
      const pack = createStubPack({ items: [item], packType: PackType.resource });
      const results = await generator.generate(createStubProject([], [pack]));
      const charErrors = results.filter((r) => r.generatorIndex === ForbiddenTests.ContainsInvalidCharacter.id);
      expect(charErrors.length).to.equal(0);
    });
  });
});
