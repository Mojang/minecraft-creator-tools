// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import Log from "../core/Log";
import Utilities from "../core/Utilities";
import MinecraftUtilities from "../minecraft/MinecraftUtilities";
import BrowserFolder from "../storage/BrowserFolder";
import IFolder from "../storage/IFolder";
import StorageUtilities from "../storage/StorageUtilities";
import ZipStorage from "../storage/ZipStorage";
import type CreatorTools from "./CreatorTools";
import { ProjectFocus, ProjectScriptLanguage } from "./IProjectData";
import type Project from "./Project";
import ProjectUtilities from "./ProjectUtilities";

// "mctbackup.12.4.26.16.19.37", optionally with the " (1)" a browser adds to a repeated download, or
// the " 2" or "-2" a file manager adds when it unzips into a folder that already exists.
const BackupBaseNamePattern = /^mctbackup\.\d+(\.\d+)*(\s*\(\d+\)|[\s-]+\d+)?$/i;

/** Marks a zip as a backup, so restoring doesn't have to guess; it also lists the project folders. */
const BackupMarkerFileName = "mctbackup.json";

const OperatingSystemMetadataFileNames = [".ds_store", "thumbs.db", "desktop.ini"];

const WorldContainerFolderNames = ["worlds", "minecraftworlds", "world_templates"];

// The pack folders at the root of a typical project. Unlike looksLikeProjectRoot's looser name
// matching, a project in a backup is very unlikely to have one of these names.
const StandardPackContainerNames = [
  "behavior_packs",
  "resource_packs",
  "development_behavior_packs",
  "development_resource_packs",
];

const ProjectRootFileNames = ["manifest.json", "pack_manifest.json", "package.json", "level.dat"];

interface IBackupMarker {
  format: number;
  projects: string[];
}

/**
 * Thrown when some of a backup's projects couldn't be fully restored (the others are kept), or when
 * every project was restored but the project list couldn't be saved.
 */
export class BackupRestoreError extends Error {
  constructor(
    readonly restoredCount: number,
    readonly projectCount: number,
    readonly failedCount: number,
    readonly causeMessage: string
  ) {
    super("restored " + restoredCount + " of " + projectCount + " projects: " + causeMessage);
    this.name = "BackupRestoreError";
  }
}

interface IBackupContents {
  projectFolders: IFolder[];

  /** Projects that mctbackup.json lists but the zip doesn't hold. */
  missingProjectCount: number;
}

/**
 * Makes and restores the zip from the home page's "Download project backup" button.
 *
 * The backup holds every project in its own top-level folder, named after the project. Opened as one
 * project, every pack and script ends up nested under those folders: the project can't find its
 * scripts and exports fail. Restoring turns each folder back into its own project instead.
 *
 * Backups hold mctbackup.json, which marks them as backups and lists their project folders; it
 * counts only while the zip holds nothing but those folders. Older backups don't have it, so they're
 * recognized by their file name ("mctbackup.<date>.zip") and a root that holds only folders, each
 * of them a project (with its own behavior_packs/, scripts/, package.json or the like, with packs
 * inside, or a pack opened as a project) and at least one of them with behavior_packs/,
 * resource_packs/ or scripts/. A backup that was unzipped and zipped again,
 * which puts the backup's folder at the root, restores the same way. A zip that holds just one
 * folder, which looks like a project, opens as that project without the extra folder level. Any
 * other zip opens as one project, as before: when the layout is ambiguous, nothing is split or
 * left out.
 */
export default class ProjectBackup {
  static getBackupFileName(date: Date) {
    return "mctbackup." + Utilities.getDateSummary(date) + ".zip";
  }

  /** Zips every project into its own top-level folder, and lists the folders in mctbackup.json. */
  static async createBackupZip(creatorTools: CreatorTools) {
    const zipStorage = new ZipStorage();
    const zipRoot = zipStorage.rootFolder;
    const marker: IBackupMarker = { format: 1, projects: [] };
    const usedFolderNames = new Set<string>([BackupMarkerFileName]);

    for (const project of creatorTools.projects) {
      await project.loadPreferencesAndFolder();

      await project.ensureProjectFolder();

      const projectFolder = project.projectFolder;

      if (!projectFolder) {
        continue;
      }

      const baseFolderName = ProjectBackup.getSafeFolderName(project.name);
      let folderName = baseFolderName;

      for (let counter = 1; usedFolderNames.has(folderName.toLowerCase()); counter++) {
        folderName = StorageUtilities.canonicalizeName(baseFolderName + " " + counter);
      }

      usedFolderNames.add(folderName.toLowerCase());
      marker.projects.push(folderName);

      // copied while no pack manifest change (such as a version change) is under way, so the packs match each other
      await ProjectUtilities.holdManifests(project, () =>
        StorageUtilities.syncFolderContentsTo(projectFolder, zipRoot.ensureFolder(folderName), true, true)
      );
    }

    zipRoot.ensureFile(BackupMarkerFileName).setContent(JSON.stringify(marker, null, 2));

    await zipRoot.saveAll();

    return zipStorage;
  }

  /**
   * A folder name for the project that a zip keeps as is (StorageUtilities.canonicalizeName leaves it
   * unchanged, so no two projects share a folder) and accepts on import (SecurityUtilities.validatePath
   * rejects a whole zip over a drive letter or a leading "..").
   */
  static getSafeFolderName(projectName: string) {
    const name = projectName
      .replace(/[\\/:*?"<>|%\u0000-\u001f]/g, "-")
      .replace(/^[\s.]+/, "")
      .replace(/[\s.]+$/, "");

    return StorageUtilities.canonicalizeName(name || "project");
  }

  /**
   * If the .zip is a backup, restores its projects and returns them. Returns undefined, having
   * changed nothing, for any other file, which then opens as a single project.
   */
  static async tryRestoreBackupZip(
    creatorTools: CreatorTools,
    content: Uint8Array,
    fileName: string
  ): Promise<Project[] | undefined> {
    if (StorageUtilities.getTypeFromName(fileName) !== "zip") {
      return undefined;
    }

    const zipStorage = new ZipStorage();
    await zipStorage.loadFromUint8Array(content, fileName);

    const backup = await ProjectBackup.readBackup(zipStorage.rootFolder, fileName);

    if (!backup) {
      return undefined;
    }

    return await ProjectBackup.restoreProjects(creatorTools, backup.projectFolders, backup.missingProjectCount);
  }

  /**
   * Returns the top-level folders to restore as separate projects, or undefined when the zip
   * should open as a single project.
   */
  static async getBackupProjectFolders(rootFolder: IFolder, fileName?: string): Promise<IFolder[] | undefined> {
    return (await ProjectBackup.readBackup(rootFolder, fileName))?.projectFolders;
  }

  private static async readBackup(rootFolder: IFolder, fileName?: string): Promise<IBackupContents | undefined> {
    // A backup's mctbackup.json marks it as one, whatever its file or folder name.
    const markedBackup = await ProjectBackup.readMarkedBackup(rootFolder);

    if (markedBackup) {
      return markedBackup;
    }

    const rootFolders = await ProjectBackup.getNonEmptyContentFolders(rootFolder);

    if (!rootFolders) {
      return undefined;
    }

    // A backup that was unzipped and zipped again has the backup's folder at its root.
    const wrapperFolder = rootFolders.length === 1 ? rootFolders[0] : undefined;
    const markedWrappedBackup = wrapperFolder ? await ProjectBackup.readMarkedBackup(wrapperFolder) : undefined;

    if (markedWrappedBackup) {
      return markedWrappedBackup;
    }

    // Older backups are recognized by their name: "mctbackup.<date>" for the zip or its one folder.
    let backupFolder: IFolder | undefined;

    if (
      wrapperFolder &&
      ProjectBackup.isBackupName(wrapperFolder.name) &&
      !ProjectBackup.hasProjectContent(wrapperFolder)
    ) {
      backupFolder = wrapperFolder;
    } else if (fileName !== undefined && ProjectBackup.isBackupName(StorageUtilities.getLeafName(fileName))) {
      backupFolder = rootFolder;
    }

    if (backupFolder) {
      const projectFolders = await ProjectBackup.getNonEmptyContentFolders(backupFolder);

      // Each folder of a backup is a project: one with a project's own folders or files or with
      // packs inside, or a pack opened as a project. At least one must clearly be a project, with
      // behavior_packs/, resource_packs/ or scripts/; otherwise it's more likely an add-on that was
      // named like a backup (a behavior pack beside an rp/ folder, or packs beside docs/), and it
      // stays together.
      if (
        !projectFolders ||
        ProjectBackup.hasProjectContent(backupFolder) ||
        !projectFolders.some((folder) => ProjectBackup.isClearlyProject(folder)) ||
        !projectFolders.every(
          (folder) =>
            ProjectBackup.isPackFolder(folder) ||
            ProjectBackup.hasProjectContent(folder) ||
            ProjectBackup.looksLikeProjectRoot(folder) ||
            ProjectBackup.holdsPacks(folder)
        )
      ) {
        return undefined;
      }

      return { projectFolders, missingProjectCount: 0 };
    }

    // A zip of one project folder, with nothing beside it, opens as that project.
    return rootFolders.length === 1 && ProjectBackup.looksLikeProjectRoot(rootFolders[0])
      ? { projectFolders: rootFolders, missingProjectCount: 0 }
      : undefined;
  }

  /**
   * Creates a project for each folder, named after the folder (with a number added if a project
   * already has that name), and saves the projects and the project list. It only copies into a new,
   * empty project folder, and never deletes anything. When a project fails, it goes on with the
   * others, keeps whatever it restored, and then throws a BackupRestoreError, which also counts
   * missingProjectCount projects as failed.
   */
  static async restoreProjects(
    creatorTools: CreatorTools,
    projectFolders: IFolder[],
    missingProjectCount: number = 0
  ): Promise<Project[]> {
    const projects: Project[] = [];
    let failedCount = missingProjectCount;
    let firstFailure: string | undefined =
      missingProjectCount > 0 ? "the backup doesn't hold " + missingProjectCount + " of its projects" : undefined;

    for (const sourceFolder of projectFolders) {
      let project: Project | undefined;

      try {
        // A zip entry that can't be read loads as no content instead of failing, and copying skips it.
        await ProjectBackup.ensureReadable(sourceFolder, sourceFolder.name + "/");

        project = await creatorTools.createNewProject(
          sourceFolder.name,
          undefined,
          undefined,
          undefined,
          ProjectFocus.general,
          false,
          ProjectScriptLanguage.typeScript
        );

        const projectFolder = await project.ensureProjectFolder();
        await projectFolder.load(true);

        if (
          projectFolder.loadFailed ||
          Object.keys(projectFolder.files).length > 0 ||
          Object.keys(projectFolder.folders).length > 0
        ) {
          // Another project's folder (for example, one created in another browser tab): leave it alone.
          project.detachFromProjectFolder();
          creatorTools.removeProject(project);
          throw new Error("the new project's folder isn't empty");
        }

        await StorageUtilities.syncFolderContentsTo(sourceFolder, projectFolder, true, true);

        // In browser storage, written with each folder's listing once, before the project saves the
        // files item by item; see ProjectEditorUtilities.extractZipContentsToProject. The project
        // save below tries again to write any file this can't.
        if (projectFolder instanceof BrowserFolder) {
          try {
            await projectFolder.saveAll();
          } catch (e) {
            Log.debug("Couldn't yet write every file restored into '" + sourceFolder.name + "': " + e);
          }
        }

        await project.inferProjectItemsFromFilesRootFolder(true);
        await project.save(true);

        projects.push(project);
      } catch (e) {
        failedCount++;
        firstFailure = firstFailure ?? (e instanceof Error ? e.message : String(e));
      }
    }

    try {
      await creatorTools.save();
    } catch (e) {
      firstFailure =
        firstFailure ?? "the project list couldn't be saved: " + (e instanceof Error ? e.message : String(e));
    }

    if (firstFailure !== undefined) {
      throw new BackupRestoreError(
        projects.length,
        projectFolders.length + missingProjectCount,
        failedCount,
        firstFailure
      );
    }

    return projects;
  }

  static looksLikeProjectRoot(folder: IFolder) {
    for (const childName in folder.folders) {
      const nameCanon = childName.toLowerCase();

      if (
        MinecraftUtilities.pathLooksLikePackContainerName(nameCanon) ||
        MinecraftUtilities.pathLooksLikeDesignPackContainerName(nameCanon) ||
        WorldContainerFolderNames.includes(nameCanon)
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * The projects that the folder's mctbackup.json lists, or undefined unless the folder holds a
   * mctbackup.json and nothing else but the listed folders (besides operating system metadata and
   * empty folders), so the zip is still the backup it describes. A listed folder is a project even
   * when its name looks like a pack folder or metadata, such as scripts/ or __MACOSX/.
   */
  private static async readMarkedBackup(folder: IFolder): Promise<IBackupContents | undefined> {
    await folder.load();

    const markerFile = folder.files[BackupMarkerFileName];

    if (!markerFile) {
      return undefined;
    }

    await markerFile.loadContent();

    const listedNames = new Set<string>();

    try {
      const marker = JSON.parse(typeof markerFile.content === "string" ? markerFile.content : "");

      if (marker?.format !== 1 || !Array.isArray(marker.projects)) {
        return undefined;
      }

      for (const folderName of marker.projects) {
        if (typeof folderName === "string") {
          listedNames.add(StorageUtilities.canonicalizeName(folderName));
        }
      }
    } catch {
      return undefined;
    }

    const contentFolders = await ProjectBackup.getContentFolders(folder);

    if (!contentFolders) {
      return undefined;
    }

    for (const contentFolder of contentFolders) {
      if (
        !listedNames.has(StorageUtilities.canonicalizeName(contentFolder.name)) &&
        (await ProjectBackup.folderHasFiles(contentFolder))
      ) {
        return undefined;
      }
    }

    const projectFolders: IFolder[] = [];
    let missingProjectCount = 0;

    for (const folderName of listedNames) {
      const projectFolder = folder.folders[folderName];

      if (projectFolder) {
        projectFolders.push(projectFolder);
      } else {
        missingProjectCount++;
      }
    }

    return projectFolders.length > 0 || missingProjectCount > 0 ? { projectFolders, missingProjectCount } : undefined;
  }

  private static hasStandardPackContainers(folder: IFolder) {
    for (const childName in folder.folders) {
      if (StandardPackContainerNames.includes(childName.toLowerCase())) {
        return true;
      }
    }

    return false;
  }

  /** Whether the folder holds a project's own folders or files, rather than projects. */
  private static hasProjectContent(folder: IFolder) {
    if (ProjectBackup.hasStandardPackContainers(folder) || folder.folders["scripts"]) {
      return true;
    }

    for (const fileName in folder.files) {
      if (ProjectRootFileNames.includes(fileName.toLowerCase())) {
        return true;
      }
    }

    return false;
  }

  private static isClearlyProject(folder: IFolder) {
    return ProjectBackup.hasStandardPackContainers(folder) || folder.folders["scripts"] !== undefined;
  }

  /** Whether the folder holds pack folders or packaged packs, as a project opened from a .mcaddon does. */
  private static holdsPacks(folder: IFolder) {
    for (const fileName in folder.files) {
      if (["mcpack", "mcaddon", "mcworld", "mctemplate"].includes(StorageUtilities.getTypeFromName(fileName))) {
        return true;
      }
    }

    for (const childName in folder.folders) {
      const childFolder = folder.folders[childName];

      if (childFolder && ProjectBackup.isPackFolder(childFolder)) {
        return true;
      }
    }

    return false;
  }

  private static isPackFolder(folder: IFolder) {
    return folder.files["manifest.json"] !== undefined || folder.files["pack_manifest.json"] !== undefined;
  }

  private static isBackupName(name: string) {
    return BackupBaseNamePattern.test(name.replace(/\.zip$/i, ""));
  }

  /**
   * The folder's child folders, leaving out __MACOSX, or undefined when it holds files other than
   * mctbackup.json and operating system metadata such as .DS_Store.
   */
  private static async getContentFolders(folder: IFolder): Promise<IFolder[] | undefined> {
    await folder.load();

    for (const fileName in folder.files) {
      const fileNameLower = fileName.toLowerCase();

      if (
        folder.files[fileName] &&
        fileNameLower !== BackupMarkerFileName &&
        !OperatingSystemMetadataFileNames.includes(fileNameLower)
      ) {
        return undefined;
      }
    }

    const childFolders: IFolder[] = [];

    for (const folderName in folder.folders) {
      const childFolder = folder.folders[folderName];

      if (childFolder && folderName.toLowerCase() !== "__macosx") {
        childFolders.push(childFolder);
      }
    }

    return childFolders;
  }

  /** Like getContentFolders, but only the folders that hold files, and undefined when there are none. */
  private static async getNonEmptyContentFolders(folder: IFolder): Promise<IFolder[] | undefined> {
    const childFolders = await ProjectBackup.getContentFolders(folder);
    const nonEmptyFolders: IFolder[] = [];

    for (const childFolder of childFolders ?? []) {
      if (await ProjectBackup.folderHasFiles(childFolder)) {
        nonEmptyFolders.push(childFolder);
      }
    }

    return nonEmptyFolders.length > 0 ? nonEmptyFolders : undefined;
  }

  /** Throws, naming the file, when a file in the folder or the folders that get copied has no content. */
  private static async ensureReadable(folder: IFolder, path: string) {
    await folder.load();

    for (const fileName in folder.files) {
      const file = folder.files[fileName];

      if (!file) {
        continue;
      }

      if (!file.isContentLoaded) {
        await file.loadContent();
      }

      if (file.content === null || file.content === undefined) {
        throw new Error("couldn't read '" + path + fileName + "' in the backup");
      }
    }

    for (const childName in folder.folders) {
      const childFolder = folder.folders[childName];

      if (childFolder && !StorageUtilities.isIgnorableChildFolder(folder, childName)) {
        await ProjectBackup.ensureReadable(childFolder, path + childName + "/");
      }
    }
  }

  private static async folderHasFiles(folder: IFolder): Promise<boolean> {
    await folder.load();

    for (const fileName in folder.files) {
      if (folder.files[fileName]) {
        return true;
      }
    }

    for (const childName in folder.folders) {
      const child = folder.folders[childName];

      if (child && (await ProjectBackup.folderHasFiles(child))) {
        return true;
      }
    }

    return false;
  }
}
