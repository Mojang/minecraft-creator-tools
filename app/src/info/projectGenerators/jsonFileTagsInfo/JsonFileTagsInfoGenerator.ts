// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import ProjectInfoItem from "../../ProjectInfoItem";
import Project from "../../../app/Project";
import IProjectInfoGenerator from "../../IProjectInfoGenerator";
import { InfoItemType } from "../../IInfoItemData";
import IFolder from "../../../storage/IFolder";
import StorageUtilities from "../../../storage/StorageUtilities";
import IFile from "../../../storage/IFile";
import ZipStorage from "../../../storage/ZipStorage";
import ProjectInfoSet from "../../ProjectInfoSet";
import ContentIndex, { AnnotationCategory } from "../../../core/ContentIndex";
import { JsonFileTagsInfoGeneratorTest } from "./JsonFileTagsInfoData";

export { JsonFileTagsInfoGeneratorTest };

const tagAllowList = ["render_method", "min_difficulty", "cause", "effect_name", "entity_type", "event_name"];
const numericAllowList: string[] = ["max_stack_size"];
const boolAllowList: string[] = ["fire_immune", "burns_in_daylight", "hand_equipped", "stacked_by_data"];

const inspectTagList: string[] = [
  "minecraft:behavior.follow_mob",
  "minecraft:behavior.float_wander",
  "minecraft:behavior.tempt",
];

const REPLACE_BIOMES_COMPONENT = "minecraft:replace_biomes";

/**
 * Extracts and aggregates content tags from JSON definition files.
 *
 * The per-file feature sets (`fs.entityComponents`, `fs.biomeComponents`,
 * ...) and the summary lists built from them in `summarize`
 * (`info.entityTypeComponents`, `info.biomeBehaviorTypeComponents`, ...)
 * are part of the report contract downstream consumers index. Auger
 * reads the summary lists only, as facets on its Offers search index, so
 * a token that appears there is what makes a feature searchable across
 * published content. Tokens are the component ids as JSON keys
 * (`minecraft:replace_biomes` becomes `minecraftReplaceBiomes`), and
 * renaming one would orphan every stored report, so the `minecraft:`
 * prefix is never stripped in practice even where `summarize` tries to.
 *
 * Usage versus declaration: a biome that declares `minecraft:replace_biomes`
 * with nothing to replace (no `replacements`, an empty list, or entries
 * with no `targets`) is not reported as using the feature; it is counted
 * under `biomeComponentsDeclaredWithoutUse` on the file instead so the
 * declaration is still visible. The schema rejects such content anyway,
 * so published packs are not expected to hit this path.
 *
 * @see {@link ../../../../public/data/forms/mctoolsval/jsontags.form.json} for topic definitions
 * @see {@link ../../../../public/data/forms/info_set/info.form.json} for the summary fields
 */
export default class JsonFileTagsInfoGenerator implements IProjectInfoGenerator {
  id = "JSONTAGS";
  title = "JSON Tags";
  canAlwaysProcess = true;

  async generate(project: Project, contentIndex: ContentIndex): Promise<ProjectInfoItem[]> {
    const items: ProjectInfoItem[] = [];

    if (project.projectFolder) {
      await this.generateFromFolder(project, project.projectFolder, items, contentIndex);
    }

    return items;
  }

  summarize(info: any, infoSet: ProjectInfoSet) {
    const entityTypeComponents = infoSet.getItems(this.id, JsonFileTagsInfoGeneratorTest.entityType);
    const blockTypeComponents = infoSet.getItems(this.id, JsonFileTagsInfoGeneratorTest.blockType);
    const itemTypeComponents = infoSet.getItems(this.id, JsonFileTagsInfoGeneratorTest.itemType);
    const biomeBehaviorTypeComponents = infoSet.getItems(this.id, JsonFileTagsInfoGeneratorTest.biomeBehaviorType);
    const biomeClientTypeComponents = infoSet.getItems(this.id, JsonFileTagsInfoGeneratorTest.biomeClientType);
    const particleTypeComponents = infoSet.getItems(this.id, JsonFileTagsInfoGeneratorTest.particleType);

    info.entityTypeComponents = [];
    info.blockTypeComponents = [];
    info.itemTypeComponents = [];
    info.biomeBehaviorTypeComponents = [];
    info.biomeClientTypeComponents = [];
    info.particleEmitterTypeComponents = [];
    info.particleTypeComponents = [];

    for (const entityTypeComponent of entityTypeComponents) {
      let entityComponentSets = entityTypeComponent.featureSets;

      if (entityComponentSets) {
        const ecInCg = entityComponentSets["componentsUsedInComponentGroups"];

        if (ecInCg) {
          for (let cgId in ecInCg) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.entityTypeComponents.includes(cgId)) {
              info.entityTypeComponents.push(cgId);
            }
          }
        }
        const defaultEcInCg = entityComponentSets["defaultComponents"];

        if (defaultEcInCg) {
          for (let cgId in defaultEcInCg) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.entityTypeComponents.includes(cgId)) {
              info.entityTypeComponents.push(cgId);
            }
          }
        }
      }
    }

    for (const blockTypeComponent of blockTypeComponents) {
      let blockComponentSets = blockTypeComponent.featureSets;

      if (blockComponentSets) {
        const blockTypeComponents = blockComponentSets["blockDefaultComponents"];

        if (blockTypeComponents) {
          for (let cgId in blockTypeComponents) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.blockTypeComponents.includes(cgId)) {
              info.blockTypeComponents.push(cgId);
            }
          }
        }

        const blockPermutationTypeComponents = blockComponentSets["blockPermutationComponents"];

        if (blockPermutationTypeComponents) {
          for (let cgId in blockPermutationTypeComponents) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.blockTypeComponents.includes(cgId)) {
              info.blockTypeComponents.push(cgId);
            }
          }
        }
      }
    }

    for (const itemTypeComponent of itemTypeComponents) {
      let itemComponentSets = itemTypeComponent.featureSets;

      if (itemComponentSets) {
        const itemTypeComponents = itemComponentSets["components"];

        if (itemTypeComponents) {
          for (let cgId in itemTypeComponents) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.itemTypeComponents.includes(cgId)) {
              info.itemTypeComponents.push(cgId);
            }
          }
        }
      }
    }

    for (const biomeBehaviorTypeComponent of biomeBehaviorTypeComponents) {
      let biomeComponentSets = biomeBehaviorTypeComponent.featureSets;

      if (biomeComponentSets) {
        const biomeComponents = biomeComponentSets["biomeComponents"];

        if (biomeComponents) {
          for (let cgId in biomeComponents) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.biomeBehaviorTypeComponents.includes(cgId)) {
              info.biomeBehaviorTypeComponents.push(cgId);
            }
          }
        }
      }
    }

    for (const biomeClientTypeComponent of biomeClientTypeComponents) {
      let biomeClientComponentSets = biomeClientTypeComponent.featureSets;

      if (biomeClientComponentSets) {
        const biomeClientComponents = biomeClientComponentSets["biomeClientComponents"];

        if (biomeClientComponents) {
          for (let cgId in biomeClientComponents) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.biomeClientTypeComponents.includes(cgId)) {
              info.biomeClientTypeComponents.push(cgId);
            }
          }
        }
      }
    }

    for (const particleTypeComponent of particleTypeComponents) {
      let particleComponentSets = particleTypeComponent.featureSets;

      if (particleComponentSets) {
        const emitterComponents = particleComponentSets["particleEmitterComponents"];

        if (emitterComponents) {
          for (let cgId in emitterComponents) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.particleEmitterTypeComponents.includes(cgId)) {
              info.particleEmitterTypeComponents.push(cgId);
            }
          }
        }

        const particleComponents = particleComponentSets["particleComponents"];

        if (particleComponents) {
          for (let cgId in particleComponents) {
            if (cgId.startsWith("minecraft:")) {
              cgId = cgId.substring(10);
            }

            if (!info.particleTypeComponents.includes(cgId)) {
              info.particleTypeComponents.push(cgId);
            }
          }
        }
      }
    }

    info.entityTypeComponents.sort();
    info.itemTypeComponents.sort();
    info.blockTypeComponents.sort();
    info.biomeBehaviorTypeComponents.sort();
    info.biomeClientTypeComponents.sort();
    info.particleEmitterTypeComponents.sort();
    info.particleTypeComponents.sort();
  }

  async generateFromFolder(project: Project, folder: IFolder, items: ProjectInfoItem[], index: ContentIndex) {
    if (!folder.isLoaded) {
      await folder.load();
    }

    for (const fileName in folder.files) {
      const baseType = StorageUtilities.getTypeFromName(fileName);
      const file = folder.files[fileName];

      if (baseType === "json" && file) {
        await this.generateFromFile(project, file, items, index);
      } else if (StorageUtilities.isContainerFile(fileName) && file) {
        if (!file.isContentLoaded) {
          await file.loadContent();
        }

        if (file.content && file.content instanceof Uint8Array) {
          if (!file.fileContainerStorage) {
            const zipStorage = new ZipStorage();

            zipStorage.storagePath = StorageUtilities.getContainerStoragePath(file);

            // An unreadable container is PACKSIZE's finding to report, not a
            // reason to abort the JSON tag scan.
            try {
              await zipStorage.loadFromUint8Array(file.content, file.name);
            } catch (e: any) {
              file.errorStateMessage = e.message ? e.message : e.toString();
              continue;
            }

            file.fileContainerStorage = zipStorage;
          }

          if (file.fileContainerStorage) {
            await this.generateFromFolder(project, file.fileContainerStorage.rootFolder, items, index);
          }
        }
      }
    }

    for (const folderName in folder.folders) {
      const childFolder = folder.folders[folderName];

      if (childFolder && !folder.errorStatus) {
        await this.generateFromFolder(project, childFolder, items, index);
      }
    }
  }

  async generateFromFile(project: Project, file: IFile, items: ProjectInfoItem[], index: ContentIndex) {
    const srPath = file.storageRelativePath.toLowerCase();

    if (srPath.indexOf("/entities/") >= 0 && !srPath.endsWith(".entity.json")) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.entityType,
        "Entity file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO !== undefined) {
        const entityNode = jsonO["minecraft:entity"];

        if (entityNode) {
          await this.addSubTags(
            pi,
            "defaultComponents",
            index,
            AnnotationCategory.entityComponentDependent,
            entityNode["components"]
          );

          const compGroupsNode = entityNode["component_groups"];

          if (compGroupsNode) {
            for (const compNodeName in compGroupsNode) {
              await this.addSubTags(
                pi,
                "componentsUsedInComponentGroups",
                index,
                AnnotationCategory.entityComponentDependentInGroup,
                compGroupsNode[compNodeName]
              );
            }
          }
          const eventsNode = entityNode["events"];

          if (eventsNode) {
            for (const evNodeName in eventsNode) {
              await this.addSubTags(pi, "entityEvents", index, AnnotationCategory.entityEvent, eventsNode[evNodeName]);
            }
          }
        }
      }

      items.push(pi);
    }

    if (srPath.indexOf("/items/") >= 0) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.itemType,
        "Item file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO !== undefined) {
        const itemNode = jsonO["minecraft:item"];

        if (itemNode) {
          await this.addSubTags(
            pi,
            "components",
            index,
            AnnotationCategory.itemComponentDependent,
            itemNode["components"]
          );
        }
      }

      items.push(pi);
    }

    if (srPath.indexOf("/blocks/") >= 0) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.blockType,
        "Block file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO) {
        const blockNode = jsonO["minecraft:block"];

        if (blockNode) {
          await this.addSubTags(
            pi,
            "blockDefaultComponents",
            index,
            AnnotationCategory.blockComponentDependent,
            blockNode["components"]
          );

          const descriptionNode = blockNode["description"];

          if (descriptionNode) {
            let stateNode = descriptionNode["states"];

            if (stateNode === undefined) {
              stateNode = descriptionNode["properties"];
            }

            let permutations = 0;

            if (stateNode) {
              for (const obj in stateNode) {
                const val = stateNode[obj];

                if (val && val.length) {
                  if (permutations === 0) {
                    permutations = val.length;
                  } else {
                    permutations *= val.length;
                  }

                  pi.maxFeature("Permutation", "values_per_property", val.length);
                }
              }
            }

            let traitsNode = descriptionNode["traits"];

            if (traitsNode) {
              if (traitsNode["minecraft:placement_direction"]) {
                const enabledStates = traitsNode["minecraft:placement_direction"]["enabled_states"];

                if (enabledStates && enabledStates.includes("minecraft:cardinal_direction")) {
                  if (permutations === 0) {
                    permutations = 4;
                  } else {
                    permutations *= 4;
                  }
                }

                if (enabledStates && enabledStates.includes("minecraft:facing_direction")) {
                  if (permutations === 0) {
                    permutations = 6;
                  } else {
                    permutations *= 6;
                  }
                }
              }

              if (traitsNode["minecraft:placement_position"]) {
                const enabledStates = traitsNode["minecraft:placement_position"]["enabled_states"];

                if (enabledStates && enabledStates.includes("minecraft:block_face")) {
                  if (permutations === 0) {
                    permutations = 6;
                  } else {
                    permutations *= 6;
                  }
                }

                if (enabledStates && enabledStates.includes("minecraft:vertical_half")) {
                  if (permutations === 0) {
                    permutations = 2;
                  } else {
                    permutations *= 2;
                  }
                }
              }
            }

            if (stateNode || traitsNode) {
              pi.maxFeature("Permutation", "Values per type", permutations);
              pi.incrementFeature("Permutation", "Values", permutations);
            }
          }

          const permsNode = blockNode["permutations"];

          if (permsNode) {
            for (const permNode of permsNode) {
              const permComponentsNode = permNode["components"];

              if (permComponentsNode) {
                await this.addSubTags(
                  pi,
                  "blockPermutationComponents",
                  index,
                  AnnotationCategory.blockComponentDependentInPermutation,
                  permComponentsNode
                );
              }
            }
          }
        }
      }

      items.push(pi);
    }

    if (srPath.indexOf("/biomes/") >= 0) {
      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO) {
        const biomeNode = jsonO["minecraft:biome"];

        if (biomeNode) {
          const pi = new ProjectInfoItem(
            InfoItemType.info,
            this.id,
            JsonFileTagsInfoGeneratorTest.biomeBehaviorType,
            "Biome behavior file",
            project.getItemByExtendedOrProjectPath(file.storageRelativePath),
            file.storageRelativePath
          );

          await this.addSubTags(
            pi,
            "biomeComponents",
            index,
            AnnotationCategory.biomeBehaviorComponentDependent,
            this.getBiomeComponentsInUse(pi, biomeNode["components"])
          );

          items.push(pi);
        }

        const clientBiomeNode = jsonO["minecraft:client_biome"];

        if (clientBiomeNode) {
          const pi = new ProjectInfoItem(
            InfoItemType.info,
            this.id,
            JsonFileTagsInfoGeneratorTest.biomeClientType,
            "Biome client file",
            project.getItemByExtendedOrProjectPath(file.storageRelativePath),
            file.storageRelativePath
          );

          await this.addSubTags(
            pi,
            "biomeClientComponents",
            index,
            AnnotationCategory.biomeClientComponentDependent,
            clientBiomeNode["components"]
          );

          items.push(pi);
        }
      }
    }

    if (srPath.indexOf("/particles/") >= 0) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.particleType,
        "Particle file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO !== undefined) {
        const particleEffectNode = jsonO["particle_effect"];

        if (particleEffectNode) {
          const componentsNode = particleEffectNode["components"];

          if (componentsNode) {
            const emitterComponents: { [key: string]: any } = {};
            const particleComponents: { [key: string]: any } = {};

            for (const compName in componentsNode) {
              if (compName.startsWith("minecraft:particle_") || compName.startsWith("particle_")) {
                particleComponents[compName] = componentsNode[compName];
              } else {
                emitterComponents[compName] = componentsNode[compName];
              }
            }

            await this.addSubTags(
              pi,
              "particleEmitterComponents",
              index,
              AnnotationCategory.particleEmitterComponentDependent,
              emitterComponents
            );

            await this.addSubTags(
              pi,
              "particleComponents",
              index,
              AnnotationCategory.particleComponentDependent,
              particleComponents
            );
          }
        }
      }

      items.push(pi);
    }

    if (srPath.indexOf("/textures/terrain_texture.json") >= 0) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.terrainTexture,
        "Terrrain texture file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO && jsonO.texture_data) {
        await this.addSubTags(
          pi,
          "terrain_texture_elements",
          index,
          AnnotationCategory.terrainTextureSource,
          jsonO.texture_data,
          true
        );
      }

      items.push(pi);
    } else if (srPath.indexOf("/textures/item_texture.json") >= 0) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.itemTexture,
        "Item texture file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      await file.loadContent(false);

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO && jsonO.texture_data) {
        await this.addSubTags(
          pi,
          "item_texture_elements",
          index,
          AnnotationCategory.itemTextureSource,
          jsonO.texture_data,
          true
        );
      }

      items.push(pi);
    } else if (srPath.indexOf("/sounds/sound_definitions.json") >= 0) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.soundDefinition,
        "Sound definitions file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO) {
        const soundDef = jsonO["sound_definitions"];

        if (soundDef) {
          await this.addSubTags(
            pi,
            "sound_definition_elements",
            index,
            AnnotationCategory.soundDefinitionSource,
            soundDef,
            true
          );
        }
      }

      items.push(pi);
    } else if (srPath.indexOf("/sounds/music_definitions.json") >= 0) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.musicDefinition,
        "Music definitions file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO) {
        await this.addSubTags(
          pi,
          "music_definition_elements",
          index,
          AnnotationCategory.musicDefinitionSource,
          jsonO,
          true
        );
      }

      items.push(pi);
    } else if (srPath.indexOf("/sounds.json") >= 0) {
      const pi = new ProjectInfoItem(
        InfoItemType.info,
        this.id,
        JsonFileTagsInfoGeneratorTest.sound,
        "Sounds file",
        project.getItemByExtendedOrProjectPath(file.storageRelativePath),
        file.storageRelativePath
      );

      if (!file.isContentLoaded) {
        await file.loadContent(false);
      }

      const jsonO = StorageUtilities.getJsonObject(file);

      if (jsonO) {
        const blockSounds = jsonO["block_sounds"];
        if (blockSounds) {
          await this.addSubTags(pi, "block_sounds", index, AnnotationCategory.blockSounds, blockSounds, true);
        }

        const entitySounds = jsonO["entity_sounds"];
        if (entitySounds) {
          await this.addSubTags(pi, "entity_sounds", index, AnnotationCategory.entitySounds, entitySounds, true);
        }

        const individualEventSounds = jsonO["individual_event_sounds"];
        if (individualEventSounds) {
          await this.addSubTags(
            pi,
            "individual_sounds",
            index,
            AnnotationCategory.individualEventSoundsSource,
            individualEventSounds
          );
        }

        const interactiveSounds = jsonO["interactive_sounds"];
        if (interactiveSounds) {
          await this.addSubTags(
            pi,
            "interactive_sounds",
            index,
            AnnotationCategory.interactiveSounds,
            interactiveSounds,
            true
          );
        }
      }

      items.push(pi);
    }
  }

  /**
   * The components of a behavior-pack biome that count as used. Every
   * component counts by its presence, except `minecraft:replace_biomes`,
   * which only counts when it actually replaces something: at least one
   * entry in `replacements` that names a target biome. A declaration with
   * nothing to replace is left out of the returned object (so it reaches
   * neither the file's `biomeComponents` nor the report's summary list)
   * and recorded under `biomeComponentsDeclaredWithoutUse` instead.
   */
  getBiomeComponentsInUse(pi: ProjectInfoItem, components: any): any {
    if (!components || typeof components !== "object") {
      return components;
    }

    if (!(REPLACE_BIOMES_COMPONENT in components) || this.isReplaceBiomesInUse(components[REPLACE_BIOMES_COMPONENT])) {
      return components;
    }

    pi.incrementFeature("biomeComponentsDeclaredWithoutUse", REPLACE_BIOMES_COMPONENT);

    const inUse: any = {};

    for (const name in components) {
      if (name !== REPLACE_BIOMES_COMPONENT) {
        inUse[name] = components[name];
      }
    }

    return inUse;
  }

  /** Whether a `minecraft:replace_biomes` component value has at least one replacement with a target biome. */
  isReplaceBiomesInUse(component: any): boolean {
    if (!component || typeof component !== "object") {
      return false;
    }

    const replacements = component["replacements"];

    if (!Array.isArray(replacements)) {
      return false;
    }

    for (const replacement of replacements) {
      if (replacement && typeof replacement === "object") {
        const targets = replacement["targets"];

        if (
          Array.isArray(targets) &&
          targets.some((target: unknown) => typeof target === "string" && target.length > 0)
        ) {
          return true;
        }
      }
    }

    return false;
  }

  async addSubTags(
    pi: ProjectInfoItem,
    prefix: string,
    index: ContentIndex,
    annotation: string,
    rootTag?: any,
    doNotIncrement?: boolean
  ) {
    if (!rootTag) {
      return;
    }

    for (const childEltName in rootTag) {
      if (childEltName) {
        let colon = childEltName.indexOf(":");
        const childObj: any = rootTag[childEltName];

        if (colon <= 0 || childEltName.substring(0, colon) === "minecraft") {
          if (!doNotIncrement) {
            pi.incrementFeature(prefix, childEltName);
          }

          let bareTag = childEltName;

          if (colon > 1 && colon < childEltName.length - 2) {
            bareTag = childEltName.substring(colon + 1);
          }

          if (pi.projectItem && pi.projectItem.projectPath) {
            let packRelativePath = await pi.projectItem.getPackRelativePath();

            if (packRelativePath) {
              packRelativePath = StorageUtilities.getBaseFromName(
                StorageUtilities.ensureNotStartsWithDelimiter(packRelativePath)
              );

              index.insert(bareTag, packRelativePath, annotation);
            }

            index.insert(bareTag, pi.projectItem.projectPath, annotation);

            if (typeof childObj === "number") {
              if (numericAllowList.includes(bareTag)) {
                index.insert(bareTag + "==" + Math.round(childObj), pi.projectItem.projectPath, annotation);
              }
            } else if (typeof childObj === "boolean") {
              if (boolAllowList.includes(bareTag)) {
                index.insert(bareTag + "==" + (childObj ? "t" : "f"), pi.projectItem.projectPath, annotation);
              }
            } else if (Array.isArray(childObj)) {
              index.insert(bareTag + "==a", pi.projectItem.projectPath, annotation);
              this.addSubTagsForArray(pi, bareTag, index, annotation, childObj);
            } else if (typeof childObj === "string" && childObj.length > 0) {
              if (tagAllowList.includes(bareTag)) {
                index.insert(bareTag + "==" + childObj, pi.projectItem.projectPath, annotation);
                index.insert(childObj, pi.projectItem.projectPath, annotation);
              }
            } else {
              if (childObj && !Array.isArray(childObj)) {
                this.addDescendentSubTags(pi, bareTag, index, annotation, childObj, childEltName);
              }
            }
          }
        }
      }
    }
  }

  addSubTagsForArray(pi: ProjectInfoItem, prefix: string, index: ContentIndex, annotation: string, rootArr?: any[]) {
    if (!rootArr) {
      return;
    }

    for (const childObj of rootArr) {
      if (typeof childObj === "string" && childObj.length > 0) {
        if (pi && pi.projectItem && pi.projectItem.projectPath) {
          index.insert(prefix + "." + childObj, pi.projectItem.projectPath, annotation);
          index.insert(childObj, pi.projectItem.projectPath, annotation);
        }
      } else {
        if (childObj && typeof childObj !== "number" && typeof childObj !== "boolean" && !Array.isArray(childObj)) {
          this.addDescendentSubTags(pi, prefix, index, annotation, childObj);
        }
      }
    }
  }

  addDescendentSubTags(
    pi: ProjectInfoItem,
    prefix: string,
    index: ContentIndex,
    annotation: string,
    rootTag?: any,
    parentName?: string
  ) {
    if (!rootTag) {
      return;
    }

    for (const childEltName in rootTag) {
      if (childEltName) {
        const obj: any = rootTag[childEltName];

        if (pi.projectItem && pi.projectItem.projectPath) {
          if (childEltName === "test" && parentName === "filters" && typeof obj === "string") {
            index.insert(obj, pi.projectItem?.projectPath, AnnotationCategory.entityFilter);
          }

          index.insert(prefix + "." + childEltName, pi.projectItem?.projectPath, annotation);

          let bareTag = childEltName;
          let colon = childEltName.indexOf(":");

          if (colon <= 0 || childEltName.substring(0, colon) === "minecraft") {
            if (colon > 1 && colon < childEltName.length - 2) {
              bareTag = childEltName.substring(colon + 1);
            }
            const inspectTag = parentName && inspectTagList.includes(parentName);

            if (typeof obj === "number") {
              if (numericAllowList.includes(bareTag) || inspectTag) {
                index.insert(prefix + "." + bareTag + "==" + Math.round(obj), pi.projectItem.projectPath, annotation);
              }
            } else if (typeof obj === "boolean") {
              if (boolAllowList.includes(bareTag) || inspectTag) {
                index.insert(prefix + "." + bareTag + "==" + (obj ? "t" : "f"), pi.projectItem.projectPath, annotation);
              }
            } else if (typeof obj === "string") {
              if (tagAllowList.includes(bareTag) || inspectTag) {
                index.insert(prefix + "." + bareTag + "==" + obj, pi.projectItem.projectPath, annotation);
              }
            } else if (Array.isArray(obj)) {
              this.addSubTagsForArray(pi, prefix + "." + bareTag, index, annotation, obj);
            } else {
              if (obj && !Array.isArray(obj)) {
                this.addDescendentSubTags(pi, prefix + "." + bareTag, index, annotation, obj, childEltName);
              }
            }
          }
        }
      }
    }
  }
}
