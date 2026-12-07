---
name: preview-content
description: Render a mob, block, item, or structure that already exists in a Minecraft Bedrock Edition add-on to a PNG image and look at it, without running Minecraft. Use this whenever someone wants to see their content or check how it looks, for example "show me what my fire newt looks like", "render my marble pillar block", "what does my copper trowel icon look like", "preview this .mcstructure", or "compare my mob with a vanilla pig". Also use it after create-mob, create-block, or create-item to check the result. Use it instead of the in-game preview and Minecraft session tools, which need Minecraft or a Bedrock Dedicated Server and don't run on macOS. To change how something looks use design-model. Not for Minecraft Java Edition, Blockbench, or Blender renders.
---

# Preview add-on content

To see content, render it to a PNG and look at the image. Rendering runs on this computer in a headless browser; it doesn't need Minecraft.

Don't use the in-game preview for this. `createMinecraftSessionWithContent` and the other Minecraft session tools need Minecraft or a Bedrock Dedicated Server (Windows or Linux only), so they fail on macOS and in most sandboxes. Don't deploy the add-on or start the game just to look at something, and don't call `designModel` to see existing content: it writes new files.

## Before you start

- **Paths are relative to the project folder** (the one that contains `behavior_packs/` and `resource_packs/`). When a tool or command needs an absolute path, build it from `pwd` (or `(Get-Location).Path` in PowerShell) run in the project folder and copy it whole.
- **Only read the add-on.** Previews go in `<project>/.mct/previews/`, which isn't exported or validated. Anything else you write, such as a scratch model for the CLI, goes in a new folder outside the project. Don't edit, rename, or add files under `behavior_packs/` or `resource_packs/` to get a render to work.

## 1. Find what to render

- **Mob:** find the client entity in `resource_packs/<pack>/entity/` whose `identifier` is the mob's ID. Its `geometry` and `textures` map names to geometry identifiers and texture paths (without `.png`). Most mobs use `default`. When there are several, such as a baby or variants, the entity's render controllers choose; pick the one the user asked about. The `.geo.json` in `models/entity/` that declares the identifier can have a different file name, and can declare other geometries too.
- **Block:** open `behavior_packs/<pack>/blocks/<name>.json`. With no `minecraft:geometry`, or the built-in `minecraft:geometry.full_block` or `minecraft:geometry.full_block_v1`, it's a plain cube; `minecraft:geometry.cross` is a built-in plant-like shape. Any other `minecraft:geometry` is a custom shape, in a `.geo.json` under `resource_packs/<pack>/models/blocks/`. `minecraft:material_instances` names the textures (a plain cube without it uses its entry in the resource pack's `blocks.json`), and `textures/terrain_texture.json` maps the names to PNG files.
- **Item:** `minecraft:icon` names an entry in `resource_packs/<pack>/textures/item_texture.json`, which points at the icon PNG. An item with a 3D model in hand also has an attachable in `resource_packs/<pack>/attachables/`.
- **Structure:** `.mcstructure` files are in `behavior_packs/<pack>/structures/`.
- **Packaged content:** `.mcaddon`, `.mcpack`, and `.zip` files are archives, which `renderProjectContent` doesn't open. Extract one into a new folder outside the project first (upgrade-content step 1 shows how). Pass a single pack's folder (the one with `manifest.json`); for an add-on with several packs, put them under `behavior_packs/<pack>/` and `resource_packs/<pack>/` in that folder and pass it.

Item icons don't need a 3D render: open the image file and look at it (usually a PNG, sometimes a `.tga`). To check an icon's pixel size or transparency, look at that file: the MCP tool's icon preview is resized and drawn on an inventory slot. A plain cube or cross (plant-like) block has no `.geo.json`, so render it with the MCP tool; with only the CLI, open its texture PNGs instead.

## 2. Render with the MCP tool

If the Minecraft Creator Tools MCP server is connected and has a `renderProjectContent` tool, use it. It reads the project's files and finds the model and texture itself. Pass:

- `projectPath`: the project folder, as an absolute path.
- `contentType`: `entity` (a mob), `block`, `item`, `structure`, `attachable`, or `model` (a `.geo.json` path or geometry identifier; a path draws the file's first geometry, so for a file with several, pass the identifier).
- `name`: the identifier (`demo:fire_newt`) or short name (`fire_newt`). For a structure, its name or path. You can leave it out when the project has only one of that type.
- Optional: `texturePath`, a texture file in the project to draw instead of the one the content points to (not for items or structures).
- Optional: `save: false` to return the image without saving a copy. Pass it only when the user doesn't want files written to the project; otherwise leave it out, because the saved path is how the user sees the image in apps that don't show images.
- Optional, except for items: `view` (`three-quarter`, the default, `front`, `side`, or `back`) or `allViews: true` for all four in one image, but not both; and `size`, the width and height of each view in pixels, from 128 to 2048 (768 by default, or 512 per view with `allViews`). Item icons are drawn flat and sized automatically, so leave these out for items.

The result has the image, the files it used, and notes. Read the notes before you judge the image: they say what the tool guessed, substituted, or couldn't draw. The result also names the saved copy in `<project>/.mct/previews/`; if it couldn't save one, a note says why. The tool keeps only its 20 newest previews there, so copy one elsewhere to keep it. The tool draws only the geometry the content uses, even from a file that declares several, and combines geometry that inherits from a parent. To see another of a mob's geometries, such as its baby, pass `contentType: "model"` with `name` set to that geometry identifier and `texturePath` set to its texture file (such as `resource_packs/<pack>/textures/entity/fire_newt_baby.png`). A custom block shape is drawn with one texture: its `material_instances` texture for `*`, or the first one. If it has none, pass the one you want as `texturePath`.

If the tool can't find the content, it lists what the project has; pick from that list and call it again. If it refuses `projectPath` because it is or goes through a symbolic link (such as `/tmp` on macOS), call it again with the resolved path: use the one the error gives, or else run `pwd -P` in the project folder. If an error says vanilla Minecraft wasn't checked because its resources took too long to load, try again once: they keep loading in the background. If rendering took too long, try once more with a smaller `size`. If it says it couldn't start a headless browser or the local HTTP server that previews use, or it times out again, go to step 5.

Vanilla content isn't in the project, so this tool can't draw it. To compare with a vanilla mob or block, use `render vanilla` from step 3 even when the tool is connected.

## 3. Otherwise, render with the CLI

Without the MCP tool, use the `render` commands: `render model` for a `.geo.json`, `render structure`, and `render vanilla`. Add `--view front` (or `side`, `back`) or `--all-views` to see other sides. Each render starts a headless browser and takes a few seconds. Save images under `<project>/.mct/previews/` with a file name that isn't taken, so they stay out of the packs. In the commands below, `<project>` and `<scratch>` stand for absolute paths. Quote every path you put in a command, because add-on folders often have spaces in their names (`My Add-on`).

**A mob, attachable, or custom block shape.** `render model` draws only the first geometry in the `.geo.json`, doesn't combine geometry that inherits from a parent, ignores the bone-level `inflate` and `neverRender` fields of older formats, and only finds a texture with the same file name as the model (`marble_pillar.geo.json` and `marble_pillar.png`), taking the first one it finds. Without one, the image shows a plain white model. Render from the project only when all of these are true: the file declares only the geometry you want, that geometry doesn't name a parent (see below) and has no bone with `inflate` or `neverRender`, and the only texture in the project with the model's base name is the one the content uses. Pass the model's path in the project:

```bash
npx -y @minecraft/creator-tools@latest render model "resource_packs/<pack>/models/blocks/marble_pillar.geo.json" "<project>/.mct/previews/marble_pillar.png" -i "<project>" --no-vanilla
```

Otherwise, leave the user's files as they are and make a new scratch folder outside the project, with one model and its texture under the same base name:

```text
<scratch>/resource_packs/preview/models/entity/fire_newt.geo.json
<scratch>/resource_packs/preview/textures/entity/fire_newt.png
```

The scratch model holds only the geometry you want, with the original `format_version`:

- Format 1.12.0 and later: a `minecraft:geometry` list with just the object whose `description.identifier` matches.
- Older formats, which key each geometry by its identifier (`"geometry.fire_newt": { ... }`): just that key.

A key such as `"geometry.fire_newt:geometry.lizard"` names a parent: it inherits bones from `geometry.lizard`, and the CLI won't combine them. Find the parent in the project, which can be in another file. If it isn't there, it's vanilla: find it in `resource_pack/models/` in Mojang's `bedrock-samples` repository, at the release tag the add-on targets (override-vanilla explains the tags). File names don't match identifiers (`geometry.humanoid` is in `mobs.json`, and `geometry.pig` in `entity/pig_v1.0.geo.json`), so search `mobs.json` and `entity/` for the key or `description.identifier` instead of guessing a file name. If you can't get it, render the child alone and tell the user which inherited parts are missing. To combine them:

1. Start from a copy of the parent's bones, after combining its own parent if it has one.
2. For each of the child's bones, find the parent bone with the same `name` (in any case), apply the fields the child sets but keep the parent bone's `name` as it's spelled, and add the child's `cubes` to the parent's. Add the bone if the parent has none by that name. `"reset": true` drops the parent's cubes (and any `poly_mesh` or `texture_meshes`) from that bone first. Drop `reset` from the combined bone. If the child bone sets `inflate`, put it on the parent's cubes and on the child's cubes that don't set their own, then drop it from the bone; a parent bone's `inflate` that the child doesn't set stays for step 4.
3. Keep the child's `texturewidth`, `textureheight`, and `visible_bounds_*` values, and copy any it doesn't set from the parent. A parent in format 1.12.0 or later has them in its `description`, as `texture_width`, `texture_height`, and `visible_bounds_*`.
4. Once the whole chain is combined, put any bone-level `inflate` that's left on that bone's cubes that don't set their own, remove the cubes, `poly_mesh`, and `texture_meshes` of bones marked `"neverRender": true`, and save the result under the key `geometry.fire_newt`.

An older-format geometry with no parent needs step 4 too when its bones use `inflate` or `neverRender`.

```bash
npx -y @minecraft/creator-tools@latest render model fire_newt.geo.json "<project>/.mct/previews/fire_newt.png" -i "<scratch>" --no-vanilla
```

Delete the scratch folder when you're done, unless the user needs it to run the command themselves (step 5).

**A structure:**

```bash
npx -y @minecraft/creator-tools@latest render structure "behavior_packs/<pack>/structures/ruined_well.mcstructure" "<project>/.mct/previews/ruined_well.png" -i "<project>"
```

**A vanilla block or mob to compare with:**

```bash
npx -y @minecraft/creator-tools@latest render vanilla mob pig "<project>/.mct/previews/vanilla_pig.png"
```

Pass the ID without `minecraft:` (`pig`, `oak_stairs`). With the prefix, the command can draw a different block, or fail. `render vanilla item` draws only items with a 3D model in hand, such as a bow or a shield; for any other ID it draws a different item without an error. To compare item icons, open the vanilla icon PNG instead, from `resource_pack/textures/items/` in `bedrock-samples`.

## 4. Look at the image

Open the PNG and compare it with what the user described or asked about: shape, proportions, colors, and missing parts. Signs of a problem:

- A plain white model: the texture wasn't found (see step 3).
- The render fails with "No renderable geometry was loaded": the renderer found nothing visible to draw. Check that you passed the right file and identifier, then whether its cubes are missing or come from a parent.
- Only part of the model, such as a hat with no body: the geometry inherits bones that weren't combined in (see step 3).
- Parts out of place: check bone pivots and cube origins in the `.geo.json`.
- A different model than you asked for: check the ID or file name you passed, and that the model file holds only the geometry you want.

Some previews are approximate: a mob is drawn with only its first texture layer, a custom block shape with one texture, and custom blocks inside a structure as placeholders. Don't report those differences as problems in the add-on.

Each render is framed to fit its subject, so don't compare sizes between images. Compare model dimensions instead: 16 units in a `.geo.json` are one block. A mob's `minecraft:scale` in its behavior pack (such as 0.5 for a baby) and any `scripts.scale` in its client entity aren't in the model or the image, so multiply by them when comparing sizes in the game.

Say what you see. Change files only if the user asks: use design-model to change the look, and debug-addon for broken references.

## 5. If the renderer can't start

Rendering starts a local web server and a headless browser (Chrome, Edge, or Playwright's Chromium). It fails when:

- No browser can start: "couldn't start a headless browser", "No browser available", "Could not initialize headless renderer", or a crash such as `SIGSEGV` or `SIGTRAP`.
- A sandbox blocks the local server: an error with `EPERM`, such as "couldn't start the local HTTP server that previews use" or "Cannot start HTTP server at 127.0.0.1:<port>".
- The render times out twice.

Don't retry in a loop, and don't switch to the in-game preview. Tell the user that rendering can't run here, quote the error, and give them the exact command to run in their own terminal, with the real paths filled in:

```bash
npx -y @minecraft/creator-tools@latest render model "resource_packs/newts/models/entity/fire_newt.geo.json" "/path/to/My Add-on/.mct/previews/fire_newt.png" -i "/path/to/My Add-on" --no-vanilla
```

If step 3 calls for a scratch folder, set it up first (copying files doesn't need the renderer) and give the command that renders from it. If the user's terminal can't see your scratch folder, such as when you run in a remote sandbox, give the steps to make it too. A plain cube or cross block and an item icon have no render command: tell the user which texture files to open instead.

If no browser is installed, `npx playwright install chromium` installs one. To browse the content in 3D, the user can run `npx -y @minecraft/creator-tools@latest view -i "<project>"`; it keeps running until stopped, so suggest it rather than running it yourself. You can still open texture and icon PNGs directly.

## 6. Tell the user

Show or describe the image, give its path, and name the files it came from. If the tool couldn't save a copy, show the image it returned and say why it wasn't saved, rather than giving a path. For several views or a vanilla comparison, list each image path.
