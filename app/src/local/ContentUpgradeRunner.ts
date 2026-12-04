// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Runs a content upgrade (../upgrade/ContentUpgrader.ts) on folders on disk, for `mct upgrade` and the
 * `upgradeContent` MCP tool, so both share these path rules.
 *
 * Path rules:
 *   - The input must be a folder. Packaged files (.mcworld, .mcaddon, .mcpack, .zip) must be extracted first.
 *   - Applying writes a copy: the output must be empty or missing, and must not be the input or inside
 *     it. That's checked on real paths: the input and the output's nearest existing folder are resolved
 *     through symbolic links, then compared by path (ignoring case on Windows and macOS, whose file
 *     systems usually do) and by file identity (device and inode of each folder above the output), so
 *     neither a link, a different letter case, nor a name such as `..upgraded` can put the copy inside
 *     the input.
 *   - Nothing is created until the paths pass.
 *
 * Writing: the output is claimed on the upgrade's first write, after everything is planned, so input the
 * upgrade refuses creates nothing. Planning can take a while, so claiming checks the paths again before it
 * creates the output (and missing folders above it) if needed, and a hidden staging folder inside it
 * (.mct-upgrade-partial-<random>), on the output's own file system. Every later write, and publishing, first
 * checks that the output and the staging folder are still the same folders (path and identity) outside the
 * input, and a missing staging folder is never recreated. Publishing then moves the entries up,
 * upgrade-report.md last, never replacing anything (moveWithoutReplacing), and the staging folder is
 * removed. The output keeps its own permissions, a mount point works, and nothing is written outside the
 * output. A failed or interrupted run removes the staging folder and the folders it created, but only while
 * each is still the folder it created; publishing refuses an output something else wrote to, so two runs
 * can't merge. A failure after entries started moving leaves an incomplete copy without upgrade-report.md,
 * and the error says so. A staging folder that can't be removed (Windows antivirus, for example) is
 * reported, because it holds a second copy of some files.
 *
 * Node has no directory-relative file calls, so a folder that's swapped for a link between a check and the
 * write after it could still redirect that write; checking before every write keeps that window small.
 *
 * Network: with useNetwork false (the CLI passes false for --dry-run, --offline, and --isolated), the
 * target is checked against the Minecraft version bundled with Creator Tools and script modules are left
 * for review, so the run makes no requests.
 */

import * as fs from "fs";
import * as path from "path";
import Database from "../minecraft/Database";
import { FileSystemUpgradeDestination, FileSystemUpgradeSource } from "./FileSystemUpgradeFiles";
import {
  REPORT_JSON_NAME,
  REPORT_MARKDOWN_NAME,
  UpgradeInputError,
  UpgradeWriteError,
  upgradeContent,
} from "../upgrade/ContentUpgrader";
import { getLatestStableVersion, resolveUpgradeTarget } from "../upgrade/UpgradeTargets";
import { IUpgradeReport, UpgradeAreaId } from "../upgrade/UpgradeTypes";

export interface IContentUpgradeRequest {
  inputPath: string;
  /** Required unless dryRun. */
  outputPath?: string;
  /** "latest" (default) or a stable version. */
  to?: string;
  /** Empty or missing means every area. */
  areas?: UpgradeAreaId[];
  includeBaseGameVersion?: boolean;
  dryRun: boolean;
  /** Look up the latest Minecraft version and script module versions online. */
  useNetwork: boolean;
}

export interface IContentUpgradeResult {
  report: IUpgradeReport;
  /** For a dry run given an output path: why applying to it would be refused. */
  outputProblem?: string;
  /** Absolute input folder, resolved through symbolic links. */
  inputPath: string;
  /** Absolute output folder, when applied. */
  outputPath?: string;
  /** Absolute paths of upgrade-report.md and upgrade-report.json, when applied. */
  reportPaths?: { markdown: string; json: string };
  /** The staging folder, when it couldn't be removed after the copy was published. */
  leftoverFolder?: string;
}

const PACKAGE_EXTENSIONS = [".mcworld", ".mcaddon", ".mcpack", ".mctemplate", ".zip"];

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

/** The staging folder's name inside the output, while the copy is built. */
const STAGING_PREFIX = ".mct-upgrade-partial-";

/** True when `child` is `parent` or inside it, comparing resolved paths segment by segment. */
export function isSameOrInside(parent: string, child: string): boolean {
  let a = path.resolve(parent);
  let b = path.resolve(child);
  if (CASE_INSENSITIVE) {
    // macOS drives formatted HFS+ store names decomposed, so compare normalized names too.
    a = a.normalize("NFC").toLowerCase();
    b = b.normalize("NFC").toLowerCase();
  }
  const relative = path.relative(a, b);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

/** True when `folder`, or a folder above it, is the same file system object as `input`. */
function isWithinByIdentity(input: string, folder: string): boolean {
  const target = fs.statSync(input, { bigint: true });
  let current = folder;
  for (;;) {
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(current, { bigint: true });
    } catch {
      // A folder above that can't be read can't be the input, which was just read.
      return false;
    }
    if (stat.ino !== BigInt(0) && stat.dev === target.dev && stat.ino === target.ino) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** True when there's an entry at the path, including a symbolic link whose target is missing. */
function entryExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/** The nearest entry at or above `target` that exists, and the path below it that doesn't. */
function splitExisting(target: string): { existing: string; missing: string[] } {
  const missing: string[] = [];
  let current = target;
  while (!entryExists(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  return { existing: current, missing };
}

export interface ICheckedUpgradePaths {
  /** The input folder, resolved through symbolic links. */
  input: string;
  /** The output folder, its existing part resolved through symbolic links; undefined for a dry run. */
  output?: string;
  /** The output's nearest existing folder (the output itself when it exists), resolved through symbolic links. */
  outputExisting?: string;
}

/** Throws UpgradeInputError when the paths break the rules in the file header. Creates nothing. */
export function checkUpgradePaths(
  inputPath: string,
  outputPath: string | undefined,
  dryRun: boolean
): ICheckedUpgradePaths {
  const resolvedInput = path.resolve(inputPath);
  if (!fs.existsSync(resolvedInput)) {
    throw new UpgradeInputError(`The input folder doesn't exist: ${resolvedInput}`, "input");
  }
  if (!fs.statSync(resolvedInput).isDirectory()) {
    const ext = path.extname(resolvedInput).toLowerCase();
    if (PACKAGE_EXTENSIONS.includes(ext)) {
      throw new UpgradeInputError(
        `${path.basename(resolvedInput)} is a packaged file. Extract it to a folder (it's a zip archive), then upgrade that folder.`,
        "input"
      );
    }
    throw new UpgradeInputError(`The input must be a folder: ${resolvedInput}`, "input");
  }
  const input = fs.realpathSync.native(resolvedInput);
  if (dryRun) return { input };

  if (!outputPath) {
    throw new UpgradeInputError("Choose an output folder for the upgraded copy. The input is never changed.", "output");
  }
  const resolvedOutput = path.resolve(outputPath);
  const { existing, missing } = splitExisting(resolvedOutput);
  let realExisting: string;
  try {
    realExisting = fs.realpathSync.native(existing);
  } catch (e) {
    throw new UpgradeInputError(
      `The output path can't be resolved (${e instanceof Error ? e.message : String(e)}): ${resolvedOutput}`,
      "output"
    );
  }
  if (missing.length && !fs.statSync(realExisting).isDirectory()) {
    throw new UpgradeInputError(`The output path goes through a file, not a folder: ${existing}`, "output");
  }
  const output = path.join(realExisting, ...missing);

  if (isSameOrInside(input, output) || isWithinByIdentity(input, realExisting)) {
    throw new UpgradeInputError(
      `The output folder must be outside the input folder, because the upgrade writes a separate copy: ${resolvedOutput}`,
      "output"
    );
  }
  if (!missing.length) {
    if (!fs.statSync(output).isDirectory()) {
      throw new UpgradeInputError(`The output path is a file, not a folder: ${resolvedOutput}`, "output");
    }
    if (fs.readdirSync(output).length > 0) {
      throw new UpgradeInputError(
        `The output folder isn't empty. Choose an empty or new folder: ${resolvedOutput}`,
        "output"
      );
    }
  }
  return { input, output, outputExisting: realExisting };
}

/** True when the two paths name the same location (ignoring case on Windows and macOS). */
function samePath(a: string, b: string) {
  return isSameOrInside(a, b) && isSameOrInside(b, a);
}

interface IFolderIdentity {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}

/** The entry's identity (not following a link), or undefined when there's nothing there. */
function identityOf(target: string): IFolderIdentity | undefined {
  try {
    const stat = fs.lstatSync(target, { bigint: true });
    return { dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs };
  } catch {
    return undefined;
  }
}

/**
 * How the entry at `target` compares with a recorded identity: "owned" when the device and a nonzero inode
 * (or, without inode numbers, a nonzero creation time) match on both; "other" when they provably differ;
 * "unknown" when neither identifier is available on both; "missing" when there's nothing there.
 */
function ownership(target: string, recorded: IFolderIdentity | undefined): "owned" | "other" | "unknown" | "missing" {
  let current: IFolderIdentity;
  try {
    const stat = fs.lstatSync(target, { bigint: true });
    current = { dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs };
  } catch (e) {
    // Only "not found" means it's gone; a stat that's refused says nothing about it.
    const code = errorCode(e);
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
  }
  if (!recorded || current.dev !== recorded.dev) return "other";
  const zero = BigInt(0);
  if (current.ino !== zero && recorded.ino !== zero) return current.ino === recorded.ino ? "owned" : "other";
  if (current.birthtimeNs !== zero && recorded.birthtimeNs !== zero) {
    return current.birthtimeNs === recorded.birthtimeNs ? "owned" : "other";
  }
  return "unknown";
}

/** True unless the entry is missing or provably not the recorded one; enough to keep writing, not to delete. */
function mayBeSame(target: string, recorded: IFolderIdentity | undefined) {
  const result = ownership(target, recorded);
  return result === "owned" || result === "unknown";
}

/**
 * True when a folder created at `requested` now resolves to `real` only because Windows drops trailing
 * dots and spaces from path segments.
 */
function isSameAfterWindowsNaming(requested: string, real: string) {
  if (process.platform !== "win32") return false;
  const trim = (p: string) =>
    path
      .resolve(p)
      .split(path.sep)
      .map((segment) => segment.replace(/[. ]+$/, ""))
      .join(path.sep);
  return samePath(trim(requested), trim(real));
}

function realPathOrUndefined(target: string) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return undefined;
  }
}

/** The output being written: the staging folder inside it, and the folders this run created. */
export interface IOutputClaim {
  /** The input folder, resolved through symbolic links. */
  input: string;
  output: string;
  /** The output's identity once it exists, so later writes and publishing can tell it's the same folder. */
  identity?: IFolderIdentity;
  staging?: string;
  stagingIdentity?: IFolderIdentity;
  /** Folders this run created, outermost first, so cleanup can remove them if they're still empty. */
  createdFolders: { path: string; identity?: IFolderIdentity }[];
  /** Entries already in the output; after the first, a failure leaves a partial copy. */
  published: string[];
  /** The staging folder, when it couldn't be removed. */
  leftover?: string;
}

function movedOrReplaced(claim: IOutputClaim) {
  return new UpgradeInputError(
    `The output folder was moved or replaced while the upgrade ran: ${claim.output}`,
    "output"
  );
}

/**
 * Throws unless the output and its staging folder are still the folders this run claimed and created, at
 * the same real paths, outside the input.
 */
function checkClaim(claim: IOutputClaim) {
  const output = realPathOrUndefined(claim.output);
  const staging = claim.staging ? realPathOrUndefined(claim.staging) : undefined;
  if (
    !output ||
    !staging ||
    !samePath(output, claim.output) ||
    !mayBeSame(output, claim.identity) ||
    isWithinByIdentity(claim.input, output) ||
    !samePath(staging, claim.staging!) ||
    !mayBeSame(staging, claim.stagingIdentity)
  ) {
    throw movedOrReplaced(claim);
  }
}

/**
 * Checks the paths again (`recheck` is checkUpgradePaths for the same request), then creates the output (and
 * any missing folders above it) if it's missing, and a staging folder inside it. Records everything it
 * creates on the claim before the next step, so cleanup can undo a failure partway. Throws
 * UpgradeInputError if the paths no longer pass or the output stopped being empty since it was checked.
 */
function claimOutput(claim: IOutputClaim, recheck: () => ICheckedUpgradePaths): string {
  const paths = recheck();
  if (paths.input !== claim.input || !paths.output || !samePath(paths.output, claim.output)) {
    throw movedOrReplaced(claim);
  }
  const missing: string[] = [];
  for (let folder = claim.output; !fs.existsSync(folder); folder = path.dirname(folder)) {
    if (path.dirname(folder) === folder) break;
    missing.unshift(folder);
  }
  for (const folder of missing) {
    try {
      fs.mkdirSync(folder);
      claim.createdFolders.push({ path: folder, identity: identityOf(folder) });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  const real = fs.realpathSync.native(claim.output);
  if (
    !(samePath(real, claim.output) || isSameAfterWindowsNaming(claim.output, real)) ||
    isSameOrInside(claim.input, real) ||
    isWithinByIdentity(claim.input, real)
  ) {
    throw movedOrReplaced(claim);
  }
  // Windows can name a new folder differently (dropping a trailing dot or space), so keep the real path.
  claim.output = real;
  claim.identity = identityOf(real);
  if (fs.readdirSync(claim.output).length) {
    throw new UpgradeInputError(
      `The output folder isn't empty. Choose an empty or new folder: ${claim.output}`,
      "output"
    );
  }
  claim.staging = fs.mkdtempSync(path.join(claim.output, STAGING_PREFIX));
  claim.stagingIdentity = identityOf(claim.staging);
  return claim.staging;
}

/**
 * The folder the next write goes into. Claims the output on the first write; on every later one, checks
 * that the claim still holds (checkClaim), so a moved or replaced output or staging folder stops the run
 * and a missing staging folder is never recreated.
 */
export function outputRoot(claim: IOutputClaim, recheck: () => ICheckedUpgradePaths): string {
  if (!claim.staging) return claimOutput(claim, recheck);
  checkClaim(claim);
  return claim.staging;
}

function errorCode(e: unknown) {
  return (e as NodeJS.ErrnoException).code;
}

/** Retries briefly while Windows antivirus or indexing holds a just-written file open. */
async function withRetry(action: () => void) {
  for (let attempt = 0; ; attempt++) {
    try {
      action();
      return;
    } catch (e) {
      const code = errorCode(e);
      if (attempt >= 10 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw e;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

/**
 * Puts one entry from staging into the output without ever replacing something already there. A file is
 * hard-linked (or, where links aren't supported, copied with COPYFILE_EXCL); both fail if the target
 * exists, and the staging name is removed with the staging folder. A folder is renamed, which never
 * replaces a folder that has contents.
 */
async function moveWithoutReplacing(from: string, to: string, checkFirst: () => void) {
  if (fs.lstatSync(from).isDirectory()) {
    await withRetry(() => {
      checkFirst();
      if (entryExists(to)) throw new Error(`${to} appeared while the upgrade ran.`);
      fs.renameSync(from, to);
    });
    return;
  }
  checkFirst();
  try {
    fs.linkSync(from, to);
  } catch (e) {
    if (errorCode(e) === "EEXIST") throw new Error(`${to} appeared while the upgrade ran.`);
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

/**
 * Moves the finished copy from the staging folder up into the output, upgrade-report.md last, so an output
 * without it is incomplete. Throws if the output was moved or replaced, or anything else appeared in it,
 * while the upgrade ran.
 */
export async function publish(claim: IOutputClaim) {
  checkClaim(claim);
  const staging = claim.staging!;
  const stagingName = path.basename(staging);
  const others = fs.readdirSync(claim.output).filter((name) => name !== stagingName);
  if (others.length) {
    throw new Error(`Something else wrote to ${claim.output} while the upgrade ran (${others[0]}).`);
  }
  const entries = fs.readdirSync(staging).sort((a, b) => {
    if (a === REPORT_MARKDOWN_NAME) return 1;
    if (b === REPORT_MARKDOWN_NAME) return -1;
    return 0;
  });
  for (const name of entries) {
    await moveWithoutReplacing(path.join(staging, name), path.join(claim.output, name), () => checkClaim(claim));
    claim.published.push(name);
  }
}

/**
 * Removes what's left of the staging folder, and folders this run created that are still empty, but only
 * while each is still the folder this run created. Sets claim.leftover when the staging folder couldn't be
 * removed.
 */
export function releaseOutput(claim: IOutputClaim) {
  claim.leftover = undefined;
  if (claim.staging) {
    if (ownership(claim.staging, claim.stagingIdentity) === "owned") {
      try {
        fs.rmSync(claim.staging, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Reported through claim.leftover.
      }
    }
    // Still there, and not provably someone else's: it couldn't be removed, or ownership couldn't be verified.
    if (mayBeSame(claim.staging, claim.stagingIdentity)) claim.leftover = claim.staging;
  }
  for (const folder of [...claim.createdFolders].reverse()) {
    if (ownership(folder.path, folder.identity) !== "owned") return;
    try {
      fs.rmdirSync(folder.path);
    } catch {
      // Not empty: a published or partial copy stays, and so do the folders above it.
      return;
    }
  }
}

/**
 * What to tell the creator when writing the copy failed, including any staging folder cleanup left behind.
 * `outputName` is how the caller names the output: -o for the CLI, outputPath for the MCP tool.
 */
export function writeFailureMessage(e: UpgradeWriteError, outputFolder: string | undefined, outputName = "-o"): string {
  const leftover = e.leftoverFolder
    ? ` Its temporary folder is still there: ${e.leftoverFolder}. Check it and delete it, or use a new, empty ${outputName}.`
    : "";
  if (e.published.length) {
    const shown = e.published.slice(0, 5).join(", ") + (e.published.length > 5 ? ", …" : "");
    return (
      `Writing the upgraded copy stopped partway: ${e.message} ${outputFolder} has part of the copy (${shown}) ` +
      `and no upgrade-report.md, so don't use it. Fix the problem, then run the upgrade again with a new, empty ${outputName}.` +
      leftover
    );
  }
  if (leftover) return `Writing the upgraded copy failed: ${e.message}${leftover} Then run the upgrade again.`;
  return (
    `Writing the upgraded copy failed, so nothing was put in ${outputFolder}: ${e.message} ` +
    "Fix the problem, then run the upgrade again."
  );
}

export async function runContentUpgrade(request: IContentUpgradeRequest): Promise<IContentUpgradeResult> {
  const paths = checkUpgradePaths(request.inputPath, request.outputPath, request.dryRun);
  let outputProblem: string | undefined;
  if (request.dryRun && request.outputPath) {
    try {
      checkUpgradePaths(request.inputPath, request.outputPath, false);
    } catch (e) {
      if (!(e instanceof UpgradeInputError)) throw e;
      outputProblem = e.message;
    }
  }
  const target = resolveUpgradeTarget(request.to, await getLatestStableVersion(request.useNetwork));
  const source = new FileSystemUpgradeSource(paths.input);
  const options = {
    target,
    areas: request.areas ?? [],
    includeBaseGameVersion: request.includeBaseGameVersion,
    lookupModule: request.useNetwork ? (name: string) => Database.getModuleDescriptor(name) : undefined,
  };

  if (!paths.output) {
    const report = await upgradeContent(source, options, { dryRun: true });
    return { report, inputPath: paths.input, outputProblem };
  }

  // The output is claimed on the first write, after the upgrade has planned everything, so content it
  // refuses never creates anything there.
  const claim: IOutputClaim = { input: paths.input, output: paths.output, createdFolders: [], published: [] };
  const recheck = () => checkUpgradePaths(request.inputPath, request.outputPath, false);
  const destination = new FileSystemUpgradeDestination(paths.input, () => outputRoot(claim, recheck));
  // Ctrl+C and SIGTERM exit without unwinding, so clean up on exit too.
  const onExit = () => releaseOutput(claim);
  process.once("exit", onExit);
  let report: IUpgradeReport;
  try {
    report = await upgradeContent(source, options, { dryRun: false, destination });
    try {
      await publish(claim);
    } catch (e) {
      throw new UpgradeWriteError(e, claim.published);
    }
  } catch (e) {
    process.removeListener("exit", onExit);
    releaseOutput(claim);
    if (e instanceof UpgradeWriteError) e.leftoverFolder = claim.leftover;
    throw e;
  }
  process.removeListener("exit", onExit);
  releaseOutput(claim);

  return {
    report,
    inputPath: paths.input,
    outputPath: claim.output,
    reportPaths: {
      markdown: path.join(claim.output, REPORT_MARKDOWN_NAME),
      json: path.join(claim.output, ...REPORT_JSON_NAME.split("/")),
    },
    leftoverFolder: claim.leftover,
  };
}
