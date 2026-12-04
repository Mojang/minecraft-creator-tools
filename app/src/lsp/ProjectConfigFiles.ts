// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const PROJECT_CONFIG_FILE = /(^|[\\/])(\.mcattributes|\.mcdefinitions|\.mcignore|manifest\.json)$/i;

/**
 * Whether a file shapes the whole project index (attributes, definitions, ignore rules, or packs)
 * rather than just its own entries, so a change to it needs a full rebuild instead of an incremental update.
 */
export function isProjectConfigFile(filePath: string): boolean {
  return PROJECT_CONFIG_FILE.test(filePath);
}
