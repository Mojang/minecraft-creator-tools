---
name: design-model
description: Design or change how things look in a Minecraft Bedrock Edition add-on - 3D models and textures for mobs, and pixel-art icons for items and textures for blocks. Use this whenever someone wants to reshape, restyle, recolor, or retexture a mob, or redraw an item icon or block texture, for example "make my goblin look like a mushroom", "give the dragon bigger wings", "draw a purple hammer icon", or "make my ore texture look more sparkly". Also use it after create-mob, create-item, or create-block when the user described a specific look. For custom 3D block shapes use create-block; custom 3D shapes for held items aren't supported yet. Not for Minecraft Java Edition models or Blockbench plugin work.
---

# Design a model or texture

Minecraft Creator Tools can build a mob model and its texture from a JSON design, save both into the resource pack, and return a preview image you can look at. Iterate on the design until it matches what the user asked for, then connect the mob to it: the tool writes files but doesn't update the content that should use them. For items and blocks, this skill covers flat textures (icons and block faces) only.

For a custom 3D block shape, follow the create-block skill, which covers the geometry and its wiring, and come back here only to redraw the texture. 3D held items need attachables that these skills don't cover yet; if the user asks for one, say so and offer a flat item icon instead.

## 1. Find the target

- **Existing content:** find its identifier and pack. `designModel` makes a new model and texture together from the design you pass; it doesn't read the mob's current geometry. For a recolor, start from the mob's saved design in `design_packs/` if there is one and change only its colors. If there isn't one, a recolor also rebuilds the shape: if the user only asked for new colors, say so and ask before replacing the model. For a mob, open `resource_packs/<pack>/entity/<id>.entity.json` and note `geometry.default` and `textures.default`. For an item icon or block texture, find the atlas key used by the item's `minecraft:icon`, or the block's `minecraft:material_instances`/resource pack `blocks.json`, then note that key's entry and image path in `textures/item_texture.json` or `textures/terrain_texture.json` and skip to step 5.
- **New content:** create it first with create-mob, create-item, or create-block, then come back here.

## 2. Start from a template (mobs)

For a new model, call `getModelTemplates` with the closest mob `templateType` (for example `humanoid`, `small_animal`, `large_animal`, `bird`, `insect`, `golem`, `wizard`, `ghost`, `robot`; the tool lists them all). Templates have Minecraft-correct proportions, and adjusting one is far more reliable than writing geometry from scratch. Do this even when the mob already has a model: a `.geo.json` file isn't in the design format `designModel` takes.

Things to know when editing a design:

- Set the design's `identifier` to the model name you choose in step 3 (`tawny_owl`). The geometry is named `geometry.<identifier>`; templates start with placeholders such as `custom_humanoid`.
- 16 units = 1 block. A player is about 32 units tall.
- `textures` is a dictionary of named materials (a generated background such as `stipple_noise` plus colors). Cubes refer to them by name, so recoloring usually means changing these colors only.
- `bones` hold cubes (`origin`, `size`). Rotation belongs to the bone (`pivot` and `rotation`), not to a cube. If the mob already has animations, keep existing bone names so they still apply.

## 3. Build it with `designModel`

Pass:

- `projectPath`: the project root (the folder with `resource_packs/`).
- `modelId`: the model name. It sets the file names, `models/entity/<modelId>.geo.json` and `textures/entity/<modelId>.png`, and the tool **replaces files with those names**. For a mob you just created in this task, use its ID without the namespace (`tawny_owl`) to replace the generated placeholder. For a mob that already existed, pick a name no file in the resource pack uses yet, such as `tawny_owl_v2`, so the old model and texture stay as they were; step 4 points the mob at the new ones.
- `usage`: `entity`.
- `design`: your edited template, with `identifier` set to the same name as `modelId`.

The tool writes the `.geo.json` and texture into the project's default resource pack and reports which files it wrote, then returns a preview image. If the project has more than one resource pack, pass a new scratch folder that doesn't exist yet as `projectPath` instead (such as `<project>/.mct/scratch/model-1`), iterate there, and when the design is final copy the two files into the pack with the mob's client entity, under names that pack doesn't use yet. The editable design stays with the scratch copy and isn't linked to the installed model, so tell the user that a later recolor will start from a template again. After every call, write a sentence or two about what the preview shows: what matches the request, and what's off (proportions, colors, missing or misplaced parts). Then fix it by calling `designModel` again with the same `modelId`, which updates the files this task created, or say why it's good enough. Two or three rounds is usually enough.

Don't write through symbolic links: if the resource pack, `.mct`, or a scratch folder is one, stop and tell the user. If the tool refuses `projectPath` because it goes through a symbolic link that's a known system alias (such as `/tmp`, which is `/private/tmp` on macOS), call it again with the resolved path the error gives; for any other link, ask the user first, since it can lead outside the project they named. The tool also saves the editable design under `<project>/design_packs/` and preview images under `<project>/.mct/previews/`. Leave `design_packs/` in place so later edits update the same model (the previews can be deleted or ignored in git). Neither folder is included when the add-on is exported, and validation doesn't report them.

## 4. Make sure the content uses the new model

`designModel` doesn't update the mob, and mobs made by `createMinecraftContent` refer to `geometry.<namespace>.<id>`, while the new model is named `geometry.<identifier>`. Check the client entity file:

- `geometry.default` must equal the `identifier` in the new `.geo.json`. If it doesn't, the mob is invisible in game. Validation reports this as an `UNLINK` warning.
- `textures.default` must point at the final texture file's path inside its resource pack, without `.png`, such as `textures/entity/tawny_owl_v2`. If you copied the files out of scratch, use where they ended up, not the path the tool reported.

Fix whichever side is easier; usually changing `geometry.default` in the client entity.

## 5. Icons and flat textures (pixel art)

For item icons and block faces, draw pixel art with `writeImageFileFromPixelArt`: 16 strings of 16 characters, a palette mapping each character to a color, and spaces for transparency. `writeImageFileFromSvg` suits crisp geometric designs; `writeImageFile` accepts externally generated image data. All three are **create-only**: they refuse existing files and links. Don't use `designModel` for these: it writes a model texture atlas, not a flat image.

Item icons follow the rules in the create-item skill's step 6, "Icon" (`getSkill` with `create-item`, or `mct skills create-item`): a 16x16 pixel-art silhouette of the object on a transparent background, with a dark outline and at least four colors, never a thin stroke or a block texture. Preview a new item icon with `renderProjectContent` (`contentType` `"item"`) after step 3, and redraw it under a new name if it doesn't read as the item. Block faces have no outline, and are opaque unless the block is meant to be see-through (glass, leaves, plants). Give each material three or four shades (shadow, base, highlight), not one flat color. `references/pixel-art.md` has drawing tips and a complete example.

1. Read the current atlas JSON and note the target's `texture_data` entry. Choose an **unused filename**, such as `textures/items/<id>_custom_1.png` or `textures/blocks/<id>_custom_1.png`, under the same resource pack. Check that the name is unused; choose a different suffix for every revision. Pass its fully resolved absolute path to the image tool.
2. Wait for a successful image-tool result before changing any reference. If it refuses because the path exists, choose another unused path. If creation fails, inspect any incomplete output; don't point the atlas at it.
3. Use your agent's normal file-reading and JSON-editing tools to make a targeted edit in `resource_packs/<pack>/textures/item_texture.json` (items) or `terrain_texture.json` (block faces). **Keep the atlas key and preserve unrelated entries** (unless the key is shared; see below): change only the target entry's `texture_data[atlasKey].textures` image path to the new resource-pack-relative path, using `/` separators and **no `.png` extension**. For an array of texture variants, change only the intended variant; don't flatten the array or alter other faces. Leave the item's `minecraft:icon` and the block's atlas-key references unchanged.
4. **Keep the old image** and do not delete, rename, or truncate it to bypass the create-only guard. New artwork is connected by the atlas edit, not by replacing the old PNG.

Retargeting a key changes everything that uses it. Before step 3, check what else refers to that atlas key: other items' `minecraft:icon`, other blocks' `minecraft:material_instances` or `blocks.json` entries, and other faces of the same block (a generated block uses one `*` material for every face). If anything outside the request uses it, add a new atlas key for the new image instead, point only the requested item or face at it, and keep the old entry.

For example, after creating `resource_packs/fungi/textures/items/magic_hammer_custom_1.png`, change only `texture_data["fungi:magic_hammer"].textures` from `"textures/items/magic_hammer"` to `"textures/items/magic_hammer_custom_1"`. Keep the `fungi:magic_hammer` key, any other fields on that entry, and entries such as `fungi:mushroom_stew_deluxe` unchanged. The same operation applies to the selected key in `terrain_texture.json` for a block face.

The MCP image tools don't edit atlas JSON, and `createMinecraftContent` is not an atlas-editing tool. If your agent has no file-editing capability, report the new PNG and the exact atlas entry that still needs changing; don't claim the item or block uses it yet. Re-read the edited atlas to confirm it points at the new image, then validate in step 7.

These image tools only write inside folders the user has allowed. If a tool says image writing isn't authorized, explain that it needs a `prefs.json` (usually `<project>/.mct/mcp/prefs.json`) containing:

```json
{ "allowImageFileWritesInDescendentFolders": true }
```

The refusal names the `prefs.json` that decides, which may be closer to the image than the project folder. Ask the user before creating or changing that file; it's their permission switch. If it exists, add only that setting and keep its others. Don't write the PNG some other way instead. The tools read it on every call, so once it's set, call the tool again in the same session. Pass fully resolved absolute paths: the tools reject paths that go through a symlink, such as `/tmp` on macOS (use `/private/tmp`).

## 6. Check existing models without editing them

To see a model that wasn't made with `designModel`, follow the preview-content skill. It uses the `renderProjectContent` tool when the MCP server has it, and covers model files with several geometries, geometry that inherits from a parent, and textures with a different file name. Without the MCP tool, this is enough for a model file with one geometry that names no parent and has no bone-level `inflate` or `neverRender`, when the texture the mob uses is the only one in the project with the model's file name:

```bash
npx -y @minecraft/creator-tools@latest render model "<path-of-the-geo-json-inside-the-project>" "<project-folder>/.mct/previews/<name>.png" -i "<project-folder>" --no-vanilla
```

It writes the PNG, so pass a new path under `.mct/previews/` rather than a file that already exists. This uses a headless browser and takes a few seconds. If the renderer can't start, follow preview-content step 5; for other errors, follow preview-content step 4.

## 7. Validate

Follow the debug-addon skill to run validation and fix anything the new files broke. Pay attention to `UNLINK` warnings about geometry or textures.

## 8. Tell the user

Show the final preview, list the files written or changed, and say what you'd tweak next if they want more detail. If an image tool refused because image writes aren't enabled, say so, name the PNG and atlas entry still to change, and offer to set the opt-in in the `prefs.json` the refusal named, as in step 5; change it only if they say yes. To browse the model in 3D themselves, they can run `npx -y @minecraft/creator-tools@latest view -i "<project-folder>"`. It keeps running until they close it, so don't start it for them.
