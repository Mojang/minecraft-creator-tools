// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import LocalUtilities from "./LocalUtilities";
import Database from "../minecraft/Database";
import IFormDefinition from "../dataform/IFormDefinition";
import JsonSchemaGenerator from "../schema/JsonSchemaGenerator";
import JsonSchemaItemInfoGenerator from "../info/projectItemGenerators/jsonSchemaItemInfo/JsonSchemaItemInfoGenerator";
import { ProjectItemType } from "../app/IProjectItemData";
import { createStubProjectItem } from "../test/stubs/app/projects/StubProjectItem";
import { createStubFile } from "../test/stubs/app/io/StubFile";
import TestPaths from "../test/TestPaths";

// The checked-in schema overrides in public_supplemental/schemas/ fix bugs in
// @minecraft/bedrock-schemas schemas. The web app and the VS Code extension
// overlay them at build time; the Node package behind `npx mct`, MCP and
// `mct serve` ships them as data/local_schemas/, which LocalUtilities checks
// before the package. These tests use the resource pack manifest override:
// the upstream schema types each subpack as a string, so every resource pack
// with subpacks got a JSON structure warning per subpack. The web JSON editor
// builds its schema from the form instead, so the form override has to agree.

const manifestSchemaPath = "rp/manifest/index.schema.json";
const checkedInSchema = path.join(TestPaths.appRoot, "public_supplemental", "schemas", manifestSchemaPath);
const checkedInForm = path.join(
  TestPaths.appRoot,
  "public_supplemental",
  "data",
  "local_forms",
  "pack",
  "resource_pack_manifest.form.json"
);
const scratchRoot = path.join(TestPaths.appRoot, "debugoutput", "localSchemaOverrides");
const withOverrideRoot = path.join(scratchRoot, "package");
const withoutOverrideRoot = path.join(scratchRoot, "nooverrides");
const overrideFile = path.join(withOverrideRoot, "data", "local_schemas", manifestSchemaPath);

const validSubpacks = [
  { folder_name: "low", name: "Low", memory_tier: 0 },
  { folder_name: "high", name: "High", memory_tier: 8, memory_performance_tier: 2 },
];

function rpManifest(subpacks: unknown[]): string {
  return JSON.stringify({
    format_version: 3,
    header: {
      name: "Subpacks",
      description: "",
      uuid: "4f1a7c2e-8b3d-4e6f-9a1b-2c3d4e5f6a7b",
      version: "1.0.0",
      min_engine_version: "1.21.100",
    },
    modules: [{ type: "resources", uuid: "5a2b8d3f-9c4e-4f7a-8b2c-3d4e5f6a7b8c", version: "1.0.0" }],
    subpacks,
    metadata: { authors: ["Creator Tools"] },
  });
}

/** The JSON schema rule's findings for a resource pack manifest, with schemas resolved under contentRoot. */
async function jsonFindings(contentRoot: string, manifest: string) {
  const utilities = new LocalUtilities();
  utilities.basePathAdjust = contentRoot;

  const previous = Database.local;
  const previousSchema = Database.officialSchemaContents[manifestSchemaPath];
  const forget = () => delete Database.officialSchemaContents[manifestSchemaPath];

  Database.local = utilities;
  forget();
  try {
    const item = createStubProjectItem({
      itemType: ProjectItemType.resourcePackManifestJson,
      file: createStubFile({ name: "manifest.json", content: manifest }),
      getOfficialSchemaPath: () => manifestSchemaPath,
    });

    return await new JsonSchemaItemInfoGenerator().generate(item, { insert: () => {} } as any);
  } finally {
    forget();
    if (previousSchema) {
      Database.officialSchemaContents[manifestSchemaPath] = previousSchema;
    }
    Database.local = previous;
  }
}

describe("local schema overrides reach the Node validator", () => {
  before(() => {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(overrideFile), { recursive: true });
    fs.mkdirSync(withoutOverrideRoot, { recursive: true });
    fs.copyFileSync(checkedInSchema, overrideFile);
  });

  it("resolves a schema with a shipped override to the override, and others to the package", () => {
    const utilities = new LocalUtilities();
    utilities.basePathAdjust = withOverrideRoot;

    expect(path.resolve(utilities.getFullPath("/schemas/" + manifestSchemaPath))).to.equal(path.resolve(overrideFile));

    const fallback = path.resolve(utilities.getFullPath("/schemas/bp/manifest/index.schema.json"));
    expect(fallback.startsWith(path.resolve(LocalUtilities.bedrockSchemasRoot!))).to.equal(true);
  });

  it("accepts subpacks with memory_tier and memory_performance_tier", async () => {
    const manifest = rpManifest(validSubpacks);

    expect(await jsonFindings(withOverrideRoot, manifest)).to.deep.equal([]);

    expect(
      await jsonFindings(withoutOverrideRoot, manifest),
      "@minecraft/bedrock-schemas now accepts subpack objects: delete the rp/manifest schema override and the pack/resource_pack_manifest form override"
    ).to.have.length(2);
  });

  const invalidShapes: { description: string; subpacks: unknown[]; property: string }[] = [
    { description: "a subpack written as a string", subpacks: ["low"], property: "subpacks[0]" },
    {
      description: "a memory_performance_tier above 5",
      subpacks: [{ folder_name: "high", name: "High", memory_performance_tier: 6 }],
      property: "subpacks[0].memory_performance_tier",
    },
  ];

  for (const shape of invalidShapes) {
    it(`rejects ${shape.description}`, async () => {
      const findings = await jsonFindings(withOverrideRoot, rpManifest(shape.subpacks));

      expect(findings.length, "findings").to.be.greaterThan(0);
      for (const finding of findings) {
        expect(finding.data).to.contain(`In "${shape.property}"`);
      }
    });
  }

  it("matches the schema the web JSON editor generates from the form override", async () => {
    const form = JSON.parse(fs.readFileSync(checkedInForm, "utf8")) as IFormDefinition;
    const fromForm = await JsonSchemaGenerator.convertFormDefinitionToJsonSchema(form);
    const checkedIn = JSON.parse(fs.readFileSync(checkedInSchema, "utf8"));

    expect((fromForm.properties as any).subpacks).to.deep.equal(checkedIn.properties.subpacks);
  });
});
