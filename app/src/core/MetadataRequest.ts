// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import axios, { AxiosRequestConfig } from "axios";

/** Whole-request bound for small version/registry metadata, not downloads or validation tasks. */
export const METADATA_REQUEST_TIMEOUT_MS = 10000;

/**
 * Reads a test override for the bound. Only a whole number of milliseconds below the production
 * bound is honored, so an override can make a lookup give up sooner but never wait longer.
 */
export function metadataRequestTimeoutFromEnvironment(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value)) {
    return METADATA_REQUEST_TIMEOUT_MS;
  }
  const timeoutMs = Number(value);
  return timeoutMs >= 1 && timeoutMs < METADATA_REQUEST_TIMEOUT_MS ? timeoutMs : METADATA_REQUEST_TIMEOUT_MS;
}

/**
 * The referenced timer keeps one-shot Node callers alive even if a proxy drops its socket
 * without settling axios. Abort cancels the transport; finally releases the timer on every path.
 * Node hosts also pass this controller to their agent to cancel sockets still negotiating CONNECT.
 * `timeoutMs` exists so tests can prove these rules without waiting out the production bound.
 */
export async function requestMetadata<T>(
  url: string,
  config: AxiosRequestConfig = {},
  controller = new AbortController(),
  timeoutMs = METADATA_REQUEST_TIMEOUT_MS
): Promise<T> {
  const timer = setTimeout(
    () => controller.abort(new Error(`Metadata request timed out after ${timeoutMs} ms.`)),
    timeoutMs
  );
  try {
    const response = await axios.get<T>(url, {
      ...config,
      timeout: timeoutMs,
      signal: controller.signal,
    });
    return response.data;
  } catch (error) {
    if (controller.signal.aborted) {
      throw controller.signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
