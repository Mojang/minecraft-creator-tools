// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/// <reference types="node" />

import { assert } from "chai";
import Database from "./Database";
import Log, { LogItem } from "../core/Log";
import { MinecraftTrack } from "../app/ICreatorToolsData";
import NpmModule from "../devproject/NpmModule";
import StubMetadataUtilities, { StubMetadataResponse } from "../test/stubs/local/StubMetadataUtilities";

/**
 * What Database decides from Minecraft version and npm registry metadata: which version it selects,
 * what it caches, and how it falls back and reports when a response is unusable or the request
 * fails. Requests go to an in-memory endpoint; transport timing is covered by MetadataRequest.spec.
 */

const RETAIL_URL = "https://raw.githubusercontent.com/Mojang/bedrock-samples/main/version.json";
const PREVIEW_URL = "https://raw.githubusercontent.com/Mojang/bedrock-samples/preview/version.json";
const REGISTRY_URL = "https://registry.npmjs.org/";
const PIN_VARIABLES = ["MCT_TEST_PINNED_MC_VERSION", "MCT_TEST_PINNED_MC_PREVIEW_VERSION"] as const;
const UNAVAILABLE = "Latest script package checks are unavailable; existing dependencies are unchanged.";
const TIMEOUT = new Error("Metadata request timed out after 10000 ms.");

describe("Database metadata lookups", () => {
  let saved: {
    local: typeof Database.local;
    latestVersion: string | undefined;
    latestPreviewVersion: string | undefined;
    moduleDescriptors: typeof Database.moduleDescriptors;
    pins: (string | undefined)[];
  };
  let logged: string[];
  let stopLogging: () => void;

  /** Routes Database's lookups to a stub endpoint that answers every request with `respond(url, call)`. */
  function useEndpoint(respond: (url: string, call: number) => StubMetadataResponse) {
    let call = 0;
    const endpoint = new StubMetadataUtilities((url) => respond(url, call++));
    Database.local = endpoint;
    return endpoint;
  }

  beforeEach(() => {
    saved = {
      local: Database.local,
      latestVersion: Database.latestVersion,
      latestPreviewVersion: Database.latestPreviewVersion,
      moduleDescriptors: Database.moduleDescriptors,
      pins: PIN_VARIABLES.map((name) => process.env[name]),
    };
    // Other test files pin the version for the whole process when they load.
    for (const name of PIN_VARIABLES) delete process.env[name];
    Database.latestVersion = undefined;
    Database.latestPreviewVersion = undefined;
    Database.moduleDescriptors = {};
    logged = [];
    stopLogging = Log.onItemAdded.subscribe((_log: Log, item: LogItem) => logged.push(item.message));
  });

  afterEach(() => {
    stopLogging();
    Database.local = saved.local;
    Database.latestVersion = saved.latestVersion;
    Database.latestPreviewVersion = saved.latestPreviewVersion;
    Database.moduleDescriptors = saved.moduleDescriptors;
    PIN_VARIABLES.forEach((name, index) => {
      const value = saved.pins[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  });

  describe("Minecraft versions", () => {
    it("selects the newest retail or preview version, caches it, and refreshes it when forced", async () => {
      const endpoint = useEndpoint(() =>
        JSON.stringify({
          older: { version: "1.26.0.1" },
          retail: { version: "1.26.20.2" },
          preview: { version: "1.26.30.27" },
        })
      );

      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.main), "1.26.20.02");
      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.main), "1.26.20.02");
      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.preview), "1.26.30.27");
      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.preview), "1.26.30.27");
      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.main, true), "1.26.20.02");

      assert.deepEqual(endpoint.urls, [RETAIL_URL, PREVIEW_URL, RETAIL_URL]);
      assert.deepEqual(logged, []);
    });

    it("answers education tracks without a lookup", async () => {
      const endpoint = useEndpoint(() => assert.fail("education versions are bundled"));

      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.edu), Database.minecraftEduVersion);
      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.eduPreview), Database.minecraftEduPreviewVersion);
      assert.deepEqual(endpoint.urls, []);
    });

    it("answers a pinned version without a lookup unless the caller forces a refresh", async () => {
      const endpoint = useEndpoint(() => JSON.stringify({ retail: { version: "1.26.20.2" } }));
      process.env.MCT_TEST_PINNED_MC_VERSION = "1.26.10";

      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.main), "1.26.10");
      assert.deepEqual(endpoint.urls, []);
      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.main, true), "1.26.20.02");
      assert.deepEqual(endpoint.urls, [RETAIL_URL]);
    });

    for (const body of [
      "",
      "not json",
      "null",
      "{}",
      "[]",
      '{"bad":{"version":12}}',
      '{"bad":{"version":"not-a-version"}}',
    ]) {
      it(`uses the bundled version, once, rather than accepting malformed metadata: ${body || "(empty)"}`, async () => {
        const endpoint = useEndpoint(() => body);

        for (const [track, fallback] of [
          [MinecraftTrack.main, Database.fallbackMinecraftVersion],
          [MinecraftTrack.preview, Database.fallbackMinecraftPreviewVersion],
        ] as const) {
          assert.equal(await Database.getLatestVersionInfo(track), fallback);
          assert.equal(await Database.getLatestVersionInfo(track), fallback);
        }

        assert.deepEqual(endpoint.urls, [RETAIL_URL, PREVIEW_URL]);
        assert.lengthOf(logged, 2);
        for (const message of logged) {
          assert.include(message, "Using bundled");
          assert.include(message, "it may not be the latest version.");
        }
      });
    }

    it("uses the bundled version and says why when the lookup fails", async () => {
      useEndpoint(() => TIMEOUT);

      assert.equal(await Database.getLatestVersionInfo(MinecraftTrack.main), Database.fallbackMinecraftVersion);
      assert.deepEqual(logged, [
        `Could not load version info from '${RETAIL_URL}': ${TIMEOUT.message} ` +
          `Using bundled retail Minecraft version ${Database.fallbackMinecraftVersion}; it may not be the latest version.`,
      ]);
    });
  });

  describe("script module registry", () => {
    const packument = JSON.stringify({ "dist-tags": { latest: "2.0.0" }, versions: { "2.0.0": { version: "2.0.0" } } });

    it("returns and caches a usable registry response", async () => {
      const endpoint = useEndpoint(() => packument);

      const first = await Database.getModuleDescriptor("@minecraft/server");
      assert.instanceOf(first, NpmModule);
      assert.equal(first?.latest, "2.0.0");
      assert.strictEqual(await Database.getModuleDescriptor("@minecraft/server"), first);
      assert.deepEqual(endpoint.urls, [REGISTRY_URL + "@minecraft/server"]);
      assert.deepEqual(logged, []);
    });

    it("doesn't look up a module recorded as known-missing", async () => {
      const endpoint = useEndpoint(() => assert.fail("a known-missing module isn't looked up"));
      Database.moduleDescriptors["known-missing"] = undefined;

      assert.isUndefined(await Database.getModuleDescriptor("known-missing"));
      assert.deepEqual(endpoint.urls, []);
    });

    for (const [name, response] of [
      ["an empty body", ""],
      ["an empty object", "{}"],
      ["a packument without its latest version", '{"dist-tags":{"latest":"2.0.0"},"versions":{}}'],
      ["a failed request", TIMEOUT],
    ] as const) {
      it(`reports checks as unavailable and caches nothing for ${name}`, async () => {
        const endpoint = useEndpoint(() => response);

        assert.isUndefined(await Database.getModuleDescriptor("@minecraft/server"));
        assert.isFalse("@minecraft/server" in Database.moduleDescriptors);
        assert.deepEqual(endpoint.urls, [REGISTRY_URL + "@minecraft/server"]);
        assert.lengthOf(logged, 1);
        assert.match(logged[0], /^Could not load registry for '@minecraft\/server': /);
        assert.isTrue(logged[0].endsWith(UNAVAILABLE), logged[0]);
        if (response instanceof Error) assert.include(logged[0], response.message);
      });
    }

    it("reports a printable module name and error verbatim", async () => {
      useEndpoint(() => new Error("Request failed with status code 503"));

      await Database.getModuleDescriptor("@minecraft/server");
      assert.deepEqual(logged, [
        `Could not load registry for '@minecraft/server': Request failed with status code 503 ${UNAVAILABLE}`,
      ]);
    });

    it("escapes control characters in the report without changing the request or cache key", async () => {
      const controlCharacters = [
        ...Array.from({ length: 32 }, (_, i) => i),
        ...Array.from({ length: 33 }, (_, i) => i + 127),
      ];
      const name = "test" + String.fromCharCode(...controlCharacters) + "module";
      const escapedName = name.replace(
        // eslint-disable-next-line no-control-regex
        /[\x00-\x1f\x7f-\x9f]/g,
        (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0")
      );
      const endpoint = useEndpoint((_url, call) => (call === 0 ? new Error("Failed metadata for " + name) : packument));

      assert.isUndefined(await Database.getModuleDescriptor(name));
      assert.deepEqual(logged, [
        `Could not load registry for '${escapedName}': Failed metadata for ${escapedName} ${UNAVAILABLE}`,
      ]);
      // eslint-disable-next-line no-control-regex
      assert.notMatch(logged[0], /[\x00-\x1f\x7f-\x9f]/);

      const result = await Database.getModuleDescriptor(name);
      assert.equal(result?.latest, "2.0.0");
      assert.strictEqual(await Database.getModuleDescriptor(name), result);
      assert.strictEqual(Database.moduleDescriptors[name], result);
      assert.isFalse(escapedName in Database.moduleDescriptors);
      assert.deepEqual(endpoint.urls, [REGISTRY_URL + name, REGISTRY_URL + name]);
    });
  });
});
