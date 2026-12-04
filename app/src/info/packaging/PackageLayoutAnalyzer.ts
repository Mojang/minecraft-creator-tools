// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * PACKAGE LAYOUT ANALYZER
 * =======================
 *
 * Checks the raw entry layout of a Marketplace submission zip against the layout the
 * Marketplace ingestion service accepts. It is a pure function over a list of entry paths,
 * so it sees what the creator actually shipped, before MCT's loader drops unknown file types
 * and before project inference ignores OS metadata or looks for packs at any depth.
 *
 * ACCEPTED LAYOUT (mirrors ingestion's package routing)
 * -----------------------------------------------------
 *   Content/                                   required, exact case
 *     world_template/                          one world (level.dat directly inside)
 *       behavior_packs/<name>/, resource_packs/<name>/   packs embedded in the world
 *     resource_packs/<name>/
 *     behavior_packs/<name>/                   add-on offers only
 *     skin_pack/
 *     persona/
 *     music_pack/<name>/
 *   Store Art/                                 required, exact case
 *   Marketing Art/
 *
 * Ingestion routes files into these folders case-insensitively, but its required-root check
 * compares `Content` and `Store Art` with an ordinal (case-sensitive) match. So a lowercase
 * `content/` root routes fine yet still fails the root check (rule 103). Anything that matches
 * no route is dropped as an orphan (rule 106). Two quirks are mirrored on purpose: a path that
 * contains `content/resource_packs/` or `content/behavior_packs/` anywhere is routed as a pack
 * rather than orphaned, and a path containing `ValidationResults` (exact case) is allowed.
 *
 * WRAPPER FOLDERS
 * ---------------
 * When the whole package sits inside one top-level folder that contains `Content/` or
 * `Store Art/` (rule 104), the rest of the analysis runs as if that folder were removed. That
 * way the other findings describe what would still be wrong after the creator fixes the wrapper.
 *
 * Related files:
 * - storage/IPackageEntryInventory.ts: where entries, duplicates and the archive size come from.
 * - PackageEntrySource.ts: builds this analyzer's input from a zip or a loose folder.
 * - PackContentAnalyzer.ts: the PKGSTRUCT rules that read file contents (118-123).
 * - info/projectGenerators/packageStructure/: the PKGSTRUCT generator that reports these findings.
 * - docs/MarketplacePackaging.md: the creator-facing description of each rule.
 */

import { MarketplaceOfferType } from "./MarketplaceOfferType";

export enum PackageLayoutRule {
  contentRootMissing = 101,
  storeArtRootMissing = 102,
  rootFolderCasing = 103,
  wrapperFolder = 104,
  aliasFolderName = 105,
  orphanedFiles = 106,
  fileInPackContainer = 107,
  behaviorPacksNotAllowed = 108,
  nestedArchive = 109,
  misplacedPackFiles = 110,
  duplicateEntries = 111,
  caseCollidingPaths = 112,
  manifestLookalike = 113,
  filesSkippedOnLoad = 115,
  packageTooLarge = 116,
}

export interface IPackageLayoutFinding {
  rule: PackageLayoutRule;
  message: string;
}

export interface IPackageLayoutInput {
  entries: readonly { path: string; isDirectory: boolean }[];
  duplicatePaths?: readonly string[];
  /** False when duplicate entries couldn't be checked (the zip's central directory was unreadable). */
  duplicatesChecked?: boolean;
  /** Entries listed under a name whose bytes can't be read, such as one with ".." segments. */
  unreadablePaths?: readonly string[];
  /** Compressed size of the submission, in bytes. */
  archiveSize?: number;
  offerType?: MarketplaceOfferType;
  /** Whether MCT loads a file with this leaf name. Rule 115 is skipped when omitted. */
  isLoadable?: (leafName: string) => boolean;
}

/** Ingestion rejects uploads above 500 MB, art included. */
export const MaxPackageSizeBytes = 500 * 1024 * 1024;

/** Ingestion lists the first five orphaned files, then "plus N more". */
export const ListedPathLimit = 5;

const ContentRoot = "Content";
const StoreArtRoot = "Store Art";

const NestedArchiveExtensions = new Set(["zip", "mcpack", "mcaddon", "mcworld", "mctemplate"]);

/** Offers whose ingestion intent includes a world template. */
const WorldOfferTypes = new Set([MarketplaceOfferType.world, MarketplaceOfferType.mashup, MarketplaceOfferType.edu]);

const EmbeddedPackFolders: readonly (string | undefined)[] = ["behavior_packs", "resource_packs"];

const ContainerAliases: { [alias: string]: string } = {
  world_templates: "world_template",
  worldtemplate: "world_template",
  worldtemplates: "world_template",
  "world template": "world_template",
  "world templates": "world_template",
  world: "world_template",
  worlds: "world_template",
  skin_packs: "skin_pack",
  skinpack: "skin_pack",
  skinpacks: "skin_pack",
  "skin pack": "skin_pack",
  "skin packs": "skin_pack",
  skins: "skin_pack",
  resource_pack: "resource_packs",
  resourcepack: "resource_packs",
  resourcepacks: "resource_packs",
  "resource pack": "resource_packs",
  "resource packs": "resource_packs",
  behavior_pack: "behavior_packs",
  behaviorpack: "behavior_packs",
  behaviorpacks: "behavior_packs",
  "behavior pack": "behavior_packs",
  "behavior packs": "behavior_packs",
  behaviour_pack: "behavior_packs",
  behaviour_packs: "behavior_packs",
  music_packs: "music_pack",
  musicpack: "music_pack",
  music: "music_pack",
  personas: "persona",
};

const RootAliases: { [alias: string]: string } = {
  contents: ContentRoot,
  store_art: StoreArtRoot,
  storeart: StoreArtRoot,
  "store-art": StoreArtRoot,
  marketing_art: "Marketing Art",
  marketingart: "Marketing Art",
  "marketing-art": "Marketing Art",
};

const PackRootPrefixesWithoutSlash = [
  "content/skin_pack",
  "content/world_template",
  "content/resource_packs",
  "content/persona",
  "content/behavior_packs",
  "content/music_pack",
];

type Classification =
  | { kind: "recognized"; packRootSegments?: number; isWorldRoot?: boolean }
  | { kind: "orphan" }
  | { kind: "alias"; folder: string; canonical: string }
  | { kind: "fileInContainer" }
  | { kind: "behaviorPacksNotAllowed" };

interface IEntry {
  path: string;
  segments: string[];
  lowerSegments: string[];
  isDirectory: boolean;
}

/** The entries of one pack root (or the world template), excluding packs embedded in it. */
interface IPackGroup {
  root: string;
  segments: number;
  isWorldRoot: boolean;
  files: IEntry[];
}

/** Formats paths the way ingestion lists orphans: the first five, then "plus N more". */
export function formatPathList(paths: readonly string[], limit = ListedPathLimit): string {
  const shown = paths.slice(0, limit).join(", ");
  return paths.length > limit ? `${shown} plus ${paths.length - limit} more` : shown;
}

export function analyzePackageLayout(input: IPackageLayoutInput): IPackageLayoutFinding[] {
  const findings: IPackageLayoutFinding[] = [];
  let entries = input.entries.map((e) => toEntry(e.path, e.isDirectory)).filter((e) => e.segments.length > 0);

  findings.push(...checkArchiveLevelRules(entries, input));

  const wrapper = findWrapperFolder(entries);

  if (wrapper) {
    findings.push({
      rule: PackageLayoutRule.wrapperFolder,
      message: `The package is inside a "${wrapper}/" folder. Put "${ContentRoot}/" and "${StoreArtRoot}/" at the root of the zip.`,
    });
    entries = entries
      .filter((e) => e.segments[0] !== wrapper || e.segments.length > 1)
      .map((e) => (e.segments[0] === wrapper ? toEntry(e.segments.slice(1).join("/"), e.isDirectory) : e));
  }

  findings.push(...checkRootFolders(entries));
  findings.push(...checkRouting(entries, input.offerType));

  return findings;
}

function toEntry(rawPath: string, isDirectory: boolean): IEntry {
  const path = rawPath.replace(/\\/g, "/");
  const segments = path.split("/").filter((s) => s.length > 0);

  return {
    path,
    segments,
    lowerSegments: segments.map((s) => s.toLowerCase()),
    isDirectory: isDirectory || path.endsWith("/"),
  };
}

function leafOf(entry: IEntry) {
  return entry.segments[entry.segments.length - 1];
}

function checkArchiveLevelRules(entries: IEntry[], input: IPackageLayoutInput): IPackageLayoutFinding[] {
  const findings: IPackageLayoutFinding[] = [];
  const files = entries.filter((e) => !e.isDirectory);

  if (input.archiveSize !== undefined && input.archiveSize > MaxPackageSizeBytes) {
    const sizeMb = (input.archiveSize / (1024 * 1024)).toFixed(1);
    findings.push({
      rule: PackageLayoutRule.packageTooLarge,
      message: `The package is ${sizeMb} MB. Marketplace uploads, art included, must be 500 MB or smaller.`,
    });
  }

  if (input.duplicatePaths && input.duplicatePaths.length > 0) {
    findings.push({
      rule: PackageLayoutRule.duplicateEntries,
      message: `The zip contains more than one entry for: ${formatPathList(input.duplicatePaths)}.`,
    });
  }

  const byLowerPath = new Map<string, Set<string>>();
  for (const file of files) {
    const key = file.path.toLowerCase();
    const set = byLowerPath.get(key) ?? new Set<string>();
    set.add(file.path);
    byLowerPath.set(key, set);
  }

  const collisions = [...byLowerPath.values()].filter((s) => s.size > 1).map((s) => [...s].join(" and "));
  if (collisions.length > 0) {
    findings.push({
      rule: PackageLayoutRule.caseCollidingPaths,
      message: `These paths differ only by letter case and overwrite each other when extracted: ${formatPathList(
        collisions
      )}.`,
    });
  }

  if (input.duplicatesChecked === false) {
    findings.push({
      rule: PackageLayoutRule.filesSkippedOnLoad,
      message: "Creator Tools couldn't read the zip's central directory, so it didn't check for duplicate entries.",
    });
  }

  if (input.unreadablePaths && input.unreadablePaths.length > 0) {
    findings.push({
      rule: PackageLayoutRule.filesSkippedOnLoad,
      message: `Creator Tools couldn't read these entries by the names the zip lists, so it didn't check their contents: ${formatPathList(
        input.unreadablePaths
      )}. Use plain relative paths without "." or ".." segments.`,
    });
  }

  if (input.isLoadable) {
    const isLoadable = input.isLoadable;
    const skipped = files.filter((f) => !isLoadable(leafOf(f))).map((f) => f.path);
    if (skipped.length > 0) {
      findings.push({
        rule: PackageLayoutRule.filesSkippedOnLoad,
        message: `Creator Tools didn't validate these files because of their type or name: ${formatPathList(skipped)}.`,
      });
    }
  }

  return findings;
}

/**
 * The entries with '/' separators and any wrapper folder (rule 104) removed, so other checks see
 * the layout the creator meant. storagePath is the original entry name, for reading the entry.
 */
export function toPackageRelativeEntries(entries: readonly { path: string; isDirectory: boolean }[]) {
  const wrapper = findPackageWrapperFolder(entries);
  const result: { path: string; storagePath: string; isDirectory: boolean }[] = [];

  for (const entry of entries) {
    const normalized = toEntry(entry.path, entry.isDirectory);
    const segments = wrapper && normalized.segments[0] === wrapper ? normalized.segments.slice(1) : normalized.segments;

    if (segments.length > 0) {
      const path = segments.join("/") + (normalized.isDirectory ? "/" : "");
      result.push({ path, storagePath: entry.path, isDirectory: normalized.isDirectory });
    }
  }

  return result;
}

/** The folder the whole package sits inside (rule 104), if there is one. */
export function findPackageWrapperFolder(entries: readonly { path: string; isDirectory: boolean }[]) {
  return findWrapperFolder(entries.map((e) => toEntry(e.path, e.isDirectory)).filter((e) => e.segments.length > 0));
}

function findWrapperFolder(entries: IEntry[]): string | undefined {
  const tops = new Set(entries.map((e) => e.segments[0]).filter((s) => s.toLowerCase() !== "__macosx"));

  if (tops.size !== 1) {
    return undefined;
  }

  const top = [...tops][0];
  const lowerTop = top.toLowerCase();

  if (lowerTop === "content" || lowerTop === "store art" || lowerTop === "marketing art") {
    return undefined;
  }

  const containsPackageRoot = entries.some(
    (e) => e.segments[0] === top && e.segments.length > 1 && ["content", "store art"].includes(e.lowerSegments[1])
  );

  return containsPackageRoot ? top : undefined;
}

function checkRootFolders(entries: IEntry[]): IPackageLayoutFinding[] {
  const findings: IPackageLayoutFinding[] = [];
  // A root-level file named "Store Art" isn't the folder, so only folders (explicit or implied by a
  // deeper entry) count.
  const tops = new Set(entries.filter((e) => e.isDirectory || e.segments.length > 1).map((e) => e.segments[0]));

  for (const [expected, missingRule] of [
    [ContentRoot, PackageLayoutRule.contentRootMissing],
    [StoreArtRoot, PackageLayoutRule.storeArtRootMissing],
  ] as const) {
    if (tops.has(expected)) {
      continue;
    }

    const differentCase = [...tops].find((t) => t.toLowerCase() === expected.toLowerCase());

    findings.push(
      differentCase
        ? {
            rule: PackageLayoutRule.rootFolderCasing,
            message: `Rename the "${differentCase}/" folder to "${expected}/". Folder names at the root are case-sensitive.`,
          }
        : { rule: missingRule, message: `The "${expected}/" folder is missing from the root of the package.` }
    );
  }

  return findings;
}

/**
 * Mirrors ingestion's per-entry routing. packRootSegments is how many leading path segments
 * make up the pack root the entry belongs to, when it belongs to one.
 */
function classify(entry: IEntry, offerType: MarketplaceOfferType | undefined): Classification {
  const segs = entry.lowerSegments;
  const lowerPath = segs.join("/") + (entry.isDirectory ? "/" : "");

  if ((segs[0] === "store art" || segs[0] === "marketing art") && (segs.length > 1 || entry.isDirectory)) {
    return { kind: "recognized" };
  }

  if (segs[0] === "content") {
    if (segs.length === 1) {
      return { kind: "recognized" };
    }

    switch (segs[1]) {
      case "persona":
        return { kind: "recognized" };

      case "skin_pack":
        return { kind: "recognized", packRootSegments: 2 };

      case "world_template":
        if (segs[2] === "behavior_packs" || segs[2] === "resource_packs") {
          return classifyPackContainer(entry, 3);
        }
        return { kind: "recognized", packRootSegments: 2, isWorldRoot: true };

      case "behavior_packs":
        if (offerType !== undefined && offerType !== MarketplaceOfferType.addOn) {
          return { kind: "behaviorPacksNotAllowed" };
        }
        return classifyPackContainer(entry, 2);

      case "resource_packs":
      case "music_pack":
        return classifyPackContainer(entry, 2);
    }
  }

  if (
    (entry.isDirectory && lowerPath.endsWith("content/")) ||
    entry.path.includes("ValidationResults") ||
    lowerPath.includes("content/resource_packs/") ||
    lowerPath.includes("content/behavior_packs/")
  ) {
    return { kind: "recognized" };
  }

  if (segs[0] === "content" && ContainerAliases[segs[1]]) {
    return {
      kind: "alias",
      folder: `${entry.segments[0]}/${entry.segments[1]}`,
      canonical: `${ContentRoot}/${ContainerAliases[segs[1]]}`,
    };
  }

  if (RootAliases[segs[0]]) {
    return { kind: "alias", folder: entry.segments[0], canonical: RootAliases[segs[0]] };
  }

  return { kind: "orphan" };
}

/** A pack container (e.g. Content/resource_packs/) holds only pack folders. */
function classifyPackContainer(entry: IEntry, containerSegments: number): Classification {
  if (entry.segments.length === containerSegments) {
    return { kind: "recognized" };
  }

  if (entry.segments.length === containerSegments + 1 && !entry.isDirectory) {
    return { kind: "fileInContainer" };
  }

  return { kind: "recognized", packRootSegments: containerSegments + 1 };
}

function checkRouting(entries: IEntry[], offerType: MarketplaceOfferType | undefined): IPackageLayoutFinding[] {
  const findings: IPackageLayoutFinding[] = [];
  const files = entries.filter((e) => !e.isDirectory);

  const foldersWithFiles = getFoldersWithFiles(files);
  const orphans: string[] = [];
  const filesInContainers: string[] = [];
  const aliases = new Map<string, string>();
  const packs = new Map<string, IPackGroup>();
  let hasBehaviorPacks = false;
  const expectsWorld = offerType === undefined || WorldOfferTypes.has(offerType);

  const getPack = (entry: IEntry, segments: number, isWorldRoot: boolean) => {
    const key = entry.lowerSegments.slice(0, segments).join("/");
    let pack = packs.get(key);
    if (!pack) {
      pack = { root: entry.segments.slice(0, segments).join("/"), segments, isWorldRoot, files: [] };
      packs.set(key, pack);
    }
    return pack;
  };

  for (const entry of entries) {
    // Ingestion makes a world template from any entry under Content/world_template/ outside the
    // world's embedded pack folders, even a bare folder entry, and then requires the world's own
    // files. Embedded packs alone fail only an offer that expects a world ("World expected but
    // not found"), so they count as a world for those offers, or when no offer type was given.
    if (
      entry.lowerSegments.length >= 2 &&
      entry.lowerSegments[0] === "content" &&
      entry.lowerSegments[1] === "world_template" &&
      (expectsWorld || !EmbeddedPackFolders.includes(entry.lowerSegments[2]))
    ) {
      getPack(entry, 2, true);
    }

    const result = classify(entry, offerType);

    switch (result.kind) {
      case "orphan":
        if (!entry.isDirectory || !foldersWithFiles.has(entry.lowerSegments.join("/"))) {
          orphans.push(entry.path);
        }
        break;

      case "alias":
        aliases.set(result.folder, result.canonical);
        break;

      case "fileInContainer":
        filesInContainers.push(entry.path);
        break;

      case "behaviorPacksNotAllowed":
        hasBehaviorPacks = true;
        break;

      case "recognized":
        if (result.packRootSegments !== undefined && !entry.isDirectory) {
          getPack(entry, result.packRootSegments, !!result.isWorldRoot).files.push(entry);
        }
        break;
    }
  }

  for (const [folder, canonical] of aliases) {
    findings.push({
      rule: PackageLayoutRule.aliasFolderName,
      message: `Rename "${folder}/" to "${canonical}/". Marketplace doesn't recognize "${folder}/", so everything in it is ignored.`,
    });
  }

  if (orphans.length > 0) {
    findings.push({
      rule: PackageLayoutRule.orphanedFiles,
      message: `Package contains extraneous files or folders [${formatPathList(
        orphans
      )}]. Marketplace ignores anything outside the recognized folders.`,
    });
  }

  if (filesInContainers.length > 0) {
    findings.push({
      rule: PackageLayoutRule.fileInPackContainer,
      message: `These files must be inside a pack folder, not directly in the pack container: ${formatPathList(
        filesInContainers
      )}.`,
    });
  }

  if (hasBehaviorPacks) {
    findings.push({
      rule: PackageLayoutRule.behaviorPacksNotAllowed,
      message: `"${ContentRoot}/behavior_packs/" is only allowed in add-on offers. Move the behavior packs into the world template, or validate with the add-on offer type.`,
    });
  }

  const nestedArchives = files
    .filter((f) => f.lowerSegments[0] === "content" && NestedArchiveExtensions.has(extensionOf(leafOf(f))))
    .map((f) => f.path);
  if (nestedArchives.length > 0) {
    findings.push({
      rule: PackageLayoutRule.nestedArchive,
      message: `Marketplace doesn't unpack archives inside a package. Extract these instead: ${formatPathList(
        nestedArchives
      )}.`,
    });
  }

  for (const [key, pack] of packs) {
    if (pack.isWorldRoot && !expectsWorld) {
      // Ingestion rejects any world in an offer that doesn't expect one, so adding the world's
      // files wouldn't help. The world's embedded packs are in their own groups.
      findings.push({
        rule: PackageLayoutRule.misplacedPackFiles,
        message: `"${offerType}" offers can't include a world, but Marketplace counts any entry in "${pack.root}/" outside its pack folders, even a bare folder entry, as one. Move any packs out of "${pack.root}/" and remove it, or use an offer type that includes a world.`,
      });
      continue;
    }

    // Rule 120 already covers a music pack's manifest.
    const requiresManifest = !key.startsWith("content/music_pack/");
    findings.push(...checkPackRoot(pack, requiresManifest));
  }

  return findings;
}

/** Every folder (lowercase, no trailing slash) that has a file somewhere beneath it. */
function getFoldersWithFiles(files: IEntry[]) {
  const folders = new Set<string>();

  for (const file of files) {
    for (let i = 1; i < file.lowerSegments.length; i++) {
      folders.add(file.lowerSegments.slice(0, i).join("/"));
    }
  }

  return folders;
}

function extensionOf(leaf: string) {
  const dot = leaf.lastIndexOf(".");
  return dot < 0 ? "" : leaf.substring(dot + 1).toLowerCase();
}

/** Rules 110 and 113 for the files of one pack (or the world template). */
function checkPackRoot(pack: IPackGroup, requiresManifest: boolean): IPackageLayoutFinding[] {
  const findings: IPackageLayoutFinding[] = [];
  const { root, files, isWorldRoot, segments: rootSegments } = pack;
  const atRoot = (f: IEntry) => f.segments.length === rootSegments + 1;
  const leafIs = (f: IEntry, name: string) => f.lowerSegments[f.lowerSegments.length - 1] === name;

  const manifests = files.filter((f) => leafIs(f, "manifest.json"));
  const hasRootManifest = manifests.some(atRoot);
  const deepManifests = manifests.filter((f) => !atRoot(f));
  const doubleNested = deepManifests.filter((f) => {
    const relativeDir = f.lowerSegments.slice(rootSegments, -1).join("/");
    return PackRootPrefixesWithoutSlash.some((p) => relativeDir.startsWith(p));
  });

  if (doubleNested.length > 0) {
    findings.push({
      rule: PackageLayoutRule.misplacedPackFiles,
      message: `Package appears to have an invalid folder structure at manifest.json [${formatPathList(
        doubleNested.map((f) => f.path)
      )}], double directory names detected.`,
    });
  } else if (!hasRootManifest && deepManifests.length > 0) {
    findings.push({
      rule: PackageLayoutRule.misplacedPackFiles,
      message: `"${root}/" has no manifest.json at its root, but ${formatPathList(
        deepManifests.map((f) => f.path)
      )} is nested deeper. Move the pack's files up so manifest.json is directly in "${root}/".`,
    });
  } else if (!hasRootManifest && requiresManifest) {
    findings.push({
      rule: PackageLayoutRule.misplacedPackFiles,
      message: `"${root}/" has no manifest.json. Marketplace needs one directly in each pack folder.`,
    });
  }

  if (isWorldRoot) {
    const levelDats = files.filter((f) => leafIs(f, "level.dat"));
    // Ingestion requires both files in a world template.
    const missing = ["level.dat", "levelname.txt"].filter((name) => !files.some((f) => leafIs(f, name)));

    if (missing.length > 0) {
      findings.push({
        rule: PackageLayoutRule.misplacedPackFiles,
        message: `The world template "${root}/" is missing ${missing.join(" and ")}.`,
      });
    }

    if (levelDats.length > 1) {
      findings.push({
        rule: PackageLayoutRule.misplacedPackFiles,
        message: `A package can contain only one world template, but it has ${levelDats.length} level.dat files: ${formatPathList(
          levelDats.map((f) => f.path)
        )}.`,
      });
    } else if (levelDats.length === 1 && !atRoot(levelDats[0])) {
      findings.push({
        rule: PackageLayoutRule.misplacedPackFiles,
        message: `Move the world's files up so level.dat is directly in "${root}/" (found ${levelDats[0].path}).`,
      });
    }
  }

  const lookalikes = files.filter((f) => {
    const leaf = f.lowerSegments[f.lowerSegments.length - 1];
    return atRoot(f) && leaf.endsWith("manifest.json") && leaf !== "manifest.json";
  });
  if (lookalikes.length > 0) {
    findings.push({
      rule: PackageLayoutRule.manifestLookalike,
      message: `Rename or remove ${formatPathList(
        lookalikes.map((f) => f.path)
      )}. Marketplace may read a file whose name ends in "manifest.json" as the pack manifest.`,
    });
  }

  return findings;
}
