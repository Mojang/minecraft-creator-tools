/**
 * Locale file helpers shared by the pseudo-locale script (loc:pseudo) and the translation tooling.
 *
 * Locale files are flat JSON maps. Every translatable key `a.b.c` has a sibling translator note
 * `_a.b.c.comment`. No npm dependencies: these scripts run without `npm ci`.
 */
import fs from "fs";
import path from "path";

export function isCommentKey(key) {
  return key.startsWith("_") && key.endsWith(".comment");
}

export function listEnglishKeys(english) {
  return Object.keys(english).filter((key) => !isCommentKey(key));
}

/**
 * Builds the pseudo-locale: every English value wrapped in ⟦…⟧, without translator notes.
 * ICU placeholders stay inside the markers so react-intl still formats them.
 */
export function buildPseudoLocale(english) {
  const pseudo = {};
  for (const key of listEnglishKeys(english)) {
    pseudo[key] = "⟦" + english[key] + "⟧";
  }
  return pseudo;
}

export function serializeLocale(data) {
  return JSON.stringify(data, null, 2) + "\n";
}

export function writeLocaleFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, serializeLocale(data), "utf8");
}
