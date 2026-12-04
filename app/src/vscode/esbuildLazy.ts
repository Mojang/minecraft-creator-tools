/**
 * esbuild-wasm for the desktop extension host, which webpack aliases "esbuild-wasm" to.
 *
 * The VSIX ships without node_modules, and esbuild-wasm's Node entry (lib/main.js) can't be bundled: it checks its
 * own file path and spawns `node` from PATH, which VS Code users may not have. Instead, webpack inlines the browser
 * build (lib/browser.js) as source text (see the asset/source rule in webpack.vsccore.config.js), and gulp copies
 * esbuild.wasm to dist/esbuild-wasm/ in the VSIX. The browser build runs the WASM in-process with `worker: false`.
 *
 * The browser build reads `self`, so it's evaluated with `self` scoped to a wrapper parameter rather than defined
 * globally, because the extension host is shared with other extensions. Loading waits until the first script build
 * so that activation never depends on it.
 */
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

type Esbuild = typeof import("esbuild-wasm");

let esbuildModule: Esbuild | undefined;
let initializePromise: Promise<void> | undefined;

function load(): Esbuild {
  if (!esbuildModule) {
    const source = require("esbuild-wasm/lib/browser.js") as unknown as string;
    const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
    const factory = vm.runInThisContext("(function (module, exports, self) {" + source + "\n})", {
      filename: "esbuild-wasm/lib/browser.js",
    }) as (module: object, exports: object, self: object) => void;

    factory(moduleObject, moduleObject.exports, globalThis);
    esbuildModule = moduleObject.exports as unknown as Esbuild;
  }

  return esbuildModule;
}

// Callers pass options meant for the Node entry; the browser build needs the compiled module and no worker.
export const initialize: Esbuild["initialize"] = () => {
  if (!initializePromise) {
    const esbuild = load();
    const wasmPath = path.join(__dirname, "..", "dist", "esbuild-wasm", "esbuild.wasm");

    initializePromise = WebAssembly.compile(fs.readFileSync(wasmPath)).then((wasmModule) =>
      esbuild.initialize({ wasmModule, worker: false })
    );
    initializePromise.catch(() => {
      initializePromise = undefined;
    });
  }

  return initializePromise;
};

export const build = ((options: Parameters<Esbuild["build"]>[0]) => load().build(options)) as Esbuild["build"];
