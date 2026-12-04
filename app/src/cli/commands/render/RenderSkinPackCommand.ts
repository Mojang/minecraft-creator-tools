// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as path from "path";
import { Command } from "commander";
import { TaskType } from "../../ClUtils";
import { ICommand, ICommandMetadata, CommandBase } from "../../core/ICommand";
import { ICommandContext, ErrorCodes } from "../../core/ICommandContext";
import { configureRenderGpuOptions } from "./RenderGpuOptions";
import { configureRenderPresentationOptions, getRenderPresentationOptions } from "./RenderPresentationOptions";
import {
  defaultSkinPackOutputFolder,
  ISkinRenderRequest,
  renderSkins,
  resolveSkinPack,
  resolveSkinRenderOptions,
  skinPackOutputPath,
} from "./SkinRenderSupport";

export class RenderSkinPackCommand extends CommandBase implements ICommand {
  readonly metadata: ICommandMetadata = {
    name: "render skinpack",
    description: "Render every skin in a skin-pack catalog while reusing one browser session.",
    taskType: TaskType.renderSkinPack,
    aliases: [],
    requiresProjects: true,
    isWriteCommand: true,
    isEditInPlace: false,
    isLongRunning: true,
    category: "Render",
    globalOptionGroups: ["input", "projects", "force"],
    examples: [
      { command: 'mct render skinpack skins.json ./renders -i "./My Skin Pack"' },
      {
        command:
          'mct render skinpack skins.json ./studies --if "./My Skin Pack.mcpack" --all-views --width 512 --height 384 --no-gpu',
        description: "Render four-view sheets directly from a packaged skin pack",
      },
    ],
    learnMore: [
      "Output names are stable catalog order plus a sanitized localization name.",
      "A failed or unsupported skin makes the command fail rather than silently skipping the entry.",
      "Existing output files require --force; forced replacements are atomic.",
      "Use render skin when only one catalog entry is needed.",
    ],
    arguments: [
      {
        name: "skinsJsonPath",
        description: "Path to skins.json within the project.",
        required: true,
        contextField: "mode",
      },
      {
        name: "outputFolder",
        description: "Folder for rendered PNGs. Defaults to a folder based on the catalog serialize_name.",
        required: false,
        contextField: "newName",
      },
    ],
  };

  configure(command: Command): void {
    configureRenderGpuOptions(command);
    configureRenderPresentationOptions(command);
    command
      .option("--port <port>", "Use a specific localhost port for the temporary render server")
      .option("--port-start <port>", "First port in the random temporary render server range", "6200")
      .option("--port-end <port>", "Last port in the random temporary render server range", "6299")
      .option(
        "--render-wait-ms <milliseconds>",
        "Extra milliseconds to wait before each capture; capture always waits for skin textures to load",
        "0"
      )
      .option("--canvas-timeout-ms <milliseconds>", "Milliseconds to wait for the viewer canvas", "15000");
  }

  async execute(context: ICommandContext): Promise<void> {
    this.logStart(context);
    if (!context.mode) {
      context.log.error(
        "No skin catalog specified. Usage: mct render skinpack <skinsJsonPath> [outputFolder] -i <project>"
      );
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }
    if (context.projectCount === 0) {
      context.log.error("No project specified. Use -i or --if to specify a skin-pack project.");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }
    const presentation = getRenderPresentationOptions(context);
    if (!presentation) return;
    const renderOptions = resolveSkinRenderOptions(context, presentation);
    if (!renderOptions) return;

    const requests: ISkinRenderRequest[] = [];
    for (const project of context.projects) {
      const skins = await resolveSkinPack(context, project, context.mode);
      if (!skins || skins.length === 0) {
        if (skins?.length === 0) {
          context.log.error(`Skin catalog contains no skins: ${context.mode}`);
          context.setExitCode(ErrorCodes.INIT_ERROR);
        }
        return;
      }
      let outputFolder = context.newName;
      if (!outputFolder) {
        try {
          outputFolder = defaultSkinPackOutputFolder(skins[0].packName);
        } catch (error) {
          context.log.error(error instanceof Error ? error.message : String(error));
          context.setExitCode(ErrorCodes.INIT_ERROR);
          return;
        }
      }
      requests.push(
        ...skins.map((resolved, index) => ({
          resolved,
          outputPath: skinPackOutputPath(path.resolve(outputFolder), index, resolved.skin),
        }))
      );
    }
    await renderSkins(context, requests, renderOptions);
    if (context.exitCode !== 0) return;
    this.logComplete(context);
  }
}

export const renderSkinPackCommand = new RenderSkinPackCommand();
