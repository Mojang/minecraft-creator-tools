// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Project from "./Project";
import ProjectItem from "./ProjectItem";
import MCWorld from "./../minecraft/MCWorld";
import StorageUtilities from "./../storage/StorageUtilities";
import Utilities from "../core/Utilities";
import SecurityUtilities from "../core/SecurityUtilities";
import Database from "./../minecraft/Database";
import IFolder from "./../storage/IFolder";
import Log from "../core/Log";
import CreatorTools from "./CreatorTools";
import GitHubStorage from "./../github/GitHubStorage";
import AppServiceProxy, { AppServiceProxyCommands } from "./../core/AppServiceProxy";
import ZipStorage from "../storage/ZipStorage";
import { ProjectFocus } from "../app/IProjectData";
import { IWorldSettings } from "../minecraft/IWorldSettings";
import ProjectUpdateRunner from "../updates/ProjectUpdateRunner";
import CreatorToolsHost from "./CreatorToolsHost";
import HttpStorage from "../storage/HttpStorage";
import ProjectBuild, { BehaviorPackCopyExclusions } from "./ProjectBuild";
import { Generator } from "../minecraft/WorldLevelDat";
import IConversionSettings from "../core/IConversionSettings";
import { ProjectItemType } from "./IProjectItemData";
import ProjectUtilities, { ICommittedDefaultPacks } from "./ProjectUtilities";
import telemetryService from "../analytics/Telemetry";
import { TelemetryEvents, TelemetryProperties, WorldDownloadProperties } from "../analytics/TelemetryConstants";
import GalleryReader from "./gallery/GalleryReader";

export const enum FolderDeploy {
  retailFolders = 0,
  developmentFolders = 1,
  noFolders = 2,
}

export const ProjectImportExclusions = [
  "build",
  "node_modules",
  "dist",
  "lib",
  ".env",
  "*/.*",
  "out",
  "*just.config*",
  "*package-lock*",
  "*.mjs*",
  "index.json",
];

export default class ProjectExporter {
  static async generateFlatBetaApisWorldWithPacksZipBytes(creatorTools: CreatorTools, project: Project, name: string) {
    await Database.loadContent();

    if (Database.contentFolder === null) {
      Log.unexpectedNull();
      return undefined;
    }

    const mcworld = await this.generateWorldWithPacksAndContent(project, name, undefined, {
      generator: Generator.flat,
      betaApisExperiment: true,
    });

    if (!mcworld) {
      return undefined;
    }

    const newBytes = await mcworld.getBytes();

    // Track pack info for flat world
    const properties: WorldDownloadProperties = {};

    const additionalPackCount = (mcworld.worldBehaviorPacks?.length || 0) + (mcworld.worldResourcePacks?.length || 0);
    properties[TelemetryProperties.ADDITIONAL_PACKS_ADDED] = additionalPackCount > 0 ? additionalPackCount : undefined;

    const behaviorPackUuids = mcworld.worldBehaviorPacks?.map((pack) => pack.pack_id)?.join(";");
    properties[TelemetryProperties.BEHAVIOR_PACKS] = behaviorPackUuids || "";

    const resourcePackUuids = mcworld.worldResourcePacks?.map((pack) => pack.pack_id)?.join(";");
    properties[TelemetryProperties.RESOURCE_PACKS] = resourcePackUuids || "";

    telemetryService.trackEvent({
      name: TelemetryEvents.FLAT_WORLD_DOWNLOADED,
      properties,
    });

    return newBytes;
  }

  static async syncProjectFromGitHub(
    isNewProject: boolean,
    creatorTools: CreatorTools,
    gitHubRepoName: string,
    gitHubOwner: string,
    gitHubBranch: string | undefined,
    gitHubFolder: string | undefined,
    projName: string | undefined,
    project: Project | undefined,
    fileList: string[] | undefined,
    messageUpdater?: (message: string) => Promise<void>,
    dontOverwriteExistingFiles?: boolean
  ) {
    let gh = undefined;

    // Use GalleryReader to map repo names to local folder names (e.g.,
    // "minecraft-scripting-samples" → "script-samples") for bundled content.
    const localRepoFolder = GalleryReader.getLocalRepoFolder(gitHubRepoName, gitHubBranch);
    const localUrlExtension = "res/samples/" + gitHubOwner + "/" + localRepoFolder + "/" + gitHubFolder;

    if (CreatorToolsHost.isWeb) {
      gh = HttpStorage.get(Utilities.ensureEndsWithSlash(CreatorToolsHost.contentWebRoot) + localUrlExtension);
    } else if (creatorTools.local) {
      // In Node.js contexts (CLI, VS Code, Electron), use bundled samples from the
      // local package instead of downloading from GitHub. This is faster, works offline,
      // and avoids GitHub API rate limits for unauthenticated requests.
      const localGh = creatorTools.local.createStorage(localUrlExtension);

      if (localGh) {
        try {
          // Verify the local folder actually exists before committing to it
          const exists = await localGh.rootFolder.exists();
          if (exists) {
            gh = localGh;
          }
        } catch {
          // Local storage not available, will fall back to GitHub
        }
      }
    }

    // Fall back to GitHub if bundled samples aren't available
    if (!gh) {
      gh = new GitHubStorage(creatorTools.anonGitHub, gitHubRepoName, gitHubOwner, gitHubBranch, gitHubFolder);
    }

    if (!projName) {
      projName = "local " + gitHubOwner + " " + gitHubRepoName;

      if (gitHubFolder !== undefined) {
        projName += " " + gitHubFolder.replace(/\//gi, " ");
        projName = projName.replace(" behavior_packs", "");
      }
    }

    const newProjectName = await creatorTools.getNewProjectName(projName);

    if (!project) {
      project = await creatorTools.createNewProject(
        newProjectName,
        undefined,
        undefined,
        undefined,
        ProjectFocus.gameTests,
        false
      );
    }

    /*if (fileList) {
      await gh.rootFolder.setStructureFromFileList(fileList);
    } else {*/
    await gh.rootFolder.load();
    //}

    const rootFolder = await project.ensureProjectFolder();

    try {
      await StorageUtilities.syncFolderTo(
        gh.rootFolder,
        rootFolder,
        false,
        false,
        false,
        ProjectImportExclusions,
        undefined,
        messageUpdater,
        dontOverwriteExistingFiles
      );
    } catch (e) {
      Log.error("Error synchronizing from GitHub:" + (e as any).toString());
    }

    await rootFolder.saveAll();

    if (isNewProject) {
      await ProjectUtilities.renameDefaultFolders(project, projName);

      project.originalGitHubOwner = gitHubOwner;
      project.originalGitHubRepoName = gitHubRepoName;
      project.originalGitHubBranch = gitHubBranch;
      project.originalGitHubFolder = gitHubFolder;
      project.originalFileList = fileList;
    }

    await project.inferProjectItemsFromFiles(true);

    const pur = new ProjectUpdateRunner(project);

    await pur.updateProject();

    await project.save(true);

    await creatorTools.save();

    return project;
  }

  static async getPackFolder(folder: IFolder, seekingResource: boolean) {
    await folder.load();

    const manifest = folder.files["manifest.json"];

    if (manifest !== undefined) {
      const parentFolder = folder.parentFolder;

      let isResource = false;

      if (parentFolder !== null) {
        const name = StorageUtilities.canonicalizeName(parentFolder.name);

        if (name.indexOf("resource") >= 0) {
          isResource = true;
        }
      }

      if (seekingResource && isResource) {
        return folder;
      } else if (!seekingResource) {
        return folder;
      }
    } else {
      for (const folderName in folder.folders) {
        const childFolder = folder.folders[folderName];

        if (childFolder !== undefined && !childFolder.errorStatus) {
          const result = (await ProjectExporter.getPackFolder(childFolder, seekingResource)) as IFolder | undefined;

          if (result !== undefined) {
            return result;
          }
        }
      }
    }

    return undefined;
  }

  static async ensureWorldsFolder(rootMinecraftFolder: IFolder) {
    let worldsFolder = await rootMinecraftFolder.getFolderFromRelativePath("/minecraftWorlds/");

    if (!worldsFolder) {
      worldsFolder = await rootMinecraftFolder.getFolderFromRelativePath("/worlds/");
    }

    if (!worldsFolder) {
      worldsFolder = await rootMinecraftFolder.ensureFolderFromRelativePath("/minecraftWorlds/");
    }

    if (!worldsFolder) {
      Log.unexpectedUndefined("EWF");
      return undefined;
    }

    await worldsFolder.ensureExists();

    return worldsFolder;
  }

  static async ensureMinecraftWorldsFolder(creatorTools: CreatorTools) {
    if (!creatorTools.defaultDeploymentStorage) {
      Log.unexpectedUndefined("EMWF");
      return undefined;
    }

    let isAvailable = creatorTools.defaultDeploymentStorage.available;

    if (isAvailable === undefined) {
      isAvailable = await creatorTools.defaultDeploymentStorage.getAvailable();
    }

    if (!isAvailable) {
      return;
    }

    return await this.ensureWorldsFolder(creatorTools.defaultDeploymentStorage.rootFolder);
  }

  /** The script build problems from each project's latest prepareProject that failed; see getScriptBuildErrors. */
  private static readonly scriptBuildErrors = new WeakMap<Project, string[]>();

  /**
   * Why the project's latest prepareProject failed to build its scripts, one problem per entry (such as
   * "scripts/main.ts:3:5: Expected ';' but found 'x'"), or undefined when they built. Callers that only see
   * an export or deploy fail, such as the CLI, use it to say why.
   */
  static getScriptBuildErrors(project: Project): string[] | undefined {
    return ProjectExporter.scriptBuildErrors.get(project);
  }

  static async prepareProject(project: Project): Promise<ProjectBuild | undefined> {
    ProjectExporter.scriptBuildErrors.delete(project);

    // let property edits still being written to the pack manifests (such as a version change) finish first
    await ProjectUtilities.whenManifestsSynced(project);

    await ProjectExporter.updateProjects(project);

    await project.save();

    const projectBuild = new ProjectBuild(project);

    await projectBuild.build();

    if (projectBuild.isInErrorState) {
      project.appendErrors(projectBuild);
      ProjectExporter.scriptBuildErrors.set(
        project,
        (projectBuild.errorMessages ?? []).map((error) => error.message)
      );
      return undefined;
    }

    return projectBuild;
  }

  static async deployProject(
    creatorTools: CreatorTools,
    project: Project,
    deployTargetFolder: IFolder,
    folderDeploy: FolderDeploy = FolderDeploy.developmentFolders
  ) {
    const ctProjectBuild = await ProjectExporter.prepareProject(project);

    if (!ctProjectBuild) {
      return false;
    }

    // one hold for both copies of the resource pack, so a version change can't come between them
    return await ProjectUtilities.holdManifests(project, async (packs) => {
      await ProjectExporter.copyProjectPacks(
        project,
        ctProjectBuild,
        deployTargetFolder,
        packs,
        undefined,
        folderDeploy
      );

      await deployTargetFolder.saveAll();

      const rpFolderName =
        folderDeploy === FolderDeploy.noFolders
          ? undefined
          : folderDeploy === FolderDeploy.developmentFolders
            ? "development_resource_packs"
            : "resource_packs";

      if (rpFolderName) {
        const targetResourcePacksFolder = deployTargetFolder.ensureFolder(rpFolderName);
        const rpDeployFolderExists = await targetResourcePacksFolder.exists();

        if (rpDeployFolderExists) {
          await project.ensureProjectFolder();

          const rpi = await project.getDefaultResourcePackFolder();

          if (rpi) {
            // storageName, not name, so renaming the project doesn't leave a stale copy behind under the old name.
            // A project's name is whatever its creator typed, so the folder gets a safe version of it, which another
            // project's name can't share.
            const deployProjectFolder = targetResourcePacksFolder.ensureFolder(
              SecurityUtilities.toDistinctSafePathSegment(project.storageName, "project")
            );

            await deployProjectFolder.ensureExists();

            await StorageUtilities.syncFolderTo(rpi, deployProjectFolder, true, true, true, [
              "/mcworlds",
              "/minecraftWorlds",
            ]);
          }
        }
      }

      return true;
    });
  }

  /**
   * Copies the project's default packs, with its built scripts, into `targetFolder`, and adds references to them to
   * `mcworld`. Version and UUID changes requested meanwhile wait until it's done (see ProjectUtilities.holdManifests),
   * so the copied manifests and the references match. Save the project first (prepareProject does).
   */
  static async deployProjectPacks(
    project: Project,
    projectBuild: ProjectBuild,
    targetFolder: IFolder,
    mcworld?: MCWorld,
    useDeveloperFolders?: FolderDeploy
  ) {
    await ProjectUtilities.holdManifests(project, (packs) =>
      ProjectExporter.copyProjectPacks(project, projectBuild, targetFolder, packs, mcworld, useDeveloperFolders)
    );
  }

  /**
   * The name of the folder a world deploys to: its name and the time. The name comes from the world's
   * levelname.txt, and the time has a ":", so the folder gets a safe version, which no other world name or time can
   * share (a deploy replaces what's in the folder).
   */
  static getWorldDeployFolderName(worldName: string, date: Date): string {
    return SecurityUtilities.toDistinctSafePathSegment(worldName + " - " + Utilities.getFriendlySummary(date), "world");
  }

  /**
   * The name of the folder a pack copies into: its folder's name, checked (StorageUtilities.ensureSafeDeployFolderName),
   * since it comes from content. "" (a pack that is its storage's root folder) copies into the packs folder itself,
   * as it always has.
   */
  private static getPackTargetName(name: string, what: string): string {
    return name === "" ? name : StorageUtilities.ensureSafeDeployFolderName(name, what);
  }

  /** Does deployProjectPacks' copy, within ProjectUtilities.holdManifests, which gives it `packs`. */
  private static async copyProjectPacks(
    project: Project,
    projectBuild: ProjectBuild,
    targetFolder: IFolder,
    packs: ICommittedDefaultPacks,
    mcworld?: MCWorld,
    useDeveloperFolders?: FolderDeploy
  ) {
    const activeBehaviorPackFolder = await project.getDefaultBehaviorPackFolder();
    const activeResourcePackFolder = await project.getDefaultResourcePackFolder();
    const nameSuffix = useDeveloperFolders === FolderDeploy.noFolders ? ["_bp", "_rp"] : ["", ""];

    // Both names are checked before either pack is copied, so a name that can't be used doesn't leave half a deploy.
    const bpTargetName = activeBehaviorPackFolder
      ? ProjectExporter.getPackTargetName(activeBehaviorPackFolder.ensuredName + nameSuffix[0], "the behavior pack")
      : undefined;
    const rpTargetName = activeResourcePackFolder
      ? ProjectExporter.getPackTargetName(activeResourcePackFolder.ensuredName + nameSuffix[1], "the resource pack")
      : undefined;

    const bpGroupFolder =
      useDeveloperFolders === FolderDeploy.noFolders
        ? targetFolder
        : targetFolder.ensureFolder(
            useDeveloperFolders === FolderDeploy.developmentFolders ? "development_behavior_packs" : "behavior_packs"
          );

    await bpGroupFolder.ensureExists();

    const scriptsFolder = await project.getMainScriptsFolder();

    if (activeBehaviorPackFolder && bpTargetName !== undefined) {
      const bpTargetFolder = bpGroupFolder.ensureFolder(bpTargetName);

      await bpTargetFolder.ensureExists();

      // Minecraft runs only JavaScript, so TypeScript source stays out of the pack, including when
      // the behavior pack is the project's root folder and holds scripts/main.ts itself.
      await StorageUtilities.syncFolderTo(
        activeBehaviorPackFolder,
        bpTargetFolder,
        true,
        true,
        false,
        BehaviorPackCopyExclusions
      );

      if (scriptsFolder && scriptsFolder.parentFolder !== activeBehaviorPackFolder) {
        const scriptsTargetFolder = bpTargetFolder.ensureFolder("scripts");

        await scriptsTargetFolder.ensureExists();

        await StorageUtilities.syncFolderTo(scriptsFolder, scriptsTargetFolder, true, true, false, ["*.ts"]);
      }

      // The built bundle goes last, so it replaces a same-named .js copied from scripts/.
      await projectBuild.syncToBehaviorPack(bpTargetFolder);

      if (mcworld) {
        mcworld.ensureBehaviorPack(
          packs.behaviorPackUniqueId,
          packs.behaviorPackVersion,
          activeBehaviorPackFolder.name
        );
      }

      await bpTargetFolder.saveAll();
    }

    if (activeResourcePackFolder && rpTargetName !== undefined) {
      const rpGroupFolder =
        useDeveloperFolders === FolderDeploy.noFolders
          ? targetFolder
          : targetFolder.ensureFolder(
              useDeveloperFolders === FolderDeploy.developmentFolders ? "development_resource_packs" : "resource_packs"
            );

      await rpGroupFolder.ensureExists();

      const rpTargetFolder = rpGroupFolder.ensureFolder(rpTargetName);

      await rpTargetFolder.ensureExists();

      await StorageUtilities.syncFolderTo(activeResourcePackFolder, rpTargetFolder, true, true, false, [
        "mcworlds",
        "db",
        "level.dat",
        "level.dat_old",
        "levelname.txt",
        "behavior_packs",
        "resource_packs",
      ]);

      if (mcworld) {
        mcworld.ensureResourcePack(
          packs.resourcePackUniqueId,
          packs.resourcePackVersion,
          activeResourcePackFolder.name
        );

        await rpTargetFolder.saveAll();
      }
    }
  }

  static async deployAsWorldAndTestAssets(
    creatorTools: CreatorTools,
    project: Project,
    worldProjectItem: ProjectItem,
    returnZipBytes: boolean,
    deployFolder?: IFolder
  ) {
    let mcworld: MCWorld | undefined;

    const operId = await creatorTools.notifyOperationStarted(
      "Deploying world '" + worldProjectItem.name + "' and test assets."
    );

    if (!worldProjectItem.isContentLoaded) {
      await worldProjectItem.loadContent();
    }

    const itemFile = worldProjectItem.primaryFile;
    if (!itemFile && !worldProjectItem.defaultFolder) {
      Log.unexpectedUndefined("DAWATA");
      return;
    }

    if (worldProjectItem.defaultFolder) {
      mcworld = await MCWorld.ensureMCWorldOnFolder(worldProjectItem.defaultFolder, project);
    } else if (itemFile) {
      mcworld = await MCWorld.ensureOnFile(itemFile, project);
    }

    if (!mcworld) {
      Log.debugAlert("Could not find respective world.");
      return;
    }

    const projectBuild = await ProjectExporter.prepareProject(project);

    if (!projectBuild) {
      await creatorTools.notifyOperationEnded(operId, "Packaging the world not be completed.", undefined, true);
      return;
    }

    const dateNow = new Date();

    const worldFolderName = ProjectExporter.getWorldDeployFolderName(mcworld.name, dateNow);

    let targetFolder: IFolder | undefined;
    let zipStorage: ZipStorage | undefined;

    if (deployFolder) {
      const worldsFolder = await ProjectExporter.ensureWorldsFolder(deployFolder);

      if (!worldsFolder) {
        Log.unexpectedUndefined("DAWATAB");
        return;
      }

      targetFolder = worldsFolder.ensureFolder(worldFolderName);

      await targetFolder.ensureExists();
    } else if (returnZipBytes) {
      zipStorage = new ZipStorage();

      targetFolder = zipStorage.rootFolder;
    } else {
      const worldsFolder = await ProjectExporter.ensureMinecraftWorldsFolder(creatorTools);

      if (!worldsFolder) {
        Log.unexpectedUndefined("DAWATAC");
        return;
      }

      targetFolder = worldsFolder.ensureFolder(worldFolderName);

      await targetFolder.ensureExists();
    }

    await mcworld.syncFolderTo(targetFolder);

    if (projectBuild) {
      await ProjectExporter.deployProjectPacks(project, projectBuild, targetFolder, mcworld);
    }

    const creatorToolsProject = await Database.ensureCreatorToolsIngameProject();

    if (creatorToolsProject) {
      const ctProjectBuild = await ProjectExporter.prepareProject(creatorToolsProject);

      if (ctProjectBuild) {
        await ProjectExporter.deployProjectPacks(creatorToolsProject, ctProjectBuild, targetFolder, mcworld);
      }

      await mcworld.save();
    }

    await targetFolder.saveAll();

    const newMcWorld = await MCWorld.ensureMCWorldOnFolder(targetFolder);

    if (!newMcWorld) {
      Log.debugAlert("Could not build new world.");
      return;
    }

    //    newMcWorld.betaApisExperiment = true;

    await targetFolder.saveAll();

    await newMcWorld.save();

    await creatorTools.notifyOperationEnded(operId, "World + local test assets deploy completed.");

    if (zipStorage) {
      const zipBytes = await zipStorage.generateUint8ArrayAsync();

      return zipBytes;
    }

    return undefined;
  }

  static async deployAsWorld(
    creatorTools: CreatorTools,
    project: Project,
    worldProjectItem: ProjectItem,
    returnZipBytes: boolean,
    deployFolder?: IFolder
  ) {
    let mcworld: MCWorld | undefined;
    const operId = await creatorTools.notifyOperationStarted("Deploying world '" + worldProjectItem.name + "'");

    if (!worldProjectItem.isContentLoaded) {
      await worldProjectItem.loadContent();
    }

    if (!worldProjectItem.primaryFile && !worldProjectItem.defaultFolder) {
      Log.unexpectedUndefined("DAWATA");
      return;
    }

    if (worldProjectItem.defaultFolder) {
      mcworld = await MCWorld.ensureMCWorldOnFolder(worldProjectItem.defaultFolder, project);
    } else if (worldProjectItem.primaryFile) {
      mcworld = await MCWorld.ensureOnFile(worldProjectItem.primaryFile, project);
    }

    if (!mcworld) {
      Log.debugAlert("Could not find respective world.");
      return;
    }

    const projectBuild = await ProjectExporter.prepareProject(project);

    if (!projectBuild) {
      await creatorTools.notifyOperationEnded(operId, "Packaging the world not be completed.", undefined, true);
      return;
    }

    const dateNow = new Date();

    const worldFolderName = ProjectExporter.getWorldDeployFolderName(mcworld.name, dateNow);

    let targetFolder: IFolder | undefined;
    let zipStorage: ZipStorage | undefined;

    if (deployFolder) {
      const worldsFolder = await ProjectExporter.ensureWorldsFolder(deployFolder);

      if (!worldsFolder) {
        Log.unexpectedUndefined("DAWATAB");
        return;
      }

      targetFolder = worldsFolder.ensureFolder(worldFolderName);

      await targetFolder.ensureExists();
    } else if (returnZipBytes) {
      zipStorage = new ZipStorage();

      targetFolder = zipStorage.rootFolder;
    } else {
      const worldsFolder = await ProjectExporter.ensureMinecraftWorldsFolder(creatorTools);

      if (!worldsFolder) {
        Log.unexpectedUndefined("DAWATAC");
        return;
      }

      targetFolder = worldsFolder.ensureFolder(worldFolderName);

      await targetFolder.ensureExists();
    }

    await mcworld.syncFolderTo(targetFolder);

    await targetFolder.saveAll();

    await creatorTools.notifyOperationEnded(operId, "World + local assets deploy completed.");

    if (zipStorage) {
      const zipBytes = await zipStorage.generateUint8ArrayAsync();

      return zipBytes;
    }

    return undefined;
  }
  static async updateProjects(project: Project) {
    const pur = new ProjectUpdateRunner(project);

    await pur.updateProject(["SCRIPTMODULE"]);
  }

  static async generateWorldWithPacks(
    creatorTools: CreatorTools,
    project: Project,
    worldSettings: IWorldSettings,
    targetFolder?: IFolder
  ) {
    const operId = await creatorTools.notifyOperationStarted("Generating world and packs for '" + project.name + "'.");

    const projectBuild = await ProjectExporter.prepareProject(project);

    if (projectBuild === undefined) {
      await creatorTools.notifyOperationEnded(operId);
      return;
    }

    let mcworld = undefined;

    if (targetFolder === undefined) {
      mcworld = new MCWorld();

      mcworld.ensureZipStorage();

      targetFolder = mcworld.effectiveRootFolder;

      if (targetFolder === undefined) {
        Log.throwUnexpectedUndefined("PEPW");
        return;
      }
    } else {
      mcworld = await MCWorld.ensureMCWorldOnFolder(targetFolder);
    }

    if (!mcworld) {
      Log.debugAlert("Could not find respective world.");
      return;
    }

    await mcworld.loadMetaFiles(false);

    await mcworld.applyWorldSettings(worldSettings);

    await ProjectExporter.ensureExperimentsEnabledOnWorld(mcworld, project);

    if (projectBuild) {
      await ProjectExporter.deployProjectPacks(project, projectBuild, targetFolder, mcworld);
    }

    mcworld.name = project.name;

    await targetFolder.saveAll();

    await mcworld.save();

    const properties: WorldDownloadProperties = {};

    const additionalPackCount = (mcworld.worldBehaviorPacks?.length || 0) + (mcworld.worldResourcePacks?.length || 0);
    properties[TelemetryProperties.ADDITIONAL_PACKS_ADDED] = additionalPackCount > 0 ? additionalPackCount : undefined;

    const behaviorPackUuids = mcworld.worldBehaviorPacks?.map((pack) => pack.pack_id)?.join(";");
    properties[TelemetryProperties.BEHAVIOR_PACKS] = behaviorPackUuids || "";

    const resourcePackUuids = mcworld.worldResourcePacks?.map((pack) => pack.pack_id)?.join(";");
    properties[TelemetryProperties.RESOURCE_PACKS] = resourcePackUuids || "";

    const levelDat = mcworld.levelData;
    if (levelDat) {
      properties[TelemetryProperties.GAME_TYPE] = levelDat.gameType;
      properties[TelemetryProperties.DIFFICULTY] = levelDat.difficulty;
      properties[TelemetryProperties.MAP_STYLE] = levelDat.generator ?? (levelDat.flatWorldLayers ? "flat" : undefined);
      properties[TelemetryProperties.SEED] = levelDat.randomSeed;
    }

    properties[TelemetryProperties.WORLD_TEMPLATE_USED] = worldSettings?.worldTemplateReferences?.length
      ? true
      : undefined;

    telemetryService.trackEvent({
      name: TelemetryEvents.CUSTOM_WORLD_DOWNLOADED,
      properties,
    });

    await creatorTools.notifyOperationEnded(
      operId,
      "World + local assets generation for '" + targetFolder.fullPath + "' completed."
    );

    return mcworld;
  }

  static async deployProjectAndGeneratedWorldTo(
    creatorTools: CreatorTools,
    project: Project,
    worldSettings: IWorldSettings,
    deployFolder: IFolder
  ) {
    const operId = await creatorTools.notifyOperationStarted(
      "Deploying project '" + project.name + "' plus world and test assets."
    );

    await project.ensureLoadedProjectFolder();

    const worldFolderName = project.deployWorldId;
    const title = project.name + " Test World";

    let targetFolder: IFolder | undefined;

    if (deployFolder) {
      const worldsFolder = await ProjectExporter.ensureWorldsFolder(deployFolder);

      if (!worldsFolder) {
        Log.unexpectedUndefined("DPWATAD");
        return;
      }

      targetFolder = worldsFolder.ensureFolder(worldFolderName);

      await targetFolder.ensureExists();
    } else {
      const worldsFolder = await ProjectExporter.ensureMinecraftWorldsFolder(creatorTools);

      if (!worldsFolder) {
        Log.unexpectedUndefined("DPWATAE");
        return;
      }

      targetFolder = worldsFolder.ensureFolder(worldFolderName);

      await targetFolder.ensureExists();
    }

    const mcworld = await ProjectExporter.generateWorldWithPacks(creatorTools, project, worldSettings, targetFolder);

    // Without a world (its scripts didn't build, for example), there's nothing deployed to name.
    if (!mcworld) {
      await creatorTools.notifyOperationEnded(operId, undefined, undefined, true);
      return undefined;
    }

    await targetFolder.saveAll();

    await mcworld.save();

    await project.save();

    await creatorTools.notifyOperationEnded(
      operId,
      "World + local assets deploy to '" + targetFolder.fullPath + "' completed."
    );

    return title;
  }

  static async deployAsFlatPackRefWorld(creatorTools: CreatorTools, project: Project) {
    await creatorTools.notifyStatusUpdate("Saving...");
    await ProjectExporter.updateProjects(project);

    await project.save();
    await creatorTools.notifyStatusUpdate("Saved");

    let deployTarget = creatorTools.defaultDeploymentTarget;

    // only do an explicit deploy here autodeployment is not turned on; otherwise, deployment should happen in the save() above.
    if (
      //  project.autoDeploymentMode !== ProjectAutoDeploymntMode.deployOnSave &&
      deployTarget &&
      deployTarget.deployBehaviorPacksFolder !== null &&
      creatorTools.activeMinecraft
    ) {
      await creatorTools.notifyStatusUpdate("Deploying pack add-ons");
      creatorTools.activeMinecraft.syncWithDeployment();
      await creatorTools.notifyStatusUpdate("Deployed");
    }

    const hash = project.defaultBehaviorPackUniqueId + "|";

    if (
      (project.lastMapDeployedHash === undefined || project.lastMapDeployedHash !== hash) &&
      creatorTools.workingStorage !== null
    ) {
      await ProjectExporter.generateAndInvokeFlatPackRefMCWorld(creatorTools, project);

      project.lastMapDeployedHash = hash;
      project.lastMapDeployedDate = new Date();
    }
  }

  static async convertWorld(
    creatorTools: CreatorTools,
    project: Project,
    settings: IConversionSettings,
    world?: MCWorld
  ) {
    if (!world) {
      return;
    }

    if (creatorTools.workingStorage === null) {
      Log.fail("Did not find expected working storage.");
      return;
    }
    const dtNow = new Date();
    const tempWorkingPathName = "WorldConvert" + Utilities.getDateStr(dtNow);

    const workingFolder = creatorTools.workingStorage.rootFolder.ensureFolder(tempWorkingPathName);

    await workingFolder.ensureExists();

    if (world) {
      const inputFolder = workingFolder.ensureFolder("source-" + settings.name);

      await inputFolder.ensureExists();

      await world.copyAsFolderTo(inputFolder);
    }

    const jsonContent = JSON.stringify(settings);

    await AppServiceProxy.sendAsync(AppServiceProxyCommands.convertFile, jsonContent, true);

    await workingFolder.load(true);

    if (workingFolder.folderExists(settings.name)) {
      const outputFolder = workingFolder.ensureFolder(settings.name);

      const zs = new ZipStorage();

      await StorageUtilities.syncFolderTo(outputFolder, zs.rootFolder, false, false, false);

      const resultBytes = await zs.generateCompressedUint8ArrayAsync();

      return resultBytes;
    }

    return undefined;
  }

  static async syncFlatPackRefWorldTo(
    creatorTools: CreatorTools,
    project: Project,
    worldFolder: IFolder,
    name: string
  ) {
    if (creatorTools.workingStorage === null) {
      Log.fail("Did not find expected working storage.");
      return;
    }

    const mcworld = await ProjectExporter.generateFlatGameTestWorldWithPackRefs(project, name);

    if (mcworld !== undefined) {
      // Log.debugAlert("Synchronizing '" + worldFolder.name + "' with '" + worldFolder.files.length + "' files");

      await mcworld.syncFolderTo(worldFolder);
    } else {
      Log.fail("Could not retrieve flat game test world");
    }
  }

  static async generateAndInvokeFlatPackRefMCWorld(creatorTools: CreatorTools, project: Project) {
    if (creatorTools.workingStorage === null) {
      Log.fail("Did not find expected working storage.");
      return;
    }

    // a working file, so it's named after the storage name: a project's name can have characters a file name can't
    const fileName = project.storageName + " flatpack.mcworld";
    const name = project.name + " Flat";

    const mcworld = await ProjectExporter.generateFlatGameTestWorldWithPackRefs(project, name);

    if (mcworld !== undefined) {
      const newBytes = await mcworld.getBytes();

      if (newBytes !== undefined) {
        const file = creatorTools.workingStorage.rootFolder.ensureFile(fileName);

        file.setContent(newBytes);

        await file.saveContent();

        if (AppServiceProxy.hasAppService) {
          await AppServiceProxy.sendAsync(AppServiceProxyCommands.shellOpenPath, file.fullPath);
        }
      }
    }
  }

  static async generateFlatGameTestWorldWithPackRefs(project: Project, worldName: string) {
    await Database.loadContent();

    if (Database.contentFolder === null) {
      Log.unexpectedContentState();
      return undefined;
    }

    const file = Database.contentFolder.ensureFile("flatcreativegt.mcworld");

    if (!file.isContentLoaded) {
      await file.loadContent();
    }

    if (file.content instanceof Uint8Array) {
      const mcworld = await this.generateBetaApisWorldWithPackRefs(project, worldName, file.content);

      return mcworld;
    }

    Log.fail("Unexpectedly could not find default content.");

    return undefined;
  }

  static async generateMCAddonAsZip(
    creatorTools: CreatorTools,
    project: Project,
    returnAsBlob: boolean
  ): Promise<Blob | Uint8Array | undefined> {
    const operId = await creatorTools.notifyOperationStarted("Exporting '" + project.name + "' as MCPack");

    // End this operation on every path, or the status area keeps showing it as active.
    // Failures end it without a message: callers report them.
    let completionMessage: string | undefined;
    try {
      const zipStorage = new ZipStorage();

      const projectBuild = await ProjectExporter.prepareProject(project);

      if (!projectBuild) {
        return undefined;
      }

      await ProjectExporter.deployProjectPacks(
        project,
        projectBuild,
        zipStorage.rootFolder,
        undefined,
        FolderDeploy.noFolders
      );

      await zipStorage.rootFolder.saveAll();

      if (returnAsBlob) {
        const zipBinary = await zipStorage.generateBlobAsync();
        completionMessage = "Export MCPack of '" + project.name + "' created; downloading...";
        return zipBinary;
      }

      return await zipStorage.generateUint8ArrayAsync();
    } finally {
      await creatorTools.notifyOperationEnded(operId, completionMessage);
    }
  }

  static async generateWorldWithPacksAndContent(
    project: Project,
    worldName: string,
    worldContent?: Uint8Array,
    worldSettings?: IWorldSettings
  ): Promise<MCWorld | undefined> {
    await project.ensureLoadedProjectFolder();

    const mcworld = new MCWorld();

    if (worldContent) {
      mcworld.loadFromBytes(worldContent);
    } else if (!worldSettings) {
      const levelDat = mcworld.ensureLevelData();
      levelDat.ensureDefaults();
    }

    if (worldSettings) {
      mcworld.applyWorldSettings(worldSettings);
    }

    mcworld.project = project;

    const projectBuild = await ProjectExporter.prepareProject(project);

    if (!projectBuild) {
      return undefined;
    }

    await this.ensureExperimentsEnabledOnWorld(mcworld, project);

    mcworld.name = worldName;

    await ProjectExporter.deployProjectPacks(project, projectBuild, mcworld.storage.rootFolder, mcworld);

    return mcworld;
  }

  static async ensureExperimentsEnabledOnWorld(mcworld: MCWorld, project: Project) {
    const itemsCopy = project.getItemsCopy();

    for (const projectItem of itemsCopy) {
      if (projectItem.itemType === ProjectItemType.behaviorPackManifestJson) {
        if (!projectItem.isContentLoaded) {
          await projectItem.loadContent();
        }

        const itemFile = projectItem.primaryFile;

        if (itemFile) {
          if (!itemFile.isContentLoaded) {
            await itemFile.loadContent();
          }

          let content = itemFile.content;

          if (typeof content === "string" && content.indexOf("-beta") >= 0) {
            mcworld.betaApisExperiment = true;
          }
        }
      } else if (projectItem.itemType === ProjectItemType.resourcePackManifestJson) {
        if (!projectItem.isContentLoaded) {
          await projectItem.loadContent();
        }

        const itemFile = projectItem.primaryFile;
        if (itemFile) {
          if (!itemFile.isContentLoaded) {
            await itemFile.loadContent();
          }

          let content = itemFile.content;

          if (typeof content === "string" && content.indexOf("pbr") >= 0 && content.indexOf("capabilities") >= 0) {
            mcworld.deferredTechnicalPreviewExperiment = true;
          }
        }
      }
    }
  }

  static async generateBetaApisWorldWithPackRefs(
    project: Project,
    worldName: string,
    worldContent: Uint8Array
  ): Promise<MCWorld> {
    const mcworld = new MCWorld();
    mcworld.project = project;

    await mcworld.loadFromBytes(worldContent);

    const behaviorPackFolder = await project.getDefaultBehaviorPackFolder();
    const resourcePackFolder = await project.getDefaultResourcePackFolder();

    // reference the packs' UUIDs and versions as their stored manifests have them, while version and UUID changes wait
    await ProjectUtilities.holdManifests(project, async (packs) => {
      if (behaviorPackFolder !== null) {
        mcworld.ensureBehaviorPack(packs.behaviorPackUniqueId, packs.behaviorPackVersion, project.name);
      }

      if (resourcePackFolder !== null) {
        mcworld.ensureResourcePack(packs.resourcePackUniqueId, packs.resourcePackVersion, project.name);
      }
    });

    mcworld.betaApisExperiment = true;
    mcworld.name = worldName;

    return mcworld;
  }
}
