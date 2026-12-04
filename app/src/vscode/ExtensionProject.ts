// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import CreatorTools from "../app/CreatorTools";
import Project from "../app/Project";

/**
 * Creates a Project configured for the VS Code extension host.
 *
 * Validation runs in the background inside the extension host, which shares one JS thread and
 * heap with every other extension. A full world-data block scan of a large world template can
 * take minutes and gigabytes, so the extension only gathers lightweight world metrics.
 */
export function createExtensionProject(creatorTools: CreatorTools, name: string): Project {
  const project = new Project(creatorTools, name, null);
  project.skipIndevWorldDataBlockCounts = true;
  return project;
}
