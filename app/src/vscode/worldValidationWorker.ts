// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Child process entry (bundled as core/worldValidationWorker.js) for validation including world
 * data. WorldValidationProcess starts it and sends a "start" message; this loads the folder with
 * NodeStorage, runs the same validation as validateWithWorldData, and reports progress and plain
 * IValidationItem objects back over IPC. The protocol is described in WorldValidationProcess.ts.
 */

import CreatorToolsHost, { HostType } from "../app/CreatorToolsHost";
import Project, { ProjectAutoDeploymentMode } from "../app/Project";
import Database from "../minecraft/Database";
import ZipStorage from "../storage/ZipStorage";
import NodeStorage from "../local/NodeStorage";
import LocalUtilities from "../local/LocalUtilities";
import ImageCodecNode from "../local/ImageCodecNode";
import Log from "../core/Log";
import { validateWithWorldData } from "./WorldDataValidation";
import { IValidationItem } from "./ValidationCache";
import type { IWorldValidationStartMessage, WorldValidationChildMessage } from "./WorldValidationProcess";

function send(message: WorldValidationChildMessage): Promise<void> {
  return new Promise((resolve) => {
    if (!process.send || !process.connected) {
      resolve();
      return;
    }

    process.send(message, undefined, {}, () => resolve());
  });
}

function describeError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function initializeHost(contentRoot: string) {
  const root = NodeStorage.ensureEndsWithDelimiter(contentRoot);
  const utilities = new LocalUtilities();
  utilities.basePathAdjust = root;

  CreatorToolsHost.hostType = HostType.toolsNodejs;
  CreatorToolsHost.contentWebRoot = "https://mctools.dev/";
  CreatorToolsHost.decodePng = ImageCodecNode.decodePng;
  CreatorToolsHost.encodeToPng = ImageCodecNode.encodeToPng;

  // The run only reads the project, so host storage stays in memory and nothing is written to the user's profile.
  CreatorToolsHost.prefsStorage = new ZipStorage();
  CreatorToolsHost.projectsStorage = new ZipStorage();
  CreatorToolsHost.packStorage = new ZipStorage();
  CreatorToolsHost.worldStorage = new ZipStorage();
  CreatorToolsHost.workingStorage = new ZipStorage();

  Database.contentFolder = new NodeStorage(
    root + "data" + NodeStorage.platformFolderDelimiter + "content",
    ""
  ).rootFolder;
  Database.local = utilities;

  CreatorToolsHost.init();

  const creatorTools = CreatorToolsHost.getCreatorTools();

  if (!creatorTools) {
    throw new Error("Couldn't initialize Creator Tools in the validation process.");
  }

  creatorTools.local = utilities;

  return creatorTools;
}

async function run(request: IWorldValidationStartMessage) {
  const creatorTools = initializeHost(request.contentRoot);
  const storage = new NodeStorage(NodeStorage.ensureEndsWithDelimiter(request.folderPath), "");
  const project = new Project(creatorTools, storage.rootFolder.name || "project", null);

  project.readOnlySafety = true;
  project.autoDeploymentMode = ProjectAutoDeploymentMode.noAutoDeployment;

  try {
    project.setProjectFolder(storage.rootFolder);
    await project.inferProjectItemsFromFiles();

    const infoSet = await validateWithWorldData(project, (message) => {
      void send({ type: "progress", message });
    });

    const items: IValidationItem[] = infoSet.items.map((item) => ({
      itemType: item.itemType,
      generatorId: item.generatorId,
      message: item.message,
      projectItemPath: item.projectItemPath,
    }));

    await send({ type: "result", items });
  } finally {
    project.dispose();
  }
}

async function fail(error: unknown) {
  await send({ type: "error", message: describeError(error) });
  process.exit(1);
}

process.on("uncaughtException", (error) => void fail(error));
// Match the extension host, where a stray rejected promise in a validator is logged rather than fatal.
process.on("unhandledRejection", (reason) => Log.debug(`Unhandled rejection during world validation: ${reason}`));

process.once("message", (message: IWorldValidationStartMessage) => {
  if (!message || message.type !== "start") {
    void fail(new Error("Unexpected message to the validation process."));
    return;
  }

  run(message).then(
    () => process.disconnect?.(),
    (error) => void fail(error)
  );
});
