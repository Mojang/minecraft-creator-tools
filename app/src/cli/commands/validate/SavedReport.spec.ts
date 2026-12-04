// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { ProjectInfoSuite } from "../../../info/IProjectInfoData";
import { asReusableSavedReport, canUseSavedReport } from "./SavedReport";

describe("saved validation reports", () => {
  it("are never read for a marketplace or derived-suite run", () => {
    expect(canUseSavedReport("MARKETPLACE")).to.equal(false);
    expect(canUseSavedReport("all")).to.equal(false);
    expect(canUseSavedReport(undefined)).to.equal(false);
    expect(canUseSavedReport("main")).to.equal(true);
  });

  it("are reused only when they're a report object from the requested suite and this version", () => {
    const report = { suite: ProjectInfoSuite.defaultInDevelopment, items: [], generatorVersion: "0.22.0" };
    const reuse = (data: unknown) => asReusableSavedReport(data, ProjectInfoSuite.defaultInDevelopment, "0.22.0");

    expect(reuse(report)).to.equal(report);
    expect(reuse({ ...report, generatorVersion: "0.21.0" })).to.equal(undefined);
    expect(reuse({ ...report, suite: ProjectInfoSuite.cooperativeAddOn })).to.equal(undefined);
    expect(reuse(null)).to.equal(undefined);
    expect(reuse([])).to.equal(undefined);
  });
});
