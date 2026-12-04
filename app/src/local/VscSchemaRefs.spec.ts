// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import TestPaths from "../test/TestPaths";

// The VS Code extension associates the @minecraft/bedrock-schemas files with pack
// files through contributes.jsonValidation. VS Code's JSON language service resolves
// `$ref`s against the nearest `$id`, as JSON Schema specifies, so every ref reachable
// from a catalog entry must land on a shipped file under those rules. When one doesn't,
// that whole subtree (e.g. an entity's components) loses completion and validation.

const scratchRoot = path.join(TestPaths.appRoot, "debugoutput", "vscSchemaRefs");
const packageRoot = path.join(TestPaths.appRoot, "node_modules", "@minecraft", "bedrock-schemas");

function collectRefTargets(node: any, base: URL, targets: Set<string>) {
  if (Array.isArray(node)) {
    node.forEach((child) => collectRefTargets(child, base, targets));
    return;
  }
  if (!node || typeof node !== "object") {
    return;
  }
  if (typeof node.$id === "string" && !node.$id.startsWith("#")) {
    base = new URL(node.$id, base);
  }
  if (typeof node.$ref === "string" && !node.$ref.startsWith("#")) {
    targets.add(new URL(node.$ref.split("#")[0], base).href);
  }
  for (const [key, value] of Object.entries(node)) {
    if (!["const", "default", "defaultSnippets", "enum", "examples"].includes(key)) {
      collectRefTargets(value, base, targets);
    }
  }
}

describe("VS Code extension JSON schemas", () => {
  it("resolve every $ref from each catalog schema to a shipped file", function () {
    this.timeout(60000);

    const schemasRoot = path.join(scratchRoot, "schemas");
    fs.rmSync(scratchRoot, { recursive: true, force: true });
    fs.cpSync(path.join(packageRoot, "schemas"), schemasRoot, { recursive: true });
    fs.cpSync(path.join(TestPaths.appRoot, "public_supplemental", "schemas"), schemasRoot, { recursive: true });

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { stripRelativeSchemaIdsInFolder } = require(path.join(TestPaths.appRoot, "tools", "vscSchemaIds.js"));
    stripRelativeSchemaIdsInFolder(schemasRoot);

    const catalog = JSON.parse(fs.readFileSync(path.join(packageRoot, "catalog.json"), "utf8"));
    const queue: string[] = catalog.schemas.map(
      (s: { url: string }) => pathToFileURL(path.join(scratchRoot, s.url)).href
    );
    const seen = new Set<string>();
    const missing: string[] = [];

    while (queue.length > 0) {
      const url = queue.pop()!;
      if (seen.has(url)) continue;
      seen.add(url);

      const filePath = fileURLToPath(url);
      if (!fs.existsSync(filePath)) {
        missing.push(path.relative(scratchRoot, filePath));
        continue;
      }
      const targets = new Set<string>();
      collectRefTargets(JSON.parse(fs.readFileSync(filePath, "utf8")), new URL(url), targets);
      queue.push(...targets);
    }

    expect(missing).to.deep.equal([]);
    expect(seen.size).to.be.greaterThan(catalog.schemas.length);
  });
});
