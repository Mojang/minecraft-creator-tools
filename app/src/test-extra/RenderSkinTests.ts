// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Built-CLI renders of skins in headless Chromium. Requires npm run jsnbuild. Catalog lookup,
 * output planning, and legacy texture expansion are unit-tested in SkinRenderSupportTest and
 * SkinCatalogResolutionTest; these cases check what only a real render shows.
 */
import { expect } from "chai";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import TestPaths from "../test/TestPaths";
import { cliEnv, createTestDataDir } from "../test/TestDataDir";

describe("render skin commands", function () {
  // Each case starts the CLI, its render server, and headless Chromium.
  this.timeout(180000);
  const cli = path.join(TestPaths.appRoot, "toolbuild/jsn/cli/index.mjs");
  const fixture = TestPaths.sampleContentPath("sample_skins_good");
  const output = path.join(TestPaths.testRoot, "results/renderSkinCommands");
  const env = cliEnv({ dataDir: createTestDataDir("render-skin") });

  before(() => {
    fs.rmSync(output, { recursive: true, force: true });
    fs.mkdirSync(output, { recursive: true });
  });

  function run(args: string[], project = fixture) {
    const result = spawnSync(process.execPath, [cli, ...args, "-i", project, "--offline", "--no-gpu"], {
      cwd: TestPaths.appRoot,
      encoding: "utf8",
      timeout: 170000,
      env,
    });
    expect(result.error, result.stderr).to.equal(undefined);
    expect(result.status, result.stderr).to.equal(0);
  }

  it("renders every classic and slim entry with stable names", () => {
    const outputFolder = path.join(output, "pack");
    run(["render", "skinpack", "skins.json", outputFolder]);
    const files = fs.readdirSync(outputFolder).sort();
    expect(files).to.deep.equal(["001-TestSkin1.png", "002-TestSkin2.png"]);
    for (const file of files) {
      const content = fs.readFileSync(path.join(outputFolder, file));
      expect([...content.subarray(0, 8)]).to.deep.equal([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }
  });

  it("renders the skin texture, not its placeholder, with legacy 64x32 limbs on both sides", () => {
    const legacyPack = path.join(output, "legacy-pack");
    fs.cpSync(fixture, legacyPack, { recursive: true });
    const catalogPath = path.join(legacyPack, "skins.json");
    const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    catalog.skins = [catalog.skins[0]];
    catalog.skins[0].texture = "legacy.png";
    fs.writeFileSync(catalogPath, JSON.stringify(catalog));

    const texture = new PNG({ width: 64, height: 32 });
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 32; x++) texture.data.set([240, 210, 20, 255], (y * 64 + x) * 4);
    }
    for (let y = 16; y < 32; y++) {
      for (let x = 0; x < 16; x++) texture.data.set([20, 80, 240, 255], (y * 64 + x) * 4);
      for (let x = 16; x < 40; x++) texture.data.set([220, 40, 40, 255], (y * 64 + x) * 4);
    }
    fs.writeFileSync(path.join(legacyPack, "legacy.png"), PNG.sync.write(texture));

    // The default (zero) render wait: the capture must wait for the texture decode by itself.
    const outputPath = path.join(output, "legacy.png");
    run(
      [
        "render",
        "skin",
        "TestSkin1",
        outputPath,
        "--appearance",
        "textured",
        "--view",
        "front",
        "--width",
        "256",
        "--height",
        "256",
      ],
      legacyPack
    );

    const rendered = PNG.sync.read(fs.readFileSync(outputPath));
    const countColor = (matches: (red: number, green: number, blue: number) => boolean, minX: number, maxX: number) => {
      let count = 0;
      for (let y = rendered.height / 2; y < rendered.height; y++) {
        for (let x = minX; x < maxX; x++) {
          const offset = (y * rendered.width + x) * 4;
          if (matches(rendered.data[offset], rendered.data[offset + 1], rendered.data[offset + 2])) {
            count++;
          }
        }
      }
      return count;
    };
    const isRed = (red: number, green: number, blue: number) => red > green * 2 && red > blue * 2;
    const isBlue = (red: number, green: number, blue: number) => blue > red * 2 && blue > green * 2;
    // Each leg covers about 1,200 pixels in its half; skip the center columns both legs straddle.
    const center = rendered.width / 2;
    expect(countColor(isRed, 0, rendered.width)).to.be.greaterThan(100, "body pixels");
    expect(countColor(isBlue, 0, center - 3)).to.be.greaterThan(600, "left-side leg pixels");
    expect(countColor(isBlue, center + 3, rendered.width)).to.be.greaterThan(600, "right-side leg pixels");
  });
});
