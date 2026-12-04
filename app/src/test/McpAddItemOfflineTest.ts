// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The MCP addItem tool returns an error and writes nothing when a gallery template's files can't be
 * downloaded, instead of reporting that it added the item.
 *
 * Entity templates such as the Allay are copied from Minecraft's vanilla packs, which `mct mcp`
 * always downloads from https://mctools.dev/. So this starts the built server
 * (npm run jsncorebuild) with a new data folder and its requests going to NetworkBlocker, which
 * refuses them. A separate process also keeps the failed downloads out of the vanilla pack caches
 * that the other tests in this process share.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { buildCliEnvironment, diffTrees, NetworkBlocker, snapshotTree } from "./CliTranscriptHarness";
import { createTestDataDir, EULA_ENV } from "./TestDataDir";
import TestPaths from "./TestPaths";

const CLI_PATH = path.join(TestPaths.appRoot, "toolbuild", "jsn", "cli", "index.mjs");

describe("mct mcp addItem without a network", function () {
  // Starting the MCP server process is the slow step, especially on Windows.
  this.timeout(30000);

  const blocker = new NetworkBlocker();
  const client = new Client({ name: "mcp-additem-offline-test", version: "1.0.0" });

  before(async function () {
    await blocker.start();

    const dataDir = createTestDataDir("mcp-additem-offline");
    const env = buildCliEnvironment(dataDir, blocker.url);
    env[EULA_ENV] = "true";

    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI_PATH, "mcp"],
        cwd: dataDir,
        env: env as Record<string, string>,
        stderr: "ignore",
      })
    );
  });

  after(async function () {
    try {
      await client.close();
    } finally {
      await blocker.stop();
    }
  });

  it("leaves new and existing projects untouched on failure, then accepts a local template", async function () {
    const parent = createTestDataDir("mcp-additem-offline-project");
    const result = (await client.callTool({
      name: "addItem",
      arguments: {
        // addItem creates this folder when it's missing, so the empty parent shows that it wrote nothing.
        folderPathToCreateProjectAt: path.join(parent, "offline_allay"),
        templateType: "allay",
        name: "offline_allay",
      },
    })) as CallToolResult;
    const text = result.content.map((content) => (content.type === "text" ? content.text : "")).join("\n");

    expect(result.isError, text).to.equal(true);
    expect(text).to.include("Couldn't download the 'Allay' template.");
    expect(fs.readdirSync(parent)).to.deep.equal([]);
    expect(blocker.takeRequests()).to.include("mctools.dev:443");

    const existing = path.join(parent, "existing");
    const texts = path.join(existing, "resource_packs", "existing", "texts");
    fs.mkdirSync(texts, { recursive: true });
    fs.writeFileSync(path.join(texts, "en_US.lang"), "item.existing.name=Existing\n");
    fs.writeFileSync(path.join(existing, "notes.txt"), "Keep this project unchanged.\n");
    const before = snapshotTree(existing);

    const failed = (await client.callTool({
      name: "addItem",
      arguments: {
        folderPathToCreateProjectAt: existing,
        templateType: "allay",
        name: "offline_allay",
      },
    })) as CallToolResult;

    expect(failed.isError).to.equal(true);
    expect(diffTrees(before, snapshotTree(existing))).to.deep.equal([]);

    const localProject = path.join(parent, "local");
    const local = (await client.callTool({
      name: "addItem",
      arguments: {
        folderPathToCreateProjectAt: localProject,
        templateType: "loot_table",
        name: "local_loot",
      },
    })) as CallToolResult;
    const localText = local.content.map((content) => (content.type === "text" ? content.text : "")).join("\n");

    expect(local.isError, localText).to.not.equal(true);
    expect(localText).to.include("Additional items were added.");
    expect(
      Array.from(snapshotTree(localProject).keys()).some((file) => file.endsWith("loot_tables/local_loot.json"))
    ).to.equal(true);
  });
});
