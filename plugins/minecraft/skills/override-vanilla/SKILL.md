---
name: override-vanilla
description: Change how vanilla Minecraft Bedrock Edition content behaves from an add-on without creating new content, such as what vanilla mobs drop, where and how often they spawn, vanilla recipes, trades, and loot. Use this whenever someone wants to modify a built-in mob, recipe, spawn rule, or loot table, for example "make cows sometimes drop an extra item", "make sheep spawn only in one biome family", "make the bread recipe need sugar too", or "change what a vanilla slab drops". To change the user's own mobs, items, or blocks use create-mob, create-item, or create-block; for scripted behavior use add-script; for looks use design-model; for validation errors use debug-addon. If a request mixes vanilla changes with new content, use this skill for the vanilla part and the matching create skill for the rest. Not for Minecraft Java Edition mods (Forge, Fabric), datapacks, or plugins.
---

# Override vanilla content

Use this skill when the user wants an add-on to replace a small piece of vanilla Bedrock behavior. Do **not** create a new mob, item, block, or recipe unless the user also asked for new content. An override pack should contain only the vanilla files needed for the change, copied from a matching vanilla source and edited as little as possible.

Vanilla overrides are replacements, not patches. Minecraft does not merge your JSON with the vanilla JSON. If you leave something out, that behavior is gone. The safest workflow is: find the real vanilla file, copy it into the add-on at the override location, change only the requested value, then validate.

## 1. Classify the request

Decide which vanilla data is being replaced:

- **Loot table by path**: mob drops, block drops, chest loot, gameplay loot. Put the file at the same path under the behavior pack, such as `loot_tables/entities/cow.json`. A mob's drop table isn't always named after the mob; step 5 shows how to find it.
- **Spawn rule by identifier**: natural spawning. Put a file under `spawn_rules/` whose `minecraft:spawn_rules.description.identifier` is the vanilla identifier, such as `minecraft:sheep`.
- **Recipe by identifier**: crafting, furnace, brewing, smithing. Put a file under `recipes/` whose recipe `description.identifier` is the vanilla identifier, such as `minecraft:ladder`.
- **Trade table by path**: villager and wandering trader trades. Find the path in the vanilla entity file, as with loot tables. Current villagers are `entities/villager_v2.json`: each profession's `minecraft:economy_trade_table` `table` points to `trading/economy_trades/<profession>_trades.json`, and the wandering trader uses `trading/economy_trades/wandering_trader_trades.json`. The same-named files directly under `trading/` belong only to the legacy `villager` entity, so overriding them doesn't change today's villagers. Put your file at the same path under the behavior pack.
- **Item file by identifier**: vanilla items that have a file in `behavior_pack/items/` (many foods, for example), such as making bread restore more hunger. Copy that file and keep its `format_version`; a `1.10` vanilla item can only be replaced by a `1.10` file. Items without a file there can't be changed this way.
- **Entity file by identifier**: only when the requested behavior cannot be changed through loot, spawn rules, recipes, or trades. Copy the whole entity file and keep every component, component group, and event not involved in the change.

Prefer the smallest data file that controls the behavior. For example, changing a vanilla mob's drops usually needs only its loot tables; do not create or override `entities/<mob>.json` unless the entity file itself must change.

## 2. Create or find the add-on project

For a new override add-on, a behavior pack alone is enough for loot, recipes, spawn rules, and trades. Put it in the project folder at `behavior_packs/<pack>/`, with its `manifest.json` and every override file under that folder, such as `behavior_packs/<pack>/loot_tables/entities/cow.json`. Never put `manifest.json` or `loot_tables/` directly in the project folder: Creator Tools, validation, and deployment look for packs under `behavior_packs/`. Use a normal manifest with unique UUIDs and a `data` module. Do not use `minecraft` for custom pack names or custom content. For an existing project, put overrides in its behavior pack unless the user asks for a separate pack, and keep existing manifests and dependencies unchanged.

Run `pwd` in the project folder and use that absolute path as `<project>` in the commands below, so files land in this project whatever folder your shell started in. Keep it quoted: project paths often contain spaces.

**Pick the target behavior pack first.** If the project has more than one and the user hasn't said which, ask rather than guess. **Then check for an existing override** in that pack: look for a file at the same path (loot tables, trades) or with the same vanilla identifier (spawn rules, recipes, items, entities). If the add-on already overrides it, the user may have customized it: edit that file surgically instead of copying vanilla over it.

## 3. Get the matching vanilla file

Overrides replace whole files, so copy from the vanilla files of the game version the add-on targets. Pick that version first: the one the user names; otherwise, for an existing pack, the release in its manifest's `min_engine_version`; otherwise the current release (say in your reply that you assumed it). Mojang's `bedrock-samples` repository on GitHub has a tag per release, such as `v1.21.0.3` or `v1.26.50.4`; tags ending in `-preview` are for Minecraft Preview. Fetching from GitHub needs network access, so say what you're downloading and from where if your environment asks first. List the tags with:

```bash
git ls-remote --tags --refs https://github.com/Mojang/bedrock-samples.git
```

Use the target release's tag, or the newest release tag before it if it has none. Never copy from a release newer than the target: an older game can reject fields it doesn't know, and the override would bring later vanilla changes with it. Don't raise an existing pack's `min_engine_version` to fit a file; if no compatible source exists, tell the user. For a new pack, set `min_engine_version` to the release you copied from.

**Download into a scratch folder, never straight into the pack.** Use a folder under `<project>/.mct/scratch/` that doesn't exist yet, such as `<project>/.mct/scratch/vanilla-<tag>-1` (choose another number if it exists); validation and export skip `.mct/`. If `<project>/.mct` or `<project>/.mct/scratch` is a symbolic link, use a new folder outside the project instead. For one or two files, fetch each raw file at that tag:

```bash
curl -fsSL --create-dirs "https://raw.githubusercontent.com/Mojang/bedrock-samples/<tag>/behavior_pack/loot_tables/entities/cow.json" -o "<project>/.mct/scratch/vanilla-<tag>-1/loot_tables/entities/cow.json"
```

In Windows PowerShell, `curl` is a different command; run `curl.exe` with the same arguments. A 404 means the path is wrong or the file isn't data-driven; look the path up rather than guessing. One exception: if a vanilla entity's `minecraft:loot` points at a table `bedrock-samples` doesn't ship (piglins and foxes in 1.26.60), vanilla drops nothing from it, so create that file with only the new pool and tell the user. For several files, make a sparse clone in the same scratch folder:

```bash
git clone --depth 1 --filter=blob:none --sparse --branch "<tag>" https://github.com/Mojang/bedrock-samples.git "<project>/.mct/scratch/bedrock-samples-<tag>-1"
git -C "<project>/.mct/scratch/bedrock-samples-<tag>-1" sparse-checkout set behavior_pack/loot_tables behavior_pack/spawn_rules behavior_pack/recipes behavior_pack/entities behavior_pack/items behavior_pack/trading
```

Read each downloaded file before you use it. Then create the override at the same relative path under `<project>/behavior_packs/<pack>/` (drop the leading `behavior_pack/`). Don't write through a symbolic link: if the pack folder or a folder on the way to the file is one, stop and tell the user. Only create files that don't exist yet; an existing one is the user's override, which you edit instead. Don't edit the scratch copy, and delete the scratch folders you made when you're done. Minecraft Creator Tools validates, packages, renders vanilla previews, and can add templates, but it does not have a command that copies arbitrary vanilla behavior JSON into a project. Use `bedrock-samples` for the source of truth.

If the vanilla file does not exist in `bedrock-samples`, say so. Some vanilla behavior is not data-driven or not exposed as a separate override file. Do not invent a file shape just because the request sounds simple.

## 4. Copy first, then edit surgically

Never start from a blank file when the user wants to keep everything else vanilla. Copy the vanilla file, then change only what the user asked for.

Good patterns:

- Add one pool to a mob loot table while keeping all existing pools, conditions, functions, and looting behavior.
- Restrict a spawn rule by editing `minecraft:biome_filter`, `minecraft:weight`, `minecraft:herd`, height, brightness, or block filters while keeping unrelated conditions intact.
- Disable natural spawning by replacing the spawn rule's `conditions` array with `[]`, while keeping the same vanilla identifier and `population_control`.
- Change a recipe's `key`, `pattern`, `ingredients`, `unlock`, or `result.count` while keeping the recipe's vanilla identifier and tags.
- Change a path-based loot table by keeping the same relative path and preserving every pool not mentioned by the request.

Bad patterns that fail in game or change too much:

- Creating `custom_namespace:vanilla_name` when the goal is to replace a vanilla recipe, spawn rule, or entity.
- Adding a second recipe with the same pattern but a custom identifier. That competes with vanilla instead of replacing it.
- Replacing a whole loot table with only the new drop, which deletes the vanilla drops.
- Creating a new entity just to change a vanilla mob's drops or natural spawning.
- Putting an entity loot table at the wrong path, such as `loot_tables/<mob>.json` instead of the vanilla path under `loot_tables/entities/`.
- Raising `format_version` randomly. Use the version from the vanilla file unless the file type requires a documented newer version. Validation can flag a copied vanilla file's `format_version` (`FORMATVER`, or a `COMJSON` "does not have a value in the enumeration" warning), for example on spawn rules; leave it, since the game accepts its own files. A `STRICT` warning that an item "uses a minecraft: identifier override" is expected too.

## 5. Loot table overrides

Loot tables are path overrides. The relative path under the behavior pack must match the vanilla path exactly. To add a rare extra item, append a new pool and leave existing pools alone. Don't add an entry to an existing pool: entries in a pool compete by weight, so that changes the odds of the drops already there. Use `random_chance` for a simple probability below 1, and preserve existing functions (such as `looting_enchant` and `furnace_smelt`) and conditions (such as `entity_properties` and `killed_by_player`).

**Find a mob's drop tables in its vanilla entity file,** not from its name: read every `minecraft:loot` `table` value, in `components` and in each `component_groups` entry. Some mobs use more than one table, and some share one:

- Sheep drop from `sheep.json`, and from `sheep_sheared.json` once sheared; pigs and striders have a `_saddled` table too; salmon use `salmon_normal.json` and `salmon_large.json`.
- Cave spiders use `spider.json`, donkeys and mules use `horse.json`, trader llamas use `llama.json`, snow golems use `snowman.json`, turtles use `sea_turtle.json`, and the wither uses `wither_boss.json`.

Override every table the request covers, so a sheep drop still happens after shearing. Ignore `minecraft:equipment` tables; they choose what a mob spawns holding, not what it drops.

**Check who else uses each table** before you override it: search all the vanilla entity files at the same tag for its path, and the project's own behavior packs too (a custom mob can use a vanilla table). The requested mob's file can't tell you. With the sparse clone from step 3 (it includes `behavior_pack/entities`), `git -C "<project>/.mct/scratch/bedrock-samples-<tag>-1" grep -l -F '"loot_tables/entities/zombie.json"' -- behavior_pack/entities` works on every platform. For example, `zombie.json` is also used by husks and zombie villagers, `pillager_captain.json` by pillager and vindicator captains, and `piglin.json` by piglin brutes (vanilla doesn't ship that file; see step 3).

- If the only other users are variants of the requested mob (husks and zombie villagers for a zombie request), change the table and tell the user which variants change too, unless the user said only that exact mob should change (for example "only regular zombies") or excluded the variants; then ask.
- If another, different mob uses it (cave spiders share `spider.json` with spiders; vindicators share `pillager_captain.json` with pillagers; a custom mob in the project uses it), ask before changing it, and change nothing until they answer.

For block drops, use the vanilla path under `loot_tables/blocks/` when a data-driven loot table exists. If the block's drop is not represented in `bedrock-samples`, do not claim it can be changed with a block definition override; vanilla block definitions are mostly immutable. More detail: `references/loot-overrides.md`.

## 6. Spawn rule overrides

Spawn rules are identifier overrides. Copy the vanilla rule from `behavior_pack/spawn_rules/<name>.json`, keep `"identifier": "minecraft:<mob>"`, and edit the `conditions` array. For restricting where or how often a mob spawns, keep each condition object and change only the filter or weight that matters. Frequency is usually `minecraft:weight.default`; group size is `minecraft:herd`.

For stopping natural spawning, set `"conditions": []` in the copied file. Do not delete or override the entity file for a spawn-only request. More detail: `references/spawn-rule-overrides.md`.

## 7. Recipe overrides

Recipes are identifier overrides. Copy the vanilla recipe file from `behavior_pack/recipes/`, keep its `description.identifier` exactly `minecraft:<recipe_id>`, and edit the requested fields.

For shaped recipes, keep `tags`, `pattern`, `key`, `unlock`, and unrelated fields unless the request changes them. To change output amount, change only `result.count`. Some outputs have multiple recipe files; if the user asks to change every way to craft an item, override every matching vanilla recipe. More detail: `references/recipe-overrides.md`.

## 8. Validate and report

Validate with the debug-addon skill's summary script, which uses a fresh report folder each time. Calling the CLI directly works too; give it an output folder that doesn't exist yet, because it replaces reports with the same project name:

```bash
npx -y @minecraft/creator-tools@latest validate -i "<project>" --json --force -o "<project>/.mct/scratch/validate-1"
```

Fix technical errors in the files you wrote. Marketplace-only pack icon warnings can wait unless the user is preparing Marketplace content.

In your final reply, say which vanilla files you overrode, which vanilla source version you copied from, what you changed, and what remains unchanged. Name any other mobs a shared loot table affects. If an override cannot be verified in validation alone, tell the user what to test in Minecraft.
