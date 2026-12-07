// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * When block and item components stopped working, by format_version, from the public block and item format
 * histories (wiki.bedrock.dev/blocks/block-format-history and /items/item-format-history).
 *
 * The content upgrader (upgrade/areas/FormatVersionUpgrade.ts) uses these to decide what an upgrade crosses.
 * The deprecated-component validator (CHECKFEATUREDEPRECATION) uses them to date a deprecation that the
 * engine's own schemas only show from a later version, and to point to the replacement event hook.
 */

/**
 * The game version that removed the Holiday Creator Features experiment. From then on, its components don't
 * run at any format_version, so content that requires this version or later can't use them.
 */
export const HOLIDAY_CREATOR_FEATURES_REMOVED_IN = "1.21.20";

/**
 * Holiday Creator Features components that fire events: the custom component hook that replaces each (if
 * any), the format_version its trigger stopped working at, and whether the component itself is the trigger
 * or only an `event` inside it is.
 */
export const EVENT_TRIGGER_COMPONENTS: {
  [kind in "item" | "block"]: { [name: string]: { hook?: string; version: string; always?: boolean } };
} = {
  item: {
    "minecraft:on_use": { hook: "onUse", version: "1.20.40", always: true },
    "minecraft:on_use_on": { hook: "onUseOn", version: "1.20.40", always: true },
    "minecraft:weapon": { hook: "onHitEntity", version: "1.20.40", always: true },
    "minecraft:chargeable": { hook: "onCompleteUse", version: "1.20.50", always: true },
    "minecraft:digger": { hook: "onMineBlock", version: "1.20.50" },
    "minecraft:food": { hook: "onConsume", version: "1.20.30" },
    "minecraft:repairable": { version: "1.20.0" },
  },
  block: {
    "minecraft:on_interact": { hook: "onPlayerInteract", version: "1.20.80", always: true },
    "minecraft:on_step_on": { hook: "onStepOn", version: "1.20.80", always: true },
    "minecraft:on_step_off": { hook: "onStepOff", version: "1.20.80", always: true },
    "minecraft:on_placed": { hook: "onPlace", version: "1.20.80", always: true },
    "minecraft:on_player_destroyed": { hook: "onPlayerBreak", version: "1.20.80", always: true },
    "minecraft:on_player_placing": { hook: "beforeOnPlayerPlace", version: "1.20.80", always: true },
    "minecraft:on_fall_on": { hook: "onEntityFallOn", version: "1.20.80", always: true },
    "minecraft:queued_ticking": { hook: "onTick", version: "1.20.80", always: true },
    "minecraft:random_ticking": { hook: "onRandomTick", version: "1.20.80", always: true },
    "minecraft:ticking": { hook: "onTick", version: "1.19.10", always: true },
  },
};

/** Components that stopped working at `version` with no automatic replacement. */
export const REMOVED_COMPONENTS: readonly {
  kind: "item" | "block";
  name: string;
  version: string;
  advice: string;
  /** Only these values are affected; by default, any value. */
  affects?: (value: any) => boolean;
  /** The component only ever worked with the Holiday Creator Features experiment. */
  holidayCreatorFeature?: boolean;
}[] = [
  {
    kind: "item",
    name: "minecraft:render_offsets",
    version: "1.20.10",
    advice: "render offsets moved to the attachable's geometry and animations; recreate the held position there.",
  },
  {
    kind: "item",
    name: "minecraft:mining_speed",
    version: "1.20.30",
    advice: "set mining speeds with minecraft:digger's destroy_speeds instead.",
  },
  {
    kind: "item",
    name: "minecraft:use_duration",
    version: "1.20.50",
    advice:
      "minecraft:use_modifiers measures use_duration in seconds; pick the value that matches how long using this item should take.",
  },
  {
    kind: "item",
    name: "minecraft:storage_item",
    version: "1.21.60",
    affects: (v) => v && typeof v === "object" && ("max_weight_limit" in v || "weight_in_storage_item" in v),
    advice:
      "move max_weight_limit and weight_in_storage_item to minecraft:storage_weight_limit and minecraft:storage_weight_modifier.",
  },
  { kind: "item", name: "minecraft:dye_powder", version: "1.20.0", advice: "it was removed with no replacement." },
  ...["minecraft:breakonpush", "minecraft:immovable", "minecraft:onlypistonpush", "minecraft:preventsjumping"].map(
    (name) => ({
      kind: "block" as const,
      name,
      version: "1.18.30",
      advice: "it was removed; use minecraft:movable (from 1.21.100) or a script to get similar behavior.",
      holidayCreatorFeature: true,
    })
  ),
  {
    kind: "block",
    name: "minecraft:unwalkable",
    version: "1.19.20",
    advice: "it was removed; use a taller collision box or a script to get similar behavior.",
    holidayCreatorFeature: true,
  },
  {
    kind: "block",
    name: "minecraft:friction",
    version: "1.19.20",
    advice:
      "its value now means movement resistance instead of movement; set it from how slippery the block should feel.",
  },
  {
    kind: "block",
    name: "minecraft:explosion_resistance",
    version: "1.19.20",
    advice:
      "replace it with minecraft:destructible_by_explosion, set its explosion_resistance, and check in game that explosions break the block as before.",
  },
  {
    kind: "block",
    name: "minecraft:breathability",
    version: "1.19.50",
    advice: "it was removed; decide whether the block should be solid (minecraft:collision_box) instead.",
    holidayCreatorFeature: true,
  },
  {
    kind: "block",
    name: "minecraft:part_visibility",
    version: "1.19.80",
    advice: "per-bone visibility moved to minecraft:geometry's bone_visibility with Molang conditions.",
  },
  {
    kind: "block",
    name: "minecraft:unit_cube",
    version: "1.20.60",
    advice:
      'replace it with "minecraft:geometry": "minecraft:geometry.full_block" and check the textures still line up.',
    holidayCreatorFeature: true,
  },
];

function getEventTrigger(kind: string, componentName: string) {
  const triggers = kind === "block" || kind === "item" ? EVENT_TRIGGER_COMPONENTS[kind] : undefined;

  return triggers && Object.prototype.hasOwnProperty.call(triggers, componentName)
    ? triggers[componentName]
    : undefined;
}

/**
 * The custom component event hook that replaces a Holiday Creator Features component that is itself the
 * trigger, if any. A component whose only trigger is an `event` inside it keeps working, so it has none.
 */
export function getEventTriggerReplacementHook(kind: string, componentName: string): string | undefined {
  const trigger = getEventTrigger(kind, componentName);

  return trigger?.always ? trigger.hook : undefined;
}

/** The removed-component entry for a whole component (not only some of its values), if any. */
export function getRemovedComponent(kind: string, componentName: string) {
  return REMOVED_COMPONENTS.find((r) => r.kind === kind && r.name === componentName && !r.affects);
}

/**
 * The format_version a whole component stopped working at, if the format histories record one. A trigger
 * component whose only trigger is an `event` inside it (always unset) kept working otherwise, so it doesn't count.
 */
export function getComponentStoppedAt(kind: string, componentName: string): string | undefined {
  const trigger = getEventTrigger(kind, componentName);

  return (trigger?.always ? trigger.version : undefined) ?? getRemovedComponent(kind, componentName)?.version;
}

/** True for a component that only ever worked with the Holiday Creator Features experiment. */
export function isHolidayCreatorFeature(kind: string, componentName: string): boolean {
  return (
    !!getEventTrigger(kind, componentName)?.always || !!getRemovedComponent(kind, componentName)?.holidayCreatorFeature
  );
}
