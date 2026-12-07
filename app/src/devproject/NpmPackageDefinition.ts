// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import IFile from "../storage/IFile";
import { EventDispatcher, IEventHandler } from "ste-events";
import StorageUtilities from "../storage/StorageUtilities";
import Log from "../core/Log";
import Project from "../app/Project";
import { PackageJSON } from "@npm/types";

export const DevDependenciesDefault: Record<string, string> = {
  "@minecraft/core-build-tasks": "5.2.0",
  "@minecraft/creator-tools": "0.16.2",
  "eslint-plugin-minecraft-linting": "2.0.2",
  "source-map": "0.7.4",
  "ts-node": "10.9.1",
  typescript: "5.5.4",
};

export const ScriptsDefault: Record<string, string> = {
  lint: "just-scripts lint",
  build: "just-scripts build",
  "build:production": "just-scripts build --production",
  clean: "just-scripts clean",
  deploy: "npm run build && npx --package=@minecraft/creator-tools -- mct deploy env -i .",
  "local-deploy": "just-scripts local-deploy",
  mcaddon: "just-scripts mcaddon",
  "mcaddon:production": "just-scripts mcaddon --production",
  enablemcloopback:
    "CheckNetIsolation.exe LoopbackExempt -a -p=S-1-15-2-1958404141-86561845-1752920682-3514627264-368642714-62675701-733520436",
  enablemcpreviewloopback:
    "CheckNetIsolation.exe LoopbackExempt -a -p=S-1-15-2-424268864-5579737-879501358-346833251-474568803-887069379-4040235476",
  buildsnippets: "just-scripts buildSnippets",
};

export const DependenciesDefault: Record<string, string> = {
  "@minecraft/math": "2.4.1",
  "@minecraft/server": "2.11.0",
  "@minecraft/server-editor": "0.1.0-beta.1.26.60-stable",
  "@minecraft/server-ui": "2.3.0",
  "@minecraft/vanilla-data": "1.26.60",
};

export const OverridesDefault: { [name: string]: any } = {
  "@minecraft/math": {
    "@minecraft/server": "$@minecraft/server",
  },
  "@minecraft/server-editor": {
    "@minecraft/server": "$@minecraft/server",
  },
  "@minecraft/server-gametest": {
    "@minecraft/server": "$@minecraft/server",
  },
  "@minecraft/server-ui": {
    "@minecraft/server": "$@minecraft/server",
  },
};

export const PackageJsonDefault: PackageJSON = {
  name: "my-project",
  version: "0.1.0",
  description: "My Minecraft Addon Project",
  private: true,
  devDependencies: DevDependenciesDefault,
  scripts: ScriptsDefault,
  dependencies: DependenciesDefault,
  overrides: OverridesDefault,
} as PackageJSON;

export const SetupRequiredScripts: Record<string, string> = {
  lint: "just-scripts lint",
  build: "just-scripts build",
  clean: "just-scripts clean",
  deploy: "npm run build && npx --package=@minecraft/creator-tools -- mct deploy env -i .",
  "local-deploy": "just-scripts local-deploy",
  mcaddon: "just-scripts mcaddon",
};

export const SetupRequiredDependencies: Record<string, string> = {
  "@minecraft/server": DependenciesDefault["@minecraft/server"],
  "@minecraft/server-ui": DependenciesDefault["@minecraft/server-ui"],
};

export const NpmPackageSettingAllowList = [
  "name",
  "author",
  "dependencies",
  "devDependencies",
  "contributors",
  "license",
  "overrides",
  "version",
  "productName",
  "description",
  "private",
  "scripts",
];

/**
 * Strips semver range prefixes (^, ~, >=, etc.) from a version string,
 * returning an exact pinned version. This prevents uncontrolled automatic
 * upgrades when `npm install` is run.
 */
export function pinVersion(version: string): string {
  return version.replace(/^[~^>=<]+/, "");
}

/**
 * Strips semver range prefixes from every value in a dependency record.
 */
export function pinDependencies(deps: Record<string, string>): Record<string, string> {
  const pinned: Record<string, string> = {};
  for (const key of Object.keys(deps)) {
    pinned[key] = pinVersion(deps[key]);
  }
  return pinned;
}

export default class NpmPackageDefinition {
  private _file?: IFile;
  private _id?: string;
  private _isLoaded: boolean = false;

  public definition?: PackageJSON;

  private _onLoaded = new EventDispatcher<NpmPackageDefinition, NpmPackageDefinition>();

  public get isLoaded() {
    return this._isLoaded;
  }

  public get file() {
    return this._file;
  }

  public set file(newFile: IFile | undefined) {
    this._file = newFile;
  }

  public get onLoaded() {
    return this._onLoaded.asEvent();
  }

  public get description() {
    if (!this.definition) {
      return undefined;
    }

    return this.definition.description;
  }

  public get name() {
    if (this.definition) {
      return this.definition.name;
    }

    return undefined;
  }

  public get id() {
    return this._id;
  }

  public set id(newId: string | undefined) {
    this._id = newId;
  }

  static async ensureOnFile(file: IFile, loadHandler?: IEventHandler<NpmPackageDefinition, NpmPackageDefinition>) {
    let dt: NpmPackageDefinition | undefined;

    if (file.manager === undefined) {
      dt = new NpmPackageDefinition();

      dt.file = file;

      file.manager = dt;
    }

    if (file.manager !== undefined && file.manager instanceof NpmPackageDefinition) {
      dt = file.manager as NpmPackageDefinition;

      if (!dt.isLoaded && loadHandler) {
        dt.onLoaded.subscribe(loadHandler);
      }

      await dt.load();

      return dt;
    }

    return dt;
  }

  async persist(): Promise<boolean> {
    if (this._file === undefined) {
      return false;
    }

    Log.assert(this.definition !== null, "NPDP");

    if (this.definition) {
      return this._file.setObjectContentIfSemanticallyDifferent(this.definition);
    }

    return false;
  }

  async save() {
    if (this._file === undefined) {
      return;
    }

    if (await this.persist()) {
      await this._file.saveContent(false);
    }
  }

  async ensureMinContent(project: Project) {
    await this.load();

    if (!this.definition) {
      // clone so later edits to this project's definition never mutate the shared defaults
      this.definition = JSON.parse(JSON.stringify(PackageJsonDefault)) as PackageJSON;
    }

    await this.updateContent(project);
    await this.ensureStandardContent();
  }

  async updateContent(project: Project) {
    await this.load();

    if (!this.definition) {
      return;
    }

    // the storage name, so renaming the project doesn't rename its npm package
    this.definition.name = project.storageName;
    this.definition.description = project.description;
    this.definition.version = project.versionAsString;
  }

  async ensureStandardContent() {
    await this.load();

    if (!this.definition) {
      return;
    }

    if (this.definition.devDependencies) {
      let isValidDevDependencies = true;

      for (const devDepend in this.definition.devDependencies) {
        if (DevDependenciesDefault[devDepend] === undefined) {
          Log.debugAlert("Unexpected dev dependency '" + devDepend + "' found.");
          isValidDevDependencies = false;
        }
      }

      if (!isValidDevDependencies) {
        this.definition.devDependencies = DevDependenciesDefault;
      } else {
        this.definition.devDependencies = pinDependencies(this.definition.devDependencies);
      }
    }

    if (this.definition.dependencies) {
      let isValidDependencies = true;

      for (const dependencyName in this.definition.dependencies) {
        if (DependenciesDefault[dependencyName] === undefined) {
          Log.debugAlert("Unexpected dependency '" + dependencyName + "' found.");
          isValidDependencies = false;
        }
      }

      if (!isValidDependencies) {
        this.definition.dependencies = DependenciesDefault;
      } else {
        this.definition.dependencies = pinDependencies(this.definition.dependencies);
      }
    }

    if ((this.definition as any).overrides) {
      const overrides: { [name: string]: any } = (this.definition as any).overrides;

      let isOverrideValid = true;

      for (const overrideName in overrides) {
        if (OverridesDefault[overrideName] === undefined) {
          Log.debugAlert("Unexpected override '" + overrideName + "' found.");
          isOverrideValid = false;
        } else if (JSON.stringify(OverridesDefault[overrideName]) !== JSON.stringify(overrides[overrideName])) {
          Log.debugAlert(
            "Unexpected override '" +
              overrideName +
              "' is not in exepected form: " +
              JSON.stringify(overrides[overrideName])
          );
          isOverrideValid = false;
        }
      }

      if (!isOverrideValid) {
        (this.definition as any).overrides = JSON.parse(JSON.stringify(OverridesDefault));
      }
    }

    this.ensureRequiredOverrides();

    if (this.definition.scripts) {
      let isValidScripts = true;

      for (const scriptName in this.definition.scripts) {
        if (ScriptsDefault[scriptName] === undefined) {
          Log.debugAlert("Unexpected script '" + scriptName + "' found.");
          isValidScripts = false;
        } else if (this.definition.scripts[scriptName] !== ScriptsDefault[scriptName]) {
          Log.debugAlert("Script '" + scriptName + "' is in unexpected form: " + this.definition.scripts[scriptName]);
          isValidScripts = false;
        }
      }

      if (!isValidScripts) {
        this.definition.scripts = ScriptsDefault;
      }
    }

    for (const key in this.definition) {
      if (!NpmPackageSettingAllowList.includes(key)) {
        (this.definition as any)[key] = undefined;
        Log.debugAlert("Unexpected setting '" + key + "' found in package.json.");
      }
    }
  }

  /**
   * Adds any OverridesDefault entry whose package is a dependency but is missing from
   * "overrides". These packages peer-depend on prerelease @minecraft/server builds; the
   * override makes npm accept the stable @minecraft/server pinned at the root. Existing
   * overrides are left alone. Only added when @minecraft/server is itself a root
   * dependency, because "$@minecraft/server" refers to that root entry.
   */
  ensureRequiredOverrides(): boolean {
    const deps = this.definition?.dependencies;

    if (!this.definition || !deps || deps["@minecraft/server"] === undefined) {
      return false;
    }

    let overrides: { [name: string]: any } | undefined = (this.definition as any).overrides;
    let changed = false;

    for (const depName in deps) {
      const defaultOverride = OverridesDefault[depName];

      if (defaultOverride !== undefined && (overrides === undefined || overrides[depName] === undefined)) {
        if (overrides === undefined) {
          overrides = {};
          (this.definition as any).overrides = overrides;
        }

        overrides[depName] = JSON.parse(JSON.stringify(defaultOverride));
        changed = true;
      }
    }

    return changed;
  }

  async ensureSetupContent(bpTitle?: string): Promise<boolean> {
    await this.load();

    let changed = false;

    if (!this.definition) {
      this.definition = {
        name: "my-project",
        version: "0.1.0",
        description: "My Minecraft Addon Project",
        private: true,
      };
      changed = true;
    }

    if (bpTitle && (!this.definition.name || this.definition.name === "my-project")) {
      const slugified = bpTitle
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");

      if (slugified && slugified !== this.definition.name) {
        this.definition.name = slugified;
        changed = true;
      }
    }

    if (!this.definition.scripts) {
      this.definition.scripts = {};
    }

    for (const scriptName in SetupRequiredScripts) {
      if (!this.definition.scripts[scriptName]) {
        this.definition.scripts[scriptName] = SetupRequiredScripts[scriptName];
        changed = true;
      }
    }

    if (!this.definition.dependencies) {
      this.definition.dependencies = {};
    }

    for (const depName in SetupRequiredDependencies) {
      if (!this.definition.dependencies[depName]) {
        this.definition.dependencies[depName] = SetupRequiredDependencies[depName];
        changed = true;
      }
    }

    // Pin all dependency versions (strip ^ and ~ prefixes)
    for (const depName in this.definition.dependencies) {
      const pinned = pinVersion(this.definition.dependencies[depName]);
      if (pinned !== this.definition.dependencies[depName]) {
        this.definition.dependencies[depName] = pinned;
        changed = true;
      }
    }

    if (this.definition.devDependencies) {
      for (const depName in this.definition.devDependencies) {
        const pinned = pinVersion(this.definition.devDependencies[depName]);
        if (pinned !== this.definition.devDependencies[depName]) {
          this.definition.devDependencies[depName] = pinned;
          changed = true;
        }
      }
    }

    return changed;
  }

  async load() {
    if (this._file === undefined || this._isLoaded) {
      return;
    }

    if (this._file.isContentLoaded === false) {
      await this._file.loadContent();
    }

    if (this._file.content === null || this._file.content instanceof Uint8Array) {
      return;
    }

    this.id = this._file.name;

    this.definition = StorageUtilities.getJsonObject(this._file);

    this._isLoaded = true;
  }
}
