// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import { JSDOM } from "jsdom";
import ProjectInfoSet from "./ProjectInfoSet";
import ProjectInfoItem from "./ProjectInfoItem";
import { InfoItemType } from "./IInfoItemData";
import Package from "../app/Package";
import CreatorTools from "../app/CreatorTools";
import Storage from "../storage/Storage";

// Pack text that would end, or confuse, the report's inline script if it were embedded raw.
const scriptBreakout = "</script><script>window.injected = true</script>";
const commentOpener = "<!--<script>";
const lineSeparators = "a\u2028b\u2029c";
const markupPath = '/bp/"><img src=x onerror="window.injected = true">';

function createReportHtml() {
  const items = [
    new ProjectInfoItem(
      InfoItemType.error,
      "TEST",
      1,
      scriptBreakout,
      undefined,
      commentOpener,
      undefined,
      undefined,
      markupPath
    ),
    new ProjectInfoItem(InfoItemType.warning, "TEST", 2, lineSeparators),
  ].map((item) => item.dataObject);

  return new ProjectInfoSet(undefined, undefined, undefined, {}, items).getReportHtml(scriptBreakout, "/pack", "hash");
}

describe("ProjectInfoSet.getReportHtml", () => {
  it("shows pack text verbatim without running it", () => {
    const dom = new JSDOM(createReportHtml(), { runScripts: "dangerously" });
    const doc = dom.window.document;

    assert.isUndefined((dom.window as unknown as { injected?: boolean }).injected);
    assert.equal(doc.querySelector("h1")?.textContent, scriptBreakout);
    assert.includeMembers(
      Array.from(doc.querySelectorAll(".items-table td"), (td: Element) => td.textContent),
      [scriptBreakout, commentOpener, markupPath, lineSeparators]
    );
    assert.lengthOf(doc.querySelectorAll("img"), 0);

    dom.window.close();
  });

  it("tags every script and style with the nonce its Content-Security-Policy allows", () => {
    const doc = new JSDOM(createReportHtml()).window.document;
    const policy = doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
    const tags: Element[] = Array.from(doc.querySelectorAll("script, style"));

    assert.isString(nonce);
    assert.include(policy, "default-src 'none'");
    assert.include(policy, `style-src 'nonce-${nonce}'`);
    assert.isAbove(tags.length, 0);
    assert.isTrue(tags.every((tag) => tag.getAttribute("nonce") === nonce));
    assert.notInclude(createReportHtml(), nonce as string);
  });

  it("can be read back from a saved report by the pack cache", async () => {
    const folder = new Storage().rootFolder;
    const reportFile = folder.ensureFile("pack.mcpack.report.html");
    reportFile.setContent(createReportHtml());

    const pack = new Package("pack.mcpack", "/pack.mcpack");
    await pack.ensureData(undefined as unknown as CreatorTools, folder.ensureFile("pack.mcpack"));

    assert.strictEqual(pack.reportFile, reportFile);
    assert.equal(pack.data?.sourceName, scriptBreakout);
    assert.equal(pack.data?.items?.[0].d, commentOpener);
  });
});
