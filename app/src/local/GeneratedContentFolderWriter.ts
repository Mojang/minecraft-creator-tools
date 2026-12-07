// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * GeneratedContentFolderWriter - writes ContentGenerator output into a project folder on disk, for the MCP
 * createMinecraftContent tool. (ContentWriter does the same through project storage, for the command bar's /add
 * and the web content wizard; GeneratedContentMerge holds the merge rules both share.)
 *
 * Packs: it reuses the project's first behavior pack, and the resource pack that behavior pack depends on (or the
 * first one), so repeated calls add to the same packs; a pack the caller named (options.namedPack) is used for its
 * type instead. A new project gets behavior_packs/<namespace> and resource_packs/<namespace>. A pack is typed by its
 * manifest's modules, and one in the other type's packs folder isn't used (nor written into when the namespace
 * names it); a pack whose manifest is a link is left out, as the project scan skips links. The caller's
 * options.packProblem can refuse a pack folder content would go into (a linked or legacy-only manifest, say).
 *
 * What it changes in files that already exist:
 * - manifest.json: the existing manifest is the base, comments included. It gains only the module types it lacks,
 *   dependencies it lacks (matched by UUID or module name), the behavior pack's dependency on the resource pack's
 *   actual UUID and version, metadata.generated_with, and the script module generated blocks need. The header and
 *   everything else are left alone, and a manifest that doesn't change isn't rewritten.
 * - A pack whose manifest can't be read (not a JSON object with a header, or a link, which isn't followed) stops
 *   the call before anything is written when content would go into it: the behavior pack, the resource pack it
 *   would use (including a folder whose name differs only in case), or a resource pack the behavior pack may
 *   depend on. Another such pack is left out with a warning. A manifest that has to change but is read-only or
 *   hard-linked to another file also stops the call before anything is written.
 * - A new model whose identifier another model in the resource pack already defines stops the call too.
 * - Pack-wide catalogs (terrain_texture.json, item_texture.json, blocks.json, sound files) gain the entries they
 *   don't have; what's already there wins, so a rerun doesn't replace a creator's atlas entries or settings.
 * - A model file that's already there is kept, with a warning when it lacks a geometry or bone the content uses.
 * - texts/en_US.lang gains the keys it doesn't have; texts/languages.json gains en_US.
 * - The script entry gains imports only when Creator Tools created it (see wireGeneratedScripts).
 * Any other file that already exists is left as it is, and the result says which. A generated script that's
 * already there is imported only when it's exactly the script Creator Tools generates (see isGeneratedScript).
 *
 * Paths: every read and write is checked first by `checkPath` (the MCP server passes its symlink and traversal
 * rules). The project, pack folders, and manifests are checked before anything is changed, and a refusal there
 * stops the call; any other refused file, or a catalog that isn't a JSON object, is left out and listed in
 * notWritten.
 *
 * Writes: new files are created exclusively. Existing ones are written in place after a copy is saved beside
 * them, and put back from it if that fails (see `write`). Manifests are written last, the resource pack's first:
 * a script module is only added when its entry was written, and the behavior pack's manifest isn't changed when
 * the resource pack's couldn't be written, so a manifest never names a file or pack that failed to write. A
 * manifest that fails, or a file that couldn't be put back, sets the result's `error`; the files written before
 * it stay, and filesWritten lists them.
 */

import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { IGeneratedContent, IGeneratedFile } from "../minecraft/ContentGenerator";
import {
  addMissingJson,
  geometryConflicts,
  geometryIdentifiers,
  ensureManifestDependency,
  getScriptEntryPath,
  isGeneratedScript,
  manifestVersionFor,
  missingGeometry,
  sameUuid,
  mergeLangText,
  mergeLanguagesText,
  wireGeneratedScripts,
} from "../minecraft/GeneratedContentMerge";
import { addGeneratedWith, GeneratedWithTools } from "../minecraft/ManifestGeneratedWith";
import { constants } from "../core/Constants";
import { parseJsonWithComments, stringifyJsonWithComments } from "../core/JsonUtilities";

/** Returns why `target` mustn't be written, or undefined when it may be. */
export type GeneratedWriteCheck = (target: string, kind: "file" | "folder") => string | undefined;

/** A problem that stops the write before anything is changed, such as a manifest that isn't valid JSON. */
export class GeneratedContentWriteError extends Error {}

export interface IGeneratedFolderWriteResult {
  behaviorPackPath: string;
  resourcePackPath: string;
  filesWritten: string[];
  /** Files left as they are because the path rules refused them or they couldn't be merged into, each with why. */
  notWritten: string[];
  warnings: string[];
  /**
   * Set when a manifest couldn't be written, so the packs may not load what was written, or when a file couldn't be
   * written or put back as it was (the message says where its previous content is).
   */
  error?: string;
}

export interface IGeneratedFolderWriteOptions {
  /** A pack the caller named (outputPath was that pack); content of its type goes into it. */
  namedPack?: { folder: string; type: "behavior" | "resource" };
  /** Why a pack folder content would go into can't be used (its manifest is a link, say), or undefined. */
  packProblem?: (folder: string) => string | undefined;
}

interface IPackFolder {
  folder: string;
  manifest?: any;
  /** The kind of pack its manifest's modules make it, when they say. */
  type?: "behavior" | "resource";
  /** Why the pack's manifest can't be used, when it can't. */
  problem?: string;
  /** Whether its manifest.json is a symbolic link (so it wasn't read). */
  linked?: boolean;
}

/** Writes `generated` into the project at `projectRoot`. Throws GeneratedContentWriteError before any change. */
export function writeGeneratedContentToFolder(
  projectRoot: string,
  namespace: string,
  generated: IGeneratedContent,
  checkPath: GeneratedWriteCheck,
  options: IGeneratedFolderWriteOptions = {}
): IGeneratedFolderWriteResult {
  const warnings: string[] = [];
  const filesWritten: string[] = [];
  // Files the path rules refused, or that couldn't be merged into, each with why; they're left as they are.
  const notWritten: string[] = [];
  // Files that couldn't be written (they're as they were, or removed if they were new), and files that couldn't
  // be written or put back, with where their previous content is. Either makes the call an error.
  const failed: string[] = [];
  const damaged: string[] = [];

  const stop = (problem: string | undefined) => {
    if (problem) {
      throw new GeneratedContentWriteError(problem);
    }
  };

  stop(checkPath(projectRoot, "folder"));
  // A pack whose manifest says it's the other type isn't used for this one.
  const listedBehaviorPacks = listPacks(path.join(projectRoot, "behavior_packs"), checkPath, warnings);
  const listedResourcePacks = listPacks(path.join(projectRoot, "resource_packs"), checkPath, warnings);
  // A behavior pack whose manifest is a link isn't a pack to Creator Tools. A resource pack whose manifest is a
  // link isn't used either, but the behavior pack may depend on it, so it's kept as one that can't be read.
  for (const pack of listedBehaviorPacks.filter((p) => p.linked)) {
    warnings.push(`${pack.problem} That pack was left out.`);
  }
  const allBehaviorPacks = listedBehaviorPacks.filter((pack) => !pack.linked && pack.type !== "resource");
  const allResourcePacks = listedResourcePacks.filter((pack) => pack.type !== "behavior");
  // Folder names are compared without case, because the default macOS and Windows file systems ignore it.
  const sameFolder = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  // The pack the caller named is read from its own path, never matched by name to another one.
  const named = (type: "behavior" | "resource") => {
    if (options.namedPack?.type !== type) {
      return undefined;
    }
    const pack = readPack(options.namedPack.folder, checkPath) ?? { folder: options.namedPack.folder };
    if (pack.problem) {
      stop(`${pack.problem} Nothing was written; fix it and try again.`);
    }
    return pack;
  };
  const namedBp = named("behavior");
  const namedRp = named("resource");

  // The first behavior pack, and the resource pack it depends on (or the first one). A pack whose manifest
  // can't be read stops the call only when it's the one content would go into.
  if (!namedBp && allBehaviorPacks[0]?.problem) {
    stop(`${allBehaviorPacks[0].problem} Nothing was written; fix it and try again.`);
  }
  const behaviorPacks = allBehaviorPacks.filter((pack) => !pack.problem);
  const resourcePacks = allResourcePacks.filter((pack) => !pack.problem);
  for (const pack of [...allBehaviorPacks.slice(1), ...allResourcePacks].filter((p) => p.problem)) {
    warnings.push(`${pack.problem} Nothing was added to that pack.`);
  }
  const bp = namedBp ?? behaviorPacks[0] ?? { folder: path.join(projectRoot, "behavior_packs", namespace) };
  const linkedRp = resourcePacks.find((pack) =>
    dependenciesOf(bp.manifest).some((d: any) => sameUuid(d?.uuid, pack.manifest?.header?.uuid))
  );
  const unreadableRps = allResourcePacks.filter((pack) => pack.problem);
  const knownUuids = [...behaviorPacks, ...resourcePacks].map((pack) => pack.manifest?.header?.uuid);
  const unknownDependency = dependenciesOf(bp.manifest).some(
    (d: any) => typeof d?.uuid === "string" && !knownUuids.some((uuid) => sameUuid(uuid, d.uuid))
  );
  if (!namedRp && !linkedRp && unreadableRps.length > 0 && unknownDependency) {
    // The behavior pack may depend on the pack that can't be read, so don't guess another one.
    stop(
      `${unreadableRps[0].problem} The behavior pack may depend on it, so nothing was written; fix it and try again.`
    );
  }
  const rp = namedRp ?? linkedRp ?? resourcePacks[0] ?? { folder: path.join(projectRoot, "resource_packs", namespace) };
  // Each pack gets its own manifest, so the two never share a folder.
  if (sameFolder(bp.folder, rp.folder)) {
    stop(
      `The behavior and resource content would both go into ${bp.folder}, so nothing was written. ` +
        "Pass the project folder that holds behavior_packs/ and resource_packs/."
    );
  }
  // The named pack was checked on its own above, so a sibling whose name differs only in case doesn't count.
  const chosen = [bp, rp].filter((pack) => pack !== namedBp && pack !== namedRp);
  for (const pack of [...allBehaviorPacks, ...allResourcePacks]) {
    if (pack.problem && chosen.some((target) => sameFolder(pack.folder, target.folder))) {
      stop(`${pack.problem} Nothing was written; fix it and try again.`);
    }
  }
  // Discovery leaves out a pack of the other type, but it can still be the folder the namespace names.
  for (const [pack, wanted, listed] of [
    [bp, "behavior", listedBehaviorPacks],
    [rp, "resource", listedResourcePacks],
  ] as const) {
    const misplaced = chosen.includes(pack)
      ? listed.find((other) => sameFolder(other.folder, pack.folder) && other.type && other.type !== wanted)
      : undefined;
    if (misplaced) {
      stop(
        `${pack.folder} is a ${misplaced.type} pack (by its manifest), and ${wanted} content would go into it, so ` +
          "nothing was written. Move it to the matching packs folder, or pass a different namespace."
      );
    }
  }
  if (behaviorPacks.length > 1) {
    warnings.push(`The project has ${behaviorPacks.length} behavior packs; content went into ${bp.folder}.`);
  }
  if (!linkedRp && resourcePacks.length > 1) {
    warnings.push(
      `The project has ${resourcePacks.length} resource packs and the behavior pack depends on none of them; ` +
        `content went into ${rp.folder}.`
    );
  }

  // Everything that must be written for the result to work is checked before anything is changed.
  const bpManifestPath = path.join(bp.folder, "manifest.json");
  const rpManifestPath = path.join(rp.folder, "manifest.json");
  for (const folder of [bp.folder, rp.folder]) {
    stop(checkPath(folder, "folder"));
    stop(options.packProblem?.(folder));
  }
  for (const manifestPath of [bpManifestPath, rpManifestPath]) {
    stop(checkPath(manifestPath, "file"));
  }
  // A new model must not reuse an identifier another model in the pack defines. (One whose file is already
  // there is kept, so it adds no definition.)
  // (A path the rules refuse isn't looked up; it won't be written.)
  const newModels = generated.geometries.filter((file) => {
    const fullPath = resolveInside(rp.folder, file.path);
    return fullPath !== undefined && !checkPath(fullPath, "file") && !lstatIfExists(fullPath);
  });
  if (newModels.length > 0) {
    const models = modelIdentifiers(rp.folder, checkPath);
    stop(models.problem);
    stop(geometryConflicts(models.owners, newModels).join(" ") || undefined);
  }

  /**
   * The text of a file in a pack, or undefined when it doesn't exist. A path the rules refuse, or a file that
   * exists but can't be read, is reported, so it's never mistaken for a missing file and replaced.
   */
  const read = (fullPath: string): { text?: string; refused?: string } => {
    const problem = checkPath(fullPath, "file");
    if (problem) {
      return { refused: problem };
    }
    try {
      return { text: fs.readFileSync(fullPath, "utf-8") };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? {} : { refused: `it couldn't be read (${code ?? (error as Error).message})` };
    }
  };

  /**
   * Writes a file. A file that was absent when it was read (`createOnly`, or not there now) is created exclusively,
   * so one that appeared since then is never replaced, and removed again if writing it fails partway. An existing
   * file is written in place, which keeps its owner, permissions, ACLs, and links, after a private copy of it is
   * saved and checked next to it; the result is read back to check it, and on failure the original is written back
   * and checked. A failed write is added to `failed`; one that couldn't be put back, to `damaged`, with where its
   * copy is. Either makes the call an error and leaves the manifests unchanged. A read-only file is left alone
   * with a warning, and a hard-linked one is left alone and listed in notWritten. (Killing the process mid-write can still leave a file cut short, with its copy beside it.)
   */
  const write = (fullPath: string, content: string | Uint8Array, createOnly = false): boolean => {
    const problem = checkPath(fullPath, "file");
    if (problem) {
      notWritten.push(`${fullPath}: ${problem}`);
      return false;
    }

    let original: Buffer | undefined;
    try {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      original = createOnly ? undefined : readIfExists(fullPath);
      if (original === undefined) {
        createExclusively(fullPath, content);
        filesWritten.push(fullPath);
        return true;
      }
    } catch (error) {
      failed.push(`Couldn't write ${fullPath}: ${(error as Error).message}`);
      return false;
    }
    try {
      fs.accessSync(fullPath, fs.constants.W_OK);
    } catch {
      notWritten.push(`${fullPath}: it's read-only, so it was left as it is.`);
      return false;
    }
    // Writing in place would change every other name for the file too, which can be outside the project.
    if (fs.lstatSync(fullPath).nlink > 1) {
      notWritten.push(`${fullPath}: it's hard-linked to another file, which writing it would change too.`);
      return false;
    }

    // The copy is readable only by the user, so it never exposes more than the file does, and it's created
    // exclusively, so it's never someone else's file. On Windows it gets the folder's permissions.
    const backup = `${fullPath}.backup-${randomUUID().substring(0, 8)}`;
    let created = false;
    try {
      fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      created = true;
      if (!sameBytes(backup, original)) {
        throw new Error("the copy doesn't match");
      }
    } catch (error) {
      if (created) {
        removeQuietly(backup);
      }
      failed.push(
        `Didn't change ${fullPath}, because a copy of it couldn't be saved first: ${(error as Error).message}`
      );
      return false;
    }

    const writeChecked = (bytes: string | Uint8Array) => {
      fs.writeFileSync(fullPath, bytes);
      if (!sameBytes(fullPath, bytes)) {
        throw new Error("what was written doesn't match");
      }
    };
    try {
      writeChecked(content);
    } catch (error) {
      try {
        writeChecked(original);
      } catch {
        damaged.push(
          `${fullPath} couldn't be written (${(error as Error).message}) or put back as it was. ` +
            `Its previous content is in ${backup}; copy it back over the file.`
        );
        return false;
      }
      removeQuietly(backup);
      failed.push(`Couldn't write ${fullPath}, so it was left as it was: ${(error as Error).message}`);
      return false;
    }
    removeQuietly(backup);

    filesWritten.push(fullPath);
    return true;
  };

  const kept: string[] = [];
  const writeNew = (basePath: string, file: IGeneratedFile) => {
    const fullPath = resolveInside(basePath, file.path);
    if (!fullPath) {
      notWritten.push(`${file.path}: it isn't a path inside the pack.`);
      return;
    }

    const existing = read(fullPath);
    if (existing.refused) {
      notWritten.push(`${fullPath}: ${existing.refused}`);
    } else if (existing.text === undefined && !fs.existsSync(fullPath)) {
      write(fullPath, serialize(file), true);
    } else if (!sameBytes(fullPath, serialize(file))) {
      kept.push(path.relative(projectRoot, fullPath));
    }
  };

  // Manifests are merged now, so the script wiring can read the result, but written last.
  const rpBefore = rp.manifest ? JSON.stringify(rp.manifest) : undefined;
  const bpBefore = bp.manifest ? JSON.stringify(bp.manifest) : undefined;
  const rpManifest = mergeManifest(rp.manifest, generated.resourcePackManifest);
  const bpManifest = mergeManifest(
    bp.manifest,
    generated.behaviorPackManifest,
    (generated.resourcePackManifest?.content as any)?.header?.uuid
  );
  if (bpManifest && rpManifest?.header && !ensureManifestDependency(bpManifest, rpManifest.header)) {
    warnings.push(`${rpManifestPath} has no UUID and version to depend on, so the behavior pack wasn't linked to it.`);
  }

  // A manifest that has to change but can't be changed in place (it's read-only, or hard-linked to another file)
  // stops the call now, before the content that needs it is written. One that won't change needn't be writable.
  // The script wiring, which may add a script module, is tried on a copy to see whether it would.
  let bpChanges = !!bpManifest && JSON.stringify(bpManifest) !== bpBefore;
  if (!bpChanges && bpManifest) {
    // The scripts the run would import: new ones, and ones that are already the generated script.
    const wired = (generated.scripts ?? []).filter((script) => {
      const fullPath = resolveInside(bp.folder, script.path);
      const existing = fullPath ? read(fullPath) : { refused: "outside the pack" };
      return (
        !existing.refused && (existing.text === undefined || isGeneratedScript(existing.text, script.content as string))
      );
    });
    if (wired.length > 0) {
      const probe = JSON.parse(JSON.stringify(bpManifest));
      const entryPath = getScriptEntryPath(probe);
      const entryFile = entryPath ? resolveInside(bp.folder, entryPath) : undefined;
      const entry = entryFile ? read(entryFile) : {};
      // A refused entry isn't wired, so the manifest isn't changed for it.
      if (!entry.refused) {
        wireGeneratedScripts(
          probe,
          wired.map((script) => script.path),
          entry.text
        );
        bpChanges = JSON.stringify(probe) !== bpBefore;
      }
    }
  }
  if (rpBefore !== undefined && JSON.stringify(rpManifest) !== rpBefore) {
    stop(unchangeableProblem(rpManifestPath));
  }
  if (bpBefore !== undefined && bpChanges) {
    stop(unchangeableProblem(bpManifestPath));
  }

  // Scripts: a script already in the pack is imported only when it's the generated one.
  const scripts: string[] = [];
  for (const script of generated.scripts ?? []) {
    const fullPath = resolveInside(bp.folder, script.path);
    if (!fullPath) {
      continue;
    }

    const existing = read(fullPath);
    if (existing.refused) {
      notWritten.push(`${fullPath}: ${existing.refused}`);
    } else if (existing.text === undefined) {
      if (write(fullPath, script.content as string, true)) {
        scripts.push(script.path);
      }
    } else if (isGeneratedScript(existing.text, script.content as string)) {
      scripts.push(script.path);
    } else {
      warnings.push(
        `${fullPath} already exists and isn't the script Creator Tools generates, so it wasn't imported. ` +
          `Blocks that need it won't respond until it registers their custom component.`
      );
    }
  }

  if (bpManifest && scripts.length > 0) {
    const entryPath = getScriptEntryPath(bpManifest);
    const entryFile = entryPath ? resolveInside(bp.folder, entryPath) : undefined;
    const entry = entryFile ? read(entryFile) : {};
    const moduleCount = bpManifest.modules?.length ?? 0;
    const dependencyCount = bpManifest.dependencies?.length ?? 0;

    if (entry.refused) {
      notWritten.push(`${entryFile}: ${entry.refused} Generated blocks need ${scripts.join(", ")} imported from it.`);
    } else {
      const wiring = wireGeneratedScripts(bpManifest, scripts, entry.text);
      warnings.push(...wiring.warnings);

      const wiredEntry = wiring.entryPath ? resolveInside(bp.folder, wiring.entryPath) : undefined;
      if (
        wiring.entryText !== undefined &&
        (!wiredEntry || !write(wiredEntry, wiring.entryText, entry.text === undefined))
      ) {
        // Without the entry, a script module would name a file that isn't there, so take back what was added.
        bpManifest.modules?.splice(moduleCount);
        bpManifest.dependencies?.splice(dependencyCount);
        warnings.push(`The script entry ${wiring.entryPath} wasn't written, so generated blocks won't respond.`);
      }
    }
  }

  for (const file of [
    ...generated.entityBehaviors,
    ...generated.blockBehaviors,
    ...generated.itemBehaviors,
    ...generated.lootTables,
    ...generated.recipes,
    ...generated.spawnRules,
    ...generated.features,
    ...generated.featureRules,
  ]) {
    writeNew(bp.folder, file);
  }

  for (const file of [
    ...generated.entityResources,
    ...generated.blockResources,
    ...generated.itemResources,
    ...generated.textures,
    ...generated.renderControllers,
  ]) {
    writeNew(rp.folder, file);
  }

  // A model file that's already there is kept; say so when it lacks a geometry or bone the content uses.
  for (const file of generated.geometries) {
    const fullPath = resolveInside(rp.folder, file.path);
    const existing = fullPath ? read(fullPath) : {};
    if (existing.text === undefined || !fullPath) {
      writeNew(rp.folder, file);
      continue;
    }

    if (!sameBytes(fullPath, serialize(file))) {
      kept.push(path.relative(projectRoot, fullPath));
    }
    const missing = missingGeometry(safeParse(existing.text), file.content);
    if (missing.length > 0) {
      warnings.push(
        `${fullPath} already exists without ${missing.join(", ")}, so content that uses it won't look right. ` +
          `Rename or remove the file and run again.`
      );
    }
  }

  // Pack-wide catalogs: each call adds entries; what's already there wins.
  for (const file of [
    generated.terrainTextures,
    generated.itemTextures,
    generated.blocksCatalog,
    generated.soundDefinitions,
    generated.musicDefinitions,
    ...generated.sounds,
  ]) {
    if (file) {
      writeMergedJson(rp.folder, file, read, write, notWritten);
    }
  }

  if (generated.langFile) {
    const langPath = path.join(rp.folder, generated.langFile.path);
    const existing = read(langPath);
    const merged = existing.refused ? undefined : mergeLangText(existing.text, generated.langFile.content as string);
    if (existing.refused) {
      notWritten.push(`${langPath}: ${existing.refused}`);
    } else if (merged !== undefined) {
      write(langPath, merged, existing.text === undefined);
    }
  }

  if (generated.languagesFile) {
    const languagesPath = path.join(rp.folder, generated.languagesFile.path);
    const existing = read(languagesPath);
    if (existing.refused) {
      notWritten.push(`${languagesPath}: ${existing.refused}`);
    } else {
      const merged = mergeLanguagesText(existing.text, generated.languagesFile.content as string[], languagesPath);
      if (merged.warning) {
        (merged.text === undefined ? notWritten : warnings).push(merged.warning);
      }
      if (merged.text !== undefined) {
        write(languagesPath, merged.text, existing.text === undefined);
      }
    }
  }

  if (kept.length > 0) {
    const shown = kept.slice(0, 5).join(", ") + (kept.length > 5 ? `, and ${kept.length - 5} more` : "");
    warnings.push(
      `${kept.length} generated file${kept.length === 1 ? "" : "s"} already existed and ` +
        `${kept.length === 1 ? "was" : "were"} left as ${kept.length === 1 ? "it is" : "they are"}: ${shown}. ` +
        `To regenerate one, remove it and run again.`
    );
  }

  // Manifests last, resource pack first: their targets were checked up front, so neither names a file that
  // failed to write. A new pack's manifest is created exclusively, so a pack Creator Tools couldn't read is never
  // replaced. If the resource pack's manifest isn't written, the behavior pack's isn't either.
  const writeManifest = (manifest: any, manifestPath: string, before: string | undefined) =>
    !manifest ||
    JSON.stringify(manifest) === before ||
    write(manifestPath, stringifyJsonWithComments(manifest), before === undefined);
  let error: string | undefined;
  if (failed.length > 0 || damaged.length > 0) {
    // Content the manifests would load is missing or stale, so they're left as they are until a run succeeds.
    error = "Some files weren't written, so the manifests weren't changed. Fix the cause and run again.";
  } else if (!writeManifest(rpManifest, rpManifestPath, rpBefore)) {
    error = `${rpManifestPath} wasn't written, so the behavior pack's manifest wasn't changed either.`;
  } else if (!writeManifest(bpManifest, bpManifestPath, bpBefore)) {
    error = `${bpManifestPath} wasn't written.`;
  }

  if (bpManifest) {
    const packUuids = [...behaviorPacks, ...resourcePacks, { manifest: rpManifest }].map(
      (pack) => pack.manifest?.header?.uuid
    );
    for (const dependency of dependenciesOf(bpManifest)) {
      if (typeof dependency?.uuid === "string" && !packUuids.some((uuid) => sameUuid(uuid, dependency.uuid))) {
        warnings.push(
          unreadableRps.length > 0
            ? `The behavior pack depends on pack ${dependency.uuid}, which isn't a pack Creator Tools could read ` +
                `in this project. It may be one whose manifest can't be read (see above).`
            : `The behavior pack depends on pack ${dependency.uuid}, which isn't in this project. ` +
                `If it's left over from an earlier run, remove it from the behavior pack's manifest.json.`
        );
      }
    }
  }

  const errors = [...failed, ...damaged, ...(error ? [error] : [])];
  return {
    behaviorPackPath: bp.folder,
    resourcePackPath: rp.folder,
    filesWritten,
    notWritten,
    warnings,
    error: errors.length > 0 ? errors.join(" ") : undefined,
  };
}

/**
 * The manifest to write for a pack: `generated` for a new pack, or the existing manifest (comments included) with
 * the generated module types and dependencies it lacks, and generated_with. A generated dependency on
 * `skipDependencyUuid` (the generated resource pack's UUID, replaced by the real one) is left out.
 */
export function mergeManifest(existing: any, generated: IGeneratedFile | undefined, skipDependencyUuid?: string): any {
  if (!generated) {
    return existing;
  }

  const fresh = JSON.parse(JSON.stringify(generated.content));
  if (skipDependencyUuid && Array.isArray(fresh.dependencies)) {
    fresh.dependencies = fresh.dependencies.filter((d: any) => !sameUuid(d?.uuid, skipDependencyUuid));
  }
  const manifest = existing ?? fresh;

  if (existing) {
    const types = new Set(
      (Array.isArray(existing.modules) ? existing.modules : []).map((m: any) => String(m?.type ?? "").toLowerCase())
    );
    for (const module of Array.isArray(fresh.modules) ? fresh.modules : []) {
      if (!types.has(String(module?.type ?? "").toLowerCase())) {
        if (!Array.isArray(existing.modules)) {
          existing.modules = [];
        }
        existing.modules.push({
          ...module,
          version: manifestVersionFor(existing.format_version, module.version) ?? module.version,
        });
      }
    }

    for (const dependency of Array.isArray(fresh.dependencies) ? fresh.dependencies : []) {
      const current = dependenciesOf(existing);
      const present = dependency?.module_name
        ? current.some((d: any) => d?.module_name === dependency.module_name)
        : current.some((d: any) => sameUuid(d?.uuid, dependency?.uuid));
      if (!present) {
        if (!Array.isArray(existing.dependencies)) {
          existing.dependencies = [];
        }
        existing.dependencies.push(dependency);
      }
    }
  }

  if (!manifest.metadata || typeof manifest.metadata !== "object" || Array.isArray(manifest.metadata)) {
    manifest.metadata = {};
  }
  addGeneratedWith(manifest.metadata, GeneratedWithTools.mcp, constants.version);

  return manifest;
}

/**
 * Packs (folders with a manifest.json) in a container folder, with their parsed manifests, or the problem that
 * keeps a manifest from being used: the path rules refuse it, or it isn't a JSON object with a header. A linked
 * pack folder is left out with a warning. Throws GeneratedContentWriteError when the path rules refuse the
 * container.
 */
function listPacks(containerPath: string, checkPath: GeneratedWriteCheck, warnings: string[]): IPackFolder[] {
  const containerProblem = checkPath(containerPath, "folder");
  if (containerProblem) {
    throw new GeneratedContentWriteError(containerProblem);
  }
  const containerStats = lstatIfExists(containerPath);
  if (!containerStats) {
    return [];
  }
  if (!containerStats.isDirectory()) {
    throw new GeneratedContentWriteError(`${containerPath} isn't a folder, so nothing was written.`);
  }

  const packs: IPackFolder[] = [];
  for (const entry of fs.readdirSync(containerPath, { withFileTypes: true })) {
    const folder = path.join(containerPath, entry.name);
    // A linked pack isn't looked into. It's kept as one that can't be read, because a behavior pack may
    // depend on it (see writeGeneratedContentToFolder).
    if (entry.isSymbolicLink()) {
      packs.push({
        folder,
        linked: true,
        problem: `${folder} is a symbolic link, which Creator Tools doesn't follow.`,
      });
      continue;
    }
    const pack = entry.isDirectory() ? readPack(folder, checkPath) : undefined;
    if (pack) {
      packs.push(pack);
    }
  }

  return packs;
}

/** The pack in `folder`, or undefined when it has no manifest.json. A manifest that can't be used is a problem. */
function readPack(folder: string, checkPath: GeneratedWriteCheck): IPackFolder | undefined {
  const manifestPath = path.join(folder, "manifest.json");
  let stats: fs.Stats | undefined;
  try {
    stats = lstatIfExists(manifestPath);
  } catch (error) {
    return { folder, problem: `${manifestPath} can't be checked (${(error as NodeJS.ErrnoException).code}).` };
  }
  if (!stats) {
    return undefined;
  }
  // The project scan doesn't follow links, so a manifest that's one isn't read.
  if (stats.isSymbolicLink()) {
    return { folder, linked: true, problem: `${manifestPath} is a symbolic link, which Creator Tools doesn't follow.` };
  }

  const problem = checkPath(manifestPath, "file");
  if (problem) {
    return { folder, problem };
  }

  let manifest: any;
  try {
    manifest = parseJsonWithComments(fs.readFileSync(manifestPath, "utf-8"));
  } catch (error) {
    return { folder, problem: `${manifestPath} isn't valid JSON (${(error as Error).message}).` };
  }

  if (
    !manifest ||
    typeof manifest !== "object" ||
    Array.isArray(manifest) ||
    !manifest.header ||
    typeof manifest.header !== "object" ||
    Array.isArray(manifest.header)
  ) {
    return { folder, problem: `${manifestPath} isn't a pack manifest (a JSON object with a header).` };
  }

  return { folder, manifest, type: packTypeOf(manifest) };
}

/** "resource" when a module is resources, "behavior" when one is data or script, else undefined. */
function packTypeOf(manifest: any): "behavior" | "resource" | undefined {
  const types = (Array.isArray(manifest?.modules) ? manifest.modules : []).map((m: any) => m?.type);
  if (types.includes("resources")) {
    return "resource";
  }
  return types.some((type: unknown) => type === "data" || type === "script" || type === "javascript")
    ? "behavior"
    : undefined;
}

function dependenciesOf(manifest: any): any[] {
  return Array.isArray(manifest?.dependencies) ? manifest.dependencies : [];
}

function writeMergedJson(
  basePath: string,
  file: IGeneratedFile,
  read: (fullPath: string) => { text?: string; refused?: string },
  write: (fullPath: string, content: string, createOnly?: boolean) => boolean,
  notWritten: string[]
) {
  const fullPath = resolveInside(basePath, file.path);
  if (!fullPath) {
    return;
  }

  const existing = read(fullPath);
  if (existing.refused) {
    notWritten.push(`${fullPath}: ${existing.refused}`);
    return;
  }

  if (existing.text === undefined) {
    write(fullPath, JSON.stringify(file.content, null, 2), true);
    return;
  }

  const parsed = safeParse(existing.text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    notWritten.push(
      `${fullPath}: it isn't ${parsed === undefined ? "valid JSON" : "a JSON object"}, so its new entries weren't ` +
        "added. Fix it and run again."
    );
    return;
  }

  // Only entries it doesn't have are added, into the parsed file, so its comments and values are kept.
  if (addMissingJson(parsed, file.content)) {
    write(fullPath, stringifyJsonWithComments(parsed));
  }
}

/** True when the file at `fullPath` holds exactly `content`. */
function sameBytes(fullPath: string, content: string | Uint8Array): boolean {
  try {
    return Buffer.compare(fs.readFileSync(fullPath), Buffer.from(content)) === 0;
  } catch {
    return false;
  }
}

function safeParse(text: string): any {
  try {
    return parseJsonWithComments(text);
  } catch {
    return undefined;
  }
}

function serialize(file: IGeneratedFile): string | Uint8Array {
  if (file.content instanceof Uint8Array) {
    return file.content;
  }
  if (file.type === "png" && typeof file.content === "string") {
    return Buffer.from(file.content, "base64");
  }
  return typeof file.content === "string" ? file.content : JSON.stringify(file.content, null, 2);
}

/** `relativePath` resolved under `basePath`, or undefined when it would land outside it. */
function resolveInside(basePath: string, relativePath: string): string | undefined {
  const resolvedBase = path.resolve(basePath);
  const resolved = path.resolve(resolvedBase, relativePath);
  return resolved.startsWith(resolvedBase + path.sep) ? resolved : undefined;
}

/** The file's bytes, or undefined when it doesn't exist. */
function readIfExists(fullPath: string): Buffer | undefined {
  try {
    return fs.readFileSync(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Removes a file, ignoring errors: it's only a copy kept in case a write failed. */
function removeQuietly(fullPath: string) {
  try {
    fs.rmSync(fullPath, { force: true });
  } catch {
    // Leaving the copy behind is harmless.
  }
}

/**
 * Creates `fullPath`, which mustn't exist yet, with `content`, and reads it back. If that fails partway, the
 * partly written file is removed, as long as it's still the one this call created, so a later run can create it.
 */
function createExclusively(fullPath: string, content: string | Uint8Array) {
  const descriptor = fs.openSync(fullPath, "wx");
  let created: fs.BigIntStats | undefined;
  try {
    created = fs.fstatSync(descriptor, { bigint: true });
    fs.writeFileSync(descriptor, content);
  } catch (error) {
    fs.closeSync(descriptor);
    removeIfCreated(fullPath, created);
    throw error;
  }
  fs.closeSync(descriptor);
  if (!sameBytes(fullPath, content)) {
    removeIfCreated(fullPath, created);
    throw new Error("what was written doesn't match");
  }
}

/** Removes `fullPath` if it's still the file `created` describes; anything else there is left alone. */
function removeIfCreated(fullPath: string, created: fs.BigIntStats | undefined) {
  try {
    const current = fs.lstatSync(fullPath, { bigint: true });
    if (created && current.dev === created.dev && current.ino === created.ino) {
      fs.rmSync(fullPath);
    }
  } catch {
    // Already gone, or can't be checked: leave it.
  }
}

/**
 * The geometry identifiers the models under the pack's models/ folder define, with the pack-relative path of a
 * file that defines each. Links, refused paths, and files that aren't JSON are skipped.
 */
function modelIdentifiers(
  packFolder: string,
  checkPath: GeneratedWriteCheck
): { owners: Map<string, string>; problem?: string } {
  const owners = new Map<string, string>();
  let problem: string | undefined;
  const unreadable = (target: string, error: unknown) =>
    `${target} can't be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}), so Creator ` +
    "Tools can't tell whether a model in it uses a generated model's identifier. Nothing was written; fix it and " +
    "run again.";
  // Dirents don't follow links, so a linked folder or file isn't looked into, as the project scan skips links.
  const walk = (folder: string) => {
    if (problem) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch (error) {
      problem = unreadable(folder, error);
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        let text: string;
        try {
          text = fs.readFileSync(fullPath, "utf-8");
        } catch (error) {
          problem = unreadable(fullPath, error);
          return;
        }
        for (const identifier of geometryIdentifiers(safeParse(text))) {
          if (!owners.has(identifier)) {
            owners.set(identifier, path.relative(packFolder, fullPath).split(path.sep).join("/"));
          }
        }
      }
    }
  };
  // models/ itself is checked by the path rules; below it, a Dirent that's a link is neither a folder nor a file.
  const models = path.join(packFolder, "models");
  if (lstatIfExists(models)?.isDirectory()) {
    problem = checkPath(models, "folder");
    walk(models);
  }
  return { owners, problem };
}

/**
 * Why an existing file can't be changed in place, or undefined: writing a read-only file fails, and writing a
 * hard-linked one would change the other file too, which can be outside the project.
 */
function unchangeableProblem(fullPath: string): string | undefined {
  const stats = lstatIfExists(fullPath);
  if (!stats?.isFile()) {
    return undefined;
  }
  if (stats.nlink > 1) {
    return `${fullPath} is hard-linked to another file, which changing it would change too, so nothing was written.`;
  }
  try {
    fs.accessSync(fullPath, fs.constants.W_OK);
  } catch {
    return `${fullPath} is read-only, so it can't be updated and nothing was written. Make it writable and run again.`;
  }
  // A copy of it is saved beside it first (see write), so its folder must be writable too.
  try {
    fs.accessSync(path.dirname(fullPath), fs.constants.W_OK);
  } catch {
    return (
      `${path.dirname(fullPath)} is read-only, so ${fullPath} can't be updated safely and nothing was written. ` +
      "Make the folder writable and run again."
    );
  }
  return undefined;
}

/** lstat for a path (a link isn't followed), or undefined when nothing is there. */
function lstatIfExists(fullPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(fullPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}
