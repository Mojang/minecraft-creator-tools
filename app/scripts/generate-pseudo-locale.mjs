/**
 * Generate a pseudo-locale JSON file for localization coverage testing.
 *
 * Takes en_US.json and wraps every translatable value with ⟦…⟧ markers.
 * ICU placeholders like {count}, {name}, and plural/select blocks are preserved
 * inside the markers so react-intl still parses them correctly.
 *
 * Usage:  npm run loc:pseudo   (or node scripts/generate-pseudo-locale.mjs)
 * Output: src/locales/pseudo.json
 *
 * When the app runs with locale=pseudo, every localized string will display
 * with ⟦⟧ brackets. Any visible text WITHOUT those brackets is a hardcoded
 * string that was missed during localization.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { buildPseudoLocale, writeLocaleFile } from "./localeFiles.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, "../src/locales/en_US.json");
const outPath = path.resolve(__dirname, "../src/locales/pseudo.json");

const pseudo = buildPseudoLocale(JSON.parse(fs.readFileSync(srcPath, "utf8")));
writeLocaleFile(outPath, pseudo);

const count = Object.keys(pseudo).length;
console.log(`Generated pseudo-locale with ${count} entries -> ${outPath}`);
