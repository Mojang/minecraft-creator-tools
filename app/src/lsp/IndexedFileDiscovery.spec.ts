// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { listIndexedFiles } from "./IndexedFileDiscovery";

describe("listIndexedFiles", () => {
  let root: string;

  before(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mct-discovery-"));
    const write = (relative: string) => {
      fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      fs.writeFileSync(path.join(root, relative), "{}");
    };
    write("BP/manifest.json");
    write("BP/functions/util/lib/math.mcfunction");
    write("BP/node_modules/x/index.js");
    write("tools/lib/helper.js");
  });

  after(() => fs.rmSync(root, { recursive: true, force: true }));

  const relative = (files: string[]) => files.map((f) => path.relative(root, f).replace(/\\/g, "/")).sort();

  it("keeps tooling-named folders inside a pack, including when a folder inside one is listed on its own", async () => {
    expect(relative(await listIndexedFiles(root, false))).to.deep.equal([
      "BP/functions/util/lib/math.mcfunction",
      "BP/manifest.json",
    ]);
    // A folder created inside a pack arrives without its pack's manifest.
    const util = path.join(root, "BP/functions/util");
    expect(relative(await listIndexedFiles(util, true))).to.deep.equal(["BP/functions/util/lib/math.mcfunction"]);
    expect(await listIndexedFiles(util, false)).to.deep.equal([]);
  });
});
