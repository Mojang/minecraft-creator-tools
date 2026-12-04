// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Picks the app language for a browser language tag. Locale files are named `xx_YY`, but browsers
 * often report only a language (`es`, `ja`) or a region we do not ship (`es-AR`, `fr-BE`), so
 * after an exact match the tag falls back to the language's default variant instead of English.
 * Traditional Chinese tags (`zh-Hant`, `zh-TW`, `zh-HK`, `zh-MO`) map to `zh_TW`; Norwegian
 * (`no`, `nn`) maps to `nb_NO`.
 */

export const DEFAULT_LOCALE = "en_US";

/** Default variant for a language whose locale files carry more than one region. */
const LANGUAGE_DEFAULTS: Record<string, string> = {
  en: "en_US",
  es: "es_ES",
  fr: "fr_FR",
  pt: "pt_BR",
  zh: "zh_CN",
  no: "nb_NO",
  nn: "nb_NO",
};

const TRADITIONAL_CHINESE = new Set(["hant", "tw", "hk", "mo"]);

export function resolveLocale(tag: string | undefined, available: readonly string[]): string {
  if (!tag) {
    return DEFAULT_LOCALE;
  }

  const has = (locale: string) => available.includes(locale);
  const parts = tag.trim().split(/[-_]/);
  const language = parts[0].toLowerCase();

  if (parts.length > 1) {
    const exact = language + "_" + parts[parts.length - 1].toUpperCase();
    if (has(exact)) {
      return exact;
    }
  }

  if (language === "zh" && parts.slice(1).some((part) => TRADITIONAL_CHINESE.has(part.toLowerCase()))) {
    return has("zh_TW") ? "zh_TW" : DEFAULT_LOCALE;
  }

  const preferred = LANGUAGE_DEFAULTS[language];
  if (preferred && has(preferred)) {
    return preferred;
  }

  const sameLanguage = available.filter((locale) => locale.toLowerCase().startsWith(language + "_"));
  return sameLanguage.length === 1 ? sameLanguage[0] : DEFAULT_LOCALE;
}
