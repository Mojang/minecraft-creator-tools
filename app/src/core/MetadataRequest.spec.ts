// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/// <reference types="node" />

import { assert } from "chai";
import { AxiosAdapter, AxiosResponse, CanceledError, InternalAxiosRequestConfig } from "axios";
import { METADATA_REQUEST_TIMEOUT_MS, metadataRequestTimeoutFromEnvironment, requestMetadata } from "./MetadataRequest";

/**
 * The deadline and error rules of requestMetadata, with an in-memory axios adapter
 * standing in for the network and a few milliseconds standing in for the 10-second bound.
 * Real sockets, proxies, timer/listener cleanup, and process exit are covered by MetadataRequestTest.
 */

const METADATA_URL = "https://metadata.test/version.json";

function respond(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return { data, status: 200, statusText: "OK", headers: {}, config, request: {} };
}

/** Never settles on its own; rejects when the request is aborted, as axios's http adapter does. */
const settlesOnlyOnAbort: AxiosAdapter = (config) =>
  new Promise((_resolve, reject) => {
    (config.signal as AbortSignal).addEventListener("abort", () => reject(new CanceledError()), { once: true });
  });

describe("requestMetadata", () => {
  it("returns the parsed response and hands the bound, signal, and caller config to the transport", async () => {
    const controller = new AbortController();
    const agent = new (class TestAgent {})();
    let seen: InternalAxiosRequestConfig | undefined;
    const result = await requestMetadata<{ value: string }>(
      METADATA_URL,
      {
        httpsAgent: agent,
        adapter: async (config) => {
          seen = config;
          return respond(config, '{"value":"metadata"}');
        },
      },
      controller,
      50
    );

    assert.deepEqual(result, { value: "metadata" });
    assert.strictEqual(seen?.timeout, 50);
    assert.strictEqual(seen?.signal, controller.signal);
    assert.strictEqual(seen?.httpsAgent, agent);
    assert.isTrue(controller.signal.aborted);
  });

  it("uses the 10-second production bound by default", async () => {
    let timeout: number | undefined;
    await requestMetadata(METADATA_URL, {
      adapter: async (config) => {
        timeout = config.timeout;
        return respond(config, "{}");
      },
    });

    assert.strictEqual(timeout, METADATA_REQUEST_TIMEOUT_MS);
  });

  it("aborts a request that doesn't settle in time and rejects with the timeout, not the cancellation", async () => {
    const controller = new AbortController();
    const start = performance.now();
    const error = await requestMetadata(METADATA_URL, { adapter: settlesOnlyOnAbort }, controller, 20).then(
      () => assert.fail("expected a timeout"),
      (reason: unknown) => reason
    );

    assert.instanceOf(error, Error);
    assert.strictEqual((error as Error).message, "Metadata request timed out after 20 ms.");
    assert.strictEqual(controller.signal.reason, error);
    assert.isAtLeast(performance.now() - start, 19);
  });

  it("rejects with the caller's reason when the caller cancels first", async () => {
    const controller = new AbortController();
    const reason = new Error("Caller cancelled metadata");
    const promise = requestMetadata(METADATA_URL, { adapter: settlesOnlyOnAbort }, controller, 60000);
    setImmediate(() => controller.abort(reason));

    const error = await promise.then(
      () => assert.fail("expected a cancellation"),
      (rejection: unknown) => rejection
    );
    assert.strictEqual(error, reason);
  });

  it("passes a transport failure through without waiting for the bound", async () => {
    const failure = new Error("Request failed with status code 503");
    const controller = new AbortController();
    const error = await requestMetadata(
      METADATA_URL,
      {
        adapter: async () => {
          throw failure;
        },
      },
      controller,
      60000
    ).then(
      () => assert.fail("expected the transport failure"),
      (rejection: unknown) => rejection
    );

    assert.strictEqual(error, failure);
    assert.isTrue(controller.signal.aborted);
  });
});

describe("metadataRequestTimeoutFromEnvironment", () => {
  for (const [value, expected] of [
    [undefined, METADATA_REQUEST_TIMEOUT_MS],
    ["", METADATA_REQUEST_TIMEOUT_MS],
    ["250", 250],
    ["1", 1],
    ["9999", 9999],
    ["0", METADATA_REQUEST_TIMEOUT_MS],
    ["10000", METADATA_REQUEST_TIMEOUT_MS],
    ["-5", METADATA_REQUEST_TIMEOUT_MS],
    ["2.5", METADATA_REQUEST_TIMEOUT_MS],
    ["250ms", METADATA_REQUEST_TIMEOUT_MS],
  ] as const) {
    it(`reads ${JSON.stringify(value)} as ${expected} ms`, () => {
      assert.strictEqual(metadataRequestTimeoutFromEnvironment(value), expected);
    });
  }
});
