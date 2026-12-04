// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * PACK CONTENT ANALYZER
 * =====================
 *
 * Marketplace ingestion rules that need a file's contents, not just its path. Like
 * PackageLayoutAnalyzer it works from the raw entry list of a submission, and reads the bytes
 * it needs through a callback, so tests can run it over an in-memory list.
 *
 * RULES
 * -----
 *   118  manifest.json header.version in a form ingestion's version reader rejects: a value
 *        that isn't a string or an array, more than 3 parts, a negative part, or a part that
 *        isn't a 32-bit whole number (so "1.0.0-beta" fails).
 *   119  A pack whose languages.json, .lang files or en_US.lang are only under a `texts` folder,
 *        or named, with different letter case. Ingestion's lang check looks them up by exact name
 *        within each pack, so it reports them as missing. For an Education offer, which doesn't
 *        need languages.json, these are reported as 124 instead.
 *   120  Music pack files: exactly one manifest.json at the pack root (exact case), whose first
 *        module is "music"; exactly one .ogg in the pack, directly in sounds/; one
 *        client_sound_definitions.json and one server_sound_definitions.json directly in sounds/;
 *        exactly one languages.json under texts/.
 *   121  Music pack metadata: languages.json is a non-empty list of codes with a texts/<code>.lang
 *        each; server_sound_definitions.json defines exactly one sound with music_info; and each
 *        listed language defines a non-empty music.<sound_event_name>.title. These follow the
 *        ingestion step that builds the track's metadata; ingestion's validator checks more.
 *   123  Persona textures (.png under Content/persona/) are real PNG images.
 *   124  `subpacks` with different letter case (and rule 119's names in an Education offer).
 *        Ingestion skips what it can't find by exact name rather than rejecting the package.
 *
 * Related files:
 * - PackageLayoutAnalyzer.ts: the path-only rules (101-116) and the wrapper-folder helper.
 * - info/projectGenerators/packageStructure/: the PKGSTRUCT generator that reports both.
 * - docs/MarketplacePackaging.md: the creator-facing description of each rule.
 */

import Utilities from "../../core/Utilities";
import { readImageHeader } from "../../storage/ImageUtilites";
import { MarketplaceOfferType } from "./MarketplaceOfferType";
import { findPackageWrapperFolder, formatPathList } from "./PackageLayoutAnalyzer";

export enum PackContentRule {
  manifestVersionRejected = 118,
  pathCasingIgnored = 119,
  musicPackStructure = 120,
  musicPackMetadata = 121,
  personaTextureInvalid = 123,
  subpacksCasingIgnored = 124,
}

export interface IPackContentFinding {
  rule: PackContentRule;
  message: string;
}

export interface IPackContentInput {
  entries: readonly { path: string; isDirectory: boolean }[];
  read: (path: string) => Promise<Uint8Array | undefined>;
  /** Reads just enough of an image for its header; defaults to read. */
  readHeader?: (path: string) => Promise<Uint8Array | undefined>;
  offerType?: MarketplaceOfferType;
}

interface IContentFile {
  /** The entry path as it appears in the zip. */
  path: string;
  /** Segments starting at Content/, with any wrapper folder removed. */
  segments: string[];
  lower: string[];
}

interface IPackFile extends IContentFile {
  /** Segments relative to the pack root. */
  rel: string[];
  relLower: string[];
}

export async function analyzePackContents(input: IPackContentInput): Promise<IPackContentFinding[]> {
  const wrapper = findPackageWrapperFolder(input.entries);
  const files: IContentFile[] = [];

  for (const entry of input.entries) {
    if (entry.isDirectory || entry.path.endsWith("/")) {
      continue;
    }

    let segments = entry.path
      .replace(/\\/g, "/")
      .split("/")
      .filter((s) => s.length > 0);
    if (wrapper && segments[0] === wrapper) {
      segments = segments.slice(1);
    }

    if (segments.length > 1 && segments[0].toLowerCase() === "content") {
      files.push({ path: entry.path, segments, lower: segments.map((s) => s.toLowerCase()) });
    }
  }

  const findings = checkPathCasing(files, input.offerType === MarketplaceOfferType.edu);
  findings.push(...(await checkManifestVersions(files, input.read)));

  for (const pack of groupPacks(files, "music_pack", 3)) {
    findings.push(...(await checkMusicPack(pack, input.read)));
  }

  findings.push(...(await checkPersonaTextures(files, input.readHeader ?? input.read)));

  return findings;
}

function isJsonObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function leafOf(file: { lower: string[] }) {
  return file.lower[file.lower.length - 1];
}

function checkPathCasing(files: IContentFile[], isEdu: boolean): IPackContentFinding[] {
  const textsFolders = new Set<string>();
  const subpacksFolders = new Set<string>();
  const englishFiles: string[] = [];

  for (const pack of groupByPackRoot(files)) {
    // Ingestion's lang check looks in folders whose path within the pack contains "texts" (exact
    // case). Report a miscased folder only when the pack has no exact-case match, so an extra
    // folder elsewhere in a pack whose localization is correct isn't flagged.
    const folderOf = (f: IPackFile) => f.rel.slice(0, -1).join("/");
    const leaf = (f: IPackFile) => f.rel[f.rel.length - 1];
    const inTexts = (f: IPackFile) => folderOf(f).includes("texts");
    const inMiscasedTexts = (f: IPackFile) => !inTexts(f) && folderOf(f).toLowerCase().includes("texts");

    for (const isWanted of [
      (f: IPackFile) => leaf(f).toLowerCase().includes("languages.json"),
      (f: IPackFile) => leaf(f).toLowerCase().endsWith(".lang"),
    ]) {
      if (!pack.files.some((f) => isWanted(f) && inTexts(f))) {
        for (const f of pack.files.filter((f) => isWanted(f) && inMiscasedTexts(f))) {
          textsFolders.add(`${pack.root}/${folderOf(f)}/`);
        }
      }
    }

    if (!pack.files.some((f) => leaf(f) === "en_US.lang" && inTexts(f))) {
      for (const f of pack.files) {
        if (
          leaf(f).toLowerCase() === "en_us.lang" &&
          leaf(f) !== "en_US.lang" &&
          folderOf(f).toLowerCase().includes("texts")
        ) {
          englishFiles.push(f.path);
        }
      }
    }

    // Subpacks sit directly in the pack folder.
    if (!pack.files.some((f) => f.rel.length > 1 && f.rel[0] === "subpacks")) {
      for (const f of pack.files.filter((f) => f.rel.length > 1 && f.relLower[0] === "subpacks")) {
        subpacksFolders.add(`${pack.root}/${f.rel[0]}/`);
      }
    }
  }

  const findings: IPackContentFinding[] = [];
  const add = (message: string, rule = PackContentRule.pathCasingIgnored) => findings.push({ rule, message });
  // An Education offer doesn't need languages.json, so ingestion skips these instead of failing.
  const langRule = isEdu ? PackContentRule.subpacksCasingIgnored : PackContentRule.pathCasingIgnored;

  if (textsFolders.size > 0) {
    add(
      `Rename ${formatPathList([
        ...textsFolders,
      ])} to "texts/". Marketplace looks for this folder by its exact lowercase name, so it doesn't find the pack's languages.json.`,
      langRule
    );
  }

  if (englishFiles.length > 0) {
    add(
      `Rename ${formatPathList(
        englishFiles
      )} to "en_US.lang". Marketplace matches lang files to languages.json by exact name, so it doesn't find en_US.lang.`,
      langRule
    );
  }

  if (subpacksFolders.size > 0) {
    add(
      `Rename ${formatPathList([
        ...subpacksFolders,
      ])} to "subpacks/". Marketplace finds subpacks by the exact lowercase folder name, so it checks this pack as if it had none.`,
      PackContentRule.subpacksCasingIgnored
    );
  }

  return findings;
}

async function checkManifestVersions(
  files: IContentFile[],
  read: (path: string) => Promise<Uint8Array | undefined>
): Promise<IPackContentFinding[]> {
  const findings: IPackContentFinding[] = [];

  for (const file of files.filter((f) => leafOf(f) === "manifest.json")) {
    const json = await readJson(file.path, read);
    const header = isJsonObject(json) ? json.header : undefined;

    if (!isJsonObject(header) || !("version" in header)) {
      continue;
    }

    const reason = describeRejectedPackVersion(header.version);
    if (reason) {
      findings.push({
        rule: PackContentRule.manifestVersionRejected,
        message: `${file.path}: Marketplace can't read header.version because ${reason}. Use up to three whole numbers, such as [1, 0, 0] or "1.0.0".`,
      });
    }
  }

  return findings;
}

/**
 * Why ingestion's version reader rejects a manifest header.version, or undefined when it
 * accepts it. Null, an empty string and an empty array read as 0.0.0. A string is split on
 * "." and every part parsed as a 32-bit integer (surrounding spaces and a sign allowed). An
 * array is read as a list of 32-bit integers, which also accepts numeric strings.
 */
export function describeRejectedPackVersion(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const components: number[] = [];

  if (typeof value === "string") {
    if (value.length === 0) {
      return undefined;
    }

    for (const part of value.split(".")) {
      const n = parseInt32(part);
      if (n === undefined) {
        return `"${part}" in "${value}" isn't a whole number`;
      }
      components.push(n);
    }
  } else if (Array.isArray(value)) {
    for (const element of value) {
      const n =
        typeof element === "number"
          ? Number.isInteger(element) && isInt32(element)
            ? element
            : undefined
          : typeof element === "string"
            ? parseInt32(element)
            : undefined;

      if (n === undefined) {
        return `${JSON.stringify(element)} isn't a whole number`;
      }
      components.push(n);
    }
  } else {
    return `it's ${typeof value === "object" ? "an object" : `a ${typeof value}`}, not a string or an array`;
  }

  if (components.length > 3) {
    return `it has ${components.length} parts, and the limit is 3`;
  }

  const negative = components.find((c) => c < 0);
  if (negative !== undefined) {
    return `${negative} is negative`;
  }

  return undefined;
}

function isInt32(n: number) {
  return n >= -2147483648 && n <= 2147483647;
}

function parseInt32(text: string): number | undefined {
  if (!/^[\t\n\v\f\r ]*[+-]?\d+[\t\n\v\f\r ]*$/.test(text)) {
    return undefined;
  }

  const n = Number(text.trim());
  return isInt32(n) ? n : undefined;
}

async function readText(path: string, read: (path: string) => Promise<Uint8Array | undefined>) {
  const bytes = await read(path);
  return bytes ? new TextDecoder("utf-8").decode(bytes) : undefined;
}

/** Parses JSON that may contain comments. Undefined when it can't be read or parsed. */
async function readJson(path: string, read: (path: string) => Promise<Uint8Array | undefined>): Promise<any> {
  const text = await readText(path, read);

  if (text === undefined) {
    return undefined;
  }

  try {
    return JSON.parse(Utilities.fixJsonContent(text));
  } catch {
    return undefined;
  }
}

/** Groups files by pack folder, such as Content/music_pack/<name>/ (rootSegments = 3). */
function groupPacks(files: IContentFile[], container: string, rootSegments: number) {
  const packs = new Map<string, { root: string; files: IPackFile[] }>();

  for (const file of files) {
    if (file.lower[1] !== container || file.segments.length <= rootSegments) {
      continue;
    }

    const key = file.lower.slice(0, rootSegments).join("/");
    const pack = packs.get(key) ?? { root: file.segments.slice(0, rootSegments).join("/"), files: [] };
    pack.files.push({ ...file, rel: file.segments.slice(rootSegments), relLower: file.lower.slice(rootSegments) });
    packs.set(key, pack);
  }

  return [...packs.values()];
}

/**
 * Groups files by the pack they belong to: Content/<resource_packs|behavior_packs|music_pack>/<name>/,
 * Content/world_template/<resource_packs|behavior_packs>/<name>/, Content/world_template/,
 * Content/skin_pack/ or Content/persona/.
 */
function groupByPackRoot(files: IContentFile[]) {
  const packs = new Map<string, { root: string; files: IPackFile[] }>();

  for (const file of files) {
    const rootLength = packRootLength(file.lower);

    if (rootLength === undefined || file.segments.length <= rootLength) {
      continue;
    }

    const key = file.lower.slice(0, rootLength).join("/");
    const pack = packs.get(key) ?? { root: file.segments.slice(0, rootLength).join("/"), files: [] };
    pack.files.push({ ...file, rel: file.segments.slice(rootLength), relLower: file.lower.slice(rootLength) });
    packs.set(key, pack);
  }

  return [...packs.values()];
}

function packRootLength(lower: string[]): number | undefined {
  const packContainers = ["resource_packs", "behavior_packs"];

  if (packContainers.includes(lower[1]) || lower[1] === "music_pack") {
    return 3;
  }

  if (lower[1] === "world_template") {
    return packContainers.includes(lower[2]) ? 4 : 2;
  }

  return lower[1] === "skin_pack" || lower[1] === "persona" ? 2 : undefined;
}

async function checkMusicPack(
  pack: { root: string; files: IPackFile[] },
  read: (path: string) => Promise<Uint8Array | undefined>
): Promise<IPackContentFinding[]> {
  const findings: IPackContentFinding[] = [];
  const structure: string[] = [];
  // Ingestion reads these files directly from sounds/, not from its subfolders.
  const inFolder = (folder: string) => pack.files.filter((f) => f.relLower[0] === folder && f.rel.length === 2);
  const sounds = inFolder("sounds");
  // Ingestion's lang lookups match any file under texts/.
  const texts = pack.files.filter((f) => f.relLower[0] === "texts" && f.rel.length > 1);

  const manifest = pack.files.find((f) => f.rel.length === 1 && f.rel[0] === "manifest.json");
  const manifestJson = manifest ? await readJson(manifest.path, read) : undefined;

  if (!manifest) {
    structure.push(`it needs a manifest.json directly in the pack folder, named in lowercase`);
  } else if (manifestJson === undefined) {
    structure.push(`manifest.json can't be read as JSON, so its music module can't be found`);
  } else {
    const firstModule =
      isJsonObject(manifestJson) && Array.isArray(manifestJson.modules) ? manifestJson.modules[0] : undefined;

    if (typeof firstModule?.type !== "string" || firstModule.type.toLowerCase() !== "music") {
      structure.push(`the first module in manifest.json must have the type "music"`);
    }
  }

  const oggs = pack.files.filter((f) => leafOf(f).endsWith(".ogg"));
  const oggsInSounds = sounds.filter((f) => leafOf(f).endsWith(".ogg"));
  const clientDefinitions = sounds.filter((f) => leafOf(f) === "client_sound_definitions.json");
  const serverDefinitions = sounds.filter((f) => leafOf(f) === "server_sound_definitions.json");
  const languages = texts.filter((f) => leafOf(f) === "languages.json");

  for (const [found, description] of [
    [oggs, "one .ogg file in the pack"],
    [oggsInSounds, "one .ogg file directly in sounds/"],
    [clientDefinitions, "one client_sound_definitions.json directly in sounds/"],
    [serverDefinitions, "one server_sound_definitions.json directly in sounds/"],
    [languages, "one languages.json in texts/"],
  ] as const) {
    if (found.length !== 1) {
      structure.push(`it needs exactly ${description}, but has ${found.length}`);
    }
  }

  if (structure.length > 0) {
    findings.push({
      rule: PackContentRule.musicPackStructure,
      message: `Music pack "${pack.root}/": ${structure.join("; ")}.`,
    });
  }

  if (serverDefinitions.length === 1 && languages.length === 1) {
    const metadata = await checkMusicMetadata(
      manifestJson,
      serverDefinitions[0],
      languages[0],
      texts.filter((f) => leafOf(f).endsWith(".lang")),
      read
    );

    if (metadata.length > 0) {
      findings.push({
        rule: PackContentRule.musicPackMetadata,
        message: `Music pack "${pack.root}/": ${metadata.join("; ")}.`,
      });
    }
  }

  return findings;
}

async function checkMusicMetadata(
  manifestJson: any,
  serverDefinitions: IPackFile,
  languages: IPackFile,
  langFiles: IPackFile[],
  read: (path: string) => Promise<Uint8Array | undefined>
): Promise<string[]> {
  const problems: string[] = [];

  if (manifestJson && !isJsonObject(manifestJson.header)) {
    problems.push("manifest.json has no header");
  }

  const codes = await readJson(languages.path, read);
  const languageFiles = new Map<string, IPackFile>();

  if (!Array.isArray(codes) || codes.length === 0 || codes.some((c) => typeof c !== "string")) {
    problems.push("languages.json must be a non-empty list of language codes");
  } else {
    for (const code of codes as string[]) {
      const lang = langFiles.find((f) => leafOf(f) === `${code.toLowerCase()}.lang`);

      if (lang) {
        languageFiles.set(code, lang);
      } else {
        problems.push(`languages.json lists "${code}", but there's no texts/${code}.lang`);
      }
    }
  }

  const definitions = (await readJson(serverDefinitions.path, read))?.["minecraft:server_sound_definitions"];

  if (!Array.isArray(definitions)) {
    problems.push(`server_sound_definitions.json needs a "minecraft:server_sound_definitions" list`);
    return problems;
  }

  const tracks: string[] = [];

  definitions.forEach((definition: any, index: number) => {
    if (!isJsonObject(definition)) {
      problems.push(`server sound definition ${index} isn't an object`);
      return;
    }

    const name = definition.sound_event_name;

    if (typeof name !== "string" || name.trim().length === 0) {
      problems.push(`server sound definition ${index} has no sound_event_name`);
      return;
    }

    const musicInfo = definition.music_info;
    if (musicInfo !== undefined && musicInfo !== null) {
      if (!isJsonObject(musicInfo)) {
        problems.push(`music_info for "${name}" must be an object`);
      } else if (
        ("genres" in musicInfo && !Array.isArray(musicInfo.genres)) ||
        ("moods" in musicInfo && !Array.isArray(musicInfo.moods))
      ) {
        problems.push(`music_info for "${name}" must have lists for genres and moods`);
      }
      tracks.push(name);
    }

    const durationInfo = definition.duration_info;
    if (
      durationInfo !== undefined &&
      durationInfo !== null &&
      (!isJsonObject(durationInfo) || typeof durationInfo.seconds !== "number" || durationInfo.seconds < 0)
    ) {
      problems.push(`duration_info for "${name}" needs a seconds value of 0 or more`);
    }
  });

  if (tracks.length !== 1) {
    problems.push(
      `server_sound_definitions.json must define exactly one sound with music_info, but defines ${tracks.length}`
    );
    return problems;
  }

  const titleKey = `music.${tracks[0]}.title`;

  for (const [code, file] of languageFiles) {
    const entries = parseLangEntries((await readText(file.path, read)) ?? "");

    if (entries.duplicates.length > 0) {
      problems.push(`texts/${code}.lang defines ${entries.duplicates.join(", ")} more than once`);
    }

    const title = entries.values.get(titleKey.toLowerCase());
    if (!title) {
      problems.push(`texts/${code}.lang needs a non-empty "${titleKey}"`);
    }
  }

  return problems;
}

/**
 * Reads key=value lines, skipping blank lines and "##" comments, and cutting a value at a
 * tab-led "##" comment. Keys compare case-insensitively, as ingestion's lookups do.
 */
export function parseLangEntries(text: string): { values: Map<string, string>; duplicates: string[] } {
  const values = new Map<string, string>();
  const duplicates: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const equals = line.indexOf("=");

    if (line.length === 0 || line.startsWith("##") || equals <= 0) {
      continue;
    }

    const key = line.substring(0, equals).trim();
    let value = line.substring(equals + 1);
    const comment = value.indexOf("\t##");
    if (comment >= 0) {
      value = value.substring(0, comment);
    }

    if (values.has(key.toLowerCase())) {
      duplicates.push(key);
    }
    values.set(key.toLowerCase(), value.trim());
  }

  return { values, duplicates };
}

async function checkPersonaTextures(
  files: IContentFile[],
  read: (path: string) => Promise<Uint8Array | undefined>
): Promise<IPackContentFinding[]> {
  const notPng: string[] = [];
  const unreadable: string[] = [];

  for (const file of files.filter((f) => f.lower[1] === "persona" && leafOf(f).endsWith(".png"))) {
    const bytes = await read(file.path);
    const header = bytes ? readImageHeader(bytes) : undefined;

    if (header?.format !== "png") {
      notPng.push(file.path);
    } else if (!header.width || !header.height) {
      unreadable.push(file.path);
    }
  }

  const findings: IPackContentFinding[] = [];

  if (notPng.length > 0) {
    findings.push({
      rule: PackContentRule.personaTextureInvalid,
      message: `These persona textures aren't PNG images, whatever their extension: ${formatPathList(notPng)}.`,
    });
  }

  if (unreadable.length > 0) {
    findings.push({
      rule: PackContentRule.personaTextureInvalid,
      message: `These persona textures are damaged PNG images: ${formatPathList(unreadable)}.`,
    });
  }

  return findings;
}
