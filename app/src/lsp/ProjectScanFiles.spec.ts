// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { isProjectScanFile } from "./ProjectScanFiles";
import { WorkspaceIndex } from "./WorkspaceIndex";

const manifest = JSON.stringify({
  format_version: 2,
  header: { name: "BP", uuid: "11111111-1111-1111-1111-111111111111", min_engine_version: [1, 21, 0] },
  modules: [{ type: "data", uuid: "22222222-2222-2222-2222-222222222222", version: [1, 0, 0] }],
});

describe("Project scan file selection", () => {
  it("selects only pack-owned files and root project config files", async () => {
    const files: { [path: string]: string } = {
      "/ws/.mcattributes": "",
      "/ws/BP/manifest.json": manifest,
      "/ws/BP/entities/ghost.json": "{}",
      "/ws/BP/functions/setup.mcfunction": "say hi\n",
      "/ws/BP/texts/en_US.lang": "a=b\n",
      "/ws/BP/molang/a.molang": "1",
      "/ws/app/package.json": "{}",
      "/ws/app/data/strings.lang": "a=b\n",
      "/ws/app/tools/run.mcfunction": "say hi\n",
      "/ws/app/src/index.ts": "",
    };
    const index = new WorkspaceIndex({
      readFile: async (p) => files[p],
      listFiles: async (root) => Object.keys(files).filter((p) => p.startsWith(root + "/")),
    });
    await index.build(["/ws"]);

    const selected = Object.keys(files).filter((p) => isProjectScanFile(index, p));

    expect(selected).to.deep.equal([
      "/ws/.mcattributes",
      "/ws/BP/manifest.json",
      "/ws/BP/entities/ghost.json",
      "/ws/BP/functions/setup.mcfunction",
      "/ws/BP/texts/en_US.lang",
      "/ws/BP/molang/a.molang",
    ]);
  });
});
