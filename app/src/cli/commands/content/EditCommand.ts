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
 * Start a local web server to edit Minecraft content in the browser.
 * Unlike view, this allows modifying files through the editor.
 *
 * Usage: mct edit -i <contentPath>
 */
export class EditCommand extends CommandBase implements ICommand {
  public readonly metadata: ICommandMetadata = {
    name: "edit",
    description: "Edit Minecraft content in the browser (read-write)",
    taskType: TaskType.edit,
    aliases: [],
    requiresProjects: false,
    isWriteCommand: true,
    isEditInPlace: true,
    isLongRunning: true,
    category: "Content",
    globalOptionGroups: ["input", "passcodes", "ssl"],
    examples: [{ command: "mct edit -i ./my-project" }],
  };

  public configure(_cmd: Commander): void {
    // No additional options needed - all configuration is in metadata
  }

  public async execute(context: ICommandContext): Promise<void> {
    const { creatorTools, localEnv, log } = context;

    if (!creatorTools || !localEnv) {
      log.error("Not properly configured.");
      context.setExitCode(ErrorCodes.INIT_ERROR);
      return;
    }

    // Get the content path from input
    let contentPath = context.inputFolder;

    if (!contentPath) {
      log.error("No input path specified. Use the -i flag to specify content to edit.");
      log.error("Example: mct edit -i ./my-addon");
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
    const editPort = await LocalUtilities.findAvailablePort(6136, 6236, "localhost");

    if (!editPort) {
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
    localEnv.serverHostPort = editPort;
    localEnv.serverDomainName = "localhost";
    localEnv.serverTitle = "Minecraft Content Editor";

    // Use the admin passcode for full permissions
    const editPasscode = localEnv.adminPasscode;

    if (!editPasscode) {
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

    // Enable edit mode
    httpServer.setEditMode(true);

    // The browser opens with the passcode in the URL's fragment, so it signs in, but the printed URL never
    // carries it (see ServerPasscodes).
    const serverUrl = httpServer.clientUrl;
    const pageUrl = `${serverUrl}/?mode=project&contentUrl=/api/content/`;

    log.info(`\nStarting content editor server on ${serverUrl}`);
    this.reportPageUrl(context, pageUrl, editPasscode);
    log.warn(`Authenticated users of ${serverUrl} can edit files at ${path.resolve(contentPath)} in this mode.`);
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
          flag: "--adminpc",
          setByFlag: !!context.server.adminPasscode,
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

export const editCommand = new EditCommand();
