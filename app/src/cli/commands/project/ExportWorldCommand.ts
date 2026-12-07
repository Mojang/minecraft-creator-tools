/**
 * ExportWorldCommand - Export project as an MCWorld
 *
 * ARCHITECTURE DOCUMENTATION
 * ==========================
 *
 * This command exports a flat GameTest world that includes
 * the project's behavior packs as an MCWorld file.
 *
 * OUTPUT:
 * - .mcworld file for import into Minecraft
 *
 * USAGE:
 * npx mct export world -i <project-folder> -o <output-folder>
 */

import { Command } from "commander";
import { ICommandMetadata, CommandBase } from "../../core/ICommand";
import { ICommandContext, ErrorCodes } from "../../core/ICommandContext";
import { JsonProjectResults } from "../../core/JsonProjectResults";
import { TaskType } from "../../ClUtils";
import LocalTools from "../../../local/LocalTools";
import { describeExportFailure } from "../../core/ExportFailure";
import * as path from "path";

/**
 * Starts every --json record. Schema 2.0.0 changed `command` to the grouped command name; a change that could stop
 * scripts reading these records, such as a renamed or removed field, needs the next major version.
 */
const JSON_RECORD = { schemaVersion: "2.0.0", command: "export world" } as const;

export class ExportWorldCommand extends CommandBase {
  readonly metadata: ICommandMetadata = {
    name: "export world",
    description: "Export a flat GameTest world with your project's packs.",
    taskType: TaskType.exportWorld,
    aliases: [],
    requiresProjects: true,
    isWriteCommand: true,
    isEditInPlace: false,
    isLongRunning: false,
    category: "Project",
    globalOptionGroups: ["input", "projects", "outputFolder", "outputFile", "json"],
    examples: [
      { command: 'mct export world -i "./My Addon" -o ./packages' },
      { command: 'mct export world -i "./My Addon" -o ./packages --of ./packages/demo.mcworld --json' },
    ],
    learnMore: [
      `With --json, one project prints a record with schema ${JSON_RECORD.schemaVersion}. Several projects print ` +
        "one document instead, with a record per project in its results.",
    ],
  };

  configure(cmd: Command): void {
    // No additional arguments
  }

  async execute(context: ICommandContext): Promise<void> {
    this.logStart(context);

    if (context.projectCount === 0) {
      context.log.error("No projects to export. Use -i to specify a project folder.");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    const results = new JsonProjectResults(context, JSON_RECORD.command);
    try {
      for (const project of context.projects) {
        try {
          await project.inferProjectItemsFromFiles();

          const outputPath = context.outputFile
            ? path.isAbsolute(context.outputFile)
              ? context.outputFile
              : path.resolve(process.cwd(), context.outputFile)
            : this.getFilePath(context, project.name + ".mcworld");

          if (!context.json) {
            context.log.info(`Exporting flat pack world to '${outputPath}'`);
          }

          const success = await LocalTools.exportWorld(context.creatorTools, project, outputPath);

          if (!success) {
            const error = describeExportFailure(project, "export the world for");

            if (context.json) {
              results.add({ ...JSON_RECORD, project: project.name, success: false, error }, { failed: true });
            } else {
              context.log.error(error);
            }
            context.setExitCode(ErrorCodes.VALIDATION_ERROR);
            continue;
          }

          if (context.json) {
            results.add({ ...JSON_RECORD, project: project.name, success: true, outputPath: outputPath });
          } else {
            context.log.success(`Exported: ${outputPath}`);
          }
        } catch (err) {
          if (context.json) {
            // The record a single project prints has no project name; the envelope's names it.
            const record = {
              ...JSON_RECORD,
              success: false,
              error: err instanceof Error ? err.message : String(err),
            };
            results.add(record, { failed: true, inEnvelope: { ...record, project: project.name } });
          } else {
            context.log.error("Failed to export world: " + (err instanceof Error ? err.message : String(err)));
          }
          context.setExitCode(ErrorCodes.INIT_ERROR);
          return;
        }
      }
    } finally {
      results.emit();
    }

    this.logComplete(context);
  }

  private getFilePath(context: ICommandContext, fileName: string): string {
    if (context.outputFolder) {
      return path.join(context.outputFolder, fileName);
    }
    return path.join(process.cwd(), fileName);
  }
}

export const exportWorldCommand = new ExportWorldCommand();
