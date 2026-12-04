# Loot table overrides

Loot tables are path-based. Minecraft looks up the path named by an entity, block, chest, trade, or gameplay system. To override vanilla loot, put a file at the same relative path in the behavior pack.

## Workflow

1. Find the table: for a mob, read every `minecraft:loot` `table` value in its vanilla entity file (`behavior_pack/entities/<mob>.json`), including component groups. Some mobs have several tables (sheep, sheared sheep), and some share one (cave spiders use `spider.json`; husks and zombie villagers use `zombie.json`). Search all vanilla entity files for each table's path (`git grep -l -F` in the sparse clone) to see every mob it affects, and follow SKILL.md step 5 on shared tables.
2. Download each table from `Mojang/bedrock-samples` at the target game version into scratch (SKILL.md step 3), and create it at the same path in the user's behavior pack. If the pack already has a file there, edit that one instead.
3. Preserve every existing pool, entry, function, and condition unless the request explicitly changes it.
4. Add or edit only the requested drop.
5. Validate the project.

Common paths (the file name doesn't always match the mob):

```text
behavior_pack/loot_tables/entities/<mob>.json
behavior_pack/loot_tables/blocks/<block>.json
behavior_pack/loot_tables/chests/<chest>.json
behavior_pack/loot_tables/gameplay/<name>.json
```

In the add-on, remove the leading `behavior_pack/` and place the rest under `behavior_packs/<pack>/`.

## Add one extra possible drop

Add a separate pool when you do not want to disturb vanilla probabilities:

```json
{
  "rolls": 1,
  "entries": [
    {
      "type": "item",
      "name": "minecraft:wheat_seeds",
      "weight": 1,
      "conditions": [
        { "condition": "random_chance", "chance": 0.15 }
      ]
    }
  ]
}
```

Append that object to the copied file's top-level `pools` array. Keep the existing pools before it. Do not replace the whole table with only the new pool.

## Change counts

Use the same style the vanilla file already uses. Many vanilla tables set counts with a function:

```json
{
  "function": "set_count",
  "count": { "min": 1, "max": 3 }
}
```

If the copied entry already has `looting_enchant`, `furnace_smelt`, `set_data`, or other functions, keep them unless the user asked to remove that behavior.

## Player-kill and conditional drops

- Simple chance: `{ "condition": "random_chance", "chance": 0.25 }`
- Player kill only: `{ "condition": "killed_by_player" }`
- Existing vanilla state checks: preserve conditions such as `entity_properties`, `match_tool`, and `table_bonus`.

## Block drops

Only override block drops when a vanilla loot table path exists or the vanilla entity/block points to one. Put the replacement under `loot_tables/blocks/<same file>.json`. Vanilla block definitions themselves are mostly immutable; do not create `blocks/<vanilla>.json` to change drops.

## Checklist

- [ ] Same relative path as vanilla.
- [ ] Every table the mob uses (and only those) is covered, and the user knows about other mobs that share one.
- [ ] Existing vanilla pools still present.
- [ ] New item uses `minecraft:<id>` or an existing custom identifier.
- [ ] Chance values are numbers from 0 to 1.
- [ ] Validation has no technical errors.
