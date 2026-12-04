// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Platform } from "../../../core/ILocalUtilities";
import { requestMetadata } from "../../../core/MetadataRequest";
import LocalUtilities from "../../../local/LocalUtilities";

/** What the stub endpoint answers one request with: a raw response body, or an error the transport throws. */
export type StubMetadataResponse = string | Error;

/**
 * LocalUtilities whose metadata requests never leave the process. Each request still goes through
 * the real requestMetadata and axios response parsing ("" and "not json" stay strings, "null" is
 * null), with an in-memory adapter answering `respond(url)`. `urls` records every request in order.
 * Give it to Database.local or a ServerManager to test what they decide from a response.
 */
export default class StubMetadataUtilities extends LocalUtilities {
  readonly urls: string[] = [];
  readonly #respond: (url: string) => StubMetadataResponse;
  readonly #platform: Platform;

  constructor(respond: (url: string) => StubMetadataResponse, platform = Platform.windows) {
    super();
    this.#respond = respond;
    this.#platform = platform;
  }

  get platform() {
    return this.#platform;
  }

  async getMetadataJson<T>(url: string): Promise<T> {
    this.urls.push(url);
    const response = this.#respond(url);
    return requestMetadata<T>(url, {
      adapter: async (config) => {
        if (response instanceof Error) {
          throw response;
        }
        return { data: response, status: 200, statusText: "OK", headers: {}, config, request: {} };
      },
    });
  }
}
