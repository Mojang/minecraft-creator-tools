// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import ProjectInfoItem from "../../ProjectInfoItem";
import IProjectInfoGenerator from "../../IProjectInfoGenerator";
import { InfoItemType } from "../../IInfoItemData";
import ProjectInfoSet from "../../ProjectInfoSet";
import Project from "../../../app/Project";
import ProjectItem from "../../../app/ProjectItem";
import { ProjectItemType } from "../../../app/IProjectItemData";
import StorageUtilities from "../../../storage/StorageUtilities";
import IFile from "../../../storage/IFile";
import { compareBedrockVersions, findDeprecatedComponent } from "../../../knowledge/BedrockKnowledge";
import {
  IBedrockKnowledge,
  IKnowledgeDeprecatedComponent,
  KnowledgeDefinitionKind,
} from "../../../knowledge/IBedrockKnowledge";
import {
  getComponentStoppedAt,
  getEventTriggerReplacementHook,
  getRemovedComponent,
  HOLIDAY_CREATOR_FEATURES_REMOVED_IN,
  isHolidayCreatorFeature,
} from "../../../minecraft/ComponentFormatHistory";
import {
  CheckFeatureDeprecationInfoGeneratorTest,
  CheckFeatureDeprecationValidationRules,
  DEPRECATED_BLOCKS,
  DEPRECATED_TEXTURES,
  DEPRECATED_TEXTURE_ENTRIES,
} from "./CheckFeatureDeprecationInfoData";
import { IValidationRuleProvider, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";

/***********
 * Generator for Checking Feature Deprecation
 *
 * Will check:
 *  * blocks.json for deprecated block overrides (fletching_table, smithing_table)
 *  * terrain_texture.json for deprecated texture entries
 *  * textures/blocks/ folder for deprecated textures
 *  * block, entity, and item definitions for components the engine marks deprecated. Which components are
 *    deprecated comes from the Bedrock Knowledge snapshot (engine JSON schemas). A component is flagged in a
 *    definition whose version (its format_version, or its pack's min_engine_version when it has none) is at
 *    least the one it's deprecated from: the engine's date, or, when the engine's oldest published schema
 *    already marks it, the earlier format_version where the format histories say it stopped working
 *    (ComponentFormatHistory.ts). A Holiday Creator Features component is also flagged when the pack's
 *    min_engine_version is at least the game version that removed the experiment, since no format_version
 *    brings it back there. With no version to go on, nothing is flagged.
 *
 * @see {@link ../../../../public/data/forms/mctoolsval/checkfeaturedeprecation.form.json} for topic definitions
 */

/**
 * True when a pack-relative texture path sits directly in the canonical
 * textures/blocks folder of the pack root or of a subpack root — the only
 * locations Minecraft reads vanilla block-texture overrides from.
 */
function isCanonicalBlocksTexturePath(packRelativePath: string) {
  const normalized = packRelativePath.replace(/\\/g, "/").toLowerCase();
  const folderPath = normalized.substring(0, normalized.lastIndexOf("/") + 1);

  return folderPath === "/textures/blocks/" || /^\/subpacks\/[^/]+\/textures\/blocks\/$/.test(folderPath);
}

/** Behavior pack definitions whose components the engine can deprecate, and the key that holds each one. */
const ComponentDefinitions: { [itemType: number]: { kind: KnowledgeDefinitionKind; rootKey: string } } = {
  [ProjectItemType.blockTypeBehavior]: { kind: "block", rootKey: "minecraft:block" },
  [ProjectItemType.entityTypeBehavior]: { kind: "entity", rootKey: "minecraft:entity" },
  [ProjectItemType.itemTypeBehavior]: { kind: "item", rootKey: "minecraft:item" },
};

/** A format_version or min_engine_version ("1.21.100" or [1, 21, 100]) as a dotted string; otherwise undefined. */
function versionString(value: unknown): string | undefined {
  if (typeof value === "string" && /^\d+(\.\d+){1,3}$/.test(value.trim())) {
    return value.trim();
  }

  if (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.length <= 4 &&
    value.every((part) => Number.isInteger(part) && part >= 0)
  ) {
    return value.join(".");
  }

  return undefined;
}

/** Every component name a definition uses: its components, block permutations, and entity component groups. */
function getComponentNames(kind: KnowledgeDefinitionKind, definition: any): Set<string> {
  const names = new Set<string>();
  const addNames = (components: unknown) => {
    if (components && typeof components === "object" && !Array.isArray(components)) {
      for (const name of Object.keys(components)) {
        names.add(name);
      }
    }
  };

  addNames(definition.components);

  if (kind === "block" && Array.isArray(definition.permutations)) {
    for (const permutation of definition.permutations) {
      addNames(permutation?.components);
    }
  }

  if (kind === "entity" && definition.component_groups && typeof definition.component_groups === "object") {
    for (const group of Object.values(definition.component_groups)) {
      addNames(group);
    }
  }

  return names;
}

/**
 * The min_engine_version of the behavior pack that holds a file. Its manifest is the outermost one above the
 * file that Creator Tools discovered as a behavior pack manifest, so a stray manifest.json nested inside the
 * pack doesn't count. Walking up the file's own folders keeps the lookup inside the archive that holds it.
 */
async function getPackMinEngineVersion(file: IFile, packManifests: ReadonlySet<IFile>): Promise<string | undefined> {
  let packManifest: IFile | undefined;

  for (let folder: typeof file.parentFolder | null = file.parentFolder; folder; folder = folder.parentFolder) {
    // In one folder, manifest.json wins over the legacy pack_manifest.json.
    packManifest =
      [folder.files["manifest.json"], folder.files["pack_manifest.json"]].find(
        (manifest): manifest is IFile => manifest !== undefined && packManifests.has(manifest)
      ) ?? packManifest;
  }

  if (!packManifest) {
    return undefined;
  }

  if (!packManifest.isContentLoaded) {
    await packManifest.loadContent();
  }

  return versionString(StorageUtilities.getJsonObject(packManifest)?.header?.min_engine_version);
}

/**
 * The format_version a component is deprecated from. The engine's date is exact when a schema lists the
 * component as current; otherwise it's the oldest published schema, and the format histories can date it
 * earlier.
 */
function getDeprecatedSince(kind: KnowledgeDefinitionKind, name: string, deprecation: IKnowledgeDeprecatedComponent) {
  const stoppedAt = getComponentStoppedAt(kind, name);

  if (
    stoppedAt &&
    compareBedrockVersions(stoppedAt, deprecation.sinceFormatVersion) < 0 &&
    (deprecation.currentUntilFormatVersion === undefined ||
      compareBedrockVersions(stoppedAt, deprecation.currentUntilFormatVersion) > 0)
  ) {
    return stoppedAt;
  }

  return deprecation.sinceFormatVersion;
}

/** An item's files: its own file and each version slice's file, labeled with the slice ("" for its own). */
function getDefinitionFiles(item: ProjectItem): { file: IFile; label: string }[] {
  const files: { file: IFile; label: string }[] = [];
  const add = (file: IFile | null | undefined, label: string) => {
    if (file && !files.some((existing) => existing.file === file)) {
      files.push({ file, label });
    }
  };

  for (const variant of item.getVariantList()) {
    add(variant.file, variant.label);
  }

  add(item.primaryFile, "");

  return files;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.substring(1);

function getDeprecationMessage(
  kind: KnowledgeDefinitionKind,
  name: string,
  deprecation: IKnowledgeDeprecatedComponent,
  sliceLabel: string
) {
  const kindLabel = capitalize(kind);
  const component = `${kindLabel} component ${name}${sliceLabel ? ` (in the ${sliceLabel} version of this file)` : ""}`;
  const hook = getEventTriggerReplacementHook(kind, name);

  if (hook) {
    // Some events only fire while the block also has the component that enables them.
    const enabledBy: { [hook: string]: string } = {
      onTick: " along with minecraft:tick, which sets how often it ticks",
      onEntityFallOn: " along with minecraft:entity_fall_on, which the event needs",
    };
    const tick = enabledBy[hook] ?? "";

    return `${component} is deprecated, and Minecraft no longer runs it. Move the behavior to a script: register ${
      kind === "item" ? "an" : "a"
    } ${kind} custom component that handles its ${hook} event, and add that component to this ${kind}${tick}.`;
  }

  // The removal advice applies only when no engine schema lists the component as current.
  const removed = deprecation.currentUntilFormatVersion === undefined ? getRemovedComponent(kind, name) : undefined;

  if (removed) {
    return `${component} is deprecated, and Minecraft no longer uses it. ${capitalize(removed.advice)}`;
  }

  return `${component} is deprecated: Minecraft may ignore it now or in a future version. Replace it with a supported component.`;
}

export default class CheckFeatureDeprecationInfoGenerator implements IProjectInfoGenerator, IValidationRuleProvider {
  id = "CHECKFEATUREDEPRECATION";
  title = "Feature Deprecation";

  readonly validationRules: readonly ValidationRuleDefinition[] = CheckFeatureDeprecationValidationRules;

  /** @param knowledge Where deprecated components come from; the active Bedrock Knowledge snapshot by default. */
  constructor(private readonly knowledge?: IBedrockKnowledge) {}

  summarize(info: any, infoSet: ProjectInfoSet) {
    info.deprecatedBlockOverride = infoSet.getSummedDataValue(
      this.id,
      CheckFeatureDeprecationInfoGeneratorTest.deprecatedBlockOverride
    );

    info.deprecatedTerrainTexture = infoSet.getSummedDataValue(
      this.id,
      CheckFeatureDeprecationInfoGeneratorTest.deprecatedTerrainTexture
    );

    info.deprecatedTexture = infoSet.getSummedDataValue(
      this.id,
      CheckFeatureDeprecationInfoGeneratorTest.deprecatedTexture
    );
  }

  async getDeprecatedComponentResults(
    item: ProjectItem,
    kind: KnowledgeDefinitionKind,
    rootKey: string,
    packManifests: () => ReadonlySet<IFile>
  ): Promise<ProjectInfoItem[]> {
    if (!item.isContentLoaded) {
      await item.loadContent();
    }

    const results: ProjectInfoItem[] = [];

    for (const { file, label } of getDefinitionFiles(item)) {
      if (!file.isContentLoaded) {
        await file.loadContent();
      }

      const json = StorageUtilities.getJsonObject(file);
      const definition = json?.[rootKey];

      if (!definition || typeof definition !== "object") {
        continue;
      }

      // Read only when a deprecated component is found: it can load the pack manifest.
      let minEngineVersion: Promise<string | undefined> | undefined;
      const getMinEngineVersion = () => (minEngineVersion ??= getPackMinEngineVersion(file, packManifests()));
      const formatVersion = versionString(json.format_version);

      for (const name of getComponentNames(kind, definition)) {
        const deprecation = findDeprecatedComponent(kind, name, this.knowledge);

        if (!deprecation) {
          continue;
        }

        const definitionVersion = formatVersion ?? (await getMinEngineVersion());
        let applies =
          definitionVersion !== undefined &&
          compareBedrockVersions(definitionVersion, getDeprecatedSince(kind, name, deprecation)) >= 0;

        if (!applies && isHolidayCreatorFeature(kind, name)) {
          const packVersion = await getMinEngineVersion();
          applies =
            packVersion !== undefined && compareBedrockVersions(packVersion, HOLIDAY_CREATOR_FEATURES_REMOVED_IN) >= 0;
        }

        if (!applies) {
          continue;
        }

        // A version slice's finding stays on the item, so it opens in editors and survives worker
        // serialization; the message names the slice.
        results.push(
          new ProjectInfoItem(
            InfoItemType.warning,
            this.id,
            CheckFeatureDeprecationInfoGeneratorTest.deprecatedComponent,
            getDeprecationMessage(kind, name, deprecation, label),
            item,
            name
          )
        );
      }
    }

    return results;
  }

  async generate(project: Project): Promise<ProjectInfoItem[]> {
    const items: ProjectInfoItem[] = [];
    const projItems = project.getItemsCopy();

    // Every behavior pack manifest file, including each version slice's.
    let packManifests: Set<IFile> | undefined;
    const getPackManifests = () =>
      (packManifests ??= new Set(
        projItems
          .filter((item) => item.itemType === ProjectItemType.behaviorPackManifestJson)
          .flatMap((item) => getDefinitionFiles(item).map((entry) => entry.file))
      ));

    for (const item of projItems) {
      const componentDefinition = ComponentDefinitions[item.itemType];

      if (componentDefinition) {
        items.push(
          ...(await this.getDeprecatedComponentResults(
            item,
            componentDefinition.kind,
            componentDefinition.rootKey,
            getPackManifests
          ))
        );
        continue;
      }

      if (item.name === "blocks.json") {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }

        if (!item.primaryFile) {
          continue;
        }

        if (!item.primaryFile.isContentLoaded) {
          await item.primaryFile.loadContent();
        }

        const content = item.primaryFile.content;
        if (!content || typeof content !== "string") {
          continue;
        }

        try {
          const parsedContent = StorageUtilities.getJsonObject(item.primaryFile);
          if (parsedContent) {
            for (const deprecatedBlock of DEPRECATED_BLOCKS) {
              if (parsedContent[deprecatedBlock]) {
                items.push(
                  new ProjectInfoItem(
                    InfoItemType.warning,
                    this.id,
                    CheckFeatureDeprecationInfoGeneratorTest.deprecatedBlockOverride,
                    `Entity [${deprecatedBlock}] will be affected in an upcoming client update.`,
                    item,
                    deprecatedBlock
                  )
                );
              }
            }
          }
        } catch (error) {
          items.push(
            new ProjectInfoItem(
              InfoItemType.warning,
              this.id,
              CheckFeatureDeprecationInfoGeneratorTest.jsonParseError,
              `Failed to parse JSON for entity. Error: ${error}`,
              item
            )
          );
        }
      }

      if (item.name === "terrain_texture.json") {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }

        if (!item.primaryFile) {
          continue;
        }

        if (!item.primaryFile.isContentLoaded) {
          await item.primaryFile.loadContent();
        }

        const content = item.primaryFile.content;
        if (!content || typeof content !== "string") {
          continue;
        }

        const parsedContent = StorageUtilities.getJsonObject(item.primaryFile);
        try {
          if (parsedContent) {
            for (const deprecatedTexture of DEPRECATED_TEXTURE_ENTRIES) {
              if (parsedContent.texture_data[deprecatedTexture]) {
                items.push(
                  new ProjectInfoItem(
                    InfoItemType.warning,
                    this.id,
                    CheckFeatureDeprecationInfoGeneratorTest.deprecatedTerrainTexture,
                    `Entity [${deprecatedTexture}] will be affected in an upcoming client update.`,
                    item,
                    deprecatedTexture
                  )
                );
              }
            }
          }
        } catch (error) {
          items.push(
            new ProjectInfoItem(
              InfoItemType.warning,
              this.id,
              CheckFeatureDeprecationInfoGeneratorTest.jsonParseError,
              `Failed to parse JSON for entity. Error: ${error}`,
              item
            )
          );
        }
      }

      if (DEPRECATED_TEXTURES.includes(item.name)) {
        if (!item.isContentLoaded) {
          await item.loadContent();
        }

        // Only textures at the canonical pack- or subpack-relative
        // textures/blocks location override vanilla block textures; a custom
        // texture whose parent folder merely happens to be named "blocks"
        // (e.g. textures/harness/blocks/) does not.
        const packRelativePath = await item.getPackRelativePath();

        if (packRelativePath && isCanonicalBlocksTexturePath(packRelativePath)) {
          items.push(
            new ProjectInfoItem(
              InfoItemType.warning,
              this.id,
              CheckFeatureDeprecationInfoGeneratorTest.deprecatedTexture,
              `Texture [${item.name}] will be affected in an upcoming client update. Please resubmit with no modifications to this texture.`,
              item,
              item.name
            )
          );
        }
      }
    }

    return items;
  }
}
