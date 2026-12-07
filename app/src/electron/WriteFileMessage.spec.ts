import { expect } from "chai";
import { splitWriteFileMessage } from "./WriteFileMessage";

describe("splitWriteFileMessage", () => {
  it("keeps bars in the content", () => {
    const content = '{ "name": "Fire | Ice" }\nconst either = a || b;';

    expect(splitWriteFileMessage("3|<pt_projects>/fire.json|" + content)).to.deep.equal({
      position: "3",
      path: "<pt_projects>/fire.json",
      content,
    });
  });
});
