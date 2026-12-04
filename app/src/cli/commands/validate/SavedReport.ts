// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IProjectInfoData, { ProjectInfoSuite } from "../../../info/IProjectInfoData";
import { constants } from "../../../core/Constants";

/**
 * `validate` returns a report saved in the output folder by an earlier run instead of validating
 * again, unless --force. A saved report holds one suite's results and doesn't record the Marketplace
 * offer type, so it never stands in for a marketplace run or a run that adds the derived suites
 * (`all`, or no suite); see TaskWorker.validate.
 */
export function canUseSavedReport(suite: string | undefined) {
  const name = suite?.toLowerCase();
  return name !== undefined && name !== "all" && name !== "marketplace";
}

/**
 * The saved report, when it can stand in for a fresh run's results: it must be a report object from
 * the requested suite, written by this version of Creator Tools, since another version's rules and
 * severities can differ.
 */
export function asReusableSavedReport(
  data: unknown,
  suite: ProjectInfoSuite,
  generatorVersion: string = constants.version
): IProjectInfoData | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return undefined;
  }

  const report = data as IProjectInfoData;
  return report.generatorVersion === generatorVersion && report.suite === suite ? report : undefined;
}
