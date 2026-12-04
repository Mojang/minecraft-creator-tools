// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as path from "path";
import * as zlib from "zlib";
import { PNG } from "pngjs";
import { ErrorCodes } from "../cli/core/ICommandContext";
import {
  cleanupSkinRenderSession,
  defaultSkinOutputPath,
  defaultSkinPackOutputFolder,
  IResolvedSkin,
  ISkinRenderRequest,
  normalizeSkinTexture,
  packSourcePaths,
  planSkinRenderRequests,
  ISkinRenderFileSystem,
} from "../cli/commands/render/SkinRenderSupport";
import { Skin, SkinModelTarget } from "../minecraft/skins/Skin";
import { ProjectItemType } from "../app/IProjectItemData";

const root = path.resolve("/renders");

function request(outputPath: string, sourcePaths?: string[]): ISkinRenderRequest {
  return { outputPath, resolved: { sourcePaths } as IResolvedSkin };
}

/** A file system holding only the given host paths, where each alias folder resolves to its target. */
function fileSystem(
  entries: Record<string, "file" | "directory">,
  aliases: Record<string, string> = {}
): ISkinRenderFileSystem {
  return { kind: (hostPath) => entries[hostPath], realpath: (hostPath) => aliases[hostPath] ?? hostPath };
}

function pixel(png: PNG, x: number, y: number): number[] {
  const offset = (y * png.width + x) * 4;
  return [...png.data.subarray(offset, offset + 4)];
}

function legacyTexture(): PNG {
  const legacy = new PNG({ width: 64, height: 32 });
  for (let y = 0; y < legacy.height; y++) {
    for (let x = 0; x < legacy.width; x++) {
      legacy.data.set([x, y, x ^ y, 255], (y * legacy.width + x) * 4);
    }
  }
  return legacy;
}

describe("SkinRenderSupport", () => {
  it("derives safe default output names", () => {
    expect(defaultSkinPackOutputFolder("sample skin.pack")).to.equal("sample_skin.pack-renders");
    expect(defaultSkinPackOutputFolder("CON")).to.equal("CON-renders");
    for (const value of [
      "",
      ".",
      "..",
      "../outside",
      "nested/name",
      "nested\\name",
      "C:\\outside",
      "\\\\server\\share",
    ]) {
      expect(() => defaultSkinPackOutputFolder(value), value).to.throw();
    }
    expect(defaultSkinOutputPath({ localization_name: "Steve" } as Skin)).to.equal("Steve.png");
    // Windows treats AUX and CON as devices even with something after a dot.
    expect(defaultSkinOutputPath({ localization_name: "aux" } as Skin)).to.equal("aux_.png");
    expect(defaultSkinOutputPath({ localization_name: "aux.v2" } as Skin)).to.equal("aux_.v2.png");
    expect(defaultSkinPackOutputFolder("con.pack")).to.equal("con_.pack-renders");
  });

  it("rejects colliding, existing, and input destinations before rendering", () => {
    const existing = path.join(root, "existing.png");
    const alias = path.resolve("/alias");
    const files = fileSystem(
      { [root]: "directory", [alias]: "directory", [existing]: "file", [path.join(root, "blocked")]: "file" },
      { [alias]: root }
    );
    const plan = (requests: ISkinRenderRequest[], force = false) =>
      planSkinRenderRequests(requests, force, root, files);

    expect(() => plan([request("same.png"), request("same.png")])).to.throw(/same destination/);
    expect(() => plan([request(existing)])).to.throw(/already exists/);
    expect(plan([request(existing)], true)[0].outputPath).to.equal(existing);
    expect(() => plan([request(root)])).to.throw(/is a directory/);
    expect(() => plan([request(path.join("blocked", "a.png"))])).to.throw(/folder is a file/);
    expect(() => plan([request(existing, [existing])], true)).to.throw(/input files/);
    // Another spelling of the same folder still names the same files.
    expect(() => plan([request(path.join(alias, "existing.png"), [existing])], true)).to.throw(/input files/);
    expect(() => plan([request("new.png"), request(path.join(alias, "new.png"))])).to.throw(/same destination/);
    expect(path.dirname(plan([request("child.png")])[0].outputPath)).to.equal(root);

    const caseAliases = () => plan([request("Steve.png"), request("steve.png")]);
    if (process.platform === "win32" || process.platform === "darwin") {
      expect(caseAliases).to.throw(/same destination/);
    } else {
      expect(caseAliases()).to.have.length(2);
    }
  });

  it("protects the files skin packs are made of and their package, but not earlier renders", () => {
    const root = path.resolve("/packs/skins");
    const items = [
      { projectPath: "/manifest.json", itemType: ProjectItemType.skinPackManifestJson },
      { projectPath: "/skins.json", itemType: ProjectItemType.skinCatalogJson },
      { projectPath: "/pack_icon.png", itemType: ProjectItemType.texture },
      { projectPath: "/steve.png", itemType: ProjectItemType.texture },
      { projectPath: "/cape.png", itemType: ProjectItemType.texture },
      { projectPath: "/Archive/old.png", itemType: ProjectItemType.texture },
      { projectPath: "/skins-renders/001-Steve.png", itemType: ProjectItemType.texture },
      { projectPath: "/Store Art/Steve.png", itemType: ProjectItemType.storeAssetImage },
    ];
    const catalogs = [
      {
        catalogPath: "skins.json",
        skins: [
          { texture: "steve.png", cape: "cape.png" },
          { texture: "x.png", cape: 42 },
        ],
      },
      // Another catalog in the same project still uses its textures.
      { catalogPath: "Archive/skins.json", skins: [{ texture: "old.png" }] },
    ];
    const sources = packSourcePaths(items, catalogs, root, ["/packs/skins.mcpack", undefined]);
    expect(sources).to.have.members(
      [path.resolve("/packs/skins.mcpack")].concat(
        ["manifest.json", "skins.json", "pack_icon.png", "steve.png", "cape.png", "Archive/old.png"].map((file) =>
          path.join(root, file)
        )
      )
    );

    // When a catalog can't be read, its textures are unknown, so every image counts as an input.
    const unreadable = packSourcePaths(items, [...catalogs, { catalogPath: "Broken/skins.json" }], root, []);
    expect(unreadable).to.include(path.join(root, "skins-renders/001-Steve.png"));
  });

  it("expands legacy 64x32 limbs into mirrored 64x64 regions", () => {
    const legacy = legacyTexture();
    const normalized = PNG.sync.read(Buffer.from(normalizeSkinTexture(PNG.sync.write(legacy))));
    expect(normalized.width).to.equal(64);
    expect(normalized.height).to.equal(64);
    expect(pixel(normalized, 7, 21)).to.deep.equal(pixel(legacy, 7, 21));
    expect(pixel(normalized, 20, 52)).to.deep.equal(pixel(legacy, 7, 20));
    expect(pixel(normalized, 16, 52)).to.deep.equal(pixel(legacy, 11, 20));
    expect(pixel(normalized, 36, 52)).to.deep.equal(pixel(legacy, 47, 20));
    expect(pixel(normalized, 32, 52)).to.deep.equal(pixel(legacy, 51, 20));
    expect(pixel(normalized, 63, 63)).to.deep.equal([0, 0, 0, 0]);

    // Slim arms are 3 pixels wide, so each mirrored face comes from the slim layout, not a neighbor.
    // The slim geometry mirrors the left leg itself, so its texture is copied unmirrored.
    const slim = PNG.sync.read(Buffer.from(normalizeSkinTexture(PNG.sync.write(legacy), SkinModelTarget.CustomSlim)));
    expect(pixel(slim, 32, 52)).to.deep.equal(pixel(legacy, 50, 20));
    expect(pixel(slim, 35, 52)).to.deep.equal(pixel(legacy, 47, 20));
    expect(pixel(slim, 36, 52)).to.deep.equal(pixel(legacy, 46, 20));
    expect(pixel(slim, 39, 52)).to.deep.equal(pixel(legacy, 43, 20));
    expect(pixel(slim, 43, 52)).to.deep.equal(pixel(legacy, 53, 20));
    expect(pixel(slim, 20, 52)).to.deep.equal(pixel(legacy, 4, 20));
    expect(pixel(slim, 31, 63)).to.deep.equal(pixel(legacy, 15, 31));
  });

  it("preserves supported textures and rejects others before decoding them", () => {
    for (const size of [64, 128]) {
      const texture = PNG.sync.write(new PNG({ width: size, height: size }));
      expect(normalizeSkinTexture(texture)).to.equal(texture);
    }
    expect(() => normalizeSkinTexture(PNG.sync.write(new PNG({ width: 32, height: 32 })))).to.throw(/expected 64x32/);
    expect(() => normalizeSkinTexture(new Uint8Array([1, 2, 3]))).to.throw(/decodable PNG/);

    // The header claims 16384x16384; decoding it would allocate 1 GiB before the size check.
    const huge = new Uint8Array(PNG.sync.write(new PNG({ width: 1, height: 1 })));
    new DataView(huge.buffer).setUint32(16, 16384);
    new DataView(huge.buffer).setUint32(20, 16384);
    expect(() => normalizeSkinTexture(huge)).to.throw(/16384x16384/);

    // The decoder would size its buffers from a second, larger IHDR.
    const single = PNG.sync.write(new PNG({ width: 64, height: 64 }));
    const header = single.subarray(8, 33);
    expect(() => normalizeSkinTexture(Buffer.concat([single.subarray(0, 33), header, single.subarray(33)]))).to.throw(
      /decodable PNG/
    );

    // A 64x64 header whose image data inflates to 8 MiB.
    const bomb = PNG.sync.write(new PNG({ width: 64, height: 64 }));
    const idat = bomb.indexOf("IDAT") - 4;
    const end = idat + 12 + bomb.readUInt32BE(idat);
    const data = zlib.deflateSync(Buffer.alloc(8 * 1024 * 1024));
    const chunk = Buffer.alloc(12 + data.length);
    chunk.writeUInt32BE(data.length, 0);
    chunk.write("IDAT", 4, "latin1");
    data.copy(chunk, 8);
    expect(() => normalizeSkinTexture(Buffer.concat([bomb.subarray(0, idat), chunk, bomb.subarray(end)]))).to.throw(
      /larger than its dimensions allow/
    );
  });

  it("stops the server when renderer cleanup fails", async () => {
    const warnings: string[] = [];
    const exitCodes: number[] = [];
    let stopCalls = 0;
    await cleanupSkinRenderSession(
      {
        log: { warn: (message: string) => warnings.push(message) },
        setExitCode: (code: number) => exitCodes.push(code),
      },
      { close: async () => Promise.reject(new Error("close failed")) },
      {
        clearTempContent: () => undefined,
        stop: async () => {
          stopCalls++;
        },
      }
    );
    expect(stopCalls).to.equal(1);
    expect(warnings.join("\n")).to.contain("close failed");
    expect(exitCodes).to.deep.equal([ErrorCodes.INIT_ERROR]);
  });

  it("stops the server when clearing temporary content fails", async () => {
    const exitCodes: number[] = [];
    let closeCalls = 0;
    let stopCalls = 0;
    await cleanupSkinRenderSession(
      {
        log: { warn: () => undefined },
        setExitCode: (code: number) => exitCodes.push(code),
      },
      {
        close: async () => {
          closeCalls++;
        },
      },
      {
        clearTempContent: () => {
          throw new Error("clear failed");
        },
        stop: async () => {
          stopCalls++;
        },
      }
    );
    expect(closeCalls).to.equal(1);
    expect(stopCalls).to.equal(1);
    expect(exitCodes).to.deep.equal([ErrorCodes.INIT_ERROR]);
  });

  it("closes the renderer before reporting a server-stop failure", async () => {
    const warnings: string[] = [];
    const calls: string[] = [];
    await cleanupSkinRenderSession(
      {
        log: { warn: (message: string) => warnings.push(message) },
        setExitCode: () => undefined,
      },
      {
        close: async () => {
          calls.push("close");
        },
      },
      {
        clearTempContent: () => calls.push("clear"),
        stop: async () => {
          calls.push("stop");
          throw new Error("stop failed");
        },
      }
    );
    expect(calls).to.deep.equal(["close", "clear", "stop"]);
    expect(warnings.join("\n")).to.contain("stop failed");
  });
});
