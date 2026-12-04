// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { MarketplaceOfferType } from "./MarketplaceOfferType";
import {
  analyzePackageLayout,
  formatPathList,
  IPackageLayoutInput,
  MaxPackageSizeBytes,
  PackageLayoutRule as R,
} from "./PackageLayoutAnalyzer";

const validWorld = [
  "Content/world_template/manifest.json",
  "Content/world_template/level.dat",
  "Content/world_template/levelname.txt",
  "Content/world_template/resource_packs/rp/manifest.json",
  "Content/world_template/behavior_packs/bp/manifest.json",
  "Store Art/thumbnail_0.jpg",
  "Marketing Art/keyart.jpg",
];

function input(paths: string[], extra: Partial<IPackageLayoutInput> = {}): IPackageLayoutInput {
  return { entries: paths.map((p) => ({ path: p, isDirectory: p.endsWith("/") })), ...extra };
}

describe("analyzePackageLayout", () => {
  const cases: { name: string; input: IPackageLayoutInput; rules: R[] }[] = [
    { name: "valid world package", input: input(validWorld), rules: [] },
    {
      name: "valid add-on package",
      input: input(
        [
          "Content/behavior_packs/bp/manifest.json",
          "Content/resource_packs/rp/manifest.json",
          "Content/resource_packs/rp/textures/a.png",
          "Store Art/thumbnail_0.jpg",
        ],
        { offerType: MarketplaceOfferType.addOn }
      ),
      rules: [],
    },
    { name: "missing Content", input: input(["Store Art/a.jpg"]), rules: [R.contentRootMissing] },
    { name: "missing Store Art", input: input(["Content/skin_pack/manifest.json"]), rules: [R.storeArtRootMissing] },
    {
      name: "lowercase roots",
      input: input(["content/skin_pack/manifest.json", "store art/a.jpg"]),
      rules: [R.rootFolderCasing, R.rootFolderCasing],
    },
    {
      name: "wrapper folder; __MACOSX beside it is still an orphan",
      input: input(["MyWorld/Content/skin_pack/manifest.json", "MyWorld/Store Art/a.jpg", "__MACOSX/._a"]),
      rules: [R.wrapperFolder, R.orphanedFiles],
    },
    {
      name: "alias folder names",
      input: input(["Content/skin_packs/manifest.json", "Store_Art/a.jpg"]),
      rules: [R.storeArtRootMissing, R.aliasFolderName, R.aliasFolderName],
    },
    {
      name: "orphaned files and empty folders",
      input: input([...validWorld, "Content/readme.txt", "notes/", "thumbs.db"]),
      rules: [R.orphanedFiles],
    },
    {
      name: "file directly in a pack container",
      input: input([...validWorld, "Content/world_template/resource_packs/stray.json"]),
      rules: [R.fileInPackContainer],
    },
    {
      name: "behavior packs on a non-add-on offer",
      input: input([...validWorld, "Content/behavior_packs/bp/manifest.json"], {
        offerType: MarketplaceOfferType.world,
      }),
      rules: [R.behaviorPacksNotAllowed],
    },
    {
      name: "behavior packs without an offer type are not judged",
      input: input([...validWorld, "Content/behavior_packs/bp/manifest.json"]),
      rules: [],
    },
    {
      name: "nested archive",
      input: input([...validWorld, "Content/world_template/extra.mcpack"]),
      rules: [R.nestedArchive],
    },
    {
      name: "pack files one folder too deep",
      input: input(["Content/resource_packs/rp/rp/manifest.json", "Store Art/a.jpg"]),
      rules: [R.misplacedPackFiles],
    },
    {
      name: "level.dat one folder too deep",
      input: input([
        "Content/world_template/manifest.json",
        "Content/world_template/levelname.txt",
        "Content/world_template/w/level.dat",
        "Store Art/a.jpg",
      ]),
      rules: [R.misplacedPackFiles],
    },
    {
      name: "double directory names",
      input: input([
        "Content/world_template/manifest.json",
        "Content/world_template/level.dat",
        "Content/world_template/levelname.txt",
        "Content/world_template/Content/skin_pack/manifest.json",
        "Store Art/a.jpg",
      ]),
      rules: [R.misplacedPackFiles],
    },
    {
      name: "duplicate zip entries",
      input: input(validWorld, { duplicatePaths: ["Content/world_template/level.dat"] }),
      rules: [R.duplicateEntries],
    },
    {
      name: "paths that differ only by case",
      input: input([...validWorld, "Store Art/Thumbnail_0.jpg"]),
      rules: [R.caseCollidingPaths],
    },
    {
      name: "manifest lookalike at a pack root",
      input: input([...validWorld, "Content/world_template/old_manifest.json"]),
      rules: [R.manifestLookalike],
    },
    {
      name: "a root-level file named like a required folder doesn't count as the folder",
      input: input(validWorld.filter((p) => !p.startsWith("Store Art/")).concat("Store Art")),
      rules: [R.storeArtRootMissing, R.orphanedFiles],
    },
    {
      name: "a pack without any manifest, and a world without its required files",
      input: input([
        ...validWorld.filter((p) => !p.endsWith("levelname.txt")),
        "Content/world_template/resource_packs/textures_only/textures/stone.png",
      ]),
      rules: [R.misplacedPackFiles, R.misplacedPackFiles],
    },
    ...[undefined, MarketplaceOfferType.world].map((offerType) => ({
      name: `a world folder holding only an embedded pack still needs the world's own files (offer type: ${
        offerType ?? "none"
      })`,
      input: input(
        [
          "Content/world_template/resource_packs/rp/manifest.json",
          "Content/world_template/resource_packs/rp/textures/stone.png",
          "Store Art/a.jpg",
        ],
        { offerType }
      ),
      rules: [R.misplacedPackFiles, R.misplacedPackFiles],
    })),
    {
      name: "an add-on doesn't expect a world, so its packs under world_template/ aren't one",
      input: input(
        [
          "Content/world_template/behavior_packs/bp/manifest.json",
          "Content/world_template/resource_packs/rp/manifest.json",
          "Store Art/a.jpg",
        ],
        { offerType: MarketplaceOfferType.addOn }
      ),
      rules: [],
    },
    {
      name: "an empty world folder entry needs the world's files",
      input: input(["Content/world_template/", "Store Art/a.jpg"]),
      rules: [R.misplacedPackFiles, R.misplacedPackFiles],
    },
    {
      name: "an entry stored with '..' segments is checked by its stored name, and reported as unread",
      input: input([...validWorld, "notes/../Content/world_template/extra.json"], {
        unreadablePaths: ["notes/../Content/world_template/extra.json"],
      }),
      rules: [R.orphanedFiles, R.filesSkippedOnLoad],
    },
    {
      name: "an unreadable central directory is reported rather than treated as duplicate-free",
      input: input(validWorld, { duplicatesChecked: false }),
      rules: [R.filesSkippedOnLoad],
    },
    {
      name: "files the loader skips",
      input: input([...validWorld, "Content/world_template/resource_packs/rp/art.psd"], {
        isLoadable: (leaf) => !leaf.endsWith(".psd"),
      }),
      rules: [R.filesSkippedOnLoad],
    },
    {
      name: "package over 500 MB",
      input: input(validWorld, { archiveSize: MaxPackageSizeBytes + 1 }),
      rules: [R.packageTooLarge],
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const rules = analyzePackageLayout(c.input).map((f) => f.rule);
      expect(rules.sort()).to.deep.equal([...c.rules].sort());
    });
  }

  it("lists orphans like ingestion does", () => {
    const orphans = ["a", "b", "c", "d", "e", "f", "g"];
    expect(formatPathList(orphans)).to.equal("a, b, c, d, e plus 2 more");

    const finding = analyzePackageLayout(input([...validWorld, "x.txt"])).find((f) => f.rule === R.orphanedFiles);
    expect(finding?.message).to.contain("[x.txt]");
  });

  it("tells an offer that can't include a world to move its packs out of the world folder", () => {
    const findings = analyzePackageLayout(
      input(
        [
          "Content/world_template/",
          "Content/world_template/.DS_Store",
          "Content/world_template/behavior_packs/bp/manifest.json",
          "Content/world_template/resource_packs/rp/manifest.json",
          "Store Art/a.jpg",
        ],
        { offerType: MarketplaceOfferType.addOn }
      )
    );

    expect(findings.map((f) => f.rule)).to.deep.equal([R.misplacedPackFiles]);
    expect(findings[0].message).to.contain("Move any packs out of");
  });
});
