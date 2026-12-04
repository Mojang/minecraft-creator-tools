// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * UpgradeCommand - `mct upgrade`: upgrade add-on packs to a newer stable Minecraft version, writing a
 * separate copy and a report.
 *
 * The work happens in ../../../upgrade/ContentUpgrader.ts (see its header for what it promises and the
 * flow); ../../../local/ContentUpgradeRunner.ts applies the path rules. This command only parses
 * options and prints results.
 *
 * - The input folder (-i) is never changed. Applying writes a full copy to -o, which must be empty and
 *   outside the input, plus upgrade-report.md and .mct/upgrade-report.json. The command creates -o
 *   itself after checking it (COMMAND_EFFECTS.upgrade.createsOwnOutputFolder), so a refused -o is never
 *   created.
 * - --dry-run (-n) reports what would change and writes nothing. Like --offline, it makes no network
 *   requests: the target is checked against the bundled Minecraft version, and script modules aren't
 *   looked up.
 * - --list prints the areas and the target versions, then exits.
 * - Exit code is 0 even when some content couldn't be upgraded: that content is left unchanged and
 *   reported, so the copy still works. Bad input exits with INIT_ERROR, as does a copy that fails partway.
 */

import { Command } from "commander";
import { ICommandMetadata, CommandBase } from "../../core/ICommand";
import { ICommandContext, ErrorCodes } from "../../core/ICommandContext";
import { TaskType } from "../../ClUtils";
import { escapeControlCharacters } from "../../core/CommandLineHelp";
import { UPGRADE_AREAS } from "../../../upgrade/UpgradeTypes";
import { parseAreaList, UpgradeInputError, UpgradeWriteError } from "../../../upgrade/ContentUpgrader";
import { getLatestStableVersion, MIN_UPGRADE_TARGET, UpgradeTargetError } from "../../../upgrade/UpgradeTargets";
import { formatReportSummary } from "../../../upgrade/UpgradeReport";
import { runContentUpgrade, writeFailureMessage } from "../../../local/ContentUpgradeRunner";

/** upgrade works on the -i folder itself, not on the projects --if or --psw select. */
const SELECTOR_ERROR =
  "mct upgrade works on a folder, so it doesn't use --if or --psw. Extract a package to a folder, then pass " +
  "that folder (or the one pack or project you want) with -i <path>.";
export const SELECTOR_ERROR_CODE = "mct.upgradeSelector";

const FIELD_FLAGS: Record<string, string> = {
  input: "Use -i <path> to choose the content to upgrade.",
  output: "Use -o <path> to choose an empty folder outside the input for the upgraded copy.",
  areas: "Run mct upgrade --list to see the areas.",
};

export class UpgradeCommand extends CommandBase {
  readonly metadata: ICommandMetadata = {
    name: "upgrade",
    description:
      "Upgrades add-on packs to a newer stable Minecraft version in a separate copy. " +
      "Raises engine, format, and script module versions and rewrites old commands in functions and in " +
      "structures' command blocks where that's safe, never changes the input, and writes a report of what " +
      "changed and what to playtest.",
    taskType: TaskType.upgrade,
    aliases: [],
    requiresProjects: false,
    isWriteCommand: true,
    isEditInPlace: false,
    isLongRunning: false,
    category: "Project",
    globalOptionGroups: ["input", "outputFolder", "dryRun", "json"],
    examples: [
      { description: "Preview an upgrade to the latest stable version", command: "mct upgrade -i ./myaddon -n" },
      {
        description: "Upgrade to the latest stable version",
        command: "mct upgrade -i ./myaddon -o ./myaddon-upgraded",
      },
      {
        description: "Upgrade only manifests, to a chosen version",
        command: "mct upgrade -i ./myaddon -o ./upgraded --to 1.21.90 --areas manifests",
      },
      { description: "List the areas and target versions", command: "mct upgrade --list" },
    ],
    learnMore: [
      "A behavior pack's commands and min_engine_version, which sets the command version they run at, change together: only when every command works the same at the target, rewriting old syntax where needed. Otherwise both stay as they are, and the report says which commands need you.",
      "Raising a version can change how content behaves, so read upgrade-report.md in the output folder and playtest the copy.",
      "A dry run, --offline, and --isolated don't use the network, so they check versions against the one bundled with the CLI and leave script modules for review.",
    ],
  };

  configure(cmd: Command): void {
    cmd.option("--to <version>", 'Stable Minecraft version to upgrade to, or "latest".', "latest");
    cmd.option("--areas <list>", "Comma-separated areas to upgrade. Default: all. See --list.");
    cmd.option(
      "--include-base-game-version",
      "Also raise a world template's base_game_version. This changes vanilla behavior such as world generation."
    );
    cmd.option("--list", "List the upgrade areas and target versions, then exit.");
    // Refuse project selectors while parsing, before shared startup opens a --if package or filters projects.
    cmd.hook("preAction", (command) => {
      const globals = command.optsWithGlobals();
      if (globals.inputFile !== undefined || globals.projectStartsWith !== undefined) {
        command.error(`error: ${SELECTOR_ERROR}`, { exitCode: ErrorCodes.INIT_ERROR, code: SELECTOR_ERROR_CODE });
      }
    });
  }

  async execute(context: ICommandContext): Promise<void> {
    this.logStart(context);
    const options = context.commandOptions ?? {};
    const useNetwork = !context.dryRun && !context.isolated;

    // The preAction hook refuses these while parsing; this covers callers that build a context directly.
    if (context.inputFile !== undefined || context.projectStartsWith !== undefined) {
      context.log.error(SELECTOR_ERROR);
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    if (options.list) {
      await this.printList(context, useNetwork);
      this.logComplete(context);
      return;
    }

    try {
      const areas = typeof options.areas === "string" ? parseAreaList(options.areas) : [];
      const result = await runContentUpgrade({
        inputPath: context.inputFolder,
        outputPath: context.outputFolder,
        to: typeof options.to === "string" ? options.to : undefined,
        areas,
        includeBaseGameVersion: Boolean(options.includeBaseGameVersion),
        dryRun: context.dryRun,
        useNetwork,
      });

      if (result.outputProblem) {
        context.log.warn(
          escapeControlCharacters(`Applying to -o ${context.outputFolder} would be refused: ${result.outputProblem}`)
        );
      }
      if (result.leftoverFolder) {
        context.log.warn(
          escapeControlCharacters(
            `The copy is complete, but its temporary folder is still there: ${result.leftoverFolder}. ` +
              "It holds a second copy of some files, so check it and delete it before you use or share the output."
          )
        );
      }
      if (context.json) {
        context.log.data(
          JSON.stringify({
            schemaVersion: "1.0.0",
            command: "upgrade",
            dryRun: context.dryRun,
            input: result.inputPath,
            output: result.outputPath,
            reportFiles: result.reportPaths,
            outputProblem: result.outputProblem,
            leftoverFolder: result.leftoverFolder,
            report: result.report,
          })
        );
      } else {
        if (context.dryRun) {
          context.log.info(
            `Dry run: would upgrade ${escapeControlCharacters(result.inputPath)} to Minecraft ` +
              `${result.report.target.version}. Nothing was written.`
          );
        }
        for (const line of formatReportSummary(result.report)) context.log.info(escapeControlCharacters(line));
        if (result.outputPath && result.reportPaths) {
          context.log.success(`Wrote the upgraded copy to ${escapeControlCharacters(result.outputPath)}`);
          context.log.info(`Read the full report: ${escapeControlCharacters(result.reportPaths.markdown)}`);
        } else {
          context.log.info(
            `To apply it, run the same command with -o <path> and --to ${result.report.target.version} instead ` +
              "of --dry-run. With the network, script modules are checked too."
          );
        }
      }
    } catch (e: unknown) {
      if (e instanceof UpgradeInputError || e instanceof UpgradeTargetError) {
        const hint = e instanceof UpgradeInputError && e.field ? " " + FIELD_FLAGS[e.field] : "";
        const targetHint =
          e instanceof UpgradeTargetError ? " Run mct upgrade --list to see the versions you can upgrade to." : "";
        context.log.error(escapeControlCharacters(e.message) + hint + targetHint);
        context.setExitCode(ErrorCodes.INIT_ERROR);
        return;
      }
      if (e instanceof UpgradeWriteError) {
        context.log.error(escapeControlCharacters(writeFailureMessage(e, context.outputFolder)));
        context.setExitCode(ErrorCodes.INIT_ERROR);
        return;
      }
      throw e;
    }

    this.logComplete(context);
  }

  private async printList(context: ICommandContext, useNetwork: boolean) {
    const latest = await getLatestStableVersion(useNetwork);
    if (context.json) {
      context.log.data(
        JSON.stringify({
          schemaVersion: "1.0.0",
          command: "upgrade",
          latestStable: latest.version,
          latestSource: latest.source,
          minimumTarget: MIN_UPGRADE_TARGET,
          areas: UPGRADE_AREAS,
        })
      );
      return;
    }
    const source =
      latest.source === "bundled"
        ? ", the newest this CLI knows without the network"
        : latest.source === "fallback"
          ? ", the newest Creator Tools could confirm"
          : "";
    context.log.info(`Target versions: ${MIN_UPGRADE_TARGET} to ${latest.version}${source} (stable releases only).`);
    context.log.info(`Recommended: latest (${latest.version}).`);
    context.log.info("");
    context.log.info("Areas (--areas):");
    for (const area of UPGRADE_AREAS) {
      context.log.info(`  ${area.id}`);
      context.log.info(`    ${area.description}`);
    }
  }
}

export const upgradeCommand = new UpgradeCommand();
