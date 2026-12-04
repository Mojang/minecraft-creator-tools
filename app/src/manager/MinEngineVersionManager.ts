// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import ProjectInfoItem from "../info/ProjectInfoItem";
import Project from "../app/Project";
import ProjectItem from "../app/ProjectItem";
import IProjectInfoGenerator from "../info/IProjectInfoGenerator";
import { ProjectItemType } from "../app/IProjectItemData";
import IInfoItemData, { InfoItemType } from "../info/IInfoItemData";
import BehaviorManifestDefinition from "../minecraft/BehaviorManifestDefinition";
import Database from "../minecraft/Database";
import IProjectUpdater from "../updates/IProjectUpdater";
import ProjectUpdateResult from "../updates/ProjectUpdateResult";
import ResourceManifestDefinition from "../minecraft/ResourceManifestDefinition";
import { UpdateResultType } from "../updates/IUpdateResult";
import { IProjectInfoTopicData } from "../info/IProjectInfoGeneratorBase";
import ProjectInfoSet from "../info/ProjectInfoSet";
import ContentIndex from "../core/ContentIndex";
import SkinManifestDefinition from "../minecraft/SkinManifestDefinition";
import WorldTemplateManifestDefinition from "../minecraft/WorldTemplateManifestDefinition";
import PersonaManifestDefinition from "../minecraft/PersonaManifestDefinition";
import ProjectItemUtilities from "../app/ProjectItemUtilities";
import SemanticVersion from "../core/versioning/SemanticVersion";
import { isMinorVersionTooOld, shouldReplaceManifestVersion } from "../core/versioning/MinecraftVersionRules";
import StorageUtilities from "../storage/StorageUtilities";
import { IValidationRuleProvider, ValidationRuleDefinition } from "../info/tests/ValidationRuleDefinition";
import { MinEngineVersionValidationRules } from "./MinEngineVersionManagerData";
import { findVersionedCommandFile } from "./EngineVersionCommandGuard";

/**
 * Validates and updates min_engine_version settings in pack manifests.
 *
 * A behavior pack's min_engine_version also sets the command version its commands run at, so this
 * never raises it for a pack that has commands (EngineVersionCommandGuard). Its older-version
 * findings for such a pack say so instead of suggesting the update, and the updater skips it.
 *
 * @see {@link ../../../public/data/forms/mctoolsval/minenginever.form.json} for topic definitions
 */
export enum MinEngineVersionManagerTest {
  behaviorPackMinEngineVersion = 100,
  behaviorPackMinEngineVersionMajorLowerThanCurrent = 110,
  behaviorPackMinEngineVersionMajorHigherThanCurrent = 111,
  behaviorPackMinEngineVersionMinorLowerThanCurrent = 120,
  behaviorPackMinEngineVersionMinorHigherThanCurrent = 121,
  behaviorPackMinEngineVersionPatchLowerThanCurrent = 130,
  behaviorPackMinEngineVersionPatchHigherThanCurrent = 131,
  noPackManifestFound = 180,
  versionProcessingErrorsFound = 181,
  resourcePackMinEngineVersion = 200,
  resourcePackMinEngineVersionMajorLowerThanCurrent = 210,
  resourcePackMinEngineVersionMajorHigherThanCurrent = 211,
  resourcePackMinEngineVersionMinorLowerThanCurrent = 220,
  resourcePackMinEngineVersionMinorHigherThanCurrent = 221,
  resourcePackMinEngineVersionPatchLowerThanCurrent = 230,
  resourcePackMinEngineVersionPatchHigherThanCurrent = 231,
  retrieveLatestMinecraftVersion = 500,
  parseLatestMinecraftVersion = 501,
}

/**
 * Appended to a behavior pack's older (or newer) min_engine_version finding when the pack has
 * commands, so every report names the file. ValidationOutput recognizes it to word the finding.
 */
export function engineVersionCommandsNote(commandFile: string, change: "raise" | "lower" = "raise") {
  return (
    "This pack has commands (in " +
    commandFile +
    "), and min_engine_version also sets the command version they run at, so " +
    (change === "raise" ? "raising" : "lowering") +
    " it can change what they do. Update the commands for the new version and " +
    change +
    " min_engine_version by hand in the same change, since commands written for one command version may not load " +
    "at another, then playtest them."
  );
}

const HELD_FOR_COMMANDS_RULES = new Set<number>([
  MinEngineVersionManagerTest.behaviorPackMinEngineVersionMajorLowerThanCurrent,
  MinEngineVersionManagerTest.behaviorPackMinEngineVersionMajorHigherThanCurrent,
  MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorLowerThanCurrent,
  MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorHigherThanCurrent,
]);

/**
 * Whether this is a behavior pack min_engine_version finding for a pack that has commands, so
 * nothing should offer to change it. The finding's content field names the first file with commands.
 */
export function isEngineVersionHeldForCommands(item: IInfoItemData): boolean {
  return (
    item.gId === "MINENGINEVER" && HELD_FOR_COMMANDS_RULES.has(item.gIx) && typeof item.c === "string" && item.c !== ""
  );
}

/** The first three parts of a manifest version in array ([1, 21, 0]) or string ("1.21.0") form. */
function manifestVersionParts(version: unknown): number[] | undefined {
  if (Array.isArray(version) && version.length >= 3 && version.slice(0, 3).every((n) => typeof n === "number")) {
    return version.slice(0, 3);
  }
  const match = typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)/.exec(version) : null;
  return match ? [parseInt(match[1]), parseInt(match[2]), parseInt(match[3])] : undefined;
}

function compareVersionParts(a: number[], b: number[]) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export default class MinEngineVersionManager implements IProjectInfoGenerator, IProjectUpdater, IValidationRuleProvider {
  id = "MINENGINEVER";
  title = "Min Engine Version";

  readonly validationRules: readonly ValidationRuleDefinition[] = MinEngineVersionValidationRules;

  performPlatformVersionValidations: boolean = false;

  getTopicData(topicId: number): IProjectInfoTopicData | undefined {
    const updateMinEngineVersion = {
      updaterId: this.id,
      updaterIndex: 1,
      action: "Set min_engine_version to latest version.",
    };

    switch (topicId) {
      case MinEngineVersionManagerTest.behaviorPackMinEngineVersion:
        return {
          title: "Behavior Pack Min Engine Version Defined",
        };

      case MinEngineVersionManagerTest.behaviorPackMinEngineVersionMajorLowerThanCurrent:
        return {
          title: "Behavior Pack Min Engine Version Major Version Lower than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.behaviorPackMinEngineVersionMajorHigherThanCurrent:
        return {
          title: "Behavior Pack Min Engine Version Major Version Higher than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorLowerThanCurrent:
        return {
          title: "Behavior Pack Min Engine Version Minor Version Lower than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorHigherThanCurrent:
        return {
          title: "Behavior Pack Min Engine Version Minor Version Higher than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.behaviorPackMinEngineVersionPatchLowerThanCurrent:
        return {
          title: "Behavior Pack Min Engine Version Patch Version Lower than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.behaviorPackMinEngineVersionPatchHigherThanCurrent:
        return {
          title: "Behavior Pack Min Engine Version Patch Version Higher than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.resourcePackMinEngineVersion:
        return {
          title: "Resource Pack Min Engine Version Defined",
        };

      case MinEngineVersionManagerTest.resourcePackMinEngineVersionMajorLowerThanCurrent:
        return {
          title: "Resource Pack Min Engine Version Major Version Lower than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.resourcePackMinEngineVersionMajorHigherThanCurrent:
        return {
          title: "Resource Pack Min Engine Version Major Version Higher than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.resourcePackMinEngineVersionMinorLowerThanCurrent:
        return {
          title: "Resource Pack Min Engine Version Minor Version Lower than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.resourcePackMinEngineVersionMinorHigherThanCurrent:
        return {
          title: "Resource Pack Min Engine Version Minor Version Higher than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.resourcePackMinEngineVersionPatchLowerThanCurrent:
        return {
          title: "Resource Pack Min Engine Version Patch Version Lower than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.resourcePackMinEngineVersionPatchHigherThanCurrent:
        return {
          title: "Resource Pack Min Engine Version Patch Version Higher than Current",
          updaters: [updateMinEngineVersion],
        };

      case MinEngineVersionManagerTest.retrieveLatestMinecraftVersion:
        return {
          title: "Retrieve Latest Minecraft Version",
        };

      case MinEngineVersionManagerTest.parseLatestMinecraftVersion:
        return {
          title: "Parse Latest Minecraft Version",
        };
    }
    return {
      title: topicId.toString(),
    };
  }

  getUpdaterData(updaterId: number) {
    return {
      title: updaterId.toString(),
    };
  }

  summarize(info: any, infoSet: ProjectInfoSet) {}

  /**
   * A behavior pack min_engine_version finding that the updater would fix by changing the version.
   * When the pack has commands, the message ends with engineVersionCommandsNote and the content
   * field names the first file with commands.
   */
  private async _behaviorPackVersionItem(
    itemType: InfoItemType,
    index: MinEngineVersionManagerTest,
    message: string,
    pi: ProjectItem,
    change: "raise" | "lower"
  ) {
    const commandFile = pi.primaryFile ? await findVersionedCommandFile(pi.primaryFile.parentFolder) : undefined;

    return new ProjectInfoItem(
      itemType,
      this.id,
      index,
      commandFile ? message + ". " + engineVersionCommandsNote(commandFile, change) : message,
      pi,
      undefined,
      undefined,
      commandFile
    );
  }

  async generate(project: Project, contentIndex: ContentIndex): Promise<ProjectInfoItem[]> {
    const infoItems: ProjectInfoItem[] = [];

    const ver = await Database.getLatestVersionInfo(project.effectiveTrack);
    let foundBpManifest = false;
    let foundRpManifest = false;
    let foundSpManifest = false;
    let foundWorldTemplateManifest = false;
    let foundPersonaManifest = false;

    if (!ver) {
      infoItems.push(
        new ProjectInfoItem(
          InfoItemType.internalProcessingError,
          this.id,
          MinEngineVersionManagerTest.retrieveLatestMinecraftVersion,
          "Could not retrieve version."
        )
      );
      return infoItems;
    }

    const verSplit = ver.split(".");
    if (verSplit.length < 3 || verSplit.length > 4) {
      infoItems.push(
        new ProjectInfoItem(
          InfoItemType.internalProcessingError,
          this.id,
          MinEngineVersionManagerTest.parseLatestMinecraftVersion,
          "Could not process latest product version.",
          undefined,
          ver
        )
      );
      return infoItems;
    }

    const verShort = verSplit[0] + "." + verSplit[1] + "." + verSplit[2];

    const itemsCopy = project.getItemsCopy();

    for (let i = 0; i < itemsCopy.length; i++) {
      const pi = itemsCopy[i];

      if (pi.itemType === ProjectItemType.behaviorPackManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          foundBpManifest = true;
          const bpManifest = await BehaviorManifestDefinition.ensureOnFile(pi.primaryFile);

          if (bpManifest) {
            if (
              !bpManifest.definition ||
              !bpManifest.definition.header ||
              !bpManifest.definition.header.min_engine_version
            ) {
              infoItems.push(
                new ProjectInfoItem(
                  InfoItemType.error,
                  this.id,
                  MinEngineVersionManagerTest.behaviorPackMinEngineVersion,
                  "Behavior pack manifest does not define a header/min_engine_version.",
                  pi
                )
              );
            } else {
              infoItems.push(
                new ProjectInfoItem(
                  InfoItemType.info,
                  this.id,
                  600 + (pi.itemType as number),
                  ProjectItemUtilities.getDescriptionForType(pi.itemType) + " min_engine_version",
                  pi,
                  bpManifest.minEngineVersion
                )
              );

              const sv = SemanticVersion.from(bpManifest.definition.header.min_engine_version);

              if (sv) {
                const bpVer = sv.asArray();

                if (bpVer[0] < parseInt(verSplit[0])) {
                  infoItems.push(
                    await this._behaviorPackVersionItem(
                      this.performPlatformVersionValidations ? InfoItemType.error : InfoItemType.recommendation,
                      MinEngineVersionManagerTest.behaviorPackMinEngineVersionMajorLowerThanCurrent,
                      "Behavior pack manifest (" +
                        bpVer.join(".") +
                        ") has a lower major version number compared to the expected version (" +
                        verShort +
                        ")",
                      pi,
                      "raise"
                    )
                  );
                } else if (bpVer[0] > parseInt(verSplit[0])) {
                  infoItems.push(
                    await this._behaviorPackVersionItem(
                      InfoItemType.error,
                      MinEngineVersionManagerTest.behaviorPackMinEngineVersionMajorHigherThanCurrent,
                      "Behavior pack manifest (" +
                        bpVer.join(".") +
                        ") has a higher major version number compared to the expected version (" +
                        verShort +
                        ")",
                      pi,
                      "lower"
                    )
                  );
                } else if (isMinorVersionTooOld(parseInt(verSplit[0]), parseInt(verSplit[1]), bpVer[1])) {
                  infoItems.push(
                    await this._behaviorPackVersionItem(
                      this.performPlatformVersionValidations ? InfoItemType.error : InfoItemType.recommendation,
                      MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorLowerThanCurrent,
                      "Behavior pack manifest (" +
                        bpVer.join(".") +
                        ") has a lower minor version number compared to the expected version (" +
                        verShort +
                        ") or its previous minor version",
                      pi,
                      "raise"
                    )
                  );
                } else if (bpVer[1] > parseInt(verSplit[1])) {
                  infoItems.push(
                    await this._behaviorPackVersionItem(
                      InfoItemType.error,
                      MinEngineVersionManagerTest.behaviorPackMinEngineVersionMinorHigherThanCurrent,
                      "Behavior pack manifest (" +
                        bpVer.join(".") +
                        ") has a higher minor version number compared to the expected version (" +
                        verShort +
                        ")",
                      pi,
                      "lower"
                    )
                  );
                }
              }
            }
          }
        }
      } else if (pi.itemType === ProjectItemType.resourcePackManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          const rpManifest = await ResourceManifestDefinition.ensureOnFile(pi.primaryFile);
          if (rpManifest) {
            foundRpManifest = true;
            if (
              !rpManifest.definition ||
              !rpManifest.definition.header ||
              !rpManifest.definition.header.min_engine_version
            ) {
              infoItems.push(
                new ProjectInfoItem(
                  InfoItemType.error,
                  this.id,
                  MinEngineVersionManagerTest.resourcePackMinEngineVersion,
                  "Resource pack manifest does not define a header/min_engine_version.",
                  pi
                )
              );
            } else {
              infoItems.push(
                new ProjectInfoItem(
                  InfoItemType.info,
                  this.id,
                  600 + (pi.itemType as number),
                  ProjectItemUtilities.getDescriptionForType(pi.itemType) + " format_version",
                  pi,
                  rpManifest.minEngineVersion
                )
              );

              const sv = SemanticVersion.from(rpManifest.definition.header.min_engine_version);

              if (sv) {
                const rpVer = sv.asArray();

                if (rpVer[0] < parseInt(verSplit[0])) {
                  infoItems.push(
                    new ProjectInfoItem(
                      InfoItemType.error,
                      this.id,
                      MinEngineVersionManagerTest.resourcePackMinEngineVersionMajorLowerThanCurrent,
                      "Resource pack manifest (" +
                        rpVer.join(".") +
                        ") has a lower major version number compared to the expected version (" +
                        verShort +
                        ")",
                      pi
                    )
                  );
                } else if (rpVer[0] > parseInt(verSplit[0])) {
                  infoItems.push(
                    new ProjectInfoItem(
                      InfoItemType.error,
                      this.id,
                      MinEngineVersionManagerTest.resourcePackMinEngineVersionMajorHigherThanCurrent,
                      "Resource pack manifest (" +
                        rpVer.join(".") +
                        ") has a higher major version number compared to the expected version (" +
                        verShort +
                        ")",
                      pi
                    )
                  );
                } else if (isMinorVersionTooOld(parseInt(verSplit[0]), parseInt(verSplit[1]), rpVer[1])) {
                  infoItems.push(
                    new ProjectInfoItem(
                      this.performPlatformVersionValidations ? InfoItemType.error : InfoItemType.recommendation,
                      this.id,
                      MinEngineVersionManagerTest.resourcePackMinEngineVersionMinorLowerThanCurrent,
                      "Resource pack manifest (" +
                        rpVer.join(".") +
                        ") has a lower minor version number compared to the expected version (" +
                        verShort +
                        ") or its previous minor version",
                      pi
                    )
                  );
                } else if (rpVer[1] > parseInt(verSplit[1])) {
                  infoItems.push(
                    new ProjectInfoItem(
                      InfoItemType.error,
                      this.id,
                      MinEngineVersionManagerTest.resourcePackMinEngineVersionMinorHigherThanCurrent,
                      "Resource pack manifest (" +
                        rpVer.join(".") +
                        ") has a higher minor version number compared to the expected version (" +
                        verShort +
                        ")",
                      pi
                    )
                  );
                }
              }
            }
          }
        }
      } else if (pi.itemType === ProjectItemType.skinPackManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          const spManifest = await SkinManifestDefinition.ensureOnFile(pi.primaryFile);

          if (spManifest) {
            foundSpManifest = true;
          }
        }
      } else if (pi.itemType === ProjectItemType.worldTemplateManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          const wtManifest = await WorldTemplateManifestDefinition.ensureOnFile(pi.primaryFile);

          if (wtManifest) {
            foundWorldTemplateManifest = true;
          }
        }
      } else if (pi.itemType === ProjectItemType.personaManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          const paManifest = await PersonaManifestDefinition.ensureOnFile(pi.primaryFile);

          if (paManifest) {
            foundPersonaManifest = true;
          }
        }
      }
    }

    if (
      !foundBpManifest &&
      !foundRpManifest &&
      !foundSpManifest &&
      !foundWorldTemplateManifest &&
      !foundPersonaManifest
    ) {
      infoItems.push(
        new ProjectInfoItem(
          InfoItemType.error,
          this.id,
          MinEngineVersionManagerTest.noPackManifestFound,
          "No resource/behavior/skin pack manifest or world template manifest was found."
        )
      );
    }

    return infoItems;
  }

  async update(project: Project, updateId: number): Promise<ProjectUpdateResult[]> {
    const results: ProjectUpdateResult[] = [];

    switch (updateId) {
      case 1:
        const localResults = await this.updateMinEngineVersionToLatestVersion(project);

        results.push(...localResults);
        break;
    }

    return results;
  }

  getUpdateIds() {
    return [1];
  }

  /**
   * Sets min_engine_version in behavior and resource pack manifests to the latest Minecraft
   * version. Changes are made in memory only; callers save the files (`mct fix` writes them,
   * editors save the project). Returns one result per manifest whose content changed, plus a
   * `skipped` result for each behavior pack it left alone because the pack has commands.
   *
   * @param options.keepNewerVersions Leave manifests that are newer than the latest version
   *   alone, so a stale target (such as the fallback used when the version lookup fails) can't
   *   lower them.
   * @param options.preserveComments Reparse each manifest with its comments first, so writing
   *   it keeps them. This replaces the manifest's definition object.
   */
  async updateMinEngineVersionToLatestVersion(
    project: Project,
    options: { keepNewerVersions?: boolean; preserveComments?: boolean } = {}
  ) {
    const results: ProjectUpdateResult[] = [];

    const ver = await Database.getLatestVersionInfo(project.effectiveTrack);

    if (!ver) {
      results.push(
        new ProjectUpdateResult(UpdateResultType.internalProcessingError, this.id, 199, "Could not retrieve version.")
      );

      return results;
    }

    const verSplit = ver.split(".");
    if (verSplit.length < 3 || verSplit.length > 4) {
      results.push(
        new ProjectUpdateResult(
          UpdateResultType.internalProcessingError,
          this.id,
          200,
          "Could not retrieve latest product version.",
          undefined,
          ver
        )
      );
      return results;
    }

    const major = parseInt(verSplit[0]);
    const minor = parseInt(verSplit[1]);
    const patch = parseInt(verSplit[2]);

    const itemsCopy = project.getItemsCopy();

    for (let i = 0; i < itemsCopy.length; i++) {
      const pi = itemsCopy[i];

      if (pi.itemType === ProjectItemType.behaviorPackManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          const bpManifest = await BehaviorManifestDefinition.ensureOnFile(pi.primaryFile);

          if (options.preserveComments) {
            await bpManifest?.load(true);
          }

          // Skip manifests with no header, including ones that failed to parse. Setting the version
          // would otherwise generate a header (or a whole manifest) and overwrite the user's file.
          if (bpManifest?.definition?.header) {
            const mev = bpManifest.minEngineVersion;

            if (shouldReplaceManifestVersion(mev, [major, minor, patch], options.keepNewerVersions)) {
              // A string version equal to the target only gets its form normalized, which doesn't
              // change the command version, so only a real version change is held for commands.
              const target = [major, minor, patch];
              const current = manifestVersionParts(mev);
              const comparison = current ? compareVersionParts(current, target) : -1;
              const commandFile =
                comparison !== 0 ? await findVersionedCommandFile(pi.primaryFile.parentFolder) : undefined;

              if (commandFile) {
                results.push(
                  new ProjectUpdateResult(
                    UpdateResultType.skipped,
                    this.id,
                    202,
                    "Kept behavior pack min_engine_version " +
                      (current ? "at '" + current.join(".") + "'" : mev === undefined ? "unset" : "as is") +
                      " because the pack has commands (in " +
                      commandFile +
                      "), which run at the command version it sets. Update the commands for " +
                      target.join(".") +
                      " and " +
                      (comparison > 0 ? "lower" : "raise") +
                      " min_engine_version by hand in the same change, since commands written for one command " +
                      "version may not load at another, then playtest them.",
                    pi,
                    commandFile
                  )
                );
                continue;
              }

              bpManifest.setMinEngineVersion([major, minor, patch], project);

              const changed = options.preserveComments
                ? StorageUtilities.setJsonObjectWithComments(pi.primaryFile, bpManifest.definition)
                : bpManifest.persist();

              if (changed) {
                results.push(
                  new ProjectUpdateResult(
                    UpdateResultType.updatedFile,
                    this.id,
                    200,
                    "Updated behavior pack min_engine_version to '" + major + "." + minor + "." + patch + "'.",
                    pi,
                    ver
                  )
                );
              }
            }
          }
        }
      }

      if (pi.itemType === ProjectItemType.resourcePackManifestJson) {
        if (!pi.isContentLoaded) {
          await pi.loadContent();
        }

        if (pi.primaryFile) {
          const rpManifest = await ResourceManifestDefinition.ensureOnFile(pi.primaryFile);

          if (options.preserveComments) {
            await rpManifest?.load(true);
          }

          if (rpManifest?.definition?.header) {
            const mev = rpManifest.minEngineVersion;

            if (shouldReplaceManifestVersion(mev, [major, minor, patch], options.keepNewerVersions)) {
              rpManifest.setMinEngineVersion([major, minor, patch], project);

              const changed = options.preserveComments
                ? StorageUtilities.setJsonObjectWithComments(pi.primaryFile, rpManifest.definition)
                : rpManifest.persist();

              if (changed) {
                results.push(
                  new ProjectUpdateResult(
                    UpdateResultType.updatedFile,
                    this.id,
                    201,
                    "Updated resource pack min_engine_version to '" + major + "." + minor + "." + patch + "'.",
                    pi,
                    ver
                  )
                );
              }
            }
          }
        }
      }
    }

    return results;
  }
}
