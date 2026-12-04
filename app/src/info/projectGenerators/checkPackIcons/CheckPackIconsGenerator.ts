import Project from "../../../app/Project";
import IProjectInfoGenerator from "../../IProjectInfoGenerator";
import ProjectInfoItem from "../../ProjectInfoItem";
import Pack, { PackType } from "../../../minecraft/Pack";
import { getLoadedImageFormat, isPackIcon, parseImageMetadata } from "../../../storage/ImageUtilites";
import {
  CheckPackIconsGeneratorTest as CheckPacksIconsGeneratorTest,
  PackIconRules,
  PackIconValidationRules,
} from "./CheckPackIconsData";
import { IValidationRuleProvider, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";
import { resultFromTestWithMessage } from "../../tests/TestDefinition";

const IconMaxWidth = 256;
const IconMinWidth = 2;

/***********
 * Generator for validating Pack Icons
 *
 * Will ensure:
 *  * exactly 1 icon per pack
 *  * icon is a valid .png
 *  * icon is square
 *  * icon is within size limits
 *  * in the marketplace suite, icon bytes are actually PNG (Auger CheckPackIcon)
 *
 * A missing icon is a warning, because Minecraft shows a default icon; the
 * other checks are errors. Each result takes its severity from its rule in
 * PackIconRules (CheckPackIconsData.ts).
 *
 * @see {@link ../../../../public/data/forms/mctoolsval/cpackicon.form.json} for topic definitions
 */
export default class CheckPackIconsGenerator implements IProjectInfoGenerator, IValidationRuleProvider {
  id: string = "CPACKICON";
  title: string = "Pack Icon";
  canAlwaysProcess = true;

  readonly validationRules: readonly ValidationRuleDefinition[] = PackIconValidationRules;

  /** Set by the marketplace suite; enables the real-PNG check (rule 105). */
  performMarketplacePackagingValidations = false;

  async generate(project: Project): Promise<ProjectInfoItem[]> {
    // configureForSuite sets these on the shared generator instance just before each run. Read them
    // before the first await, so a concurrent validation (e.g. another HTTP request) can't change them.
    const checkRealFormat = this.performMarketplacePackagingValidations;
    const results: ProjectInfoItem[] = [];

    if (project.isVanillaEditSession) {
      return results;
    }

    for (const pack of project.packs) {
      if (requiresPackIcon(pack)) {
        const result = await this.getResultForPack(pack, checkRealFormat);
        if (result) {
          results.push(result);
        }
      }
    }

    return results;
  }

  summarize(): void {}

  private async getResultForPack(pack: Pack, checkRealFormat: boolean): Promise<ProjectInfoItem | null> {
    const icons = await pack.getFiles(isPackIcon);

    if (icons.length === 0) {
      const message = `pack_icon image file not found for ${pack.name}. It must use the .png extension.`;
      return this.createResult(CheckPacksIconsGeneratorTest.NoIconFound, message);
    } else if (icons.length > 1) {
      const message = `Found multiple pack icon files for ${pack.name}, there should be only one.`;
      return this.createResult(CheckPacksIconsGeneratorTest.MultipleIconsFound, message);
    }

    const file = icons[0];
    const image = await parseImageMetadata(file);

    if (!image?.ImageWidth || !image?.ImageHeight) {
      const message = `Pack Image (${file.name}) is not valid`;
      return this.createResult(CheckPacksIconsGeneratorTest.IconNotValidImage, message);
    }

    // The Marketplace decodes the icon and requires real PNG bytes; exifr also
    // reads JPEG metadata, so a renamed JPEG would otherwise pass.
    if (checkRealFormat) {
      const format = getLoadedImageFormat(file);

      if (format !== "png") {
        const message = `pack_icon ${file.name} is not a valid PNG image (its contents are ${format}).`;
        return this.createResult(CheckPacksIconsGeneratorTest.IconNotPng, message);
      }
    }

    if (this.isValidSize(image.ImageWidth, image.ImageHeight)) {
      const message = `pack_icon must be square with size 2, 4, 8, 16, 32, 64, 128, or 256. Found [${image.ImageWidth} x ${image.ImageHeight}] on ${file.name}`;
      return this.createResult(CheckPacksIconsGeneratorTest.IconNotValidSize, message);
    }

    return null;
  }

  private createResult(test: CheckPacksIconsGeneratorTest, message: string) {
    return resultFromTestWithMessage(PackIconRules[test], this.id, message);
  }

  private isValidSize(width: number, height: number) {
    return width !== height || width < IconMinWidth || width > IconMaxWidth || (width & (width - 1)) !== 0;
  }
}
function requiresPackIcon(pack: Pack): pack is Pack {
  return pack.packType !== PackType.skin && pack.packType !== PackType.design;
}
