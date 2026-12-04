// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Two MCP servers started over stdio the way agent hosts start one per session. A listener holds
 * the fixed session port; preview collision permutations use owned ephemeral ports in
 * McpLocalServerPortIntegrationTest instead of reserving an entire global port range.
 *
 * Before the MCP server chose its port when it binds, the second server's session and preview
 * tools failed with "port already in use", and releases before that exited with "Uncaught
 * exception: listen EADDRINUSE", taking every tool with them.
 *
 * Needs a built CLI (npm run jsncorebuild). designModel launches a headless browser when one is
 * available. createMinecraftSessionWithContent runs only on macOS, where it reaches its port
 * without downloading Bedrock Dedicated Server; it then fails because macOS has no server.
 *
 * Run: npm run test-mcp-integration
 */
import { strict as assert } from "assert";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DATA_DIR_ENV, EULA_ENV, createTestDataDir } from "../test/TestDataDir";

const CLI_PATH = path.resolve("toolbuild/jsn/cli/index.mjs");
const PORT_PROBLEM = /local HTTP server|EADDRINUSE|already in use/;
const TOOL_TIMEOUT = { timeout: 120000 };

const CUBE_DESIGN = {
  identifier: "two_servers_cube",
  textureSize: [64, 64],
  bones: [
    {
      name: "body",
      cubes: [
        {
          origin: [-8, 0, -8],
          size: [16, 16, 16],
          faces: {
            north: { background: { type: "solid", colors: ["#FF0000"] } },
            south: { background: { type: "solid", colors: ["#00FF00"] } },
            east: { background: { type: "solid", colors: ["#0000FF"] } },
            west: { background: { type: "solid", colors: ["#FFFF00"] } },
            up: { background: { type: "solid", colors: ["#FF00FF"] } },
            down: { background: { type: "solid", colors: ["#00FFFF"] } },
          },
        },
      ],
    },
  ],
};

interface IMcpProcess {
  client: Client;
  transport: StdioClientTransport;
  workFolder: string;
  stderr: string;
  exit?: string;
}

async function startMcpServer(name: string): Promise<IMcpProcess> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_PATH, "mcp"],
    env: { [DATA_DIR_ENV]: createTestDataDir(`two-servers-${name}`), [EULA_ENV]: "true" },
    stderr: "pipe",
  });
  const server: IMcpProcess = {
    client: new Client({ name: `two-servers-${name}`, version: "1.0.0" }, { capabilities: {} }),
    transport,
    workFolder: fs.mkdtempSync(path.join(os.tmpdir(), `mct-two-servers-${name}-`)),
    stderr: "",
  };
  transport.stderr?.on("data", (chunk: Buffer) => (server.stderr += chunk.toString()));
  try {
    await server.client.connect(transport);
  } catch (error) {
    // connect() starts the child process, so stop it and remove its folder before failing.
    await transport.close().catch(() => {});
    fs.rmSync(server.workFolder, { recursive: true, force: true });
    throw error;
  }
  // @ts-ignore - the transport doesn't expose its child process
  transport._process?.once("exit", (code: number | null, signal: string | null) => (server.exit = `${code}/${signal}`));
  return server;
}

/** Holds a port the way another session's server would. Resolves undefined when it's unavailable anyway. */
function holdPort(port: number): Promise<http.Server | undefined> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => res.end("another server"));
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        resolve(undefined);
      } else {
        reject(error);
      }
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function textOf(result: unknown): string {
  return ((result as { content?: { type: string; text?: string }[] }).content ?? [])
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

/** Both servers are still running, and neither logged an uncaught exception. */
async function assertStillRunning(servers: IMcpProcess[]) {
  for (const server of servers) {
    assert.equal(server.exit, undefined, server.stderr);
    assert((await server.client.listTools()).tools.length > 0);
    assert.doesNotMatch(server.stderr, /Uncaught exception/);
  }
}

describe("Two MCP servers on one machine", function () {
  // Two CLI startups and headless browser discovery run against the built CLI.
  this.timeout(150000);

  const held: http.Server[] = [];
  let servers: IMcpProcess[] = [];

  before(async function () {
    assert(fs.existsSync(CLI_PATH), "Build the CLI before running MCP process integration tests.");

    if (process.platform === "darwin") {
      const server = await holdPort(6128);
      if (server) {
        held.push(server);
      }
    }
  });

  // Register each process immediately so cleanup also covers a failed second connection.
  beforeEach(async function () {
    servers = [];
    for (const name of ["first", "second"]) {
      servers.push(await startMcpServer(name));
    }
  });

  afterEach(async function () {
    for (const server of servers) {
      await server.client.close().catch(() => {});
      fs.rmSync(server.workFolder, { recursive: true, force: true });
    }
  });

  after(async function () {
    await Promise.all(held.map((server) => new Promise((resolve) => server.close(resolve))));
  });

  it("keeps both stdio servers usable across session and preview tools", async function () {
    if (process.platform === "darwin") {
      // Other platforms would download and start Bedrock Dedicated Server.
      for (const server of servers) {
        const result = await server.client.callTool(
          {
            name: "createMinecraftSessionWithContent",
            arguments: {
              sessionName: "two-servers",
              packagedMcaddonOrMcworldFilePath: path.join(server.workFolder, "missing.mcaddon"),
              testPlayerNameToUse: "tester",
            },
          },
          undefined,
          TOOL_TIMEOUT
        );
        assert.doesNotMatch(textOf(result), PORT_PROBLEM);
      }
    }
    await assertStillRunning(servers);

    const results = await Promise.all(
      servers.map((server, index) =>
        server.client.callTool(
          {
            name: "designModel",
            arguments: {
              design: CUBE_DESIGN,
              modelId: `two_servers_${index}`,
              projectPath: path.join(server.workFolder, "project"),
              wireTo: false,
            },
          },
          undefined,
          TOOL_TIMEOUT
        )
      )
    );

    for (const result of results) {
      assert.notEqual(result.isError, true, textOf(result));
      const previewStatus = String((result.structuredContent as { previewStatus?: unknown })?.previewStatus);
      assert.doesNotMatch(previewStatus, PORT_PROBLEM);
    }
    await assertStillRunning(servers);
  });
});
