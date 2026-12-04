// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * On-demand validation that includes the world-data block scan.
 *
 * Background validation in the extension skips the block scan (see ExtensionProject), so
 * command-block checks and block statistics for worlds only run when the user asks for them.
 * That command runs this in a separate process (see WorldValidationProcess.ts and
 * worldValidationWorker.ts) so a large world can't exhaust the shared extension host.
 * The caller passes a separate Project on its own unwatched storage: world data is cached on
 * the project's file and folder objects, so sharing them with the background project would
 * leave its metadata-only world load in place and skip the scan. The world data is released
 * afterwards because a full scan of a large world can hold gigabytes.
 *
 * This module doesn't import "vscode" so it can be unit tested.
 */

import Project from "../app/Project";
import { ProjectItemType } from "../app/IProjectItemData";
import ProjectInfoSet from "../info/ProjectInfoSet";
import { ProjectInfoSuite } from "../info/IProjectInfoData";
import { InfoItemType } from "../info/IInfoItemData";
import { IValidationItem, summarizeValidation } from "./ValidationCache";

const WORLD_ITEM_TYPES = new Set([ProjectItemType.MCWorld, ProjectItemType.MCTemplate, ProjectItemType.worldFolder]);

export async function validateWithWorldData(
  project: Project,
  onProgress?: (message: string, percentComplete?: number) => void
): Promise<ProjectInfoSet> {
  const infoSet = new ProjectInfoSet(project, ProjectInfoSuite.defaultInDevelopment);

  try {
    await infoSet.generateForProject(false, false, onProgress);
  } finally {
    releaseWorldData(project);
  }

  return infoSet;
}

function releaseWorldData(project: Project) {
  for (const item of project.items) {
    if (!WORLD_ITEM_TYPES.has(item.itemType)) {
      continue;
    }

    const manager = item.defaultFolder?.manager ?? item.primaryFile?.manager;
    const clearable = manager as { clearAllData?: () => void } | undefined;

    if (clearable && typeof clearable.clearAllData === "function") {
      clearable.clearAllData();
    }
  }
}

const SEVERITY_LABEL: { [type: number]: string } = {
  [InfoItemType.internalProcessingError]: "internal error",
  [InfoItemType.testCompleteFail]: "error",
  [InfoItemType.error]: "error",
  [InfoItemType.warning]: "warning",
  [InfoItemType.recommendation]: "recommendation",
};

/** Formats validation results as plain text for an output channel, most severe first. */
export function formatValidationReport(items: IValidationItem[], projectName: string): string {
  const summary = summarizeValidation(items, undefined, Number.MAX_SAFE_INTEGER);
  const lines = [
    `Validation including world data: ${projectName}`,
    `${summary.errorCount} errors, ${summary.warningCount} warnings, ${summary.recommendationCount} recommendations`,
    ...(summary.internalErrorCount > 0
      ? [`Validation didn't complete: ${summary.internalErrorCount} validator(s) failed with an internal error.`]
      : []),
    "",
  ];

  for (const item of summary.topIssues) {
    const location = item.projectItemPath ? `${item.projectItemPath}: ` : "";
    lines.push(`[${SEVERITY_LABEL[item.itemType]}] ${location}${item.message ?? item.generatorId}`);
  }

  return lines.join("\n");
}
