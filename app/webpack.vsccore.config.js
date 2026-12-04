/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//@ts-check
"use strict";

//@ts-check
/** @typedef {import('webpack').Configuration} WebpackConfig **/

const path = require("path");
const webpack = require("webpack");
const knowledgeJsonRule = require("./webpack.knowledgeJsonRule");

// Read version from package.json
const packageJson = require("./package.json");

/** @type WebpackConfig */
const webExtensionConfig = {
  mode: "production",
  target: "node",
  entry: {
    extension: "./src/vscode/extension.ts",
    server: "./src/lsp/server.ts",
    // Child process for "Validate Project Including World Data"; see src/vscode/WorldValidationProcess.ts.
    worldValidationWorker: "./src/vscode/worldValidationWorker.ts",
  },
  output: {
    filename: "core/[name].js",
    path: path.join(__dirname, "toolbuild", "vsc"),
    libraryTarget: "commonjs",
    devtoolModuleFilenameTemplate: "../../[resource-path]",
  },
  resolve: {
    mainFields: ["main", "module", "browser"],
    extensions: [".ts", ".js"], // support ts-files and js-files
    alias: {
      // provides alternate implementation for node module and source files
      // The UMD builds (picked by "main") use dynamic requires webpack cannot follow; use the ESM builds.
      "jsonc-parser$": path.join(__dirname, "node_modules", "jsonc-parser", "lib", "esm", "main.js"),
      "vscode-languageserver-types$": path.join(
        __dirname,
        "node_modules",
        "vscode-languageserver-types",
        "lib",
        "esm",
        "main.js"
      ),
      // esbuild-wasm's Node entry can't be bundled and spawns `node`, so esbuildLazy.ts runs the browser build instead.
      "esbuild-wasm$": path.join(__dirname, "src", "vscode", "esbuildLazy.ts"),
    },
  },
  // Directory patterns use [\\/] so every platform excludes the same files (Windows paths use "\").
  module: {
    // exifr loads Node built-ins (fs, zlib, http) through a computed require(name). Webpack turns that into an
    // empty context that throws, so every load logged "Couldn't load fs". Leave it unparsed so the bundle's
    // native require resolves the built-ins.
    noParse: /[\\/]node_modules[\\/]exifr[\\/]dist[\\/]/,
    rules: [
      knowledgeJsonRule,
      {
        // esbuildLazy.ts evaluates this text itself, with `self` scoped instead of global.
        test: /[\\/]esbuild-wasm[\\/]lib[\\/]browser\.js$/,
        type: "asset/source",
      },
      {
        test: /\.node$/,
        use: [
          {
            loader: "ignore-loader",
          },
        ],
      },
      {
        test: /\.js$/,
        exclude: [
          /node_modules/,
          /[\\/]toolbuild[\\/]/,
          /[\\/]debugoutput[\\/]/,
          /[\\/]jsnode[\\/]/,
          /[\\/]test[\\/]/,
          /[\\/]test-ex[\\/]/,
          /[\\/]test-extra[\\/]/,
          /gulp-/,
          /[\\/]out[\\/]/,
          /[\\/]image-js[\\/]/,
          /[\\/]build[\\/]/,
          /[\\/]scriptlibs[\\/]/,
          /[\\/]results[\\/]/,
          /[\\/]scenarios[\\/]/,
          /[\\/]res[\\/]/,
          /[\\/]public[\\/]/,
          /[\\/]ux[\\/]/,
          /[\\/]uxex[\\/]/,
          /[\\/]workers[\\/]/,
          /[\\/]UX[\\/]world[\\/]/,
          /[\\/]testshared[\\/]/,
          /[\\/]testweb[\\/]/,
          /[\\/]testmobile[\\/]/,
          /[\\/]testelectron[\\/]/,
          /[\\/]testperf[\\/]/,
          /[\\/]testreflow[\\/]/,
          /[\\/]testviewers[\\/]/,
          /[\\/]testvscweb[\\/]/,
          /[\\/]testa11y[\\/]/,
          /[\\/]test-ex[\\/]/,
          /[\\/]test-extra[\\/]/,
          /[\\/]test-longhaul[\\/]/,
          /CHANGELOG/,
        ],
      },
      {
        test: /\.ts$/,
        exclude: [
          /\.spec\.ts$/,
          /node_modules/,
          /[\\/]ux[\\/]/,
          /[\\/]uxex[\\/]/,
          /[\\/]toolbuild[\\/]/,
          /[\\/]debugoutput[\\/]/,
          /[\\/]jsnode[\\/]/,
          /[\\/]test[\\/]/,
          /[\\/]test-ex[\\/]/,
          /[\\/]test-extra[\\/]/,
          /gulp-/,
          /[\\/]scriptlibs[\\/]/,
          /[\\/]results[\\/]/,
          /[\\/]scenarios[\\/]/,
          /[\\/]public[\\/]/,
          /[\\/]dataformux[\\/]/,
          /[\\/]out[\\/]/,
          /[\\/]build[\\/]/,
          /[\\/]UX[\\/]world[\\/]/,
          /[\\/]testshared[\\/]/,
          /[\\/]testweb[\\/]/,
          /[\\/]testmobile[\\/]/,
          /[\\/]testelectron[\\/]/,
          /[\\/]testperf[\\/]/,
          /[\\/]testreflow[\\/]/,
          /[\\/]testviewers[\\/]/,
          /[\\/]testvscweb[\\/]/,
          /[\\/]testa11y[\\/]/,
          /[\\/]test-longhaul[\\/]/,
          /\.tsx$/,
          /CHANGELOG/,
        ],
        use: [
          {
            loader: "ts-loader",
            options: {
              configFile: "tsconfig.vsccore.json",
            },
          },
        ],
      },
    ],
  },
  plugins: [
    new webpack.ProvidePlugin({
      //process: "process/browser", // provide a shim for the global `process` variable
    }),
    new webpack.DefinePlugin({
      ENABLE_ANALYTICS: JSON.stringify(false),
      BUILD_TARGET: JSON.stringify("vscode-node"),
      BUILD_VERSION: JSON.stringify(packageJson.version),
      BUILD_DATE: JSON.stringify(new Date().toISOString()),
    }),
    new webpack.IgnorePlugin({
      resourceRegExp: /esbuild\.wasm$/,
    }),
  ],
  externals: {
    vscode: "commonjs vscode",
    playwright: "commonjs playwright",
    "playwright-core": "commonjs playwright-core",
    "@resvg/resvg-js": "commonjs @resvg/resvg-js",
  },
  performance: {
    hints: false,
  },
  cache: {
    type: "filesystem",
    cacheDirectory: path.join(__dirname, "node_modules", ".cache", "webpack-vsccore"),
    buildDependencies: {
      config: [__filename],
    },
  },
  devtool: "nosources-source-map", // create a source map that points to the original source file
  infrastructureLogging: {
    level: "log", // enables logging required for problem matchers
  },
};

module.exports = webExtensionConfig;
