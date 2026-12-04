// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The files the Bedrock language server discovers, indexes, and diagnoses on a whole-project scan. Kept free of
 * Node and VS Code imports so both bundles can use it. The client watches every path, because a folder move can
 * be reported as a single event for the folder (see expandWatchedChanges in server.ts).
 */

/** Extensions (without the dot) of indexed files. */
export const INDEXED_FILE_EXTENSIONS = ["mcfunction", "json", "lang", "molang", "js", "mjs", "ts"];

/** Project config files, matched by their whole name. */
export const INDEXED_FILE_NAMES = [".mcattributes", ".mcdefinitions", ".mcignore"];

/** Matches a path or file name the server indexes. */
export const INDEXED_FILE_PATTERN = new RegExp(
  `\\.(${INDEXED_FILE_EXTENSIONS.join("|")})$|(^|[\\\\/])(${INDEXED_FILE_NAMES.map((n) => n.replace(".", "\\.")).join(
    "|"
  )})$`,
  "i"
);
