// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import ProjectInfoItem from "../../ProjectInfoItem";
import ProjectItem from "../../../app/ProjectItem";
import IProjectInfoItemGenerator from "../../IProjectItemInfoGenerator";
import { ProjectItemType } from "../../../app/IProjectItemData";
import ProjectItemUtilities from "../../../app/ProjectItemUtilities";
import { InfoItemType } from "../../IInfoItemData";
import ProjectInfoSet from "../../ProjectInfoSet";
import ContentIndex from "../../../core/ContentIndex";
import { UnknownItemGeneratorTest, UnknownItemValidationRules } from "./UnknownItemData";
import { IValidationRuleProvider, ValidationRuleDefinition } from "../../tests/ValidationRuleDefinition";

export { UnknownItemGeneratorTest };

/**
 * Detects JSON files with unknown or unrecognized structure. Files in Creator Tools' own working
 * folders (`design_packs/` and `.mct/` beside the packs, at the root of the project or of an archive
 * saved in it, such as editable model designs) are skipped: they're never packaged with the add-on,
 * so they aren't unknown add-on content. Same-named folders anywhere in a pack, including beside the
 * manifest of a root that's itself a pack, ship with it, so they're still checked (see
 * ProjectItemUtilities.isInCreatorToolsFolder).
 *
 * @see {@link ../../../../public/data/forms/mctoolsval/unkjson.form.json} for topic definitions
 */
export default class UnknownItemGenerator implements IProjectInfoItemGenerator, IValidationRuleProvider {
  id = "UNKJSON";
  title = "Unknown JSON";
  canAlwaysProcess = true;

  readonly validationRules: readonly ValidationRuleDefinition[] = UnknownItemValidationRules;

  summarize(info: any, infoSet: ProjectInfoSet) {}

  async generate(projectItem: ProjectItem, contentIndex: ContentIndex): Promise<ProjectInfoItem[]> {
    const items: ProjectInfoItem[] = [];

    if (
      projectItem.itemType === ProjectItemType.unknownJson &&
      !ProjectItemUtilities.isInCreatorToolsFolder(projectItem)
    ) {
      items.push(
        new ProjectInfoItem(
          InfoItemType.error,
          this.id,
          UnknownItemGeneratorTest.unknownItemTypeFound,
          "Unknown JSON file found",
          projectItem
        )
      );
    }

    return items;
  }
}
