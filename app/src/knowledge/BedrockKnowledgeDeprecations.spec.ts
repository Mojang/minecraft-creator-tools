// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { buildBedrockKnowledge, buildDeprecatedComponents, IRawComponentSchema } from "./BedrockKnowledgeBuilder";
import { createGitHubMetadataReader } from "./BedrockMetadataReader";
import {
  diffBedrockKnowledge,
  formatKnowledgeDiffMarkdown,
  getPotentiallyBreakingChanges,
} from "./BedrockKnowledgeDiff";
import { getBedrockKnowledgeProblem, getKnowledgeUpdateProblems } from "./BedrockKnowledgeValidation";

const schema = (
  kind: IRawComponentSchema["kind"],
  formatVersion: string,
  components: { [name: string]: boolean }
): IRawComponentSchema => ({
  kind,
  formatVersion,
  schema: {
    properties: Object.fromEntries(Object.entries(components).map(([name, deprecated]) => [name, { deprecated }])),
  },
});

describe("Bedrock Knowledge deprecated components", () => {
  it("dates each deprecation from the oldest schema in its newest run of deprecated listings", () => {
    const deprecated = buildDeprecatedComponents([
      schema("entity", "1.26.40", { "test:current": false, "test:later": false, "test:revived": true }),
      schema("entity", "1.26.50", { "test:current": false, "test:later": true, "test:new": true }),
      schema("entity", "1.26.60", { "test:current": false, "test:later": true, "test:revived": false }),
      schema("block", "1.26.20", { "test:hcf": true }),
    ]);

    expect(deprecated.entity).to.deep.equal([
      { name: "test:later", sinceFormatVersion: "1.26.50", currentUntilFormatVersion: "1.26.40" },
      { name: "test:new", sinceFormatVersion: "1.26.50" },
    ]);
    expect(deprecated.block).to.deep.equal([{ name: "test:hcf", sinceFormatVersion: "1.26.20" }]);
    expect(deprecated.item).to.deep.equal([]);
  });

  it("lists schema version folders through the contents API, with encoded paths", async () => {
    const urls: string[] = [];
    const reader = createGitHubMetadataReader(
      "o/r",
      "main",
      async (url: string) => {
        urls.push(url);
        return url.includes("/contents/")
          ? [
              { name: "1.26.20", type: "dir" },
              { name: "index.json", type: "file" },
            ]
          : {};
      },
      { revision: "abc" }
    );

    expect(await reader.listFolders("json_schemas/server/block_components")).to.deep.equal(["1.26.20"]);
    await reader.readJson("json_schemas/server/block_components/1.26.20/Block Components.json");

    expect(urls).to.deep.equal([
      "https://api.github.com/repos/o/r/contents/metadata/json_schemas/server/block_components?ref=abc",
      "https://raw.githubusercontent.com/o/r/abc/metadata/json_schemas/server/block_components/1.26.20/Block%20Components.json",
    ]);
  });

  it("reports deprecation changes, and refuses an update that loses a kind's deprecations", () => {
    const knowledge = (componentSchemas: IRawComponentSchema[]) =>
      buildBedrockKnowledge(
        { componentSchemas },
        { channel: "retail", gameVersion: "1.26.60", source: { origin: "test", ref: "main" } }
      );
    const before = knowledge([schema("block", "1.26.20", { "test:hcf": true }), schema("entity", "1.26.50", {})]);
    const after = knowledge([
      schema("block", "1.26.20", { "test:hcf": false }),
      schema("entity", "1.26.50", { "test:old": true }),
    ]);

    const diff = diffBedrockKnowledge(before, after);
    const markdown = formatKnowledgeDiffMarkdown(diff);

    // A component that stops being deprecated needs a person to confirm it.
    expect(getPotentiallyBreakingChanges(diff)).to.deep.equal([
      "Deprecated block component no longer listed: `test:hcf`",
    ]);

    expect(markdown).to.contain("Deprecated entity components added (1):** `test:old`");
    expect(markdown).to.contain("Deprecated block components removed (1):** `test:hcf`");
    expect(getKnowledgeUpdateProblems(after, before).join("\n")).to.contain("No deprecated block components");

    // Losing the older schema moves a deprecation later with no evidence it was current: also refused.
    const later = knowledge([
      schema("block", "1.26.20", { "test:hcf": true }),
      schema("entity", "1.26.60", { "test:old": true }),
    ]);
    expect(getKnowledgeUpdateProblems(later, after).join("\n")).to.contain("test:old is now deprecated from 1.26.60");
    expect(
      getBedrockKnowledgeProblem({
        ...after,
        deprecatedComponents: {
          block: [],
          entity: [{ name: "test:old", sinceFormatVersion: "1.26.40", currentUntilFormatVersion: "1.26.50" }],
          item: [],
        },
      })
    ).to.contain("current until 1.26.50");
  });
});
