// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ContentWriter - Writes IGeneratedContent files to a Minecraft project's packs.
 *
 * Shared utility used by the web Content Wizard (ProjectAddButton and ProjectActions) and the
 * command bar's /add (the add tool command). Extracts the file-writing logic so it doesn't live in a
 * React component. The MCP createMinecraftContent tool writes with Node fs instead
 * (local/GeneratedContentFolderWriter); GeneratedContentMerge holds the merge rules both use.
 *
 * Key behavior:
 * - Writes behavior pack files (entities, blocks, items, loot tables, recipes, spawn rules)
 * - Writes resource pack files (entity resources, geometries, textures, render controllers)
 * - Deep-merges singleton JSON files (terrain_texture.json, item_texture.json, blocks.json,
 *   sound_definitions.json, music_definitions.json) so that multiple generation passes
 *   accumulate entries rather than overwriting previous content
 * - Skips regular files that already exist (prevents accidental overwrites)
 * - Adds display names to texts/en_US.lang (keys it doesn't have yet) and en_US to texts/languages.json
 * - Writes the scripts that register generated blocks' custom components, and wires them into the behavior
 *   pack's script module and entry (see GeneratedContentMerge.wireGeneratedScripts). A script that already
 *   exists with other content isn't imported.
 * - Makes sure the behavior pack has a data module, the resource pack a resources module, and the behavior pack
 *   depends on the resource pack, so the game loads the generated content
 * - Adds what the creator still has to do to content.summary.warnings, and a manifest it couldn't save to
 *   content.summary.errors: the content is saved first, so it's on disk, but the packs aren't linked. Callers
 *   check summary.errors after writing, as well as before.
 *
 * @see ContentGenerator.ts for generating IGeneratedContent
 * @see ProjectAddButton.tsx for web UI integration
 * @see app/toolcommands/commands/AddCommand.ts for the /add command
 */

import type IFile from "../storage/IFile";
import type IFolder from "../storage/IFolder";
import { FolderErrorStatus } from "../storage/IFolder";
import type { IGeneratedContent, IGeneratedFile } from "./ContentGenerator";
import type Project from "../app/Project";
import StorageUtilities from "../storage/StorageUtilities";
import Log from "../core/Log";
import BehaviorManifestDefinition from "./BehaviorManifestDefinition";
import ResourceManifestDefinition from "./ResourceManifestDefinition";
import { parseJsonWithComments, stringifyJsonWithComments } from "../core/JsonUtilities";
import {
  addMissingJson,
  ensureManifestDependency,
  ensureManifestModule,
  geometryConflicts,
  geometryIdentifiers,
  missingGeometry,
  getScriptEntryPath,
  isGeneratedScript,
  mergeLangText,
  mergeLanguagesText,
  wireGeneratedScripts,
} from "./GeneratedContentMerge";

/**
 * Extract the filename from a relative path like "entities/orc.json" → "orc.json".
 */
function getFilename(filePath: string): string {
  const parts = filePath.split("/");
  return parts[parts.length - 1];
}

/** Where a generated model goes in the resource pack: models/<its folder, or entity>/<its file name>. */
function geometryPath(filePath: string): string {
  const parts = filePath.split("/");
  return `models/${parts.length >= 2 ? parts[parts.length - 2] : "entity"}/${getFilename(filePath)}`;
}

/** A file that already existed and was changed, with the text it held. */
interface IExistingEdit {
  file: IFile;
  original: string;
}

/**
 * Serialize a generated file's content to a string or Uint8Array suitable for writing.
 */
function serializeContent(generatedFile: IGeneratedFile): string | Uint8Array {
  if (generatedFile.content instanceof Uint8Array) {
    return generatedFile.content;
  }
  if (typeof generatedFile.content === "string") {
    return generatedFile.content;
  }
  return JSON.stringify(generatedFile.content, null, 2);
}

/**
 * Writes files that don't exist yet; one that exists is left as it is, and listed in `kept` when it isn't what
 * would have been generated.
 */
async function writeFilesToSubfolder(
  packFolder: IFolder,
  subfolderName: string,
  files: IGeneratedFile[],
  kept: string[]
): Promise<void> {
  if (files.length === 0) return;
  const subfolder = packFolder.ensureFolder(subfolderName);
  for (const file of files) {
    const fileName = getFilename(file.path);
    const content = serializeContent(file);
    if (
      !StorageUtilities.writeFileIfNew(subfolder, fileName, content) &&
      !(await hasContent(subfolder, fileName, content))
    ) {
      kept.push(`${subfolderName}/${fileName}`);
    }
  }
}

/** True when `folder` has a file `fileName` holding exactly `content`. */
async function hasContent(folder: IFolder, fileName: string, content: string | Uint8Array): Promise<boolean> {
  if (!folder.fileExists(fileName)) {
    return false;
  }
  const file = folder.ensureFile(fileName);
  if (!file.isContentLoaded) {
    await file.loadContent();
  }
  const existing = file.content;
  if (typeof content === "string") {
    return existing === content;
  }
  return (
    existing instanceof Uint8Array && existing.length === content.length && existing.every((b, i) => b === content[i])
  );
}

/**
 * Write a singleton JSON file (terrain_texture.json, item_texture.json, blocks.json, etc.), adding only the entries
 * an existing file doesn't have, into its parsed text, so its values and comments are kept and an unchanged file
 * isn't rewritten. Returns a warning when the existing file isn't a JSON object, which is left as it is.
 */
async function writeSingletonJsonMerging(
  edits: IExistingEdit[],
  errors: string[],
  folder: IFolder,
  fileName: string,
  newContent: object
): Promise<string | undefined> {
  const read = await readExistingText(folder, fileName);
  if (read.unreadable) {
    errors.push(`${read.unreadable} Its new entries weren't added, and it was left as it is.`);
    return undefined;
  }
  const file = folder.ensureFile(fileName);

  if (read.text !== undefined) {
    let existing: any = undefined;
    try {
      existing = parseJsonWithComments(read.text);
    } catch {
      existing = undefined;
    }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      return `${file.storageRelativePath} isn't a JSON object, so its new entries weren't added. Fix it and try again.`;
    }

    if (addMissingJson(existing, newContent)) {
      edits.push({ file, original: read.text });
      file.setContent(stringifyJsonWithComments(existing));
      StorageUtilities.invalidateParsedContent(file);
    }
    return undefined;
  }

  file.setContent(JSON.stringify(newContent, null, 2));
  StorageUtilities.invalidateParsedContent(file);
  return undefined;
}

/**
 * Why `relativePath` can't be used: `existing`, already there, differs only in case from `expected`, the part of
 * the path at that level.
 */
function caseAliasProblem(relativePath: string, existing: string, expected: string): string {
  return (
    `${relativePath} can't be written: ${existing} is already there, and its name differs from ${expected} only ` +
    `in case, so Creator Tools can't tell whether they're the same. Rename ${existing} to ${expected}.`
  );
}

/**
 * Looks `name` up in a folder's listing by its canonical key. When it isn't there but an entry whose name differs
 * only in case is, that entry's name is returned as `alias`: on a case-insensitive disk (Windows, default macOS)
 * the two are the same file, and on a case-sensitive one they aren't, so the listing can't say which. Names aren't
 * folded, so distinct paths on Linux or in a zip stay distinct.
 */
function lookUp<T>(entries: { [name: string]: T | undefined }, name: string): { entry?: T; alias?: string } {
  const key = StorageUtilities.canonicalizeName(name);
  const entry = entries[key];
  if (entry) {
    return { entry };
  }
  const lower = key.toLowerCase();
  return { alias: Object.keys(entries).find((other) => entries[other] && other.toLowerCase() === lower) };
}

/**
 * Where a path under `folder` would meet an existing entry whose name differs only in case, as the existing
 * pack-relative path, or undefined. Folders that aren't there end the check; nothing is created.
 */
async function caseAliasOf(
  folder: IFolder,
  relativePath: string
): Promise<{ existing: string; expected: string } | undefined> {
  const parts = relativePath.split("/").filter((part) => part.length > 0);
  let current: IFolder = folder;
  for (const [index, part] of parts.entries()) {
    try {
      if (!current.isLoaded) {
        await current.load();
      }
    } catch {
      return undefined;
    }
    const last = index === parts.length - 1;
    const found = last ? lookUp(current.files, part) : lookUp(current.folders, part);
    if (found.alias) {
      return {
        existing: [...parts.slice(0, index), found.alias].join("/"),
        expected: parts.slice(0, index + 1).join("/"),
      };
    }
    if (last || !found.entry) {
      return undefined;
    }
    current = found.entry as IFolder;
  }
  return undefined;
}

/**
 * The text of a file under `folder`: `{ text }` when it was read, `{}` when it's confirmed not there (its folder's
 * listing doesn't have it), or `{ unreadable }` with why, when it's listed but its text couldn't be had. Some
 * storage, such as HTTP, gives no content for a failed read instead of an error, so a file that can't be read is
 * never taken for a missing one and replaced.
 */
async function readExistingText(
  folder: IFolder,
  relativePath: string
): Promise<{ text?: string; unreadable?: string }> {
  const parts = relativePath.split("/").filter((part) => part.length > 0);
  if (parts.includes("..") || parts.length === 0) {
    return { unreadable: `${relativePath} isn't a path inside the pack.` };
  }

  try {
    let current: IFolder = folder;
    for (const [index, part] of parts.entries()) {
      if (!current.isLoaded) {
        await current.load();
      }
      if (current.loadFailed || current.errorStatus === FolderErrorStatus.unreadable) {
        return { unreadable: `${relativePath} couldn't be checked, because its folder couldn't be listed.` };
      }
      if (index === parts.length - 1) {
        break;
      }
      // Listings are keyed by canonical names, as the storage writes them.
      const next: { entry?: IFolder; alias?: string } = lookUp(current.folders, part);
      if (next.alias) {
        return {
          unreadable: caseAliasProblem(
            relativePath,
            [...parts.slice(0, index), next.alias].join("/"),
            parts.slice(0, index + 1).join("/")
          ),
        };
      }
      if (!next.entry) {
        return {};
      }
      current = next.entry;
    }

    const found = lookUp(current.files, parts[parts.length - 1]);
    if (found.alias) {
      return {
        unreadable: caseAliasProblem(relativePath, [...parts.slice(0, -1), found.alias].join("/"), relativePath),
      };
    }
    const file = found.entry;
    if (!file) {
      return {};
    }
    if (!file.isContentLoaded) {
      await file.loadContent();
    } else if (typeof file.content !== "string" && !file.needsSave) {
      // An earlier read gave nothing (a failed HTTP read keeps no content), so it's tried again.
      await file.loadContent(true);
    }
    return !file.loadFailed && typeof file.content === "string"
      ? { text: file.content }
      : { unreadable: `${relativePath} couldn't be read.` };
  } catch (error) {
    return { unreadable: `${relativePath} couldn't be read (${errorText(error)}).` };
  }
}

/**
 * The geometry identifiers the models in the pack's models/ folder define, with the pack-relative path of a file
 * that defines each. Files that aren't JSON are skipped; a folder that couldn't be listed is a problem, because a
 * model in it could be missed.
 */
async function modelIdentifiers(packFolder: IFolder): Promise<{ owners: Map<string, string>; problem?: string }> {
  const owners = new Map<string, string>();
  let problem: string | undefined;
  const unreadable = (target: string) =>
    `${target} couldn't be read, so Creator Tools can't tell whether a model in it uses a generated model's ` +
    "identifier. Nothing was written; fix it and run again.";
  const walk = async (folder: IFolder, relativePath: string) => {
    try {
      if (!folder.isLoaded) {
        await folder.load();
      }
    } catch {
      problem = unreadable(relativePath);
      return;
    }
    if (folder.loadFailed || folder.errorStatus === FolderErrorStatus.unreadable) {
      problem = unreadable(relativePath);
      return;
    }
    for (const [name, file] of Object.entries(folder.files)) {
      if (!file || !name.toLowerCase().endsWith(".json")) {
        continue;
      }
      let threw = false;
      try {
        if (!file.isContentLoaded) {
          await file.loadContent();
        }
      } catch {
        threw = true;
      }
      // A listed model whose text can't be had (some storage gives no content instead of an error) isn't skipped.
      if (threw || file.loadFailed || file.content === null || file.content === undefined) {
        problem = unreadable(`${relativePath}/${name}`);
        return;
      }
      let model: unknown = undefined;
      try {
        model = typeof file.content === "string" ? parseJsonWithComments(file.content) : undefined;
      } catch {
        continue;
      }
      for (const identifier of geometryIdentifiers(model)) {
        if (!owners.has(identifier)) {
          owners.set(identifier, `${relativePath}/${name}`);
        }
      }
    }
    for (const [name, child] of Object.entries(folder.folders)) {
      if (child && !problem) {
        await walk(child, `${relativePath}/${name}`);
      }
    }
  };

  try {
    if (!packFolder.isLoaded) {
      await packFolder.load();
    }
  } catch {
    return { owners, problem: unreadable(packFolder.name) };
  }
  // A folder named Models, say, is the same folder as models on a case-insensitive disk, so it's scanned too.
  for (const [name, models] of Object.entries(packFolder.folders)) {
    if (models && name.toLowerCase() === "models" && !problem) {
      await walk(models, name);
    }
  }
  return { owners, problem };
}

/** Adds display names to texts/en_US.lang and en_US to texts/languages.json, keeping what's there. */
async function writeLanguageFiles(
  edits: IExistingEdit[],
  rpFolder: IFolder,
  content: IGeneratedContent
): Promise<string[]> {
  const setText = async (packPath: string, existing: string | undefined, text: string) => {
    const file = await rpFolder.ensureFileFromRelativePath("/" + packPath);
    if (existing !== undefined) {
      edits.push({ file, original: existing });
    }
    file.setContent(text);
  };

  // A file that's there but can't be read is left as it is, and reported.
  const read = async (packPath: string) => {
    const result = await readExistingText(rpFolder, packPath);
    if (result.unreadable) {
      content.summary.errors.push(`${result.unreadable} The new names weren't added to it, and it was left as it is.`);
    }
    return result;
  };

  if (content.langFile) {
    const existing = await read(content.langFile.path);
    const merged = existing.unreadable ? undefined : mergeLangText(existing.text, content.langFile.content as string);
    if (merged !== undefined) {
      await setText(content.langFile.path, existing.text, merged);
    }
  }

  if (content.languagesFile) {
    const existing = await read(content.languagesFile.path);
    if (existing.unreadable) {
      return [];
    }
    const merged = mergeLanguagesText(
      existing.text,
      content.languagesFile.content as string[],
      content.languagesFile.path
    );
    if (merged.text !== undefined) {
      await setText(content.languagesFile.path, existing.text, merged.text);
    }
    return merged.warning ? [merged.warning] : [];
  }

  return [];
}

/**
 * Makes the packs load the generated content: a data module in the behavior pack, a resources module in the
 * resource pack, and the behavior pack's dependency on the resource pack. Then writes the generated scripts and
 * wires them into the script module and entry. Returns what the creator still has to do; a manifest that couldn't
 * be saved is added to content.summary.errors.
 */
async function linkPacksAndScripts(
  bpFolder: IFolder,
  rpFolder: IFolder,
  content: IGeneratedContent,
  saveErrors: string[]
): Promise<string[]> {
  const warnings: string[] = [];
  const bpManifest = await BehaviorManifestDefinition.ensureOnFile(bpFolder.ensureFile("manifest.json"));
  const rpManifest = await ResourceManifestDefinition.ensureOnFile(rpFolder.ensureFile("manifest.json"));
  await bpManifest?.load(true);
  await rpManifest?.load(true);

  if (!bpManifest?.definition || !rpManifest?.definition) {
    content.summary.errors.push(
      "The behavior or resource pack's manifest.json couldn't be read, so the packs weren't linked" +
        (content.scripts?.length ? " and the generated scripts weren't added to the script entry." : ".") +
        " Fix it, then run the same command again."
    );
    return warnings;
  }

  // The manifests as they are on disk, to put back if one can't be saved.
  const bpText = bpManifest.file?.content;
  const rpText = rpManifest.file?.content;

  ensureManifestModule(bpManifest.definition, "data");
  ensureManifestModule(rpManifest.definition, "resources");
  if (!ensureManifestDependency(bpManifest.definition, rpManifest.definition.header ?? {})) {
    warnings.push(
      "The resource pack's manifest has no UUID and version to depend on, so the behavior pack wasn't linked to it."
    );
  }

  // Scripts and the entry are saved before the manifests that name them; one that fails to save isn't wired.
  // `original` is the file's saved text when it already exists.
  const saveText = async (packPath: string, text: string, original?: string): Promise<boolean> => {
    let file: IFile | undefined;
    try {
      file = await bpFolder.ensureFileFromRelativePath("/" + packPath);
    } catch (error) {
      saveErrors.push(`Couldn't save ${packPath}: ${errorText(error)}`);
      return false;
    }
    if (original !== undefined) {
      const problem = await replaceFileText(file, original, text);
      if (problem) {
        saveErrors.push(`${packPath} ${problem.message}`);
      }
      return !problem;
    }
    try {
      file.setContent(text);
      await file.saveContent();
      await file.loadContent(true);
      if (file.content !== text) {
        throw new Error("what was saved doesn't match");
      }
      return true;
    } catch (error) {
      // Remove what a failed save may have left, and drop the unsaved text, so a later run starts from the disk.
      await file.deleteThisFile().catch(() => false);
      file.unload();
      saveErrors.push(`Couldn't save ${packPath}: ${errorText(error)}`);
      return false;
    }
  };

  const scripts: string[] = [];
  for (const script of content.scripts ?? []) {
    const existing = await readExistingText(bpFolder, script.path);
    if (existing.unreadable) {
      content.summary.errors.push(`${existing.unreadable} It was left as it is, and wasn't imported.`);
    } else if (existing.text === undefined) {
      // Only a file confirmed not to be there is created (and removed again if its save fails).
      if (await saveText(script.path, script.content as string)) {
        scripts.push(script.path);
      }
    } else if (isGeneratedScript(existing.text, script.content as string)) {
      scripts.push(script.path);
    } else {
      warnings.push(
        `${script.path} already exists and isn't the script Creator Tools generates, so it wasn't imported. ` +
          `Blocks that need it won't respond until it registers their custom component.`
      );
    }
  }

  const entryPath = getScriptEntryPath(bpManifest.definition);
  const moduleCount = bpManifest.definition.modules?.length ?? 0;
  const dependencyCount = bpManifest.definition.dependencies?.length ?? 0;
  // The entry is read only when there are scripts to import from it.
  const entry = entryPath && scripts.length > 0 ? await readExistingText(bpFolder, entryPath) : {};
  if (entry.unreadable) {
    content.summary.errors.push(`${entry.unreadable} The generated scripts weren't imported from it.`);
  }
  const entryText = entry.text;
  // An entry that can't be read isn't wired, so the manifest isn't changed for it.
  const wiring = wireGeneratedScripts(bpManifest.definition, entry.unreadable ? [] : scripts, entryText);
  warnings.push(...wiring.warnings);

  if (
    wiring.entryPath &&
    wiring.entryText !== undefined &&
    !(await saveText(wiring.entryPath, wiring.entryText, wiring.entryPath === entryPath ? entryText : undefined))
  ) {
    // Without the entry, a script module would name a file that isn't there, so take back what wiring added.
    bpManifest.definition.modules?.splice(moduleCount);
    bpManifest.definition.dependencies?.splice(dependencyCount);
  }

  // The resource pack is saved before the behavior pack that depends on it. When one can't be saved, it and any
  // not saved yet are put back as they were, so a later save of the project doesn't write half a link.
  const manifests = [
    { manifest: rpManifest, text: rpText, pack: "resource" },
    { manifest: bpManifest, text: bpText, pack: "behavior" },
  ];
  for (const [index, { manifest, text, pack }] of manifests.entries()) {
    const file = manifest.file;
    if (!file || typeof text !== "string") {
      content.summary.errors.push(
        `The ${pack} pack's manifest.json couldn't be read, so the packs weren't linked. Fix it, then run the same command again.`
      );
      return warnings;
    }
    if (!manifest.persist()) {
      continue;
    }
    const problem = await replaceFileText(file, text, file.content as string);
    if (problem) {
      for (const unsaved of manifests.slice(index)) {
        restoreManifest(unsaved.manifest, unsaved.text);
      }
      content.summary.errors.push(`The ${pack} pack's manifest.json ${problem.message} The packs weren't linked.`);
      return warnings;
    }
  }
  return warnings;
}

/**
 * Saves `text` over `file`, whose saved content is `original`, and reads it back to check it. If that fails, the
 * original is saved and checked instead. If even that fails, the file keeps `original` in the open project, marked
 * unsaved, so saving the project again puts it back. Returns undefined when `text` was saved.
 */
async function replaceFileText(
  file: IFile,
  original: string,
  text: string
): Promise<{ message: string; restored: boolean } | undefined> {
  const savedAs = async (expected: string) => {
    file.setContent(expected);
    await file.saveContent();
    await file.loadContent(true);
    return file.content === expected;
  };

  let failure: unknown;
  try {
    if (await savedAs(text)) {
      return undefined;
    }
    failure = new Error("what was saved doesn't match");
  } catch (error) {
    failure = error;
  }

  try {
    if (await savedAs(original)) {
      return {
        message: `couldn't be saved (${errorText(failure)}), so it was left as it was. Run the same command again.`,
        restored: true,
      };
    }
  } catch {
    // Reported below.
  }
  file.setContent(original);
  file.modified = new Date();
  return {
    message:
      `couldn't be saved (${errorText(failure)}) or put back as it was. The open project still has its ` +
      `previous content: saving the project puts it back, along with the new files generated so far, and ` +
      `running the same command again finishes adding the content.`,
    restored: false,
  };
}

/**
 * Puts a manifest's parsed definition back to `text`, its content before it was changed. Its file is already
 * right: a manifest not saved yet was never persisted, and replaceFileText settled the one that failed.
 */
function restoreManifest(
  manifest: BehaviorManifestDefinition | ResourceManifestDefinition,
  text: string | Uint8Array | null | undefined
) {
  if (typeof text === "string") {
    manifest.definition = parseJsonWithComments(text) as any;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ContentWriter {
  /**
   * Write all generated content files to a project's behavior pack and resource pack folders.
   *
   * @param project The project to write content into.
   * @param content The generated content from ContentGenerator.generate().
   * @returns False when nothing was written because of a problem added to `content.summary.errors`.
   */
  static async writeGeneratedContent(project: Project, content: IGeneratedContent): Promise<boolean> {
    // A new model must not reuse an identifier another model in the pack defines. This is checked before the
    // default packs are ensured, which can create them. (A model whose file is already there is kept.)
    const existingRp = await project.getDefaultResourcePackFolder();
    if (existingRp) {
      const newModels: { path: string; content: unknown }[] = [];
      let readProblem: string | undefined;
      for (const file of content.geometries) {
        const existing = await readExistingText(existingRp, geometryPath(file.path));
        if (existing.unreadable) {
          readProblem = `${existing.unreadable} Nothing was written; fix it and run again.`;
          break;
        }
        if (existing.text === undefined) {
          newModels.push({ path: geometryPath(file.path), content: file.content });
        }
      }
      if (readProblem || newModels.length > 0) {
        const models = readProblem
          ? { owners: new Map<string, string>(), problem: readProblem }
          : await modelIdentifiers(existingRp);
        const problems = models.problem ? [models.problem] : geometryConflicts(models.owners, newModels);
        if (problems.length > 0) {
          content.summary.errors.push(...problems);
          return false;
        }
      }
    }

    // Every file is written by its generated name. A folder or file already there whose name differs only in case
    // would be the same one on a case-insensitive disk, but the listings wouldn't show it, so it would be taken
    // for missing and replaced. That stops the run before anything is written, or a pack is created.
    const aliasProblems = new Set<string>();
    const checkAliases = async (folder: IFolder | null, paths: string[]) => {
      for (const target of folder ? paths : []) {
        const alias = await caseAliasOf(folder!, target);
        if (alias) {
          aliasProblems.add(caseAliasProblem(target, alias.existing, alias.expected) + " Nothing was written.");
        }
      }
    };
    const inFolder = (folder: string, files: IGeneratedFile[]) => files.map((f) => `${folder}/${getFilename(f.path)}`);
    const existingBp = await project.getDefaultBehaviorPackFolder();
    // The script entry the generated scripts would be imported from, as the behavior pack's manifest names it.
    let entryPath: string | undefined;
    if (existingBp && (content.scripts?.length ?? 0) > 0) {
      const manifest = await readExistingText(existingBp, "manifest.json");
      let definition: unknown = undefined;
      try {
        definition = manifest.text !== undefined ? parseJsonWithComments(manifest.text) : undefined;
      } catch {
        definition = undefined;
      }
      entryPath = getScriptEntryPath(definition);
    }
    await checkAliases(existingBp, [
      "manifest.json",
      ...(entryPath ? [entryPath] : []),
      ...inFolder("entities", content.entityBehaviors),
      ...inFolder("blocks", content.blockBehaviors),
      ...inFolder("items", content.itemBehaviors),
      ...inFolder("loot_tables", content.lootTables),
      ...inFolder("recipes", content.recipes),
      ...inFolder("spawn_rules", content.spawnRules),
      ...(content.scripts ?? []).map((script) => script.path),
    ]);
    await checkAliases(existingRp, [
      "manifest.json",
      ...inFolder("entity", content.entityResources),
      ...inFolder("render_controllers", content.renderControllers),
      ...content.geometries.map((file) => geometryPath(file.path)),
      ...content.textures.map((file) => {
        const parts = file.path.split("/");
        return `textures/${parts.length >= 2 ? parts[parts.length - 2] : "entity"}/${getFilename(file.path)}`;
      }),
      ...(content.terrainTextures ? ["textures/terrain_texture.json"] : []),
      ...(content.itemTextures ? ["textures/item_texture.json"] : []),
      ...[content.blocksCatalog, content.soundDefinitions, content.musicDefinitions]
        .filter((file): file is IGeneratedFile => !!file)
        .map((file) => getFilename(file.path)),
      ...content.sounds.map((file) => file.path),
      ...[content.langFile, content.languagesFile].filter((file): file is IGeneratedFile => !!file).map((f) => f.path),
    ]);
    if (aliasProblems.size > 0) {
      content.summary.errors.push(...aliasProblems);
      return false;
    }

    const bpFolder = await project.ensureDefaultBehaviorPackFolder();
    const rpFolder = await project.ensureDefaultResourcePackFolder();

    const note = (warning: string | undefined) => {
      if (warning) {
        content.summary.warnings.push(warning);
      }
    };
    const kept: string[] = [];
    // Files that already existed and were changed, with what they held; see the save below.
    const edits: IExistingEdit[] = [];

    // === Behavior Pack ===
    if (bpFolder) {
      await writeFilesToSubfolder(bpFolder, "entities", content.entityBehaviors, kept);
      await writeFilesToSubfolder(bpFolder, "blocks", content.blockBehaviors, kept);
      await writeFilesToSubfolder(bpFolder, "items", content.itemBehaviors, kept);
      await writeFilesToSubfolder(bpFolder, "loot_tables", content.lootTables, kept);
      await writeFilesToSubfolder(bpFolder, "recipes", content.recipes, kept);
      await writeFilesToSubfolder(bpFolder, "spawn_rules", content.spawnRules, kept);
    }

    // === Resource Pack ===
    if (rpFolder) {
      await writeFilesToSubfolder(rpFolder, "entity", content.entityResources, kept);

      // Render controllers
      await writeFilesToSubfolder(rpFolder, "render_controllers", content.renderControllers, kept);

      // Geometries — determine subfolder from path (e.g., "models/blocks/slab.geo.json" → "blocks"). An existing
      // model is kept, with a warning when it lacks a geometry or bone the generated content uses.
      for (const geometryFile of content.geometries) {
        const relativePath = geometryPath(geometryFile.path);
        const subfolderName = relativePath.split("/")[1];
        const existing = await readExistingText(rpFolder, relativePath);
        if (existing.unreadable) {
          content.summary.errors.push(`${existing.unreadable} It was left as it is.`);
          continue;
        }
        const existingText = existing.text;
        if (existingText === undefined) {
          const subFolder = rpFolder.ensureFolder("models").ensureFolder(subfolderName);
          StorageUtilities.writeFileIfNew(subFolder, getFilename(geometryFile.path), serializeContent(geometryFile));
          continue;
        }

        let existingGeo: unknown = undefined;
        try {
          existingGeo = parseJsonWithComments(existingText);
        } catch {
          existingGeo = undefined;
        }
        const missing = missingGeometry(existingGeo, geometryFile.content);
        if (missing.length > 0) {
          note(
            `${relativePath} already exists without ${missing.join(", ")}, so content that uses it won't look right. ` +
              `Rename or remove the file and run again.`
          );
        }
      }

      // Textures — determine subfolder from path and handle binary content
      for (const textureFile of content.textures) {
        const pathParts = textureFile.path.split("/");
        const subfolderName = pathParts.length >= 2 ? pathParts[pathParts.length - 2] : "entity";

        const texturesFolder = rpFolder.ensureFolder("textures");
        const subFolder = texturesFolder.ensureFolder(subfolderName);
        const fileName = getFilename(textureFile.path);

        if (subFolder.fileExists(fileName)) {
          if (
            textureFile.content instanceof Uint8Array &&
            !(await hasContent(subFolder, fileName, textureFile.content))
          ) {
            kept.push(`textures/${subfolderName}/${fileName}`);
          }
          continue;
        }

        const file = subFolder.ensureFile(fileName);
        if (textureFile.content instanceof Uint8Array) {
          file.setContent(textureFile.content);
        } else if (Array.isArray(textureFile.content)) {
          file.setContent(new Uint8Array(textureFile.content as number[]));
        } else if (typeof textureFile.content === "string") {
          file.setContent(textureFile.content);
        } else {
          Log.debug(`WARNING: Texture content is object, will serialize as JSON`);
          file.setContent(JSON.stringify(textureFile.content, null, 2));
        }
      }

      // terrain_texture.json — block texture atlas (merge with existing)
      if (content.terrainTextures) {
        const texturesFolder = rpFolder.ensureFolder("textures");
        note(
          await writeSingletonJsonMerging(
            edits,
            content.summary.errors,
            texturesFolder,
            "terrain_texture.json",
            content.terrainTextures.content as object
          )
        );
      }

      // item_texture.json — item texture atlas (merge with existing)
      if (content.itemTextures) {
        const texturesFolder = rpFolder.ensureFolder("textures");
        note(
          await writeSingletonJsonMerging(
            edits,
            content.summary.errors,
            texturesFolder,
            "item_texture.json",
            content.itemTextures.content as object
          )
        );
      }

      // blocks.json — block resource catalog (merge with existing)
      if (content.blocksCatalog) {
        note(
          await writeSingletonJsonMerging(
            edits,
            content.summary.errors,
            rpFolder,
            getFilename(content.blocksCatalog.path),
            content.blocksCatalog.content as object
          )
        );
      }

      // sound_definitions.json (merge with existing)
      if (content.soundDefinitions) {
        note(
          await writeSingletonJsonMerging(
            edits,
            content.summary.errors,
            rpFolder,
            getFilename(content.soundDefinitions.path),
            content.soundDefinitions.content as object
          )
        );
      }

      // music_definitions.json (merge with existing)
      if (content.musicDefinitions) {
        note(
          await writeSingletonJsonMerging(
            edits,
            content.summary.errors,
            rpFolder,
            getFilename(content.musicDefinitions.path),
            content.musicDefinitions.content as object
          )
        );
      }

      // Additional sounds (singleton files that should be merged)
      for (const soundFile of content.sounds) {
        const pathParts = soundFile.path.split("/");
        const targetFolder = pathParts.length >= 2 ? rpFolder.ensureFolder(pathParts.slice(0, -1).join("/")) : rpFolder;
        note(
          await writeSingletonJsonMerging(
            edits,
            content.summary.errors,
            targetFolder,
            getFilename(soundFile.path),
            soundFile.content as object
          )
        );
      }

      content.summary.warnings.push(...(await writeLanguageFiles(edits, rpFolder, content)));
    }

    // Files that already existed are saved one at a time, so one whose save fails is put back (see
    // replaceFileText). Then the rest of the content is saved, before the packs are linked, so a manifest never
    // names a file that isn't saved.
    const errorCount = content.summary.errors.length;
    for (const edit of edits) {
      const problem = await replaceFileText(edit.file, edit.original, edit.file.content as string);
      if (problem) {
        content.summary.errors.push(`${edit.file.storageRelativePath} ${problem.message}`);
      }
    }
    if (content.summary.errors.length > errorCount) {
      return true;
    }
    // A save that throws (a new file that can't be written, say) is reported, and nothing is linked to it.
    const saveProject = async () => {
      try {
        await project.save();
        return true;
      } catch (error) {
        content.summary.errors.push(`The project couldn't be saved: ${errorText(error)}`);
        return false;
      }
    };
    if (!(await saveProject())) {
      return true;
    }

    // A script or entry that couldn't be saved isn't wired, but the files that were saved are still published in
    // the final save, so its error is added after that.
    const saveErrors: string[] = [];
    if (bpFolder && rpFolder) {
      content.summary.warnings.push(...(await linkPacksAndScripts(bpFolder, rpFolder, content, saveErrors)));
    }

    if (kept.length > 0) {
      note(
        `${kept.length} generated file${kept.length === 1 ? "" : "s"} already existed and ` +
          `${kept.length === 1 ? "was" : "were"} left as ${kept.length === 1 ? "it is" : "they are"}: ` +
          `${kept.slice(0, 5).join(", ")}${kept.length > 5 ? `, and ${kept.length - 5} more` : ""}. ` +
          `To regenerate one, remove it and run again.`
      );
    }

    if (content.summary.errors.length === errorCount) {
      await saveProject();
    }
    content.summary.errors.push(...saveErrors);
    return true;
  }
}
