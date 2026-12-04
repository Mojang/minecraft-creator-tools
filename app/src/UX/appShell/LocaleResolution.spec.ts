// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import shippedLocales from "../../locales/languages.json";
import { DEFAULT_LOCALE, resolveLocale } from "./LocaleResolution";

describe("resolveLocale", () => {
  it("matches every shipped locale exactly, in either separator", () => {
    for (const locale of shippedLocales) {
      expect(resolveLocale(locale, shippedLocales)).to.equal(locale);
      expect(resolveLocale(locale.replace("_", "-"), shippedLocales)).to.equal(locale);
    }
  });

  it("matches regardless of case", () => {
    expect(resolveLocale("de-de", shippedLocales)).to.equal("de_DE");
    expect(resolveLocale("PT-br", shippedLocales)).to.equal("pt_BR");
  });

  it("falls back from a bare language to its only variant", () => {
    expect(resolveLocale("ja", shippedLocales)).to.equal("ja_JP");
    expect(resolveLocale("de", shippedLocales)).to.equal("de_DE");
    expect(resolveLocale("ko", shippedLocales)).to.equal("ko_KR");
    expect(resolveLocale("nb", shippedLocales)).to.equal("nb_NO");
  });

  it("falls back from a bare language or an unshipped region to the default variant", () => {
    expect(resolveLocale("es", shippedLocales)).to.equal("es_ES");
    expect(resolveLocale("es-AR", shippedLocales)).to.equal("es_ES");
    expect(resolveLocale("fr", shippedLocales)).to.equal("fr_FR");
    expect(resolveLocale("fr-BE", shippedLocales)).to.equal("fr_FR");
    expect(resolveLocale("pt", shippedLocales)).to.equal("pt_BR");
    expect(resolveLocale("en", shippedLocales)).to.equal("en_US");
    expect(resolveLocale("en-AU", shippedLocales)).to.equal("en_US");
    expect(resolveLocale("de-AT", shippedLocales)).to.equal("de_DE");
    expect(resolveLocale("no", shippedLocales)).to.equal("nb_NO");
    expect(resolveLocale("nn-NO", shippedLocales)).to.equal("nb_NO");
  });

  it("picks Traditional or Simplified Chinese from the script or region", () => {
    expect(resolveLocale("zh", shippedLocales)).to.equal("zh_CN");
    expect(resolveLocale("zh-SG", shippedLocales)).to.equal("zh_CN");
    expect(resolveLocale("zh-Hans-CN", shippedLocales)).to.equal("zh_CN");
    expect(resolveLocale("zh-HK", shippedLocales)).to.equal("zh_TW");
    expect(resolveLocale("zh-MO", shippedLocales)).to.equal("zh_TW");
    expect(resolveLocale("zh-Hant", shippedLocales)).to.equal("zh_TW");
    expect(resolveLocale("zh-Hant-TW", shippedLocales)).to.equal("zh_TW");
  });

  it("uses English for languages the app does not ship", () => {
    expect(resolveLocale("sr-RS", shippedLocales)).to.equal(DEFAULT_LOCALE);
    expect(resolveLocale("cy", shippedLocales)).to.equal(DEFAULT_LOCALE);
    expect(resolveLocale("", shippedLocales)).to.equal(DEFAULT_LOCALE);
    expect(resolveLocale(undefined, shippedLocales)).to.equal(DEFAULT_LOCALE);
  });
});
