// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { isRenderPreviewName, selectPreviewsToRemove } from "./PreviewRetention";

const NOW = 1700000100000;

/** A name in the format renderProjectContent saves. */
function previewName(index: number, contentType = "item", time = 1700000000000 + index): string {
  return `render-${contentType}-ruby-${time}-${index.toString(16).padStart(8, "0")}.png`;
}

describe("PreviewRetention", () => {
  it("removes the oldest of the tool's own previews by the time in their names, and nothing else", () => {
    const names = [
      previewName(3),
      previewName(1, "block"),
      previewName(2),
      "render-item-ruby-1700000000002-ffffffff.png",
      "render-final.png",
      "Render-Hero.PNG",
      "designmodel-ruby-1700000000000-00000000.png",
      "designstructure-ruby-1700000000000-00000000.png",
    ];

    expect(selectPreviewsToRemove(names, 2, { now: NOW })).to.deep.equal([previewName(1, "block"), previewName(2)]);
    expect(isRenderPreviewName("render-final.png")).to.equal(false);
    expect(() => selectPreviewsToRemove(names, -1)).to.throw("keep must be");
  });

  it("ranks names from the far future oldest, and keeps protected names within the limit", () => {
    const future = previewName(9, "item", NOW + 2 * 24 * 60 * 60 * 1000);
    // previewName(1) was just saved after the clock went back, so it sorts oldest but must stay.
    const names = [future, previewName(1), previewName(2), previewName(3)];

    expect(selectPreviewsToRemove(names, 2, { now: NOW, protect: new Set([previewName(1)]) })).to.deep.equal([
      future,
      previewName(2),
    ]);
  });
});
