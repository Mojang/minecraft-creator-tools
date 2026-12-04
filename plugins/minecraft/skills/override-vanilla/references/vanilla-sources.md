# Vanilla sources and limits

## Use bedrock-samples

Use Mojang's `bedrock-samples` repository at the tag of the game version the add-on targets: the version the user names; otherwise, for an existing pack, its `min_engine_version`; otherwise the current release, which you then name in your reply. Release tags look like `v1.21.0.3` or `v1.26.50.4`; tags ending in `-preview` are for Minecraft Preview. If the target release has no tag, use the newest release tag before it. Never use a newer tag for an older target: overrides replace whole files, so a newer file can carry fields the older game rejects, or later vanilla changes the user didn't ask for.

Relevant folders:

```text
behavior_pack/entities
behavior_pack/items
behavior_pack/loot_tables
behavior_pack/recipes
behavior_pack/spawn_rules
behavior_pack/trading
```

Download into a scratch folder under `<project>/.mct/scratch/`, then create only the specific files needed in the pack. Do not copy a whole vanilla folder into the user's add-on, and never overwrite a file the pack already has.

## What Creator Tools can and cannot do

Minecraft Creator Tools validation is useful after writing overrides:

```bash
npx -y @minecraft/creator-tools@latest validate -i "<project>" --json --force -o "<scratch-output-folder>"
```

Creator Tools has `render vanilla` for previews (for example `render vanilla mob cow cow.png`) and `add` for gallery templates, but no command that copies arbitrary vanilla behavior files into an add-on. Do not claim there is a Creator Tools command for fetching a vanilla loot table, spawn rule, recipe, entity, or trade file unless you have verified it in the installed CLI.

## Override mechanisms

Microsoft Learn documents three vanilla overwrite mechanisms:

- **Identifier**: behavior-pack entities, resource-pack entities, animations, models, animation controllers, spawn rules, recipes, particles, render controllers.
- **Path**: functions, loot tables, textures, sounds, trade tables, and binary assets.
- **Catalog snippets**: large resource-pack catalogs such as `blocks.json`, `item_texture.json`, `terrain_texture.json`, sounds, and language files.

This skill focuses on behavior-pack data overrides. For pure visuals or model/texture changes, use design-model or the appropriate resource-pack workflow.

## Limits to state honestly

- Overrides are whole-file replacements. There is no partial JSON merge with vanilla.
- Many vanilla block definitions are not overrideable as behavior-pack block JSON. You can often override textures and exposed loot tables, but not arbitrary built-in block behavior.
- Some vanilla mechanics are hard-coded or tied to runtime identifiers. If no data file controls it, say that it may need scripts, commands, or may not be supported.
- Entity overrides are risky because the whole vanilla entity file must be copied and maintained. Prefer loot tables and spawn rules when they solve the request.
- Other packs can also override the same vanilla identifier or path. Pack order decides which replacement wins.
