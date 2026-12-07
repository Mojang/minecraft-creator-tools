// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import CheckFeatureDeprecationInfoGenerator from "./CheckFeatureDeprecationInfoGenerator";
import { CheckFeatureDeprecationInfoGeneratorTest } from "./CheckFeatureDeprecationInfoData";
import { InfoItemType } from "../../IInfoItemData";
import ProjectInfoItem from "../../ProjectInfoItem";
import { createStubProject } from "../../../test/stubs/app/projects/StubProject";
import { createStubProjectItem } from "../../../test/stubs/app/projects/StubProjectItem";
import { createStubFile } from "../../../test/stubs/app/io/StubFile";
import { ProjectItemType } from "../../../app/IProjectItemData";
import { IBedrockKnowledge } from "../../../knowledge/IBedrockKnowledge";

describe("CheckFeatureDeprecationInfoGenerator", () => {
  let generator: CheckFeatureDeprecationInfoGenerator;

  beforeEach(() => {
    generator = new CheckFeatureDeprecationInfoGenerator();
  });

  it("should have correct id and title", () => {
    expect(generator.id).to.equal("CHECKFEATUREDEPRECATION");
    expect(generator.title).to.be.a("string").and.have.length.above(0);
  });

  it("should return no results for an empty project", async () => {
    const results = await generator.generate(createStubProject());
    expect(results.length).to.equal(0);
  });

  it("should ignore items with non-matching names", async () => {
    const file = createStubFile({ name: "manifest.json", content: '{"fletching_table": {}}' });
    const item = createStubProjectItem({ name: "manifest.json", file });
    const results = await generator.generate(createStubProject([item]));
    expect(results.length).to.equal(0);
  });

  describe("blocks.json", () => {
    it("should report deprecatedBlockOverride for a deprecated block (fletching_table)", async () => {
      const file = createStubFile({ name: "blocks.json", content: '{"fletching_table": {}}' });
      const item = createStubProjectItem({ name: "blocks.json", file });
      const results = await generator.generate(createStubProject([item]));
      const warnings = results.filter(
        (r) => r.generatorIndex === CheckFeatureDeprecationInfoGeneratorTest.deprecatedBlockOverride
      );
      expect(warnings.length).to.equal(1);
    });

    it("should report deprecatedBlockOverride for a deprecated block (smithing_table)", async () => {
      const file = createStubFile({ name: "blocks.json", content: '{"smithing_table": {}}' });
      const item = createStubProjectItem({ name: "blocks.json", file });
      const results = await generator.generate(createStubProject([item]));
      const warnings = results.filter(
        (r) => r.generatorIndex === CheckFeatureDeprecationInfoGeneratorTest.deprecatedBlockOverride
      );
      expect(warnings.length).to.equal(1);
    });

    it("should report two deprecatedBlockOverride warnings when both deprecated blocks are present", async () => {
      const content = JSON.stringify({ fletching_table: {}, smithing_table: {} });
      const file = createStubFile({ name: "blocks.json", content });
      const item = createStubProjectItem({ name: "blocks.json", file });
      const results = await generator.generate(createStubProject([item]));
      const warnings = results.filter(
        (r) => r.generatorIndex === CheckFeatureDeprecationInfoGeneratorTest.deprecatedBlockOverride
      );
      expect(warnings.length).to.equal(2);
    });

    it("should return no results for blocks.json with no deprecated blocks", async () => {
      const file = createStubFile({ name: "blocks.json", content: '{"stone": {}}' });
      const item = createStubProjectItem({ name: "blocks.json", file });
      const results = await generator.generate(createStubProject([item]));
      expect(results.length).to.equal(0);
    });
  });

  describe("terrain_texture.json", () => {
    it("should report deprecatedTerrainTexture for a deprecated texture entry", async () => {
      const content = JSON.stringify({
        texture_data: { smithing_table_top: { textures: "blocks/smithing_table_top" } },
      });
      const file = createStubFile({ name: "terrain_texture.json", content });
      const item = createStubProjectItem({ name: "terrain_texture.json", file });
      const results = await generator.generate(createStubProject([item]));
      const warnings = results.filter(
        (r) => r.generatorIndex === CheckFeatureDeprecationInfoGeneratorTest.deprecatedTerrainTexture
      );
      expect(warnings.length).to.equal(1);
    });

    it("should return no results for terrain_texture.json with no deprecated entries", async () => {
      const content = JSON.stringify({ texture_data: { grass: { textures: "blocks/grass_carried" } } });
      const file = createStubFile({ name: "terrain_texture.json", content });
      const item = createStubProjectItem({ name: "terrain_texture.json", file });
      const results = await generator.generate(createStubProject([item]));
      expect(results.length).to.equal(0);
    });

    it("should return no results for terrain_texture.json with empty texture_data", async () => {
      const file = createStubFile({ name: "terrain_texture.json", content: '{"texture_data": {}}' });
      const item = createStubProjectItem({ name: "terrain_texture.json", file });
      const results = await generator.generate(createStubProject([item]));
      expect(results.length).to.equal(0);
    });
  });

  describe("deprecated texture files at the canonical textures/blocks location", () => {
    it("should report deprecatedTexture for a deprecated texture at the pack's textures/blocks location", async () => {
      const item = createStubProjectItem({
        name: "smithing_table_top.png",
        getPackRelativePath: async () => "/textures/blocks/smithing_table_top.png",
      });
      const results = await generator.generate(createStubProject([item]));
      const warnings = results.filter(
        (r) => r.generatorIndex === CheckFeatureDeprecationInfoGeneratorTest.deprecatedTexture
      );
      expect(warnings.length).to.equal(1);
    });

    it("should report deprecatedTexture for a deprecated texture at a subpack's textures/blocks location", async () => {
      const item = createStubProjectItem({
        name: "smithing_table_top.png",
        getPackRelativePath: async () => "/subpacks/high_res/textures/blocks/smithing_table_top.png",
      });
      const results = await generator.generate(createStubProject([item]));
      const warnings = results.filter(
        (r) => r.generatorIndex === CheckFeatureDeprecationInfoGeneratorTest.deprecatedTexture
      );
      expect(warnings.length).to.equal(1);
    });

    it("should return no results for a non-deprecated texture at the textures/blocks location", async () => {
      const item = createStubProjectItem({
        name: "grass_carried.png",
        getPackRelativePath: async () => "/textures/blocks/grass_carried.png",
      });
      const results = await generator.generate(createStubProject([item]));
      expect(results.length).to.equal(0);
    });

    it("should not flag a deprecated texture filename whose parent folder is merely named blocks", async () => {
      const item = createStubProjectItem({
        name: "smithing_table_top.png",
        getPackRelativePath: async () => "/textures/harness/blocks/smithing_table_top.png",
      });
      const results = await generator.generate(createStubProject([item]));
      expect(results.length).to.equal(0);
    });

    it("should not flag a deprecated texture filename outside textures/blocks", async () => {
      const item = createStubProjectItem({
        name: "smithing_table_top.png",
        getPackRelativePath: async () => "/textures/smithing_table_top.png",
      });
      const results = await generator.generate(createStubProject([item]));
      expect(results.length).to.equal(0);
    });
  });

  describe("deprecated components", () => {
    const componentWarnings = (results: ProjectInfoItem[]) =>
      results.filter((r) => r.generatorIndex === CheckFeatureDeprecationInfoGeneratorTest.deprecatedComponent);

    const manifestFile = (minEngineVersion: number[]) =>
      createStubFile({
        name: "manifest.json",
        content: JSON.stringify({ header: { min_engine_version: minEngineVersion } }),
      });

    /**
     * A definition file in a behavior pack whose manifest declares the given min_engine_version, optionally
     * with a stray manifest.json (also discovered as a behavior pack manifest) in the definition's folder.
     */
    const packFiles = (name: string, content: object, minEngineVersion: number[], strayMinEngineVersion?: number[]) => {
      const manifest = manifestFile(minEngineVersion);
      const stray = strayMinEngineVersion ? manifestFile(strayMinEngineVersion) : undefined;
      const packFolder = { files: { "manifest.json": manifest }, parentFolder: null };
      const definitionFolder = { files: stray ? { "manifest.json": stray } : {}, parentFolder: packFolder };
      const manifestItems = [manifest, ...(stray ? [stray] : [])].map((file) =>
        createStubProjectItem({ itemType: ProjectItemType.behaviorPackManifestJson, file })
      );
      const file = Object.assign(createStubFile({ name, content: JSON.stringify(content) }), {
        parentFolder: definitionFolder,
      });

      return { file, manifestItems };
    };

    const lamp = (formatVersion: string | undefined, rootComponents: object, permutationComponents: object) => ({
      format_version: formatVersion,
      "minecraft:block": {
        description: { identifier: "demo:lamp" },
        components: { "minecraft:light_emission": 15, ...rootComponents },
        permutations: [{ condition: "true", components: permutationComponents }],
      },
    });

    const validateLamp = async (
      formatVersion: string | undefined,
      minEngineVersion: number[],
      knowledge?: IBedrockKnowledge
    ) => {
      const onInteract = { "minecraft:on_interact": {} };
      const { file, manifestItems } = packFiles(
        "lamp.json",
        lamp(formatVersion, onInteract, onInteract),
        minEngineVersion
      );
      const item = createStubProjectItem({ itemType: ProjectItemType.blockTypeBehavior, file });

      return componentWarnings(
        await new CheckFeatureDeprecationInfoGenerator(knowledge).generate(createStubProject([item, ...manifestItems]))
      );
    };

    it("warns once about a block component the engine deprecates and names its script replacement", async () => {
      const warnings = await validateLamp("1.21.100", [1, 21, 100]);

      expect(warnings.length).to.equal(1);
      expect(warnings[0]).to.include({ itemType: InfoItemType.warning, data: "minecraft:on_interact" });
      expect(warnings[0].message).to.contain("onPlayerInteract");
    });

    const holidayCreatorCases: { name: string; formatVersion: string; minEngineVersion: number[]; warns: boolean }[] = [
      {
        name: "is quiet before the format_version the format histories say it stopped working",
        formatVersion: "1.20.70",
        minEngineVersion: [1, 20, 0],
        warns: false,
      },
      { name: "warns from that format_version", formatVersion: "1.20.80", minEngineVersion: [1, 20, 0], warns: true },
      {
        name: "warns at an older format_version when the pack requires a game without the experiment",
        formatVersion: "1.20.70",
        minEngineVersion: [1, 21, 20],
        warns: true,
      },
    ];

    for (const c of holidayCreatorCases) {
      it(`for a Holiday Creator Features component, ${c.name}`, async () => {
        expect((await validateLamp(c.formatVersion, c.minEngineVersion)).length).to.equal(c.warns ? 1 : 0);
      });
    }

    it("checks an older version slice against that slice's own pack manifest", async () => {
      // The base pack requires a game without Holiday Creator Features; the newest slice is clean.
      const baseManifest = manifestFile([1, 26, 60]);
      const sliceManifest = manifestFile([1, 20, 0]);
      const baseFolder = { files: { "manifest.json": baseManifest }, parentFolder: null };
      const base = Object.assign(
        createStubFile({
          name: "lamp.json",
          content: JSON.stringify(lamp("1.20.70", { "minecraft:on_interact": {} }, {})),
        }),
        { parentFolder: { files: {}, parentFolder: baseFolder } }
      );
      const newest = createStubFile({ name: "lamp.json", content: JSON.stringify(lamp("1.20.70", {}, {})) });
      const item = createStubProjectItem({
        itemType: ProjectItemType.blockTypeBehavior,
        file: newest,
        variants: [
          { label: "", file: base },
          { label: "1.21.100", file: newest },
        ],
      });
      const manifestItem = createStubProjectItem({
        itemType: ProjectItemType.behaviorPackManifestJson,
        file: sliceManifest,
        variants: [
          { label: "", file: baseManifest },
          { label: "1.21.100", file: sliceManifest },
        ],
      });

      const warnings = componentWarnings(await generator.generate(createStubProject([item, manifestItem])));

      expect(warnings.length).to.equal(1);
    });

    it("names the component an event needs to fire", async () => {
      const { file, manifestItems } = packFiles(
        "pad.json",
        { format_version: "1.21.0", "minecraft:block": { components: { "minecraft:on_fall_on": {} } } },
        [1, 21, 0]
      );
      const item = createStubProjectItem({ itemType: ProjectItemType.blockTypeBehavior, file });

      const warnings = componentWarnings(await generator.generate(createStubProject([item, ...manifestItems])));

      expect(warnings.map((w) => w.message).join())
        .to.contain("onEntityFallOn")
        .and.contain("minecraft:entity_fall_on");
    });

    it("gives a removed component's replacement advice", async () => {
      const { file, manifestItems } = packFiles(
        "cube.json",
        { format_version: "1.21.0", "minecraft:block": { components: { "minecraft:unit_cube": {} } } },
        [1, 21, 0]
      );
      const item = createStubProjectItem({ itemType: ProjectItemType.blockTypeBehavior, file });

      const warnings = componentWarnings(await generator.generate(createStubProject([item, ...manifestItems])));

      expect(warnings.map((w) => w.message).join()).to.contain("minecraft:geometry.full_block");
    });

    describe("a deprecation the engine data dates", () => {
      const knowledge = {
        molang: { queries: [], math: [] },
        commands: [],
        deprecatedComponents: {
          // friction is in the format histories' removed list from 1.19.20, but the engine's exact date wins.
          block: [{ name: "minecraft:friction", sinceFormatVersion: "1.26.50", currentUntilFormatVersion: "1.26.40" }],
          entity: [{ name: "test:legacy", sinceFormatVersion: "1.26.50" }],
          item: [],
        },
      } as unknown as IBedrockKnowledge;

      const validateEntity = async (
        formatVersion: string | undefined,
        minEngineVersion: number[],
        strayMinEngineVersion?: number[]
      ) => {
        const content = {
          format_version: formatVersion,
          "minecraft:entity": {
            description: { identifier: "demo:mob" },
            component_groups: { g: { "test:legacy": {} } },
          },
        };
        const { file, manifestItems } = packFiles("mob.json", content, minEngineVersion, strayMinEngineVersion);
        const item = createStubProjectItem({ itemType: ProjectItemType.entityTypeBehavior, file });

        return componentWarnings(
          await new CheckFeatureDeprecationInfoGenerator(knowledge).generate(
            createStubProject([item, ...manifestItems])
          )
        );
      };

      const cases: {
        name: string;
        formatVersion?: string;
        minEngineVersion: number[];
        strayMinEngineVersion?: number[];
        warns: boolean;
      }[] = [
        { name: "is quiet below it", formatVersion: "1.26.40", minEngineVersion: [1, 26, 60], warns: false },
        { name: "warns from it", formatVersion: "1.26.50", minEngineVersion: [1, 26, 0], warns: true },
        {
          name: "ignores a malformed format_version",
          formatVersion: "1.26.50junk",
          minEngineVersion: [1, 26, 0],
          warns: false,
        },
        {
          name: "uses the pack min_engine_version without a format_version",
          minEngineVersion: [1, 26, 60],
          warns: true,
        },
        {
          name: "uses the pack's own manifest, not a stray one nested inside it (warns)",
          minEngineVersion: [1, 26, 60],
          strayMinEngineVersion: [1, 26, 0],
          warns: true,
        },
        {
          name: "uses the pack's own manifest, not a stray one nested inside it (quiet)",
          minEngineVersion: [1, 26, 0],
          strayMinEngineVersion: [1, 26, 60],
          warns: false,
        },
      ];

      for (const c of cases) {
        it(c.name, async () => {
          expect((await validateEntity(c.formatVersion, c.minEngineVersion, c.strayMinEngineVersion)).length).to.equal(
            c.warns ? 1 : 0
          );
        });
      }

      it("isn't dated earlier by the format histories when the engine lists the component as current later", async () => {
        const block = (formatVersion: string) =>
          packFiles(
            "ice.json",
            { format_version: formatVersion, "minecraft:block": { components: { "minecraft:friction": 0.1 } } },
            [1, 26, 60]
          );
        const counts = [];

        for (const formatVersion of ["1.21.0", "1.26.50"]) {
          const { file, manifestItems } = block(formatVersion);
          const item = createStubProjectItem({ itemType: ProjectItemType.blockTypeBehavior, file });
          const results = await new CheckFeatureDeprecationInfoGenerator(knowledge).generate(
            createStubProject([item, ...manifestItems])
          );
          counts.push(componentWarnings(results).length);
        }

        expect(counts).to.deep.equal([0, 1]);
      });
    });
  });
});
