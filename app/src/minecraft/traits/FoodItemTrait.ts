// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { ItemContentTrait, IItemTraitData, ITraitConfig } from "./ContentTraits";

/** saturation_modifier when a food doesn't give one. */
export const FOOD_DEFAULT_SATURATION = 0.6;

/** Seconds it takes to eat a food: 32 ticks, like most vanilla foods. */
export const FOOD_USE_DURATION = 1.6;

/**
 * Food - can be eaten.
 */
export class FoodItemTrait extends ItemContentTrait {
  get id(): string {
    return "food";
  }

  getData(config?: ITraitConfig): IItemTraitData {
    const nutrition = config?.nutrition ?? 4;
    const saturation = config?.saturation ?? FOOD_DEFAULT_SATURATION;

    return {
      id: "food",
      displayName: "Food",
      description: "Can be eaten",
      category: "consumable",
      components: {
        "minecraft:food": {
          nutrition: nutrition,
          saturation_modifier: saturation,
          can_always_eat: false,
        },
        "minecraft:use_modifiers": {
          use_duration: FOOD_USE_DURATION,
        },
        "minecraft:use_animation": "eat",
      },
    };
  }
}
