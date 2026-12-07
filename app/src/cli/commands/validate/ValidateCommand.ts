/**
 * ValidateCommand - Validates Minecraft content projects
 *
 * ARCHITECTURE DOCUMENTATION
 * ==========================
 *
 * The validate command is the most commonly used command in MCT. It:
 * 1. Scans project files for issues
 * 2. Runs a suite of validators (configurable)
 * 3. Outputs reports in various formats
 * 4. Supports parallel execution via worker pool
 *
 * VALIDATION SUITES:
 * - main (default): Most common validations
 * - addon: Add-on specific checks
 * - currentplatform: Platform-specific checks
 * - marketplace: Marketplace submission packaging (zip layout, Store Art,
 *   real image formats); pair it with --offer-type
 * - all: All available validators
 *
 * OUTPUT MODES:
 * - Normal: Individual report files per project
 * - noReports: Suppress report generation
 * - aggregate: Combine reports across all projects
 *
 * PARALLELIZATION:
 * When threads > 1, validation is distributed across worker threads.
 * Each worker gets a serialized ITask and returns IProjectMetaState.
 * Even threads=1 uses a worker. The pool settles only after worker exit and
 * forwarded output completion; terminal failures use stderr and exit code 5
 * in human and JSON modes, without changing the JSON report schema.
 *
 * RELATED FILES:
 * - TaskWorker.ts: Worker thread implementation
 * - ProjectInfoSet.ts: Validation result container
 * - info/generators/*: Individual validator implementations
 */

import { Command, Option } from "commander";
import { ICommandMetadata, CommandBase } from "../../core/ICommand";
import { ICommandContext, ErrorCodes, IWorkerTask } from "../../core/ICommandContext";
import { TaskType, OutputType } from "../../ClUtils";
import IProjectMetaState from "../../../info/IProjectMetaState";
import ProjectInfoSet from "../../../info/ProjectInfoSet";
import { InfoItemType } from "../../../info/IInfoItemData";
import IProjectStartInfo from "../../IProjectStartInfo";
import StorageUtilities from "../../../storage/StorageUtilities";
import NodeStorage from "../../../local/NodeStorage";
import NodeFile from "../../../local/NodeFile";
import NodeFolder from "../../../local/NodeFolder";
import ContentIndex from "../../../core/ContentIndex";
import DistributedContentIndex from "../../../storage/DistributedContentIndex";
import IIndexJson from "../../../storage/IIndexJson";
import Utilities from "../../../core/Utilities";
import { MarketplaceOfferTypeNames } from "../../../info/packaging/MarketplaceOfferType";
import {
  ValidationProjectResult,
  validationDisplayText,
  writeValidationFindings,
  writeValidationArtifacts,
} from "./ValidationOutput";
import ValidationTaskResult from "./ValidationTaskResult";

/**
 * Arguments specific to validation tasks sent to workers.
 */
interface IValidateTaskArgs {
  project: IProjectStartInfo;
  arguments: {
    suite?: string;
    offerType?: string;
    exclusionList?: string;
    outputMci: boolean;
    outputType: number;
    displayValidationDetails: boolean;
  };
  outputFolder?: string;
  inputFolder?: string;
  displayInfo: boolean;
  displayVerbose: boolean;
  logToStdError: boolean;
  force: boolean;
}

/**
 * ValidateCommand runs validation on projects.
 */
export class ValidateCommand extends CommandBase {
  /** Projects whose validation didn't produce a result, for the --json document's `failures`. */
  private _failures: { project: string; error: string }[] = [];

  readonly metadata: ICommandMetadata = {
    name: "validate",
    description: "Validate the current project.",
    taskType: TaskType.validate,
    aliases: ["val"],
    requiresProjects: true,
    isWriteCommand: false,
    isEditInPlace: false,
    isLongRunning: false,
    category: "Validation",
    globalOptionGroups: ["input", "projects", "outputFolder", "outputType", "force", "threads", "warnOnly", "json"],
    examples: [
      { description: "Validate the project in the current folder", command: "mct validate" },
      { description: "Validate a specific project folder", command: "mct validate -i ./my-project" },
      {
        description: "Run add-on packaging checks and print JSON",
        command: "mct validate addon -i ./my-project --json",
      },
      { description: "Skip specific checks", command: "mct validate main PATHLENGTH,PACKSIZE -i ./my-project" },
      {
        description: "Check a Marketplace submission zip for a world offer",
        command: "mct validate marketplace --if ./submission.zip --offer-type world",
      },
    ],
    arguments: [
      {
        name: "suite",
        description:
          "Specifies the type of validation suite to run: " +
          "'main' (default, most common checks), " +
          "'addon' (add-on packaging and structure checks), " +
          "'currentplatform' (platform-specific compatibility checks), " +
          "'marketplace' (Marketplace submission zip layout, Store Art, and image formats), " +
          "'all' (every available validator), " +
          "'default' (alias for main)",
        required: false,
        defaultValue: "main",
        choices: ["all", "default", "addon", "currentplatform", "main", "marketplace"],
        contextField: "suite",
      },
      {
        name: "exclusions",
        description: "Specifies a comma-separated list of tests to exclude, e.g., PATHLENGTH,PACKSIZE",
        required: false,
        contextField: "exclusions",
      },
      {
        name: "aggregateReports",
        description: "Specify 'aggregate' to aggregate reports across projects at the end of the run.",
        required: false,
        contextField: "aggregateReports",
        choices: ["aggregatenoindex", "aggregate", "true", "false", "1", "0"],
      },
    ],
  };

  configure(cmd: Command): void {
    cmd.addOption(
      new Option(
        "--offer-type <type>",
        "The Marketplace offer the package is for. The marketplace suite needs it for offer-specific layout and Store Art checks."
      ).choices([...MarketplaceOfferTypeNames])
    );
  }

  async execute(context: ICommandContext): Promise<void> {
    this._failures = [];
    const offerType = context.commandOptions?.offerType as string | undefined;

    if (offerType !== undefined && context.validation.suite !== "marketplace") {
      context.log.error(
        `--offer-type only applies to the marketplace suite. Use 'mct validate marketplace --if <zip> --offer-type ${offerType}', or remove --offer-type.`
      );
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    if (!context.quiet || context.json) this.logStart(context);

    const projectList: IProjectMetaState[] = [];
    const presentationResults: ValidationProjectResult[] = [];
    const aggregatedArtifacts: string[] = [];

    if (context.projects.length === 0) {
      if (context.json) {
        context.log.data(
          JSON.stringify({
            schemaVersion: "1.0.0",
            command: "validate",
            projects: [],
            errors: 0,
            warnings: 0,
            recommendations: 0,
          })
        );
      } else {
        context.log.warn("No projects found to validate. Use -i to specify a project folder.");
      }
      return;
    }

    // Use sequential processing if threads=1, otherwise use worker pool
    if (context.threads === 1) {
      await this.processSequentially(context, projectList, presentationResults);
    } else {
      await this.processWithWorkers(context, projectList, presentationResults);
    }

    let aggregationCompleted = !context.validation.aggregateReports;
    try {
      if (context.validation.aggregateReports) {
        if (!context.json) {
          context.log.info(
            `Aggregating ${projectList.length} suite results across ${context.projectCount} project(s).`
          );
        }
        await this.saveAggregatedReports(context, projectList, aggregatedArtifacts);
        aggregationCompleted = true;
      }
    } finally {
      // With several projects, the results are printed even when saving the aggregated reports fails; that
      // error still ends the run. One project prints nothing then, as before.
      if (context.json && (aggregationCompleted || context.projects.length > 1)) {
        this.outputJson(context, projectList);
      }
      // Preserve the original failure/exit while reporting saves completed before aggregation failed.
      // A missing worker result is unknown provenance, not proof that no files were written.
      if (!context.json) {
        writeValidationFindings(context, presentationResults);
        writeValidationArtifacts(context, presentationResults, aggregatedArtifacts, !aggregationCompleted);
      }
    }

    if (!context.quiet || context.json) this.logComplete(context);
  }

  /**
   * Process projects sequentially, using one worker at a time.
   */
  private async processSequentially(
    context: ICommandContext,
    projectList: IProjectMetaState[],
    presentationResults: ValidationProjectResult[]
  ): Promise<void> {
    for (let i = 0; i < context.projects.length; i++) {
      const project = context.projects[i];
      const projectStart = this.getProjectStartInfo(project);

      if (!context.json && !context.quiet) {
        context.log.verbose(
          `Processing project ${i + 1}/${context.projectCount}: ${validationDisplayText(project.name)}`
        );
      }

      try {
        const taskArgs = this.buildTaskArgs(context, projectStart);

        // Execute via worker pool (which handles single-threaded case too)
        const result = await context.workerPool.execute<IValidateTaskArgs, ValidationTaskResult[]>({
          taskType: TaskType.validate,
          args: taskArgs,
        });

        if (result.success) {
          await this.processValidationResult(context, result.result, projectStart, projectList, presentationResults);
        } else if (!result.success) {
          context.log.error(`Validation failed for ${project.name}: ${result.error}`);
          context.setExitCode(ErrorCodes.VALIDATION_INTERNALPROCESSINGERROR);
          this._failures.push({ project: project.name, error: result.error ?? "Validation did not return a result." });
        }

        // Force garbage collection if available
        if (global.gc) {
          global.gc();
        }
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        const stack = e instanceof Error ? e.stack : undefined;
        // --json keeps stack traces off stderr, but still says which project failed and why.
        context.log.error(
          `Processing Error for ${project.name}: ${message}${!context.json && stack ? "\n" + stack : ""}`
        );
        context.setExitCode(ErrorCodes.VALIDATION_INTERNALPROCESSINGERROR);
        this._failures.push({ project: project.name, error: message });
      }
    }
  }

  /**
   * Process projects in parallel using worker pool.
   */
  private async processWithWorkers(
    context: ICommandContext,
    projectList: IProjectMetaState[],
    presentationResults: ValidationProjectResult[]
  ): Promise<void> {
    // Build tasks for all projects
    const tasks: IWorkerTask<IValidateTaskArgs, ValidationTaskResult[]>[] = [];
    const projectStarts: IProjectStartInfo[] = [];

    for (const project of context.projects) {
      const projectStart = this.getProjectStartInfo(project);
      projectStarts.push(projectStart);

      tasks.push({
        taskType: TaskType.validate,
        args: this.buildTaskArgs(context, projectStart),
      });
    }

    // Execute all tasks via worker pool
    const results = await context.workerPool.executeBatch(tasks, (completed, total) => {
      if (context.verbose) context.log.progress(completed, total, "projects validated");
    });

    // Process results
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const projectStart = projectStarts[i];

      if (result.success) {
        await this.processValidationResult(context, result.result, projectStart, projectList, presentationResults);
      } else if (!result.success) {
        context.log.error(`Worker process error for ${projectStart.ctorProjectName}: ${result.error}`);
        context.setExitCode(ErrorCodes.VALIDATION_INTERNALPROCESSINGERROR);
        this._failures.push({
          project: projectStart.ctorProjectName,
          error: result.error ?? "Validation did not return a result.",
        });
      }
    }
  }

  /**
   * Build task arguments for a project.
   */
  private buildTaskArgs(context: ICommandContext, projectStart: IProjectStartInfo): IValidateTaskArgs {
    return {
      project: projectStart,
      arguments: {
        suite: context.validation.suite,
        offerType: context.commandOptions?.offerType as string | undefined,
        exclusionList: context.validation.exclusionList,
        outputMci:
          context.validation.outputMci ||
          context.validation.aggregateReports ||
          context.outputType === OutputType.noReports,
        outputType: context.outputType,
        // Keep displayInfo unchanged: the worker also uses it to decide whether to reuse reports.
        // Human details are emitted once in the parent, in a deterministic order.
        displayValidationDetails: context.json,
      },
      outputFolder: context.outputFolder !== context.inputFolder ? context.outputFolder : undefined,
      inputFolder: context.inputFolder,
      displayInfo: context.localEnv.displayInfo,
      displayVerbose: context.verbose && (context.json || !context.quiet),
      logToStdError: context.localEnv.logToStdError,
      force: context.force,
    };
  }

  /**
   * Convert Project to IProjectStartInfo for worker serialization.
   */
  private getProjectStartInfo(project: import("../../../app/Project").default): IProjectStartInfo {
    return {
      ctorProjectName: project.name,
      localFilePath: project.localFilePath,
      localFolderPath: project.localFolderPath,
      accessoryFiles: project.accessoryFilePaths,
    };
  }

  /**
   * Process validation results from a worker.
   */
  private async processValidationResult(
    context: ICommandContext,
    result: ValidationTaskResult[] | string | undefined,
    projectStart: IProjectStartInfo,
    projectList: IProjectMetaState[],
    presentationResults: ValidationProjectResult[]
  ): Promise<void> {
    const malformed = Array.isArray(result)
      ? (ValidateCommand.malformedResult(result) ??
        (context.json ? ValidateCommand.unprintableResult(result) : undefined))
      : undefined;
    if (!Array.isArray(result) || malformed) {
      const error = malformed ?? (result as string | undefined) ?? "Validation did not return a result.";
      context.log.error(`${projectStart.ctorProjectName} error: ${error}`);
      context.setExitCode(ErrorCodes.VALIDATION_INTERNALPROCESSINGERROR);
      this._failures.push({ project: projectStart.ctorProjectName, error });
      return;
    }

    presentationResults.push({ project: projectStart, results: result });
    for (const metaState of result) {
      // Clear icons to save memory for aggregation
      if (metaState.infoSetData?.info?.["defaultIcon"]) {
        metaState.infoSetData.info["defaultIcon"] = undefined;
      }

      projectList.push(metaState);

      const infoSet = metaState.infoSetData;
      if (!infoSet?.items) continue;

      for (const item of infoSet.items) {
        if (item.iTp === InfoItemType.internalProcessingError) {
          if (!context.validation.warnOnly) {
            context.setExitCode(ErrorCodes.VALIDATION_INTERNALPROCESSINGERROR);
          }
        } else if (item.iTp === InfoItemType.testCompleteFail) {
          if (!context.validation.warnOnly) {
            context.setExitCode(ErrorCodes.VALIDATION_TESTFAIL);
          }
        } else if (item.iTp === InfoItemType.error) {
          if (!context.validation.warnOnly) {
            context.setExitCode(ErrorCodes.VALIDATION_ERROR);
          }
        }
      }
    }
  }

  private static infoItemTypeToString(type: InfoItemType): string {
    switch (type) {
      case InfoItemType.error:
        return "error";
      case InfoItemType.warning:
        return "warning";
      case InfoItemType.info:
        return "info";
      case InfoItemType.recommendation:
        return "recommendation";
      case InfoItemType.internalProcessingError:
        return "internalProcessingError";
      case InfoItemType.testCompleteFail:
        return "testFail";
      case InfoItemType.testCompleteSuccess:
        return "testPass";
      case InfoItemType.featureAggregate:
        return "featureAggregate";
      default:
        return "unknown";
    }
  }

  /**
   * Why a worker's result can't be used, such as a cached report with an item that isn't an object, or
   * undefined when it can. A bad result is reported for its project instead of ending the whole run.
   */
  private static malformedResult(result: unknown[]): string | undefined {
    for (const metaState of result) {
      const items = (metaState as IProjectMetaState | null)?.infoSetData?.items;
      if (!metaState || typeof metaState !== "object" || (items != null && !Array.isArray(items))) {
        return "Validation returned a result that isn't valid.";
      }
      if (items?.some((item) => !item || typeof item !== "object")) {
        return "Validation returned a result with an item that isn't valid.";
      }
    }
    return undefined;
  }

  /** Why a result's --json record can't be built, such as an item whose message needs metadata that's missing. */
  private static unprintableResult(result: IProjectMetaState[]): string | undefined {
    try {
      result.forEach((meta) => ValidateCommand.jsonProject(meta));
      return undefined;
    } catch (error) {
      return `Validation returned a result that can't be reported: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** A project's record in the --json document. */
  private static jsonProject(meta: IProjectMetaState) {
    const infoSet = meta.infoSetData;
    const items = (infoSet?.items ?? []).map((item) => ({
      type: ValidateCommand.infoItemTypeToString(item.iTp),
      message: ProjectInfoSet.getEffectiveMessageFromData(infoSet, item) ?? "",
      data: item.d,
      path: item.p ?? undefined,
      generatorId: item.gId,
    }));

    return {
      name: meta.projectName ?? meta.projectContainerName,
      path: meta.projectPath ?? undefined,
      items,
    };
  }

  /**
   * Output structured JSON for all validation results.
   */
  private outputJson(context: ICommandContext, projectList: IProjectMetaState[]): void {
    // Each result was checked when it arrived (see unprintableResult), so building its record doesn't throw.
    const projects = projectList.map((meta) => ValidateCommand.jsonProject(meta));

    let totalErrors = 0;
    let totalWarnings = 0;
    let totalRecommendations = 0;

    for (const meta of projectList) {
      if (meta.infoSetData?.items) {
        for (const item of meta.infoSetData.items) {
          if (
            item.iTp === InfoItemType.error ||
            item.iTp === InfoItemType.testCompleteFail ||
            item.iTp === InfoItemType.internalProcessingError
          ) {
            totalErrors++;
          } else if (item.iTp === InfoItemType.warning) {
            totalWarnings++;
          } else if (item.iTp === InfoItemType.recommendation) {
            totalRecommendations++;
          }
        }
      }
    }

    context.log.data(
      JSON.stringify({
        schemaVersion: "1.0.0",
        command: "validate",
        projects,
        errors: totalErrors,
        warnings: totalWarnings,
        recommendations: totalRecommendations,
        // With several projects, the ones whose validation didn't finish; one project's document keeps its
        // shape, and the exit code and stderr report it.
        ...(context.projects.length > 1 && this._failures.length > 0 ? { failures: this._failures } : {}),
      })
    );
  }

  /**
   * Maximum number of issue lines per CSV to prevent enormous files.
   */
  private static readonly MAX_LINES_PER_CSV_FILE = 500000;

  /**
   * Save aggregated reports across all projects.
   * Generates CSV files (e.g., all.csv, allprojects.csv) and optionally
   * content index files when the 'aggregate' arg is passed to validate.
   *
   * Ported from the legacy saveAggregatedReports in index.ts.
   */
  private async saveAggregatedReports(
    context: ICommandContext,
    projectList: IProjectMetaState[],
    writtenArtifacts: string[]
  ): Promise<void> {
    if (projectList.length === 0) {
      context.log.info("No projects to aggregate.");
      return;
    }

    const csvHeader = ProjectInfoSet.CommonCsvHeader;

    const sampleProjectInfoSets: { [suiteName: string]: ProjectInfoSet | undefined } = {};

    const featureSetsByName: {
      [suiteName: string]: { [setName: string]: { [measureName: string]: number | undefined } | undefined };
    } = {};
    const fieldsByName: { [suiteName: string]: { [featureName: string]: boolean | undefined } } = {};

    const issueLines: { [name: string]: string[] } = {};
    const summaryLines: { [name: string]: string[] } = {};
    const mciFileList: IIndexJson = { files: [], folders: [] };
    const megaContentIndex: ContentIndex = new ContentIndex();

    let outputStorage: NodeStorage | undefined;
    let mciFolder: NodeFolder | undefined;
    let indexFolder: NodeFolder | undefined;

    if (context.outputFolder) {
      outputStorage = new NodeStorage(context.outputFolder, "");
      indexFolder = outputStorage.rootFolder.ensureFolder("index");
      mciFolder = outputStorage.rootFolder.ensureFolder("mci");
    }

    // Phase 1: Build feature sets, fields, and content index from all projects
    let projectsProcessedOne = 0;

    for (const projectSet of projectList) {
      let suiteName = "all";

      if (projectSet.suite !== undefined) {
        suiteName = ProjectInfoSet.getSuiteString(projectSet.suite);
      }

      const pisData = projectSet.infoSetData;
      const contentIndex = new ContentIndex();
      const projectBaseName = StorageUtilities.removeContainerExtension(projectSet.projectContainerName);

      if (pisData.index) {
        contentIndex.loadFromData(pisData.index);
      }

      const pis = new ProjectInfoSet(undefined, undefined, undefined, pisData.info, pisData.items, contentIndex);

      if (pis.contentIndex) {
        megaContentIndex.mergeFrom(pis.contentIndex, projectBaseName);
      }

      if (projectSet.projectName) {
        mciFileList.files.push(projectBaseName.toLowerCase() + ".mci.json");
      }

      if (projectsProcessedOne > 0 && projectsProcessedOne % 500 === 0) {
        context.log.info(`Processed ${projectsProcessedOne} reports in phase 1 @ ${projectBaseName}`);
      }

      if (!Utilities.isUsableAsObjectKey(suiteName)) {
        context.log.error(`Invalid suite name: ${suiteName}`);
        continue;
      }

      if (featureSetsByName[suiteName] === undefined) {
        featureSetsByName[suiteName] = {};
      }

      if (fieldsByName[suiteName] === undefined) {
        fieldsByName[suiteName] = {};
      }

      pis.mergeFeatureSetsAndFieldsTo(featureSetsByName[suiteName], fieldsByName[suiteName]);
      projectsProcessedOne++;
    }

    // Phase 2: Build CSV lines and write output
    let projectsProcessedTwo = 0;

    for (const projectSet of projectList) {
      let suiteName = "all";

      if (projectSet.suite !== undefined) {
        suiteName = ProjectInfoSet.getSuiteString(projectSet.suite);
      }

      const pisData = projectSet.infoSetData;
      const projectBaseName = StorageUtilities.removeContainerExtension(projectSet.projectContainerName);
      const pis = new ProjectInfoSet(undefined, undefined, undefined, pisData.info, pisData.items);

      if (featureSetsByName[suiteName] === undefined) {
        featureSetsByName[suiteName] = {};
      }

      const featureSets = featureSetsByName[suiteName];

      if (fieldsByName[suiteName] === undefined) {
        fieldsByName[suiteName] = {};
      }

      const fields = fieldsByName[suiteName];

      pis.mergeFeatureSetsAndFieldsTo(featureSets, fields);

      if (projectsProcessedTwo > 0 && projectsProcessedTwo % 500 === 0) {
        context.log.info(`Processed ${projectsProcessedTwo} reports in phase 2 @ ${projectBaseName}`);
      }

      sampleProjectInfoSets[suiteName] = pis;

      if (issueLines[suiteName] === undefined) {
        issueLines[suiteName] = [];
      }

      if (issueLines[suiteName].length < ValidateCommand.MAX_LINES_PER_CSV_FILE) {
        const pisLines = pis.getItemCsvLines();

        for (let j = 0; j < pisLines.length; j++) {
          issueLines[suiteName].push('"' + projectBaseName + '",' + pisLines[j]);
        }
      }

      if (summaryLines[suiteName] === undefined) {
        summaryLines[suiteName] = [];
      }

      if (outputStorage) {
        summaryLines[suiteName].push(pis.getSummaryCsvLine(projectBaseName, projectSet.projectTitle, featureSets));
      }

      projectsProcessedTwo++;
    }

    context.log.info(`Saving aggregated content for ${projectList.length} suite results.`);

    // Write output files
    if (outputStorage) {
      // Write issue CSV files (e.g., all.csv)
      for (const issueLinesName in issueLines) {
        if (sampleProjectInfoSets[issueLinesName]) {
          const issueLinesSet = issueLines[issueLinesName];

          if (issueLinesSet.length < ValidateCommand.MAX_LINES_PER_CSV_FILE) {
            const allCsvFile = outputStorage.rootFolder.ensureFile(issueLinesName + ".csv");

            const allCsvContent = "Project," + csvHeader + "\n" + issueLinesSet.join("\n");

            allCsvFile.setContent(allCsvContent);
            await allCsvFile.saveContent();
            writtenArtifacts.push(allCsvFile.fullPath);
          }
        }
      }

      // Write mci index
      if (mciFolder) {
        const mciIndexFile = mciFolder.ensureFile("index.json");
        mciFileList.files.sort();
        mciIndexFile.setContent(JSON.stringify(mciFileList));
        await mciIndexFile.saveContent();
        writtenArtifacts.push(mciIndexFile.fullPath);
      }

      context.log.info("Saving summary lines.");

      // Write summary CSV files (e.g., allprojects.csv)
      for (const summaryLinesName in summaryLines) {
        if (!Utilities.isUsableAsObjectKey(summaryLinesName)) {
          context.log.error(`Unsupported token in suite name: ${summaryLinesName}`);
          continue;
        }

        if (featureSetsByName[summaryLinesName] === undefined) {
          featureSetsByName[summaryLinesName] = {};
        }

        if (sampleProjectInfoSets[summaryLinesName]) {
          const featureSets = featureSetsByName[summaryLinesName];
          const summaryLinesSet = summaryLines[summaryLinesName];

          const projectsCsvFile = outputStorage.rootFolder.ensureFile(summaryLinesName + "projects.csv");

          const projectsCsvHeaderContent = ProjectInfoSet.getSummaryCsvHeaderLine(
            sampleProjectInfoSets[summaryLinesName]!.info,
            featureSets
          );

          const allLines: string[] = [];
          allLines.push(projectsCsvHeaderContent);

          for (const projectsCsvContentLine of summaryLinesSet) {
            allLines.push(projectsCsvContentLine);
          }

          await (projectsCsvFile as NodeFile).writeContent(allLines);
          writtenArtifacts.push(projectsCsvFile.fullPath);
        }
      }

      // Write content index
      if (indexFolder) {
        await DistributedContentIndex.saveContentIndexToFolder(megaContentIndex, indexFolder);
        writtenArtifacts.push(NodeStorage.ensureEndsWithDelimiter(indexFolder.fullPath));
      }
    }

    if (!context.quiet) {
      context.log.verbose(`\n=== Aggregated Results for ${projectList.length} suite result(s) ===`);
    }

    // Also print summary counts
    let totalErrors = 0;
    let totalWarnings = 0;
    let totalInfo = 0;

    for (const meta of projectList) {
      if (meta.infoSetData?.items) {
        for (const item of meta.infoSetData.items) {
          if (item.iTp === InfoItemType.error || item.iTp === InfoItemType.testCompleteFail) {
            totalErrors++;
          } else if (item.iTp === InfoItemType.warning) {
            totalWarnings++;
          } else if (item.iTp === InfoItemType.info) {
            totalInfo++;
          }
        }
      }
    }

    if (!context.quiet) {
      context.log.verbose(`  Error records (including check summaries): ${totalErrors}`);
      context.log.verbose(`  Warning records: ${totalWarnings}`);
      context.log.verbose(`  Info records: ${totalInfo}`);
    }
  }
}

// Export singleton instance
export const validateCommand = new ValidateCommand();
