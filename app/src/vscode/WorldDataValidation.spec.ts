// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { formatValidationReport } from "./WorldDataValidation";
import { InfoItemType } from "../info/IInfoItemData";

describe("WorldDataValidation", () => {
  it("lists issues most severe first and leaves out info items", () => {
    const report = formatValidationReport(
      [
        { itemType: InfoItemType.info, generatorId: "WORLDDATA", message: "Chunks" },
        { itemType: InfoItemType.recommendation, generatorId: "WORLDDATA", message: "Older command" },
        {
          itemType: InfoItemType.error,
          generatorId: "WORLDDATA",
          message: "Unexpected command",
          projectItemPath: "/db",
        },
      ],
      "world"
    );

    expect(report.split("\n")).to.deep.equal([
      "Validation including world data: world",
      "1 errors, 0 warnings, 1 recommendations",
      "",
      "[error] /db: Unexpected command",
      "[recommendation] Older command",
    ]);
  });
});
