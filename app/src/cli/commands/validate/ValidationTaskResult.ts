// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IProjectMetaState from "../../../info/IProjectMetaState";

/**
 * CLI-only provenance, not part of JSON stdout or report payloads. The producer appends
 * paths only after successful saves, when the parent renders human output. Cached results
 * have an empty ledger; JSON/profiling tasks omit it. This is not a worker success/failure
 * protocol; an incomplete ledger must not imply a clean run.
 */
export default interface ValidationTaskResult extends IProjectMetaState {
  writtenArtifacts?: string[];
}
