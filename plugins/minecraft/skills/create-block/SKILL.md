---
name: create-block
description: Create a new placeable block for a Minecraft Bedrock Edition add-on from a plain description, or change one of the add-on's own blocks (for a texture-only change use design-model), such as a decorative, glowing, ore, crate, slab, stairs, or light-source block, or one with a custom 3D shape such as furniture, including its texture, sounds, mining time, drops, which way it faces, and whether it generates in the world. Use this whenever someone wants a new block or wants to change one of their blocks, for example "make a glowing mushroom block you can harvest", "add a ruby ore that generates underground", "create a stone brick variant", or "make my crate face the player". For mobs use create-mob, for handheld items use create-item, for redrawing a block's texture use design-model, for interactive behavior use add-script, and for structures built out of many blocks use Minecraft Creator Tools' designStructure tool directly. Not for Minecraft Java Edition mods (Forge, Fabric).
---

# Create or change a block

A block needs a behavior pack definition, a texture registered in `terrain_texture.json`, an entry in the resource pack's `blocks.json`, and a loot table only if it drops something other than itself. For a new block, the Minecraft Creator Tools MCP tool `createMinecraftContent` writes these from one definition; your job is to translate the request, then check and finish what it produces. For a block that already exists, skip to "Changing an existing block".

## 1. Understand the request

Work out, or choose sensible defaults for:

- Name and a short lowercase ID (`tin_ore`).
- Shape: full cube (default), slab, stairs, fence, wall, cross (plant-like), or custom.
- Behavior: light, mining time, resistance, flammability, gravity, facing, drops (by default, the block itself), and world generation.
- Look: color or pixel-art texture, whether it's see-through, and sound set (`stone`, `wood`, `gravel`, `grass`, `sand`, `glass`, `metal`, `cloth`, `snow`, `coral`).

Only ask when an answer would change the design a lot; otherwise pick defaults and say what you chose. Blocks that do something custom when clicked, stepped on, or otherwise used need add-script after the block JSON exists.

## 2. Pick the project folder and namespace

- Existing project: reuse its namespace from existing `identifier` values.
- New project: an empty folder and a short lowercase namespace (letters, digits, underscores). Never `minecraft`.
- Packs go in `behavior_packs/<pack>/` and `resource_packs/<pack>/` inside the project folder; never put a `manifest.json` directly in the project folder. Write files with paths relative to the project folder, and never outside it.

## 3. Generate with `createMinecraftContent`

Pass `outputPath` as an absolute path:

- **New project:** the project folder itself; don't add a subfolder. Use a folder that doesn't exist yet or is empty, and not one inside another project: the tool writes into a parent folder that has `behavior_packs/`, `resource_packs/`, or `package.json`. Check the `projectRoot` it returns.
- **The project already has packs:** a new scratch folder that doesn't exist yet, such as `<project>/.mct/scratch/<id>-1` (choose another number if it exists), never the project folder. If `<project>/.mct` or `<project>/.mct/scratch` is a symbolic link, use a new folder outside the project instead. Generating into an existing project rewrites the `manifest.json` of the first behavior pack and the first resource pack it finds: it drops extra modules (such as a `script` module) and dependencies (such as `@minecraft/server`), and resets `header.name`, `format_version`, and `min_engine_version`. Then merge the new files as "Adding to an existing project" describes.

The tool returns the `projectRoot` it used and the `filesWritten`; check them before you continue. Put blocks in `blockTypes`, and world generation in `features`:

```json
{
  "schemaVersion": "1.0.0",
  "namespace": "metals",
  "itemTypes": [{ "id": "raw_tin", "displayName": "Raw Tin", "color": "#B8B6A6" }],
  "blockTypes": [
    {
      "id": "tin_ore",
      "displayName": "Tin Ore",
      "traits": ["solid"],
      "destroyTime": 3,
      "mapColor": "#7C7A70",
      "sounds": "stone",
      "drops": [{ "item": "metals:raw_tin" }]
    }
  ],
  "features": [
    {
      "id": "tin_ore_feature",
      "spread": {
        "places": [
          {
            "type": "ore",
            "id": "metals:tin_ore",
            "replacesBlocks": ["minecraft:stone", "minecraft:deepslate"],
            "count": 4
          }
        ],
        "count": 3,
        "heightPlacement": { "type": "range", "min": -32, "max": 16 },
        "biomes": ["overworld"]
      }
    }
  ]
}
```

Useful traits: `solid`, `transparent`, `leaves`, `log`, `slab`, `stairs`, `fence`, `wall`, `door`, `trapdoor`, `container`, `workstation`, `light_source`, `gravity`, `button`, `lever`, `pressure_plate`, `redstone_signal`. `transparent` only lets light through; see-through blocks also need step 6. Use `states` and `permutations` for blocks that change (growth stages, on/off); those take native Minecraft JSON. `references/placement-and-worldgen.md` covers facing and world generation; `references/custom-shapes.md` covers custom geometry. `spread` only works for ores; plants, trees, and other placements need raw feature JSON.

Add `drops` only for something other than the block itself, like the ore above. Without `drops` or `minecraft:loot`, a block drops itself, so a `drops` entry that only gives back the block adds nothing. The example's `itemTypes` entry is shortened: with only a `color`, the generator draws a placeholder icon. Give every new item an `icon`, a 16x16 pixel-art silhouette of the object on a transparent background, with a dark outline and at least four colors, following the create-item skill's step 6, "Icon" (`getSkill` with `create-item`, or `mct skills create-item`), and preview it with `renderProjectContent`.

## 4. Check what was generated

Open `behavior_packs/<pack>/blocks/<id>.json` and compare it with the request. Known gaps as of Creator Tools 0.17:

- **Unknown fields are ignored, even in `features`; the tool's warnings name them.** A feature with the wrong shape is counted in the summary but produces no files. Confirm `features/` and `feature_rules/` files exist for each feature. Fix blocks by editing the generated file; running the tool again won't update a file that already exists.
- **Only ore world generation is complete.** Other placements and scatter fixes need `references/placement-and-worldgen.md`.
- **Drops aren't wired up.** For a block with `drops`, a loot table is written to `loot_tables/blocks/<id>.json`, but the block doesn't point to it, so it still drops itself. Add to the block's `components`:

  ```json
  "minecraft:loot": "loot_tables/blocks/tin_ore.json"
  ```

- **Sounds** live in `resource_packs/<pack>/blocks.json`, not the behavior file. That's expected.

## 5. Check its name

`createMinecraftContent` writes each `displayName` to `resource_packs/<pack>/texts/en_US.lang` (`tile.<namespace>:<id>.name` for blocks) and points the block's and item's `minecraft:display_name` at it. Check that the entries are there. If a block has no entry (Creator Tools 0.22 and earlier didn't write them, and blocks you made by hand won't have one), it shows as `tile.<namespace>:<id>.name` in game: run the debug-addon skill's names script with the display names the user asked for. `<debug-addon-skill-folder>` is the debug-addon skill's folder, next to this skill's folder; if it's missing, install the debug-addon skill too.

```bash
node "<debug-addon-skill-folder>/scripts/add-missing-names.mjs" "<project-folder>" --name "metals:tin_ore=Tin Ore"
```

In a project with other content, run it with `--dry-run` first: it names every mob, block, and item that lacks a name. If it lists content the user didn't ask about, add only the new names to `texts/en_US.lang` yourself instead.

## 6. Texture

Without a `texture`, the block gets a placeholder generated from `mapColor`. For a specific look at initial creation, pass `texture.all` with `pixelArt` in the definition. The generator makes one texture per block even if you pass per-face `up`/`down`/`side`; for different faces, draw the extra faces as new images (below) and give the block a `minecraft:material_instances` entry per face (`up`, `down`, `north`, `south`, `east`, `west`; there's no `side` key here, so keep `*` for the remaining faces), each with its own atlas key and the same `render_method` as `*`. To restyle a generated placeholder or existing block face, follow design-model step 5: create a 16x16 image at an **unused filename**, such as `resource_packs/<pack>/textures/blocks/<id>_custom_1.png`. The image tools never overwrite existing files.

After the image succeeds, use your agent's normal JSON-editing tools to update only the selected `texture_data[atlasKey].textures` value in `resource_packs/<pack>/textures/terrain_texture.json` to `textures/blocks/<id>_custom_1` (no `.png`). **Keep the atlas key and preserve unrelated entries**, other fields, texture variants, and other faces. If another item, block, or face uses the same key, add a new key for the new image instead and point only the requested one at it, keeping the old entry. Otherwise leave the block's `minecraft:material_instances`/resource pack `blocks.json` references to that key unchanged, and **keep the old image**; don't delete it to reuse its filename. If JSON editing isn't available, report the exact atlas entry still needing the change rather than claiming the new texture is connected.

For see-through blocks such as glass or ice, the `transparent` trait only lets light through. Also set `render_method` in the block's `minecraft:material_instances` to `blend` (partly see-through) or `alpha_test` (each pixel clear or solid), and give the texture alpha: in `pixelArt`, leave out `generate`, which paints an opaque background, and write see-through colors as `{ "hex": "#RRGGBBAA" }` or `{ "r": 200, "g": 230, "b": 255, "a": 110 }`; an `"a"` beside a six-digit `hex` is ignored. If the PNG still comes out opaque, draw a new one with see-through colors at an unused filename as above and point the atlas entry at it; don't delete the old PNG.

## Custom block shapes

Use `references/custom-shapes.md` for any block that isn't a cube, such as furniture or decorations. In short: resource-pack `.geo.json`, ideally with every cube inside x/z `-8..8` and y `0..16` (the game allows up to 30 pixels; the reference has a check to run); behavior block `minecraft:geometry`; namespaced `minecraft:material_instances` keys from `terrain_texture.json`; `"minecraft:light_dampening": 0` so it doesn't cast a full-block shadow; matching collision/selection boxes; and `minecraft:placement_direction` plus `minecraft:transformation` permutations when the front should face the player. Route interactive behavior to add-script.

## 7. Validate

Follow the debug-addon skill: run its validation script, fix technical errors until none remain, and report the remaining warnings (such as missing pack icons) without fixing them unless the user asks or is preparing a Marketplace submission.

## 8. Tell the user

Summarize the blocks created, the defaults you picked, and how to try it: find it in the creative inventory (Construction tab by default) or use `/give @s <namespace>:<id>`, then place and mine it. World generation only happens in newly generated chunks, so they need a new world or unexplored area to see ores. To check how it looks without Minecraft, follow the preview-content skill and show them the image. To browse it in 3D themselves, suggest they run `npx -y @minecraft/creator-tools@latest view -i "<project-folder>"`, a browser view with 3D previews. It runs until they stop it, so don't run it yourself.

## Adding to an existing project

After generating into a scratch folder (step 3):

1. Pick the target packs: the behavior and resource pack that hold the user's related content, which aren't always the first ones. If the project has no resource pack, copy the scratch resource pack in as a new pack under `resource_packs/`, with its manifest, and add its `header.uuid` and `header.version` to the behavior pack's `dependencies`. If it has no behavior pack, copy the scratch behavior pack in the same way and point its resource-pack dependency at the existing resource pack's `header.uuid` and `header.version`. Don't write through a symbolic link: if a target folder is one, stop and tell the user.
2. Before copying anything, list the new files in the scratch `behavior_packs/<pack>/` and `resource_packs/<pack>/` (such as `blocks/<id>.json`, `loot_tables/blocks/<id>.json`, `features/`, `feature_rules/`, and `textures/blocks/<id>.png`) and check each target path. First, set aside new files that are already there with the same content, such as a slab's shared geometry; they stay as they are. If a shared file like that differs, it's usually geometry, which blocks find by its `description.identifier`, not its file name: give the new copy an unused file name **and** an unused identifier (such as `geometry.<namespace>.<id>_slab`), and update `minecraft:geometry` in the new block files. Then check the rest: a new block, item, or entity `identifier` the packs already define (in any file), or a new atlas or sound key they already have, means the ID is taken, so choose another ID and generate again. Never copy the scratch `manifest.json` files into existing packs.
3. Copy the new files to the same paths inside the target packs.
4. The shared catalogs (`textures/item_texture.json`, `textures/terrain_texture.json`, `blocks.json`, `sounds.json`, `sounds/sound_definitions.json`) list many things. Add only the new entries inside their lists (`texture_data`, `entity_sounds.entities`, and so on), and leave existing entries and the files' other fields as they are.
5. Delete the scratch folder you created, then continue with step 4 on the copied files.

## Changing an existing block

1. Find the block's file (`behavior_packs/<pack>/blocks/*.json`, matched by `identifier`) and edit its components directly. Running `createMinecraftContent` again won't change a file that already exists.
2. Common changes: `minecraft:light_emission`, `minecraft:destructible_by_mining` (`seconds_to_destroy`), `minecraft:destructible_by_explosion`, `minecraft:friction`, `minecraft:loot`, `minecraft:map_color`, and `menu_category` in the description. Sounds are in the resource pack's `blocks.json`.
3. Validate with debug-addon, and tell the user what changed.

## If the MCP tools aren't available

This skill needs the Minecraft Creator Tools MCP server (`npx -y @minecraft/creator-tools@latest mcp`). If its tools are missing, tell the user and suggest adding that server. For a new, empty project only, the CLI can add content from Creator Tools' gallery templates as a fallback: run `npx -y @minecraft/creator-tools@latest add --list-types --json` to find a template ID (such as `cow` or `basicUnitCubeBlock`), then `npx -y @minecraft/creator-tools@latest add <template-id> <name> -i "<project-folder>" -y`, check that it exited with 0, and edit the files it added to match the request. The `entity`, `block`, and `item` shorthands need interactive template selection, so don't pass them with `-y`. Don't run `add` on a project that already has content: it writes into the project's packs and updates their manifests directly. There, write the files by hand following this skill, or ask the user to connect the MCP server. Adding needs the user to have accepted the Minecraft EULA themselves (`npx -y @minecraft/creator-tools@latest eula`). Never accept it on their behalf.
