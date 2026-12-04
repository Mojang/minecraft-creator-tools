// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ContentUpgrader - upgrades Minecraft Bedrock packs to a chosen stable Minecraft version, writing a
 * separate copy and a report. Used by `mct upgrade`.
 *
 * WHAT IT PROMISES
 *   - The input is never changed. An apply writes a complete copy to an empty output folder: every file,
 *     byte for byte, except the ones the upgrade changed and the few it leaves out on purpose (see
 *     UpgradeFiles.ts), each named in the report. A dry run reads the input and writes nothing.
 *   - No version is ever lowered. A behavior pack's commands and engine version change together or not at
 *     all (min_engine_version also sets the command version they run at): the functions area raises them
 *     only when every command is shown to work the same at the target (areas/FunctionUpgrade.ts).
 *   - Every change is classified (UpgradeTypes.ts):
 *       equivalent / compensated: applied, meant to keep behavior the same.
 *       versionRaised: applied; a version Minecraft uses to decide behavior went up, so the content can
 *         act differently. It's on the playtest checklist.
 *       manualReview / noEquivalent / blocked: left exactly as it was, with what to do next.
 *   - Running it again on its own output changes nothing.
 *   It does not promise that upgraded content behaves the same: raising a version can change behavior
 *   by design. The report and checklist say what to playtest.
 *
 * FLOW
 *   1. The source (IUpgradeSource) lists every file. UpgradeContext finds packs from manifest.json
 *      module types or, for a manifest without modules, a behavior_packs or resource_packs parent folder. A previous run's upgrade-report.md and .mct/upgrade-report.json at the root are
 *      replaced, not copied, so upgrading an upgraded copy works.
 *   2. Areas run in a fixed order, recording planned writes and findings on the context:
 *        scripts -> formatversions -> functions -> structures -> manifests
 *      functions runs before manifests, so a pack whose commands it moved already has the target engine
 *      version, and a pack it held tells manifests why. structures (command blocks in .mcstructure files)
 *      doesn't depend on any pack's version: each command block stores its own.
 *   3. finalizePacks patch-bumps every changed pack's header.version and updates dependencies and
 *      world_*_packs.json references, so worlds load the upgraded packs.
 *   4. Apply: recreate empty folders, copy every unchanged file with IUpgradeDestination.copyFile, write
 *      changed ones, and write the reports last, so an output without upgrade-report.md is incomplete.
 *      The destination never overwrites a file.
 *
 * RELATED FILES
 *   - UpgradeTypes.ts: report and option types. UpgradeTargets.ts: target validation.
 *     UpgradeFiles.ts: the source/destination interfaces and what's left out of the copy.
 *   - areas/*.ts: one module per area. UpgradeReport.ts: Markdown and terminal rendering.
 *   - CommandUpgrader.ts, CommandVersionChanges.ts, LegacyBlockData.ts: how the functions area checks and
 *     rewrites one command, and the table of command changes it checks against. The structures area uses
 *     them for command blocks too, with CommandBlockNbt.ts (reads and patches .mcstructure bytes) and
 *     CommandBlockVersions.ts (what a command block's Version number means).
 *   - ../local/ContentUpgradeRunner.ts: path rules and the file system source/destination for the CLI.
 *   - ../manager/EngineVersionCommandGuard.ts: decides whether a behavior pack has commands.
 *   - docs/ContentUpgrade.md: design notes and the version facts the areas rely on.
 */

import UpgradeContext, { UpgradeContextError, versionArrayToString } from "./UpgradeContext";
import { parseJsonWithComments } from "../core/JsonUtilities";
import { IUpgradeDestination, IUpgradeSource } from "./UpgradeFiles";
import {
  IUpgradeAreaSummary,
  IUpgradeOptions,
  IUpgradeReport,
  UPGRADE_AREAS,
  UPGRADE_FINDING_KINDS,
  UpgradeAreaId,
} from "./UpgradeTypes";
import { upgradeScriptModules } from "./areas/ScriptModuleUpgrade";
import { upgradeFormatVersions } from "./areas/FormatVersionUpgrade";
import { detectPackVersions, finalizePacks, upgradeManifests } from "./areas/ManifestUpgrade";
import { upgradeFunctions } from "./areas/FunctionUpgrade";
import { upgradeStructures } from "./areas/StructureUpgrade";
import { formatReportMarkdown, REPORT_MARKDOWN_HEADING } from "./UpgradeReport";
import { compareBedrockVersions } from "../knowledge/BedrockKnowledgeBuilder";

export const REPORT_MARKDOWN_NAME = "upgrade-report.md";
/**
 * In Creator Tools' .mct working folder: at the content root, validation would flag it as an unknown
 * JSON file (an error), so the upgraded copy would fail mct validate.
 */
export const REPORT_JSON_NAME = ".mct/upgrade-report.json";

const MAX_LISTED_PATHS = 10;

/** A problem with what the caller asked for. `field` names the input at fault, so callers can name their flag. */
export class UpgradeInputError extends Error {
  constructor(
    message: string,
    readonly field?: "input" | "output" | "areas"
  ) {
    super(message);
  }
}

/**
 * Writing the copy failed. `published` lists the top-level entries this run had already put in the output,
 * which then has no upgrade-report.md; when it's empty, nothing was put there.
 */
export class UpgradeWriteError extends Error {
  /** The staging folder, when cleanup couldn't remove it. */
  leftoverFolder?: string;

  constructor(
    readonly error: unknown,
    readonly published: string[] = []
  ) {
    super(error instanceof Error ? error.message : String(error));
  }
}

export interface IUpgradeRunOptions {
  dryRun: boolean;
  /** Where the upgraded copy goes; required unless dryRun. Must be empty. */
  destination?: IUpgradeDestination;
}

/** The areas to run, in run order: the requested ones, or all of them. */
export function resolveAreas(requested?: UpgradeAreaId[]): UpgradeAreaId[] {
  const ids = UPGRADE_AREAS.map((a) => a.id);
  return requested && requested.length ? ids.filter((id) => requested.includes(id)) : ids;
}

/** Parse a comma-separated area list; throws UpgradeInputError naming the valid ids. */
export function parseAreaList(value: string): UpgradeAreaId[] {
  const ids = UPGRADE_AREAS.map((a) => a.id as string);
  const requested = value
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length);
  const unknown = requested.filter((s) => !ids.includes(s));
  if (unknown.length) {
    throw new UpgradeInputError(`Unknown area "${unknown.join('", "')}". Choose from: ${ids.join(", ")}.`, "areas");
  }
  if (!requested.length) {
    throw new UpgradeInputError(`No areas given. Choose from: ${ids.join(", ")}.`, "areas");
  }
  return requested as UpgradeAreaId[];
}

function listPaths(paths: string[]) {
  const shown = paths.slice(0, MAX_LISTED_PATHS).join(", ");
  return paths.length > MAX_LISTED_PATHS ? `${shown}, and ${paths.length - MAX_LISTED_PATHS} more` : shown;
}

/**
 * Root files named like this run's reports (ignoring case). A previous run's reports are replaced; any other
 * file with one of those names stops the upgrade, so the report never overwrites a creator's file.
 */
async function findPreviousReports(source: IUpgradeSource, files: string[]): Promise<string[]> {
  const names = [REPORT_MARKDOWN_NAME, REPORT_JSON_NAME];
  const found = files.filter((p) => names.includes(p.toLowerCase()));
  for (const path of found) {
    let text = "";
    try {
      text = new TextDecoder().decode(await source.readBytes(path));
    } catch {
      text = "";
    }
    let ours = false;
    if (path.toLowerCase() === REPORT_MARKDOWN_NAME) {
      ours = text.startsWith(REPORT_MARKDOWN_HEADING);
    } else {
      try {
        const json = JSON.parse(text);
        ours = !!json && typeof json === "object" && "target" in json && Array.isArray(json.findings);
      } catch {
        ours = false;
      }
    }
    if (!ours) {
      throw new UpgradeInputError(
        `The input has its own ${path}, which isn't an upgrade report, where the upgrade writes its report. ` +
          "Rename or move it, then upgrade again.",
        "input"
      );
    }
  }
  return found;
}

/** Drops planned writes that don't change the file, so they aren't reported or written. */
async function dropUnchangedWrites(ctx: UpgradeContext) {
  for (const [path, text] of Array.from(ctx.writes)) {
    ctx.writes.delete(path);
    let original: string | undefined;
    try {
      original = await ctx.readText(path);
    } catch {
      original = undefined;
    }
    if (original !== text) ctx.writes.set(path, text);
  }
  for (const [path, bytes] of Array.from(ctx.byteWrites)) {
    const original = await ctx.source.readBytes(path);
    if (original.length === bytes.length && original.every((b, i) => b === bytes[i])) ctx.byteWrites.delete(path);
  }
}

async function runAreas(ctx: UpgradeContext) {
  if (ctx.isSelected("scripts")) await upgradeScriptModules(ctx);
  if (ctx.isSelected("formatversions")) await upgradeFormatVersions(ctx);
  if (ctx.isSelected("functions")) await upgradeFunctions(ctx);
  if (ctx.isSelected("structures")) await upgradeStructures(ctx);
  if (ctx.isSelected("manifests")) await upgradeManifests(ctx);

  await dropUnchangedWrites(ctx);
  for (const path of ctx.changedPaths()) {
    for (const pack of [ctx.packFor(path), ctx.worldTemplateFor(path)]) {
      if (pack) pack.manifestChanged = true;
    }
  }
  await finalizePacks(ctx);
  await dropUnchangedWrites(ctx);
}

const NUMERIC_VERSION = /^\d+\.\d+\.\d+$/;

/**
 * The newest Minecraft version the upgraded content is known to need: every pack's min_engine_version,
 * every world template's base_game_version, every behavior pack item and block format_version (after the
 * upgrade), and the versions this run raised content to. Script module requirements aren't known offline,
 * so they aren't counted. Adds a note for content that already needed more than the target.
 */
async function minimumClientVersion(ctx: UpgradeContext): Promise<string | undefined> {
  const target = ctx.options.target.version;
  const required = new Set(ctx.raisedTo);
  for (const pack of ctx.packs) {
    const header = pack.manifest?.header;
    const version = versionArrayToString(
      pack.kind === "worldTemplate" ? header?.base_game_version : header?.min_engine_version
    );
    if (!version || !NUMERIC_VERSION.test(version)) continue;
    required.add(version);
    if (compareBedrockVersions(version, target) > 0) {
      ctx.notes.push(
        `"${pack.name}" already needs Minecraft ${version}, newer than the target ${target}. The upgrade never ` +
          `lowers a version, so players need ${version} or later.`
      );
    }
  }
  let newestFormat: string | undefined;
  for (const pack of ctx.packs) {
    if (pack.kind !== "behavior") continue;
    for (const kind of ["item", "block"] as const) {
      for (const path of ctx.definitionFiles(pack, kind)) {
        let format: unknown;
        try {
          format = (parseJsonWithComments(await ctx.readText(path)) as any)?.format_version;
        } catch {
          continue;
        }
        if (typeof format !== "string" || !NUMERIC_VERSION.test(format)) continue;
        required.add(format);
        if (compareBedrockVersions(format, target) > 0) {
          newestFormat = UpgradeContext.newest([format, ...(newestFormat ? [newestFormat] : [])]);
        }
      }
    }
  }
  if (newestFormat) {
    ctx.notes.push(
      `Some item or block definitions already use a format newer than the target (up to ${newestFormat}), so ` +
        `players need ${newestFormat} or later.`
    );
  }
  return UpgradeContext.newest(required);
}

async function buildReport(ctx: UpgradeContext, dryRun: boolean): Promise<IUpgradeReport> {
  // Selected areas, plus any area that recorded a finding (scripts can update world pack references).
  const ids = UPGRADE_AREAS.map((a) => a.id).filter(
    (id) => ctx.options.areas.includes(id) || ctx.findings.some((f) => f.area === id)
  );
  const areas: IUpgradeAreaSummary[] = ids.map((id) => {
    const counts = Object.fromEntries(UPGRADE_FINDING_KINDS.map((k) => [k, 0])) as IUpgradeAreaSummary["counts"];
    for (const f of ctx.findings) if (f.area === id) counts[f.kind]++;
    return { id, counts };
  });
  const changedFiles = ctx.changedPaths().sort();
  const checklist = Array.from(ctx.checklist);
  if (changedFiles.length) {
    checklist.push("Run mct validate on the upgraded copy and fix any new errors before sharing it.");
  }
  return {
    target: ctx.options.target,
    areas,
    detected: ctx.detected,
    minimumClientVersion: await minimumClientVersion(ctx),
    fileCount: ctx.files.length,
    changedFiles,
    findings: ctx.findings,
    playtestChecklist: checklist,
    notes: ctx.notes,
    dryRun,
  };
}

async function writeOutput(
  ctx: UpgradeContext,
  destination: IUpgradeDestination,
  emptyFolders: string[],
  report: IUpgradeReport
) {
  const encoder = new TextEncoder();
  try {
    for (const folder of emptyFolders) await destination.createFolder(folder);
    for (const path of ctx.files) {
      const text = ctx.writes.get(path);
      const bytes = ctx.byteWrites.get(path);
      if (bytes) await destination.writeFile(path, bytes);
      else if (text === undefined) await destination.copyFile(path);
      else await destination.writeFile(path, encoder.encode(text));
    }
    await destination.writeFile(REPORT_JSON_NAME, encoder.encode(JSON.stringify(report, null, 2) + "\n"));
    await destination.writeFile(REPORT_MARKDOWN_NAME, encoder.encode(formatReportMarkdown(report)));
  } catch (e) {
    if (e instanceof UpgradeInputError) throw e;
    throw new UpgradeWriteError(e);
  }
}

/**
 * Plan (dryRun) or apply an upgrade of `source`. Apply writes a full upgraded copy to run.destination,
 * which must be empty. The source is only read.
 */
export async function upgradeContent(
  source: IUpgradeSource,
  options: IUpgradeOptions,
  run: IUpgradeRunOptions
): Promise<IUpgradeReport> {
  if (!run.dryRun && !run.destination) {
    throw new UpgradeInputError("An output folder is required to apply an upgrade.", "output");
  }

  const ctx = new UpgradeContext(source, { ...options, areas: resolveAreas(options.areas) });
  const listing = await source.list();
  const previousReports = await findPreviousReports(source, listing.files);
  try {
    await ctx.index(listing.files.filter((p) => !previousReports.includes(p)));
  } catch (e) {
    if (e instanceof UpgradeContextError) throw new UpgradeInputError(e.message, "input");
    throw e;
  }
  if (!ctx.packs.length) {
    throw new UpgradeInputError(
      "No packs found. mct upgrade works on folders that contain behavior packs, resource packs, or world " +
        "templates (each with a manifest.json), such as an add-on, a project, or a world with packs inside.",
      "input"
    );
  }

  const leftOutFolders = listing.leftOut.filter((p) => p.endsWith("/"));
  const leftOutFiles = listing.leftOut.filter((p) => !p.endsWith("/"));
  if (leftOutFolders.length) {
    ctx.notes.push(`Not part of the copy: ${listPaths(leftOutFolders)} (.git and node_modules folders).`);
  }
  if (leftOutFiles.length) {
    ctx.notes.push(
      `Not part of the copy: ${listPaths(leftOutFiles)}. It lets MCP tools write images in its folder, and ` +
        "that permission was given for the input, not the copy."
    );
  }
  if (previousReports.length) {
    ctx.notes.push(
      `The copy gets this report in place of the previous upgrade report (${previousReports.join(", ")}).`
    );
  }

  detectPackVersions(ctx);
  await runAreas(ctx);
  const report = await buildReport(ctx, run.dryRun);
  if (!run.dryRun && run.destination) {
    await writeOutput(ctx, run.destination, listing.emptyFolders, report);
  }
  return report;
}
