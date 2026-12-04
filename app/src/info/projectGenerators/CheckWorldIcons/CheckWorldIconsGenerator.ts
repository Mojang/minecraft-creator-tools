import { ProjectItemType } from "../../../app/IProjectItemData";
import Project from "../../../app/Project";
import IFile from "../../../storage/IFile";
import IFolder from "../../../storage/IFolder";
import { getLoadedImageFormat, isWorldIcon, parseImageMetadata } from "../../../storage/ImageUtilites";
import { InfoItemType } from "../../IInfoItemData";
import { MarketplaceOfferType } from "../../packaging/MarketplaceOfferType";
import IProjectInfoGenerator from "../../IProjectInfoGenerator";
import ProjectInfoItem from "../../ProjectInfoItem";
import Log from "../../../core/Log";
import { CheckWorldIconsGeneratorTest, WorldIconValidationRules } from "./CheckWorldIconsGeneratorData";
import { IValidationRuleProvider, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";

const DefaultEduImageWidth = 480;
const DefaultEduImageHeight = 270;
const DefaultBedrockImageWidth = 800;
const DefaultBedrockImageHeight = 450;

/*
 * Generator for validating World Icons
 *
 * Will ensure:
 *  * exactly 1 icon per world folder (folders with a world manifest)
 *  * icon is a valid .jpeg
 *  * icon is the correct size
 *  * in the marketplace suite, icon bytes are actually JPEG (Auger CheckWorldIcon)
 *
 * @see {@link ../../../public/data/forms/mctoolsval/cwi.form.json} for topic definitions
 */
export default class CheckWorldIconsGenerator implements IProjectInfoGenerator, IValidationRuleProvider {
  id: string = "CWI";
  title: string = "World Icons";
  canAlwaysProcess = true;

  readonly validationRules: readonly ValidationRuleDefinition[] = WorldIconValidationRules;

  private severity = InfoItemType.error;

  /** Set by the marketplace suite; enables the real-JPEG check (rule 105). */
  performMarketplacePackagingValidations = false;

  /** The marketplace suite's --offer-type; an Education offer allows the 480x270 icon size. */
  marketplaceOfferType: MarketplaceOfferType | undefined = undefined;

  async generate(project: Project): Promise<ProjectInfoItem[]> {
    // configureForSuite sets these on the shared generator instance just before each run. Read them
    // before the first await, so a concurrent validation (e.g. another HTTP request) can't change them.
    const checkRealFormat = this.performMarketplacePackagingValidations;
    const itemsCopy = project.getItemsCopy();

    // A declared offer type decides, as it does for ingestion; otherwise infer it from education.json.
    const offerType = this.marketplaceOfferType;
    const isEDUOffer = offerType
      ? offerType === MarketplaceOfferType.edu
      : itemsCopy.find((item) => item.itemType === ProjectItemType.educationJson) !== undefined;

    const worldFolders = [];

    for (const projectItem of itemsCopy) {
      if (projectItem.itemType === ProjectItemType.worldTemplateManifestJson) {
        if (!projectItem.isContentLoaded) {
          await projectItem.loadContent();
        }

        // World template manifests are single-file items, so getFolder() (which
        // only tracks folder-storage items) is null for them; resolve the world
        // folder from the manifest file's parent instead.
        const folder = projectItem.getFolder() ?? projectItem.primaryFile?.parentFolder;

        if (folder) {
          worldFolders.push(folder);
        }
      }
    }

    const results = [];
    for (const folder of worldFolders) {
      Log.assert(folder !== null, "Manifest file cannot exist without a folder");
      const resultForFolder = await this.validateWorldIconForFolder(folder, isEDUOffer, checkRealFormat);
      results.push(...resultForFolder);
    }

    return results;
  }

  private async validateWorldIconForFolder(folder: IFolder, isEDUOffer: boolean, checkRealFormat: boolean) {
    // Minecraft only loads the thumbnail from /world_icon.jpeg at the world
    // root, so icons nested inside embedded packs (e.g.
    // resource_packs/*/world_icon.jpeg) neither satisfy nor conflict with this
    // requirement; only consider the world root's direct files.
    await folder.load();

    const files: IFile[] = [];
    for (const fileName in folder.files) {
      const file = folder.files[fileName];

      if (file && isWorldIcon(file)) {
        files.push(file);
      }
    }

    if (files.length === 0) {
      const message = `No World Icon found for ${folder.getFolderRelativePath}.`;
      return [this.createResult(CheckWorldIconsGeneratorTest.NoIconFound, message)];
    } else if (files.length > 1) {
      const message = `Too many World Icons found for ${folder.getFolderRelativePath}. ${files.length} icons found, expected: 1`;
      return [this.createResult(CheckWorldIconsGeneratorTest.MultipleIconsFound, message)];
    }

    const file = files[0];
    const image = await parseImageMetadata(file);

    if (!image) {
      const message = `Image (${file.name}) is not valid.`;
      return [this.createResult(CheckWorldIconsGeneratorTest.IconNotValidImage, message)];
    }

    const isSizeCorrect = isEDUOffer ? isSizeCorrectForEDU : isSizeCorrectForBedrock;

    // The Marketplace decodes the icon and requires real JPEG bytes; exifr also
    // reads PNG metadata, so a renamed PNG would otherwise pass.
    if (checkRealFormat) {
      const format = getLoadedImageFormat(file);

      if (format !== "jpeg") {
        const message = `World icon ${file.name} is not a valid JPEG image (its contents are ${format}).`;
        return [this.createResult(CheckWorldIconsGeneratorTest.IconNotJpeg, message)];
      }
    }

    if (!isSizeCorrect({ width: image.ImageWidth, height: image.ImageHeight })) {
      return [this.createResult(CheckWorldIconsGeneratorTest.IconNotValidSize, `Image (${file.name}) is not valid.`)];
    }

    return [];
  }

  private createResult(test: CheckWorldIconsGeneratorTest, message: string) {
    return new ProjectInfoItem(this.severity, this.id, test, message);
  }

  summarize(): void {}
}

function isSizeCorrectForBedrock(size: { width: number; height: number }) {
  return size.width === DefaultBedrockImageWidth && size.height === DefaultBedrockImageHeight;
}

function isSizeCorrectForEDU(size: { width: number; height: number }) {
  const isEDUSize = size.width === DefaultEduImageWidth && size.height === DefaultEduImageHeight;
  return isEDUSize || isSizeCorrectForBedrock(size);
}
