import Project from "../../../app/Project";
import IProjectInfoGenerator from "../../IProjectInfoGenerator";
import ProjectInfoItem from "../../ProjectInfoItem";
import ProjectItem from "../../../app/ProjectItem";
import { InfoItemType } from "../../IInfoItemData";
import { TestDefinition } from "../../tests/TestDefinition";
import { getWorldTemplates } from "../../../app/ProjectItemUtilities";
import StorageUtilities from "../../../storage/StorageUtilities";
import {
  ForbiddenTests,
  ForbiddenFilesValidationRules,
  AllowedExtensionsByType,
  PackageType,
  isBlockedPath,
} from "./CheckForbiddenFilesData";
import { IValidationRuleProvider, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";

/**
 * Validates files against forbidden file lists and allowed extensions.
 *
 * Findings are errors in the marketplace suite, where Marketplace ingestion rejects these files, and
 * warnings in every other suite, so a project that ships them still validates.
 *
 * @see {@link ../../../../public/data/forms/mctoolsval/forbfile.form.json} for topic definitions
 */
export default class CheckForbiddenFilesGenerator implements IProjectInfoGenerator, IValidationRuleProvider {
  id: string = "FORBFILE";
  title: string = "Forbidden Files";
  canAlwaysProcess = true;

  readonly validationRules: readonly ValidationRuleDefinition[] = ForbiddenFilesValidationRules;

  /** Set by configureForSuite; true only in the marketplace suite, where findings are errors. */
  performMarketplacePackagingValidations = false;

  async generate(project: Project): Promise<ProjectInfoItem[]> {
    // configureForSuite sets this on the shared generator instance just before each run. Read it
    // before the first await, so a concurrent validation (e.g. another HTTP request) can't change it.
    const severity = this.performMarketplacePackagingValidations ? InfoItemType.error : InfoItemType.warning;
    const packs = project.packs.map(
      (pack) => [pack.getPackItems(), pack.packType, pack.projectItem.projectPath ?? ""] as const
    );
    // Files in a world's own packs are checked with those packs, so leave them out of the world.
    const packRoots = packs.map(([, , rootPath]) => rootPath.toLowerCase());
    const templates = getWorldTemplates(project.items).map((template) => {
      const worldRoot = template.rootPath.toLowerCase();
      const nestedPackRoots = packRoots.filter((root) => root.length > worldRoot.length && root.startsWith(worldRoot));
      const items = template.items.filter(
        (item) => !nestedPackRoots.some((root) => item.projectPath?.toLowerCase().startsWith(root))
      );

      return [items, "WorldTemplate", template.rootPath] as const;
    });

    const packages = [...packs, ...templates];

    const results = await Promise.all(
      packages.map(([items, type, rootPath]) => this.validateItemPackage(items, type, rootPath, severity))
    );

    return results.flat();
  }

  private async validateItemPackage(
    items: readonly ProjectItem[],
    type: PackageType,
    rootPath: string,
    severity: InfoItemType
  ): Promise<ProjectInfoItem[]> {
    // I'm avoiding reading ("ensuring") the whole file, we just need the path, we do need to extract the extension though
    const files = items.map((item) => [item, "." + StorageUtilities.getTypeFromName(item.name)] as const);
    const fileResults = files.flatMap(([item, ext]) => this.resultsForFile(type, item, ext, rootPath, severity));

    return fileResults;
  }

  private resultsForFile(type: PackageType, item: ProjectItem, ext: string, rootPath: string, severity: InfoItemType) {
    const results = [];

    const allowedExts = AllowedExtensionsByType[type];
    const isFolder = item.projectPath?.endsWith("/");
    if (!isFolder && allowedExts !== "*" && !allowedExts.has(ext)) {
      results.push(this.result(ForbiddenTests.ExtNotInAllowList, severity, item, ext));
    }

    // Match within the pack, so a pack folder that happens to be named "shaders" isn't blocked.
    const path = item.projectPath ?? item.name;
    const packRelativePath =
      rootPath && path.toLowerCase().startsWith(rootPath.toLowerCase()) ? path.substring(rootPath.length) : path;

    if (isBlockedPath(type, packRelativePath)) {
      results.push(this.result(ForbiddenTests.InvalidFileName, severity, item));
    }

    if (item.projectPath?.includes("$")) {
      results.push(this.result(ForbiddenTests.ContainsInvalidCharacter, severity, item));
    }

    return results;
  }

  private result(test: TestDefinition, severity: InfoItemType, item: ProjectItem, data?: string) {
    return new ProjectInfoItem(severity, this.id, test.id, test.defaultMessage ?? test.title, item, data);
  }

  summarize() {}
}
