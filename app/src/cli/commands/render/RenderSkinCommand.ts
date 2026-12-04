// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Command } from "commander";
import { TaskType } from "../../ClUtils";
import { ICommand, ICommandMetadata, CommandBase } from "../../core/ICommand";
import { ICommandContext, ErrorCodes } from "../../core/ICommandContext";
import { configureRenderGpuOptions } from "./RenderGpuOptions";
import { configureRenderPresentationOptions, getRenderPresentationOptions } from "./RenderPresentationOptions";
import { defaultSkinOutputPath, renderSkins, resolveSingleSkin, resolveSkinRenderOptions } from "./SkinRenderSupport";

export class RenderSkinCommand extends CommandBase implements ICommand {
  readonly metadata: ICommandMetadata = {
    name: "render skin",
    description: "Render one skin from a skin-pack project to an image.",
    taskType: TaskType.renderSkin,
    aliases: [],
    requiresProjects: true,
    isWriteCommand: true,
    isEditInPlace: false,
    isLongRunning: true,
    category: "Render",
    globalOptionGroups: ["input", "projects", "force"],
    examples: [
      { command: 'mct render skin TestSkin1 preview.png -i "./My Skin Pack"' },
      {
        command:
          'mct render skin alex_skin.png study.png -i "./My Skin Pack" --appearance textured --all-views --no-gpu',
        description: "Render a repeatable four-view skin study",
      },
    ],
    learnMore: [
      "The skin selector matches an exact localization_name or texture path in skins.json.",
      "Use --skins-json when a project contains more than one skin catalog.",
      "Classic and slim player geometry come from the skin entry; no separate .geo.json file is required.",
      "Existing output files require --force; forced replacements are atomic.",
    ],
    arguments: [
      {
        name: "skin",
        description: "Exact localization name or texture path from skins.json.",
        required: true,
        contextField: "mode",
      },
      {
        name: "outputPath",
        description: "PNG path. Defaults to <localization_name>.png.",
        required: false,
        contextField: "newName",
      },
    ],
  };

  configure(command: Command): void {
    configureRenderGpuOptions(command);
    configureRenderPresentationOptions(command);
    command
      .option("--skins-json <path>", "Skin catalog path within the project", "skins.json")
      .option("--port <port>", "Use a specific localhost port for the temporary render server")
      .option("--port-start <port>", "First port in the random temporary render server range", "6200")
      .option("--port-end <port>", "Last port in the random temporary render server range", "6299")
      .option(
        "--render-wait-ms <milliseconds>",
        "Extra milliseconds to wait before capture; capture always waits for the skin texture to load",
        "0"
      )
      .option("--canvas-timeout-ms <milliseconds>", "Milliseconds to wait for the viewer canvas", "15000");
  }

  async execute(context: ICommandContext): Promise<void> {
    this.logStart(context);
    if (!context.mode) {
      context.log.error("No skin specified. Usage: mct render skin <skin> [outputPath] -i <project>");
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
    const catalogPath = String(context.commandOptions?.skinsJson ?? "skins.json");

    const requests = [];
    for (const project of context.projects) {
      const skin = await resolveSingleSkin(context, project, catalogPath, context.mode);
      if (!skin) return;
      requests.push({ resolved: skin, outputPath: context.newName ?? defaultSkinOutputPath(skin.skin) });
    }
    await renderSkins(context, requests, renderOptions);
    if (context.exitCode !== 0) return;
    this.logComplete(context);
  }
}

export const renderSkinCommand = new RenderSkinCommand();
