// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import { ILatestStableVersion, resolveUpgradeTarget, UpgradeTargetError } from "../upgrade/UpgradeTargets";

describe("UpgradeTargets", () => {
  const online: ILatestStableVersion = { version: "1.26.60", source: "online" };

  it("resolves latest and release versions", () => {
    const table: [string | undefined, string, boolean][] = [
      [undefined, "1.26.60", true],
      ["latest", "1.26.60", true],
      ["1.21.100", "1.21.100", false],
      ["1.21.0", "1.21.0", false],
    ];
    for (const [requested, version, isLatest] of table) {
      assert.deepInclude(resolveUpgradeTarget(requested, online), { version, isLatest }, String(requested));
    }
  });

  it("rejects previews, hotfixes, versions before 1.21, unreleased or never-released versions, and non-versions", () => {
    const table: [string, ILatestStableVersion, RegExp][] = [
      ["1.26.70.21", online, /preview/],
      ["1.20.80", online, /1\.21\.0 or newer/],
      ["newest", online, /isn't a version/],
      ["1.27.0", online, /newer than the latest/],
      ["1.27.0", { version: "1.26.60", source: "bundled" }, /Without the network/],
      ["1.21.999", online, /isn't a Minecraft release/],
      ["1.21.10", online, /isn't a Minecraft release/],
      ["1.23.0", online, /isn't a Minecraft release/],
      ["1.21.101", online, /hotfix.*1\.21\.100/],
      ["1.26.60.19", online, /build number.*1\.26\.60/],
      ["1.21.999.3", online, /isn't a Minecraft release/],
      ["1.26.69", online, /hotfix.*1\.26\.60/],
    ];
    for (const [requested, latest, message] of table) {
      assert.throws(() => resolveUpgradeTarget(requested, latest), UpgradeTargetError, message, requested);
    }
  });
});
