// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { getLocation } from "jsonc-parser";

/** Whether the JSON (or JSONC) text has a property name at the offset, rather than a value. */
export function isAtJsonPropertyKey(text: string, offset: number): boolean {
  return getLocation(text, offset).isAtPropertyKey;
}
