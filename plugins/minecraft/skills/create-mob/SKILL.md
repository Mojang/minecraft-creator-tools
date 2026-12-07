---
name: create-mob
description: Create a new mob (custom entity) for a Minecraft Bedrock Edition add-on from a plain description, or change one of the add-on's own mobs, including its health, attacks, AI behavior, taming, riding, drops, and natural spawning (for built-in vanilla mobs, use override-vanilla). Use this whenever someone wants a new creature, monster, animal, pet, boss, or NPC, or wants to change how one of their mobs behaves, for example "make a rideable red panda", "add a goblin that spawns in swamps at night", "make my goblin scared of zombies", or "give the goblin more health". For items use create-item, for blocks use create-block, and for changing how a mob looks use design-model. Not for Minecraft Java Edition mods (Forge, Fabric).
---

# Create or change a mob

A working mob spans several files across two packs: the behavior entity, client entity, geometry, texture, render controller, animations, and optionally a loot table and spawn rule. For a new mob, the Minecraft Creator Tools MCP tool `createMinecraftContent` writes most of them in one call; your job is to translate the request into its definition, then check and finish what it produces. For a mob that already exists, skip to "Changing an existing mob".

## 1. Understand the request

Work out, or choose sensible defaults for:

- Name and a short lowercase ID (`frost_troll`).
- Attitude: hostile, neutral, or passive. How it fights, if at all.
- Size and look (body type, colors), including the features that make it recognizable.
- Special behaviors: tameable, rideable, breedable, flies, swims, avoids or hunts certain mobs.
- Drops (and whether each is a vanilla item; see step 3), and where and when it spawns (or summon-only).

Only ask the user when an answer would change the design a lot. Otherwise pick defaults and say what you chose at the end.

## 2. Pick the project folder and namespace

- Existing project (has `behavior_packs/`): reuse its namespace from the `identifier` values in existing files (`tundra:...`), and generate into a scratch folder (step 3).
- New project: use an empty folder and a short lowercase namespace (letters, digits, underscores), such as the creator's name or the add-on's theme. Never use `minecraft`.
- Packs go in `behavior_packs/<pack>/` and `resource_packs/<pack>/` inside the project folder; never put a `manifest.json` directly in the project folder. Write files with paths relative to the project folder, and never outside it.

## 3. Generate with `createMinecraftContent`

Pass `outputPath` as an absolute path:

- **New project:** the project folder itself; don't add a subfolder. Use a folder that doesn't exist yet or is empty, and not one inside another project: the tool writes into a parent folder that has `behavior_packs/`, `resource_packs/`, or `package.json`. Check the `projectRoot` it returns.
- **The project already has packs:** a new scratch folder that doesn't exist yet, such as `<project>/.mct/scratch/<id>-1` (choose another number if it exists), never the project folder. If `<project>/.mct` or `<project>/.mct/scratch` is a symbolic link, use a new folder outside the project instead. Generating into an existing project rewrites the `manifest.json` of the first behavior pack and the first resource pack it finds: it drops extra modules (such as a `script` module) and dependencies (such as `@minecraft/server`), and resets `header.name`, `format_version`, and `min_engine_version`. Then merge the new files as "Adding to an existing project" describes.

The tool returns the `projectRoot` it used and the `filesWritten`; check them before you continue. The tool's input schema lists every field, and `references/behaviors.md` maps common requests to traits, behavior presets, and native components. The top-level `displayName` and `description` become the new manifests' `header.name` and `header.description`.

A typical definition:

```json
{
  "schemaVersion": "1.0.0",
  "namespace": "tundra",
  "displayName": "Tundra Creatures",
  "entityTypes": [
    {
      "id": "frost_troll",
      "displayName": "Frost Troll",
      "traits": ["humanoid", "hostile", "melee_attacker"],
      "behaviors": ["wander", "hide_from_sun", "look_at_player"],
      "health": 40, "attackDamage": 6, "scale": 1.4,
      "families": ["troll", "monster"],
      "appearance": { "primaryColor": "#A9C4D4", "secondaryColor": "#4B5D6B", "textureStyle": "organic", "eyes": "glowing" },
      "drops": [{ "item": "tundra:troll_tusk", "count": { "min": 1, "max": 2 } }],
      "spawning": { "biomes": ["taiga"], "lightLevel": { "max": 7 }, "weight": 10, "groupSize": { "min": 1, "max": 2 } }
    }
  ],
  "itemTypes": [{ "id": "troll_tusk", "displayName": "Troll Tusk", "color": "#E8E2D0" }]
}
```

Every drop must be a real item. If the user names one vanilla Minecraft doesn't have, add it to `itemTypes` in the same call and drop it by its full ID, as above; a drop without a namespace is read as `minecraft:<id>`. Don't quietly swap in a similar vanilla item (a `minecraft:bone` for a troll tusk). The example's `itemTypes` entry is shortened: with only a `color`, the generator draws a placeholder icon. Give every new item an `icon`, a 16x16 pixel-art silhouette of the object on a transparent background, with a dark outline and at least four colors, following the create-item skill's step 6, "Icon" (`getSkill` with `create-item`, or `mct skills create-item`), and preview it with `renderProjectContent`.

Use `components` for anything traits don't cover; they're native Minecraft components and override trait defaults.

## 4. Check what was generated

Read the tool's warnings: they name fields it ignored and values it couldn't apply. Then compare the files with the request. Known gaps as of Creator Tools 0.18:

- **Unknown fields are ignored**, and the tool's warnings name them, so if a value you passed isn't in the output, check its name against the input schema. The summary can also say "0 loot tables / 0 spawn rules" when inline `drops` and `spawning` created them; trust the files.
- **`drops[].chance` and `killedByPlayer` aren't applied.** Add conditions to the entry in `loot_tables/entities/<id>.json`: `"conditions": [{ "condition": "random_chance", "chance": 0.3 }]`, plus `{ "condition": "killed_by_player" }` for player-kill-only drops.
- **`spawning.timeOfDay` isn't applied.** For night or dark-only spawning use `"lightLevel": { "max": 7 }`, which produces a `minecraft:brightness_filter`.
- **`population_control` is always `animal`.** In `spawn_rules/<id>.json`, use `monster` for hostile mobs or `water_animal` for aquatic ones, so they share the right mob cap.
- **`tameable`, `rideable`, and `breedable` objects are ignored**: the traits always tame with bones, breed with wheat, and ride with a saddle. Edit the generated components as `references/behaviors.md` describes.
- **Trait component groups can override your components.** The `hostile` trait's `hostile_angry` group has its own `minecraft:behavior.nearest_attackable_target` (targeting players), which replaces yours while active. Merge your targets into its `entity_types` instead of defining the component twice.
- **No animations.** The mob slides around frozen until you add them (step 7).

## 5. Check its name

`createMinecraftContent` writes each mob's `displayName` to `resource_packs/<pack>/texts/en_US.lang`, as `entity.<namespace>:<id>.name` and a spawn egg name. Check that the entries are there. If a mob has no entry (Creator Tools 0.22 and earlier didn't write them, and mobs you made by hand won't have one), it shows in game as `entity.<namespace>:<id>.name`: run the debug-addon skill's names script with the name the user asked for. `<debug-addon-skill-folder>` is the debug-addon skill's folder, next to this skill's folder; if it's missing, install the debug-addon skill too.

```bash
node "<debug-addon-skill-folder>/scripts/add-missing-names.mjs" "<project-folder>" --name "tundra:frost_troll=Frost Troll"
```

In a project with other content, run it with `--dry-run` first: it names every mob, block, and item that lacks a name. If it lists content the user didn't ask about, add only the new names to `texts/en_US.lang` yourself instead.

It writes the mob and spawn egg names to `resource_packs/<pack>/texts/en_US.lang` and gives new items a `minecraft:display_name`.

## 6. Make it look right

The default geometry is a generic body for the chosen type (head, body, legs, maybe arms or wings) with a generated texture. If the user described a look, or the creature is known for features that body lacks (horns, antlers, a crest, a mane), use the design-model skill with `modelId` set to the mob's ID. Then make sure `geometry.default` in `resource_packs/<pack>/entity/<id>.entity.json` matches the new `.geo.json` identifier; otherwise the mob is invisible.

## 7. Make it move

Once the model is final, add a walk cycle and a small idle motion for its bones, played from the client entity. "Making it move" in `references/behaviors.md` has the files to write.

## 8. Validate

Follow the debug-addon skill: fix technical errors until none remain, run its script once more after your last edit, and report what its `RESULT:` line says. Report the remaining warnings (such as missing pack icons) without fixing them unless the user asks or is preparing a Marketplace submission.

## 9. Tell the user

Summarize the files created, the defaults you picked, and anything you couldn't do or did differently from the request. Explain how to try it: enable both packs on a world with cheats on, then use `/summon <namespace>:<id>` or the spawn egg from the creative inventory. To check how it looks without Minecraft, follow the preview-content skill and show them the image. To browse it in 3D themselves, they can run `npx -y @minecraft/creator-tools@latest view -i "<project-folder>"`.

## Adding to an existing project

After generating into a scratch folder (step 3):

1. Pick the target packs: the behavior and resource pack that hold the user's related content, which aren't always the first ones. If the project has no resource pack, copy the scratch resource pack in as a new pack under `resource_packs/`, with its manifest, and add its `header.uuid` and `header.version` to the behavior pack's `dependencies`. If it has no behavior pack, copy the scratch behavior pack in the same way and point its resource-pack dependency at the existing resource pack's `header.uuid` and `header.version`. Don't write through a symbolic link: if a target folder is one, stop and tell the user.
2. Before copying anything, list the new files in the scratch `behavior_packs/<pack>/` and `resource_packs/<pack>/` (such as `entities/<id>.json`, `loot_tables/entities/<id>.json`, `spawn_rules/<id>.json`, `entity/<id>.entity.json`, the `.geo.json`, the texture, and render controllers) and check each target path. First, set aside new files that are already there with the same content, such as a slab's shared geometry; they stay as they are. If a shared file like that differs, it's usually geometry, which blocks find by its `description.identifier`, not its file name: give the new copy an unused file name **and** an unused identifier (such as `geometry.<namespace>.<id>_slab`), and update `minecraft:geometry` in the new block files. Then check the rest: a new block, item, or entity `identifier` the packs already define (in any file), or a new atlas or sound key they already have, means the ID is taken, so choose another ID and generate again. Never copy the scratch `manifest.json` files into existing packs.
3. Copy the new files to the same paths inside the target packs.
4. The shared catalogs (`textures/item_texture.json`, `textures/terrain_texture.json`, `blocks.json`, `sounds.json`, `sounds/sound_definitions.json`) list many things. Add only the new entries inside their lists (`texture_data`, `entity_sounds.entities`, and so on), and leave existing entries and the files' other fields as they are.
5. Delete the scratch folder you created, then continue with step 4 on the copied files.

## Changing an existing mob

Most requests in an existing project are changes: "hit harder", "be scared of wolves", "tame it with fish instead". For a vanilla mob (such as `minecraft:wolf`) that isn't in the project, use the override-vanilla skill instead.

1. Find the mob's behavior pack file (`behavior_packs/<pack>/entities/*.json`, matched by `identifier`). `getEffectiveContentSchema` on the project folder summarizes each mob's traits and properties.
2. Edit the JSON directly. Running `createMinecraftContent` again won't help: it leaves files that already exist untouched, so new values never reach the mob.
3. Look at `components`, then `component_groups` and `events`. A component in an active group replaces the one of the same name in `components`, so change it where it's actually in effect. `references/behaviors.md` has native components for common requests (targeting, fleeing, protecting the owner).
4. Keep `priority` values sensible: lower numbers win, so a "flee" behavior must have a lower number than "wander" to interrupt it.
5. Validate with the debug-addon skill, and tell the user what changed and how to see it in game.

## If the MCP tools aren't available

If the Minecraft Creator Tools MCP tools are missing, tell the user and suggest adding the server (`npx -y @minecraft/creator-tools@latest mcp`). For a new, empty project only, the CLI can add content from Creator Tools' gallery templates as a fallback: run `npx -y @minecraft/creator-tools@latest add --list-types --json` to find a template ID (such as `cow` or `basicUnitCubeBlock`), then `npx -y @minecraft/creator-tools@latest add <template-id> <name> -i "<project-folder>" -y`, check that it exited with 0, and edit the files it added to match the request. The `entity`, `block`, and `item` shorthands need interactive template selection, so don't pass them with `-y`. Don't run `add` on a project that already has content: it writes into the project's packs and updates their manifests directly. There, write the files by hand following this skill, or ask the user to connect the MCP server. Adding needs the user to have accepted the Minecraft EULA themselves (`npx -y @minecraft/creator-tools@latest eula`). Never accept it on their behalf.
