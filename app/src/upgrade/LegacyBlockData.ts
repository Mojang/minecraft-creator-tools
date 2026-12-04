// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * LegacyBlockData - the modern block that an old numeric block data value stood for, for the blocks where
 * that's certain.
 *
 * Commands before command version 1.19.70 named a block by id and data value (`wool 14`). Current commands
 * name it by id and block states (`red_wool`, `stone_button ["facing_direction"=5,"button_pressed_bit"=true]`).
 * Which block a data value meant is a game fact, so the mapping is small and explicit:
 *   - Color families that became one id per color (data 0-15 is the color): wool, carpet, concrete,
 *     concrete_powder, stained_glass, and stained_hardened_clay (now terracotta). All were split by 1.20.50,
 *     before the oldest upgrade target.
 *   - planks: data 0-5 is the wood type.
 *   - stone_button and wooden_button: bits 0-2 are facing_direction (0-5) and bit 3 is button_pressed_bit.
 *   - SINGLE_VARIANT_BLOCKS: blocks that only ever had data value 0, under the same id, and have no block
 *     states today.
 * Each modern block has exactly the block states the data value set, no more (LegacyBlockDataTest checks this
 * against the engine's block list), so naming all of them places and matches exactly the same block. Every
 * other id and data value returns undefined, and the command is left for review. "Any variant" (-1) never
 * maps: it matched a set of blocks, which one block can't express.
 *
 * Ids that are also the name of a group that was later split, such as stone, sand, dirt, and sponge, aren't
 * single-variant: older Minecraft versions read them as the whole group in some commands.
 */

const COLORS = [
  "white",
  "orange",
  "magenta",
  "light_blue",
  "yellow",
  "lime",
  "pink",
  "gray",
  "light_gray",
  "cyan",
  "purple",
  "blue",
  "brown",
  "green",
  "red",
  "black",
];

/** Old id -> suffix of the modern per-color id. */
const COLOR_FAMILIES: Readonly<Record<string, string>> = {
  wool: "_wool",
  carpet: "_carpet",
  concrete: "_concrete",
  concrete_powder: "_concrete_powder",
  stained_glass: "_stained_glass",
  stained_hardened_clay: "_terracotta",
};

const PLANKS = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak"];

const BUTTONS = new Set(["stone_button", "wooden_button"]);

export const SINGLE_VARIANT_BLOCKS: ReadonlySet<string> = new Set([
  "air",
  "barrier",
  "beacon",
  "bookshelf",
  "brick_block",
  "clay",
  "coal_block",
  "coal_ore",
  "cobblestone",
  "crafting_table",
  "diamond_block",
  "diamond_ore",
  "emerald_block",
  "emerald_ore",
  "end_stone",
  "glass",
  "glowstone",
  "gold_block",
  "gold_ore",
  "gravel",
  "ice",
  "iron_block",
  "iron_ore",
  "lapis_block",
  "lapis_ore",
  "mossy_cobblestone",
  "nether_brick",
  "netherrack",
  "obsidian",
  "packed_ice",
  "quartz_ore",
  "redstone_block",
  "sea_lantern",
  "snow",
  "soul_sand",
]);

export type BlockStateValue = string | number | boolean;

export interface IModernBlock {
  /** Block id, keeping a "minecraft:" prefix when the old id had one. */
  name: string;
  /** Every block state the old data value set, in the order they're written. */
  states: [string, BlockStateValue][];
}

/** The id without a "minecraft:" prefix, lowercased; undefined for other namespaces. */
export function vanillaBlockId(id: string): string | undefined {
  const lower = id.toLowerCase();
  if (lower.startsWith("minecraft:")) return lower.substring(10);
  return lower.includes(":") ? undefined : lower;
}

/** The modern block for an old id and data value, or undefined when it isn't known for certain. */
export function modernBlockFor(id: string, data: number): IModernBlock | undefined {
  const bare = vanillaBlockId(id);
  if (bare === undefined || !Number.isInteger(data)) return undefined;
  const prefix = id.toLowerCase().startsWith("minecraft:") ? "minecraft:" : "";
  const block = (name: string, states: [string, BlockStateValue][] = []) => ({ name: prefix + name, states });

  const colorSuffix = COLOR_FAMILIES[bare];
  if (colorSuffix) return data >= 0 && data < COLORS.length ? block(COLORS[data] + colorSuffix) : undefined;
  if (bare === "planks") return data >= 0 && data < PLANKS.length ? block(PLANKS[data] + "_planks") : undefined;
  if (BUTTONS.has(bare)) {
    const facing = data & 7;
    if (data < 0 || data > 15 || facing > 5) return undefined;
    return block(bare, [
      ["facing_direction", facing],
      ["button_pressed_bit", (data & 8) !== 0],
    ]);
  }
  if (SINGLE_VARIANT_BLOCKS.has(bare)) return data === 0 ? block(bare) : undefined;
  return undefined;
}

/**
 * Whether an id names a block that was never a group of variants under one id (a single-variant block, or a
 * button), so a block test of it means the same block before and after the split of other ids.
 */
export function isUnsplitBlock(id: string): boolean {
  const bare = vanillaBlockId(id);
  return bare !== undefined && (isSingleVariantBlock(id) || BUTTONS.has(bare));
}

/** Whether an id names one block with no variants, so a block test without a data value matched only it. */
export function isSingleVariantBlock(id: string): boolean {
  const bare = vanillaBlockId(id);
  return bare !== undefined && (SINGLE_VARIANT_BLOCKS.has(bare) || SPLIT_VARIANT_IDS.has(bare));
}

/** The one-per-variant ids the families above became; each has no block states. */
const SPLIT_VARIANT_IDS: ReadonlySet<string> = new Set([
  ...Object.values(COLOR_FAMILIES).flatMap((suffix) => COLORS.map((color) => color + suffix)),
  ...PLANKS.map((wood) => wood + "_planks"),
]);

function formatStateValue(value: BlockStateValue) {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** Command text for the block: the id, then its block states when it has any. */
export function formatModernBlock(block: IModernBlock): string {
  if (!block.states.length) return block.name;
  return `${block.name} [${block.states.map(([k, v]) => `${JSON.stringify(k)}=${formatStateValue(v)}`).join(",")}]`;
}
