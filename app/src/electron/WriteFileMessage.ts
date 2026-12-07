// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Splits the "position|path|content" message the renderer sends to write a text file (see preload.ts). Only the
 * first two bars separate fields; the content is everything after them, so text that contains "|", such as a
 * project named "Fire | Ice" or `||` in a script, is written whole.
 */
export function splitWriteFileMessage(data: string): { position: string; path: string; content: string } {
  const firstBar = data.indexOf("|");
  const secondBar = firstBar < 0 ? -1 : data.indexOf("|", firstBar + 1);

  if (secondBar < 0) {
    throw new Error("WUF: The write message has no content.");
  }

  return {
    position: data.substring(0, firstBar),
    path: data.substring(firstBar + 1, secondBar),
    content: data.substring(secondBar + 1),
  };
}
