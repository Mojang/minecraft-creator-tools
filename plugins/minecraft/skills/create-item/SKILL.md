---
name: create-item
description: Create a new item for a Minecraft Bedrock Edition add-on from a plain description, or change one of the add-on's own items (for an icon-only change use design-model), such as a weapon, tool, food, armor piece, throwable, or collectible, including its icon and crafting recipe (for vanilla recipes and items, use override-vanilla). Use this whenever someone wants a new item or wants to change one of their items, for example "add a magic hammer", "make a food that restores lots of hunger", "create ruby armor", "add a crafting recipe for my sword", or "make my sword do more damage". For mobs use create-mob, for placeable blocks use create-block, and for custom icon art use design-model. Not for Minecraft Java Edition mods (Forge, Fabric).
---

# Create or change an item

An item needs a behavior pack definition, an icon texture registered in `item_texture.json`, and usually a recipe. For a new item, the Minecraft Creator Tools MCP tool `createMinecraftContent` writes all of these from one definition; your job is to translate the request, then check and finish what it produces. For an item that already exists, skip to "Changing an existing item".

## 1. Understand the request

Work out, or choose sensible defaults for:

- Name and a short lowercase ID (`quartz_shovel`).
- What it is: weapon, tool (and which blocks it mines), food, armor (which slot), throwable, bow, or a plain material.
- Numbers that matter to the user: damage, durability, mining tier, nutrition, stack size.
- How players get it: a crafting recipe, a mob drop (see create-mob), or creative inventory only.
- How the icon looks (step 6).

Only ask when an answer would change the design a lot; otherwise pick defaults and say what you chose.

If the item should _do_ something custom when used, eaten, or when it hits or mines something, create the item first and route the behavior to add-script.

## 2. Pick the project folder and namespace

- Existing project: reuse its namespace from existing `identifier` values.
- New project: an empty folder and a short lowercase namespace (letters, digits, underscores). Never `minecraft`.
- Packs go in `behavior_packs/<pack>/` and `resource_packs/<pack>/` inside the project folder; never put a `manifest.json` directly in the project folder. Write files with paths relative to the project folder, and never outside it.

## 3. Generate with `createMinecraftContent`

Pass `outputPath` as an absolute path:

- **New project:** the project folder itself; don't add a subfolder. Use a folder that doesn't exist yet or is empty, and not one inside another project: the tool writes into a parent folder that has `behavior_packs/`, `resource_packs/`, or `package.json`. Check the `projectRoot` it returns.
- **The project already has packs:** a new scratch folder that doesn't exist yet, such as `<project>/.mct/scratch/<id>-1` (choose another number if it exists), never the project folder. If `<project>/.mct` or `<project>/.mct/scratch` is a symbolic link, use a new folder outside the project instead. Generating into an existing project rewrites the `manifest.json` of the first behavior pack and the first resource pack it finds: it drops extra modules (such as a `script` module) and dependencies (such as `@minecraft/server`), and resets `header.name`, `format_version`, and `min_engine_version`. Then merge the new files as "Adding to an existing project" describes.

The tool returns the `projectRoot` it used and the `filesWritten`; check them before you continue. Put items in `itemTypes` and recipes in `recipes`. Give each item an `icon` as step 6 describes; this example leaves them out to stay short:

```json
{
  "schemaVersion": "1.0.0",
  "namespace": "tinker",
  "itemTypes": [
    {
      "id": "quartz_shovel",
      "displayName": "Quartz Shovel",
      "traits": ["shovel"],
      "tool": { "durability": 300 }
    },
    {
      "id": "honey_bun",
      "displayName": "Honey Bun",
      "traits": ["food"],
      "food": { "nutrition": 5, "saturation": 0.6 }
    }
  ],
  "recipes": [
    {
      "id": "quartz_shovel",
      "type": "shaped",
      "pattern": ["Q", "S", "S"],
      "key": { "Q": "minecraft:quartz", "S": "minecraft:stick" },
      "result": "tinker:quartz_shovel"
    }
  ]
}
```

Pick traits by what the item does: `sword`, `pickaxe`, `axe`, `shovel`, `hoe`, `bow`, `crossbow`, `food`, `armor_helmet`, `armor_chestplate`, `armor_leggings`, `armor_boots`, `throwable`, `placeable`. Numbers go in their sub-objects (`weapon.damage`, `tool.durability`, `armor.defense`, `food.nutrition`), not at the top level. Throwables only work with a `projectile` entry, such as `"projectile": { "projectile": "minecraft:snowball" }`. Bows and crossbows need the fix in step 4 either way.

## 4. Check what was generated

Open `behavior_packs/<pack>/items/<id>.json` and compare it with the request. Known gaps as of Creator Tools 0.18:

- **Unknown fields are ignored.** A top-level `"damage": 9` is ignored, and the trait default is used instead; the tool's warnings name each ignored field, so read them. Fix the component in the generated file directly; running the tool again won't update a file that already exists.
- **Weapons and tools get no type tag, and tool tiers aren't applied.** Add `"minecraft:tags": { "tags": ["minecraft:is_shovel"] }` (or `is_sword`, `is_axe`, `is_pickaxe`, `is_hoe`) so the game treats the item as one. Mining tools also need a tier tag (such as `minecraft:iron_tier`) and a `minecraft:digger` speed that fits it (roughly wood 2, stone 4, iron 6, diamond 8, netherite 9); `tool.miningLevel` is ignored. Ask the user to confirm in game that blocks needing that tier (such as diamond ore for iron) drop their items.
- **Food status effects don't work in JSON.** The generator puts `effects` in `minecraft:food`, which current item formats don't support. Remove `effects` and apply the effect with an `onConsume` custom component from the add-script skill; if you don't, tell the user the effect isn't in yet.
- **Bows and crossbows don't shoot as generated.** The generator writes the deprecated `minecraft:use_duration`, and with `projectile` also a `minecraft:shooter` with a `projectiles` list and a `minecraft:chargeable` component, which current item formats don't use. In the item file, remove whichever of those it has and add the native components, using arrows as ammunition (any other ammunition item needs a `minecraft:projectile` component):

  ```json
  "minecraft:shooter": {
    "ammunition": [{ "item": "minecraft:arrow", "use_offhand": true, "search_inventory": true, "use_in_creative": true }],
    "max_draw_duration": 1.0,
    "scale_power_by_draw_duration": true,
    "charge_on_draw": false
  },
  "minecraft:use_modifiers": { "use_duration": 3600, "movement_modifier": 0.35 }
  ```

  For a crossbow, set `charge_on_draw` to `true`. Don't add `minecraft:use_animation` `bow` or `crossbow`; for custom items they show a broken arm animation. Validation can't tell whether it fires, so ask the user to try it in game.
- **Armor is invisible when worn.** The item gets `minecraft:wearable`, but nothing draws it on the player. Add an attachable and armor textures as described in `references/armor.md`. Validation doesn't catch this.
- **A recipe that uses one of your own blocks** can show an `UNLINK` "item type not found" warning on older Creator Tools versions. That's fine; blocks can be crafting ingredients, and the debug-addon summary script files it under likely noise.

## 5. Check its name

`createMinecraftContent` gives each item a `minecraft:display_name` that names a key in `resource_packs/<pack>/texts/en_US.lang` (`item.<namespace>:<id>.name=<displayName>`). Check that both are there. If an item has neither (Creator Tools 0.22 and earlier didn't write them, and items you made by hand won't have one), it shows a raw key in game. In a new project, run the debug-addon skill's names script; it adds a `minecraft:display_name` component to each item that lacks one. `<debug-addon-skill-folder>` is the debug-addon skill's folder, next to this skill's folder; if it's missing, install the debug-addon skill too.

```bash
node "<debug-addon-skill-folder>/scripts/add-missing-names.mjs" "<project-folder>" --name "tinker:quartz_shovel=Quartz Shovel"
```

In a project with other content, add `"minecraft:display_name": { "value": "Quartz Shovel" }` to the new item yourself instead; the script would also name existing content the user didn't ask about.

## 6. Icon

Without `icon`, the generator draws a placeholder: a recolored stock shape for swords, pickaxes, axes, shovels, armor, and food, and a checkerboard for anything else. Draw a real icon for every new item instead: give it `icon` with a transparent background and one pixel-art layer (`"scaleMode": "exact"`). It needs no image permission. **Read `references/icons.md` before you draw**: it has the format and two examples to adapt, a round object and a diagonal sword. Every skill that adds an item follows these rules:

- **16x16, transparent background, one centered silhouette** that fills most of the canvas, with no more than a 1 or 2 pixel margin along its longer side.
- **The object itself, recognizable from its shape alone.** A sword has a blade, a crossguard, and a handle, and runs diagonally with the handle at the bottom left. Draw the item, not its theme: a flame sword is a sword in flame colors, not a flame. Never use a block texture, tiling pattern, gradient, or checkerboard as an icon.
- **A dark outline and three or four shades of the main material** (shadow, base, highlight), lit from the top left. Pick the palette first, so there are at least four colors in all. Draw every part inside the outline, never as a bare one-pixel line: blades at least two pixels wide, handles and rods at least one.

Then preview it: call `renderProjectContent` with `contentType` `"item"` and the item's identifier as `name`, and look at the image. If the response doesn't name your new PNG, fix the item's `minecraft:icon` or its `item_texture.json` entry rather than the art. If someone seeing only the icon couldn't name the item, or a rule above doesn't hold, redraw it ("Redrawing an icon" in `references/icons.md`). The preview sits on an inventory slot, so check transparency in the PNG itself.

To restyle an existing icon or replace a generated placeholder (running the tool again won't replace it), follow "Redrawing an icon" in `references/icons.md` or design-model step 5: create a 16x16 image at an **unused filename**, such as `resource_packs/<pack>/textures/items/<id>_custom_1.png`. The image tools never overwrite existing files.

After the image succeeds, use your agent's normal JSON-editing tools to update only the matching `texture_data[atlasKey].textures` value in `resource_packs/<pack>/textures/item_texture.json` to `textures/items/<id>_custom_1` (no `.png`). **Keep the atlas key and preserve unrelated entries**, including any other fields or texture variants. If another item, block, or face uses the same key, add a new key for the new image instead and point only the requested one at it, keeping the old entry. Otherwise leave the item's `minecraft:icon` reference to that key unchanged, and **keep the old image**; don't delete it to reuse its filename. If JSON editing isn't available, report the exact atlas entry still needing the change rather than claiming the new icon is connected.

## 7. Validate

Follow the debug-addon skill: run its validation script, fix technical errors until none remain, and report the remaining warnings (such as missing pack icons) without fixing them unless the user asks or is preparing a Marketplace submission.

## 8. Tell the user

Summarize the items and recipes created, the numbers and defaults you picked, and how to get it in game: find it in the creative inventory, craft it, or use `/give @s <namespace>:<id>`. If an image tool refused because image writes aren't enabled, say which icon is still the old one and offer to enable them in the `prefs.json` the refusal named (usually `<project>/.mct/mcp/prefs.json`) by setting `"allowImageFileWritesInDescendentFolders": true`. Ask whether the user wants it, and change that file only if they say yes, keeping its other settings. To check how it looks without Minecraft, follow the preview-content skill and show them the image. To browse it in 3D themselves, they can run `npx -y @minecraft/creator-tools@latest view -i "<project-folder>"`.

## Adding to an existing project

After generating into a scratch folder (step 3):

1. Pick the target packs: the behavior and resource pack that hold the user's related content, which aren't always the first ones. If the project has no resource pack, copy the scratch resource pack in as a new pack under `resource_packs/`, with its manifest, and add its `header.uuid` and `header.version` to the behavior pack's `dependencies`. If it has no behavior pack, copy the scratch behavior pack in the same way and point its resource-pack dependency at the existing resource pack's `header.uuid` and `header.version`. Don't write through a symbolic link: if a target folder is one, stop and tell the user.
2. Before copying anything, list the new files in the scratch `behavior_packs/<pack>/` and `resource_packs/<pack>/` (such as `items/<id>.json`, `recipes/<id>.json`, and `textures/items/<id>.png`) and check each target path. First, set aside new files that are already there with the same content, such as a slab's shared geometry; they stay as they are. If a shared file like that differs, it's usually geometry, which blocks find by its `description.identifier`, not its file name: give the new copy an unused file name **and** an unused identifier (such as `geometry.<namespace>.<id>_slab`), and update `minecraft:geometry` in the new block files. Then check the rest: a new block, item, or entity `identifier` the packs already define (in any file), or a new atlas or sound key they already have, means the ID is taken, so choose another ID and generate again. Never copy the scratch `manifest.json` files into existing packs.
3. Copy the new files to the same paths inside the target packs.
4. The shared catalogs (`textures/item_texture.json`, `textures/terrain_texture.json`, `blocks.json`, `sounds.json`, `sounds/sound_definitions.json`) list many things. Add only the new entries inside their lists (`texture_data`, `entity_sounds.entities`, and so on), and leave existing entries and the files' other fields as they are.
5. Delete the scratch folder you created, then continue with step 4 on the copied files.

## Changing an existing item

1. Find the item's file (`behavior_packs/<pack>/items/*.json`, matched by `identifier`) and edit its components directly. Running `createMinecraftContent` again won't change a file that already exists.
2. Common changes: `minecraft:damage`, `minecraft:durability` (`max_durability`), `minecraft:max_stack_size`, `minecraft:food` (`nutrition`, `saturation_modifier`), `minecraft:digger` (`destroy_speeds`), `minecraft:glint`, and `menu_category` in the description.
3. Recipes live in `behavior_packs/<pack>/recipes/`; change the `pattern`, `key`, or `result` there.
4. Validate with the debug-addon skill, and tell the user what changed.

## If the MCP tools aren't available

This skill needs the Minecraft Creator Tools MCP server (`npx -y @minecraft/creator-tools@latest mcp`). If its tools are missing, tell the user and suggest adding that server. For a new, empty project only, the CLI can add content from Creator Tools' gallery templates as a fallback: run `npx -y @minecraft/creator-tools@latest add --list-types --json` to find a template ID (such as `cow` or `basicUnitCubeBlock`), then `npx -y @minecraft/creator-tools@latest add <template-id> <name> -i "<project-folder>" -y`, check that it exited with 0, and edit the files it added to match the request. The `entity`, `block`, and `item` shorthands need interactive template selection, so don't pass them with `-y`. Don't run `add` on a project that already has content: it writes into the project's packs and updates their manifests directly. There, write the files by hand following this skill, or ask the user to connect the MCP server. Adding needs the user to have accepted the Minecraft EULA themselves (`npx -y @minecraft/creator-tools@latest eula`). Never accept it on their behalf.
