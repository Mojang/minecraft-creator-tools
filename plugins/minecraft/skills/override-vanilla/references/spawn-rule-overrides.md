# Spawn rule overrides

Spawn rules are identifier-based. The filename is less important than the identifier inside the JSON, but keeping the vanilla filename makes reviews easier.

## Workflow

1. Create `behavior_packs/<pack>/spawn_rules/<mob>.json` from the scratch copy of `bedrock-samples/behavior_pack/spawn_rules/<mob>.json` (SKILL.md step 3). If the pack already has a rule with that identifier, edit it instead.
2. Keep `minecraft:spawn_rules.description.identifier` as the vanilla identifier.
3. Keep `population_control` unless the request specifically changes the mob cap category.
4. Edit `conditions` only.
5. Do not override the entity file for a spawn-only request.

## Disable natural spawning

In the copied file, replace `conditions` with an empty array and keep everything else, including its `format_version`:

```json
{
  "format_version": "<as in the vanilla file>",
  "minecraft:spawn_rules": {
    "description": {
      "identifier": "minecraft:<mob>",
      "population_control": "animal"
    },
    "conditions": []
  }
}
```

This stops natural spawning from this rule while leaving the vanilla entity available for commands, spawn eggs, structures, and other systems.

## Restrict biomes

Vanilla spawn rules use biome filters. Keep the existing condition object and change only the filter. Typical filters look like:

```json
"minecraft:biome_filter": {
  "test": "has_biome_tag",
  "operator": "==",
  "value": "forest"
}
```

For multiple allowed tags, use `any_of` with the same test shape. Prefer tags already used in nearby vanilla rules.

## Change frequency or group size

- Frequency: edit `minecraft:weight.default`. Lower means less common relative to other rules in that population group.
- Group size: edit `minecraft:herd.min_size` and `max_size`.
- Surface or block restrictions: edit `minecraft:spawns_on_block_filter`, `minecraft:spawns_on_surface`, `minecraft:spawns_underwater`, and related filters only when the request calls for it.
- Light restrictions: edit `minecraft:brightness_filter`.

## Checklist

- [ ] Identifier is `minecraft:<mob>`, not a custom namespace.
- [ ] `conditions` is `[]` only when natural spawning should stop entirely.
- [ ] Restriction requests keep unrelated vanilla conditions.
- [ ] Entity JSON was not created or deleted for spawn-only changes.
- [ ] Validation has no technical errors. `FORMATVER` and `COMJSON` warnings about the copied vanilla `format_version` are expected; leave it.
