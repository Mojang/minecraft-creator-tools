import { Component } from "react";
import { FormattedMessage } from "react-intl";
import ProjectEditor, { ProjectStatusAreaMode } from "../project/ProjectEditor";
import ExporterTool from "../io/ExporterTool";
import Home from "../home/Home";
import "./App.css";
import CreatorTools, { DefaultCreatorName } from "../../app/CreatorTools";
import Project, { ProjectErrorState } from "../../app/Project";
import IGalleryItem, { GalleryItemType } from "../../app/IGalleryItem";
import IFolder from "../../storage/IFolder";
import { GalleryProjectCommand } from "../home/CodeProjectGallery";
import Log from "../../core/Log";
import { ProjectFocus, ProjectScriptLanguage } from "../../app/IProjectData";
import CreatorToolsHost, { CreatorToolsThemeStyle, HostType } from "../../app/CreatorToolsHost";
import StorageUtilities from "../../storage/StorageUtilities";
import ElectronTitleBar from "./ElectronTitleBar";
import GalleryReader from "../../app/gallery/GalleryReader";
import CodeToolbox from "../codeEditors/CodeToolbox";
import RemoteServerManager from "../server/RemoteServerManager";
import { getThemeColors } from "../hooks/theme/useThemeColors";
import IProjectTheme from "../types/IProjectTheme";
import { CreatorToolsEditorViewMode } from "../../app/ICreatorToolsData";
import MCWorld from "../../minecraft/MCWorld";
import CodeStartPage from "../home/CodeStartPage";
import ProjectItem from "../../app/ProjectItem";
import ProjectUtilities from "../../app/ProjectUtilities";
import { GeneratedWithTools } from "../../minecraft/ManifestGeneratedWith";
import CodeToolboxNoProjectLanding from "../codeEditors/CodeToolboxNoProjectLanding";
import { LocalFolderType, LocalGalleryCommand } from "../utils/LocalGalleryCommand";
import WebUtilities from "../utils/WebUtilities";
import ProjectEditorUtilities, { ProjectEditorMode } from "../project/ProjectEditorUtilities";
import AppServiceProxy from "../../core/AppServiceProxy";
import Utilities from "../../core/Utilities";
import HttpStorage from "../../storage/HttpStorage";
import WebServer from "../server/WebServer";
import { ProjectImportExclusions } from "../../app/ProjectExporter";
import Database from "../../minecraft/Database";
import IProjectSeed from "../../app/IProjectSeed";
import ImportFromUrl from "../io/ImportFromUrl";
import ProjectCreateManager from "../../app/ProjectCreateManager";
import ProjectBackup, { BackupRestoreError } from "../../app/ProjectBackup";
import telemetryService from "../../analytics/Telemetry";
import { TelemetryEvents, TelemetryProperties, TelemetrySeverity } from "../../analytics/TelemetryConstants";
import ErrorService from "../../core/ErrorService";
import ImportFiles from "../io/ImportFiles";
import {
  copyPickedFiles,
  IPickedFileContent,
  PickedFileReadError,
  readPickedFiles,
  toInMemoryFile,
} from "../io/PickedFiles";
import { ensureCreatorToolsReady } from "./CreatorToolsReady";
import { getModeFromString, AppMode } from "./AppMode";
import { AppRouter } from "../../routing/AppRouter";

// Lazy-loaded heavy components (Babylon.js ~8MB)
// These are only loaded when the user navigates to 3D viewer modes
import {
  LazyBlockViewer,
  LazyMobViewer,
  LazyItemViewer,
  LazyModelViewer,
  LazyStructureViewer,
  LazyWorldViewer,
  LazyStandaloneWorldDisplay,
} from "./LazyComponents";
import { WorldViewMode } from "../world/WorldViewTypes";

export enum NewProjectTemplateType {
  empty,
  gameTest,
}

interface AppProps {
  darkTheme: IProjectTheme;
  lightTheme: IProjectTheme;
  fileContentRetriever?: (func: () => Promise<any>) => void;
  saveAllRetriever?: (func: () => Promise<void>) => void;
}

interface AppState {
  mode: AppMode;
  isPersisted?: boolean;
  errorMessage?: string;
  activeProject: Project | null;
  submittedFiles?: File[] | undefined;
  selectedItem?: string;
  initialFocusPath?: string;
  hasBanner?: boolean;
  initialProjectEditorMode?: ProjectEditorMode;
  loadingMessage?: string;
  visualSeed?: number;
  additionalLoadingMessage?: string;
  // For modelViewer mode - direct geometry/texture loading
  geometryUrl?: string;
  textureUrl?: string;
  skipVanillaResources?: boolean;
  // For structureViewer mode - direct structure loading
  structureUrl?: string;
  // For worldViewer mode - direct .mcworld loading
  worldUrl?: string;
  // For worldViewer mode - which 2D/3D layout to show. When set, the standalone
  // worldViewer route mounts the full WorldDisplay (map + 3D + side-by-side)
  // instead of the 3D-only WorldViewer. Parsed from the `view` query param.
  worldViewMode?: WorldViewMode;
  // Hide UI chrome for headless rendering
  hideChrome?: boolean;
  // Show VolumeEditor toolbar (brush, pencil, selection tools)
  showEditorTools?: boolean;
  // Camera position parameters for modelViewer mode
  cameraX?: number;
  cameraY?: number;
  cameraZ?: number;
  // For worldViewer mode - lowest world Y to render. Used by the Y-floor
  // regression test to force a high floor and confirm low content is culled.
  minRenderY?: number;
}

interface UrlParseSideEffects {
  ensureProjectFromGalleryId?: string;
  inputPath?: string;
  createLegacyProject?: {
    mode: AppMode;
    selectedItem: string;
  };
}

interface ParsedUrlStateResult {
  state?: AppState;
  sideEffects: UrlParseSideEffects;
}

// Layout and UI constants
const ELECTRON_TITLEBAR_HEIGHT = 35;
const DEFAULT_BANNER_HEIGHT = 96;
const MIN_BANNER_OFFSET_HEIGHT = 20;
const BANNER_EXTRA_HEIGHT = 17;
const LOADING_INTERVAL_MS = 50;
const TOOLBAR_MENU_TRANSFORM_OFFSET = " 235px";

export default class AppMain extends Component<AppProps, AppState> {
  static instanceCount = 0;
  private _loadingMessage?: string;
  private _lastHashProcessed?: string;
  private _isMountedInternal: boolean = false;
  private _pendingState: Partial<AppState> | undefined;
  private _contentStorage?: HttpStorage; // Storage for view/edit mode content (tracks WebSocket subscription)
  private _pendingUrlState?: AppState; // State parsed from URL in loadCreatorTools, consumed by processInitialUrl

  constructor(props: AppProps) {
    super(props);

    this._setProject = this._setProject.bind(this);
    this._handleNewProject = this._handleNewProject.bind(this);
    this._handleNewProjectFromFolder = this._handleNewProjectFromFolder.bind(this);
    this._handleNewProjectFromFolderInstance = this._handleNewProjectFromFolderInstance.bind(this);
    this._handleNewProjectFromImportFiles = this._handleNewProjectFromImportFiles.bind(this);
    this._handleUpdateExistingProject = this._handleUpdateExistingProject.bind(this);
    this._handleProjectSelected = this._handleProjectSelected.bind(this);
    this.processInitialUrl = this.processInitialUrl.bind(this);
    this._handlePersistenceUpgraded = this._handlePersistenceUpgraded.bind(this);
    this._newProjectFromGallery = this._newProjectFromGallery.bind(this);
    this._handleProjectGalleryCommand = this._handleProjectGalleryCommand.bind(this);
    this._handleLocalGalleryCommand = this._handleLocalGalleryCommand.bind(this);
    this._considerSubmittedFiles = this._considerSubmittedFiles.bind(this);
    this._loadProjectFromContentUrl = this._loadProjectFromContentUrl.bind(this);
    this._handleHashChange = this._handleHashChange.bind(this);
    this._incrementVisualSeed = this._incrementVisualSeed.bind(this);
    this._gitHubAddingMessageUpdater = this._gitHubAddingMessageUpdater.bind(this);
    this._getFileContent = this._getFileContent.bind(this);
    this._saveAll = this._saveAll.bind(this);
    this._handleItemChanged = this._handleItemChanged.bind(this);
    this._handleSaved = this._handleSaved.bind(this);
    this._doLog = this._doLog.bind(this);
    this._ensureProjectFromGalleryId = this._ensureProjectFromGalleryId.bind(this);
    this._newProjectFromGalleryId = this._newProjectFromGalleryId.bind(this);
    this._handleThemeChanged = this._handleThemeChanged.bind(this);
    this._handleBeforeUnload = this._handleBeforeUnload.bind(this);

    this._tick = this._tick.bind(this);

    this.state = {
      mode: AppMode.loading,
      activeProject: null,
    };
  }

  public async _saveAll() {
    if (this.state.activeProject) {
      // The host's Save All is the user's save command, so it saves what form fields show (see FieldEditCommits.ts).
      await this.state.activeProject.save(undefined, { commitStagedEdits: true });
    }
  }

  private _handleBeforeUnload(e: BeforeUnloadEvent) {
    if (Utilities.isDebug) {
      return;
    }

    if (this.state?.activeProject?.hasUnsavedChanges()) {
      e.preventDefault();
      e.returnValue = "";
    }
  }

  public async _getFileContent() {
    return "{ }";
  }

  public async _loadLocalStorageProject() {
    const ct = CreatorToolsHost.getCreatorTools();

    if (!ct || !ct.isLoaded) {
      return;
    }

    const newProject = await ct.ensureProjectFromLocalStoragePath(CreatorToolsHost.projectPath);

    if (newProject) {
      const mode: AppMode = getModeFromString(CreatorToolsHost.initialMode) ?? AppMode.home;
      const project: Project = newProject; // Capture for closure

      let selValue = this.state.selectedItem;

      if (CreatorToolsHost.modeParameter) {
        selValue = CreatorToolsHost.modeParameter;
      }

      this.initProject(project);

      await project.ensureProjectFolder().catch((err) => {
        Log.error(`App startup: ensureProjectFolder failed: ${err}`);
      });

      if (this.state) {
        if (this._isMountedInternal) {
          this.setState((prevState) => ({
            ...prevState,
            mode: mode,
            activeProject: project,
            selectedItem: selValue,
          }));
        } else {
          this._pendingState = {
            mode: mode,
            activeProject: project,
            selectedItem: selValue,
          };
        }
      }
    } else {
      Log.debug("Failed to load project from local storage path: " + CreatorToolsHost.projectPath);

      if (this._isMountedInternal) {
        this.setState((prevState) => ({
          ...prevState,
          mode: AppMode.home,
          loadingMessage: undefined,
          activeProject: null,
        }));
      } else {
        this._pendingState = {
          mode: AppMode.home,
          loadingMessage: undefined,
          activeProject: null,
        };
      }
    }
  }

  public _handleItemChanged(project: Project, item: ProjectItem) {
    this._updateWindowTitle(this.state.mode, project);
  }

  public _handleSaved(project: Project, projectA: Project) {
    this._updateWindowTitle(this.state.mode, project);
  }

  private _incrementVisualSeed() {
    if (!this.state) {
      return;
    }

    let newSeed = this.state.visualSeed;

    if (newSeed === undefined) {
      newSeed = 1;
    } else {
      newSeed++;
    }

    this.setState((prevState) => ({
      ...prevState,
      visualSeed: newSeed,
    }));
  }

  /**
   * Updates the URL hash to encode the current project identity.
   * Format: #project/<encodedStorageName> or #project/<encodedStorageName>/<filePath>. Uses the project's
   * storageName, not its name, so the link keeps working after the creator renames the project.
   * Uses replaceState to avoid polluting browser back-button history.
   */
  private _setProjectHash(project: Project, filePath?: string) {
    const encodedName = encodeURIComponent(project.storageName);
    let hash = "project/" + encodedName;
    if (filePath) {
      hash += "/" + filePath;
    }
    this._lastHashProcessed = "#" + hash;
    window.history.replaceState(null, "", "#" + hash);
  }

  /**
   * Clears the project hash from the URL when navigating away from a project.
   */
  private _clearProjectHash() {
    this._lastHashProcessed = "";
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }

  /**
   * Routes the user away from the 404 view back to the home page, replacing
   * the offending pathname so reloading won't immediately re-trigger the 404.
   */
  private _handleReturnHomeFromNotFound = () => {
    try {
      if (typeof window !== "undefined" && window.history && window.history.replaceState) {
        window.history.replaceState(null, "", AppRouter.getHomeNavigationPath());
      }
    } catch {
      // noop - history APIs may be unavailable in some embedded hosts
    }
    this.setState((prev) => ({ ...prev, mode: AppMode.home }));
  };

  private _handleHashChange() {
    const result = this._getStateFromUrlWithSideEffects(true);

    if (result && this._isMountedInternal) {
      // If the hash encodes a project name that differs from the active project,
      // load it. Otherwise just update mode/selectedItem as before.
      if (result.activeProject && result.activeProject !== this.state.activeProject) {
        this._handleProjectSelected(result.activeProject);
      } else {
        this.setState((prevState) => ({
          ...prevState,
          mode: result.mode,
          selectedItem: result.selectedItem,
        }));
      }
    }
  }

  private async loadCreatorTools(instance: CreatorTools) {
    await instance.load();

    if (instance.projects) {
      telemetryService.setActiveProjectCount(instance.projects.length);
    }

    const isPersisted = await WebUtilities.getIsPersisted();

    const newState = this._getStateFromUrlWithSideEffects();
    let nextMode = this.state.mode;

    if (newState) {
      nextMode = newState.mode;
      // Store the URL state so processInitialUrl can use it (the hash was
      // already consumed by _getStateFromUrlWithSideEffects and won't parse again).
      this._pendingUrlState = newState;
    } else if (nextMode === AppMode.loading) {
      // Check CreatorToolsHost.initialMode before defaulting to home
      // This prevents a flash of the home page when the app was launched
      // with a specific mode (e.g., webserver via mct serve)
      const modeFromInitial = getModeFromString(CreatorToolsHost.initialMode);
      if (modeFromInitial) {
        nextMode = modeFromInitial;
      } else {
        nextMode = AppMode.home;
      }
    }

    this._updateWindowTitle(nextMode, this.state.activeProject);

    this.setState((prevState) => ({
      ...prevState,
      creatorTools: CreatorToolsHost.getCreatorTools(),
      mode: nextMode,
      isPersisted: isPersisted,
    }));
  }

  private _getFirstQueryValue(queryVals: { [path: string]: string }, keys: string[]): string | undefined {
    for (const key of keys) {
      const value = queryVals[key];
      if (value !== undefined) {
        return value;
      }
    }
    return undefined;
  }

  private _isTruthyQueryValue(raw: string | undefined): boolean {
    return raw === "true" || raw === "1" || raw === "" || raw === "yes";
  }

  /**
   * Maps the `view` query param to a WorldViewMode for the standalone
   * worldViewer route. Returns undefined for an empty/unknown value, which
   * keeps the legacy 3D-only WorldViewer as the default.
   *   map               -> mapOnly (2D map only)
   *   3d / 3donly        -> fullWorldView (3D only, via WorldDisplay)
   *   split / 3dmapright -> worldViewer3D (3D left, map right)
   *   mapleft / 3dmapleft-> worldViewerMapOnLeft (map left, 3D right)
   */
  private static _parseWorldViewMode(value: string): WorldViewMode | undefined {
    switch (value) {
      case "map":
      case "maponly":
      case "2d":
        return WorldViewMode.mapOnly;
      case "3d":
      case "3donly":
      case "full":
        return WorldViewMode.fullWorldView;
      case "split":
      case "3dmap":
      case "3dmapright":
      case "mapright":
        return WorldViewMode.worldViewer3D;
      case "mapleft":
      case "3dmapleft":
        return WorldViewMode.worldViewerMapOnLeft;
      default:
        return undefined;
    }
  }

  private _applyUrlParseSideEffects(sideEffects: UrlParseSideEffects) {
    if (sideEffects.ensureProjectFromGalleryId) {
      this._ensureProjectFromGalleryId(sideEffects.ensureProjectFromGalleryId);
    }

    if (sideEffects.inputPath !== undefined) {
      const rootAndFocus = StorageUtilities.getRootAndFocusPathFromInputPath(decodeURIComponent(sideEffects.inputPath));
      CreatorToolsHost.projectPath = rootAndFocus.basePath;
      CreatorToolsHost.focusPath = rootAndFocus.focusPath;
    }

    if (sideEffects.createLegacyProject) {
      this._handleNewProject({ name: "Project" }, NewProjectTemplateType.gameTest);
    }
  }

  private _getStateFromUrlWithSideEffects(dontProcessQueryStrings?: boolean): AppState | undefined {
    const parsed = this._parseStateFromUrl(dontProcessQueryStrings);
    this._applyUrlParseSideEffects(parsed.sideEffects);
    return parsed.state;
  }

  private _parseStateFromUrl(dontProcessQueryStrings?: boolean): ParsedUrlStateResult {
    const sideEffects: UrlParseSideEffects = {};
    let hash = window.location.hash;
    let query = window.location.search;

    const queryVals: { [path: string]: string } = {};

    if (hash.startsWith("#open=") || hash.startsWith("#view=") || hash.startsWith("#input=")) {
      if (!query) {
        query = "";
      }
      query += hash.replace(/#/gi, "&");
      hash = "";
    }

    if (query) {
      const params = query.split("&");

      if (params.length > 0) {
        for (let i = 0; i < params.length; i++) {
          const firstEqual = params[i].indexOf("=");

          if (firstEqual > 0) {
            let key = params[i].substring(0, firstEqual);

            if (key.startsWith("?")) {
              key = key.substring(1);
            }
            if (key.startsWith("#")) {
              key = key.substring(1);
            }

            queryVals[key] = params[i].substring(firstEqual + 1);
          }
        }
      }
    }

    if (!dontProcessQueryStrings && (queryVals["open"] !== undefined || queryVals["view"] !== undefined)) {
      let openQuery = queryVals["view"];

      if (queryVals["open"]) {
        openQuery = queryVals["open"];
      }

      const firstSlash = openQuery.indexOf("/");

      if (firstSlash > 1) {
        if (queryVals["updates"] !== undefined) {
          return {
            state: {
              mode: AppMode.importFromUrl,
              activeProject: null,
            },
            sideEffects,
          };
        } else {
          const openToken = openQuery.substring(0, firstSlash).toLowerCase();

          let openData = openQuery.substring(firstSlash + 1, openQuery.length);

          if (openToken === "gp") {
            const lastPeriod = openData.lastIndexOf(".");

            if (lastPeriod > 0) {
              openData = openData.substring(0, lastPeriod);
            }

            sideEffects.ensureProjectFromGalleryId = openData;
          }
        }
      }
    }

    if (!dontProcessQueryStrings && queryVals["input"] !== undefined) {
      sideEffects.inputPath = queryVals["input"];
    }

    // Handle ?mode= query parameter for direct navigation
    if (!dontProcessQueryStrings && queryVals["mode"] !== undefined) {
      const modeFromQuery = getModeFromString(queryVals["mode"].toLowerCase());
      if (modeFromQuery) {
        // Decode geometry and texture URLs since they come URL-encoded from query params
        const geometryUrlRaw = this._getFirstQueryValue(queryVals, ["geometry", "geo"]);
        const textureUrlRaw = this._getFirstQueryValue(queryVals, ["texture", "tex"]);
        // Parse skipVanilla parameter (defaults to true if not specified)
        const skipVanillaRaw = this._getFirstQueryValue(queryVals, ["skipvanilla", "skipVanilla"]);
        const skipVanillaResources = skipVanillaRaw === undefined ? false : skipVanillaRaw.toLowerCase() !== "false";

        // Set contentRoot from URL parameter for rendering with vanilla resources
        const contentRootRaw = this._getFirstQueryValue(queryVals, ["contentroot", "contentRoot"]);
        if (contentRootRaw) {
          CreatorToolsHost.contentWebRoot = decodeURIComponent(contentRootRaw);
        }

        // Parse camera position parameters for multi-angle rendering
        const cameraX = this._getFirstQueryValue(queryVals, ["camerax", "cameraX"]);
        const cameraY = this._getFirstQueryValue(queryVals, ["cameray", "cameraY"]);
        const cameraZ = this._getFirstQueryValue(queryVals, ["cameraz", "cameraZ"]);

        // Parse structure URL for structureViewer mode
        const structureUrlRaw = this._getFirstQueryValue(queryVals, ["structure", "struct"]);

        // Parse world URL for worldViewer mode
        const worldUrlRaw = this._getFirstQueryValue(queryVals, ["world", "worldurl"]);

        // Parse the world view layout for worldViewer mode. When present, the
        // standalone worldViewer route mounts the full WorldDisplay so the 2D
        // map and side-by-side layouts are reachable (and testable) by URL.
        const worldViewRaw = (this._getFirstQueryValue(queryVals, ["view", "worldview"]) || "").toLowerCase();
        const worldViewMode = AppMain._parseWorldViewMode(worldViewRaw);

        // Parse minRenderY for worldViewer mode (Y-floor regression test hook)
        const minRenderYRaw = this._getFirstQueryValue(queryVals, ["minrendery", "minRenderY"]);

        // Parse hideChrome parameter for headless rendering (hides all UI controls)
        const hideChromeRaw = this._getFirstQueryValue(queryVals, ["hidechrome", "hideChrome"]);
        const hideChrome = this._isTruthyQueryValue(hideChromeRaw);

        // Parse showEditorTools parameter to enable VolumeEditor toolbar (brush, pencil, selection)
        const showEditorToolsRaw = this._getFirstQueryValue(queryVals, ["showeditortools", "showEditorTools"]);
        const showEditorTools = this._isTruthyQueryValue(showEditorToolsRaw);

        return {
          state: {
            mode: modeFromQuery,
            activeProject: null,
            selectedItem: this._getFirstQueryValue(queryVals, ["block", "item", "mob"]) || this.state?.selectedItem,
            // For modelViewer mode - support geometry and texture URLs (decode them)
            geometryUrl: geometryUrlRaw ? decodeURIComponent(geometryUrlRaw) : undefined,
            textureUrl: textureUrlRaw ? decodeURIComponent(textureUrlRaw) : undefined,
            skipVanillaResources: skipVanillaResources,
            // For structureViewer mode - support structure URL
            structureUrl: structureUrlRaw ? decodeURIComponent(structureUrlRaw) : undefined,
            // For worldViewer mode - support world URL
            worldUrl: worldUrlRaw ? decodeURIComponent(worldUrlRaw) : undefined,
            worldViewMode: worldViewMode,
            hideChrome: hideChrome,
            showEditorTools: showEditorTools,
            cameraX: cameraX ? parseFloat(cameraX) : undefined,
            cameraY: cameraY ? parseFloat(cameraY) : undefined,
            cameraZ: cameraZ ? parseFloat(cameraZ) : undefined,
            minRenderY: minRenderYRaw !== undefined ? parseFloat(minRenderYRaw) : undefined,
          },
          sideEffects,
        };
      }
    }

    if (hash === "" && !this._lastHashProcessed) {
      this._lastHashProcessed = hash;
      return { state: undefined, sideEffects };
    }

    if (hash !== this._lastHashProcessed) {
      this._lastHashProcessed = hash;

      const firstSlash = hash.indexOf("/");

      if (firstSlash > 1) {
        const commandToken = hash.substring(1, firstSlash).toLowerCase();

        const commandData = hash.substring(firstSlash + 1, hash.length);

        if (commandToken === "project") {
          const segments = commandData.split("/");

          if (segments.length >= 1) {
            const projectName = decodeURIComponent(segments[0]);

            // Look up the project by its storage name from CreatorTools
            const ct = CreatorToolsHost.getCreatorTools();
            const existingProject = ct?.getProjectByStorageName(projectName);

            if (existingProject) {
              // Reconstruct remaining path segments as the initial focus path
              const focusPath =
                segments.length > 1
                  ? ProjectEditorUtilities.convertStoragePathFromBrowserSafe("/" + segments.slice(1).join("/"))
                  : undefined;

              return {
                state: {
                  mode: AppMode.project,
                  activeProject: existingProject,
                  initialFocusPath: focusPath,
                },
                sideEffects,
              };
            } else if (segments.length === 1 && !ct?.isLoaded) {
              // Legacy fallback: if CreatorTools hasn't loaded yet and it's a single
              // segment, treat it as a selectedItem (old behavior for #project/<item>)
              sideEffects.createLegacyProject = {
                mode: AppMode.project,
                selectedItem: segments[0],
              };

              return {
                state: {
                  mode: AppMode.project,
                  activeProject: this.state?.activeProject || null,
                  selectedItem: segments[0],
                },
                sideEffects,
              };
            }
          }
        } else if (commandToken === "toolbox") {
          const segments = commandData.split("/");

          if (segments.length === 1) {
            sideEffects.createLegacyProject = {
              mode: AppMode.codeToolbox,
              selectedItem: segments[0],
            };

            return {
              state: {
                mode: AppMode.codeToolbox,
                activeProject: this.state?.activeProject || null,
                selectedItem: segments[0],
              },
              sideEffects,
            };
          }
        }
      } else {
        const commandToken = hash.substring(1).toLowerCase();
        const commandMode = getModeFromString(commandToken);

        if (commandMode) {
          return {
            state: {
              mode: commandMode,
              activeProject: null,
            },
            sideEffects,
          };
        }
      }
    }

    return { state: undefined, sideEffects };
  }

  setHomeWithError(errorMessage: string) {
    // Track error for telemetry
    telemetryService.trackException({
      exception: new Error(errorMessage),
      properties: {
        [TelemetryProperties.ERROR_MESSAGE]: errorMessage,
        [TelemetryProperties.LOCATION]: "App.setHomeWithError",
        [TelemetryProperties.ACTION_SOURCE]: "navigation",
      },
      severityLevel: TelemetrySeverity.ERROR,
    });

    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.home,
      activeProject: null,
      errorMessage: errorMessage,
      initialProjectEditorMode: undefined,
    }));
  }

  componentDidMount() {
    if (!this._isMountedInternal) {
      if (this.props.fileContentRetriever) {
        this.props.fileContentRetriever(this._getFileContent);
      }

      if (this.props.saveAllRetriever) {
        this.props.saveAllRetriever(this._saveAll);
      }

      // Make _saveAll available to the global error overlay so the user can
      // persist active-project work when an uncaught error is surfaced.
      ErrorService.setSaveAllHandler(this._saveAll);

      ensureCreatorToolsReady()
        .then((creatorTools) => this.loadCreatorTools(creatorTools))
        .then(this.processInitialUrl)
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          Log.error("Failed to initialize CreatorTools in AppMain: " + message);
          this.setHomeWithError("Failed to initialize CreatorTools.");
        });

      // Subscribe to theme changes to re-render FluentUI components
      CreatorToolsHost.onThemeChanged.subscribe(this._handleThemeChanged);

      if (typeof window !== "undefined") {
        window.addEventListener("hashchange", this._handleHashChange, false);
        window.addEventListener("resize", this._incrementVisualSeed, false);
        window.addEventListener("beforeunload", this._handleBeforeUnload);
        window.setInterval(this._tick, LOADING_INTERVAL_MS);
      }
    }

    this._isMountedInternal = true;

    if (this._pendingState) {
      this.setState((prevState) => ({
        ...prevState,
        ...this._pendingState,
      }));
      this._pendingState = undefined;
    }
  }

  processInitialUrl() {
    // Use pending URL state from loadCreatorTools if available (the hash was already
    // consumed there), otherwise try parsing the URL fresh.
    const stateFromUrl = this._pendingUrlState || this._getStateFromUrlWithSideEffects();
    this._pendingUrlState = undefined;

    // Check if the pathname is valid SPA route. If not, show 404.
    let initialAppMode = AppMode.home;

    if (stateFromUrl) {
      initialAppMode = stateFromUrl.mode;
    } else if (CreatorToolsHost.initialMode) {
      const mode = getModeFromString(CreatorToolsHost.initialMode);

      if (mode) {
        initialAppMode = mode;
      }
    }

    let selectedItem: string | undefined = undefined;

    // Handle auto-login via tempPasscode in hash (from view/edit/serve commands)
    if (typeof window !== "undefined") {
      const hash = window.location.hash;
      if (hash.includes("tempPasscode=")) {
        const passcodeMatch = hash.match(/tempPasscode=([a-zA-Z0-9-]+)/);
        if (passcodeMatch && passcodeMatch[1]) {
          const tempPasscode = passcodeMatch[1];
          // Auto-authenticate and clear the passcode from the URL
          this._autoAuthenticateAndLoadContent(tempPasscode, initialAppMode);
          // Clear the hash to remove the passcode from URL
          window.history.replaceState(null, "", window.location.pathname + window.location.search);
          return; // The _autoAuthenticateAndLoadContent will set state
        }
      }
    }

    // Handle contentUrl loading (view mode without tempPasscode)
    if (CreatorToolsHost.contentUrl && initialAppMode === AppMode.project) {
      this._loadProjectFromContentUrl();
      return; // The _loadProjectFromContentUrl will set state
    }

    // VS Code webview route - must check BEFORE hasAppServiceOrSim because VS Code also sets window.api
    if (
      (CreatorToolsHost.hostType === HostType.vsCodeWebWeb || CreatorToolsHost.hostType === HostType.vsCodeMainWeb) &&
      CreatorToolsHost.projectPath &&
      (initialAppMode === AppMode.codeToolbox || initialAppMode === AppMode.codeStartPage)
    ) {
      this._loadLocalStorageProject();
    } else if (
      // electron open from path on the command line route
      AppServiceProxy.hasAppServiceOrSim &&
      CreatorToolsHost.hostType !== HostType.vsCodeWebWeb &&
      CreatorToolsHost.hostType !== HostType.vsCodeMainWeb &&
      CreatorToolsHost.projectPath
    ) {
      this._ensureProjectFromFolder(CreatorToolsHost.projectPath, CreatorToolsHost.focusPath);
    } else if (CreatorToolsHost.modeParameter && CreatorToolsHost.modeParameter.startsWith("project/")) {
      const segments = CreatorToolsHost.modeParameter.split("/");

      if (segments.length === 2) {
        this._handleNewProject({ name: "Project" }, NewProjectTemplateType.gameTest);

        selectedItem = segments[1];
      }
    } else if (
      CreatorToolsHost.initialMode &&
      (CreatorToolsHost.modeParameter || CreatorToolsHost.initialMode === "info") &&
      CreatorToolsHost.projectPath
    ) {
      this._loadLocalStorageProject();
    } else if (stateFromUrl?.activeProject && initialAppMode === AppMode.project) {
      // URL hash encoded a project name (e.g., #project/<name>/<path>) and we matched it.
      // Load the project asynchronously and return — _handleProjectSelected sets state.
      const projectToRestore = stateFromUrl.activeProject;
      const focusPath = stateFromUrl.initialFocusPath;

      this.setState((prevState) => ({
        ...prevState,
        mode: AppMode.loading,
        loadingMessage: "Opening " + StorageUtilities.getFriendlyDisplayName(projectToRestore.simplifiedName) + "...",
      }));

      projectToRestore
        .loadPreferencesAndFolder()
        .then(async () => {
          await projectToRestore.ensureInflated();

          this._updateWindowTitle(AppMode.project, projectToRestore);
          this.initProject(projectToRestore);
          // Don't call _setProjectHash here — the URL already contains the full
          // hash with the file path from the original page load.

          this.setState((prevState) => ({
            ...prevState,
            mode: AppMode.project,
            initialFocusPath: focusPath,
            activeProject: projectToRestore,
          }));
        })
        .catch((err) => {
          Log.debug("Failed to restore project from URL: " + (err instanceof Error ? err.message : String(err)));
          this.setState((prevState) => ({
            ...prevState,
            mode: AppMode.home,
            loadingMessage: undefined,
            activeProject: null,
          }));
        });
      return;
    }

    this.setState((prevState) => ({
      ...prevState,
      mode: initialAppMode,
      selectedItem: stateFromUrl?.selectedItem || selectedItem,
      activeProject: null,
      // For modelViewer mode - preserve geometry and texture URLs from query params
      geometryUrl: stateFromUrl?.geometryUrl,
      textureUrl: stateFromUrl?.textureUrl,
      skipVanillaResources: stateFromUrl?.skipVanillaResources,
      // For structureViewer mode - preserve structure URL
      structureUrl: stateFromUrl?.structureUrl,
      // For worldViewer mode - preserve world URL
      worldUrl: stateFromUrl?.worldUrl,
      worldViewMode: stateFromUrl?.worldViewMode,
      // Hide chrome for headless rendering
      hideChrome: stateFromUrl?.hideChrome,
      // Show editor tools
      showEditorTools: stateFromUrl?.showEditorTools,
      // Camera position for multi-angle rendering
      cameraX: stateFromUrl?.cameraX,
      cameraY: stateFromUrl?.cameraY,
      cameraZ: stateFromUrl?.cameraZ,
      // Vertical render floor for the Y-floor regression test hook
      minRenderY: stateFromUrl?.minRenderY,
    }));
  }

  /**
   * Auto-authenticate using a temporary passcode and then load content from contentUrl.
   * This is used by the CLI view command to auto-login the browser.
   * @param tempPasscode The temporary passcode to authenticate with
   * @param initialAppMode The app mode to use after authentication (defaults to project mode)
   */
  private async _autoAuthenticateAndLoadContent(tempPasscode: string, initialAppMode: AppMode = AppMode.project) {
    try {
      // Post to /api/auth to authenticate with the passcode
      const response = await fetch("/api/auth", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: `passcode=${encodeURIComponent(tempPasscode)}`,
      });

      if (!response.ok) {
        Log.error("Auto-authentication failed: " + response.status);
        this.setState((prevState) => ({
          ...prevState,
          mode: AppMode.home,
          errorMessage: "Authentication failed. Please try again.",
        }));
        return;
      }

      // Extract the auth token from the response
      // Format: token|iv|authTag (all 3 parts required for GCM decryption)
      const authResult = await response.json();
      const authToken =
        authResult.token && authResult.iv && authResult.authTag
          ? `${authResult.token}|${authResult.iv}|${authResult.authTag}`
          : undefined;

      if (!authToken) {
        Log.error("Auto-authentication failed: no token received");
        this.setState((prevState) => ({
          ...prevState,
          mode: AppMode.home,
          errorMessage: "Authentication failed: no token received.",
        }));
        return;
      }

      // Store the token and passcode in CreatorTools
      const ct = CreatorToolsHost.getCreatorTools();
      if (ct) {
        ct.remoteServerAuthToken = authToken;
        // Store passcode for RemoteMinecraft.initialize() to use
        ct.remoteServerPasscode = tempPasscode;
        // Also store permission level from auth result if available
        if (authResult.permissionLevel !== undefined) {
          ct.remoteServerAccessLevel = authResult.permissionLevel;
        }
      }

      // If we have a contentUrl and are in project mode, load the project
      if (CreatorToolsHost.contentUrl && initialAppMode === AppMode.project) {
        await this._loadProjectFromContentUrl(authToken);
      } else if (initialAppMode === AppMode.webServer && ct) {
        // For webserver mode, initialize RemoteMinecraft with the auth we already obtained
        ct.ensureRemoteMinecraft();
        if (ct.remoteMinecraft) {
          // We already have the token, just need to set up the connection
          await ct.remoteMinecraft.initialize();
        }
        this.setState((prevState) => ({
          ...prevState,
          mode: initialAppMode,
        }));
      } else {
        // For other modes, just set the mode
        this.setState((prevState) => ({
          ...prevState,
          mode: initialAppMode,
        }));
      }
    } catch (e: any) {
      Log.error("Auto-authentication error: " + e.toString());
      this.setState((prevState) => ({
        ...prevState,
        mode: AppMode.home,
        errorMessage: "Could not connect to server: " + e.toString(),
      }));
    }
  }

  /**
   * Load a project from the content URL (served by HttpServer's /api/content endpoint).
   * This creates an HttpStorage-backed project in read-only mode.
   * @param authToken Optional auth token to use for authenticated requests
   */
  private async _loadProjectFromContentUrl(authToken?: string) {
    const contentUrl = CreatorToolsHost.contentUrl;
    if (!contentUrl) {
      Log.error("No content URL specified for view mode");
      this.setState((prevState) => ({
        ...prevState,
        mode: AppMode.home,
        errorMessage: "No content URL specified.",
      }));
      return;
    }

    try {
      const ct = CreatorToolsHost.getCreatorTools();
      if (!ct || !ct.isLoaded) {
        Log.error("CreatorTools not loaded for view mode");
        this.setState((prevState) => ({
          ...prevState,
          mode: AppMode.home,
          errorMessage: "Application not ready.",
        }));
        return;
      }

      this.setState((prevState) => ({
        ...prevState,
        mode: AppMode.loading,
        loadingMessage: "Loading content...",
      }));

      // Create HttpStorage pointing to the content endpoint
      // Set auth token for Authorization header on authenticated /api/content requests
      const contentStorage = HttpStorage.get(contentUrl);
      if (authToken) {
        contentStorage.authToken = authToken;
      } else if (ct.remoteServerAuthToken) {
        contentStorage.authToken = ct.remoteServerAuthToken;
      }

      // In edit mode (not read-only), allow storage to perform write operations
      if (!CreatorToolsHost.readOnly) {
        contentStorage.readOnly = false;
      }

      // Store reference for cleanup
      this._contentStorage = contentStorage;

      // Connect to WebSocket notification server for real-time updates (including shutdown notifications)
      try {
        await contentStorage.connect();

        // Subscribe to shutdown notifications to inform user when server goes away
        contentStorage.onServerShutdown.subscribe(this._handleServerShutdown);
      } catch (e) {
        // WebSocket connection is optional - log but don't fail
        Log.debug("Could not connect to WebSocket notification server: " + e);
      }

      await contentStorage.rootFolder.load();

      // Create a new project with this storage
      const projectName = "Viewed Content";
      const newProject = new Project(ct, projectName, null);

      newProject.setProjectFolder(contentStorage.rootFolder);

      // Set read-only mode
      if (CreatorToolsHost.readOnly) {
        newProject.readOnlySafety = true;
      }

      await newProject.attemptToLoadPreferences();
      await newProject.inferProjectItemsFromFiles(true, this._doLog);

      this._doLog("Opening project in view mode...");

      // Set project and use read-only mode
      this._updateWindowTitle(AppMode.projectReadOnly, newProject);
      this.initProject(newProject);
      newProject.lastOpened = new Date();

      this.setState((prevState) => ({
        ...prevState,
        mode: CreatorToolsHost.readOnly ? AppMode.projectReadOnly : AppMode.project,
        activeProject: newProject,
      }));
    } catch (e: any) {
      Log.error("Error loading project from content URL: " + e.toString());
      this.setState((prevState) => ({
        ...prevState,
        mode: AppMode.home,
        errorMessage: "Could not load content: " + e.toString(),
      }));
    }
  }

  componentDidUpdate() {
    // The import dialog's files are copies held in memory; let them go once it closes.
    if (this.state.mode !== AppMode.importFiles && this.state.submittedFiles) {
      this.setState({ submittedFiles: undefined });
    }
  }

  componentWillUnmount() {
    if (typeof window !== "undefined") {
      window.removeEventListener("hashchange", this._handleHashChange, false);
      window.removeEventListener("resize", this._incrementVisualSeed, false);
      window.removeEventListener("beforeunload", this._handleBeforeUnload);
    }

    // Unsubscribe from theme changes
    CreatorToolsHost.onThemeChanged.unsubscribe(this._handleThemeChanged);

    // Release the save-all handler from the global error overlay.
    ErrorService.setSaveAllHandler(undefined);

    // Unsubscribe from content storage shutdown notifications
    if (this._contentStorage) {
      this._contentStorage.onServerShutdown.unsubscribe(this._handleServerShutdown);
      this._contentStorage.disconnect();
      this._contentStorage = undefined;
    }

    this._isMountedInternal = false;
  }

  /**
   * Handle theme changes from CreatorToolsHost.
   * Forces a re-render so the app gets the new theme.
   */
  private _handleThemeChanged() {
    // Force re-render to update app with new theme
    this.forceUpdate();
  }

  /**
   * Handle server shutdown notification from WebSocket.
   * Shows an error message to inform the user the server has disconnected.
   */
  private _handleServerShutdown = (_storage: HttpStorage, _data: { reason: string; graceful: boolean }) => {
    const message =
      "WARNING: The web server for this page has shutdown. This page will not continue to work, and any edits WILL NOT BE saved.";

    // Set error message to show banner in the UI
    this.setState((prevState) => ({
      ...prevState,
      errorMessage: message,
    }));
  };

  private async _doLog(message: string) {
    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.loading,
      loadingMessage: message,
    }));
  }

  private async _considerSubmittedFiles(path: string, files: File[]) {
    if (files.length < 1) {
      return;
    }

    const shouldIndividuallyIntegrateFiles = files.some((file) => !StorageUtilities.isContainerFile(file.name));
    const fileName = files[0].name ? StorageUtilities.getBaseFromName(files[0].name) : "File";

    if (this.state && this._isMountedInternal) {
      this._doLog("Loading " + fileName + "...");
    }

    // Callers don't await this, so failures are reported here rather than rejected.
    let picked: IPickedFileContent[];

    try {
      if (shouldIndividuallyIntegrateFiles) {
        // The import dialog reads these after the user reviews it, so give it copies in memory.
        const copies = await copyPickedFiles(files);

        this.setState((prevState) => ({
          ...prevState,
          mode: AppMode.importFiles,
          submittedFiles: copies,
        }));

        return;
      }

      picked = await readPickedFiles(files);
    } catch (e) {
      const readError = e instanceof PickedFileReadError ? e.readError : e;
      const failedFileName = e instanceof PickedFileReadError ? e.fileName : undefined;

      Log.error("Failed to read submitted files: " + (e instanceof Error ? e.message : String(e)));
      this.setHomeWithError(this._describeImportFileError(readError, failedFileName));
      return;
    }

    try {
      if (picked.length === 1 && (await this._restoreBackup(picked[0]))) {
        return;
      }

      await this._handleNewProject(
        {
          name: fileName,
        },
        NewProjectTemplateType.empty,
        path,
        picked,
        undefined,
        undefined
      );
    } catch (e) {
      Log.error("Failed to create project from submitted files: " + (e instanceof Error ? e.message : String(e)));

      if (e instanceof BackupRestoreError) {
        // Restoring again would add the projects already restored a second time, so don't suggest it.
        let message: string;

        if (e.failedCount === 0) {
          message =
            "Restored the " +
            e.projectCount +
            " projects in '" +
            files[0].name +
            "', but " +
            e.causeMessage +
            ", so they might not be listed after you reload.";
        } else {
          message =
            (e.restoredCount > 0
              ? "Restored " + e.restoredCount + " of the " + e.projectCount + " projects in '" + files[0].name + "'. "
              : "") +
            (e.failedCount === 1 ? "One project" : e.failedCount + " projects") +
            " couldn't be fully restored (" +
            e.causeMessage +
            "). Any part that was restored is in your project list, but may be incomplete.";
        }

        this.setHomeWithError(message);
        return;
      }

      this.setHomeWithError(
        this._describeImportFileError(e, files.length === 1 ? files[0].name : undefined, { fileWasRead: true })
      );
    }
  }

  /**
   * Restores a home page backup zip as one project per project in it (see ProjectBackup).
   * Opens the project when there's one, or shows the project list when there are more.
   * Returns false, having changed nothing, when the file isn't a backup.
   */
  private async _restoreBackup(picked: IPickedFileContent) {
    const ct = CreatorToolsHost.getCreatorTools();

    if (!ct || !ct.isLoaded) {
      return false;
    }

    const projects = await ProjectBackup.tryRestoreBackupZip(ct, picked.content, picked.file.name);

    if (!projects) {
      return false;
    }

    telemetryService.trackEvent({
      name: TelemetryEvents.PROJECT_IMPORTED,
      properties: {
        [TelemetryProperties.FILE_FORMAT]: "zip",
        [TelemetryProperties.OPEN_METHOD]: "restoreBackup",
        [TelemetryProperties.ACTION_SOURCE]: "newProjectWithFiles",
      },
    });

    if (projects.length === 1) {
      this._setProject(projects[0]);
      return true;
    }

    await ct.notifyStatusUpdate("Restored " + projects.length + " projects from '" + picked.file.name + "'.");

    if (this.state && this._isMountedInternal) {
      this.setState((prevState) => ({
        ...prevState,
        mode: AppMode.home,
        activeProject: null,
        errorMessage: undefined,
      }));
    }

    return true;
  }

  private async _handleNewProject(
    newProjectSeed: IProjectSeed,
    newProjectType: NewProjectTemplateType,
    additionalFilePath?: string,
    additionalFiles?: IPickedFileContent[],
    editorStartMode?: ProjectEditorMode,
    startInReadOnly?: boolean
  ) {
    const ct = CreatorToolsHost.getCreatorTools();
    if (!ct || !ct.isLoaded) {
      return;
    }

    let newProjectName = newProjectSeed.name;

    if (!newProjectName) {
      newProjectName = "New Project";
    }

    if (additionalFiles && additionalFilePath && this.state && this._isMountedInternal) {
      this._doLog(
        "Loading " + newProjectName + (additionalFilePath.length > 2 ? " from " + additionalFilePath : "") + "..."
      );
    }

    let newProject: Project | null = null;
    let focus = ProjectFocus.gameTests;

    if (newProjectType === NewProjectTemplateType.gameTest) {
      focus = ProjectFocus.gameTests;
    } else if (newProjectType === NewProjectTemplateType.empty) {
      focus = ProjectFocus.general;
    }

    if (newProjectSeed.path === undefined) {
      newProject = await ct.createNewProject(
        newProjectName,
        newProjectSeed.path,
        newProjectSeed.targetFolder,
        newProjectSeed.targetFolderTitle,
        focus,
        true,
        ProjectScriptLanguage.typeScript
      );
    } else {
      newProject = await ct.ensureProjectForLocalFolder(newProjectSeed.path, newProjectName, false);

      await newProject.ensureProjectFolder();

      newProject.focus = focus;

      await ProjectUtilities.ensureDefaultItems(newProject);
    }

    if (additionalFiles && additionalFilePath) {
      // Take each file off the list once it's added, so its bytes can be freed before the project saves.
      let additionalFile: IPickedFileContent | undefined;

      while ((additionalFile = additionalFiles.shift()) !== undefined) {
        if (StorageUtilities.isContainerFile(additionalFile.file.name)) {
          // For container files (zip, mcworld, mcaddon, etc.), extract contents to project root
          // Track container file opened
          const fileExtension = additionalFile.file.name.split(".").pop()?.toLowerCase() || "unknown";
          telemetryService.trackEvent({
            name: TelemetryEvents.PROJECT_IMPORTED,
            properties: {
              [TelemetryProperties.FILE_FORMAT]: fileExtension,
              [TelemetryProperties.OPEN_METHOD]: "templateWithFiles",
              [TelemetryProperties.ACTION_SOURCE]: "newProjectWithFiles",
            },
          });
          await ProjectEditorUtilities.extractZipContentsToProject(
            newProject,
            additionalFile.file,
            additionalFile.content
          );
        } else {
          await ProjectEditorUtilities.integrateBrowserFileDefaultAction(
            newProject,
            additionalFilePath,
            toInMemoryFile(additionalFile)
          );
        }
      }
    }

    await newProject.save(true);
    await ct.save();

    this._updateWindowTitle(AppMode.project, newProject);

    let nextMode = this.state.mode;

    if (nextMode === AppMode.home || nextMode === AppMode.loading) {
      if (startInReadOnly) {
        nextMode = AppMode.projectReadOnly;
      } else {
        nextMode = AppMode.project;
      }
    }

    this.initProject(newProject);

    if (this.state && this._isMountedInternal) {
      this.setState((prevState) => ({
        ...prevState,
        mode: nextMode,
        activeProject: newProject,
        initialProjectEditorMode: editorStartMode,
      }));
    }
  }

  private async _ensureProjectFromFolder(folderPath: string, focusPath?: string) {
    const ct = CreatorToolsHost.getCreatorTools();
    if (!ct || !ct.isLoaded) {
      return;
    }

    let folderPathCanon = StorageUtilities.ensureEndsWithDelimiter(StorageUtilities.canonicalizePath(folderPath));

    // this will have the effect of loading all existing projects' pref files, which might be a bit slow
    for (const project of ct.projects) {
      if (!project.isLoaded) {
        await project.loadPreferencesAndFolder();
      }

      if (
        project.localFolderPath &&
        StorageUtilities.ensureEndsWithDelimiter(StorageUtilities.canonicalizePath(project.localFolderPath)) ===
          folderPathCanon
      ) {
        await project.loadPreferencesAndFolder();
        await project.ensureInflated();

        this._setProject(project, focusPath);
        return;
      }
    }

    this._handleNewProjectFromFolder(folderPath, focusPath);
  }

  private async _handleNewProjectFromFolder(folderPath: string, focusPath?: string) {
    const ct = CreatorToolsHost.getCreatorTools();

    if (!ct || !ct.isLoaded) {
      return;
    }

    const folderName = StorageUtilities.getFriendlyDisplayName(StorageUtilities.getLeafName(folderPath) || folderPath);

    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.loading,
      loadingMessage: "Opening " + folderName + "...",
    }));

    try {
      const newProject = await ct.ensureProjectForLocalFolder(folderPath);
      newProject.save();
      ct.save();

      this._setProject(newProject, focusPath);
    } catch (e) {
      Log.debug("Failed to create project from folder: " + e);
    }
  }

  private _setProject(project: Project, focusPath?: string) {
    this._updateWindowTitle(AppMode.project, project);
    this.initProject(project);

    project.lastOpened = new Date();

    telemetryService.trackEvent({
      name: TelemetryEvents.PROJECT_LOADED,
      properties: {
        [TelemetryProperties.PROJECT_ITEM_COUNT]: project.items.length,
      },
    });

    this._setProjectHash(project);

    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.project,
      initialFocusPath: focusPath,
      activeProject: project,
    }));
  }

  private async _handleNewProjectFromFolderInstance(folder: IFolder, name?: string, isDocumentationProject?: boolean) {
    const ct = CreatorToolsHost.getCreatorTools();

    if (!ct || !ct.isLoaded) {
      return;
    }

    const displayName = StorageUtilities.getFriendlyDisplayName(name ? name : folder.name);

    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.loading,
      loadingMessage: "Opening " + displayName + "...",
    }));

    try {
      this._doLog("Loading project from '" + name + "' folder.");

      const newProject = new Project(ct, displayName, null);

      newProject.setProjectFolder(folder);
      newProject.projectFolderTitle = name;

      await newProject.attemptToLoadPreferences();

      if (isDocumentationProject) {
        await ProjectUtilities.prepareProjectForDocumentation(newProject);
      }

      await newProject.inferProjectItemsFromFiles(true, this._doLog);

      this._doLog("Opening project...");

      ct.save();

      this._setProject(newProject);
    } catch (e) {
      Log.debug("Failed to create project from folder instance: " + e);
    }
  }

  /**
   * Produce a user-facing explanation for a failure while reading an imported
   * File. The most common cause (especially on mobile, or when files come from
   * cloud providers / transient content URIs) is that the File's on-disk
   * snapshot changed or became unreadable between selection and read. That
   * surfaces as a DOMException from Blob.arrayBuffer()/text() — e.g. "An
   * operation that depends on state cached in an interface object was made but
   * the state had changed since it was read from disk." We translate it into
   * actionable guidance instead of letting it escape as an unhandled rejection.
   *
   * Pass `fileWasRead` once the file's bytes are in memory: a later failure, such as
   * a save error that also mentions "read from disk", isn't the picked file's fault.
   */
  private _describeImportFileError(e: unknown, fileName?: string, options?: { fileWasRead?: boolean }): string {
    const named = fileName ? "'" + fileName + "'" : "the selected file";
    const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
    const name = typeof (e as any)?.name === "string" ? (e as any).name : "";

    const isStaleOrUnreadableFile =
      !options?.fileWasRead &&
      (/read from disk|cached in an interface object|could not be read/i.test(raw) ||
        /NotReadableError|NotFoundError|InvalidStateError/.test(name));

    if (isStaleOrUnreadableFile) {
      return (
        "We couldn't read " +
        named +
        " — it may have changed, moved, or become unavailable since you selected it. Please try importing it again."
      );
    }

    return "We couldn't import " + named + (raw ? " (" + raw + ")" : "") + ". Please try again.";
  }

  private async _handleNewProjectFromImportFiles(
    files: { file: File; name: string; vanillaOverridePath?: string; suggestedFolder?: string }[],
    projectName?: string
  ) {
    const ct = CreatorToolsHost.getCreatorTools();
    if (!ct || !ct.isLoaded) {
      return;
    }

    const finalProjectName = projectName || "New Project";

    this._doLog("Creating new project '" + finalProjectName + "' from imported files...");

    // The File objects here are in-memory copies made when the files were submitted
    // (_considerSubmittedFiles), so reading them can't fail; creating or saving the
    // project still can. This handler is invoked fire-and-forget from
    // ImportFiles._handleCreate (the prop is typed `=> void`), so an unguarded
    // rejection would escape as an unhandledrejection and the import would fail
    // silently. Catch it, log it, and tell the user what happened.
    let currentFileName: string | undefined;

    try {
      const newProject = await ct.createNewProject(
        finalProjectName,
        undefined,
        undefined,
        undefined,
        ProjectFocus.general,
        true,
        ProjectScriptLanguage.typeScript
      );

      // Take each file off the list once it's added, so its in-memory copy can be freed.
      let fileInfo: (typeof files)[number] | undefined;

      while ((fileInfo = files.shift()) !== undefined) {
        currentFileName = fileInfo.file?.name;

        if (fileInfo.vanillaOverridePath) {
          // Handle vanilla override - use the vanilla override path as the integration path
          await ProjectEditorUtilities.integrateBrowserFileDefaultAction(
            newProject,
            fileInfo.vanillaOverridePath,
            fileInfo.file
          );
        } else if (StorageUtilities.isContainerFile(fileInfo.file.name)) {
          // For container files (zip, mcworld, mcaddon, etc.), extract contents to project root
          // Track container file opened
          const fileExtension = fileInfo.file.name.split(".").pop()?.toLowerCase() || "unknown";
          telemetryService.trackEvent({
            name: TelemetryEvents.PROJECT_IMPORTED,
            properties: {
              [TelemetryProperties.FILE_FORMAT]: fileExtension,
              [TelemetryProperties.OPEN_METHOD]: "filePicker",
              [TelemetryProperties.ACTION_SOURCE]: "importFiles",
            },
          });
          await ProjectEditorUtilities.extractZipContentsToProject(newProject, fileInfo.file);
        } else {
          // Default integration for non-container files
          await ProjectEditorUtilities.integrateBrowserFileDefaultAction(newProject, "", fileInfo.file);
        }
      }

      await newProject.save(true);
      await ct.save();

      this._updateWindowTitle(AppMode.project, newProject);

      this.initProject(newProject);

      if (this.state && this._isMountedInternal) {
        this.setState((prevState) => ({
          ...prevState,
          mode: AppMode.project,
          activeProject: newProject,
        }));
      }
    } catch (e) {
      Log.error("Failed to create project from imported files: " + (e instanceof Error ? e.message : String(e)));
      this.setHomeWithError(this._describeImportFileError(e, currentFileName, { fileWasRead: true }));
    }
  }

  private async _handleUpdateExistingProject(project: Project, files: { file: File; name: string }[]) {
    const ct = CreatorToolsHost.getCreatorTools();
    if (!ct || !ct.isLoaded) {
      return;
    }

    this._doLog("Updating project '" + project.name + "' with imported files...");

    // See _handleNewProjectFromImportFiles: the files are in-memory copies, but
    // updating or saving the project can still fail, and this handler is also
    // invoked fire-and-forget from ImportFiles._handleCreate. Guard so it can't
    // become an unhandledrejection and so the user gets a clear message on failure.
    let currentFileName: string | undefined;

    try {
      // Take each file off the list once it's used, so its in-memory copy can be freed.
      let fileInfo: (typeof files)[number] | undefined;

      while ((fileInfo = files.shift()) !== undefined) {
        currentFileName = fileInfo.file?.name ?? fileInfo.name;

        // Find matching item in project
        for (const item of project.items) {
          if (item.primaryFile && item.primaryFile.name.toLowerCase() === fileInfo.name.toLowerCase()) {
            // Update the file content
            const arrayBuffer = await fileInfo.file.arrayBuffer();
            const content = new Uint8Array(arrayBuffer);
            await item.primaryFile.setContent(content);
            await item.primaryFile.saveContent();
            break;
          }
        }
      }

      await project.save(true);
      await ct.save();

      this._doLog("Project updated successfully.");

      // If this project is currently active, refresh it
      if (this.state.activeProject === project) {
        this.forceUpdate();
      } else {
        // Switch to the updated project
        this._setProject(project);
      }
    } catch (e) {
      Log.error("Failed to update project from imported files: " + (e instanceof Error ? e.message : String(e)));
      this.setHomeWithError(this._describeImportFileError(e, currentFileName, { fileWasRead: true }));
    }
  }

  private async _newProjectFromGalleryId(galleryId: string, updateContent?: IFolder) {
    const ct = CreatorToolsHost.getCreatorTools();
    if (ct === undefined) {
      return;
    }

    const gp = await ct.getGalleryProjectById(galleryId);

    if (gp === undefined) {
      this.setHomeWithError("We could not find a starter/sample named '" + galleryId + "' that could be opened.");
      return;
    }

    this._newProjectFromGallery({ galleryProject: gp }, updateContent);
  }

  private async _ensureProjectFromGalleryId(galleryId: string, updateContent?: IFolder) {
    const ct = CreatorToolsHost.getCreatorTools();
    if (ct === undefined) {
      return;
    }

    const gp = await ct.getGalleryProjectById(galleryId);

    if (gp === undefined) {
      this.setHomeWithError("We could not find a starter/sample named '" + galleryId + "' that could be opened.");
      return;
    }

    this._ensureProjectFromGallery(gp, updateContent);
  }

  private async _ensureProjectFromGallery(project: IGalleryItem, updateContent?: IFolder) {
    this._ensureProjectFromGitHubTemplate(
      project.title,
      project.gitHubOwner,
      project.gitHubRepoName,
      false,
      project.gitHubBranch,
      project.gitHubFolder,
      project.fileList,
      project.id,
      project.sampleSet,
      project.type === GalleryItemType.codeSample ? project.id : undefined,
      updateContent
    );
  }

  private async _ensureProjectFromGitHubTemplate(
    title: string,
    gitHubOwner: string,
    gitHubRepoName: string,
    isReadOnly: boolean,
    gitHubBranch?: string,
    gitHubFolder?: string,
    fileList?: string[],
    projectId?: string,
    sampleSet?: string,
    sampleId?: string,
    updateContent?: IFolder,
    description?: string
  ) {
    const creatorTools = CreatorToolsHost.getCreatorTools();

    if (this.state === null || creatorTools === undefined || this._loadingMessage !== undefined) {
      return;
    }

    this._loadingMessage = "opening GitHub " + gitHubOwner + "/" + gitHubRepoName + "...";

    let newMode = AppMode.project;

    if (isReadOnly) {
      newMode = AppMode.projectReadOnly;
    }

    this._updateWindowTitle(AppMode.loading, null);

    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.loading,
      activeProject: null,
      loadingMessage: this._loadingMessage,
      additionalLoadingMessage: undefined,
    }));

    await creatorTools.load();

    const projects = creatorTools.projects;

    for (let i = 0; i < projects.length; i++) {
      const proj = projects[i];

      await proj.loadPreferencesAndFolder();

      if (
        proj.originalGitHubOwner === gitHubOwner &&
        proj.originalGitHubRepoName === gitHubRepoName &&
        proj.originalGitHubBranch === gitHubBranch &&
        proj.originalGitHubFolder === gitHubFolder &&
        (sampleId === undefined || proj.originalSampleId === sampleId) &&
        updateContent === undefined
      ) {
        await proj.ensureInflated();

        this._updateWindowTitle(newMode, proj);

        this.initProject(proj);

        this.setState((prevState) => ({
          ...prevState,
          mode: newMode,
          activeProject: proj,
        }));

        return;
      }
    }

    this._newProjectFromGitHubTemplate(
      title,
      gitHubOwner,
      gitHubRepoName,
      isReadOnly,
      gitHubBranch,
      gitHubFolder,
      fileList,
      projectId,
      sampleSet,
      sampleId,
      updateContent,
      {
        name: description,
      }
    );
  }

  private async _newProjectFromGallery(newProjectSeed: IProjectSeed, updateContent?: IFolder) {
    try {
      const galleryItem = newProjectSeed.galleryProject;

      if (!galleryItem) {
        Log.unexpectedUndefined("ANPFG");
        return;
      }

      await this._newProjectFromGitHubTemplate(
        galleryItem.title,
        galleryItem.gitHubOwner,
        galleryItem.gitHubRepoName,
        false,
        galleryItem.gitHubBranch,
        galleryItem.gitHubFolder,
        galleryItem.fileList,
        galleryItem.id,
        galleryItem.sampleSet,
        galleryItem.type === GalleryItemType.codeSample || galleryItem.type === GalleryItemType.editorCodeSample
          ? galleryItem.id
          : undefined,
        updateContent,
        newProjectSeed,
        galleryItem.type
      );
    } catch (e) {
      const errorMessage = "Could not create a new project. " + (e instanceof Error ? e.message : String(e));
      Log.error(errorMessage);
      this.setHomeWithError(errorMessage);
    }
  }

  private async _newProjectFromGitHubTemplate(
    title: string,
    gitHubOwner: string,
    gitHubRepoName: string,
    isReadOnly: boolean,
    gitHubBranch?: string,
    gitHubFolder?: string,
    fileList?: string[],
    galleryId?: string,
    sampleSet?: string,
    sampleId?: string,
    updateContent?: IFolder,
    projectSeed?: IProjectSeed,
    galleryType?: GalleryItemType
  ) {
    const creatorTools = CreatorToolsHost.getCreatorTools();

    if (this.state === null || creatorTools === undefined) {
      return;
    }

    let suggestedCreator = projectSeed?.creator;
    let suggestedName = projectSeed?.name;
    let suggestedShortName = projectSeed?.shortName;
    let description = projectSeed?.description;

    if (suggestedCreator === undefined) {
      suggestedCreator = creatorTools.creator;
    } else if (suggestedCreator !== DefaultCreatorName) {
      creatorTools.creator = suggestedCreator;
    }

    if (suggestedName === undefined) {
      suggestedName = title;
    }

    if (suggestedName && suggestedCreator && suggestedShortName === undefined) {
      suggestedShortName = ProjectUtilities.getSuggestedProjectShortName(suggestedCreator, suggestedName);
    }

    this._loadingMessage = "opening sample " + gitHubOwner + "/" + gitHubRepoName + "...";

    this._updateWindowTitle(AppMode.loading, null);

    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.loading,
      activeProject: null,
      loadingMessage: this._loadingMessage,
      additionalLoadingMessage: undefined,
    }));

    await creatorTools.load();

    const operId = await creatorTools.notifyOperationStarted("Creating new project from '" + title + "'");

    if (gitHubOwner !== undefined && gitHubRepoName !== undefined) {
      let gh = undefined;

      let repoUrl = undefined;

      if (
        galleryType === GalleryItemType.entityType ||
        galleryType === GalleryItemType.blockType ||
        galleryType === GalleryItemType.itemType
      ) {
        repoUrl = CreatorToolsHost.contentWebRoot + "res/samples/microsoft/samples/addon_starter/start/";
      } else {
        // Map GitHub repo names to shortened local folder names to keep paths
        // under filesystem length limits (see samples.resources.json replaceFirstFolderWith).
        const localFolder = GalleryReader.getLocalRepoFolder(gitHubRepoName ?? "", gitHubBranch);

        repoUrl =
          CreatorToolsHost.contentWebRoot + "res/samples/" + gitHubOwner + "/" + localFolder + "/" + gitHubFolder;
      }

      if (Database.local && (CreatorToolsHost.fullLocalStorage || !CreatorToolsHost.contentWebRoot)) {
        gh = Database.local.createStorage(repoUrl);

        if (!gh) {
          throw new Error("Could not load local storage: " + repoUrl);
        }
      } else {
        gh = HttpStorage.get(repoUrl);
      }

      let projName = suggestedName
        ? suggestedName
        : ProjectUtilities.getSuggestedProjectNameFromElements(galleryId, gitHubFolder, gitHubRepoName);

      const newProjectName = await creatorTools.getNewProjectName(projName);

      let focus = ProjectFocus.general;

      if (galleryType === GalleryItemType.editorProject) {
        focus = ProjectFocus.editorExtension;
      } else if (galleryType === GalleryItemType.codeSample || galleryType === GalleryItemType.editorCodeSample) {
        focus = ProjectFocus.focusedCodeSnippet;
      }

      const newProject = await creatorTools.createNewProject(
        newProjectName,
        projectSeed?.path,
        projectSeed?.targetFolder,
        projectSeed?.targetFolderTitle,
        focus,
        false
      );

      if (!gh.rootFolder.isLoaded) {
        await gh.rootFolder.load();
      }

      const rootFolder = await newProject.ensureProjectFolder();

      try {
        await StorageUtilities.syncFolderTo(
          gh.rootFolder,
          rootFolder,
          false,
          false,
          false,
          ProjectImportExclusions,
          undefined,
          this._gitHubAddingMessageUpdater
        );
      } catch (e: any) {
        const errorMessage = "Could not create a new project. " + e.toString();

        telemetryService.trackException({
          exception: e instanceof Error ? e : new Error(errorMessage),
          properties: {
            [TelemetryProperties.ERROR_MESSAGE]: errorMessage,
            [TelemetryProperties.LOCATION]: "App._handleNewProjectFromGitHub",
            [TelemetryProperties.ACTION_TYPE]: "projectCreation",
          },
          severityLevel: TelemetrySeverity.ERROR,
        });

        this.setState((prevState) => ({
          ...prevState,
          mode: AppMode.home,
          errorMessage: errorMessage,
        }));

        return;
      }

      newProject.originalGitHubOwner = gitHubOwner;
      newProject.originalFileList = fileList;
      newProject.originalGitHubRepoName = gitHubRepoName;
      newProject.originalGitHubBranch = gitHubBranch;
      newProject.originalGitHubFolder = gitHubFolder;
      newProject.originalGalleryId = galleryId;
      newProject.originalSampleId = sampleId;
      newProject.creator = suggestedCreator;
      newProject.shortName = suggestedShortName;
      newProject.track = projectSeed?.track;

      if (
        (galleryType === GalleryItemType.entityType ||
          galleryType === GalleryItemType.blockType ||
          galleryType === GalleryItemType.itemType) &&
        galleryId
      ) {
        const galleryProject = await creatorTools.getGalleryProjectById(galleryId);

        if (galleryProject) {
          if (galleryType === GalleryItemType.entityType) {
            await ProjectCreateManager.addEntityTypeFromGallery(newProject, galleryProject, suggestedName);
          } else if (galleryType === GalleryItemType.blockType) {
            await ProjectCreateManager.addBlockTypeFromGallery(newProject, galleryProject, suggestedName);
          } else if (galleryType === GalleryItemType.itemType) {
            await ProjectCreateManager.addItemTypeFromGallery(newProject, galleryProject, suggestedName);
          }
        }
      }

      if (sampleSet !== undefined && sampleId !== undefined) {
        const snippet = await Database.getSnippet(sampleSet, sampleId);

        Log.assertDefined(snippet, "Snippet " + sampleId + " could not be found.");

        if (snippet) {
          await ProjectUtilities.injectSnippet(newProject, snippet, galleryType === GalleryItemType.editorCodeSample);
        }
      }

      if (updateContent !== undefined && newProject.projectFolder !== null) {
        try {
          await StorageUtilities.syncFolderTo(
            updateContent,
            newProject.projectFolder,
            false,
            false,
            false,
            ["package.json", "package.lock.json", "gulpfile.js", "just.config.ts"],
            ["*.ts", "*.js", "*.json"],
            undefined,
            false,
            true
          );
        } catch (e) {
          this.setHomeWithError(
            "Could not process updated content from URL. Check to make sure your shared URL is valid. (" + e + ")"
          );
          return;
        }
      }

      description = description ? description : title;

      try {
        await ProjectUtilities.processNewProject(
          newProject,
          suggestedName,
          description,
          suggestedShortName,
          GeneratedWithTools.web
        );

        if (projectSeed?.postCreateAction) {
          newProject.pendingPostCreateAction = projectSeed.postCreateAction;
        }

        if (projectSeed?.contentDefinition) {
          newProject.pendingContentDefinition = projectSeed.contentDefinition;
        }

        await creatorTools.save();
      } catch (e: any) {
        const errorMessage = "Could not save the new project. " + (e?.message ?? e?.toString());

        telemetryService.trackException({
          exception: e instanceof Error ? e : new Error(errorMessage),
          properties: {
            [TelemetryProperties.ERROR_MESSAGE]: errorMessage,
            [TelemetryProperties.LOCATION]: "App._newProjectFromGitHubTemplate.save",
            [TelemetryProperties.ACTION_TYPE]: "projectCreation",
          },
          severityLevel: TelemetrySeverity.ERROR,
        });

        this.setHomeWithError(errorMessage);
        return;
      }

      this._setProject(newProject);
    }

    await creatorTools.notifyOperationEnded(operId, "New project '" + title + "' created.  Have fun!");
  }

  private async _handlePersistenceUpgraded() {
    this.setState((prevState) => ({
      ...prevState,
      isPersisted: true,
    }));
  }

  private async _gitHubAddingMessageUpdater(additionalMessage: string) {
    this.setState((prevState) => ({
      ...prevState,
      loadingMessage: prevState.loadingMessage || "Loading.",
      additionalLoadingMessage: additionalMessage,
    }));
  }

  private async _newProjectFromMinecraftFolder(folderType: LocalFolderType, folder: IFolder) {
    const ct = CreatorToolsHost.getCreatorTools();

    if (!ct || !ct.isLoaded) {
      return;
    }

    let proposedProjectName = StorageUtilities.getBaseFromName(folder.fullPath);
    const mcw = await MCWorld.ensureMCWorldOnFolder(folder);

    if (mcw && mcw.name) {
      proposedProjectName = mcw.name;
    }

    const newProject = await ct.ensureProjectForLocalFolder(folder.fullPath, proposedProjectName);

    newProject.save();
    ct.save();

    this._updateWindowTitle(AppMode.project, newProject);
    this.initProject(newProject);

    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.project,
      activeProject: newProject,
    }));
  }

  private async _ensureProjectFromMinecraftFolder(folderType: LocalFolderType, folder: IFolder, isReadOnly: boolean) {
    const creatorTools = CreatorToolsHost.getCreatorTools();

    if (this.state === null || creatorTools === undefined) {
      return;
    }

    this._loadingMessage = "opening folder " + StorageUtilities.getFriendlyDisplayName(folder.fullPath) + "...";

    let newMode = AppMode.project;

    if (isReadOnly) {
      newMode = AppMode.projectReadOnly;
    }

    this._updateWindowTitle(AppMode.loading, null);

    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.loading,
      activeProject: null,
      loadingMessage: this._loadingMessage,
    }));

    await creatorTools.load();

    const projects = creatorTools.projects;
    const canonPath = StorageUtilities.canonicalizePath(folder.fullPath);

    for (let i = 0; i < projects.length; i++) {
      const proj = projects[i];

      await proj.loadPreferencesAndFolder();

      if (proj.originalFullPath === canonPath) {
        await proj.ensureInflated();

        this._updateWindowTitle(newMode, proj);
        this.initProject(proj);

        this.setState((prevState) => ({
          ...prevState,
          mode: newMode,
          activeProject: proj,
        }));

        return;
      }
    }

    const folderName = StorageUtilities.getLeafName(canonPath);

    const operId = await creatorTools.notifyOperationStarted("Creating new project from '" + canonPath + "'");

    if (folderName !== undefined) {
      let projName = "my-" + folderName;

      const newProjectName = await creatorTools.getNewProjectName(projName);

      let newFocus = ProjectFocus.focusedCodeSnippet;

      if (folderType === LocalFolderType.world) {
        newFocus = ProjectFocus.world;
      }

      projName = projName.replace(/_/gi, "");
      projName = projName.replace(/\//gi, "");
      projName = projName.replace(/\\/gi, "");
      projName = projName.replace(/ /gi, "");

      const newProject = await creatorTools.createNewProject(
        newProjectName,
        folder.fullPath,
        undefined,
        undefined,
        newFocus,
        false
      );

      await newProject.ensureProjectFolder();

      await newProject.inferProjectItemsFromFiles();

      newProject.save();

      creatorTools.save();

      this._setProject(newProject);
    }

    await creatorTools.notifyOperationEnded(operId, "New project '" + folderName + "' created. Have fun!");
  }

  private initProject(newProject: Project) {
    newProject.onItemChanged.subscribe(this._handleItemChanged);
    newProject.onSaved.subscribe(this._handleSaved);
  }

  private _updateWindowTitle(newMode: AppMode, activeProject: Project | null) {
    let title = "Minecraft Creator Tools";

    switch (newMode) {
      case AppMode.exporterTool:
        title = "Export - " + title;
        break;

      case AppMode.project:
      case AppMode.projectReadOnly:
        if (activeProject !== null) {
          const projName = activeProject.loc.getTokenValueOrDefault(activeProject.simplifiedName);
          title = projName + " - " + title;
        }
        break;

      case AppMode.loading:
        title = "Loading - " + title;
        break;
    }

    if (activeProject && activeProject.hasUnsavedChanges()) {
      title = "* " + title;
    }

    window.document.title = title;
  }

  private _handleProjectGalleryCommand(command: GalleryProjectCommand, projectSeed: IProjectSeed) {
    switch (command) {
      case GalleryProjectCommand.newProject:
      case GalleryProjectCommand.projectSelect:
        this._newProjectFromGallery(projectSeed);
        break;
      case GalleryProjectCommand.ensureProject:
        if (projectSeed.galleryProject) {
          this._ensureProjectFromGallery(projectSeed.galleryProject);
        }
        break;
    }
  }

  private _tick() {
    // work around for pop up menus in small window-height cases

    const cbElt = window.document.getElementById("cookie-banner");

    if (cbElt?.hasChildNodes()) {
      if (this.state && !this.state.hasBanner) {
        this.setState({
          mode: this.state.mode,
          isPersisted: this.state.isPersisted,
          loadingMessage: this.state.loadingMessage,
          initialFocusPath: this.state.initialFocusPath,
          additionalLoadingMessage: this.state.additionalLoadingMessage,
          activeProject: this.state.activeProject,
          hasBanner: true,
          selectedItem: this.state.selectedItem,
          initialProjectEditorMode: this.state.initialProjectEditorMode,
          visualSeed: this.state.visualSeed,
        });
      }
    } else if (this.state && this.state.hasBanner) {
      this.setState({
        mode: this.state.mode,
        isPersisted: this.state.isPersisted,
        loadingMessage: this.state.loadingMessage,
        initialFocusPath: this.state.initialFocusPath,
        additionalLoadingMessage: this.state.additionalLoadingMessage,
        activeProject: this.state.activeProject,
        hasBanner: false,
        selectedItem: this.state.selectedItem,
        initialProjectEditorMode: this.state.initialProjectEditorMode,
        visualSeed: this.state.visualSeed,
      });
    }

    const elts = window.document.getElementsByClassName("ui-toolbar__menu");

    if (elts && elts.length > 0) {
      for (let i = 0; i < elts.length; i++) {
        const elt = elts[i];
        if ((elt as HTMLElement).style && (elt as HTMLElement).style.transform) {
          const transform = (elt as HTMLElement).style.transform;

          let firstComma = transform.indexOf(", ");

          if (firstComma > 0 && firstComma < transform.length - 2 && transform[firstComma + 2] === "-") {
            let secondComma = transform.indexOf(", ", firstComma + 2);

            if (secondComma > 0) {
              (elt as HTMLElement).style.transform =
                transform.substring(0, firstComma + 2) +
                TOOLBAR_MENU_TRANSFORM_OFFSET +
                transform.substring(secondComma);
            }
          }
        }
      }
    }
  }

  private _handleLocalGalleryCommand(command: LocalGalleryCommand, folderType: LocalFolderType, folder: IFolder) {
    switch (command) {
      case LocalGalleryCommand.ensureAndOpenProjectFromFolder:
        this._newProjectFromMinecraftFolder(folderType, folder);
        break;
    }
  }

  private async _handleProjectSelected(project: Project) {
    this.setState((prevState) => ({
      ...prevState,
      mode: AppMode.loading,
      loadingMessage: "Opening " + StorageUtilities.getFriendlyDisplayName(project.simplifiedName) + "...",
    }));

    await project.loadPreferencesAndFolder();
    await project.ensureInflated();

    this._updateWindowTitle(AppMode.project, project);

    this.initProject(project);

    this._setProjectHash(project);

    this.setState({
      mode: AppMode.project,
      isPersisted: this.state.isPersisted,
      hasBanner: this.state.hasBanner,
      initialFocusPath: this.state.initialFocusPath,
      visualSeed: this.state.visualSeed,
      activeProject: project,
    });
  }

  private _handleModeChangeRequested = (newMode: AppMode, errorMessage?: string) => {
    this._updateWindowTitle(newMode, this.state.activeProject);

    // Clear the project hash when navigating away from a project view
    if (newMode !== AppMode.project && newMode !== AppMode.projectReadOnly) {
      this._clearProjectHash();
    }

    this.setState({
      mode: newMode,
      errorMessage: errorMessage,
      initialFocusPath: this.state.initialFocusPath,
      hasBanner: this.state.hasBanner,
      visualSeed: this.state.visualSeed,
      isPersisted: this.state.isPersisted,
    });
  };

  getTheme() {
    return CreatorToolsHost.theme === CreatorToolsThemeStyle.dark ? this.props.darkTheme : this.props.lightTheme;
  }

  /**
   * Skip-to-main-content link (WCAG 2.4.1 — Bypass Blocks).
   *
   * This is the first focusable element in the App's render output. It is
   * visually hidden until focused, then slides into the top-left corner with
   * high-contrast styling. Because several modes (Home, ProjectEditor, etc.)
   * use early-return render paths that bypass the `#top-level` wrapper, we
   * render this link as a fragment-level sibling so it is present regardless
   * of which interior is shown.
   *
   * The link targets `#main-content`. Each interior is responsible for either
   * (a) being wrapped by the `app-editor` div (which carries `id="main-content"`),
   * or (b) containing its own `<main>` landmark — either path satisfies WCAG 2.4.1.
   */
  private renderSkipLink() {
    return (
      <a key="app-skipLink" className="app-skipLink" href="#main-content">
        <FormattedMessage id="app.skip_to_main_content" />
      </a>
    );
  }

  render() {
    let interior = <></>;

    let isReadOnly = false;

    if (this.state.mode === AppMode.projectReadOnly) {
      isReadOnly = true;
    }

    // View mode is when the app was launched via `mct view` command
    // which sets contentUrl and readOnly mode
    const isViewMode = !!(CreatorToolsHost.contentUrl && CreatorToolsHost.readOnly);

    // hasContentSession is true when we have a local content URL (view OR edit mode)
    // This determines whether to show the Close button
    const hasContentSession = !!CreatorToolsHost.contentUrl;

    let top = <></>;
    let borderStr = "";
    let height = "100vh";
    let heightOffset = 0;

    // Only show Electron titlebar when we're in the Electron app, NOT in VSCode webviews
    const isVsCodeWebview =
      CreatorToolsHost.hostType === HostType.vsCodeMainWeb || CreatorToolsHost.hostType === HostType.vsCodeWebWeb;

    if (AppServiceProxy.hasAppServiceOrSim && !isVsCodeWebview) {
      top = <ElectronTitleBar mode={this.state.mode} key="app-letl" />;
      borderStr = "solid 1px black";

      height = `calc(100vh - ${ELECTRON_TITLEBAR_HEIGHT}px)`;
      heightOffset = ELECTRON_TITLEBAR_HEIGHT;
    } else if (this.state.hasBanner) {
      let bannerHeight = DEFAULT_BANNER_HEIGHT;
      const elt = window.document.getElementById("cookie-banner");
      if (elt && elt.offsetHeight > MIN_BANNER_OFFSET_HEIGHT) {
        bannerHeight = elt.offsetHeight + BANNER_EXTRA_HEIGHT;
      }

      height = `calc(100vh - ${bannerHeight}px)`;
      heightOffset = bannerHeight;
    }

    const ct = CreatorToolsHost.getCreatorTools();

    if (ct === undefined || !ct.isLoaded) {
      interior = (
        <div className="app-loadingArea" key="app-la">
          <div className="app-loading" aria-live="polite">
            Loading...
          </div>
        </div>
      );
    } else if (this.state.mode === AppMode.sessionEnded) {
      // View / Edit session has ended (server shut down via Close button).
      // Use isViewMode (still true at this point because CreatorToolsHost.readOnly /
      // contentUrl reflect the original launch parameters) to differentiate the
      // copy: a `mct view` session says "View", a `mct edit` session says "Edit".
      // Both render with full Minecraft branding so the screen doesn't look like
      // a generic browser error page.
      const isDarkTheme = CreatorToolsHost.theme === CreatorToolsThemeStyle.dark;
      const sessionLabel = isViewMode ? "View" : "Edit";
      const sessionMessage = isViewMode
        ? "The content viewer has been closed. Your project files are unchanged on disk."
        : "The content editor has been closed. Any unsaved changes are still on disk; reopen with mct edit when you're ready.";

      interior = (
        <div
          className="app-sessionEnded"
          key="app-session-ended"
          style={{
            background: isDarkTheme ? "#262423" : "#ede5e2",
            color: isDarkTheme ? "#ede5e2" : "#262423",
          }}
        >
          <div className="app-sessionEnded-card" role="status" aria-live="polite">
            <h1 className="app-sessionEnded-title">{sessionLabel} session ended</h1>
            <p className="app-sessionEnded-message">{sessionMessage}</p>
            <button
              type="button"
              className="app-sessionEnded-button"
              onClick={() => {
                try {
                  window.close();
                } catch {
                  // window.close may be blocked if the page wasn't opened by a script
                }
              }}
            >
              Close this tab
            </button>
          </div>
        </div>
      );
    } else if (this.state.mode === AppMode.loading) {
      let message = "loading...";

      let additionalLoadingMessage = "";

      if (this.state.loadingMessage !== undefined) {
        message = this.state.loadingMessage;
      }

      if (this.state.additionalLoadingMessage !== undefined) {
        additionalLoadingMessage = this.state.additionalLoadingMessage;
      }

      interior = (
        <div className="app-loadingArea" key="app-la">
          <div className="app-loading" aria-live="polite">
            {message}
          </div>
          <div className="app-subloading" aria-live="polite">
            {additionalLoadingMessage}
          </div>
        </div>
      );
    } else if (this.state.mode === AppMode.exporterTool) {
      interior = (
        <ExporterTool
          creatorTools={ct}
          key="app-et"
          onModeChangeRequested={this._handleModeChangeRequested}
          onProjectSelected={this._handleProjectSelected}
        />
      );
    } else if (this.state.mode === AppMode.codeToolbox) {
      interior = (
        <CodeToolbox
          theme={this.getTheme()}
          creatorTools={ct}
          key="app-cot"
          project={this.state.activeProject}
          onModeChangeRequested={this._handleModeChangeRequested}
          onProjectSelected={this._handleProjectSelected}
        />
      );
    } else if (this.state.mode === AppMode.importFromUrl) {
      interior = (
        <ImportFromUrl
          theme={this.getTheme()}
          creatorTools={ct}
          key="app-cot"
          project={this.state.activeProject}
          onModeChangeRequested={this._handleModeChangeRequested}
          onNewProjectFromGallerySelected={this._newProjectFromGalleryId}
        />
      );
    } else if (this.state.mode === AppMode.importFiles) {
      interior = (
        <ImportFiles
          theme={this.getTheme()}
          creatorTools={ct}
          files={this.state.submittedFiles}
          key="app-cot"
          onModeChangeRequested={this._handleModeChangeRequested}
          onNewProjectFromGallerySelected={this._newProjectFromGalleryId}
          onNewProjectFromFilesSelected={this._handleNewProjectFromImportFiles}
          onUpdateExistingProject={this._handleUpdateExistingProject}
        />
      );
    } else if (this.state.mode === AppMode.codeStartPage) {
      interior = (
        <CodeStartPage
          theme={this.getTheme()}
          creatorTools={ct}
          forceNewProject={false}
          key="app-cosp"
          project={this.state.activeProject}
          onModeChangeRequested={this._handleModeChangeRequested}
          onProjectSelected={this._handleProjectSelected}
        />
      );
    } else if (this.state.mode === AppMode.codeStartPageForceNewProject) {
      interior = (
        <CodeStartPage
          theme={this.getTheme()}
          creatorTools={ct}
          forceNewProject={true}
          key="app-cospa"
          project={this.state.activeProject}
          onModeChangeRequested={this._handleModeChangeRequested}
          onProjectSelected={this._handleProjectSelected}
        />
      );
    } else if (this.state.mode === AppMode.codeLandingForceNewProject) {
      interior = (
        <CodeToolboxNoProjectLanding
          theme={this.getTheme()}
          creatorTools={ct}
          forceNewProject={true}
          key="app-cotl"
          project={this.state.activeProject}
          onModeChangeRequested={this._handleModeChangeRequested}
        />
      );
    } else if (this.state.mode === AppMode.remoteServerManager) {
      interior = (
        <RemoteServerManager
          creatorTools={ct}
          key="app-rsm"
          onModeChangeRequested={this._handleModeChangeRequested}
          onProjectSelected={this._handleProjectSelected}
        />
      );
    } else if (this.state.mode === AppMode.webServer) {
      interior = (
        <WebServer
          theme={this.getTheme()}
          creatorTools={ct}
          heightOffset={heightOffset}
          key="app-webserver"
          hideTitlebar={false}
          onModeChangeRequested={this._handleModeChangeRequested}
          onProjectSelected={this._handleProjectSelected}
        />
      );
    } else if (this.state.mode === AppMode.blockViewer) {
      interior = <LazyBlockViewer heightOffset={heightOffset} key="app-blockviewer" />;
    } else if (this.state.mode === AppMode.mobViewer) {
      interior = <LazyMobViewer heightOffset={heightOffset} key="app-mobviewer" />;
    } else if (this.state.mode === AppMode.itemViewer) {
      interior = <LazyItemViewer heightOffset={heightOffset} key="app-itemviewer" />;
    } else if (this.state.mode === AppMode.modelViewer) {
      // Standalone model viewer - can load from:
      // - geometryUrl/textureUrl (direct URLs)
      // - selectedItem as entityTypeId (vanilla entity)
      // - cameraX/cameraY/cameraZ for camera positioning
      interior = (
        <LazyModelViewer
          heightOffset={heightOffset}
          key="app-modelviewer"
          readOnly={true}
          geometryUrl={this.state.geometryUrl}
          textureUrl={this.state.textureUrl}
          entityTypeId={this.state.selectedItem}
          skipVanillaResources={this.state.skipVanillaResources}
          cameraX={this.state.cameraX}
          cameraY={this.state.cameraY}
          cameraZ={this.state.cameraZ}
        />
      );
    } else if (this.state.mode === AppMode.structureViewer) {
      // Standalone structure viewer - loads MCStructure from URL
      // Include camera params in key to force remount when camera changes (for multi-angle rendering)
      const structureViewerKey = `app-structureviewer-${this.state.cameraX ?? 0}-${this.state.cameraY ?? 0}-${
        this.state.cameraZ ?? 0
      }`;
      interior = (
        <LazyStructureViewer
          heightOffset={heightOffset}
          key={structureViewerKey}
          structureUrl={this.state.structureUrl}
          skipVanillaResources={this.state.skipVanillaResources}
          hideChrome={this.state.hideChrome}
          showEditorTools={this.state.showEditorTools}
          cameraX={this.state.cameraX}
          cameraY={this.state.cameraY}
          cameraZ={this.state.cameraZ}
        />
      );
    } else if ((this.state.mode as number) === AppMode.worldViewer) {
      if (this.state.worldViewMode !== undefined) {
        // Standalone full world display - loads .mcworld from URL and mounts the
        // WorldDisplay (2D map, 3D, and side-by-side layouts) per the `view` param.
        interior = (
          <LazyStandaloneWorldDisplay
            heightOffset={heightOffset}
            key={`app-worlddisplay-${this.state.worldViewMode}`}
            worldUrl={this.state.worldUrl}
            initialDisplayMode={this.state.worldViewMode}
            hideChrome={this.state.hideChrome}
            cameraX={this.state.cameraX}
            cameraY={this.state.cameraY}
            cameraZ={this.state.cameraZ}
          />
        );
      } else {
        // Standalone 3D world viewer - loads .mcworld from URL
        interior = (
          <LazyWorldViewer
            heightOffset={heightOffset}
            key="app-worldviewer"
            worldUrl={this.state.worldUrl}
            hideChrome={this.state.hideChrome}
            cameraX={this.state.cameraX}
            cameraY={this.state.cameraY}
            cameraZ={this.state.cameraZ}
            minRenderY={this.state.minRenderY}
          />
        );
      }
    } else if (this.state.mode === AppMode.home) {
      interior = (
        <Home
          theme={this.getTheme()}
          creatorTools={ct}
          isPersisted={this.state.isPersisted}
          heightOffset={heightOffset}
          errorMessage={this.state.errorMessage}
          onLog={this._doLog}
          visualSeed={this.state.visualSeed}
          key="app-h"
          onSetProject={this._setProject}
          onGalleryItemCommand={this._handleProjectGalleryCommand}
          onLocalGalleryItemCommand={this._handleLocalGalleryCommand}
          onModeChangeRequested={this._handleModeChangeRequested}
          onFilesSubmitted={this._considerSubmittedFiles}
          onProgressLog={this._doLog}
          onNewProjectFromFolderSelected={this._handleNewProjectFromFolder}
          onNewProjectFromFolderInstanceSelected={this._handleNewProjectFromFolderInstance}
          onProjectSelected={this._handleProjectSelected}
        />
      );
      return (
        <>
          {this.renderSkipLink()}
          {interior}
        </>
      );
    } else if (this.state.activeProject !== null && CreatorToolsHost.initialMode === "projectitem") {
      interior = (
        <ProjectEditor
          creatorTools={ct}
          theme={this.getTheme()}
          hideMainToolbar={true}
          key="app-pe"
          heightOffset={heightOffset}
          statusAreaMode={ProjectStatusAreaMode.hidden}
          isPersisted={this.state.isPersisted}
          onPersistenceUpgraded={this._handlePersistenceUpgraded}
          project={this.state.activeProject}
          selectedItem={this.state.selectedItem}
          viewMode={CreatorToolsEditorViewMode.mainFocus}
          mode={this.state.initialProjectEditorMode ? this.state.initialProjectEditorMode : undefined}
          readOnly={isReadOnly}
          isViewMode={isViewMode}
          hasContentSession={hasContentSession}
          onModeChangeRequested={this._handleModeChangeRequested}
        />
      );
    } else if (this.state.activeProject !== null && CreatorToolsHost.initialMode === "info") {
      interior = (
        <ProjectEditor
          creatorTools={ct}
          theme={this.getTheme()}
          hideMainToolbar={true}
          key="app-pea"
          heightOffset={heightOffset}
          isPersisted={this.state.isPersisted}
          onPersistenceUpgraded={this._handlePersistenceUpgraded}
          statusAreaMode={ProjectStatusAreaMode.hidden}
          project={this.state.activeProject}
          mode={ProjectEditorMode.inspector}
          viewMode={CreatorToolsEditorViewMode.mainFocus}
          readOnly={isReadOnly}
          isViewMode={isViewMode}
          hasContentSession={hasContentSession}
          onModeChangeRequested={this._handleModeChangeRequested}
        />
      );
    } else if (this.state.activeProject !== null) {
      if (this.state.activeProject.errorState === ProjectErrorState.projectFolderOrFileDoesNotExist) {
        let error = "Could not find project data folder: ";

        if (this.state.activeProject.localFolderPath) {
          error += this.state.activeProject.localFolderPath;
        }

        error += ". It may not be available on this device?";

        interior = (
          <Home
            theme={this.getTheme()}
            creatorTools={ct}
            heightOffset={heightOffset}
            errorMessage={error}
            onLog={this._doLog}
            key="app-hoa"
            onSetProject={this._setProject}
            onGalleryItemCommand={this._handleProjectGalleryCommand}
            onLocalGalleryItemCommand={this._handleLocalGalleryCommand}
            onModeChangeRequested={this._handleModeChangeRequested}
            onFilesSubmitted={this._considerSubmittedFiles}
            onNewProjectFromFolderSelected={this._handleNewProjectFromFolder}
            onProjectSelected={this._handleProjectSelected}
          />
        );
        return (
          <>
            {this.renderSkipLink()}
            {interior}
          </>
        );
      } else if (this.state.activeProject.originalSampleId) {
        // show main view (no sidebar) if it's a code sample.
        interior = (
          <ProjectEditor
            creatorTools={ct}
            key="app-pec"
            theme={this.getTheme()}
            heightOffset={heightOffset}
            viewMode={CreatorToolsEditorViewMode.mainFocus}
            project={this.state.activeProject}
            isPersisted={this.state.isPersisted}
            onPersistenceUpgraded={this._handlePersistenceUpgraded}
            mode={this.state.initialProjectEditorMode ? this.state.initialProjectEditorMode : undefined}
            selectedItem={this.state.selectedItem}
            readOnly={isReadOnly}
            isViewMode={isViewMode}
            hasContentSession={hasContentSession}
            onModeChangeRequested={this._handleModeChangeRequested}
          />
        );
      } else {
        interior = (
          <ProjectEditor
            creatorTools={ct}
            theme={this.getTheme()}
            key="app-pef"
            heightOffset={heightOffset}
            project={this.state.activeProject}
            initialFocusPath={CreatorToolsHost.focusPath}
            isPersisted={this.state.isPersisted}
            onPersistenceUpgraded={this._handlePersistenceUpgraded}
            mode={this.state.initialProjectEditorMode ? this.state.initialProjectEditorMode : undefined}
            selectedItem={this.state.selectedItem}
            readOnly={isReadOnly}
            isViewMode={isViewMode}
            hasContentSession={hasContentSession}
            onModeChangeRequested={this._handleModeChangeRequested}
          />
        );
      }
    }

    const colors = getThemeColors();

    return (
      <>
        {this.renderSkipLink()}
        <div
          id="top-level"
          style={{
            backgroundColor: colors.background1,
            color: colors.foreground1,
          }}
        >
          {top}
          <div
            id="main-content"
            className="app-editor"
            style={{
              minHeight: height,
              maxHeight: height,
              borderLeft: borderStr,
              borderRight: borderStr,
              borderBottom: borderStr,
              boxSizing: "border-box",
            }}
          >
            {interior}
          </div>
        </div>
      </>
    );
  }
}
