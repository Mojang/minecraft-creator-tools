import { Command as Commander } from "commander";
import { ICommand, ICommandMetadata, CommandBase } from "../../core/ICommand";
import { ICommandContext, ErrorCodes } from "../../core/ICommandContext";
import { TaskType } from "../../ClUtils";
import ServerManager, { ServerManagerFeatures } from "../../../local/ServerManager";
import HttpServer, { HttpServerListenError } from "../../../local/HttpServer";
import LocalUtilities from "../../../local/LocalUtilities";
import Log from "../../../core/Log";
import * as fs from "fs";
import * as path from "path";
import * as childProcess from "child_process";
import { applyPasscodeOptions, describePasscode, isInteractiveTerminal } from "../server/ServerPasscodes";

/**
 * Start a local web server to view Minecraft content in read-only project editor mode.
 * Opens a browser to the served content with auto-login via a temporary passcode.
 *
 * Usage: mct view -i <contentPath>
 */
export class ViewCommand extends CommandBase implements ICommand {
  public readonly metadata: ICommandMetadata = {
    name: "view",
    description: "View Minecraft content in the browser (read-only)",
    taskType: TaskType.view,
    aliases: [],
    requiresProjects: false,
    isWriteCommand: false,
    isEditInPlace: false,
    isLongRunning: true,
    category: "Content",
    globalOptionGroups: ["input", "passcodes", "ssl"],
    examples: [{ command: "mct view -i ./my-project" }],
  };

  public configure(_cmd: Commander): void {
    // No additional options needed - all configuration is in metadata
  }

  public async execute(context: ICommandContext): Promise<void> {
    const { creatorTools, localEnv, log } = context;

    if (!creatorTools || !creatorTools.local || !localEnv) {
      log.error("Not configured correctly to start content viewer.");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    // Get the content path from input
    let contentPath = context.inputFolder;

    if (!contentPath) {
      log.error("No input path specified. Use the -i flag to specify content to view.");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    // Ensure the path exists
    if (!fs.existsSync(contentPath)) {
      log.error("Content path does not exist: " + contentPath);
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    // Normalize to folder path
    const stat = fs.statSync(contentPath);
    if (!stat.isDirectory()) {
      contentPath = path.dirname(contentPath);
    }

    // Find an available port in the 6136-6236 range
    const viewPort = await LocalUtilities.findAvailablePort(6136, 6236, "localhost");

    if (!viewPort) {
      log.error(
        "Failed to find an available port in range 6136-6236. Please close other applications using these ports."
      );
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    // Use passcodes from flags, and generate the rest
    applyPasscodeOptions(context);
    await localEnv.setDefaults();

    // Set the port AFTER setDefaults() to ensure it's not overwritten
    localEnv.serverHostPort = viewPort;
    localEnv.serverDomainName = "localhost";
    localEnv.serverTitle = "Minecraft Content Viewer";

    // Get the full read-only passcode for auto-login
    const viewPasscode = localEnv.fullReadOnlyPasscode;

    if (!viewPasscode) {
      log.error("Failed to generate authentication passcode.");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    // Create server manager with full features
    const sm = new ServerManager(localEnv, creatorTools);
    sm.features = ServerManagerFeatures.all;

    let httpServer: HttpServer;
    try {
      httpServer = await sm.ensureHttpServer();
    } catch (error) {
      if (!(error instanceof HttpServerListenError)) {
        throw error;
      }
      log.error(error.message);
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    // Set the content path for serving via /api/content
    httpServer.setContentPath(contentPath);
    httpServer.creatorTools = creatorTools;

    // Enable view mode
    httpServer.setViewMode(true);

    // The browser opens with the passcode in the URL's fragment, so it signs in, but the printed URL never
    // carries it (see ServerPasscodes).
    const serverUrl = httpServer.clientUrl;
    const pageUrl = `${serverUrl}/?mode=project&contentUrl=/api/content/`;

    log.info(`\nStarting content viewer server on ${serverUrl}`);
    this.reportPageUrl(context, pageUrl, viewPasscode);
    log.info(`\nPress Ctrl+C to stop the server.\n`);

    // Keep the process alive until the web server is closed or the process is terminated.
    await new Promise<void>((resolve) => {
      const finish = () => resolve();
      sm.onShutdown.subscribe(finish);
      process.once("SIGINT", finish);
      process.once("SIGTERM", finish);
    });

    return;
  }

  /**
   * Opens the page signed in, unless MCT_NO_OPEN_BROWSER is set, and prints its URL and how to sign in, without the
   * passcode in the URL.
   */
  private reportPageUrl(context: ICommandContext, pageUrl: string, passcode: string): void {
    const { log } = context;

    if (!process.env.MCT_NO_OPEN_BROWSER) {
      log.info(`Opening ${pageUrl} in your browser.`);
      this.openBrowser(pageUrl + "#tempPasscode=" + passcode, pageUrl);
    } else {
      log.info(`Open ${pageUrl} in your browser. (MCT_NO_OPEN_BROWSER is set, so it doesn't open by itself.)`);
    }

    // The web UI signs in with a #tempPasscode= fragment when the page loads, and then removes it from the
    // address (AppMain). Browsers don't send fragments to the server. Adding one to a page that's already open
    // doesn't load the page again, so the address has to be opened in a new tab.
    log.info("To sign in from another browser, open that address with #tempPasscode=<passcode> added, in a new tab.");

    log.info(
      describePasscode(
        {
          label: "Passcode",
          passcode,
          flag: "--fullropc",
          setByFlag: !!context.server.fullReadOnlyPasscode,
        },
        isInteractiveTerminal()
      )
    );
  }

  private openBrowser(url: string, displayUrl: string): void {
    const platform = process.platform;

    try {
      if (platform === "darwin") {
        childProcess.spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
      } else if (platform === "win32") {
        childProcess
          .spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore" })
          .unref();
      } else {
        childProcess.spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
      }
    } catch {
      Log.debug("Could not automatically open browser. Please navigate to: " + displayUrl);
    }
  }
}

export const viewCommand = new ViewCommand();
