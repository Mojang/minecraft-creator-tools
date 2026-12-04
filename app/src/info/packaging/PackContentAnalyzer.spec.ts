// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { MarketplaceOfferType } from "./MarketplaceOfferType";
import { analyzePackContents, describeRejectedPackVersion, PackContentRule as R } from "./PackContentAnalyzer";

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const pngHeader = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0,
  0,
  0,
  13,
  ...ascii("IHDR"),
  0,
  0,
  0,
  64,
  0,
  0,
  0,
  64,
  8,
  6,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
]);

const musicPack = (overrides: Record<string, Uint8Array | undefined> = {}) => {
  const files: Record<string, Uint8Array | undefined> = {
    "Content/music_pack/song/manifest.json": json({ header: { version: [1, 0, 0] }, modules: [{ type: "music" }] }),
    "Content/music_pack/song/sounds/song.ogg": new Uint8Array(ascii("OggS")),
    "Content/music_pack/song/sounds/client_sound_definitions.json": json({}),
    "Content/music_pack/song/sounds/server_sound_definitions.json": json({
      "minecraft:server_sound_definitions": [
        { sound_event_name: "record.song", music_info: { genres: [], moods: [] } },
      ],
    }),
    "Content/music_pack/song/texts/languages.json": json(["en_US"]),
    "Content/music_pack/song/texts/en_US.lang": new TextEncoder().encode("music.record.song.title=Song\t## comment\n"),
    ...overrides,
  };
  return files;
};

async function rulesFor(files: Record<string, Uint8Array | undefined>, offerType?: MarketplaceOfferType) {
  const paths = Object.keys(files).filter((p) => files[p] !== undefined);
  const findings = await analyzePackContents({
    entries: paths.map((path) => ({ path, isDirectory: false })),
    read: async (path) => files[path],
    offerType,
  });
  return findings.map((f) => f.rule);
}

describe("analyzePackContents", () => {
  const cases: {
    name: string;
    files: Record<string, Uint8Array | undefined>;
    offerType?: MarketplaceOfferType;
    rules: R[];
  }[] = [
    { name: "valid music pack", files: musicPack(), rules: [] },
    {
      name: "music pack with two oggs and no languages.json",
      files: musicPack({
        "Content/music_pack/song/sounds/b.ogg": new Uint8Array(ascii("OggS")),
        "Content/music_pack/song/texts/languages.json": undefined,
      }),
      rules: [R.musicPackStructure],
    },
    {
      name: "language listed without a .lang file",
      files: musicPack({ "Content/music_pack/song/texts/languages.json": json(["en_US", "fr_FR"]) }),
      rules: [R.musicPackMetadata],
    },
    {
      name: "two tracks",
      files: musicPack({
        "Content/music_pack/song/sounds/server_sound_definitions.json": json({
          "minecraft:server_sound_definitions": [
            { sound_event_name: "a", music_info: {} },
            { sound_event_name: "b", music_info: {} },
          ],
        }),
      }),
      rules: [R.musicPackMetadata],
    },
    {
      name: "track title missing",
      files: musicPack({ "Content/music_pack/song/texts/en_US.lang": new TextEncoder().encode("other=x") }),
      rules: [R.musicPackMetadata],
    },
    {
      name: "track in a subfolder of sounds/",
      files: musicPack({
        "Content/music_pack/song/sounds/song.ogg": undefined,
        "Content/music_pack/song/sounds/export/song.ogg": new Uint8Array(ascii("OggS")),
      }),
      rules: [R.musicPackStructure],
    },
    {
      name: "a manifest that isn't JSON is reported rather than skipping the music module check",
      files: musicPack({ "Content/music_pack/song/manifest.json": new TextEncoder().encode("{ not json") }),
      rules: [R.musicPackStructure],
    },
    {
      name: "music_info that isn't an object is reported, not thrown",
      files: musicPack({
        "Content/music_pack/song/sounds/server_sound_definitions.json": json({
          "minecraft:server_sound_definitions": [{ sound_event_name: "record.song", music_info: false }],
        }),
      }),
      rules: [R.musicPackMetadata],
    },
    {
      name: "rejected manifest version, inside a wrapper folder",
      files: {
        "Wrap/Content/skin_pack/manifest.json": json({ header: { version: "1.0.0-beta" } }),
        "Wrap/Store Art/a.jpg": new Uint8Array(),
      },
      rules: [R.manifestVersionRejected],
    },
    {
      name: "Texts/en_us.lang and SubPacks are flagged",
      files: {
        "Content/resource_packs/rp/Texts/en_us.lang": new Uint8Array(),
        "Content/resource_packs/rp/SubPacks/low/manifest.json": json({}),
      },
      rules: [R.pathCasingIgnored, R.pathCasingIgnored, R.subpacksCasingIgnored],
    },
    {
      name: "extra lang folders don't matter when the pack's own localization is spelled correctly",
      files: {
        "Content/resource_packs/rp/texts/languages.json": json(["en_US"]),
        "Content/resource_packs/rp/texts/en_US.lang": new Uint8Array(),
        "Content/resource_packs/rp/extras/Texts/example.lang": new Uint8Array(),
        "Content/resource_packs/rp/extras/texts/en_us.lang": new Uint8Array(),
      },
      rules: [],
    },
    {
      name: "each pack's localization is judged on its own",
      files: {
        "Content/resource_packs/good/texts/languages.json": json(["en_US"]),
        "Content/resource_packs/bad/Texts/languages.json": json(["en_US"]),
      },
      rules: [R.pathCasingIgnored],
    },
    {
      name: "a miscased Texts folder that holds no lang files is fine",
      files: { "Content/resource_packs/rp/textures/ui/Texts/label.png": new Uint8Array() },
      rules: [],
    },
    {
      name: "an Education offer, which needs no languages.json, gets warnings for miscased lang names",
      files: { "Content/resource_packs/rp/Texts/en_us.lang": new Uint8Array() },
      offerType: MarketplaceOfferType.edu,
      rules: [R.subpacksCasingIgnored, R.subpacksCasingIgnored],
    },
    {
      name: "exact texts/en_US.lang and subpacks are fine",
      files: {
        "Content/resource_packs/rp/texts/en_US.lang": new Uint8Array(),
        "Content/resource_packs/rp/subpacks/low/manifest.json": json({}),
      },
      rules: [],
    },
    {
      name: "persona texture that is really a JPEG",
      files: {
        "Content/persona/hat/textures/hat.png": new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
        "Content/persona/hat/textures/ok.png": pngHeader,
      },
      rules: [R.personaTextureInvalid],
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      expect(await rulesFor(c.files, c.offerType)).to.deep.equal(c.rules);
    });
  }
});

describe("describeRejectedPackVersion", () => {
  const accepted: unknown[] = [[1, 0, 0], "1.2.3", " 1.2", ["1", "2"], null, "", []];
  const rejected: unknown[] = [[1, 0, 0, 0], "1.0.0-beta", "1..0", [1, -1, 0], [1.5, 0, 0], [1, null], 1, {}, true];

  for (const value of accepted) {
    it(`accepts ${JSON.stringify(value)}`, () => expect(describeRejectedPackVersion(value)).to.equal(undefined));
  }

  for (const value of rejected) {
    it(`rejects ${JSON.stringify(value)}`, () => expect(describeRejectedPackVersion(value)).to.be.a("string"));
  }
});
