// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Project from "../../app/Project";
import ProjectExporter from "../../app/ProjectExporter";
import Utilities from "../../core/Utilities";

/**
 * The error `export` and `deploy` print when a project produced nothing. When its scripts didn't build, it lists each
 * problem (ProjectExporter.getScriptBuildErrors), such as "scripts/main.ts:3:5: Expected ';' but found 'x'".
 *
 * @param action What couldn't be done, such as "export" or "deploy".
 */
export function describeExportFailure(project: Project, action: string): string {
  const failed = `Couldn't ${action} '${Utilities.escapeControlCharacters(project.name)}'`;
  const problems = ProjectExporter.getScriptBuildErrors(project);

  if (!problems || problems.length === 0) {
    return failed + ".";
  }

  return (
    `${failed} because its scripts didn't build. Fix these problems, then run the command again:\n` +
    problems.map((problem) => "  " + Utilities.escapeControlCharacters(problem)).join("\n")
  );
}
