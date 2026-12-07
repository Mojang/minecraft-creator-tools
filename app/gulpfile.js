const gulp = require("gulp");
const del = require("del");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const newer = require("gulp-newer");
const importTransform = require("./tools/gulp-importTransform");
const jsonifyTypes = require("./tools/gulp-jsonifyTypes");
const downloadResources = require("./tools/gulp-downloadResources");
const updateVersions = require("./tools/gulp-updateVersions");
const textReplaceStream = require("./tools/gulp-textReplaceStream");
const textReplace = require("./tools/gulp-textReplace");
const stampSiteBootstrapUrl = require("./tools/stampSiteBootstrapUrl");
const { stripRelativeSchemaIdsInFolder } = require("./tools/vscSchemaIds");
const { buildJsonValidation, buildPackSchemaAssociations } = require("./tools/vscJsonValidation");
const through2 = require("through2");
const tgaToPng = require("./tools/gulp-tgaToPng");
const { mergeServeTextureMaps } = require("./tools/mergeTextureMaps");
const webpack = require("webpack");

const jsncorebuildfilesigs = [
  "src/**/*.ts",
  "!src/vscode/*.ts",
  "!src/UX/**/*",
  "!src/workers/**/*",
  "!src/UXex/**/*",
  "!src/test/**/*",
  "!src/test-ex/**/*",
  "!src/test-extra/**/*",
  "!src/testweb/**/*",
  "!src/monaco/*.ts",
  "!src/setupTests.ts",
  "!src/UX/world/*.ts",
  "!src/vscodeweb/*.ts",
  "!src/babylon/*.ts",
];

const libbuildfilesigs = [
  "src/**/*.ts",
  "!src/analytics/**/*",
  "!src/storage/**/FileSystem*",
  "!src/vscode/**/*",
  "!src/vscodeweb/**/*",
  "!src/UX/**/*",
  "!src/UXex/**/*",
  "!src/workers/**/*",
  "!src/UX/world/**/*",
  "!src/test/**/*",
  "!src/test-ex/**/*",
  "!src/test-extra/**/*",
  "!src/testweb/**/*",
  "!src/localserver/**/*",
  "!src/local/**/*",
  "!src/cli/**/*",
  "!src/mcp/**/*",
  "!src/electron/**/*",
  "!src/babylon/**/*",
  "!src/monaco/**/*",
  "!src/setupTests.ts",
  "!src/index.tsx",
  "!src/jsnwebindex.tsx",
  "!src/vscwebindex.tsx",
  "!**/*.test.ts",
  "!**/*.test.tsx",
];

const vsccorebuildfilesigs = [
  "src/**/*.ts",
  "!src/UX/*.ts",
  "!src/UXex/*.ts",
  "!src/workers/*.ts",
  "!src/test/**/*",
  "!src/testweb/**/*",
  "!src/test-ex/**/*",
  "!src/test-extra/**/*",
  "!src/testshared/**/*",
  "!src/testelectron/**/*",
  "!src/localserver/**/*",
  "!src/vscodeweb/*.ts",
  "!src/monaco/*.ts",
  "!src/setupTests.ts",
  "!src/UX/world/*.ts",
  "!src/local/*.ts",
  "!src/babylon/*.ts",
];

const jsnwebbuildfilesigs = [
  "src/**/*.ts",
  "!src/vscode/*.ts",
  "!src/vscodeweb/*.ts",
  "!src/test/**/*",
  "!src/test-ex/**/*",
  "!src/test-extra/**/*",
  "!src/testshared/**/*",
  "!src/testelectron/**/*",
  "!src/localserver/**/*",
  "!src/testweb/**/*",
  "!src/setupTests.ts",
  "!src/local/*.ts",
];

const mcbuildsigs = ["app/actionset/*.js", "app/tools/*.js"];

const mcstable10typedefsigs = [
  "node_modules_archive/@minecraft/server/1.19.0/*.d.ts",
  "node_modules_archive/@minecraft/server-ui/1.3.0/*.d.ts",
  "node_modules_archive/@minecraft/common/1.2.0/*.d.ts",
];

const mcstable20typedefsigs = [
  "node_modules/@minecraft/server/*.d.ts",
  "node_modules/@minecraft/server-gametest/*.d.ts",
  "node_modules/@minecraft/server-ui/*.d.ts",
  "node_modules/@minecraft/server-admin/*.d.ts",
  "node_modules/@minecraft/server-net/*.d.ts",
  "node_modules/@minecraft/server-editor/*.d.ts",
];

const mclibsigs = [
  "scriptlibs/@minecraft/math/minecraft-math.js",
  "scriptlibs/@minecraft/vanilla-data/minecraft-vanilla-data.ts",
];

const versionSource = ["toolbuild/jsn/package.json"];

const mcreslistsigs = ["reslist/schemas.resources.json"];
const mcreslistvanillasigs = ["reslist/packs.resources.json"];
const mcreslistpreviewvanillasigs = ["reslist/packs-preview.resources.json"];
const mcreslistsamplesigs = ["reslist/samples.resources.json"];
const mcreslistscriptsamplesigs = ["reslist/scriptsamples.resources.json"];
const mcreslistgametestsigs = ["reslist/gametestsamples.resources.json"];

function compileVscCoreExeBuild(done) {
  const config = require("./webpack.vsccore.config.js");
  webpack(config, (err, stats) => {
    if (err) {
      console.error(err);
      return done(err);
    }
    if (stats.hasErrors()) {
      console.error(stats.toString({ colors: true }));
      return done(new Error("Webpack compilation errors"));
    }
    console.log(stats.toString({ colors: true, chunks: false }));
    done();
  });
}

function compileVscCoreWebBuild(done) {
  const config = require("./webpack.vsccoreweb.config.js");
  webpack(config, (err, stats) => {
    if (err) {
      console.error(err);
      return done(err);
    }
    if (stats.hasErrors()) {
      console.error(stats.toString({ colors: true }));
      return done(new Error("Webpack compilation errors"));
    }
    console.log(stats.toString({ colors: true, chunks: false }));
    done();
  });
}

function compileVscWebBuild(done) {
  const config = require("./webpack.vscweb.config.js");
  webpack(config, (err, stats) => {
    if (err) {
      console.error(err);
      return done(err);
    }
    if (stats.hasErrors()) {
      console.error(stats.toString({ colors: true }));
      return done(new Error("Webpack compilation errors"));
    }
    console.log(stats.toString({ colors: true, chunks: false }));
    done();
  });
}

// Every file the web build emitted into toolbuild/jsn/web. scripts/pack-release.mjs compares the packed
// web/ folder with it, so a file an earlier build left behind, or a missing one, fails the release.
const jsnWebAssetsPath = "toolbuild/jsn-web-assets.json";

function compileJsnWebBuild(done) {
  const config = require("./webpack.jsnweb.config.js");
  webpack(config, (err, stats) => {
    if (err) {
      console.error(err);
      return done(err);
    }
    if (stats.hasErrors()) {
      console.error(stats.toString({ colors: true }));
      return done(new Error("Webpack compilation errors"));
    }
    console.log(stats.toString({ colors: true, chunks: false }));
    const assetNames = stats.compilation
      .getAssets()
      .map((asset) => asset.name)
      .sort();
    fs.writeFileSync(jsnWebAssetsPath, JSON.stringify(assetNames, null, 2) + "\n");
    done();
  });
}

function compileJsNodeBuild(done) {
  // Use esbuild for fast ESM bundling (~300ms vs ~35s with webpack)
  try {
    execSync("node esbuild.jsn.config.mjs", { stdio: "inherit" });
    done();
  } catch (err) {
    done(err);
  }
}

function compileElectronBuild(done) {
  // Build bundled Electron main process and preload script
  try {
    execSync("node esbuild.electron.config.mjs", { stdio: "inherit" });
    done();
  } catch (err) {
    done(err);
  }
}

function compileLibBuild(done) {
  // Use direct tsc invocation instead of gulp-typescript for TypeScript 5.x compatibility
  try {
    execSync("npx --package=typescript -- tsc -p tsconfig.lib.json", { stdio: "inherit" });
    done();
  } catch (err) {
    done(err);
  }
}

function copyLibPackage() {
  return gulp.src(["libnode/package.json"]).pipe(gulp.dest("toolbuild/lib"));
}

function copyLibDocs() {
  return gulp.src(["libnode/README.md"], { allowEmpty: true }).pipe(gulp.dest("toolbuild/lib/"));
}

function customizeSiteHead() {
  return gulp.src(["site/index.head.html"], { base: "" }).pipe(textReplaceStream("build/index.html", /<\/head>/gi));
}

// Replace the local-dev CSP with a production CSP that allows telemetry endpoints.
// The local-dev index.html intentionally omits telemetry domains; this step adds them
// back for the mctools.dev production deployment.
function customizeSiteCsp() {
  const localCsp =
    /default-src 'self'; manifest-src 'self' https:\/\/github\.com; worker-src 'self' blob: ; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws:\/\/localhost:\* wss:\/\/localhost:\* https:\/\/raw\.githubusercontent\.com\/ https:\/\/registry\.npmjs\.org\/ http:\/\/localhost:6126\/api\/; font-src 'self' https:\/\/res-1\.cdn\.office\.net; style-src 'self' 'unsafe-inline'; img-src 'self' data:/gi;
  const productionCsp =
    "default-src 'self'; manifest-src 'self' https://github.com; worker-src 'self' blob: ; script-src 'self' https://wcpstatic.microsoft.com/ https://js.monitor.azure.com/ 'wasm-unsafe-eval'; connect-src 'self' https://browser.events.data.microsoft.com/ https://js.monitor.azure.com/ https://raw.githubusercontent.com/ https://registry.npmjs.org/; form-action https://browser.events.data.microsoft.com/; font-src 'self' https://res-1.cdn.office.net; style-src 'self' 'unsafe-inline'; img-src 'self' data:";

  return gulp.src(["build/index.html"]).pipe(textReplace("build/index.html", [localCsp], [productionCsp]));
}

function stripSourceMapA() {
  return gulp
    .src(["node_modules/blockly/blockly_compressed.js"])
    .pipe(
      textReplace("node_modules/blockly/blockly_compressed.js", [/sourceMappingURL=blockly_compressed.js.map/gi], [""])
    );
}

function customizeSiteBody() {
  // Pin the site.js bootstrap to a release-specific URL. site.js is served
  // unhashed and initializes 1DS telemetry; without the version query a new
  // release's index.html (with content-hashed bundles) can pair with a stale
  // cached site.js, mislabeling auto-captured telemetry rows with the previous
  // release's version. Read package.json at task run time — the release
  // pipeline stamps versions before building.
  const appVersion = JSON.parse(fs.readFileSync("./package.json", "utf-8")).version;

  // Match the root div with or without the translate="no"/notranslate opt-out attributes.
  // The HTML source declares them to prevent in-browser translation extensions from
  // breaking React/Monaco DOM, but the body inserted from site/index.body.html also
  // declares them, so the swap remains a no-op for those attributes.
  return gulp
    .src(["site/index.body.html"], { base: "" })
    .pipe(
      through2.obj((chunk, _encoding, callback) => {
        chunk.contents = Buffer.from(stampSiteBootstrapUrl(chunk.contents.toString("utf-8"), appVersion));
        callback(null, chunk);
      })
    )
    .pipe(textReplaceStream("build/index.html", /<div id="root"(?:\s+[^>]*)?><\/div>/gi));
}

function copyCheckedInRes() {
  // Exclude public_supplemental/data/local_forms/ — those overrides are
  // applied by `mergeLocalFormsIntoPublic` and `mergeLocalFormsIntoVsc`
  // directly onto the bedrock-schemas baseline (single output location).
  // Without this exclusion, overrides would land at public/data/local_forms/
  // and require runtime fallback logic in Database.ts.
  return gulp.src(["public_supplemental/**/*", "!public_supplemental/data/local_forms/**"]).pipe(gulp.dest("public/"));
}

// The VSC extension's forms tree: the bedrock-schemas baseline, then our
// checked-in overrides on top. The two stages live in tools/vscFormsStages.js
// so LocalFormOverrides.spec.ts can run the same pair against a scratch root
// and check the final tree; every task that fills toolbuild/vsc runs the
// overlay after the upstream copy.
const { copyVscBedrockSchemasForms, mergeLocalFormsIntoVsc } = require("./tools/vscFormsStages")(gulp);

// Overlay our checked-in JSON schema OVERRIDES on top of the bedrock-schemas
// baseline inside the VSC toolbuild output. Same-named files under
// `public_supplemental/schemas/` (e.g. rp/models/index.schema.json) REPLACE the
// upstream copy so Monaco's JSON validator inside the VSC extension sees the
// corrected types. Mirrors `mergeLocalFormsIntoVsc` — when upstream
// `@minecraft/bedrock-schemas` ships a fix, delete the override file and this
// becomes a no-op for that schema. The web app gets the same overlay applied by
// vite.config.js's serveBedrockSchemas plugin (dev) and writeBundle (prod), and
// the Node package gets it from copyJsNodeLocalSchemas.
function mergeLocalSchemasIntoVsc() {
  return gulp.src(["public_supplemental/schemas/**/*"]).pipe(gulp.dest("toolbuild/vsc/schemas/"));
}

// Drop relative `$id`s from the packaged schemas so VS Code's JSON language service
// resolves their `$ref`s against each file's location (see tools/vscSchemaIds.js).
// Must run after copyVscSchemas and mergeLocalSchemasIntoVsc.
function normalizeVscSchemaIds(done) {
  try {
    stripRelativeSchemaIdsInFolder(path.join(__dirname, "toolbuild", "vsc", "schemas"));
    done();
  } catch (err) {
    done(err);
  }
}

// Copy forms from @minecraft/bedrock-schemas into public/data/forms/ so they are
// available to both the Vite dev server (web app) and unit tests.
function copyBedrockSchemaFormsToPublic() {
  return gulp.src(["node_modules/@minecraft/bedrock-schemas/forms/**/*"]).pipe(gulp.dest("public/data/forms/"));
}

// Overlay our checked-in form OVERRIDES on top of the bedrock-schemas baseline.
// Source-of-truth lives at `public_supplemental/data/local_forms/`; same-named
// files (e.g. pack/behavior_pack_header_json.form.json) REPLACE upstream copies.
// Producing a single canonical `public/data/forms/` location means consumers
// (Database.ensureFormLoaded, HttpFolder, tests) all hit one place — no runtime
// fallback chain needed.
//
// Why not patch node_modules directly? Because npm install would clobber it.
// Why not contribute upstream? We should — but the npm release cadence on
// `@minecraft/bedrock-schemas` is out of band, so the build-time merge is the
// bridge. When upstream catches up, delete the override file and the merge
// becomes a no-op for that form.
function mergeLocalFormsIntoPublic() {
  return gulp.src(["public_supplemental/data/local_forms/**/*"]).pipe(gulp.dest("public/data/forms/"));
}

// Generate index.json files for each forms subdirectory so the web app's
// HttpFolder can discover form files at runtime (Vite doesn't serve directory listings).
function generateFormIndexFiles(done) {
  const formsDir = path.join(__dirname, "public/data/forms");
  if (!fs.existsSync(formsDir)) {
    done();
    return;
  }

  const subdirs = fs.readdirSync(formsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const dir of subdirs) {
    const dirPath = path.join(formsDir, dir.name);
    const files = fs.readdirSync(dirPath).filter((f) => f.endsWith(".json") && f !== "index.json");
    const indexData = { files: files, folders: [] };
    fs.writeFileSync(path.join(dirPath, "index.json"), JSON.stringify(indexData));
  }
  done();
}

function copyVscData() {
  return gulp
    .src(["public/data/**/*.json", "public/data/**/*.zip", "public/data/**/*.mcworld", "!public/data/forms/**"], {
      encoding: false,
    })
    .pipe(newer("toolbuild/vsc/data/"))
    .pipe(gulp.dest("toolbuild/vsc/data/"));
}

function copyJsNodeData() {
  return gulp
    .src(
      [
        "public/data/**/*.ogg",
        "public/data/**/*.png",
        "public/data/**/*.json",
        "public/data/**/*.zip",
        "public/data/**/*.mcworld",
        "public/data/**/*.mcaddon",
        "!public/data/forms/**",
      ],
      { encoding: false }
    )
    .pipe(newer("toolbuild/jsn/data/"))
    .pipe(gulp.dest("toolbuild/jsn/data/"));
}

function copyJsNodeDist() {
  // Exclude esbuild-wasm — it's served from its npm package at runtime by HttpServer.
  return gulp
    .src(["public/dist/**/*", "!public/dist/esbuild-wasm/**"], { encoding: false })
    .pipe(newer("toolbuild/jsn/dist/"))
    .pipe(gulp.dest("toolbuild/jsn/dist/"));
}

function copyMonacoNpmDist() {
  // encoding: false is required for binary files (TTF fonts, etc.) to prevent UTF-8 corruption
  return gulp.src(["node_modules/monaco-editor/min/vs/**/*"], { encoding: false }).pipe(gulp.dest("public/dist/vs/"));
}

function copyMonacoMapsNpmDist() {
  return gulp
    .src(["node_modules/monaco-editor/min-maps/**/*"], { encoding: false })
    .pipe(gulp.dest("public/min-maps/"));
}

function copyEsbuildWasmDist() {
  return gulp
    .src(["node_modules/esbuild-wasm/esbuild.wasm"], { encoding: false })
    .pipe(gulp.dest("public/dist/esbuild-wasm/"));
}

// The desktop extension runs esbuild's browser build in-process (src/vscode/esbuildLazy.ts) and reads the WASM
// from here, because the VSIX ships without node_modules.
function copyVscEsbuildWasm() {
  return gulp
    .src(["node_modules/esbuild-wasm/esbuild.wasm"], { encoding: false })
    .pipe(newer("toolbuild/vsc/dist/esbuild-wasm/"))
    .pipe(gulp.dest("toolbuild/vsc/dist/esbuild-wasm/"));
}

// Agent skills from plugins/minecraft/skills, shipped in the npm package so `mct mcp` can serve skills
// that match its own version (see src/local/McpSkillLibrary.ts). Evals aren't shipped.
// The folder is cleared and copied in full on every build, rather than using gulp-newer, so a renamed
// or deleted skill doesn't linger in the build output and get served or packaged. It's small (~150 KB).
function cleanJsNodeSkills() {
  return del(["toolbuild/jsn/skills"]);
}

function copyJsNodeSkillFiles() {
  return gulp.src(["../plugins/minecraft/skills/**/*"], { encoding: false }).pipe(gulp.dest("toolbuild/jsn/skills/"));
}

const copyJsNodeSkills = gulp.series(cleanJsNodeSkills, copyJsNodeSkillFiles);

function copyJsNodeDocs() {
  return gulp.src(["../CHANGELOG.md", "../NOTICE.md", "../LICENSE.md"]).pipe(gulp.dest("toolbuild/jsn/"));
}

// VSC builds retrieve vanilla resources and samples from mctools.dev, so we only copy
// metadata and schema files needed for offline validation/autocomplete.
// This mirrors the JSN build approach to keep the extension package size manageable.

function copyVscResPreviewMetadataVanillaData() {
  return gulp
    .src(["public/res/latest/van/preview/metadata/vanilladata_modules/**/*"], { allowEmpty: true })
    .pipe(newer("toolbuild/vsc/res/latest/van/preview/metadata/vanilladata_modules/"))
    .pipe(gulp.dest("toolbuild/vsc/res/latest/van/preview/metadata/vanilladata_modules/"));
}

function copyVscResPreviewMetadataCommandModules() {
  return gulp
    .src(["public/res/latest/van/preview/metadata/command_modules/**/*"], { allowEmpty: true })
    .pipe(newer("toolbuild/vsc/res/latest/van/preview/metadata/command_modules/"))
    .pipe(gulp.dest("toolbuild/vsc/res/latest/van/preview/metadata/command_modules/"));
}

function copyVscResPreviewMetadataIndex() {
  return gulp
    .src(["public/res/latest/van/preview/metadata/index.json", "public/res/latest/van/preview/metadata/README.md"], {
      allowEmpty: true,
    })
    .pipe(newer("toolbuild/vsc/res/latest/van/preview/metadata/"))
    .pipe(gulp.dest("toolbuild/vsc/res/latest/van/preview/metadata/"));
}

function copyVscResSchemas() {
  return gulp
    .src(["public/res/latest/schemas/**/*"])
    .pipe(newer("toolbuild/vsc/res/latest/schemas/"))
    .pipe(gulp.dest("toolbuild/vsc/res/latest/schemas/"));
}

// Copy official schemas from @minecraft/bedrock-schemas to toolbuild/vsc/schemas/
// These are used by Database.getOfficialSchema() for JSON validation
function copyVscSchemas() {
  return gulp
    .src(["node_modules/@minecraft/bedrock-schemas/schemas/**/*"])
    .pipe(newer("toolbuild/vsc/schemas/"))
    .pipe(gulp.dest("toolbuild/vsc/schemas/"));
}

function copyVscResImages() {
  return gulp
    .src(["public/res/images/**/*"], { encoding: false })
    .pipe(newer("toolbuild/vsc/res/images/"))
    .pipe(gulp.dest("toolbuild/vsc/res/images/"));
}

function copyVscResIcons() {
  return gulp
    .src(["public/res/icons/**/*"], { encoding: false })
    .pipe(newer("toolbuild/vsc/res/icons/"))
    .pipe(gulp.dest("toolbuild/vsc/res/icons/"));
}

function copyVscResSnapshots() {
  return gulp
    .src(["public/res/snapshots/**/*"], { encoding: false })
    .pipe(newer("toolbuild/vsc/res/snapshots/"))
    .pipe(gulp.dest("toolbuild/vsc/res/snapshots/"));
}

function copyVscResSamples() {
  return gulp
    .src(["public/res/samples/**/*"], { encoding: false })
    .pipe(newer("toolbuild/vsc/res/samples/"))
    .pipe(gulp.dest("toolbuild/vsc/res/samples/"));
}

function copyJsNodeResSamples() {
  return gulp
    .src(["public/res/samples/**/*"], { encoding: false })
    .pipe(newer("toolbuild/jsn/res/samples/"))
    .pipe(gulp.dest("toolbuild/jsn/res/samples/"));
}

function copyVscMc() {
  return gulp
    .src(["public/data/content/**/*.mcaddon"], { encoding: false })
    .pipe(newer("toolbuild/vsc/mc/"))
    .pipe(gulp.dest("toolbuild/vsc/mc/"));
}

function copyJsNodeResPreviewMetadataVanillaData() {
  return gulp
    .src(["public/res/latest/van/preview/metadata/vanilladata_modules/**/*"], { allowEmpty: true })
    .pipe(newer("toolbuild/jsn/res/latest/van/preview/metadata/vanilladata_modules/"))
    .pipe(gulp.dest("toolbuild/jsn/res/latest/van/preview/metadata/vanilladata_modules/"));
}

// Copy the command_modules folder needed for command autocomplete
function copyJsNodeResPreviewMetadataCommandModules() {
  return gulp
    .src(["public/res/latest/van/preview/metadata/command_modules/**/*"], { allowEmpty: true })
    .pipe(newer("toolbuild/jsn/res/latest/van/preview/metadata/command_modules/"))
    .pipe(gulp.dest("toolbuild/jsn/res/latest/van/preview/metadata/command_modules/"));
}

// Copy the metadata index.json file needed for headless rendering
function copyJsNodeResPreviewMetadataIndex() {
  return gulp
    .src(["public/res/latest/van/preview/metadata/index.json", "public/res/latest/van/preview/metadata/README.md"], {
      allowEmpty: true,
    })
    .pipe(gulp.dest("toolbuild/jsn/res/latest/van/preview/metadata/"));
}

function copyResLatestPreviewOnlyToServe() {
  return gulp
    .src(["public/res/latest/van/preview/**/*"], { encoding: false })
    .pipe(gulp.dest("public/res/latest/van/serve/"));
}

function mergeReleaseTextureMapsIntoServe(done) {
  mergeServeTextureMaps(
    "public/res/latest/van/release/resource_pack/textures",
    "public/res/latest/van/serve/resource_pack/textures"
  );
  done();
}

const copyResLatestPreviewToServe = gulp.series(copyResLatestPreviewOnlyToServe, mergeReleaseTextureMapsIntoServe);

function copyJsNodeResSchemas() {
  const srcDir = "public/res/latest/schemas";
  if (!fs.existsSync(srcDir)) {
    console.log("copyJsNodeResSchemas: skipping — " + srcDir + " not found (run preparedevenv first)");
    return Promise.resolve();
  }
  return gulp
    .src(["public/res/latest/schemas/**/*"])
    .pipe(newer("toolbuild/jsn/res/latest/schemas/"))
    .pipe(gulp.dest("toolbuild/jsn/res/latest/schemas/"));
}

// copyJsNodeSchemas removed — schemas are now served from @minecraft/bedrock-schemas at runtime.

function copyJsNodeResImages() {
  return gulp
    .src(["public/res/images/**/*"], { encoding: false })
    .pipe(newer("toolbuild/jsn/res/images/"))
    .pipe(gulp.dest("toolbuild/jsn/res/images/"));
}

function copyJsNodeResIcons() {
  return gulp
    .src(["public/res/icons/**/*"], { encoding: false })
    .pipe(newer("toolbuild/jsn/res/icons/"))
    .pipe(gulp.dest("toolbuild/jsn/res/icons/"));
}

function copyJsNodeResSnapshots() {
  return gulp
    .src(["public/res/snapshots/**/*"], { encoding: false })
    .pipe(newer("toolbuild/jsn/res/snapshots/"))
    .pipe(gulp.dest("toolbuild/jsn/res/snapshots/"));
}

function copyJsNodeMc() {
  return gulp
    .src(["public/data/content/**/*.mcaddon"], { encoding: false })
    .pipe(newer("toolbuild/jsn/mc/"))
    .pipe(gulp.dest("toolbuild/jsn/mc/"));
}

function copyJsNodeAssets() {
  return gulp.src(["jsnode/**/*"]).pipe(gulp.dest("toolbuild/jsn/"));
}

// Copy docker-package folder to docker/ in the output (for TGZ distribution)
function copyJsNodeDocker() {
  return gulp.src(["docker-package/**/*"]).pipe(gulp.dest("toolbuild/jsn/docker/"));
}

function copyVscAssets() {
  return gulp.src(["vscode/**/*.json"]).pipe(newer("toolbuild/vsc/")).pipe(gulp.dest("toolbuild/vsc/"));
}

// Retail knowledge is bundled into core/server.js; Preview knowledge ships as data the language server
// loads on demand (see BedrockLanguageClient initializationOptions.previewKnowledgePath).
function copyVscKnowledge() {
  return gulp
    .src(["src/knowledge/data/bedrock-knowledge.preview.json"])
    .pipe(newer("toolbuild/vsc/knowledge/"))
    .pipe(gulp.dest("toolbuild/vsc/knowledge/"));
}

// Associates the bundled @minecraft/bedrock-schemas (copied to toolbuild/vsc/schemas/ by copyVscSchemas)
// with pack files, generated from the package catalog so schema coverage tracks the dependency version
// (see tools/vscJsonValidation.js). contributes.jsonValidation covers recognized pack folder names;
// packSchemaAssociations.json and contributes.jsonValidationRegistry let src/vscode/PackSchemaRegistry.ts
// cover packs found through their manifest. Must run after copyVscAssets has copied the manifest.
function addVscJsonValidation(done) {
  try {
    const catalog = require("@minecraft/bedrock-schemas/catalog.json");
    const vscPath = path.join(__dirname, "toolbuild", "vsc");
    const manifestPath = path.join(vscPath, "package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.contributes = manifest.contributes || {};
    manifest.contributes.jsonValidation = buildJsonValidation(catalog);
    // Served from memory by PackSchemaRegistry.ts (REGISTRY_URI).
    manifest.contributes.jsonValidationRegistry = [{ url: "mctools-schemas:/registry.json" }];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    fs.writeFileSync(
      path.join(vscPath, "packSchemaAssociations.json"),
      JSON.stringify(buildPackSchemaAssociations(catalog), null, 2) + "\n"
    );
    done();
  } catch (err) {
    done(err);
  }
}

function copyVscDocs() {
  return gulp
    .src(["../CHANGELOG.md", "../LICENSE.md", "vscode/README.md"])
    .pipe(newer("toolbuild/vsc/"))
    .pipe(gulp.dest("toolbuild/vsc/"));
}

gulp.task("clean-jsnbuild", function () {
  return del(["toolbuild/jsn"]);
});

gulp.task("clean-vscbuild", function () {
  return del(["toolbuild/vsc"]);
});

gulp.task("clean-vsccorebuild", function () {
  return del(["toolbuild/vsc/core"]);
});

gulp.task("clean-vscwebbuild", function () {
  return del(["toolbuild/vsc/web"]);
});

gulp.task("clean-jsnwebbuild", function () {
  return del(["toolbuild/jsn/web"]);
});

gulp.task("clean-libbuild", function () {
  return del(["toolbuild/lib"]);
});

gulp.task("clean-mcbuild", function () {
  return del(["toolbuild/mc"]);
});

gulp.task("postclean-jsnwebbuild-node_modules", function () {
  return del(["toolbuild/jsn/app/node_modules"]);
});

gulp.task("postclean-jsnwebbuild-toolbuild", function () {
  return del(["toolbuild/jsn/app/toolbuild"]);
});

gulp.task("postclean-jsnwebbuild-build", function () {
  return del(["toolbuild/jsn/app/build"]);
});

gulp.task(
  "postclean-jsnwebbuild",
  gulp.parallel("postclean-jsnwebbuild-node_modules", "postclean-jsnwebbuild-toolbuild", "postclean-jsnwebbuild-build")
);

// Like gulp.parallel, but when a task fails the group waits for its other tasks to finish before
// failing. By default gulp exits on the first failure and kills copy tasks mid-write; a half-written
// file is newer than its source, so gulp-newer skips it and later incremental builds never repair it.
// Undertaker reads _settle when the group is composed; its only public switch is the global
// --continue flag, which would also keep running series steps after a failure. If undertaker stops
// reading _settle, this degrades to plain gulp.parallel.
function settledParallel(...tasks) {
  const previous = gulp._settle;
  gulp._settle = true;
  try {
    return gulp.parallel(...tasks);
  } finally {
    gulp._settle = previous;
  }
}

// jsnbuild: Incremental build - skips clean, uses gulp-newer to only copy changed files,
// and uses webpack filesystem cache for fast recompilation.
// Use jsnfullbuild when you need a guaranteed clean-slate build.
// Includes libbuild + copyLibToJsn so the package is always complete
// (toolbuild/jsn/lib/index.lib.js is the declared "main" entry point).
gulp.task(
  "jsnbuild",
  gulp.series(
    copyCheckedInRes,
    settledParallel(
      compileJsNodeBuild,
      compileElectronBuild, // Build bundled Electron main process
      compileLibBuild, // Library build (tsc with declarations for npm consumers)
      copyJsNodeAssets,
      copyJsNodeData,
      copyJsNodeLocalForms,
      copyJsNodeLocalSchemas,
      copyJsNodeDocs,
      copyJsNodeSkills,
      copyJsNodeResSchemas,
      copyJsNodeResPreviewMetadataVanillaData,
      copyJsNodeResPreviewMetadataCommandModules,
      copyJsNodeResPreviewMetadataIndex,
      copyJsNodeResImages,
      copyJsNodeResIcons,
      copyJsNodeResSnapshots,
      copyJsNodeResSamples,
      copyJsNodeMc,
      copyJsNodeDist,
      compileJsnWebBuild,
      copyLibPackage,
      copyLibDocs
    ),
    copyLibToJsn, // Copy compiled lib into jsn package after parallel tasks complete
    "postclean-jsnwebbuild"
  )
);

// jsnfullbuild: Clean build - deletes toolbuild/jsn and toolbuild/lib, then rebuilds everything from scratch.
// Use this when you suspect stale files or need a guaranteed clean output.
gulp.task("jsnfullbuild", gulp.series(gulp.parallel("clean-jsnbuild", "clean-libbuild"), "jsnbuild"));

gulp.task("libbuild", gulp.series("clean-libbuild", gulp.parallel(compileLibBuild, copyLibPackage, copyLibDocs)));

// Copy the compiled lib output into the JSN package so npm pack includes it.
// The jsnode/package.json main field is "./lib/index.lib.js", so lib/ must
// exist inside toolbuild/jsn/ for the packaged .tgz to be complete.
function copyLibToJsn() {
  return gulp.src(["toolbuild/lib/**/*"]).pipe(gulp.dest("toolbuild/jsn/lib/"));
}

gulp.task("jsnlibbuild", gulp.series("libbuild", copyLibToJsn));

gulp.task("jsncorebuild", gulp.series(compileJsNodeBuild, compileElectronBuild));

gulp.task("electronbuild", gulp.series(compileElectronBuild));

// Ship the checked-in form overrides with the Node package. `npx mct` and
// `mct serve` resolve forms straight from @minecraft/bedrock-schemas at
// runtime, so the overrides must travel alongside as data/local_forms/ where
// LocalUtilities.getLocalFormOverridePath and HttpServer look first. The
// folder is cleared first so an override deleted once upstream is fixed
// doesn't linger in incremental builds.
function copyJsNodeLocalForms() {
  fs.rmSync("toolbuild/jsn/data/local_forms/", { recursive: true, force: true });

  return gulp.src(["public_supplemental/data/local_forms/**/*"]).pipe(gulp.dest("toolbuild/jsn/data/local_forms/"));
}

// Ship the checked-in JSON schema overrides (public_supplemental/schemas/) with
// the Node package too, as data/local_schemas/, where
// LocalUtilities.getLocalSchemaOverridePath and HttpServer look before the
// @minecraft/bedrock-schemas copy. Without this, `mct validate`, MCP and
// `mct serve` validate against the unpatched upstream schema while the web app
// and the VS Code extension use the override. The folder is cleared first so an
// override deleted once upstream is fixed doesn't linger in incremental builds.
function copyJsNodeLocalSchemas() {
  fs.rmSync("toolbuild/jsn/data/local_schemas/", { recursive: true, force: true });

  return gulp.src(["public_supplemental/schemas/**/*"]).pipe(gulp.dest("toolbuild/jsn/data/local_schemas/"));
}

gulp.task("copyjsnodedata", gulp.series(copyJsNodeData, copyJsNodeLocalForms, copyJsNodeLocalSchemas));

gulp.task(
  "copybedrockschemas",
  gulp.series(
    // Step 1: lay down the bedrock-schemas baseline into both web (public/data/forms/)
    // and VSC (toolbuild/vsc/data/forms/) outputs in parallel.
    gulp.parallel(copyVscBedrockSchemasForms, copyVscSchemas, copyBedrockSchemaFormsToPublic),
    // Step 2: overlay our checked-in form and schema OVERRIDES on top of the
    // baseline. Same-named files (e.g. pack/behavior_pack_header_json.form.json,
    // rp/models/index.schema.json) replace upstream copies, producing a single
    // canonical output location with no runtime fallback chain.
    gulp.parallel(mergeLocalFormsIntoPublic, mergeLocalFormsIntoVsc, mergeLocalSchemasIntoVsc),
    // Step 3: regenerate index.json files for HttpFolder discovery, and fix up
    // the VSC schema ids now that the overrides are in place.
    gulp.parallel(generateFormIndexFiles, normalizeVscSchemaIds)
  )
);

gulp.task("vsccoreexebuild", compileVscCoreExeBuild);
gulp.task("vsccorewebbuild", compileVscCoreWebBuild);

gulp.task("vsccorebuild", gulp.series("clean-vsccorebuild", gulp.parallel("vsccoreexebuild", "vsccorewebbuild")));

gulp.task("postclean-vscwebbuild-node_modules", function () {
  return del(["toolbuild/vsc/app/node_modules"]);
});

gulp.task("postclean-vscwebbuild-toolbuild", function () {
  return del(["toolbuild/vsc/app/toolbuild"]);
});

gulp.task("postclean-vscwebbuild-build", function () {
  return del(["toolbuild/vsc/app/build"]);
});

gulp.task(
  "postclean-vscwebbuild",
  gulp.parallel("postclean-vscwebbuild-node_modules", "postclean-vscwebbuild-toolbuild", "postclean-vscwebbuild-build")
);

// Package the VS Code extension into a .vsix file using @vscode/vsce.
// The .vsix is written into toolbuild/vsc/ so semantic-release can find it
// via the "app/toolbuild/vsc/*.vsix" asset glob.
function packageVsix(done) {
  try {
    const vscePath = require.resolve("@vscode/vsce/vsce");
    execSync(`node "${vscePath}" package --no-dependencies -o .`, {
      cwd: "toolbuild/vsc",
      stdio: "inherit",
    });
    done();
  } catch (err) {
    done(err);
  }
}

// The three VS Code webpack builds run one after another: they share one Node heap, and running them
// in parallel needs about the sum of their peaks, which is close to the 4 GB limit the build uses.
// Webpack work is single-threaded, so building them in sequence costs little time.
const vscWebpackBuilds = gulp.series("vsccoreexebuild", "vsccorewebbuild", compileVscWebBuild, "postclean-vscwebbuild");

gulp.task(
  "vscbuild",
  gulp.series(
    "clean-vscbuild",
    copyCheckedInRes,
    gulp.parallel(
      vscWebpackBuilds,
      copyVscAssets,
      copyVscDocs,
      copyVscKnowledge,
      copyVscEsbuildWasm,
      copyVscData,
      copyVscBedrockSchemasForms,
      copyVscResPreviewMetadataVanillaData,
      copyVscResPreviewMetadataCommandModules,
      copyVscResPreviewMetadataIndex,
      copyVscResSchemas,
      copyVscSchemas,
      copyVscResImages,
      copyVscResIcons,
      copyVscResSnapshots,
      copyVscResSamples,
      copyVscMc
    ),
    // The upstream copies above are the baseline; the checked-in overrides
    // go on last, after every upstream copy, so the packaged extension gets
    // the corrected forms and schemas rather than the upstream ones again.
    gulp.parallel(mergeLocalFormsIntoVsc, mergeLocalSchemasIntoVsc, addVscJsonValidation),
    normalizeVscSchemaIds,
    packageVsix
  )
);

// vscdevbuild: Fastest incremental VSC build for F5 debugging.
// Skips the .vsix packaging step — the extensionDevelopmentPath launch config
// loads directly from toolbuild/vsc/, so there's no need to repackage on every run.
// Also skips clean-vscbuild for fast iteration; use vscbuild or vscfullbuild for
// a clean-slate build before packaging or release.
gulp.task(
  "vscdevbuild",
  gulp.series(
    copyCheckedInRes,
    gulp.parallel(
      vscWebpackBuilds,
      copyVscAssets,
      copyVscDocs,
      copyVscKnowledge,
      copyVscEsbuildWasm,
      copyVscData,
      copyVscBedrockSchemasForms,
      copyVscResPreviewMetadataVanillaData,
      copyVscResPreviewMetadataCommandModules,
      copyVscResPreviewMetadataIndex,
      copyVscResSchemas,
      copyVscSchemas,
      copyVscResImages,
      copyVscResIcons,
      copyVscResSnapshots,
      copyVscResSamples,
      copyVscMc
    ),
    gulp.parallel(mergeLocalFormsIntoVsc, mergeLocalSchemasIntoVsc, addVscJsonValidation),
    normalizeVscSchemaIds
  )
);

// vscfullbuild: Clean + build + package. Equivalent to vscbuild now that
// vscbuild includes its own clean-vscbuild step; retained for clarity in
// CI/release scripts and for symmetry with other *fullbuild tasks.
gulp.task("vscfullbuild", gulp.series("clean-vscbuild", "vscbuild"));

function compileWebJsBuild(done) {
  // Use direct tsc invocation instead of gulp-typescript for TypeScript 5.x compatibility
  try {
    execSync("npx --package=typescript -- tsc -p tsconfig.webbuild.json", { stdio: "inherit" });
    done();
  } catch (err) {
    done(err);
  }
}

function buildMinecraftJs() {
  return gulp.src(mcbuildsigs, { base: "" }).pipe(importTransform()).pipe(gulp.dest("out/mc"));
}

function buildIncludes() {
  return gulp.src(mclibsigs, { base: "" }).pipe(jsonifyTypes("public/data/libs.json", false));
}

function buildStable20JsonTypeDefs() {
  return gulp.src(mcstable20typedefsigs, { base: "" }).pipe(jsonifyTypes("public/data/typedefs.stable20.json", false));
}

function buildStable10JsonTypeDefs() {
  return gulp.src(mcstable10typedefsigs, { base: "" }).pipe(jsonifyTypes("public/data/typedefs.stable10.json", false));
}

function runDownloadResources() {
  return gulp.src(mcreslistsigs, { base: "" }).pipe(downloadResources("public/res/latest/"));
}

function runUpdateVersions() {
  return gulp
    .src(versionSource, { base: "" })
    .pipe(
      updateVersions([
        "./package.json",
        "./package-lock.json",
        "./jsnode/package.json",
        "./vscode/package.json",
        "./src/core/Constants.ts",
        "./public/site.js",
      ])
    );
}

function runDownloadSamples() {
  return gulp
    .src(mcreslistsamplesigs, { base: "", encoding: false })
    .pipe(downloadResources("public/res/samples/microsoft/"));
}

function runDownloadScriptSamples() {
  return gulp
    .src(mcreslistscriptsamplesigs, { base: "", encoding: false })
    .pipe(downloadResources("public/res/samples/microsoft/"));
}

function runDownloadGameTests() {
  return gulp
    .src(mcreslistgametestsigs, { base: "", encoding: false })
    .pipe(downloadResources("public/res/samples/microsoft/"));
}

function runDownloadVanillaResources() {
  return gulp
    .src(mcreslistvanillasigs, { base: "", encoding: false })
    .pipe(downloadResources("public/res/latest/van/release/"));
}

function runDownloadVanillaPreviewResources() {
  return gulp
    .src(mcreslistpreviewvanillasigs, { base: "", encoding: false })
    .pipe(downloadResources("public/res/latest/van/preview/"));
}

function convertVanillaTgaToPng() {
  const vanillaDirectories = ["public/res/latest/van/serve/resource_pack/textures"];

  return gulp.src("package.json").pipe(tgaToPng(vanillaDirectories));
}

function generateItemCatalog(done) {
  const { execSync } = require("child_process");
  try {
    console.log("Generating item catalog and sprite atlas...");
    execSync("node scripts/generate-item-catalog.mjs", { stdio: "inherit", cwd: __dirname });
    done();
  } catch (err) {
    console.error("Item catalog generation failed:", err.message);
    done(err);
  }
}

gulp.task("createresserve", copyResLatestPreviewToServe);
gulp.task("tgatopng", convertVanillaTgaToPng);
gulp.task("generateitemcatalog", generateItemCatalog);

gulp.task("vscwebbuild", gulp.series("clean-vscwebbuild", compileVscWebBuild, "postclean-vscwebbuild"));

gulp.task("jsnwebbuild", gulp.series("clean-jsnwebbuild", compileJsnWebBuild, "postclean-jsnwebbuild"));

gulp.task("clean-webbuild", function () {
  return del(["out/web"]);
});

gulp.task("clean-res", function () {
  // Preserve the checked-in vanilla block-sprite atlas
  // (public/res/latest/van/gen/block-sprites.png). Regenerating it requires
  // rendering every block in Babylon.js and takes ~1 hour, so it is committed
  // to the repo (see .gitignore allowlist). Deleting `public/res/latest`
  // wholesale during `preparedevenv` would wipe it out, so we use negation
  // patterns to keep the gen folder and the atlas file.
  return del([
    "public/res/latest/**",
    "!public/res/latest",
    "!public/res/latest/van",
    "!public/res/latest/van/gen",
    "!public/res/latest/van/gen/block-sprites.png",
    "public/res/samples",
  ]);
});

gulp.task("customizesite", gulp.series(customizeSiteCsp, customizeSiteHead, customizeSiteBody));

gulp.task("webbuild", gulp.series("clean-webbuild", compileWebJsBuild));

gulp.task("mcbuild", gulp.series(gulp.parallel("clean-mcbuild", "webbuild"), buildMinecraftJs));

gulp.task("mctypes", gulp.parallel(buildStable20JsonTypeDefs, buildStable10JsonTypeDefs, buildIncludes));

gulp.task("updateversions", gulp.series(runUpdateVersions));

gulp.task(
  "dlres",
  gulp.series(
    "clean-res",
    gulp.parallel(
      runDownloadResources,
      runDownloadSamples,
      runDownloadScriptSamples,
      runDownloadGameTests,
      runDownloadVanillaResources,
      runDownloadVanillaPreviewResources,
      copyCheckedInRes
    ),
    copyResLatestPreviewToServe,
    convertVanillaTgaToPng,
    generateItemCatalog
  )
);

gulp.task(
  "preparedevenvlocal",
  gulp.parallel(stripSourceMapA, copyMonacoNpmDist, copyMonacoMapsNpmDist, copyEsbuildWasmDist)
);

gulp.task("preparedevenv", gulp.parallel("mctypes", "dlres", "preparedevenvlocal"));

gulp.task("npmdepends", gulp.parallel(copyMonacoNpmDist, copyMonacoMapsNpmDist, copyEsbuildWasmDist));

// Generate JSON schemas from TypeScript types
function generateJsonSchemas(done) {
  const { execSync } = require("child_process");
  try {
    execSync("node scripts/generateJsonSchemas.js", { stdio: "inherit" });
    done();
  } catch (err) {
    done(err);
  }
}

gulp.task("generate-schemas", generateJsonSchemas);

gulp.task("default", gulp.parallel("jsnbuild", "vscbuild"));

gulp.task("watch", function () {
  gulp.watch(jsncorebuildfilesigs, gulp.series("jsnbuild"));
});

gulp.task(
  "watchvsccore",
  gulp.parallel("vsccorebuild", function () {
    gulp.watch(vsccorebuildfilesigs, gulp.series("vsccorebuild"));
  })
);
