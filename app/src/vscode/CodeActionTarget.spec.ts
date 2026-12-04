// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { getCodeActionProjectRoot, isUriString } from "./CodeActionTarget";

describe("getCodeActionProjectRoot", () => {
  const folders = ["/ws/a", "/ws/b"];
  // Stands in for workspace.getWorkspaceFolder; the active editor (root A) plays no part.
  const getFolderFor = (p: string) => folders.find((f) => p.startsWith(f + "/"));

  it("targets the diagnostic document's folder", () => {
    expect(getCodeActionProjectRoot("/ws/b/BP/functions/x.mcfunction", getFolderFor)).to.equal("/ws/b");
  });

  it("refuses documents outside the workspace and missing arguments instead of falling back", () => {
    expect(getCodeActionProjectRoot("/elsewhere/x.mcfunction", getFolderFor)).to.equal(undefined);
    expect(getCodeActionProjectRoot(undefined, getFolderFor)).to.equal(undefined);
    expect(getCodeActionProjectRoot("TAG_UNDEFINED".length, getFolderFor)).to.equal(undefined);
  });

  it("tells URIs from file paths", () => {
    expect(isUriString("file:///c%3A/ws/x.mcfunction")).to.equal(true);
    expect(isUriString("vscode-vfs://github/x")).to.equal(true);
    expect(isUriString("C:/ws/x.mcfunction")).to.equal(false);
    expect(isUriString("/ws/x.mcfunction")).to.equal(false);
  });
});
