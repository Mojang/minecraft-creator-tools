// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A small TypeScript add-on for script build tests, whose behavior pack's script module runs scripts/main.js.
 * scripts/main.ts imports lib/index.ts as "./lib", which re-exports lib/greeting.ts, which imports lib/suffix.ts
 * relative to its own folder; main.ts also imports lib/suffix.ts as "./lib/suffix.js", test/constructor/helper.ts
 * (from a folder that file system listings leave out, and one whose name storage keys as "__constructor"), and @minecraft/vanilla-data, which the game doesn't provide. A correct
 * bundle has SCRIPT_MARKER, NESTED_MARKER once, HIDDEN_FOLDER_MARKER, and VANILLA_MARKER, and no type annotations.
 */

import { assert } from "chai";

export const SCRIPT_MARKER = "SCRIPT_EXPORT_MARKER";
export const NESTED_MARKER = "from a nested import";
export const VANILLA_MARKER = "minecraft:stone";
export const HIDDEN_FOLDER_MARKER = "from a test folder";

/** Checks that `bundle` is the compiled scripts of a project from scriptProjectFiles. */
export function assertScriptBundle(bundle: string) {
  assert.include(bundle, SCRIPT_MARKER);
  assert.equal(bundle.split(NESTED_MARKER).length, 2, "lib/suffix.ts is in the bundle once, from lib/, not scripts/");
  assert.include(bundle, HIDDEN_FOLDER_MARKER, "scripts/test/ is found though listings leave it out");
  assert.include(bundle, VANILLA_MARKER, "@minecraft/vanilla-data is bundled");
  assert.notInclude(bundle, '"@minecraft/vanilla-data"', "@minecraft/vanilla-data isn't imported");
  assert.include(bundle, 'from "@minecraft/server"', "@minecraft/server stays an import");
  assert.notInclude(bundle, ": string", "TypeScript is compiled to JavaScript");
}

export interface IScriptProjectOptions {
  /** Adds a resource pack, so `export addon` makes an .mcaddon rather than an .mcpack. */
  resourcePack?: boolean;
  /** Replaces scripts/main.ts, for a project whose scripts don't build. */
  mainScript?: string;
  /** The script module's entry, if not "scripts/main.js". */
  entry?: string;
}

/** The project's files by path from its folder, such as "scripts/main.ts". `id` (0-255) makes its pack UUIDs unique. */
export function scriptProjectFiles(name: string, id: number, options: IScriptProjectOptions = {}) {
  const uuid = (n: number) => `5c1e7a00-0000-4000-8000-00000000${id.toString(16).padStart(2, "0")}${n}0`;
  const header = (packName: string, n: number) => ({
    name: packName,
    description: "Script build test",
    uuid: uuid(n),
    version: [1, 0, 0],
    min_engine_version: [1, 21, 0],
  });

  const files: { [path: string]: string } = {
    [`behavior_packs/${name}/manifest.json`]: JSON.stringify({
      format_version: 2,
      header: header(name + " behavior pack", 1),
      modules: [
        { type: "data", uuid: uuid(2), version: [1, 0, 0] },
        {
          type: "script",
          language: "javascript",
          uuid: uuid(3),
          entry: options.entry ?? "scripts/main.js",
          version: [1, 0, 0],
        },
      ],
    }),
    "scripts/main.ts":
      options.mainScript ??
      [
        'import { world, system } from "@minecraft/server";',
        'import { MinecraftBlockTypes } from "@minecraft/vanilla-data";',
        'import { greeting } from "./lib";',
        'import { suffix } from "./lib/suffix.js";',
        'import { testHelper } from "./test/constructor/helper";',
        "",
        "system.runInterval(() => {",
        `  world.sendMessage(greeting("${SCRIPT_MARKER}") + suffix.length + testHelper + MinecraftBlockTypes.Stone);`,
        "}, 200);",
        "",
      ].join("\n"),
    "scripts/lib/index.ts": 'export { greeting } from "./greeting";\n',
    "scripts/lib/greeting.ts": [
      'import { suffix } from "./suffix";',
      "",
      "export function greeting(name: string): string {",
      '  return name + " " + suffix;',
      "}",
      "",
    ].join("\n"),
    "scripts/lib/suffix.ts": `export const suffix: string = "${NESTED_MARKER}";\n`,
    "scripts/test/constructor/helper.ts": `export const testHelper: string = "${HIDDEN_FOLDER_MARKER}";\n`,
  };

  if (options.resourcePack) {
    files[`resource_packs/${name}/manifest.json`] = JSON.stringify({
      format_version: 2,
      header: header(name + " resource pack", 4),
      modules: [{ type: "resources", uuid: uuid(5), version: [1, 0, 0] }],
    });
  }

  return files;
}
