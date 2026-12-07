// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFile from "../storage/IFile";
import IFolder from "../storage/IFolder";
import IStorage from "../storage/IStorage";
import ICreatorToolsData, {
  CreatorToolsEditorViewMode,
  RemoteServerAccessLevel,
  MinecraftFlavor,
  DedicatedServerMode,
  MinecraftGameConnectionMode,
  MinecraftTrack,
  WindowState,
  CreatorToolsEditPreference,
  ThemePreference,
} from "./ICreatorToolsData";
import Project from "./Project";
import { EventDispatcher } from "ste-events";
import { ProjectFocus, ProjectScriptLanguage } from "./IProjectData";
import IStatus, { StatusTopic, StatusType } from "./Status";
import StorageUtilities from "../storage/StorageUtilities";
import Utilities from "../core/Utilities";
import GitHubManager from "../github/GitHubManager";
import IGallery from "./IGallery";
import axios from "axios";
import Log from "../core/Log";
import AppServiceProxy, { AppServiceProxyCommands } from "../core/AppServiceProxy";
import CommandRunner from "./CommandRunner";
import ILocalUtilities from "../core/ILocalUtilities";
import IMinecraft from "./IMinecraft";
import RemoteMinecraft from "./RemoteMinecraft";
import CreatorToolsHost, { HostType } from "./CreatorToolsHost";
import MinecraftPush from "./MinecraftPush";
import ProcessHostedMinecraft from "../clientapp/ProcessHostedProxyMinecraft";
import MinecraftGameProxyMinecraft from "../clientapp/MinecraftGameProxyMinecraft";
import { GameType, Generator } from "../minecraft/WorldLevelDat";
import { BackupType } from "../minecraft/IWorldSettings";
import Package from "./Package";
import CommandRegistry from "./CommandRegistry";
import ZipStorage from "../storage/ZipStorage";
import { MaxItemTypes, ProjectItemType } from "./IProjectItemData";
import DeploymentStorageMinecraft from "./DeploymentStorageMinecraft";
import MinecraftUtilities from "../minecraft/MinecraftUtilities";
import IGalleryItem, { GalleryItemType } from "./IGalleryItem";
import ProjectUtilities from "./ProjectUtilities";
import ProjectBackup from "./ProjectBackup";
import ElectronStorage from "../electronclient/ElectronStorage";
import Storage from "../storage/Storage";
import Database from "../minecraft/Database";
import DeploymentTarget, { DeploymentTargetType, MaxDeploymentTargets } from "./DeploymentTarget";

export enum CreatorToolsMinecraftState {
  none = 0,
  initializing = 1, // for phserver, this is starting to auto-download
  // for remote server, this is authenticating
  // for web sockets, this is opening up the web socket to receive connections from a client
  initialized = 2,
  preparing = 3,
  prepared = 4,
  starting = 5, // for phserver, the server is starting
  // for remote server, this is creating a session on a socket
  // for web sockets, note you have to wait for external connections to come in.
  started = 6, // for phserver, the server is up and ready
  // for remote server, the session is ready and initial status has been established
  // for web sockets, an external client has connected in
  stopping = 7,
  stopped = 8,
  error = 9,
  newMinecraft = 10,
  disconnected = 11,
}

export enum CreatorToolsMinecraftErrorStatus {
  none = 0,
  actionInProgress = 1,
  serverUnavailable = 2,
  serverError = 3,
  loginFailed = 4,
  generalError = 5,
  configuration = 6,
}

export const CreatorToolsTargetSettings = [
  "Latest Minecraft Bedrock",
  "Latest Minecraft Bedrock preview",
  "Latest Minecraft Education",
  "Latest Minecraft Education preview",
];

export const SidePaneMaxWidth = 880;
export const SidePaneMinWidth = 280;

export const DefaultCreatorName = "Minecraft Creator";

export default class CreatorTools {
  private _isLoaded: boolean;
  private _userGitHub: GitHubManager | undefined;
  private _anonGitHub: GitHubManager | undefined;

  contentRoot = "";

  processHostedMinecraft: IMinecraft | undefined;
  deploymentStorageMinecraft: IMinecraft | undefined;
  gameMinecraft: IMinecraft | undefined;
  remoteMinecraft: RemoteMinecraft | undefined;
  activeMinecraft: IMinecraft | undefined;

  prefsStorage: IStorage;
  projectsStorage: IStorage;
  deploymentStorage: IStorage[];
  worldStorage: IStorage | null;
  packStorage: IStorage | null;
  workingStorage: IStorage | null;

  deploymentTargets: DeploymentTarget[] = [];

  localFolderExists: ((path: string) => Promise<boolean>) | undefined;
  localFileExists: ((path: string) => Promise<boolean>) | undefined;
  ensureLocalFolder: ((path: string) => IFolder) | undefined;
  createMinecraft: ((flavor: MinecraftFlavor, creatorTools: CreatorTools) => IMinecraft | undefined) | undefined;
  canCreateMinecraft: ((flavor: MinecraftFlavor) => boolean) | undefined;

  private _pendingPackLoadRequests: ((value: unknown) => void)[] = [];
  private _arePacksLoading: boolean = false;

  // Private instance variable for auth token - not persisted in #data
  // This is used for in-memory session tokens (e.g., from mct view command)
  private _remoteServerAuthToken?: string;

  // Runtime property for remote server EULA acceptance status
  // This is set from the server's auth response and indicates whether the
  // server has accepted the Minecraft EULA. Not persisted locally.
  private _remoteServerEulaAccepted?: boolean;

  local: ILocalUtilities | undefined;
  #data: ICreatorToolsData;
  projects: Project[];
  status: IStatus[];
  activeOperations: IStatus[];

  packs?: Package[];

  mcLogs: { [name: string]: string[] | undefined } = {};

  _gallery?: IGallery;
  _galleryLoaded: boolean = false;
  isDeployingToMinecraft: boolean = false;

  hasAttemptedPersistentBrowserStorageSwitch: boolean = false;

  private _onDeploymentStorageChanged = new EventDispatcher<CreatorTools, IStorage | null>();
  private _onMinecraftStateChanged = new EventDispatcher<IMinecraft, CreatorToolsMinecraftState>();
  private _onMinecraftRefreshed = new EventDispatcher<IMinecraft, CreatorToolsMinecraftState>();
  private _onPropertyChanged = new EventDispatcher<CreatorTools, string>();
  private _onLoaded = new EventDispatcher<CreatorTools, CreatorTools>();
  private _onStatusAdded = new EventDispatcher<CreatorTools, IStatus>();
  private _onOperationCompleted = new EventDispatcher<CreatorTools, number>();
  private _onStatusAddedAsync: ((creatorTools: CreatorTools, status: IStatus) => Promise<void>)[] = [];
  private _onGalleryLoaded = new EventDispatcher<CreatorTools, IGallery | undefined>();

  public get defaultDeploymentTargetType() {
    if (this.#data.defaultDeploymentTarget !== undefined) {
      return this.#data.defaultDeploymentTarget;
    }

    for (let i = 0; i < MaxDeploymentTargets; i++) {
      if (this.deploymentStorage[i]) {
        return i;
      }
    }

    return DeploymentTargetType.bedrock;
  }

  public set defaultDeploymentTargetType(newType: DeploymentTargetType) {
    this.#data.defaultDeploymentTarget = newType;
  }

  public get isLoaded() {
    return this._isLoaded;
  }

  public get collapsedTypes() {
    if (!this.#data.collapsedTypes) {
      this.#data.collapsedTypes = [];
    }

    return this.#data.collapsedTypes;
  }

  public get data() {
    return this.#data;
  }

  public get defaultDeploymentStorage() {
    return this.deploymentStorage[this.defaultDeploymentTargetType];
  }

  public get defaultDeploymentTarget() {
    return this.getDeploymentTarget(this.defaultDeploymentTargetType);
  }

  public set collapsedTypes(newCollapsedTypes: number[]) {
    this.#data.collapsedTypes = newCollapsedTypes;
  }

  public get showMruPane(): boolean {
    if (this.#data.showMruPane === undefined) {
      return true; // Default to showing MRU pane
    }
    return this.#data.showMruPane;
  }

  public set showMruPane(newValue: boolean) {
    this.#data.showMruPane = newValue;
  }

  public get mruItemPaths(): string[] {
    if (!this.#data.mruItemPaths) {
      this.#data.mruItemPaths = [];
    }
    return this.#data.mruItemPaths;
  }

  public set mruItemPaths(newPaths: string[]) {
    this.#data.mruItemPaths = newPaths;
  }

  public get viewAsFiles(): boolean {
    if (this.#data.viewAsFiles === undefined) {
      return false; // Default to items view
    }
    return this.#data.viewAsFiles;
  }

  public set viewAsFiles(newValue: boolean) {
    this.#data.viewAsFiles = newValue;
  }

  /**
   * Adds a project item path to the MRU list.
   * Moves existing entries to front and maintains max 10 items.
   */
  public addToMru(projectPath: string): void {
    if (!projectPath) return;

    const paths = this.mruItemPaths;
    // Remove if already exists (to move to front)
    const existingIndex = paths.indexOf(projectPath);
    if (existingIndex !== -1) {
      paths.splice(existingIndex, 1);
    }
    // Add to front
    paths.unshift(projectPath);
    // Keep max 10 items
    if (paths.length > 10) {
      paths.pop();
    }
    this.#data.mruItemPaths = paths;
  }

  /**
   * Removes a project item path from the MRU list.
   */
  public removeFromMru(projectPath: string): void {
    if (!projectPath) return;

    const paths = this.mruItemPaths;
    const index = paths.indexOf(projectPath);
    if (index !== -1) {
      paths.splice(index, 1);
      this.#data.mruItemPaths = paths;
    }
  }

  public get editPreference() {
    return this.#data.editPreference;
  }

  public set editPreference(newValue: CreatorToolsEditPreference | undefined) {
    this.#data.editPreference = newValue;
  }

  public get disableFirstRun() {
    return this.#data.disableFirstRun === true;
  }

  public set disableFirstRun(newValue: boolean) {
    this.#data.disableFirstRun = newValue;
  }

  public get dismissedGettingStarted() {
    return this.#data.dismissedGettingStarted === true;
  }

  public set dismissedGettingStarted(newValue: boolean) {
    this.#data.dismissedGettingStarted = newValue;
  }

  public get themePreference() {
    return this.#data.themePreference;
  }

  public set themePreference(newValue: ThemePreference | undefined) {
    this.#data.themePreference = newValue;
  }

  public get worldSettings() {
    return this.#data.worldSettings;
  }

  public get editorWorldSettings() {
    return this.#data.editorWorldSettings;
  }

  public get activeMinecraftState() {
    if (this.activeMinecraft === undefined) {
      return CreatorToolsMinecraftState.none;
    }

    return this.activeMinecraft.state;
  }

  public get onMinecraftStateChanged() {
    return this._onMinecraftStateChanged.asEvent();
  }

  public get onDeploymentStorageChanged() {
    return this._onDeploymentStorageChanged.asEvent();
  }

  public get formatBeforeSave() {
    if (this.#data.formatBeforeSave === undefined) {
      // Default OFF for pro-grade safety: many creators hand-format their JSON
      // (compact arrays for [1,0,0] versions, inline component groups, custom
      // indentation), and silently reformatting on save destroys diff signal
      // and intentional formatting. Opt-in is the safer default.
      return false;
    }

    return this.#data.formatBeforeSave;
  }

  public set formatBeforeSave(newValue: boolean) {
    this.#data.formatBeforeSave = newValue;
  }

  public get showLivePreview() {
    if (this.#data.showLivePreview === undefined) {
      return true; // Default to on
    }

    return this.#data.showLivePreview;
  }

  public set showLivePreview(newValue: boolean) {
    this.#data.showLivePreview = newValue;
  }

  public get conversionJarPath() {
    return this.#data.conversionJarPath;
  }

  public set conversionJarPath(newValue: string | undefined) {
    this.#data.conversionJarPath = newValue;
  }

  public get preferredTextSize() {
    if (this.#data.preferredTextSize === undefined) {
      return 16;
    }

    return this.#data.preferredTextSize;
  }

  public set preferredTextSize(newValue: number) {
    this.#data.preferredTextSize = newValue;
  }

  public get livePreviewWidth() {
    // Default to 260px, min 200px, max 600px
    if (this.#data.livePreviewWidth === undefined) {
      return 260;
    }
    if (this.#data.livePreviewWidth < 200) {
      return 200;
    }
    if (this.#data.livePreviewWidth > 600) {
      return 600;
    }
    return this.#data.livePreviewWidth;
  }

  public set livePreviewWidth(newValue: number) {
    // Clamp to min 200px, max 600px
    if (newValue < 200) {
      newValue = 200;
    }
    if (newValue > 600) {
      newValue = 600;
    }
    this.#data.livePreviewWidth = newValue;
  }

  public get itemSidePaneWidth() {
    if (this.#data.itemSidePaneWidth === undefined) {
      return 300;
    }

    if (this.#data.itemSidePaneWidth < SidePaneMinWidth) {
      return SidePaneMinWidth;
    }

    if (this.#data.itemSidePaneWidth > SidePaneMaxWidth) {
      return SidePaneMaxWidth;
    }

    return this.#data.itemSidePaneWidth;
  }

  public set itemSidePaneWidth(newValue: number) {
    this.#data.itemSidePaneWidth = newValue;
  }

  public get toolPaneWidth() {
    if (this.#data.toolPaneWidth === undefined) {
      return 380;
    }

    if (this.#data.toolPaneWidth < SidePaneMinWidth) {
      return SidePaneMinWidth;
    }

    if (this.#data.toolPaneWidth > SidePaneMaxWidth) {
      return SidePaneMaxWidth;
    }

    return this.#data.toolPaneWidth;
  }

  public set toolPaneWidth(newValue: number) {
    this.#data.toolPaneWidth = newValue;
  }

  public get preferredSuite() {
    return this.#data.preferredSuite;
  }

  public set preferredSuite(newValue: number | undefined) {
    this.#data.preferredSuite = newValue;
  }

  get track(): MinecraftTrack | undefined {
    return this.#data.track;
  }

  set track(newTrack: MinecraftTrack | undefined) {
    if (newTrack !== this.#data.track) {
      this.#data.track = newTrack;
      this._onPropertyChanged.dispatch(this, "track");
    }
  }

  get effectiveTrack(): MinecraftTrack {
    if (this.#data.track !== undefined) {
      return this.#data.track;
    }

    return MinecraftTrack.main;
  }

  public get useEditor() {
    return this.#data.useEditor;
  }

  public set useEditor(newUseEditor: boolean | undefined) {
    if (newUseEditor !== this.#data.useEditor) {
      this.#data.useEditor = newUseEditor;
    }
  }

  public get windowX() {
    if (this.#data.windowX === undefined) {
      return 0;
    }

    return this.#data.windowX;
  }

  public set windowX(newVal: number | undefined) {
    this.#data.windowX = newVal;
  }

  public get windowY() {
    if (this.#data.windowY === undefined) {
      return 0;
    }

    return this.#data.windowY;
  }

  public set windowY(newVal: number | undefined) {
    this.#data.windowY = newVal;
  }

  public get windowWidth() {
    if (this.#data.windowWidth === undefined) {
      return 1200;
    }

    return this.#data.windowWidth;
  }

  public set windowWidth(newVal: number | undefined) {
    this.#data.windowWidth = newVal;
  }

  public get windowHeight() {
    if (this.#data.windowHeight === undefined) {
      return 900;
    }
    return this.#data.windowHeight;
  }

  public set windowHeight(newVal: number | undefined) {
    this.#data.windowHeight = newVal;
  }

  public get windowSlot() {
    if (this.#data.windowSlot === undefined) {
      return 0;
    }

    return this.#data.windowSlot;
  }

  public set windowSlot(newVal: number | undefined) {
    this.#data.windowSlot = newVal;
  }

  get creator(): string | undefined {
    return this.#data.creator;
  }

  set creator(newCreator: string | undefined) {
    if (this.#data.creator !== newCreator) {
      this.#data.creator = newCreator;

      this._onPropertyChanged.dispatch(this, "creator");
    }
  }

  public get windowState() {
    if (this.#data.windowState === undefined) {
      return WindowState.regular;
    }

    return this.#data.windowState;
  }

  public set windowState(newVal: number | undefined) {
    this.#data.windowState = newVal;
  }

  public get lastActiveMinecraftFlavor() {
    return this.#data.lastActiveMinecraftFlavor;
  }

  public set lastActiveMinecraftFlavor(lastActiveMinecraftFlavor: MinecraftFlavor | undefined) {
    if (lastActiveMinecraftFlavor !== this.#data.lastActiveMinecraftFlavor) {
      this.#data.lastActiveMinecraftFlavor = lastActiveMinecraftFlavor;
    }
  }

  public get remoteServerUrl() {
    if (this.#data.remoteServerUrl === undefined && CreatorToolsHost.baseUrl) {
      return Utilities.getBaseUrl(CreatorToolsHost.baseUrl);
    }

    return this.#data.remoteServerUrl;
  }

  public get fullRemoteServerUrl() {
    if (!this.remoteServerUrl) {
      return undefined;
    }

    let url = this.remoteServerUrl.toLowerCase();

    if (!url.startsWith("http") && url.indexOf("//") < 0) {
      if (url.indexOf("localhost") >= 0) {
        url = "http://" + url;
      } else {
        url = "https://" + url;
      }
    }

    url = Utilities.ensureEndsWithSlash(url);

    return url;
  }

  public set remoteServerUrl(newPath: string | undefined) {
    if (newPath !== this.#data.remoteServerUrl) {
      this.#data.remoteServerUrl = newPath;
    }
  }

  public get iAgreeToTheMinecraftEndUserLicenseAgreementAndPrivacyStatementAtMinecraftDotNetSlashEula() {
    return this.#data.iAgreeToTheMinecraftEndUserLicenseAgreementAndPrivacyStatementAtMinecraftDotNetSlashEula;
  }

  public set iAgreeToTheMinecraftEndUserLicenseAgreementAndPrivacyStatementAtMinecraftDotNetSlashEula(
    newPort: boolean | undefined
  ) {
    this.#data.iAgreeToTheMinecraftEndUserLicenseAgreementAndPrivacyStatementAtMinecraftDotNetSlashEula = newPort;
  }

  public get dedicatedServerSlotCount() {
    return this.#data.dedicatedServerSlotCount;
  }

  public set dedicatedServerSlotCount(newPort: number | undefined) {
    this.#data.dedicatedServerSlotCount = newPort;
  }

  public get dedicatedServerMode() {
    if (this.#data.dedicatedServerMode === undefined) {
      return DedicatedServerMode.auto;
    }

    return this.#data.dedicatedServerMode;
  }

  public set dedicatedServerMode(newMode: DedicatedServerMode | undefined) {
    this.#data.dedicatedServerMode = newMode;
  }

  public get dedicatedServerPath() {
    return this.#data.dedicatedServerPath;
  }

  public set minecraftGameMode(newMode: MinecraftGameConnectionMode | undefined) {
    this.#data.webSocketMode = newMode;
  }

  public get minecraftGameMode() {
    return this.#data.webSocketMode;
  }

  public set dedicatedServerPath(newPath: string | undefined) {
    this.#data.dedicatedServerPath = newPath;
  }

  public get remoteServerPort() {
    if (this.#data.remoteServerPort === undefined) {
      return 0;
    }

    return this.#data.remoteServerPort;
  }

  public set remoteServerPort(newPort: number | undefined) {
    this.#data.remoteServerPort = newPort;
  }

  public get remoteServerAccessLevel() {
    return this.#data.remoteServerAccessLevel;
  }

  public set remoteServerAccessLevel(newAccessLevel: RemoteServerAccessLevel | undefined) {
    this.#data.remoteServerAccessLevel = newAccessLevel;
  }

  public get remoteServerPasscode() {
    return this.#data.remoteServerPasscode;
  }

  public set remoteServerPasscode(newPath: string | undefined) {
    this.#data.remoteServerPasscode = newPath;
  }

  public get remoteServerAuthToken() {
    return this._remoteServerAuthToken;
  }

  public set remoteServerAuthToken(newToken: string | undefined) {
    this._remoteServerAuthToken = newToken;
  }

  public get remoteServerEulaAccepted() {
    return this._remoteServerEulaAccepted;
  }

  public set remoteServerEulaAccepted(newValue: boolean | undefined) {
    this._remoteServerEulaAccepted = newValue;
  }

  public get editorViewMode() {
    if (this.#data.editorViewMode === undefined) {
      return CreatorToolsEditorViewMode.itemsOnLeft;
    }

    return this.#data.editorViewMode;
  }

  public set editorViewMode(newViewMode: CreatorToolsEditorViewMode) {
    this.#data.editorViewMode = newViewMode;
  }

  public get gallery() {
    return this._gallery;
  }

  public get galleryLoaded() {
    return this._galleryLoaded;
  }

  public get userGitHub(): GitHubManager {
    if (this._userGitHub === undefined) {
      this._userGitHub = new GitHubManager();
    }

    return this._userGitHub;
  }

  public get anonGitHub(): GitHubManager {
    if (this._anonGitHub === undefined) {
      this._anonGitHub = new GitHubManager();
    }

    return this._anonGitHub;
  }

  public get onLoaded() {
    return this._onLoaded.asEvent();
  }

  public get onGalleryLoaded() {
    return this._onGalleryLoaded.asEvent();
  }

  public get onPropertyChanged() {
    return this._onPropertyChanged.asEvent();
  }

  public get onStatusAdded() {
    return this._onStatusAdded.asEvent();
  }

  public get onOperationCompleted() {
    return this._onOperationCompleted.asEvent();
  }

  public get successfullyConnectedWebSocketToMinecraft() {
    if (this.#data.successfullyConnectedWebSocketToMinecraft === undefined) {
      return false;
    }

    return this.#data.successfullyConnectedWebSocketToMinecraft;
  }

  public set successfullyConnectedWebSocketToMinecraft(newValue: boolean) {
    this.#data.successfullyConnectedWebSocketToMinecraft = newValue;
  }

  public get successfullyStartedMinecraftServer() {
    if (this.#data.successfullyStartedMinecraftServer === undefined) {
      return false;
    }

    return this.#data.successfullyStartedMinecraftServer;
  }

  public set successfullyStartedMinecraftServer(newValue: boolean) {
    this.#data.successfullyStartedMinecraftServer = newValue;
  }

  public get successfullyConnectedToRemoteMinecraft() {
    if (this.#data.successfullyConnectedToRemoteMinecraft === undefined) {
      return false;
    }

    return this.#data.successfullyConnectedToRemoteMinecraft;
  }

  public set successfullyConnectedToRemoteMinecraft(newValue: boolean) {
    this.#data.successfullyConnectedToRemoteMinecraft = newValue;
  }

  public get defaultMinecraftFlavor() {
    if (this.#data.lastActiveMinecraftFlavor === undefined) {
      if (CreatorToolsHost.isAppServiceWeb) {
        return MinecraftFlavor.processHostedProxy;
      } else {
        return MinecraftFlavor.remote;
      }
    }

    return this.#data.lastActiveMinecraftFlavor;
  }

  public subscribeStatusAddedAsync(fn: (creatorTools: CreatorTools, status: IStatus) => Promise<void>) {
    this._onStatusAddedAsync.push(fn);
  }

  public unsubscribeStatusAddedAsync(fn: (creatorTools: CreatorTools, status: IStatus) => Promise<void>) {
    let newStatusAddedArr: ((creatorTools: CreatorTools, status: IStatus) => Promise<void>)[] = [];

    for (let i = 0; i < this._onStatusAddedAsync.length; i++) {
      if (this._onStatusAddedAsync[i] !== fn) {
        newStatusAddedArr.push(this._onStatusAddedAsync[i]);
      }
    }

    this._onStatusAddedAsync = newStatusAddedArr;
  }

  public setMinecraftFlavor(newValue: MinecraftFlavor) {
    this.ensureMinecraft(newValue);
  }

  public get autoStartMinecraft() {
    if (this.#data.autoStartMinecraft === undefined) {
      return true;
    }

    return this.#data.autoStartMinecraft;
  }

  public set autoStartMinecraft(newValue: boolean) {
    this.#data.autoStartMinecraft = newValue;
  }

  get file(): IFile {
    return this.prefsStorage.rootFolder.ensureFile("mctools.json");
  }

  get prefsProjectsFolder(): IFolder {
    const folder = this.prefsStorage.rootFolder.ensureFolder("projects");

    // Other browser tabs add projects too, so saving the project list mustn't drop theirs.
    folder.mergesListingOnSave = true;

    return folder;
  }

  constructor(
    settingsStorage: IStorage,
    projectsStorage: IStorage,
    deploymentsStorage: IStorage[],
    worldStorage: IStorage | null,
    packStorage: IStorage | null,
    workingStorage: IStorage | null,
    contentRoot: string | null
  ) {
    this.prefsStorage = settingsStorage;
    this.projectsStorage = projectsStorage;
    this.projectsStorage.rootFolder.mergesListingOnSave = true;
    this.deploymentStorage = deploymentsStorage;
    this.packStorage = packStorage;
    this.worldStorage = worldStorage;
    this.workingStorage = workingStorage;

    if (contentRoot) {
      this.contentRoot = contentRoot;
    }

    this._handleMessageFromAppService = this._handleMessageFromAppService.bind(this);
    this._bubbleMinecraftStateChanged = this._bubbleMinecraftStateChanged.bind(this);
    this._bubbleMinecraftRefreshed = this._bubbleMinecraftRefreshed.bind(this);

    AppServiceProxy.onMessage.subscribe(this._handleMessageFromAppService);

    this.#data = {
      successfullyConnectedWebSocketToMinecraft: false,
      successfullyStartedMinecraftServer: false,
      successfullyConnectedToRemoteMinecraft: false,
      autoStartMinecraft: true,
      showScreenOnConnect: true,
      customTools: [],
    };

    // in the case of a Minecraft Http Server self-hosted web page, assume all we want to do is connect back to our server.
    // But NOT in the Electron app — there we default to hosting BDS locally.
    if (CreatorToolsHost.baseUrl && !CreatorToolsHost.isAppServiceWeb) {
      this.setMinecraftFlavor(MinecraftFlavor.remote);
      this.successfullyConnectedWebSocketToMinecraft = true;
    }

    this._isLoaded = false;
    this.projects = [];
    this.status = [];
    this.activeOperations = [];
  }

  public initializeWorldSettings() {
    if (this.#data.worldSettings === undefined) {
      this.#data.worldSettings = {
        gameType: GameType.creative,
        generator: Generator.infinite,
        randomSeed: "2000",
        backupType: BackupType.every5Minutes,
        useCustomSettings: false,
        isEditor: false,
        deployCreatorToolsInfrastructure: true,
        enableDebugger: true,
        enableDebuggerStreaming: true,
        packageReferences: [],
      };

      this.ensureDefaultWorldName();
    }
  }

  public getDeploymentTarget(target: DeploymentTargetType): DeploymentTarget | undefined {
    let dt = this.deploymentTargets[target];

    if (!dt && this.deploymentStorage[target]) {
      dt = new DeploymentTarget(this.deploymentStorage[target], target);

      this.deploymentTargets[target] = dt;
    }

    return dt;
  }

  private ensureDefaultWorldName() {
    if (this.worldSettings && this.worldSettings.name === undefined) {
      this.worldSettings.name = "world " + Utilities.getDateStr(new Date());
    }
  }

  public initializeEditorWorldSettings() {
    if (this.#data.editorWorldSettings === undefined) {
      this.#data.editorWorldSettings = {
        gameType: GameType.creative,
        generator: Generator.infinite,
        backupType: BackupType.every5Minutes,
        useCustomSettings: false,
        isEditor: true,
        packageReferences: [],
      };

      this.ensureDefaultEditorWorldName();
    }
  }

  private ensureDefaultEditorWorldName() {
    if (this.editorWorldSettings && this.editorWorldSettings.name === undefined) {
      this.editorWorldSettings.name = "editor project " + Utilities.getDateStr(new Date());
    }
  }

  getCustomTool(index: number) {
    if (this.#data.customTools === undefined) {
      this.#data.customTools = [];
    }

    while (this.#data.customTools.length <= index) {
      this.#data.customTools.push({
        name: "",
        type: 0,
        text: undefined,
        lastRunResult: undefined,
      });
    }

    return this.#data.customTools[index];
  }

  get defaultFunction() {
    if (this.#data === undefined || this.#data.defaultFunction === undefined) {
      return "";
    }

    return this.#data.defaultFunction;
  }

  set defaultFunction(newFunction: string) {
    if (this.#data === undefined) {
      return;
    }

    this.#data.defaultFunction = Utilities.makeSafeForJson(newFunction);
  }

  async runCommand(command: string, project?: Project) {
    return await CommandRegistry.main.runCommand(
      {
        creatorTools: this,
        project: project,
        minecraft: this.activeMinecraft,
        host: CreatorToolsHost.hostManager,
      },
      command
    );
  }

  async runMinecraftCommand(command: string) {
    if (this.activeMinecraft === undefined) {
      throw new Error("No minecraft active.");
    }

    const result = await this.activeMinecraft.runCommand(command);

    return result;
  }

  async loadPacks() {
    if (!this.packStorage) {
      throw new Error("Could not find pack storage");
    }

    if (this._arePacksLoading) {
      const pendingLoad = this._pendingPackLoadRequests;

      const prom = (resolve: (value: unknown) => void, reject: (reason?: any) => void) => {
        pendingLoad.push(resolve);
      };

      await new Promise(prom);
    } else {
      this._arePacksLoading = true;

      this.packs = [];

      const creatorToolsIngame = await Database.ensureCreatorToolsIngameFile();

      if (creatorToolsIngame) {
        await this.ensurePackForFile(creatorToolsIngame);
      }

      Log.message("Loading packs from '" + this.packStorage.rootFolder.fullPath + "'");
      await this.loadPacksFromFolder(this.packStorage.rootFolder);

      this._arePacksLoading = false;

      const pendingLoad = this._pendingPackLoadRequests;
      this._pendingPackLoadRequests = [];

      for (const prom of pendingLoad) {
        prom(undefined);
      }
    }
  }

  ensureAllTypesCollapsedExcept(itemType: ProjectItemType) {
    const newCollapsedTypes: number[] = [];

    for (let i = 0; i < MaxItemTypes; i++) {
      if (i !== itemType) {
        newCollapsedTypes.push(i);
      }
    }

    this.collapsedTypes = newCollapsedTypes;
  }

  ensureTypeIsCollapsed(itemType: ProjectItemType) {
    for (const itemTypeCollapsed of this.collapsedTypes) {
      if (itemTypeCollapsed === itemType) {
        return;
      }
    }

    this.collapsedTypes.push(itemType);
  }

  ensureTypeIsNotCollapsed(itemType: ProjectItemType) {
    const newCollapsedTypes: number[] = [];

    for (const itemTypeCollapsed of this.collapsedTypes) {
      if (itemTypeCollapsed !== itemType) {
        newCollapsedTypes.push(itemTypeCollapsed);
      }
    }

    this.#data.collapsedTypes = newCollapsedTypes;
  }

  async loadPacksFromFolder(folder: IFolder) {
    await folder.load();

    for (let fileName in folder.files) {
      const file = folder.files[fileName];

      if (file && StorageUtilities.isContainerFile(file.storageRelativePath)) {
        await this.ensurePackForFile(file);
      }
    }
  }

  getPackByName(packName: string, isWorldFocused?: boolean) {
    if (!this.packs) {
      Log.unexpectedUndefined("GPN");
      return;
    }

    for (let i = 0; i < this.packs.length; i++) {
      if (this.packs[i].matches(packName, isWorldFocused)) {
        return this.packs[i];
      }
    }

    return undefined;
  }

  getPackageByNameAndHash(packName: string, hash?: string) {
    if (!this.packs) {
      Log.unexpectedUndefined("GPNH");
      return;
    }

    for (let i = 0; i < this.packs.length; i++) {
      if (this.packs[i].matches(packName, false) && (hash === undefined || hash === this.packs[i].data?.sourceHash)) {
        return this.packs[i];
      }
    }

    return this.getPackByName(packName);
  }

  async ensurePackForFile(file: IFile) {
    const pack = this._ensurePack(file.storageRelativePath);

    await pack.ensureData(this, file);

    return pack;
  }

  _ensurePack(storagePath: string) {
    if (this.packs === undefined) {
      this.packs = [];
    }

    for (let i = 0; i < this.packs.length; i++) {
      if (this.packs[i].storagePath === storagePath) {
        return this.packs[i];
      }
    }

    const pack = new Package(StorageUtilities.getLeafName(storagePath), storagePath);

    this.packs.push(pack);

    return pack;
  }

  _handleMessageFromAppService(command: string, data: string) {
    switch (command) {
      case "externalKeyPress":
        if (data.startsWith("command")) {
          const commandIndex = parseInt(data.substring(7, data.length));

          CommandRunner.runCustomTool(this, commandIndex);
        }
        break;

      case "localFileUpdate":
        ElectronStorage.processLocalFileUpdate(data);
        break;

      case "localFileAdded":
        ElectronStorage.processLocalFileAdded(data);
        break;

      case "localFileRemoved":
        ElectronStorage.processLocalFileRemoved(data);
        break;

      case "statusMessage":
        const firstPipe = data.indexOf("|");
        const content = data.substring(firstPipe + 1, data.length);

        try {
          const contentO = JSON.parse(content) as IStatus;

          this.notifyExternalStatus(contentO);
        } catch (e) {}

        break;

      case "mctSavedInAppService":
        this.load(true);
        break;

      case "logFileUpdated":
        try {
          if (data) {
            const firstPipe = data.indexOf("|");

            if (firstPipe > 0) {
              const fileName = data.substring(0, firstPipe);
              const content = data.substring(firstPipe + 1, data.length);

              this._handleLogFileUpdated(fileName, content);
            }
          }
        } catch (e) {
          Log.fail("Error parsing inbound log: " + e);
        }
        break;

      default:
        if (this.deploymentStorageMinecraft) {
          this.deploymentStorageMinecraft.processExternalMessage(command, data);
        }
        if (this.processHostedMinecraft) {
          this.processHostedMinecraft.processExternalMessage(command, data);
        }
        if (this.gameMinecraft) {
          this.gameMinecraft.processExternalMessage(command, data);
        }
        if (this.remoteMinecraft) {
          this.remoteMinecraft.processExternalMessage(command, data);
        }

        break;
    }
  }

  _handleLogFileUpdated(fileName: string, contents: string) {
    if (contents === null || contents === undefined || fileName === null || fileName === undefined) {
      return;
    }

    let arr: string[] | undefined = this.mcLogs[fileName];

    if (arr === undefined) {
      arr = [];

      if (Utilities.isUsableAsObjectKey(fileName)) {
        this.mcLogs[fileName] = arr;
      }
    }

    const logItems = contents.split("\r");

    for (let i = logItems.length - 1; i >= 0; i--) {
      const logItem = logItems[i];

      if (logItem !== undefined && logItem.length > 3) {
        if (!arr.includes(logItem)) {
          arr.push(logItem);
          this.notifyStatusUpdate(logItem);
        }
      }
    }
  }

  async notifyStatusUpdate(message: string, topic?: StatusTopic) {
    const messageCanon = message.trim().toLowerCase();

    if (messageCanon.length > 1) {
      const status = {
        time: new Date(),
        message: message,
        topic: topic,
        type: StatusType.message,
      };

      this.status.push(status);
      await this.callStatusAddedListeners(status);

      this.ensureStatusArrayIsTrimmed();
    }
  }

  private ensureStatusArrayIsTrimmed() {
    if (this.status.length > 10000) {
      const newStatusArr: IStatus[] = [];

      for (let i = this.status.length - 9000; i < this.status.length; i++) {
        newStatusArr.push(this.status[i]);
      }

      this.status = newStatusArr;
    }
  }

  async callStatusAddedListeners(status: IStatus) {
    this._onStatusAdded.dispatch(this, status);

    if (this._onStatusAddedAsync.length > 0) {
      let promises: Promise<void>[] = [];

      for (let i = 0; i < this._onStatusAddedAsync.length; i++) {
        promises.push(this._onStatusAddedAsync[i](this, status));
      }

      await Promise.all(promises);
    }
  }

  notifyExternalStatus(status: IStatus) {
    // When status arrives via IPC (JSON serialization), time becomes a string.
    // Ensure it's a Date object for downstream consumers that call .getTime().
    if (status.time && !(status.time instanceof Date)) {
      status.time = new Date(status.time as unknown as string);
    }

    this.status.push(status);

    if (status.type === StatusType.operationStarted) {
      this.activeOperations.push(status);
    } else if (
      (status.type === StatusType.operationEndedComplete || status.type === StatusType.operationEndedErrors) &&
      status.operationId !== null &&
      status.operationId !== undefined
    ) {
      this.removeOperation(status.operationId);
    }

    this.callStatusAddedListeners(status);

    return status.operationId;
  }

  async notifyOperationUpdate(updateOperationId: number, message: string, topic?: StatusTopic) {
    this.ensureStatusArrayIsTrimmed();

    this.updateOperation(updateOperationId, message);

    const status = {
      message: message,
      operationId: updateOperationId,
      type: StatusType.operationUpdate,
      time: new Date(),
      topic: topic,
    };

    this.status.push(status);

    await this.callStatusAddedListeners(status);
  }

  async notifyOperationStarted(message: string, topic?: StatusTopic): Promise<number> {
    const status: IStatus = {
      time: new Date(),
      message: message,
      type: StatusType.operationStarted,
      topic: topic,
    };

    status.operationId = status.time.getTime();

    this.status.push(status);
    this.activeOperations.push(status);

    this.ensureStatusArrayIsTrimmed();

    await this.callStatusAddedListeners(status);

    return status.operationId;
  }

  async notifyOperationEnded(
    endedOperationId: number,
    message?: string,
    topic?: StatusTopic,
    endedWithErrors?: boolean
  ) {
    this.ensureStatusArrayIsTrimmed();

    this.removeOperation(endedOperationId);

    this._onOperationCompleted.dispatch(this, endedOperationId);

    if (!message) {
      return;
    }

    const status = {
      message: message,
      operationId: endedOperationId,
      type: endedWithErrors ? StatusType.operationEndedErrors : StatusType.operationEndedComplete,
      time: new Date(),
      topic: topic,
    };

    this.status.push(status);

    await this.callStatusAddedListeners(status);
  }

  updateOperation(id: number, newMessage: string) {
    for (let i = 0; i < this.activeOperations.length; i++) {
      const oper = this.activeOperations[i];

      if (oper.operationId === id) {
        oper.message = newMessage;
      }
    }
  }

  removeOperation(id: number) {
    // remove operation from list of active operations.
    const newActiveOperations: IStatus[] = [];

    for (let i = 0; i < this.activeOperations.length; i++) {
      const oper = this.activeOperations[i];

      if (oper.operationId !== id) {
        newActiveOperations.push(oper);
      }
    }

    this.activeOperations = newActiveOperations;
  }

  async save() {
    const configFile = this.file;

    configFile.setObjectContentIfSemanticallyDifferent(this.#data);

    await configFile.saveContent();

    if (AppServiceProxy.hasAppService) {
      AppServiceProxy.sendAsync(AppServiceProxyCommands.reloadMct, "");
    }
  }

  async loadGallery() {
    let result = null;

    // @ts-ignore
    if (typeof window !== "undefined") {
      const url = this.contentRoot + "data/gallery.json";

      try {
        result = await axios.get(url);

        if (result) {
          this._gallery = result.data;
        }
      } catch (e) {
        Log.fail("Could not load gallery: " + e + " from '" + url + "'");
      }
    } else if (this.local) {
      try {
        result = await this.local.readJsonFile("data/gallery.json");
      } catch (e) {
        Log.fail("Could not load local file: " + e + " from 'data/gallery.json'");
      }

      if (result !== null) {
        this._gallery = result as IGallery;
      }
    }

    if (this._gallery) {
      for (const item of this._gallery.items) {
        if (item.sampleSet) {
          item.gitHubOwner = "microsoft";
          item.gitHubRepoName = "minecraft-scripting-samples";

          if (item.type === GalleryItemType.editorCodeSample) {
            item.gitHubFolder = "/editor-script-box";

            if (!item.tags) {
              item.tags = ["editor"];
            }
          } else {
            item.gitHubFolder = "/script-box";
          }
        }

        if (item.fileList) {
          const newFileList = [];

          for (const fileItem of item.fileList) {
            newFileList.push(MinecraftUtilities.replaceMinecraftPathTokens(fileItem));
          }

          item.fileList = newFileList;
        }
      }
    }

    this._galleryLoaded = true;

    this._onGalleryLoaded.dispatch(this, this._gallery);

    return this._gallery;
  }

  async getGalleryProjectByGitHub(
    repoName: string,
    owner: string,
    branch?: string,
    folder?: string,
    withFiles?: boolean
  ) {
    if (!this._galleryLoaded) {
      await this.loadGallery();
    }

    if (this._galleryLoaded === false || this._gallery === undefined || this._gallery.items === undefined) {
      return undefined;
    }

    repoName = repoName.toLowerCase();
    owner = owner.toLowerCase();

    for (const galProj of this._gallery.items) {
      if (
        galProj.gitHubRepoName &&
        galProj.gitHubOwner &&
        galProj.gitHubRepoName.toLowerCase() === repoName &&
        galProj.gitHubOwner.toLowerCase() === owner &&
        branch === galProj.gitHubBranch &&
        folder === galProj.gitHubFolder &&
        (!withFiles || galProj.fileList)
      ) {
        return galProj;
      }
    }

    return undefined;
  }

  async getGalleryProjectById(galleryProjectId: string) {
    if (!this._galleryLoaded) {
      await this.loadGallery();
    }

    if (this._galleryLoaded === false || this._gallery === undefined || this._gallery.items === undefined) {
      return undefined;
    }

    galleryProjectId = galleryProjectId.toLowerCase();
    galleryProjectId = galleryProjectId.replace(/-/gi, "");

    for (const galProj of this._gallery.items) {
      if (galProj.id.toLowerCase() === galleryProjectId) {
        return galProj;
      }
    }

    return undefined;
  }

  async getGalleryProjectByCaption(galleryProjectTitle: string) {
    if (this._galleryLoaded === false || this._gallery === undefined || this._gallery.items === undefined) {
      return undefined;
    }

    for (const galProj of this._gallery.items) {
      if (galProj.title === galleryProjectTitle) {
        return galProj;
      }
    }

    return undefined;
  }

  getGalleryProjectByType(itemType: GalleryItemType) {
    if (this._galleryLoaded === false || this._gallery === undefined || this._gallery.items === undefined) {
      return undefined;
    }

    const galleryItems: IGalleryItem[] = [];

    for (const galProj of this._gallery.items) {
      if (galProj.type === itemType) {
        galleryItems.push(galProj);
      }
    }

    return galleryItems;
  }

  async getNewProjectName(seedName: string) {
    if (!this._isLoaded) {
      await this.load();
    }

    let newProjectName = StorageUtilities.convertFolderPlaceholders(seedName);
    let counter = 0;

    // Names are compared without case, because desktop file systems usually ignore it, so "Alpha"
    // would share the folder and preferences file of an existing "alpha". A project's folder is
    // "/<name>/" in projectsStorage, and storage treats a path that starts with its root folder's
    // name as the root, so a project can't take that name either.
    const takenNames = new Set<string>([this.projectsStorage.rootFolder.name.toLowerCase()]);

    for (const prefsFileName in this.prefsProjectsFolder.files) {
      if (this.prefsProjectsFolder.files[prefsFileName]) {
        takenNames.add(StorageUtilities.getBaseFromName(prefsFileName).toLowerCase());
      }
    }

    for (const folderName in this.projectsStorage.rootFolder.folders) {
      if (this.projectsStorage.rootFolder.folders[folderName]) {
        takenNames.add(folderName.toLowerCase());
      }
    }

    for (const project of this.projects) {
      takenNames.add(project.name.toLowerCase());
    }

    while (
      takenNames.has(newProjectName.toLowerCase()) ||
      this.prefsProjectsFolder.fileExists(newProjectName + ".json") ||
      this.projectsStorage.rootFolder.folderExists(newProjectName)
    ) {
      counter++;
      newProjectName = StorageUtilities.convertFolderPlaceholders(seedName) + " " + counter;
    }

    return newProjectName;
  }

  /**
   * Runs work that picks a new project's name and folder while no other browser tab of this site
   * does the same (Web Locks), so two tabs can't take the same name and folder. Hosts without Web
   * Locks, such as Node.js, run it directly. Tests can replace it.
   */
  projectAllocationLock: <T>(work: () => Promise<T>) => Promise<T> = (work) => {
    const locks = typeof navigator !== "undefined" ? (navigator as any).locks : undefined;

    return locks?.request ? locks.request("mctools-project-allocation", work) : work();
  };

  async createNewProject(
    newProjectName: string,
    newProjectPath: string | undefined,
    newProjectFolder: IFolder | undefined,
    newProjectFolderTitle: string | undefined,
    focus: ProjectFocus,
    includeDefaultItems: boolean,
    projectLanguage?: ProjectScriptLanguage
  ) {
    if (!this._isLoaded) {
      await this.load();
    }

    const newProject = await this.projectAllocationLock(async () => {
      if (!newProjectFolder) {
        // Another browser tab may have added projects since this one listed them.
        await this.prefsProjectsFolder.load(true);
        await this.projectsStorage.rootFolder.load(true);
      }

      const targetProjectName = await this.getNewProjectName(newProjectName);

      let projectPrefs;

      if (newProjectFolder) {
        projectPrefs = await newProjectFolder.ensureFileFromRelativePath("/.mct/prefs.mctp.json");
      } else {
        projectPrefs = await this.prefsProjectsFolder.createFile(targetProjectName + ".json");
      }

      const project = new Project(this, targetProjectName, projectPrefs);

      if (newProjectPath && !newProjectFolder) {
        project.localFolderPath = newProjectPath;
      }

      if (projectLanguage) {
        project.preferredScriptLanguage = projectLanguage;
      }

      if (newProjectFolder) {
        project.setProjectFolder(newProjectFolder);
        project.projectFolderTitle = newProjectFolderTitle;
      } else {
        await project.ensureProjectFolder();
      }

      project.focus = focus;

      if (!newProjectFolder) {
        // Save the preferences file before letting go of the lock, so other tabs see the name as taken.
        await project.saveToFile();
      }

      return project;
    });

    if (includeDefaultItems) {
      await ProjectUtilities.ensureDefaultItems(newProject);
    }

    // Default-item generation writes files to storage, which fires file-update events
    // that get recorded in changedFilesSinceLastSaved. For a brand-new project, none
    // of these represent user edits — they are the initial on-disk state. Reset the
    // change tracker so dirty-change indicators only appear after actual user edits.
    newProject.changedFilesSinceLastSaved = {};

    this.projects.push(newProject);

    return newProject;
  }

  async createProjectFromContent(jsonStringOrBase64ZipContent: string) {
    let jsonO: object | undefined = undefined;

    let filteredContents = Utilities.fixJsonContent(jsonStringOrBase64ZipContent);

    try {
      jsonO = JSON.parse(filteredContents);
    } catch (e: any) {
      jsonO = undefined;
    }

    if (jsonO) {
      const tempStorage = new Storage();

      const tempFile = tempStorage.rootFolder.ensureFile("import.json");

      tempFile.setContent(jsonStringOrBase64ZipContent);

      return await this.createProjectFromFolder(tempStorage.rootFolder);
    }

    let zs = new ZipStorage();

    await zs.loadFromBase64(jsonStringOrBase64ZipContent);

    if (zs.errorStatus !== undefined) {
      return zs.errorMessage;
    }

    if (zs.rootFolder) {
      return await this.createProjectFromFolder(zs.rootFolder);
    }

    return undefined;
  }

  async createAndDeployProjectFromPath(path: string): Promise<Project | string | null> {
    const project = await this.createAndDeployProjectFromPath(path);

    if (!project) {
      return "Could not create project from path: " + path;
    }

    if (typeof project === "string") {
      return project;
    }

    this.prepareAndStartToMinecraft({
      project: project,
    });

    return project;
  }

  async createProjectFromPath(path: string) {
    const folderAndFile = StorageUtilities.getRootAndFocusPathFromInputPath(path);

    if (!folderAndFile.basePath || !CreatorToolsHost.localFolderExists || !CreatorToolsHost.ensureLocalFolder) {
      return "Invalid folder structure";
    }

    const exists = await CreatorToolsHost.localFolderExists(folderAndFile.basePath);

    if (!exists) {
      return "Local path does not exist: " + folderAndFile.basePath;
    }

    const folder = CreatorToolsHost.ensureLocalFolder(folderAndFile.basePath);

    if (!folder) {
      return "Local folder could not be created: " + folderAndFile.basePath;
    }

    return this.createProjectFromFolder(folder);
  }

  async createProjectFromFolder(folder: IFolder) {
    if (!this._isLoaded) {
      await this.load();
    }

    const newProject = new Project(this, folder.name, null);
    newProject.setProjectFolder(folder);

    await newProject.ensureProjectFolder();
    await newProject.ensureInflated();
    await newProject.inferProjectItemsFromFiles();

    this.projects.push(newProject);

    return newProject;
  }

  async createProjectFromFolderPath(path: string) {
    if (!this._isLoaded) {
      await this.load();
    }

    let newProjectName = StorageUtilities.convertFolderPlaceholders(StorageUtilities.getLeafName(path));

    let counter = 0;

    while (
      this.prefsProjectsFolder.fileExists(newProjectName + ".json") ||
      this.projectsStorage.rootFolder.folderExists(newProjectName)
    ) {
      counter++;
      newProjectName = StorageUtilities.convertFolderPlaceholders(StorageUtilities.getLeafName(path)) + " " + counter;
    }

    const projectPrefs = await this.prefsProjectsFolder.createFile(newProjectName + ".json");

    const newProject = new Project(this, newProjectName, projectPrefs);
    newProject.localFolderPath = path;

    await newProject.ensureProjectFolder();

    await newProject.ensureInflated();
    await newProject.inferProjectItemsFromFiles();

    this.projects.push(newProject);

    return newProject;
  }

  /** Deletes the project named `projectName`, with its saved settings and files. */
  async deleteProjectByName(projectName: string) {
    await this.deleteMatchingProject((proj) => proj.name === projectName);
  }

  /** Like deleteProjectByName, but finds the project by its storage name, which a rename doesn't change. */
  async deleteProjectByStorageName(storageName: string) {
    await this.deleteMatchingProject((proj) => proj.storageName === storageName);
  }

  private async deleteMatchingProject(matches: (project: Project) => boolean) {
    let projectToDelete: Project | undefined;

    for (let i = 0; i < this.projects.length; i++) {
      const proj = this.projects[i];

      if (matches(proj)) {
        if (projectToDelete !== undefined) {
          Log.fail("Encountered multiple projects with the same name.");
          return;
        }

        projectToDelete = proj;
      }
    }

    if (projectToDelete) {
      await projectToDelete.deleteThisProject();

      this.removeProject(projectToDelete);

      projectToDelete.dispose();
    }
  }

  /** Removes the project named `projectName` from the project list and deletes its saved settings. */
  async removeProjectByName(projectName: string) {
    await this.removeMatchingProject((proj) => proj.name === projectName, projectName);
  }

  /** Like removeProjectByName, but finds the project by its storage name, which a rename doesn't change. */
  async removeProjectByStorageName(storageName: string) {
    await this.removeMatchingProject((proj) => proj.storageName === storageName, storageName);
  }

  private async removeMatchingProject(matches: (project: Project) => boolean, projectName: string) {
    let projectToRemove: Project | undefined;

    for (let i = 0; i < this.projects.length; i++) {
      const proj = this.projects[i];

      if (matches(proj)) {
        if (projectToRemove !== undefined) {
          Log.fail("Encountered multiple projects with the same name.");
          return;
        }

        projectToRemove = proj;
      }
    }

    if (!projectToRemove) {
      Log.fail("Could not find project to remove: " + projectName);
      return;
    }

    await projectToRemove.deletePreferencesFile();

    this.removeProject(projectToRemove);

    projectToRemove.dispose();
  }

  removeProject(project: Project) {
    const newProjects: Project[] = [];

    for (let i = 0; i < this.projects.length; i++) {
      const proj = this.projects[i];

      if (proj !== project) {
        newProjects.push(proj);
      }
    }
    this.projects = newProjects;
  }

  getProjectByName(projectName: string) {
    for (let i = 0; i < this.projects.length; i++) {
      const proj = this.projects[i];

      if (proj.name === projectName) {
        return proj;
      }
    }

    return undefined;
  }

  /**
   * Finds a project by the name its storage was created under (Project.storageName), which stays the same when the
   * creator renames the project.
   */
  getProjectByStorageName(storageName: string) {
    for (let i = 0; i < this.projects.length; i++) {
      const proj = this.projects[i];

      if (proj.storageName === storageName) {
        return proj;
      }
    }

    return undefined;
  }

  getProjectByMainLocalFolderPath(localPath: string) {
    localPath = StorageUtilities.canonicalizePath(localPath);

    for (let i = 0; i < this.projects.length; i++) {
      const proj = this.projects[i];

      if (proj.localFolderPath && StorageUtilities.canonicalizePath(proj.localFolderPath) === localPath) {
        return proj;
      }
    }

    return undefined;
  }

  async ensureProjectFromLocalStoragePath(messageProjectPath: string) {
    if (!this.local) {
      Log.fail("Could not find local utilities.");
      return;
    }

    if (!this._isLoaded) {
      await this.load();
    }

    let desiredProjectName = StorageUtilities.convertFolderPlaceholders(
      StorageUtilities.canonicalizePathAsFileName(messageProjectPath)
    );

    // check to see if the expected project with the expected name exists, and use that if possible.
    const project = this.getProjectByStorageName(desiredProjectName);
    const canonPath = StorageUtilities.canonicalizePath(messageProjectPath);

    if (project !== undefined) {
      await project.loadPreferencesAndFolder();

      if (project.localFolderPath !== undefined) {
        if (canonPath === StorageUtilities.canonicalizePath(project.localFolderPath)) {
          await project.ensureInflated();
          await project.inferProjectItemsFromFiles();

          return project;
        }
      }
    }

    // OK, a project doesn't exist, let's create one.
    let counter = 0;

    while (
      this.prefsProjectsFolder.fileExists(desiredProjectName + ".json") ||
      this.projectsStorage.rootFolder.folderExists(desiredProjectName)
    ) {
      counter++;
      desiredProjectName =
        StorageUtilities.convertFolderPlaceholders(StorageUtilities.canonicalizePathAsFileName(messageProjectPath)) +
        " " +
        counter;
    }

    const projectPrefs = await this.prefsProjectsFolder.createFile(desiredProjectName + ".json");

    const newProject = new Project(this, desiredProjectName, projectPrefs);

    newProject.localFolderPath = messageProjectPath;
    newProject.originalFullPath = messageProjectPath;

    const localStorage = this.local.createStorage(messageProjectPath);

    if (localStorage === null) {
      Log.fail("Could not create local storage.");
      return;
    }

    newProject.setProjectFolder(localStorage.rootFolder);

    await newProject.ensureProjectFolder();

    await newProject.inferProjectItemsFromFiles();

    this.projects.push(newProject);

    return newProject;
  }

  async ensureProjectForLocalFolder(folderPath: string, newProjectName?: string, openDirect?: boolean) {
    if (!this._isLoaded) {
      await this.load();
    }

    folderPath = StorageUtilities.convertFolderPlaceholdersPartial(folderPath);

    let desiredProjectName = "";

    if (newProjectName !== undefined) {
      desiredProjectName = newProjectName;
    } else {
      desiredProjectName = StorageUtilities.getLeafName(folderPath);
    }

    desiredProjectName = StorageUtilities.convertFolderPlaceholders(desiredProjectName);

    let canonPath = StorageUtilities.canonicalizePath(folderPath);

    let project = this.getProjectByMainLocalFolderPath(folderPath);

    // check to see if the expected project with the expected name exists, and use that if possible.
    if (!project) {
      project = this.getProjectByStorageName(desiredProjectName);
    }

    if (project !== undefined && !openDirect) {
      await project.loadPreferencesAndFolder();

      if (project.localFolderPath !== undefined) {
        if (canonPath === StorageUtilities.canonicalizePath(project.localFolderPath)) {
          await project.ensureInflated();
          await project.inferProjectItemsFromFiles();

          return project;
        }
      }
    } else if (project && openDirect) {
      for (let i = 1; i < 99; i++) {
        desiredProjectName =
          StorageUtilities.convertFolderPlaceholders(StorageUtilities.getLeafName(folderPath)) + " " + i;
        canonPath = StorageUtilities.canonicalizePath(folderPath) + " " + i;

        if (newProjectName !== undefined) {
          desiredProjectName = newProjectName;
        }

        // check to see if the expected project with the expected name exists, and use that if possible.
        let project = this.getProjectByStorageName(desiredProjectName);

        if (!project) {
          break;
        }
      }
    }

    // now check all other projects to see if one exists.
    for (let i = 0; i < this.projects.length; i++) {
      project = this.projects[i];

      await project.loadPreferencesAndFolder();

      if (project.localFolderPath !== undefined) {
        if (canonPath === StorageUtilities.canonicalizePath(project.localFolderPath)) {
          await project.ensureInflated();
          await project.inferProjectItemsFromFiles();

          return project;
        }
      }
    }

    // OK, a project doesn't exist, let's create one.
    let counter = 0;

    while (
      this.prefsProjectsFolder.fileExists(desiredProjectName + ".json") ||
      this.projectsStorage.rootFolder.folderExists(desiredProjectName)
    ) {
      counter++;
      desiredProjectName =
        StorageUtilities.convertFolderPlaceholders(StorageUtilities.getLeafName(folderPath)) + " " + counter;
    }

    const projectPrefs = await this.prefsProjectsFolder.createFile(desiredProjectName + ".json");

    const newProject = new Project(this, desiredProjectName, projectPrefs, true);

    newProject.localFolderPath = folderPath;
    newProject.originalFullPath = folderPath;

    await newProject.ensureProjectFolder();
    await newProject.inferProjectItemsFromFiles();

    this.projects.push(newProject);

    return newProject;
  }

  async getExportZip() {
    if (!this._isLoaded) {
      await this.load();
    }

    return await ProjectBackup.createBackupZip(this);
  }

  async load(force?: boolean) {
    if (this._isLoaded && !force) {
      return;
    }

    const configFile = this.file;

    if (!configFile.isContentLoaded) {
      await configFile.loadContent(false);
    }

    if (configFile.content !== null && configFile.content !== undefined && typeof configFile.content === "string") {
      this.#data = JSON.parse(configFile.content as string);
    }

    // In the Electron app, the "remote" flavor requires a remote server URL and auth token
    // which are not persisted across sessions. Reset to processHostedProxy (host BDS locally)
    // to avoid showing a non-functional remote connection UI on startup.
    if (
      CreatorToolsHost.isAppServiceWeb &&
      this.#data.lastActiveMinecraftFlavor === MinecraftFlavor.remote &&
      !this._remoteServerAuthToken
    ) {
      this.#data.lastActiveMinecraftFlavor = MinecraftFlavor.processHostedProxy;
    }

    const projectsFolder = this.prefsProjectsFolder;

    await projectsFolder.load();

    await this.projectsStorage.rootFolder.load();

    this.projects = [];

    for (const fileName in projectsFolder.files) {
      const projectName = StorageUtilities.getBaseFromName(fileName);

      const projectFile = projectsFolder.files[fileName];

      if (projectFile !== undefined) {
        const project = new Project(this, projectName, projectFile);

        this.projects.push(project);
      }
    }

    this.considerStartingMinecraft(); // explicitly not awaiting this since this might take a while and is not strictly necessary.

    this.initializeWorldSettings();

    this.ensureDefaultWorldName();

    this._onLoaded.dispatch(this, this);

    this._isLoaded = true;
  }

  public async considerStartingMinecraft() {
    if (CreatorToolsHost.hostType === HostType.webPlusServices || CreatorToolsHost.hostType === HostType.web) {
      if (
        this.successfullyConnectedWebSocketToMinecraft &&
        (this.autoStartMinecraft || this.lastActiveMinecraftFlavor === MinecraftFlavor.remote)
      ) {
        this.ensureRemoteMinecraft();

        const ct = CreatorToolsHost.getCreatorTools();
        if (
          this.remoteMinecraft &&
          CreatorToolsHost.hostType === HostType.web &&
          ct &&
          ct.remoteServerUrl &&
          ct.remoteServerUrl.length > 4
        ) {
          this.remoteMinecraft.initialize();

          if (!this.activeMinecraft && this.lastActiveMinecraftFlavor === MinecraftFlavor.remote) {
            this.activeMinecraft = this.remoteMinecraft;

            this.lastActiveMinecraftFlavor = MinecraftFlavor.remote;
          }
        }

        if (CreatorToolsHost.isAppServiceWeb) {
          this.ensureGameMinecraft();

          if (this.gameMinecraft) {
            this.gameMinecraft.initialize();
          }

          if (!this.activeMinecraft && this.lastActiveMinecraftFlavor === MinecraftFlavor.minecraftGameProxy) {
            this.activeMinecraft = this.gameMinecraft;

            this.lastActiveMinecraftFlavor = MinecraftFlavor.minecraftGameProxy;
          }
        }
      }

      if (
        this.successfullyStartedMinecraftServer &&
        this.lastActiveMinecraftFlavor === MinecraftFlavor.processHostedProxy &&
        this.autoStartMinecraft
      ) {
        await this.connectToMinecraft();
      }
    }
  }

  public async connectToMinecraft() {
    if (!this.lastActiveMinecraftFlavor) {
      return;
    }

    this.ensureMinecraft(this.lastActiveMinecraftFlavor);

    if (this.activeMinecraft) {
      const status = await this.activeMinecraft.updateStatus();

      if (
        status === CreatorToolsMinecraftState.disconnected ||
        status === CreatorToolsMinecraftState.error ||
        status === CreatorToolsMinecraftState.none ||
        status === CreatorToolsMinecraftState.stopped ||
        status === CreatorToolsMinecraftState.stopping ||
        status === CreatorToolsMinecraftState.newMinecraft
      ) {
        await this.activeMinecraft.initialize();
      }
    }
  }

  public canPrepareAndStartMinecraft() {
    if (!this.activeMinecraft) {
      return false;
    }

    if (
      this.activeMinecraftState !== CreatorToolsMinecraftState.initialized &&
      this.activeMinecraftState !== CreatorToolsMinecraftState.preparing &&
      this.activeMinecraftState !== CreatorToolsMinecraftState.prepared &&
      this.activeMinecraftState !== CreatorToolsMinecraftState.starting &&
      this.activeMinecraftState !== CreatorToolsMinecraftState.started
    ) {
      return false;
    }

    return true;
  }

  public async prepareAndStartToMinecraft(push: MinecraftPush) {
    if (!this.canPrepareAndStartMinecraft || !this.activeMinecraft) {
      return;
    }

    await this.activeMinecraft.prepareAndStart(push);
  }
  private _bubbleMinecraftRefreshed(minecraft: IMinecraft, newState: CreatorToolsMinecraftState) {
    if (minecraft !== this.activeMinecraft) {
      return;
    }

    this._onMinecraftRefreshed.dispatch(minecraft, newState);
  }

  private _bubbleMinecraftStateChanged(minecraft: IMinecraft, newState: CreatorToolsMinecraftState) {
    if (minecraft !== this.activeMinecraft) {
      return;
    }

    if (!this.successfullyConnectedWebSocketToMinecraft && newState === CreatorToolsMinecraftState.initialized) {
      this.successfullyConnectedWebSocketToMinecraft = true;
      this.save();
    }

    if (newState === CreatorToolsMinecraftState.prepared) {
      Log.message("Minecraft is ready.");
    } else if (newState === CreatorToolsMinecraftState.started) {
      // Log.message("Connected to Minecraft.");
    } else if (newState === CreatorToolsMinecraftState.stopping) {
      Log.message("Disconnecting from Minecraft.");
    }

    this._onMinecraftStateChanged.dispatch(minecraft, newState);
  }

  public ensureRemoteMinecraft() {
    if (this.remoteMinecraft === undefined) {
      this.remoteMinecraft = new RemoteMinecraft(this);
    }

    return this.remoteMinecraft;
  }

  public ensureProcessHostedMinecraft() {
    if (this.processHostedMinecraft === undefined) {
      this.processHostedMinecraft = new ProcessHostedMinecraft(this);
    }

    return this.processHostedMinecraft;
  }

  public ensureDeploymentStorageMinecraft() {
    if (this.deploymentStorageMinecraft === undefined) {
      this.deploymentStorageMinecraft = new DeploymentStorageMinecraft(this);
    }

    return this.deploymentStorageMinecraft;
  }

  public ensureGameMinecraft() {
    if (this.gameMinecraft === undefined) {
      this.gameMinecraft = new MinecraftGameProxyMinecraft(this);
    }

    if (this.autoStartMinecraft && this.successfullyConnectedWebSocketToMinecraft) {
      (this.gameMinecraft as MinecraftGameProxyMinecraft).start();
    }

    return this.gameMinecraft;
  }

  public ensureMinecraft(flavor: MinecraftFlavor) {
    if (flavor === MinecraftFlavor.none) {
      return undefined;
    }

    if (this.activeMinecraft && this.lastActiveMinecraftFlavor === flavor) {
      return this.activeMinecraft;
    }

    this.ensureRemoteMinecraft();

    if (flavor === MinecraftFlavor.processHostedProxy) {
      this.ensureProcessHostedMinecraft();
    } else if (flavor === MinecraftFlavor.deploymentStorage) {
      this.ensureDeploymentStorageMinecraft();
    } else if (flavor === MinecraftFlavor.minecraftGameProxy) {
      this.ensureGameMinecraft();
    }

    if (this.activeMinecraft) {
      this.activeMinecraft.onStateChanged.unsubscribe(this._bubbleMinecraftStateChanged);
      this.activeMinecraft.onRefreshed.unsubscribe(this._bubbleMinecraftRefreshed);
    }

    if (flavor === MinecraftFlavor.remote) {
      if (!this.remoteMinecraft) {
        Log.throwUnexpectedUndefined("EMR");
        return;
      }

      this.activeMinecraft = this.remoteMinecraft;
      if (this.lastActiveMinecraftFlavor !== MinecraftFlavor.remote) {
        this.lastActiveMinecraftFlavor = MinecraftFlavor.remote;
        this.save();
      }
      this._onMinecraftStateChanged.dispatch(this.activeMinecraft, CreatorToolsMinecraftState.newMinecraft);

      if (this.activeMinecraft === undefined) {
        Log.unexpectedUndefined("EMA");
        return undefined;
      }

      this.activeMinecraft.onStateChanged.subscribe(this._bubbleMinecraftStateChanged);
      this.activeMinecraft.onRefreshed.subscribe(this._bubbleMinecraftRefreshed);
    } else if (flavor === MinecraftFlavor.minecraftGameProxy) {
      if (!this.gameMinecraft) {
        Log.throwUnexpectedUndefined("EMG");
        return undefined;
      }

      this.activeMinecraft = this.gameMinecraft;

      if (this.lastActiveMinecraftFlavor !== MinecraftFlavor.minecraftGameProxy) {
        this.lastActiveMinecraftFlavor = MinecraftFlavor.minecraftGameProxy;
        this.save();
      }

      this._onMinecraftStateChanged.dispatch(this.activeMinecraft, CreatorToolsMinecraftState.newMinecraft);

      if (this.activeMinecraft === undefined) {
        Log.unexpectedUndefined("EMB");
        return undefined;
      }

      this.activeMinecraft.onStateChanged.subscribe(this._bubbleMinecraftStateChanged);
      this.activeMinecraft.onRefreshed.subscribe(this._bubbleMinecraftRefreshed);
    } else if (flavor === MinecraftFlavor.processHostedProxy) {
      if (!this.processHostedMinecraft) {
        Log.throwUnexpectedUndefined("EMC");
        return undefined;
      }

      this.activeMinecraft = this.processHostedMinecraft;

      if (this.lastActiveMinecraftFlavor !== MinecraftFlavor.processHostedProxy) {
        this.lastActiveMinecraftFlavor = MinecraftFlavor.processHostedProxy;
        this.save();
      }

      this._onMinecraftStateChanged.dispatch(this.activeMinecraft, CreatorToolsMinecraftState.newMinecraft);

      if (this.activeMinecraft === undefined) {
        Log.unexpectedUndefined("EMD");
        return undefined;
      }

      this.activeMinecraft.onStateChanged.subscribe(this._bubbleMinecraftStateChanged);
      this.activeMinecraft.onRefreshed.subscribe(this._bubbleMinecraftRefreshed);
    } else if (flavor === MinecraftFlavor.deploymentStorage) {
      if (!this.deploymentStorageMinecraft) {
        Log.throwUnexpectedUndefined("EMCD");
        return undefined;
      }

      this.activeMinecraft = this.deploymentStorageMinecraft;

      if (this.lastActiveMinecraftFlavor !== MinecraftFlavor.deploymentStorage) {
        this.lastActiveMinecraftFlavor = MinecraftFlavor.deploymentStorage;
        this.save();
      }

      this._onMinecraftStateChanged.dispatch(this.activeMinecraft, CreatorToolsMinecraftState.newMinecraft);

      if (this.activeMinecraft === undefined) {
        Log.unexpectedUndefined("EMDD");
        return undefined;
      }

      this.activeMinecraft.onStateChanged.subscribe(this._bubbleMinecraftStateChanged);
      this.activeMinecraft.onRefreshed.subscribe(this._bubbleMinecraftRefreshed);
    } else if (
      this.createMinecraft === undefined ||
      this.canCreateMinecraft === undefined ||
      !this.canCreateMinecraft(flavor)
    ) {
      Log.debugAlert("Requested creation of an unavailable Minecraft.");
      flavor = MinecraftFlavor.none;
    } else {
      const newMinecraft = this.createMinecraft(flavor, this);

      if (!newMinecraft) {
        Log.debugAlert("Could not create a requested Minecraft.");
        flavor = MinecraftFlavor.none;
      } else {
        this.activeMinecraft = newMinecraft;
        this.lastActiveMinecraftFlavor = flavor;

        this._onMinecraftStateChanged.dispatch(this.activeMinecraft, CreatorToolsMinecraftState.newMinecraft);

        this.activeMinecraft.onStateChanged.subscribe(this._bubbleMinecraftStateChanged);
        this.activeMinecraft.onRefreshed.subscribe(this._bubbleMinecraftRefreshed);
      }
    }

    this.lastActiveMinecraftFlavor = flavor;

    this.save();
    return this.activeMinecraft;
  }
}
