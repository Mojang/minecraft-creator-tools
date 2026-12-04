// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A behavior pack that runTest.ts writes into the test workspace before VS Code starts, so the language server
 * indexes it at startup rather than through file watcher events. languageServer.test.ts renames and moves its files.
 */

import * as fs from "fs";
import * as path from "path";

export const LSP_FIXTURE = {
  /** Pack root, relative to the workspace folder. */
  pack: "lsp_fixture/BP",
  caller: "lsp_fixture/BP/functions/caller.mcfunction",
  script: "lsp_fixture/BP/scripts/main.js",
  movedFolder: "lsp_fixture/BP/functions/sub",
  movedFolderTarget: "lsp_fixture/BP/functions/other",
};

const FILES: { [relativePath: string]: string } = {
  "manifest.json": JSON.stringify({
    format_version: 2,
    header: { name: "LSP fixture", uuid: "0f0e0d0c-0b0a-4909-8807-060504030201", min_engine_version: [1, 21, 0] },
    modules: [
      { type: "data", uuid: "1f1e1d1c-1b1a-4919-8817-161514131211", version: [1, 0, 0] },
      { type: "script", language: "javascript", uuid: "2f2e2d2c-2b2a-4929-8827-262524232221", version: [1, 0, 0] },
    ],
  }),
  "functions/greet.mcfunction": "say hello\n",
  "functions/sub/moved.mcfunction": "say moved\n",
  // Line 0 calls a function that exists; line 1 one that moves away; line 2 one that the move creates.
  "functions/caller.mcfunction": "function greet\nfunction sub/moved\nfunction other/moved\n",
  "scripts/main.js":
    'import { world } from "@minecraft/server";\n' +
    'const dim = world.getDimension("overworld");\n' +
    'dim.runCommand("function greet");\n',
};

export function writeLspFixture(workspaceFolder: string) {
  for (const [relativePath, text] of Object.entries(FILES)) {
    const file = path.join(workspaceFolder, LSP_FIXTURE.pack, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}
