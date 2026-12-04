// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Human-only validation projection. Raw items, suite cardinality, reports and JSON v1 are
 * untouched: v1 counts failed-check summaries as errors, whereas this view counts underlying
 * findings. A failed check without an underlying error remains visible. Missing file paths
 * stay project-level; neither file attribution nor fix eligibility is inferred from prose.
 * Cached indexes can violate their numeric TypeScript type; escape their display text too.
 * World-command findings keep the full offending command in item.c, not the message/data.
 */
import IInfoItemData, { InfoItemType } from "../../../info/IInfoItemData";
import IProjectMetaState from "../../../info/IProjectMetaState";
import ProjectInfoSet from "../../../info/ProjectInfoSet";
import {
  engineVersionCommandsNote,
  isEngineVersionHeldForCommands,
  MinEngineVersionManagerTest,
} from "../../../manager/MinEngineVersionManager";
import IProjectStartInfo from "../../IProjectStartInfo";
import { escapeControlCharacters } from "../../core/CommandLineHelp";
import { ICommandContext } from "../../core/ICommandContext";
import ValidationTaskResult from "./ValidationTaskResult";
import { Tests as ManifestTests } from "../../../info/projectGenerators/checkManifest/CheckManifestData";
import { colorCodesFor } from "../../core/Logger";
import { resolveHelpWidth, wrap } from "../../core/CommandHelpWriter";

const OUTPUT_STYLES = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  error: "\x1b[31m",
  warning: "\x1b[33m",
  suggestion: "\x1b[36m",
};

type OutputContext = Pick<ICommandContext, "log" | "quiet" | "verbose" | "projectCount"> & {
  validation: Pick<ICommandContext["validation"], "warnOnly">;
};

export interface ValidationProjectResult {
  project: IProjectStartInfo;
  results: ValidationTaskResult[];
}

export interface ValidationFinding {
  item: IInfoItemData;
  message: string;
}

/** Escape only untrusted text, before the logger adds any trusted formatting. */
export function validationDisplayText(text: string): string {
  return escapeControlCharacters(text)
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/[\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function severityOrder(item: IInfoItemData): number {
  switch (item.iTp) {
    case InfoItemType.internalProcessingError:
      return 0;
    case InfoItemType.error:
    case InfoItemType.testCompleteFail:
      return 1;
    case InfoItemType.warning:
      return 2;
    default:
      return 3;
  }
}

export function validationFindings(meta: IProjectMetaState): ValidationFinding[] {
  const items = meta.infoSetData?.items ?? [];
  const summarized = new Set(
    items
      .filter((item) => item.iTp === InfoItemType.error || item.iTp === InfoItemType.internalProcessingError)
      .map((item) => item.gId)
  );
  return items
    .filter(
      (item) =>
        item.iTp === InfoItemType.error ||
        item.iTp === InfoItemType.warning ||
        item.iTp === InfoItemType.recommendation ||
        item.iTp === InfoItemType.internalProcessingError ||
        (item.iTp === InfoItemType.testCompleteFail && !summarized.has(item.gId))
    )
    .map((item) => ({
      item,
      message:
        item.gId === "MINENGINEVER" &&
        item.gIx === MinEngineVersionManagerTest.noPackManifestFound &&
        meta.infoSetData.info &&
        "fileCount" in meta.infoSetData.info &&
        meta.infoSetData.info.fileCount === 0 &&
        !items.some((candidate) => candidate.iTp === InfoItemType.internalProcessingError)
          ? "No add-on found in this empty folder. Use -i to select an add-on folder, or see `mct help create` to start one."
          : findingMessage(meta, item),
    }))
    .sort(
      (a, b) =>
        compare(a.item.p ?? "", b.item.p ?? "") ||
        severityOrder(a.item) - severityOrder(b.item) ||
        compare(a.item.gId, b.item.gId) ||
        a.item.gIx - b.item.gIx ||
        compare(a.message, b.message)
    );
}

/** Held rules whose pack needs its min_engine_version lowered rather than raised. */
const LOWER_RULES = new Set<number>([
  MinEngineVersionManagerTest.behaviorPackMinEngineVersionMajorHigherThanCurrent,
  MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorHigherThanCurrent,
]);

/**
 * A saved report is reused without --force, so a held finding can end with engineVersionCommandsNote's earlier
 * wording, which put playtesting before the version change. Swap in the current note; other text stays as it is.
 */
function withCurrentCommandsNote(item: IInfoItemData, message: string | undefined) {
  if (!message || !isEngineVersionHeldForCommands(item)) return message;
  const change = LOWER_RULES.has(item.gIx) ? "lower" : "raise";
  const earlier =
    `. This pack has commands (in ${item.c}), and min_engine_version also sets the command version they run at, ` +
    `so ${change === "raise" ? "raising" : "lowering"} it can change what they do. Update the commands for the new ` +
    `version and playtest them, then ${change} min_engine_version by hand.`;
  return message.endsWith(earlier)
    ? message.slice(0, -earlier.length) + ". " + engineVersionCommandsNote(item.c!, change)
    : message;
}

function findingMessage(meta: IProjectMetaState, item: IInfoItemData): string {
  const original = withCurrentCommandsNote(item, ProjectInfoSet.getEffectiveMessageFromData(meta.infoSetData, item));
  if (
    item.gId === "MINENGINEVER" &&
    item.gIx === MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorLowerThanCurrent
  ) {
    // This legacy rule stores its target version only in its message, not in data. Recognize
    // only its exact template; unknown wording stays verbatim rather than guessing a target.
    // A pack with commands gets the template plus engineVersionCommandsNote; without the
    // note its wording is unknown and also stays verbatim.
    const held = isEngineVersionHeldForCommands(item);
    const suffix = held ? ". " + engineVersionCommandsNote(item.c!) : "";
    const template = !held ? original : original?.endsWith(suffix) ? original.slice(0, -suffix.length) : undefined;
    const versions = template?.match(
      /^Behavior pack manifest \((\d+\.\d+\.\d+)\) has a lower minor version number compared to the expected version \((\d+\.\d+\.\d+)\) or its previous minor version$/
    );
    if (versions && held) {
      return (
        `This behavior pack requires Minecraft ${versions[1]}; this check targets ${versions[2]} or its previous minor release. ` +
        `Don't raise min_engine_version yet: this pack has commands (in ${item.c}), and min_engine_version also sets the command version they run at, so raising it can change what they do. ` +
        "Update the commands for the new version and raise min_engine_version by hand in the same change, since the " +
        "new syntax doesn't load at the old version, then playtest them."
      );
    }
    if (versions) {
      return (
        `This behavior pack requires Minecraft ${versions[1]}; this check targets ${versions[2]} or its previous minor release. ` +
        "Consider updating min_engine_version. This raises the minimum Minecraft version players need."
      );
    }
  }
  if (item.gId === "CHKMANIF") {
    if (item.gIx === ManifestTests.InvalidFormatVersion.id && item.d === 1) {
      return "This manifest uses format_version 1. Update it to format_version 2 for current Minecraft content.";
    }
    if (item.gIx === ManifestTests.MinEngineVersionTooHigh.id && Array.isArray(item.d)) {
      return `min_engine_version ${item.d.join(".")} requires manifest format_version 2 or later. Update format_version.`;
    }
  }
  return (
    (original ?? "Validation check failed.") +
    (item.d !== undefined && item.d !== "" ? ": " + String(item.d) : "") +
    // A held finding's message already names its command file.
    (item.c && !isEngineVersionHeldForCommands(item) ? ` [in ${item.c}]` : "")
  );
}

/**
 * Only the lower-minor behavior-pack rule is enabled initially: its exact updater and
 * before/fix/revalidate behavior are covered by the CLI regression fixture. Other rules
 * in this generator include higher versions that the CLI deliberately will not lower.
 * A pack with commands never gets the update: raising its version can change what they do.
 */
export function hasMinEngineUpdate(finding: ValidationFinding): boolean {
  return (
    finding.item.gId === "MINENGINEVER" &&
    finding.item.gIx === MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorLowerThanCurrent &&
    (finding.item.iTp === InfoItemType.recommendation || finding.item.iTp === InfoItemType.error) &&
    !!finding.item.p?.endsWith("/manifest.json") &&
    !isEngineVersionHeldForCommands(finding.item)
  );
}

export function minEngineUpdateCommand(project: IProjectStartInfo, platform = process.platform): string | undefined {
  // Package edits have different persistence semantics. Offer only the proven folder path.
  const target = !project.localFilePath && !project.accessoryFiles?.length && project.localFolderPath;
  if (!target || validationDisplayText(target) !== target) return undefined;
  // PowerShell recognizes typographic single quotes even inside an ASCII-quoted literal.
  const quoted =
    platform === "win32"
      ? "'" + target.replace(/['\u2018-\u201b]/g, (quote) => quote + quote) + "'"
      : "'" + target.replace(/'/g, "'\\''") + "'";
  return `mct fix setnewestminengineversion -i ${quoted} --single`;
}

function label(item: IInfoItemData): string {
  switch (item.iTp) {
    case InfoItemType.internalProcessingError:
      return "Validation could not finish";
    case InfoItemType.warning:
      return "Warning";
    case InfoItemType.recommendation:
      return "Suggestion";
    default:
      return "Error";
  }
}

/** Wrap escaped prose before adding ANSI; leave indivisible words (paths/URLs) intact. */
export function formatValidationMessage(prefix: string, message: string, width: number): string {
  const firstIndent = `  ${prefix}: `;
  if (width - firstIndent.length < 24) {
    return (
      firstIndent.trimEnd() +
      "\n" +
      wrap(message, width - 4)
        .map((line) => "    " + line)
        .join("\n")
    );
  }
  const hangingIndent = " ".repeat(firstIndent.length);
  return wrap(message, width - firstIndent.length)
    .map((line, index) => (index === 0 ? firstIndent : hangingIndent) + line)
    .join("\n");
}

function renderFindings(context: OutputContext, title: string, findings: ValidationFinding[]) {
  for (const level of ["error", "warn", "info"] as const) {
    const stream = level === "error" ? process.stderr : process.stdout;
    const styles = colorCodesFor(stream, OUTPUT_STYLES);
    const width = resolveHelpWidth(stream.columns);
    const groups = new Map<string, string[]>();
    for (const { item, message } of findings) {
      const isError = severityOrder(item) <= 1;
      const destination = isError ? (context.validation.warnOnly ? "warn" : "error") : "info";
      if (level !== destination || (context.quiet && level !== "error")) continue;

      const file = item.p ? item.p.replace(/^\//, "") : "Project (no file supplied by this check)";
      const lines = groups.get(file) ?? [];
      const id = context.verbose
        ? ` [${validationDisplayText(item.gId)}:${validationDisplayText(String(item.gIx))}]`
        : "";
      const prefix = level === "warn" ? "Warning" : label(item);
      const processing =
        level === "warn" && item.iTp === InfoItemType.internalProcessingError ? "Validation could not finish: " : "";
      const color =
        level === "error"
          ? styles.error
          : level === "warn" || item.iTp === InfoItemType.warning
            ? styles.warning
            : styles.suggestion;
      const formatted = formatValidationMessage(prefix + id, processing + validationDisplayText(message), width);
      lines.push(
        formatted.replace(`  ${prefix}${id}:`, () => `  ${styles.bold}${color}${prefix}${id}:${styles.reset}`)
      );
      groups.set(file, lines);
    }
    for (const [file, lines] of groups) {
      // Reset the logger's severity color at the heading so prose remains neutral and easy to scan.
      const text =
        `${styles.reset}${styles.bold}${title} / ${validationDisplayText(file)}${styles.reset}\n` +
        `${lines.join("\n\n")}\n`;
      context.log[level](text);
    }
  }
}

export function writeValidationFindings(context: OutputContext, projects: ValidationProjectResult[]): void {
  const records = projects.flatMap(({ project, results }) =>
    results.map((meta) => ({ project, meta, findings: validationFindings(meta), multipleSuites: results.length > 1 }))
  );
  const all = records.flatMap((record) => record.findings);
  const errors = all.filter(
    ({ item }) => item.iTp === InfoItemType.error || item.iTp === InfoItemType.testCompleteFail
  ).length;
  const warnings = all.filter(({ item }) => item.iTp === InfoItemType.warning).length;
  const suggestions = all.filter(({ item }) => item.iTp === InfoItemType.recommendation).length;
  const incomplete =
    projects.length !== context.projectCount ||
    projects.some(({ results }) => !results.length || results.some((meta) => !meta.infoSetData?.items)) ||
    all.some(({ item }) => item.iTp === InfoItemType.internalProcessingError);
  const scope =
    `${context.projectCount} project${context.projectCount === 1 ? "" : "s"}` +
    (records.length > projects.length ? `, ${records.length} suite results` : "");
  const styles = colorCodesFor(process.stdout, OUTPUT_STYLES);
  const count = (value: number, noun: string, color: string) =>
    `${value > 0 ? styles.bold + color : styles.dim}${value} ${noun}${value === 1 ? "" : "s"}${styles.reset}`;
  const counts = [
    count(errors, "error", styles.error),
    count(warnings, "warning", styles.warning),
    count(suggestions, "suggestion", styles.suggestion),
  ].join(", ");
  context.log.data(
    `${incomplete && context.validation.warnOnly ? "Validation incomplete. " : ""}` +
      `${styles.bold}Validation findings:${styles.reset} ${counts} (${scope}).` +
      `${context.validation.warnOnly ? " --warn-only is enabled." : ""}${context.quiet ? "" : "\n"}`
  );
  if (incomplete && !context.validation.warnOnly) {
    context.log.error("Validation incomplete. Review the processing errors; these findings are not a complete result.");
  }

  const optionalUpdates = new Map<IProjectStartInfo, string | undefined>();
  for (const { project, meta, findings, multipleSuites } of records) {
    const title =
      validationDisplayText(project.ctorProjectName) +
      (multipleSuites ? ` (${ProjectInfoSet.getSuiteString(meta.suite ?? 0)} suite)` : "");
    renderFindings(context, title, findings);

    if (context.verbose && !context.quiet) {
      const shown = new Set(findings.map((finding) => finding.item));
      for (const item of meta.infoSetData?.items ?? []) {
        if (shown.has(item)) continue;
        context.log.verbose(
          `${title} [${validationDisplayText(item.gId)}:${validationDisplayText(String(item.gIx))}]: ` +
            validationDisplayText(ProjectInfoSet.getEffectiveMessageFromData(meta.infoSetData, item) ?? "")
        );
      }
    }

    if (!context.quiet && meta.writtenArtifacts?.length && findings.some(hasMinEngineUpdate)) {
      // Suite records share the selected project object; names alone are not unique targets.
      optionalUpdates.set(project, minEngineUpdateCommand(project));
    }
  }
  for (const [project, command] of optionalUpdates) {
    const title = validationDisplayText(project.ctorProjectName);
    if (command) {
      context.log.info(
        `${styles.bold}${title}: Optional update for the older behavior-pack min_engine_version.${styles.reset}\n` +
          wrap(
            "This edits manifests across this project and raises the minimum Minecraft version. " +
              "It leaves behavior packs that have commands unchanged. Commit your changes first.",
            resolveHelpWidth(process.stdout.columns) - 2
          )
            .map((line) => "  " + line)
            .join("\n") +
          "\n\n" +
          "  Command (PowerShell on Windows; sh elsewhere):\n" +
          `  ${styles.suggestion}${command}${styles.reset}\n`
      );
    } else {
      context.log.info(
        `${title}: No copyable update command is available for this input. Edit min_engine_version manually.`
      );
    }
  }
}

export function writeValidationArtifacts(
  context: Pick<ICommandContext, "log" | "quiet" | "projectCount">,
  projects: ValidationProjectResult[],
  aggregatedArtifacts: string[],
  incompleteAggregation = false
): void {
  if (context.quiet) return;
  const incomplete =
    incompleteAggregation ||
    projects.length !== context.projectCount ||
    projects.some(({ results }) => !results.length || results.some((meta) => meta.writtenArtifacts === undefined));
  const paths = [
    ...new Set([
      ...projects.flatMap(({ results }) => results.flatMap((meta) => meta.writtenArtifacts ?? [])),
      ...aggregatedArtifacts,
    ]),
  ].sort(compare);
  if (paths.length) {
    const styles = colorCodesFor(process.stdout, OUTPUT_STYLES);
    context.log.info(
      `${styles.bold}Reports and indexes written:${styles.reset}\n` +
        paths.map((file) => "  " + validationDisplayText(file)).join("\n")
    );
  } else if (!incomplete) {
    context.log.info("No reports or indexes were written by this run.");
  }
  if (incomplete) {
    context.log.info(
      "Artifact status is incomplete: additional reports or indexes may have been written, but their paths could not be confirmed."
    );
  }
}
