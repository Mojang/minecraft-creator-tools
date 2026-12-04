// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

export enum UpdateResultType {
  updatedFile = 1,
  noChange = 0,
  /** The updater left a file alone on purpose; the message says why and what to do instead. */
  skipped = 2,
  internalProcessingError = 99,
}

export default interface IUpdateResult {
  resultType: UpdateResultType;
  updaterId: string;
  updaterIndex: number;
  message: string;
  itemStoragePath: string | null | undefined;
  data: string | boolean | number | object | number[] | undefined;
  itemId: string | undefined;
  content: string | undefined;
}
