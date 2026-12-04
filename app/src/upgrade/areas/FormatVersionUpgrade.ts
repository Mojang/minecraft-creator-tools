// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Format versions area: move behavior pack item and block definitions to the target format_version,
 * converting what changed between the two versions.
 *
 * Minecraft reads a definition by the rules of its format_version, so raising it is `versionRaised`:
 * defaults the file doesn't spell out can change, and the item or block goes on the playtest checklist.
 * Every change that comes with it is decided by the versions the upgrade crosses (from < V <= to), using
 * the public block and item format histories (wiki.bedrock.dev/blocks/block-format-history and
 * /items/item-format-history) and the Microsoft Learn block component reference (for example, from 1.21.80
 * minecraft:geometry and minecraft:material_instances go together):
 * - A rename or reshape is applied only when the upgrade crosses the version where the old form stopped
 *   working, so a value the game already ignores is never brought back to life. Conversions are
 *   `equivalent`, or `compensated` when the value had to be rescaled.
 * - A change with no safe conversion leaves the whole file at its current format_version, where Minecraft
 *   keeps reading it the old way:
 *     noEquivalent: Holiday Creator Features event triggers (item on_use, block on_interact, ticking
 *       events, top-level `events`). That experiment is gone, and only a script custom component can
 *       bring the behavior back.
 *     manualReview: changes that need a creator's decision or a matching script change, such as
 *       use_duration's units, unit_cube's look, explosion_resistance (the new component's scale isn't
 *       confirmed), minecraft:custom_components (from 1.21.90 each custom component is its own component,
 *       and the registering script changes with it), and block tag:* components. Items older than format
 *       1.20.0 are left for review too: the item format history doesn't document changes before that.
 *
 * Molang query renames (query.block_property to query.block_state) aren't made here: Molang follows the
 * pack's min_engine_version, not format_version, so the manifests area handles them.
 *
 * From 1.21.40, items no longer accept numbers for booleans, booleans for numbers, or fractions for whole
 * numbers. The fields each applies to come from Mojang's vanilla item schemas (ITEM_VALUE_TYPES); an item
 * with such a value is left for review. From 1.26.20, the block parser is strict too (Microsoft Learn's 1.26.20
 * update notes, "Block Validation Changes"): culling_shape names, light levels, placement_direction offsets
 * and corners, menu_category, and component names (FORBIDDEN_FROM_1_26_20 anywhere, even leftovers that
 * stopped working long before, and ROOT_ONLY_FROM_1_26_20 in permutations) are checked against Mojang's
 * 1.26.20 schemas. A block's item and flower-pot visuals embed the same geometry and material instances as the block
 * (renderSlots), so the geometry and material rules apply inside them too.
 *
 * Some changes are visible but can't be undone in the file: from 1.21.110 a texture whose atlas entry (in the
 * content's terrain_texture.json) lists variations varies by position, and from 1.26.20 potted blocks
 * sit 2 pixels lower. Those raise the format with a versionRaised finding that names them.
 *
 * Not detected: from 1.19.70, blocks fail to load when a permutation condition isn't valid Molang. That
 * shows up as content log errors, which the playtest checklist asks the creator to check.
 *
 * migrateDefinition is pure (it edits the JSON it's given) so it can be tested in isolation.
 */

import UpgradeContext from "../UpgradeContext";
import { parseJsonWithComments } from "../../core/JsonUtilities";
import { compareBedrockVersions } from "../../knowledge/BedrockKnowledgeBuilder";

export type DefinitionKind = "item" | "block";

export interface IMigrationChange {
  /** versionRaised: a visible change the new format makes that nothing in the file can undo; playtest it. */
  kind: "equivalent" | "compensated" | "versionRaised";
  location: string;
  before?: string;
  after?: string;
  message: string;
}

export interface IMigrationIssue {
  kind: "manualReview" | "noEquivalent";
  location: string;
  message: string;
  suggestion: string;
}

export interface IMigrationResult {
  changes: IMigrationChange[];
  issues: IMigrationIssue[];
}

/** One definition's migration: the versions it crosses, and where results go. */
interface IMigration {
  kind: DefinitionKind;
  from: string;
  to: string;
  result: IMigrationResult;
  /** Terrain atlas entries in the content that list texture variations. */
  variationTextures: ReadonlySet<string>;
  /** Locations that already have an issue, so a later check doesn't report the same place twice. */
  issueLocations: Set<string>;
}

/** True when the upgrade crosses `version`: the file was older, and the target is at least that. */
function crosses(m: IMigration, version: string) {
  return compareBedrockVersions(m.from, version) < 0 && compareBedrockVersions(m.to, version) >= 0;
}

function short(value: unknown) {
  return JSON.stringify(value);
}

function issue(m: IMigration, kind: IMigrationIssue["kind"], location: string, message: string, suggestion: string) {
  m.result.issues.push({ kind, location, message, suggestion });
  m.issueLocations.add(location);
}

/**
 * Holiday Creator Features components that fire events: the custom component hook that replaces each (if
 * any), the version its trigger stopped working, and whether the component itself is the trigger or only
 * an `event` inside it is.
 */
const EVENT_TRIGGERS: {
  [kind in DefinitionKind]: { [name: string]: { hook?: string; version: string; always?: boolean } };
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
const REMOVED: {
  kind: DefinitionKind;
  name: string;
  version: string;
  advice: string;
  /** Only these values are affected; by default, any value. */
  affects?: (value: any) => boolean;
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
    })
  ),
  {
    kind: "block",
    name: "minecraft:unwalkable",
    version: "1.19.20",
    advice: "it was removed; use a taller collision box or a script to get similar behavior.",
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
  },
];

/**
 * Block components renamed or reshaped. `since` is when the old name stopped working: older files are
 * converted, and newer files that still have it are left alone, because the game already ignores it.
 */
const BLOCK_RENAMES: {
  from: string;
  to: string;
  since: string;
  convert: (v: any) => any;
  kind: "equivalent" | "compensated";
}[] = [
  {
    from: "minecraft:pick_collision",
    to: "minecraft:selection_box",
    since: "1.18.10",
    convert: (v) => v,
    kind: "equivalent",
  },
  {
    from: "minecraft:aim_collision",
    to: "minecraft:selection_box",
    since: "1.19.20",
    convert: (v) => v,
    kind: "equivalent",
  },
  {
    from: "minecraft:entity_collision",
    to: "minecraft:collision_box",
    since: "1.18.10",
    convert: (v) => v,
    kind: "equivalent",
  },
  {
    from: "minecraft:block_collision",
    to: "minecraft:collision_box",
    since: "1.19.10",
    convert: (v) => v,
    kind: "equivalent",
  },
  {
    from: "minecraft:block_light_absorption",
    to: "minecraft:light_dampening",
    since: "1.18.10",
    convert: (v) => (typeof v === "number" ? Math.round(v) : undefined),
    kind: "equivalent",
  },
  {
    from: "minecraft:block_light_filter",
    to: "minecraft:light_dampening",
    since: "1.19.10",
    convert: (v) => (typeof v === "number" ? Math.round(v) : undefined),
    kind: "equivalent",
  },
  {
    from: "minecraft:block_light_emission",
    to: "minecraft:light_emission",
    since: "1.19.20",
    convert: (v) => (typeof v === "number" ? Math.max(0, Math.min(15, Math.round(v * 15))) : undefined),
    kind: "compensated",
  },
  {
    from: "minecraft:destroy_time",
    to: "minecraft:destructible_by_mining",
    since: "1.19.20",
    convert: (v) => (typeof v === "number" ? { seconds_to_destroy: v } : undefined),
    kind: "equivalent",
  },
  {
    from: "minecraft:rotation",
    to: "minecraft:transformation",
    since: "1.19.80",
    convert: (v) => (Array.isArray(v) ? { rotation: v } : undefined),
    kind: "equivalent",
  },
];

/** The oldest item format the item format history documents. */
const ITEMS_DOCUMENTED_FROM = "1.20.0";

const ALL_FACES = ["up", "down", "north", "south", "east", "west"];
const SIDE_FACES = ["north", "south", "east", "west"];

/** Creative menu categories that menu_category accepts. */
const MENU_CATEGORIES = ["construction", "equipment", "items", "nature", "none"];

function menuCategoryFor(value: unknown): string | undefined {
  const lower = typeof value === "string" ? value.toLowerCase() : undefined;
  return lower && MENU_CATEGORIES.includes(lower) ? lower : undefined;
}

function hasEventTrigger(value: any): boolean {
  if (!value || typeof value !== "object") return false;
  if (!Array.isArray(value) && typeof value.event === "string") return true;
  return Object.keys(value).some((k) => hasEventTrigger(value[k]));
}

/** minecraft:creative_category became description.menu_category (blocks at 1.19.30, items at 1.20.20). */
function migrateCreativeCategory(m: IMigration, def: any, components: any, location: string) {
  const legacy = components["minecraft:creative_category"];
  if (legacy === undefined || !crosses(m, m.kind === "block" ? "1.19.30" : "1.20.20")) return;
  const description = def.description ?? (def.description = {});
  const category = menuCategoryFor(legacy?.category ?? description.category);
  if (!category || description.menu_category) {
    issue(
      m,
      "manualReview",
      `${location}/minecraft:creative_category`,
      description.menu_category
        ? "minecraft:creative_category is set alongside description.menu_category."
        : "minecraft:creative_category doesn't name a creative menu category.",
      `Set description.menu_category with a "category" (${MENU_CATEGORIES.join(", ")}) and an optional "group", and remove minecraft:creative_category.`
    );
    return;
  }
  description.menu_category = typeof legacy?.parent === "string" ? { category, group: legacy.parent } : { category };
  delete components["minecraft:creative_category"];
  delete description.category;
  m.result.changes.push({
    kind: "equivalent",
    location: "description/menu_category",
    before: short(legacy),
    after: short(description.menu_category),
    message: "minecraft:creative_category became description.menu_category.",
  });
}

/** An item's description.category, without minecraft:creative_category, became description.menu_category at 1.20.20. */
function migrateDescriptionCategory(m: IMigration, def: any) {
  const description = def.description;
  if (!description || description.category === undefined || !crosses(m, "1.20.20")) return;
  const category = menuCategoryFor(description.category);
  const existing = description.menu_category;
  if (!category || (existing !== undefined && menuCategoryFor(existing?.category) !== category)) {
    issue(
      m,
      "manualReview",
      "description/category",
      existing
        ? `description.category (${short(description.category)}) and description.menu_category disagree.`
        : `description.category ${short(description.category)} isn't a creative menu category.`,
      `Set description.menu_category with a "category" (${MENU_CATEGORIES.join(", ")}), and remove description.category.`
    );
    return;
  }
  const before = short(description.category);
  if (existing === undefined) description.menu_category = { category };
  delete description.category;
  m.result.changes.push({
    kind: "equivalent",
    location: "description/category",
    before,
    after: short(description.menu_category),
    message: "description.category became description.menu_category.",
  });
}

/** From 1.21.60, menu_category.group needs a namespace; vanilla groups gain "minecraft:". */
function migrateMenuGroup(m: IMigration, def: any) {
  const menu = def.description?.menu_category;
  const group = menu?.group;
  if (typeof group !== "string" || group.includes(":") || !crosses(m, "1.21.60")) return;
  if (!group.startsWith("itemGroup.")) {
    issue(
      m,
      "manualReview",
      "description/menu_category/group",
      `menu_category.group "${group}" needs a namespace from format 1.21.60.`,
      'Add the namespace the group belongs to, such as "minecraft:itemGroup.name.concrete" for a vanilla group.'
    );
    return;
  }
  menu.group = "minecraft:" + group;
  m.result.changes.push({
    kind: "equivalent",
    location: "description/menu_category/group",
    before: group,
    after: menu.group,
    message: "Vanilla menu groups need the minecraft: namespace from format 1.21.60.",
  });
}

function checkEvents(m: IMigration, components: any, location: string) {
  const triggers = EVENT_TRIGGERS[m.kind];
  for (const name of Object.keys(components)) {
    const trigger = Object.prototype.hasOwnProperty.call(triggers, name) ? triggers[name] : undefined;
    if (!trigger || !crosses(m, trigger.version)) continue;
    if (!trigger.always && !hasEventTrigger(components[name])) continue;
    const thing = m.kind === "block" ? "a block" : "an item";
    issue(
      m,
      "noEquivalent",
      `${location}/${name}`,
      `${name} fires an event through Holiday Creator Features, which stopped running at format ${trigger.version}; there's no JSON replacement.`,
      trigger.hook
        ? `Recreate it as ${thing} custom component with an ${trigger.hook} handler in a script, then upgrade again.`
        : `There's no custom component hook for it; recreate the behavior in a script some other way, then upgrade again.`
    );
  }
}

function checkRemoved(m: IMigration, components: any, location: string) {
  for (const removed of REMOVED) {
    if (removed.kind !== m.kind || !(removed.name in components) || !crosses(m, removed.version)) continue;
    if (removed.affects && !removed.affects(components[removed.name])) continue;
    issue(
      m,
      "manualReview",
      `${location}/${removed.name}`,
      `${removed.name} changed in format ${removed.version} and has no one-to-one replacement.`,
      `To keep it working, ${removed.advice}`
    );
  }
  if ("minecraft:custom_components" in components && crosses(m, "1.21.90")) {
    issue(
      m,
      "manualReview",
      `${location}/minecraft:custom_components`,
      "From format 1.21.90, minecraft:custom_components is gone: each custom component is its own entry in components, and the script that registers them has to change with it.",
      "Move each custom component to its own namespaced component entry and update the script registration together, then upgrade again."
    );
  }
}

/** tag:* components became minecraft:tags (items at 1.20.50, blocks at 1.26.20). */
function migrateTags(m: IMigration, components: any, location: string) {
  const tags = Object.keys(components).filter((name) => name.startsWith("tag:"));
  if (!tags.length || !crosses(m, m.kind === "item" ? "1.20.50" : "1.26.20")) return;
  if (m.kind === "block" || "minecraft:tags" in components) {
    issue(
      m,
      "manualReview",
      `${location}/${tags[0]}`,
      `tag:* components stopped working in format ${m.kind === "item" ? "1.20.50" : "1.26.20"}; minecraft:tags replaces them.`,
      "List the tags in minecraft:tags and remove the tag:* components, then upgrade again."
    );
    return;
  }
  for (const name of tags) delete components[name];
  components["minecraft:tags"] = { tags: tags.map((name) => name.substring(4)) };
  m.result.changes.push({
    kind: "equivalent",
    location: `${location}/minecraft:tags`,
    before: tags.join(", "),
    after: short(components["minecraft:tags"]),
    message: "tag:* components became minecraft:tags.",
  });
}

/**
 * Item fields that, from format 1.21.40, must be true or false, a whole number, or a number: numbers and
 * booleans are no longer interchangeable, and a fraction isn't a whole number. Taken from the types in
 * Mojang's vanilla item JSON schemas (bedrock-samples metadata/json_schemas/server/item: ItemDocument.json
 * for 1.26.30, 1.26.50 and beta, and the 1.20.50 components). Paths start at the item definition; "[]" is any
 * array entry and "*" any property. A field whose schema allows both a boolean and a number is left out.
 * Block state values can be true or false, a whole number or a string, so only a fraction is wrong there.
 * storage_item's max_weight_limit and weight_in_storage_item were whole numbers until 1.21.60 removed
 * them, so the newer schemas don't list them.
 */
const ITEM_VALUE_TYPES: Record<string, "boolean" | "integer" | "number" | "state"> = {
  "components/minecraft:allow_off_hand": "boolean",
  "components/minecraft:allow_off_hand/value": "boolean",
  "components/minecraft:block_placer/aligned_placement": "boolean",
  "components/minecraft:block_placer/replace_block_item": "boolean",
  "components/minecraft:can_destroy_in_creative": "boolean",
  "components/minecraft:can_destroy_in_creative/value": "boolean",
  "components/minecraft:digger/use_efficiency": "boolean",
  "components/minecraft:fire_resistant/value": "boolean",
  "components/minecraft:food/can_always_eat": "boolean",
  "components/minecraft:glint": "boolean",
  "components/minecraft:glint/value": "boolean",
  "components/minecraft:hand_equipped": "boolean",
  "components/minecraft:hand_equipped/value": "boolean",
  "components/minecraft:interact_button": "boolean",
  "components/minecraft:liquid_clipped": "boolean",
  "components/minecraft:liquid_clipped/value": "boolean",
  "components/minecraft:shooter/ammunition/[]/search_inventory": "boolean",
  "components/minecraft:shooter/ammunition/[]/use_in_creative": "boolean",
  "components/minecraft:shooter/ammunition/[]/use_offhand": "boolean",
  "components/minecraft:shooter/charge_on_draw": "boolean",
  "components/minecraft:shooter/scale_power_by_draw_duration": "boolean",
  "components/minecraft:should_despawn": "boolean",
  "components/minecraft:should_despawn/value": "boolean",
  "components/minecraft:stacked_by_data": "boolean",
  "components/minecraft:stacked_by_data/value": "boolean",
  "components/minecraft:storage_item/allow_nested_storage_items": "boolean",
  "components/minecraft:throwable/do_swing_animation": "boolean",
  "components/minecraft:throwable/scale_power_by_draw_duration": "boolean",
  "components/minecraft:use_modifiers/emit_vibrations": "boolean",
  "components/minecraft:wearable/hides_player_location": "boolean",
  "description/menu_category/is_hidden_in_commands": "boolean",
  "components/minecraft:bundle_interaction/num_viewable_slots": "integer",
  "components/minecraft:compostable/composting_chance": "integer",
  "components/minecraft:damage": "integer",
  "components/minecraft:damage/value": "integer",
  "components/minecraft:digger/destroy_speeds/[]/speed": "integer",
  "components/minecraft:durability/damage_chance/max": "integer",
  "components/minecraft:durability/damage_chance/min": "integer",
  "components/minecraft:durability/max_durability": "integer",
  "components/minecraft:durability_sensor/durability_thresholds/[]/durability": "integer",
  "components/minecraft:dyeable/default_color/[]": "integer",
  "components/minecraft:enchantable/value": "integer",
  "components/minecraft:food/nutrition": "integer",
  "components/minecraft:kinetic_weapon/damage_conditions/max_duration": "integer",
  "components/minecraft:kinetic_weapon/delay": "integer",
  "components/minecraft:kinetic_weapon/dismount_conditions/max_duration": "integer",
  "components/minecraft:kinetic_weapon/knockback_conditions/max_duration": "integer",
  "components/minecraft:max_stack_size": "integer",
  "components/minecraft:max_stack_size/value": "integer",
  "components/minecraft:record/comparator_signal": "integer",
  "components/minecraft:repairable/repair_items/[]/repair_amount/version": "integer",
  "components/minecraft:storage_item/max_slots": "integer",
  "components/minecraft:storage_weight_limit/max_weight_limit": "integer",
  "components/minecraft:storage_weight_modifier/weight_in_storage_item": "integer",
  "components/minecraft:wearable/protection": "integer",
  "components/minecraft:cooldown/duration": "number",
  "components/minecraft:food/saturation_modifier": "number",
  "components/minecraft:fuel": "number",
  "components/minecraft:fuel/duration": "number",
  "components/minecraft:kinetic_weapon/creative_reach/max": "number",
  "components/minecraft:kinetic_weapon/creative_reach/min": "number",
  "components/minecraft:kinetic_weapon/damage_conditions/min_relative_speed": "number",
  "components/minecraft:kinetic_weapon/damage_conditions/min_speed": "number",
  "components/minecraft:kinetic_weapon/damage_modifier": "number",
  "components/minecraft:kinetic_weapon/damage_multiplier": "number",
  "components/minecraft:kinetic_weapon/dismount_conditions/min_relative_speed": "number",
  "components/minecraft:kinetic_weapon/dismount_conditions/min_speed": "number",
  "components/minecraft:kinetic_weapon/hitbox_margin": "number",
  "components/minecraft:kinetic_weapon/knockback_conditions/min_relative_speed": "number",
  "components/minecraft:kinetic_weapon/knockback_conditions/min_speed": "number",
  "components/minecraft:kinetic_weapon/reach/max": "number",
  "components/minecraft:kinetic_weapon/reach/min": "number",
  "components/minecraft:piercing_weapon/creative_reach/max": "number",
  "components/minecraft:piercing_weapon/creative_reach/min": "number",
  "components/minecraft:piercing_weapon/hitbox_margin": "number",
  "components/minecraft:piercing_weapon/reach/max": "number",
  "components/minecraft:piercing_weapon/reach/min": "number",
  "components/minecraft:projectile/minimum_critical_power": "number",
  "components/minecraft:record/duration": "number",
  "components/minecraft:repairable/repair_items/[]/repair_amount": "number",
  "components/minecraft:shooter/max_draw_duration": "number",
  "components/minecraft:swing_duration/value": "number",
  "components/minecraft:throwable/launch_power_scale": "number",
  "components/minecraft:throwable/max_draw_duration": "number",
  "components/minecraft:throwable/max_launch_power": "number",
  "components/minecraft:throwable/min_draw_duration": "number",
  "components/minecraft:use_modifiers/movement_modifier": "number",
  "components/minecraft:use_modifiers/use_duration": "number",
  "components/minecraft:storage_item/max_weight_limit": "integer",
  "components/minecraft:storage_item/weight_in_storage_item": "integer",
  "components/minecraft:block_placer/use_on/[]/states/*": "state",
  "components/minecraft:digger/destroy_speeds/[]/block/states/*": "state",
  "components/minecraft:entity_placer/dispense_on/[]/states/*": "state",
  "components/minecraft:entity_placer/use_on/[]/states/*": "state",
};

/** The values at a path such as "components/minecraft:shooter/ammunition/[]/use_offhand" inside `value`. */
function valuesAt(value: any, segments: string[]): unknown[] {
  if (!segments.length) return [value];
  const [first, ...rest] = segments;
  if (first === "[]") return Array.isArray(value) ? value.flatMap((v) => valuesAt(v, rest)) : [];
  const isObject = !!value && typeof value === "object" && !Array.isArray(value);
  if (!isObject) return [];
  if (first === "*") return Object.values(value).flatMap((v) => valuesAt(v, rest));
  return Object.prototype.hasOwnProperty.call(value, first) ? valuesAt(value[first], rest) : [];
}

const VALUE_TYPE_RULES = {
  boolean: { isWrong: (v: unknown) => typeof v === "number", what: "a number", use: "true or false" },
  integer: {
    isWrong: (v: unknown) => typeof v === "boolean" || (typeof v === "number" && !Number.isInteger(v)),
    what: "true or false, or a fraction",
    use: "a whole number",
  },
  number: { isWrong: (v: unknown) => typeof v === "boolean", what: "true or false", use: "a number" },
  state: {
    isWrong: (v: unknown) => typeof v === "number" && !Number.isInteger(v),
    what: "a fraction",
    use: "a whole number, true or false, or a string",
  },
};

/**
 * From format 1.21.40, an item stops loading when a field holds the wrong kind of value (ITEM_VALUE_TYPES).
 * Runs after the other changes, so renamed components (minecraft:foil to minecraft:glint) are checked too.
 */
function checkItemValueTypes(m: IMigration, def: any) {
  if (!crosses(m, "1.21.40")) return;
  for (const [field, type] of Object.entries(ITEM_VALUE_TYPES)) {
    const rule = VALUE_TYPE_RULES[type];
    if (!valuesAt(def, field.split("/")).some(rule.isWrong)) continue;
    issue(
      m,
      "manualReview",
      field,
      `From format 1.21.40, ${field.replace(/\/\[\]/g, "[]").replace(/\/\*$/, " values")} can't be ${rule.what}.`,
      `Use ${rule.use} instead, checking in game that the item behaves the same, then upgrade again.`
    );
  }
}

function migrateItemComponents(m: IMigration, components: any, location: string) {
  const useModifiers = components["minecraft:use_modifiers"];
  if (useModifiers && typeof useModifiers === "object" && !("start_using" in useModifiers) && crosses(m, "1.26.30")) {
    useModifiers.start_using = "always";
    m.result.changes.push({
      kind: "equivalent",
      location: `${location}/minecraft:use_modifiers`,
      after: 'start_using: "always"',
      message: 'From format 1.26.30, start_using defaults to "if_first"; setting it keeps the old behavior.',
    });
  }
  if ("minecraft:foil" in components && !("minecraft:glint" in components) && crosses(m, "1.20.20")) {
    components["minecraft:glint"] = components["minecraft:foil"];
    delete components["minecraft:foil"];
    m.result.changes.push({
      kind: "equivalent",
      location: `${location}/minecraft:foil`,
      after: "minecraft:glint",
      message: "minecraft:foil was renamed minecraft:glint.",
    });
  }
  const icon = components["minecraft:icon"];
  if (icon && typeof icon === "object" && typeof icon.texture === "string" && !icon.textures && crosses(m, "1.20.60")) {
    components["minecraft:icon"] = { textures: { default: icon.texture } };
    m.result.changes.push({
      kind: "equivalent",
      location: `${location}/minecraft:icon`,
      before: short(icon),
      after: short(components["minecraft:icon"]),
      message: "minecraft:icon's texture became textures.default.",
    });
  }
}

/** Renames parameters inside a component, when the upgrade crosses the version that renamed them. */
function renameFields(
  m: IMigration,
  components: any,
  location: string,
  component: string,
  version: string,
  renames: { [from: string]: string }
) {
  const value = components[component];
  if (!value || typeof value !== "object" || Array.isArray(value) || !crosses(m, version)) return;
  for (const [from, to] of Object.entries(renames)) {
    if (!(from in value)) continue;
    if (to in value) {
      issue(
        m,
        "manualReview",
        `${location}/${component}/${from}`,
        `${component} has both ${from} and ${to}; ${from} was renamed ${to} in format ${version}.`,
        `Keep the value you want in ${to}, remove ${from}, then upgrade again.`
      );
      continue;
    }
    value[to] = value[from];
    delete value[from];
    m.result.changes.push({
      kind: "equivalent",
      location: `${location}/${component}/${from}`,
      after: to,
      message: `${component}'s ${from} was renamed ${to} in format ${version}.`,
    });
  }
}

const GEOMETRY = "minecraft:geometry";
const MATERIALS = "minecraft:material_instances";

/**
 * Component names the 1.26.20 block parser rejects, from Mojang's 1.26.20 Blocks.json and Permutation.json
 * (components.propertyNames). Older formats ignored these leftovers once they stopped working, so they're
 * checked when an upgrade crosses 1.26.20, whenever they stopped working.
 */
const FORBIDDEN_FROM_1_26_20 = [
  "minecraft:on_interact",
  "minecraft:breathability",
  "minecraft:unit_cube",
  "minecraft:on_fall_on",
  "minecraft:on_placed",
  "minecraft:on_player_destroyed",
  "minecraft:on_player_placing",
  "minecraft:on_step_off",
  "minecraft:on_step_on",
  "minecraft:queued_ticking",
  "minecraft:random_ticking",
];
/** Components that, from 1.26.20, can only be in the root components, not a permutation. */
const ROOT_ONLY_FROM_1_26_20 = [
  "minecraft:redstone_consumer",
  "minecraft:block_entity",
  "minecraft:support",
  "minecraft:embedded_visual",
  "minecraft:flower_pottable",
  "minecraft:item_visual",
];

/** The format a block component stopped working at, from EVENT_TRIGGERS and REMOVED. */
function blockComponentStoppedAt(name: string): string | undefined {
  const trigger = Object.prototype.hasOwnProperty.call(EVENT_TRIGGERS.block, name)
    ? EVENT_TRIGGERS.block[name]
    : undefined;
  return trigger?.version ?? REMOVED.find((r) => r.kind === "block" && r.name === name)?.version;
}

/** The culling_shape identifiers format 1.26.20 accepts (Mojang's 1.26.20 Detailed Geometry schema). */
const CULLING_SHAPE = /^(?:minecraft:empty|minecraft:unit_cube|(?!minecraft:)[a-z0-9].*[a-z0-9])$/i;

/**
 * Where a block's components hold a geometry and material instances: the components themselves, and the item
 * and flower-pot visuals, which embed the same two types (Mojang's Item Visual and Embedded Visual schemas
 * reference Geometry and Material Instances Component), so the same format changes apply to them.
 */
function renderSlots(components: any, location: string) {
  const slots = [{ holder: components, geometry: GEOMETRY, materials: MATERIALS, location }];
  for (const visual of ["minecraft:item_visual", "minecraft:embedded_visual"]) {
    const holder = components[visual];
    if (holder && typeof holder === "object" && !Array.isArray(holder)) {
      slots.push({ holder, geometry: "geometry", materials: "material_instances", location: `${location}/${visual}` });
    }
  }
  return slots;
}

/** Per block definition: for each permutation's components, whether its condition's group sets each one. */
const permutationGroups = new WeakMap<object, Map<object, { geometry: boolean; materials: boolean }>>();

/**
 * Whether the permutations with the same condition as the one whose components are given (they always apply
 * together) set geometry and material instances. Indexed once per definition, so large blocks stay linear.
 */
function permutationGroupFor(def: any, components: object) {
  let index = permutationGroups.get(def);
  if (!index) {
    index = new Map();
    const byCondition = new Map<unknown, { geometry: boolean; materials: boolean }>();
    for (const p of Array.isArray(def.permutations) ? def.permutations : []) {
      const c = p?.components;
      if (!c || typeof c !== "object") continue;
      const key = typeof p.condition === "string" ? p.condition : c;
      const group = byCondition.get(key) ?? { geometry: false, materials: false };
      group.geometry ||= GEOMETRY in c;
      group.materials ||= MATERIALS in c;
      byCondition.set(key, group);
      index.set(c, group);
    }
    permutationGroups.set(def, index);
  }
  return index.get(components);
}

function migrateBlockComponents(m: IMigration, def: any, components: any, location: string, inPermutation: boolean) {
  for (const rename of BLOCK_RENAMES) {
    if (!(rename.from in components) || compareBedrockVersions(m.from, rename.since) >= 0) continue;
    const before = components[rename.from];
    const after = rename.convert(before);
    if (after === undefined || rename.to in components) {
      issue(
        m,
        "manualReview",
        `${location}/${rename.from}`,
        `${rename.from} can't be converted to ${rename.to} automatically (${after === undefined ? "unexpected value" : `${rename.to} is already set`}).`,
        `Replace ${rename.from} with ${rename.to} by hand.`
      );
      continue;
    }
    delete components[rename.from];
    components[rename.to] = after;
    m.result.changes.push({
      kind: rename.kind,
      location: `${location}/${rename.from}`,
      before: short(before),
      after: `${rename.to}: ${short(after)}`,
      message:
        rename.kind === "compensated"
          ? `${rename.from} became ${rename.to}; the new value is the closest match, so check it in game.`
          : `${rename.from} became ${rename.to} with the same value.`,
    });
  }

  renameFields(m, components, location, "minecraft:flammable", "1.19.10", {
    flame_odds: "catch_chance_modifier",
    burn_odds: "destroy_chance_modifier",
  });
  renameFields(m, components, location, "minecraft:crafting_table", "1.19.10", { custom_description: "table_name" });
  const table = components["minecraft:crafting_table"];
  if (table && typeof table === "object" && "grid_size" in table && crosses(m, "1.19.10")) {
    if (table.grid_size === 3) {
      delete table.grid_size;
      m.result.changes.push({
        kind: "equivalent",
        location: `${location}/minecraft:crafting_table/grid_size`,
        message: "grid_size was removed in format 1.19.10; 3 was its only supported value.",
      });
    } else {
      issue(
        m,
        "manualReview",
        `${location}/minecraft:crafting_table/grid_size`,
        "grid_size was removed in format 1.19.10, and only 3 was ever supported.",
        "Remove grid_size, then upgrade again."
      );
    }
  }
  renameFields(m, components, location, "minecraft:redstone_consumer", "1.26.0", {
    propogates_power: "propagates_power",
  });
  const displayName = components["minecraft:display_name"];
  if (typeof displayName === "string" && crosses(m, "1.19.30")) {
    components["minecraft:display_name"] = `tile.${displayName}.name`;
    m.result.changes.push({
      kind: "equivalent",
      location: `${location}/minecraft:display_name`,
      before: displayName,
      after: components["minecraft:display_name"],
      message:
        'From format 1.19.30, display_name no longer gets "tile." and ".name" added; adding them keeps the same text.',
    });
  }

  if (crosses(m, "1.26.0")) {
    for (const slot of renderSlots(components, location)) {
      const geometry = slot.holder[slot.geometry];
      const id = typeof geometry === "string" ? geometry : geometry?.identifier;
      if (id !== "minecraft:geometry.full_block") continue;
      if (typeof geometry === "string") slot.holder[slot.geometry] = "minecraft:geometry.full_block_v1";
      else geometry.identifier = "minecraft:geometry.full_block_v1";
      m.result.changes.push({
        kind: "equivalent",
        location: `${slot.location}/${slot.geometry}`,
        before: id,
        after: "minecraft:geometry.full_block_v1",
        message:
          "From format 1.26.0, minecraft:geometry.full_block is a different model; full_block_v1 keeps the old one.",
      });
    }
    const rules = components["minecraft:liquid_detection"]?.detection_rules;
    if (Array.isArray(rules) && rules.some((r) => r && typeof r === "object" && !("use_liquid_clipping" in r))) {
      for (const r of rules)
        if (r && typeof r === "object" && !("use_liquid_clipping" in r)) r.use_liquid_clipping = true;
      m.result.changes.push({
        kind: "equivalent",
        location: `${location}/minecraft:liquid_detection`,
        after: "use_liquid_clipping: true",
        message: "From format 1.26.0, use_liquid_clipping defaults to false; setting it keeps the old behavior.",
      });
    }
  }

  if (crosses(m, "1.21.80")) {
    // A permutation is checked only when it sets one of the two, together with the root components it adds
    // to and the other permutations with the same condition, which always apply with it.
    const has = (c: any, name: string) => !!c && typeof c === "object" && name in c;
    if (!inPermutation || has(components, GEOMETRY) || has(components, MATERIALS)) {
      const group = inPermutation ? permutationGroupFor(def, components) : undefined;
      const effective = (name: string, inGroup: boolean) =>
        has(components, name) || (inPermutation && (has(def.components, name) || inGroup));
      if (effective(GEOMETRY, !!group?.geometry) !== effective(MATERIALS, !!group?.materials)) {
        issue(
          m,
          "manualReview",
          location,
          "From format 1.21.80, a block that uses minecraft:geometry or minecraft:material_instances needs both.",
          "Add the missing component, checking in game that the block looks the same, then upgrade again."
        );
      }
    }
  }

  if (crosses(m, "1.21.110")) {
    for (const slot of renderSlots(components, location)) {
      const materials = slot.holder[slot.materials];
      if (!materials || typeof materials !== "object") continue;
      const varied = Object.values(materials)
        .map((mi: any) => mi?.texture)
        .filter((t): t is string => typeof t === "string" && m.variationTextures.has(t));
      if (!varied.length) continue;
      m.result.changes.push({
        kind: "versionRaised",
        location: `${slot.location}/${slot.materials}`,
        message:
          `From format 1.21.110, a texture whose atlas entry lists variations can show a variation chosen by the ` +
          `block's position, where the old format always showed the first one. An atlas entry in this content with ` +
          `that name lists variations (${[...new Set(varied)].join(", ")}).`,
      });
    }
  }

  if (crosses(m, "1.26.20")) {
    // From 1.26.20 the block JSON parser is strict, so these stop the block loading (Mojang's 1.26.20 schemas).
    for (const slot of renderSlots(components, location)) {
      const shape = slot.holder[slot.geometry]?.culling_shape;
      if (typeof shape === "string" && !CULLING_SHAPE.test(shape)) {
        issue(
          m,
          "manualReview",
          `${slot.location}/${slot.geometry}/culling_shape`,
          `From format 1.26.20, culling_shape "${shape}" isn't allowed: in the minecraft namespace only minecraft:empty and minecraft:unit_cube exist, and other names must start and end with a letter or digit.`,
          "Rename the culling shape, then upgrade again."
        );
      }
    }
    for (const name of ["minecraft:light_emission", "minecraft:light_dampening"]) {
      if (!(name in components)) continue;
      const value = components[name];
      if (!(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 15)) {
        issue(
          m,
          "manualReview",
          `${location}/${name}`,
          `From format 1.26.20, ${name} must be a whole number from 0 to 15, not ${short(value)}.`,
          "Set it to the level the block shows in game today, then upgrade again."
        );
      }
    }
    // Names already reported (for example, an event trigger the upgrade also crosses) aren't repeated.
    for (const name of Object.keys(components)) {
      const where = `${location}/${name}`;
      if (m.issueLocations.has(where)) continue;
      if (FORBIDDEN_FROM_1_26_20.includes(name)) {
        const stoppedAt = blockComponentStoppedAt(name);
        issue(
          m,
          "manualReview",
          where,
          `From format 1.26.20, the block parser rejects ${name}` +
            (stoppedAt ? `, which stopped working at format ${stoppedAt}.` : "."),
          stoppedAt && compareBedrockVersions(m.from, stoppedAt) >= 0
            ? `Remove it (format ${m.from} already ignores it, so the block stays as it is today), then upgrade again.`
            : "Replace it as the format history describes, or remove it, then upgrade again."
        );
      } else if (inPermutation && ROOT_ONLY_FROM_1_26_20.includes(name)) {
        issue(
          m,
          "manualReview",
          where,
          `From format 1.26.20, ${name} can only be in the root components, not a permutation.`,
          "Remove it from the permutation, or move it to the root components if every permutation should have it " +
            "(choosing one value if the root already sets it), then upgrade again."
        );
      }
    }
    if ("minecraft:flower_pottable" in components && !inPermutation) {
      m.result.changes.push({
        kind: "versionRaised",
        location: `${location}/minecraft:flower_pottable`,
        message: "From format 1.26.20, blocks in flower pots are shown 2 pixels lower, to match vanilla.",
      });
    }
    for (const slot of renderSlots(components, location)) {
      const materials = slot.holder[slot.materials];
      if (
        materials &&
        typeof materials === "object" &&
        Object.values(materials).some((mi: any) => {
          if (!mi || typeof mi !== "object" || !("ambient_occlusion" in mi)) return false;
          const ao = mi.ambient_occlusion;
          return !(typeof ao === "number" && ao >= 0 && ao <= 10);
        })
      ) {
        issue(
          m,
          "manualReview",
          `${slot.location}/${slot.materials}`,
          "From format 1.26.20, ambient_occlusion must be a number from 0.0 to 10.0 (true, false, or a value outside that range stops the block loading).",
          "Set ambient_occlusion to an intensity (0.0 to 10.0), checking in game that shading matches."
        );
      }
    }
    const conditions = components["minecraft:placement_filter"]?.conditions;
    if (Array.isArray(conditions)) {
      let changed = false;
      for (const condition of conditions) {
        const faces = condition?.allowed_faces;
        if (!Array.isArray(faces) || !faces.some((f) => f === "all" || f === "side")) continue;
        const expanded = faces.flatMap((f) => (f === "all" ? ALL_FACES : f === "side" ? SIDE_FACES : [f]));
        condition.allowed_faces = expanded.filter((f, i) => expanded.indexOf(f) === i);
        changed = true;
      }
      if (changed) {
        m.result.changes.push({
          kind: "equivalent",
          location: `${location}/minecraft:placement_filter`,
          message: 'From format 1.26.20, allowed_faces lists faces by name instead of "all" or "side".',
        });
      }
    }
    if (
      inPermutation &&
      "minecraft:redstone_producer" in components &&
      !(def.components && typeof def.components === "object" && "minecraft:redstone_producer" in def.components)
    ) {
      issue(
        m,
        "manualReview",
        `${location}/minecraft:redstone_producer`,
        "From format 1.26.20, minecraft:redstone_producer in a permutation also has to be in the root components.",
        "Add minecraft:redstone_producer to the root components too, then upgrade again."
      );
    }
  }
  if (
    inPermutation &&
    m.to === "1.26.20" &&
    "minecraft:geometry" in components !== "minecraft:material_instances" in components
  ) {
    issue(
      m,
      "manualReview",
      location,
      "Format 1.26.20 doesn't allow minecraft:geometry or minecraft:material_instances alone in a permutation (1.26.30 allows it again).",
      "Upgrade to 1.26.30 or later instead."
    );
  }

  const collision = components["minecraft:collision_box"];
  if (collision && typeof collision === "object" && !Array.isArray(collision) && crosses(m, "1.26.60")) {
    components["minecraft:collision_box"] = [collision];
    m.result.changes.push({
      kind: "equivalent",
      location: `${location}/minecraft:collision_box`,
      before: short(collision),
      after: short([collision]),
      message: "From format 1.26.60, minecraft:collision_box takes an array of boxes.",
    });
  }
}

function migrateComponents(m: IMigration, def: any, components: any, location: string, inPermutation: boolean) {
  if (!components || typeof components !== "object") return;
  checkRemoved(m, components, location);
  checkEvents(m, components, location);
  migrateCreativeCategory(m, def, components, location);
  migrateTags(m, components, location);
  if (m.kind === "item") migrateItemComponents(m, components, location);
  else migrateBlockComponents(m, def, components, location, inPermutation);
}

function migrateBlockDescription(m: IMigration, def: any) {
  const description = def.description ?? {};
  if (description.properties && !description.states && crosses(m, "1.20.10")) {
    description.states = description.properties;
    delete description.properties;
    m.result.changes.push({
      kind: "equivalent",
      location: "description/properties",
      after: "description/states",
      message: "Block properties were renamed states.",
    });
  }
  for (const flag of ["register_to_creative_menu", "is_experimental"]) {
    if (!(flag in description)) continue;
    if (description[flag] === false) {
      delete description[flag];
      m.result.changes.push({
        kind: "equivalent",
        location: `description/${flag}`,
        message: `Removed ${flag}: false, which is now the default.`,
      });
    } else {
      issue(
        m,
        "manualReview",
        `description/${flag}`,
        `description.${flag} was removed.`,
        flag === "register_to_creative_menu"
          ? 'Replace it with description.menu_category, e.g. { "category": "construction" }.'
          : "Remove it; blocks no longer need an experiment flag."
      );
    }
  }
}

/** Plan the migration of one item or block definition to `target`, editing `json` in place. */
/** From format 1.26.20, the block's traits and menu category are validated strictly (Mojang's 1.26.20 schemas). */
function checkBlockDescription(m: IMigration, def: any) {
  if (!crosses(m, "1.26.20")) return;
  const placement = def.description?.traits?.["minecraft:placement_direction"];
  if (placement && typeof placement === "object") {
    const offset = placement.y_rotation_offset;
    if (typeof offset === "number" && !(offset >= 0 && offset <= 360 && offset % 90 === 0)) {
      issue(
        m,
        "manualReview",
        "description/traits/minecraft:placement_direction/y_rotation_offset",
        `From format 1.26.20, y_rotation_offset must be 0, 90, 180, 270 or 360, not ${offset}.`,
        "Set it to the nearest of those, checking in game that placed blocks face the same way, then upgrade again."
      );
    }
    const states = Array.isArray(placement.enabled_states) ? placement.enabled_states : [];
    if ("blocks_to_corner_with" in placement && !states.includes("minecraft:corner_and_cardinal_direction")) {
      issue(
        m,
        "manualReview",
        "description/traits/minecraft:placement_direction/blocks_to_corner_with",
        'From format 1.26.20, blocks_to_corner_with needs "minecraft:corner_and_cardinal_direction" in enabled_states.',
        "Add that state, or remove blocks_to_corner_with, then upgrade again."
      );
    }
  }
  const menu = def.description?.menu_category;
  if (menu && typeof menu === "object" && !Array.isArray(menu)) {
    if (!("category" in menu)) {
      issue(
        m,
        "manualReview",
        "description/menu_category",
        "From format 1.26.20, description.menu_category needs a category.",
        `Add a category (${MENU_CATEGORIES.join(", ")}), then upgrade again.`
      );
    }
    if (typeof menu.group === "string" && !/^\S+$/.test(menu.group)) {
      issue(
        m,
        "manualReview",
        "description/menu_category/group",
        "From format 1.26.20, menu_category.group can't be empty or contain spaces.",
        "Remove the group, or give it a namespaced name, then upgrade again."
      );
    }
  }
}

export function migrateDefinition(
  kind: DefinitionKind,
  json: any,
  target: string,
  variationTextures: ReadonlySet<string> = new Set()
): IMigrationResult {
  const result: IMigrationResult = { changes: [], issues: [] };
  if (!json || typeof json !== "object" || Array.isArray(json)) return result;
  const def = json[`minecraft:${kind}`];
  const format = typeof json.format_version === "string" ? json.format_version : undefined;
  if (!def || typeof def !== "object" || !format || compareBedrockVersions(format, target) >= 0) return result;
  const m: IMigration = { kind, from: format, to: target, result, variationTextures, issueLocations: new Set() };

  for (const part of ["description", "components"]) {
    if (def[part] !== undefined && (!def[part] || typeof def[part] !== "object" || Array.isArray(def[part]))) {
      issue(m, "manualReview", part, `${part} isn't an object.`, `Fix ${part}, then upgrade again.`);
      return result;
    }
  }
  if (kind === "item" && compareBedrockVersions(format, ITEMS_DOCUMENTED_FROM) < 0) {
    issue(
      m,
      "manualReview",
      "format_version",
      `Item format changes before ${ITEMS_DOCUMENTED_FROM} aren't documented, so the upgrade can't check that format ${format} reads the same way at ${target}.`,
      `Move the item to format ${ITEMS_DOCUMENTED_FROM} or later by hand (or rebuild it with mct add item), checking each component, then upgrade again.`
    );
    return result;
  }

  if (def.events !== undefined && crosses(m, kind === "item" ? "1.21.0" : "1.20.80")) {
    issue(
      m,
      "noEquivalent",
      "events",
      `${kind === "item" ? "Item" : "Block"} events came from Holiday Creator Features, which current Minecraft no longer runs; there's no JSON replacement.`,
      `Move each event's actions into ${kind === "item" ? "an item" : "a block"} custom component in a script, then upgrade again.`
    );
  }

  if (kind === "block") migrateBlockDescription(m, def);
  migrateComponents(m, def, def.components, "components", false);
  if (Array.isArray(def.permutations)) {
    def.permutations.forEach((p: any, i: number) =>
      migrateComponents(m, def, p?.components, `permutations/${i}/components`, true)
    );
  }
  if (kind === "item") migrateDescriptionCategory(m, def);
  migrateMenuGroup(m, def);
  if (kind === "item") checkItemValueTypes(m, def);
  if (kind === "block") checkBlockDescription(m, def);

  json.format_version = target;
  return result;
}

/**
 * The terrain atlas entries in the content's terrain_texture.json files that list variations. From
 * block format 1.21.110 those show a variation per position, where older formats always showed the first.
 * Vanilla atlas entries aren't in the content, so a block using one is only covered by the playtest item.
 */
async function findVariationTextures(ctx: UpgradeContext): Promise<Set<string>> {
  const names = new Set<string>();
  for (const path of ctx.files) {
    if (!path.toLowerCase().endsWith("textures/terrain_texture.json")) continue;
    let atlas: any;
    try {
      // Only read to find variations, never rewritten, so a lenient parse is fine and adds no note.
      atlas = parseJsonWithComments(await ctx.readText(path), true);
    } catch {
      continue;
    }
    const data = atlas?.texture_data;
    if (!data || typeof data !== "object") continue;
    for (const [name, entry] of Object.entries<any>(data)) {
      // A variation object can be the entry's textures, or one of the textures in an array.
      const textures = entry?.textures;
      const candidates = Array.isArray(textures) ? textures : [textures];
      if (candidates.some((t: any) => Array.isArray(t?.variations) && t.variations.length > 1)) names.add(name);
    }
  }
  return names;
}

export async function upgradeFormatVersions(ctx: UpgradeContext) {
  const target = ctx.options.target.version;
  const variationTextures = await findVariationTextures(ctx);
  for (const pack of ctx.packs) {
    if (pack.kind !== "behavior") continue;
    for (const kind of ["item", "block"] as DefinitionKind[]) {
      for (const path of ctx.definitionFiles(pack, kind)) {
        const json = await ctx.readJson(path);
        if (!json || typeof json !== "object" || Array.isArray(json)) continue;
        const before = json.format_version;
        const result = migrateDefinition(kind, json, target, variationTextures);
        if (result.issues.length) {
          for (const issue of result.issues) {
            ctx.add({
              area: "formatversions",
              kind: issue.kind,
              path,
              location: issue.location,
              message: `${issue.message} The file stays at format_version ${before}, where it keeps loading as it does today.`,
              suggestion: issue.suggestion,
            });
          }
          continue;
        }
        if (json.format_version === before) continue;
        ctx.writeJson(path, json);
        ctx.requireClient(target);
        ctx.add({
          area: "formatversions",
          kind: "versionRaised",
          path,
          location: "format_version",
          before,
          after: target,
          message: `Moved the ${kind} definition from format_version ${before} to ${target}. Minecraft now reads it by ${target} rules.`,
        });
        for (const change of result.changes) ctx.add({ area: "formatversions", path, ...change });
        ctx.checklist.add(
          `Use each upgraded ${kind} in game (place, break, craft, or use it), compare with the original, and check the content log for errors.`
        );
      }
    }
  }
}
