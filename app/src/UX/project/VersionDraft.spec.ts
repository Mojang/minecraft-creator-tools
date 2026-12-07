import { expect } from "chai";
import VersionDraft from "./VersionDraft";

describe("VersionDraft", () => {
  it("applies a typed version once, and only when all three fields are whole numbers", () => {
    const draft = new VersionDraft(["1", "0", "0"]);

    draft.edit(2, "");
    expect(draft.takeVersionToApply()).to.equal(undefined);

    draft.edit(2, "10");
    expect(draft.takeVersionToApply()?.version).to.deep.equal([1, 0, 10]);
    expect(draft.takeVersionToApply()).to.equal(undefined);
  });

  it("keeps newer typing when an older change is refused or the project's version changes", () => {
    const draft = new VersionDraft(["1", "0", "0"]);

    draft.edit(0, "2");
    const older = draft.takeVersionToApply();
    draft.edit(0, "3");

    expect(draft.refused(older!.edit, ["1", "0", "0"])).to.equal(false);
    expect(draft.projectChanged(["1", "0", "0"])).to.equal(false);
    expect(draft.text).to.deep.equal(["3", "0", "0"]);
    expect(draft.takeVersionToApply()?.version).to.deep.equal([3, 0, 0]);
  });

  it("shows the project's version when the latest change is refused", () => {
    const draft = new VersionDraft(["1", "0", "0"]);

    draft.edit(0, "2");
    const change = draft.takeVersionToApply();

    expect(draft.refused(change!.edit, ["1", "0", "0"])).to.equal(true);
    expect(draft.text).to.deep.equal(["1", "0", "0"]);
  });
});
