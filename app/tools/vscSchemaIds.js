// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Removes `$id`s that would re-base `$ref` resolution from the JSON schemas the
// VS Code extension ships under toolbuild/vsc/schemas/ (associated with pack
// files through contributes.jsonValidation).
//
// The @minecraft/bedrock-schemas files declare ids such as
// "entity/entity_behavior_document" but write their `$ref`s relative to the
// file itself ("./entity_actor_document.schema.json"). VS Code's JSON language
// service (vscode-json-languageservice 6.x) follows JSON Schema base-URI rules,
// so the relative `$id` moves the base to schemas/bp/entities/entity/ and every
// `$ref` under it points at a file that doesn't exist. Everything below the
// document root then has no schema: no completion for vanilla components, no
// hover, no validation. Without the id, refs resolve against the file's own
// location, which is how the package lays them out.
//
// Ids with a URI scheme (https:, urn:) and fragment anchors ("#foo") are kept.

const fs = require("fs");
const path = require("path");

// Keywords whose values are instance data, not subschemas.
const DATA_KEYWORDS = new Set(["const", "default", "defaultSnippets", "enum", "examples"]);

function rebasesRefs(id) {
  return typeof id === "string" && !id.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(id);
}

/**
 * Deletes every re-basing `$id` in a parsed schema, in place.
 * @returns {number} how many ids were removed
 */
function stripRelativeSchemaIds(node) {
  if (Array.isArray(node)) {
    return node.reduce((count, child) => count + stripRelativeSchemaIds(child), 0);
  }
  if (!node || typeof node !== "object") {
    return 0;
  }

  let removed = 0;
  if (rebasesRefs(node.$id)) {
    delete node.$id;
    removed++;
  }
  for (const [key, value] of Object.entries(node)) {
    if (!DATA_KEYWORDS.has(key)) {
      removed += stripRelativeSchemaIds(value);
    }
  }
  return removed;
}

/**
 * Applies stripRelativeSchemaIds to every .json file under a folder, rewriting
 * only the files that change.
 * @returns {number} how many files were rewritten
 */
function stripRelativeSchemaIdsInFolder(folder) {
  if (!fs.existsSync(folder)) {
    return 0;
  }

  let rewritten = 0;
  for (const entry of fs.readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.join(entry.parentPath ?? entry.path, entry.name);
    const schema = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (stripRelativeSchemaIds(schema) > 0) {
      fs.writeFileSync(filePath, JSON.stringify(schema, null, 2) + "\n");
      rewritten++;
    }
  }
  return rewritten;
}

module.exports = { stripRelativeSchemaIds, stripRelativeSchemaIdsInFolder };
