// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/// <reference types="node" />

import { assert } from "chai";
import ServerManager, { ServerType } from "./ServerManager";
import LocalEnvironment from "./LocalEnvironment";
import CreatorTools from "../app/CreatorTools";
import Log, { LogItem } from "../core/Log";
import { Platform } from "../core/ILocalUtilities";
import StubMetadataUtilities, { StubMetadataResponse } from "../test/stubs/local/StubMetadataUtilities";

/**
 * How ServerManager.getLatestVersionInfo discovers Bedrock Dedicated Server versions from its
 * download-link and version metadata: which response wins for the active platform and track, when
 * it falls back to version.json, and when it reports failure. Requests go to an in-memory endpoint;
 * nothing is downloaded or provisioned. Transport timing is covered by MetadataRequest.spec.
 */

const LINKS_URL = "https://net-secondary.web.minecraft-services.net/api/v1.0/download/links";
const RETAIL_URL = "https://raw.githubusercontent.com/Mojang/bedrock-samples/main/version.json";
const PREVIEW_URL = "https://raw.githubusercontent.com/Mojang/bedrock-samples/preview/version.json";
const NO_DETAILS = "Could not access Bedrock Dedicated Server details";
// The ServerManager constructor registers these on `process`; each test removes the ones it added.
const PROCESS_EVENTS = ["SIGTERM", "SIGINT", "SIGBREAK", "uncaughtException"];
const processEvents: NodeJS.EventEmitter = process;

function links(...entries: { downloadType: string; downloadUrl: string }[]) {
  return JSON.stringify({ result: { links: entries } });
}

describe("ServerManager server version discovery", () => {
  let processListeners: Map<string, Function[]>;
  let logged: string[];
  let stopLogging: () => void;

  function createManager(respond: (url: string) => StubMetadataResponse, platform = Platform.windows) {
    const utilities = new StubMetadataUtilities(respond, platform);
    const creatorTools = { track: undefined, notifyStatusUpdate: async () => undefined };
    const manager = new ServerManager(
      { utilities } as unknown as LocalEnvironment,
      creatorTools as unknown as CreatorTools
    );
    return { manager, urls: utilities.urls };
  }

  beforeEach(() => {
    processListeners = new Map(PROCESS_EVENTS.map((event) => [event, processEvents.listeners(event)]));
    logged = [];
    stopLogging = Log.onItemAdded.subscribe((_log: Log, item: LogItem) => logged.push(item.message));
  });

  afterEach(() => {
    stopLogging();
    for (const event of PROCESS_EVENTS) {
      for (const listener of processEvents.listeners(event)) {
        if (!processListeners.get(event)!.includes(listener)) {
          processEvents.removeListener(event, listener as (...args: unknown[]) => void);
        }
      }
    }
  });

  it("keeps the active platform's version from the download links, caches it, and refreshes when forced", async () => {
    const { manager, urls } = createManager(() =>
      links(
        { downloadType: "serverBedrockWindows", downloadUrl: "https://www.minecraft.net/bedrock-server-1.26.20.2.zip" },
        { downloadType: "serverBedrockLinux", downloadUrl: "https://www.minecraft.net/bedrock-server-1.26.20.2.zip" }
      )
    );

    assert.isTrue(await manager.getLatestVersionInfo(false));
    assert.isTrue(await manager.getLatestVersionInfo(false));
    assert.isTrue(await manager.getLatestVersionInfo(true));
    assert.equal(manager.serverVersions[ServerType.bedrockWindows].version, "1.26.20.2");
    assert.deepEqual(urls, [LINKS_URL, LINKS_URL]);
    assert.deepEqual(logged, []);
  });

  it("falls back to version metadata for both platforms when the link list is empty", async () => {
    const { manager, urls } = createManager((url) =>
      url === LINKS_URL ? links() : JSON.stringify({ latest: { version: "1.26.20.2" } })
    );

    assert.isTrue(await manager.getLatestVersionInfo(true));
    assert.equal(manager.serverVersions[ServerType.bedrockWindows].version, "1.26.20.2");
    assert.equal(manager.serverVersions[ServerType.bedrockLinux].version, "1.26.20.2");
    assert.deepEqual(urls, [LINKS_URL, RETAIL_URL]);
  });

  it("reports failure when the links and the version metadata are both empty", async () => {
    const { manager, urls } = createManager(() => "{}");

    assert.isFalse(await manager.getLatestVersionInfo(true));
    assert.isTrue(
      logged.some((message) => message.includes(NO_DETAILS)),
      JSON.stringify(logged)
    );
    assert.deepEqual(urls, [LINKS_URL, RETAIL_URL]);
  });

  it("reports failure without looking further when the link lookup fails", async () => {
    const { manager, urls } = createManager(() => new Error("Metadata request timed out after 10000 ms."));

    assert.isFalse(await manager.getLatestVersionInfo(true));
    assert.deepEqual(logged, [`${NO_DETAILS}: Metadata request timed out after 10000 ms.`]);
    assert.deepEqual(urls, [LINKS_URL]);
  });

  for (const scenario of [
    { name: "preview with retail only", platform: Platform.linux, preview: true, link: "serverBedrockLinux" },
    { name: "Windows with Linux only", platform: Platform.windows, preview: false, link: "serverBedrockLinux" },
    { name: "Linux with Windows only", platform: Platform.linux, preview: false, link: "serverBedrockWindows" },
    { name: "Java link only", platform: Platform.windows, preview: false, link: "serverJar" },
    { name: "unversioned jar only", platform: Platform.windows, preview: false, link: "serverJar", jarFile: true },
    {
      name: "active target present",
      platform: Platform.windows,
      preview: false,
      link: "serverBedrockWindows",
      activePresent: true,
    },
  ]) {
    for (const cached of [false, true]) {
      it(`discovers the active target from the current response: ${scenario.name}, cached=${cached}`, async () => {
        const linkVersion = "1.26.10.2";
        const fallbackVersion = scenario.preview ? "1.26.30.27" : "1.26.20.2";
        const otherType: ServerType = {
          serverBedrockLinux: ServerType.bedrockLinux,
          serverBedrockWindows: ServerType.bedrockWindows,
          serverJar: ServerType.java,
        }[scenario.link]!;
        const { manager, urls } = createManager(
          (url) =>
            url === LINKS_URL
              ? links({
                  downloadType: scenario.link,
                  downloadUrl: scenario.jarFile
                    ? "https://example.invalid/server.jar"
                    : `https://example.invalid/server-${linkVersion}.zip`,
                })
              : JSON.stringify({ latest: { version: fallbackVersion } }),
          scenario.platform
        );
        manager.usePreview = scenario.preview;
        const activeType =
          scenario.platform === Platform.linux
            ? scenario.preview
              ? ServerType.bedrockLinuxPreview
              : ServerType.bedrockLinux
            : scenario.preview
              ? ServerType.bedrockWindowsPreview
              : ServerType.bedrockWindows;

        if (cached) {
          manager.serverVersions[activeType].version = "1.25.0.1";
          assert.isTrue(await manager.getLatestVersionInfo(false));
          assert.equal(manager.serverVersions[activeType].version, "1.25.0.1");
        }
        assert.isTrue(await manager.getLatestVersionInfo(true));

        assert.equal(
          manager.serverVersions[activeType].version,
          scenario.activePresent ? linkVersion : fallbackVersion
        );
        assert.equal(manager.serverVersions[otherType].version, scenario.jarFile ? undefined : linkVersion);
        assert.deepEqual(
          urls,
          scenario.activePresent ? [LINKS_URL] : [LINKS_URL, scenario.preview ? PREVIEW_URL : RETAIL_URL]
        );
      });
    }
  }
});
