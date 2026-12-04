// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import CheckPackIconsGenerator from "./CheckPackIconsGenerator";
import { CheckPackIconsGeneratorTest, PackIconRules } from "./CheckPackIconsData";
import { createStubProject } from "../../../test/stubs/app/projects/StubProject";
import { createStubFile } from "../../../test/stubs/app/io/StubFile";
import { createStubPack } from "../../../test/stubs/app/projects/StubPack";
import { pngBytes } from "../../../test/validationRulePairs/PairFixtureBuilders";
import { PackType } from "../../../minecraft/Pack";
import { InfoItemType } from "../../IInfoItemData";
import IFile from "../../../storage/IFile";

describe("CheckPackIconsGenerator", () => {
  let generator: CheckPackIconsGenerator;

  beforeEach(() => {
    generator = new CheckPackIconsGenerator();
  });

  it("should have correct id and title", () => {
    expect(generator.id).to.equal("CPACKICON");
    expect(generator.title).to.be.a("string").and.have.length.above(0);
  });

  it("should return no results for a project with no packs", async () => {
    const results = await generator.generate(createStubProject());
    expect(results.length).to.equal(0);
  });

  it("should not check icon for skin packs (they are exempt)", async () => {
    // Skin packs do not require a pack icon; generator should skip them entirely
    const pack = createStubPack({ packType: PackType.skin, getFiles: async () => [] });
    const results = await generator.generate(createStubProject([], [pack]));
    expect(results.length).to.equal(0);
  });

  it("should not check icon for design packs (they are exempt)", async () => {
    const pack = createStubPack({ packType: PackType.design, getFiles: async () => [] });
    const results = await generator.generate(createStubProject([], [pack]));
    expect(results.length).to.equal(0);
  });

  // Minecraft loads a pack without an icon and shows a default one, so only a
  // missing icon is a warning; the other icon problems stay errors.
  const ruleCases: { rule: CheckPackIconsGeneratorTest; severity: InfoItemType; scenario: string; icons: IFile[] }[] = [
    {
      rule: CheckPackIconsGeneratorTest.NoIconFound,
      severity: InfoItemType.warning,
      scenario: "a resource pack has no pack_icon.png",
      icons: [],
    },
    {
      rule: CheckPackIconsGeneratorTest.MultipleIconsFound,
      severity: InfoItemType.error,
      scenario: "a pack has more than one pack icon",
      icons: [
        createStubFile({ name: "pack_icon.png", content: null }),
        createStubFile({ name: "pack_icon.png", content: null }),
      ],
    },
    {
      // null content → parseImageMetadata returns null
      rule: CheckPackIconsGeneratorTest.IconNotValidImage,
      severity: InfoItemType.error,
      scenario: "the icon file cannot be parsed as an image",
      icons: [createStubFile({ name: "pack_icon.png", content: null })],
    },
    {
      rule: CheckPackIconsGeneratorTest.IconNotValidSize,
      severity: InfoItemType.error,
      scenario: "the icon is square but not a power of two",
      icons: [createStubFile({ name: "pack_icon.png", content: pngBytes(17, 17) })],
    },
  ];

  for (const { rule, severity, scenario, icons } of ruleCases) {
    it(`should report ${CheckPackIconsGeneratorTest[rule]} as ${InfoItemType[severity]} when ${scenario}`, async () => {
      const pack = createStubPack({ packType: PackType.resource, name: "my-rp", getFiles: async () => icons });
      const results = await generator.generate(createStubProject([], [pack]));

      expect(results.map((result) => [result.generatorIndex, result.itemType])).to.deep.equal([[rule, severity]]);
      // The catalog declares the same severity the generator reports.
      expect(PackIconRules[rule].severities).to.deep.equal([severity]);
    });
  }
});
