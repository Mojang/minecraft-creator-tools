/**
 * ==========================================================================================
 * REAL VS CODE EXTENSION TESTS — RUNNER ENTRY POINT
 * ==========================================================================================
 *
 * Why this exists:
 *   We use `@vscode/test-electron`, which downloads a real VS Code desktop binary,
 *   installs our built extension into a disposable test profile, and runs Mocha tests inside
 *   the extension host. This is the same harness every first-party VS Code extension uses.
 *
 * What runs where:
 *   - This file runs in a plain Node.js process. Its only job is to download VS Code, point
 *     it at our built extension (`./toolbuild/vsc/`), tell it which Mocha suite to run
 *     (`./toolbuild/testvsc/suite/index.js`), and hand it a workspace folder to open
 *     (a temporary copy of `../samplecontent/diverse_content`).
 *   - The actual tests run inside the extension host (Node) where the `vscode` module is
 *     available. They assert on things the webview-harness tests couldn't see: e.g. whether
 *     the MCT webview emits any runtime errors (surfaced via `showInformationMessage`
 *     notifications, which the vscwebindex.tsx error handlers drive).
 *
 * Build sequence (see npm script `test-vsc`):
 *   1. `npx gulp vscdevbuild` — builds the extension into `./toolbuild/vsc/`.
 *   2. `npx tsc -p tsconfig.testvsc.json` — compiles these test sources.
 *   3. `node toolbuild/testvsc/runTest.js` — what you're looking at.
 *
 * Packaged run (`npm run test-vsc-package`): `vscbuild` packages the .vsix, and
 * `runTest.js --vsix [path]` extracts it and runs the same suite against the extracted
 * contents, so a file the package leaves out fails activation or the language server
 * tests. It checks the package's contents, not VS Code's install step.
 *
 * The workspace is a temporary copy of the sample content, so tests can add and move pack
 * files without touching the repository.
 * ==========================================================================================
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import JSZip from "jszip";
import { downloadAndUnzipVSCode, runTests } from "@vscode/test-electron";
import { writeLspFixture } from "./suite/lspFixture";

/** The .vsix named after --vsix, or the only one in toolbuild/vsc; undefined when --vsix isn't given. */
function findVsix(appRoot: string): string | undefined {
  const flag = process.argv.indexOf("--vsix");
  if (flag < 0) return undefined;
  const named = process.argv[flag + 1];
  if (named && !named.startsWith("--")) return path.resolve(named);
  const folder = path.resolve(appRoot, "toolbuild", "vsc");
  const found = fs.readdirSync(folder).filter((f) => f.endsWith(".vsix"));
  if (found.length !== 1) {
    throw new Error(`Expected one .vsix in ${folder}, found ${found.length}. Pass its path after --vsix.`);
  }
  return path.join(folder, found[0]);
}

/** Extracts a .vsix (a zip whose extension/ folder is the installed extension) and returns that folder. */
async function extractVsix(vsixPath: string, target: string): Promise<string> {
  const zip = await JSZip.loadAsync(fs.readFileSync(vsixPath));
  for (const entry of Object.values(zip.files)) {
    const destination = path.resolve(target, entry.name);
    if (!destination.startsWith(target + path.sep)) throw new Error(`Unsafe path in ${vsixPath}: ${entry.name}`);
    if (entry.dir) {
      fs.mkdirSync(destination, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, await entry.async("nodebuffer"));
    }
  }
  return path.join(target, "extension");
}

async function main() {
  // Paths resolve relative to app/ because the compiler preserves the `src/testvsc/` tree
  // under `toolbuild/testvsc/` and we re-resolve from compiled JS location.
  // __dirname at runtime = app/toolbuild/testvsc (compiled), so ../.. climbs back to app/.
  const appRoot = path.resolve(__dirname, "..", "..");
  // The real path, because macOS's temp folder is behind a /var -> /private/var link.
  const tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mct-vsc-test-"));
  try {
    const vsix = findVsix(appRoot);
    const extensionDevelopmentPath = vsix
      ? await extractVsix(vsix, path.join(tempRoot, "vsix"))
      : path.resolve(appRoot, "toolbuild", "vsc");
    const extensionTestsPath = path.resolve(__dirname, "suite", "index.js");
    const workspacePath = path.join(tempRoot, "workspace");
    fs.cpSync(path.resolve(appRoot, "..", "samplecontent", "diverse_content"), workspacePath, { recursive: true });
    writeLspFixture(workspacePath);

    if (vsix) console.log("[runTest] vsix                     =", vsix);

    console.log("[runTest] extensionDevelopmentPath =", extensionDevelopmentPath);
    console.log("[runTest] extensionTestsPath       =", extensionTestsPath);
    console.log("[runTest] workspace                =", workspacePath);

    // On Windows, @vscode/test-electron spawns VS Code through the shell without quoting
    // arguments, so any path containing a space is split. Quote every path we pass, and
    // supply the profile folders ourselves because its defaults are unquoted too.
    const quote = (p: string) => (process.platform === "win32" ? `"${p}"` : p);
    const testCachePath = path.resolve(appRoot, ".vscode-test");

    // Newer macOS builds name the binary Contents/MacOS/Code instead of the Electron that test-electron expects.
    let vscodeExecutablePath = await downloadAndUnzipVSCode();
    const renamed = path.join(path.dirname(vscodeExecutablePath), "Code");
    if (!fs.existsSync(vscodeExecutablePath) && fs.existsSync(renamed)) vscodeExecutablePath = renamed;

    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: quote(extensionDevelopmentPath),
      extensionTestsPath: quote(extensionTestsPath),
      // Open the sample workspace so the MCT extension can see Minecraft content
      // and the view contributions actually get a non-empty state to render.
      launchArgs: [
        quote(workspacePath),
        // A fresh profile per run, in the short temp folder: VS Code puts an IPC socket in it, and macOS limits
        // socket paths to about 100 characters, which a profile inside a deep checkout can exceed.
        `--user-data-dir=${quote(path.join(tempRoot, "profile"))}`,
        `--extensions-dir=${quote(path.join(testCachePath, "extensions"))}`,
        // Disable other extensions to avoid slowdowns and test isolation issues
        "--disable-extensions",
      ],
    });
  } catch (err) {
    console.error("[runTest] Failed to run tests:", err);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main();
