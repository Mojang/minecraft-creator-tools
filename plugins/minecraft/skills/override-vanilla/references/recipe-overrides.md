# Recipe overrides

Recipes are identifier-based. To replace a vanilla recipe, the recipe JSON in the behavior pack must have the same `description.identifier` as the vanilla recipe. A custom namespace creates an additional recipe and usually leaves the vanilla recipe active.

## Workflow

1. Search `bedrock-samples/behavior_pack/recipes/` for the vanilla recipe.
2. Create each requested recipe file in `behavior_packs/<pack>/recipes/` from the scratch copy (SKILL.md step 3). If the pack already has a recipe with that identifier, edit it instead.
3. Keep `description.identifier` exactly `minecraft:<recipe_id>`.
4. Edit only the requested ingredients, pattern, tags, unlock rule, or result.
5. Validate.

## Find all recipes for an output

Some outputs are produced by many recipe files. Search the sparse clone from the skill's step 3 by result before deciding how many files to override. A text search for the item name also matches ingredients and unlock rules, and misses results written as plain strings or without the `minecraft:` prefix, so check each recipe's result field instead. The script uses backticks for its strings so it pastes into Windows PowerShell too:

```bash
node -e '
const fs = require(`fs`), path = require(`path`);
const [dir, id] = process.argv.slice(1);
for (const f of fs.readdirSync(dir)) {
  let r; try { r = JSON.parse(fs.readFileSync(path.join(dir, f), `utf8`)); } catch { continue; }
  for (const v of Object.values(r)) {
    if (!v || typeof v !== `object`) continue;
    const outs = [v.result, v.output].flat().map((o) => (typeof o === `string` ? o : o?.item))
      .map((o) => (typeof o === `string` && !o.includes(`:`) ? `minecraft:` + o : o));
    if (outs.some((o) => o === id || o?.startsWith(id + `:`))) console.log(f);
  }
}' "<project>/.mct/scratch/bedrock-samples-<tag>-1/behavior_pack/recipes" "minecraft:<output>"
```

If the user asks to change every way to craft the output, override every matching recipe. If the user names one source ingredient or one crafting method, override only that recipe.

## Shaped recipe reminders

Keep the vanilla shape unless the request changes it:

```json
"minecraft:recipe_shaped": {
  "description": { "identifier": "minecraft:<recipe_id>" },
  "tags": ["crafting_table"],
  "pattern": ["# #", "###", "# #"],
  "key": { "#": { "item": "minecraft:stick" } },
  "result": { "item": "minecraft:<output>", "count": 4 }
}
```

The pattern key cannot use a space as an ingredient key; spaces mean empty slots. Keep `unlock` entries from the vanilla file so the recipe book behavior remains vanilla unless the request changes it.

## Shapeless and furnace recipes

For shapeless recipes, keep the `ingredients` array order and count unless changing ingredients. For furnace, brewing, and smithing recipes, keep tags and fields that describe the station or recipe book behavior.

## Checklist

- [ ] Identifier is the vanilla `minecraft:<recipe_id>`.
- [ ] Result item and count match the user's request.
- [ ] No duplicate custom-namespace recipe was added for the same vanilla pattern.
- [ ] All requested vanilla recipe variants are covered.
- [ ] Validation has no technical errors.
