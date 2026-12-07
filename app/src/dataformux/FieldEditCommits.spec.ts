// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { commitFieldEdits, commitFieldEditsForSave, registerFieldEditCommitter } from "./FieldEditCommits";

describe("FieldEditCommits", () => {
  it("commits fields at commands, and in a project save only when its caller asks", () => {
    let commits = 0;
    const unregister = registerFieldEditCommitter(() => commits++);

    // Saves an export or item creation makes along the way leave input typed meanwhile for a later save.
    commitFieldEditsForSave({});
    expect(commits).to.equal(0);

    commitFieldEditsForSave({ commitStagedEdits: true });
    commitFieldEdits();
    expect(commits).to.equal(2);

    unregister();
    commitFieldEdits();
    expect(commits).to.equal(2);
  });

  it("a save that asks for commits waits for those that finish later", async () => {
    let finishCommit: () => void = () => {};
    const committed = new Promise<void>((resolve) => (finishCommit = resolve));
    const unregister = registerFieldEditCommitter(() => committed);
    let saveWent = false;

    try {
      const save = commitFieldEditsForSave({ commitStagedEdits: true }).then(() => (saveWent = true));
      await new Promise((resolve) => setImmediate(resolve));
      expect(saveWent).to.equal(false);

      finishCommit();
      await save;
      expect(saveWent).to.equal(true);
    } finally {
      unregister();
    }
  });
});
