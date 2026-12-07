/**
 * DeployCommand - Deploy project to Minecraft folders
 *
 * ARCHITECTURE DOCUMENTATION
 * ==========================
 *
 * This command copies a project's behavior and resource packs to
 * a Minecraft installation folder for testing.
 *
 * DEPLOYMENT MODES:
 * - retail:   Minecraft Bedrock GDK retail (%appdata%\Minecraft Bedrock\...\com.mojang)
 * - preview:  Minecraft Bedrock GDK Preview (%appdata%\Minecraft Bedrock Preview\...\com.mojang)
 * - layout:   Flat pack layout to a custom folder (-o). Packs are placed directly as
 *             {name}_bp/ and {name}_rp/ without development_ wrappers. Suitable for
 *             dedicated servers, test automation, or custom deployment targets.
 * - server:   Dedicated server folder (set with --server-path)
 * - folder/output: Use the -o output folder (with development_* pack folders)
 * - Custom path: Any other existing directory is treated as a direct target. Any other
 *             value fails with an error that lists DEPLOY_TARGETS.
 *
 * ENVIRONMENT-BASED MODE:
 * - env:      Reads MINECRAFT_PRODUCT from the project's .env file to determine
 *             the target. Maps "BedrockGDK" to retail and "PreviewGDK" to preview.
 *             This is compatible with @minecraft/core-build-tasks .env conventions.
 *
 * OPTIONS:
 * --test-world: Instead of copying raw packs, generate a test world
 *               containing the project packs (uses ProjectExporter).
 * --launch:     Launch the world in Minecraft after deployment
 *               (only meaningful with --test-world).
 * Launch notices use context.log, keeping --json stdout reserved for deployment results.
 *
 * WHERE FILES GO:
 * Every target is a confined storage (NodeStorage.createConfined): writes stay inside the target folder and
 * don't follow links in it, except, for retail and preview, at the folders Creator Tools names in com.mojang
 * (MINECRAFT_GROUP_FOLDERS), which players sometimes move. The names of the folders packs go in are checked first
 * (StorageUtilities.ensureSafeDeployFolderName), since they come from the project's content.
 *
 * USAGE:
 * npx mct deploy retail -i ./my-addon
 * npx mct deploy preview -i ./my-addon --test-world --launch
 * npx mct deploy layout -i ./my-addon -o ./server/content
 * npx mct deploy env -i .   (reads MINECRAFT_PRODUCT from .env)
 */

import { Command } from "commander";
import { ICommandMetadata, CommandBase } from "../../core/ICommand";
import { ICommandContext, ErrorCodes } from "../../core/ICommandContext";
import { JsonProjectResults } from "../../core/JsonProjectResults";
import { describeExportFailure } from "../../core/ExportFailure";
import { TaskType } from "../../ClUtils";
import LocalTools from "../../../local/LocalTools";
import NodeStorage from "../../../local/NodeStorage";
import Project from "../../../app/Project";
import ProjectExporter, { FolderDeploy } from "../../../app/ProjectExporter";
import { IWorldSettings } from "../../../minecraft/IWorldSettings";
import Utilities from "../../../core/Utilities";
import * as fs from "fs";
import * as path from "path";

/** The deploy targets that <mode> names, in the order errors list them. Any other <mode> must be an existing folder. */
export const DEPLOY_TARGETS: readonly string[] = ["retail", "preview", "env", "layout", "server", "folder", "output"];

/**
 * Folders Creator Tools names in a Minecraft installation's com.mojang folder. Players sometimes move one elsewhere
 * and leave a link (such as minecraftWorlds on another drive), so retail and preview deploys follow a link there,
 * but not links in folders that content names. Other targets follow no links: a folder you name could hold links
 * from anywhere, such as a cloned repository.
 */
const MINECRAFT_GROUP_FOLDERS: readonly string[] = [
  "development_behavior_packs",
  "development_resource_packs",
  "minecraftWorlds",
];

/**
 * Storage for a deploy target, whose writes stay inside it (see "Where files go" above). Only com.mojang may itself
 * be a link, or have its group folders moved: any other folder could be one a cloned repository supplies, such as
 * the ./out a deploy uses when no -o is given.
 */
function deployStorage(rootPath: string, isMinecraftFolder = false): NodeStorage {
  return NodeStorage.createConfined(rootPath, {
    followLinkedRoot: isMinecraftFolder,
    followedLinkNames: isMinecraftFolder ? MINECRAFT_GROUP_FOLDERS : [],
  });
}

/** Whether a path names an existing folder. As with fs.existsSync, a path that can't be checked counts as missing. */
function isExistingFolder(folderPath: string): boolean {
  try {
    return fs.statSync(folderPath, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

export class DeployCommand extends CommandBase {
  readonly metadata: ICommandMetadata = {
    name: "deploy",
    description:
      "Deploys Minecraft project packs to a destination. Use 'retail' or 'preview' for local Minecraft GDK folders, 'layout' for a flat pack layout to a custom folder.",
    taskType: TaskType.deploy,
    aliases: ["dp"],
    requiresProjects: true,
    isWriteCommand: true,
    isEditInPlace: false,
    isLongRunning: false,
    category: "Project",
    globalOptionGroups: ["input", "projects", "outputFolder", "launch", "json"],
    learnMore: ["`--launch` only applies with `--test-world`: it opens the generated test world in Minecraft."],
    examples: [
      { description: "Deploy packs to your local Minecraft", command: "mct deploy retail -i ./my-project" },
      {
        description: "Deploy as a generated test world",
        command: "mct deploy retail --test-world -i ./my-project",
      },
      { description: "Write a flat pack layout to a folder", command: "mct deploy layout -i ./my-project -o ./dist" },
    ],
    arguments: [
      {
        name: "mode",
        description:
          "Deployment target: 'retail' (Minecraft GDK), 'preview' (Minecraft Preview GDK), " +
          "'env' (reads MINECRAFT_PRODUCT from .env), " +
          "'layout' (flat packs to -o folder), 'server' (dedicated server, use --server-path), " +
          "'folder'/'output' (dev packs to -o folder), or a custom path.",
        required: true,
        contextField: "mode",
      },
    ],
  };

  configure(cmd: Command): void {
    cmd.option("--test-world", "Deploy as a generated test world containing the project packs");
    cmd.option("--server-path <path>", "Dedicated server folder to deploy to, for `deploy server`.");
    cmd.option(
      "--env-file <path>",
      "Custom .env file path for `deploy env` mode. Default: <project>/.env. Useful when the .env lives elsewhere (CI runners, monorepos)."
    );
  }

  async execute(context: ICommandContext): Promise<void> {
    this.logStart(context);

    const mode = context.mode;

    if (!mode) {
      context.log.error("No deployment mode specified.");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    let resolvedMode: string = mode;

    if (mode === "env") {
      const envMode = this.resolveModeFromEnv(context);

      if (!envMode) {
        return;
      }

      resolvedMode = envMode;
    }

    if (context.projectCount === 0) {
      context.log.error("No projects to deploy. Use -i to specify a project folder.");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    if (!context.creatorTools.local) {
      context.log.error("Deploy requires local environment (not available in web mode)");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    const ns = this.getTargetFolderFromMode(context, resolvedMode);

    if (!ns) {
      context.log.error(
        `Could not determine target storage for deployment mode '${Utilities.escapeControlCharacters(mode)}'. Check the <mode> argument or the output path.`
      );
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    const isLayoutMode = mode === "layout";

    if (context.world.launch && !context.world.testWorld) {
      context.log.warn("--launch only applies with --test-world, so nothing will be launched.");
    }

    const results = new JsonProjectResults(context, "deploy");
    try {
      for (const project of context.projects) {
        try {
          await project.inferProjectItemsFromFiles();
        } catch (err) {
          const message = "Failed to load project: " + (err instanceof Error ? err.message : String(err));
          context.log.error(message);
          context.setExitCode(ErrorCodes.INIT_ERROR);
          results.fail(project.name, message);
          continue;
        }

        await results.track(project.name, async () => {
          await ns.rootFolder.ensureExists();

          if (context.world.testWorld) {
            // Deploy as a generated test world with packs included
            const worldSettings: IWorldSettings = {
              commandsEnabled: true,
            };

            const worldName = await ProjectExporter.deployProjectAndGeneratedWorldTo(
              context.creatorTools,
              project,
              worldSettings,
              ns.rootFolder
            );

            if (!worldName) {
              this.reportDeployFailure(context, results, project, "testWorld");
              return;
            }

            if (context.json) {
              results.add({
                schemaVersion: "1.0.0",
                command: "deploy",
                project: project.name,
                mode: "testWorld",
                success: true,
                outputPath: ns.rootFolder.fullPath,
                worldName,
              });
            } else {
              context.log.info(`Deployed test world: ${worldName}`);
            }

            if (context.world.launch && worldName && typeof worldName === "string") {
              await LocalTools.launchWorld(context.creatorTools, worldName, (message) => context.log.info(message));
            }
          } else if (isLayoutMode) {
            if (!context.json) {
              context.log.info(
                `Deploying layout for project '${project.name}' to '${Utilities.escapeControlCharacters(ns.rootFolder.fullPath)}'...`
              );
            }

            const deployed = await ProjectExporter.deployProject(
              context.creatorTools,
              project,
              ns.rootFolder,
              FolderDeploy.noFolders
            );

            await ns.rootFolder.saveAll();

            if (!deployed) {
              this.reportDeployFailure(context, results, project, "layout");
              return;
            }

            if (context.json) {
              results.add({
                schemaVersion: "1.0.0",
                command: "deploy",
                project: project.name,
                mode: "layout",
                success: true,
                outputPath: ns.rootFolder.fullPath,
              });
            } else {
              context.log.success(`Deployed layout: ${project.name}`);
            }
          } else {
            if (!context.json) {
              context.log.info(
                `Deploying project '${project.name}' to '${Utilities.escapeControlCharacters(ns.rootFolder.fullPath)}'...`
              );
            }

            const deployed = await LocalTools.deploy(context.creatorTools, project, ns, ns.rootFolder, project.name);

            if (!deployed) {
              this.reportDeployFailure(context, results, project, mode);
              return;
            }

            if (context.json) {
              results.add({
                schemaVersion: "1.0.0",
                command: "deploy",
                project: project.name,
                mode,
                success: true,
                outputPath: ns.rootFolder.fullPath,
              });
            } else {
              context.log.success(`Deployed: ${project.name}`);
            }
          }
        });
      }
    } finally {
      results.emit();
    }

    this.logComplete(context);
  }

  /** Reports a project that deployed nothing, such as one whose scripts didn't build; with --json, as its record. */
  private reportDeployFailure(context: ICommandContext, results: JsonProjectResults, project: Project, mode: string) {
    const error = describeExportFailure(project, "deploy");

    context.log.error(error);
    context.setExitCode(ErrorCodes.INIT_ERROR);

    if (context.json) {
      results.add(
        { schemaVersion: "1.0.0", command: "deploy", project: project.name, mode, success: false, error },
        { failed: true }
      );
    }
  }

  private resolveModeFromEnv(context: ICommandContext): string | undefined {
    const inputFolder = context.inputFolder || process.cwd();
    // Allow callers to point at an explicit .env file via --env-file (CI / monorepo friendly).
    let envPath = path.join(inputFolder, ".env");
    const explicit = context.commandOptions?.envFile as string | undefined;
    if (explicit) {
      envPath = path.isAbsolute(explicit) ? explicit : path.resolve(process.cwd(), explicit);
    }

    if (!fs.existsSync(envPath)) {
      context.log.error(
        `No .env file found at ${envPath}. Create one with MINECRAFT_PRODUCT set to BedrockGDK or PreviewGDK, or pass --env-file <path> to point at an alternate location.`
      );
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return undefined;
    }

    let envContent: string;

    try {
      envContent = fs.readFileSync(envPath, "utf-8");
    } catch (err) {
      context.log.error(`Failed to read .env file: ${err instanceof Error ? err.message : String(err)}`);
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return undefined;
    }

    const match = envContent.match(/MINECRAFT_PRODUCT\s*=\s*"?([^"\r\n]+)"?/);

    if (!match) {
      context.log.error(
        'MINECRAFT_PRODUCT not found in .env file. Add MINECRAFT_PRODUCT="BedrockGDK" or MINECRAFT_PRODUCT="PreviewGDK".'
      );
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return undefined;
    }

    const product = match[1].trim();

    switch (product) {
      case "BedrockGDK":
        context.log.info("Resolved deployment target from .env: retail (BedrockGDK)");
        return "retail";
      case "PreviewGDK":
        context.log.info("Resolved deployment target from .env: preview (PreviewGDK)");
        return "preview";
      default:
        context.log.error(
          `Unrecognized MINECRAFT_PRODUCT value '${product}' in .env. Expected 'BedrockGDK' or 'PreviewGDK'.`
        );
        context.setExitCode(ErrorCodes.INIT_ERROR);
        return undefined;
    }
  }

  private getTargetFolderFromMode(context: ICommandContext, mode: string): NodeStorage | undefined {
    const local = context.creatorTools.local;

    if (!local) {
      context.log.error("Local tools not available.");
      return undefined;
    }

    switch (mode) {
      case "retail":
      case undefined:
      case "":
        return deployStorage(local.minecraftPath, true);

      case "preview":
        return deployStorage(local.minecraftPreviewPath, true);

      case "layout":
        if (!context.outputFolder) {
          context.log.error("Layout mode requires an output folder. Use -o option.");
          return undefined;
        }
        return deployStorage(context.outputFolder);

      case "server": {
        const serverPath = context.commandOptions?.serverPath ?? context.server.serverPath;
        if (!serverPath) {
          context.log.error("No server path specified. Use the --server-path option.");
          return undefined;
        }
        return deployStorage(serverPath);
      }

      case "output":
      case "folder":
        if (!context.outputFolder) {
          context.log.error("No output folder specified. Use -o option.");
          return undefined;
        }
        return deployStorage(context.outputFolder);

      default:
        // Treat as a custom folder path, which must be an existing folder rather than a file
        if (!isExistingFolder(mode)) {
          context.log.error(
            `'${Utilities.escapeControlCharacters(mode)}' is not a recognized deploy target and does not exist as a folder path. ` +
              `Valid targets: ${DEPLOY_TARGETS.join(", ")}, or the path of an existing folder.`
          );
          return undefined;
        }
        context.log.warn(
          `'${Utilities.escapeControlCharacters(mode)}' is not a recognized deploy target. Treating as custom folder path.`
        );
        return deployStorage(mode);
    }
  }
}

export const deployCommand = new DeployCommand();
