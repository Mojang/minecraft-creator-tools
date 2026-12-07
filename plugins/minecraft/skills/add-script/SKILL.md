---
name: add-script
description: Add gameplay logic to a Minecraft Bedrock Edition add-on with the Script API (@minecraft/server), using custom components for blocks and items, events, and timers, for anything built-in JSON components can't do. Use this whenever content should react when it's used, placed, clicked, stepped on, hit, eaten, or broken, for example "a doorbell block that rings when clicked", "a trap block that slows mobs that walk on it", or "a totem that spawns a zombie every minute". It tries JSON components first and adds a script only when needed. Not for Minecraft Java Edition plugins or mods, or command-block-only solutions.
---

# Add script behavior

Use scripts only for behavior that Bedrock JSON cannot express. Prefer native components, states, permutations, loot tables, recipes, and events first; they load faster, validate better, and need no Script API module.

Change only the files the request needs: the content you add or change, its manifest and scripts, and the resource-pack entries new content needs. A new item needs a real inventory icon, a 16x16 pixel-art silhouette of the object on a transparent background, with a dark outline and at least four colors: follow the create-item skill's step 6, "Icon" (`getSkill` with `create-item`, or `mct skills create-item`), and preview it with `renderProjectContent`. Leave unrelated packs and files alone, keep existing names, pack versions, and UUIDs, and don't add READMEs, tests, `package.json`, or build files to the add-on. Use project-relative paths, or copy absolute ones from a file listing; a retyped absolute path can land outside the project.

## 1. Decide whether script is needed

No script for:

- Light, mining time, explosion resistance, friction, map color, sounds, tags.
- Simple drops and count ranges in loot tables.
- Recipes, display names, textures, geometry, and placement direction.
- Static block states and permutations that do not change in response to play.

Use script for:

- Item use, consume, hit-entity, or mine-block behavior.
- Block click, step-on, tick, break, or place behavior.
- Player or entity world events such as spawn, death, or item use.
- Delays, cooldowns, periodic effects, and bounded area work.

If a request mixes both, do the JSON part first, then add the smallest script.

## 2. Set up the behavior pack

Read the behavior pack's `manifest.json` first. Keep its `header.name`, `header.uuid`, versions, resource-pack dependency, and any existing modules; edit it, never replace it. Note its `min_engine_version` and the linked resource pack's, so you can check in step 8 that they didn't change.

**If it already has a `"type": "script"` module,** extend that script: add your code to its `entry` file, or to a new file that the entry imports. Don't add a second script module or entry point, and don't rename the entry; some tools manage packs with exactly one fixed entry. Reuse its `@minecraft/server` dependency, and raise that version only if an API you call needs it, within the limits below. If it's a 1.x version, moving to 2.x is a migration of the existing script, not an addition (2.0.0 changed startup registration, renamed callbacks, and removed APIs; see `references/typecheck.md`): write your code for the declared version if it has what you need, and otherwise ask the user before migrating. If the entry is compiled from TypeScript or another source, edit the source and tell the user to rebuild. Keep every component the script already registers, and register yours in the same `system.beforeEvents.startup` handler if there is one.

**Otherwise,** add one script module to `modules`, and add the `@minecraft/server` entry to the existing `dependencies` array. Use an entry file that doesn't exist yet (normally `scripts/main.js`):

```json
{ "type": "script", "language": "javascript", "uuid": "<new uuid>", "version": [1, 0, 0], "entry": "scripts/main.js" }
```

```json
{ "module_name": "@minecraft/server", "version": "2.11.0" }
```

Pick the version from the APIs you call and the game the pack targets, and keep the manifest, imports, and calls consistent: each `@minecraft/*` import needs a dependency, and each call must exist in that version. The game must also be new enough to run it: compare the manifests' `min_engine_version` with this list of the first Minecraft release for each version.

| `@minecraft/server` | Minecraft | `@minecraft/server` | Minecraft |
| ------------------- | --------- | ------------------- | --------- |
| 2.0.0               | 1.21.90   | 2.6.0               | 1.26.10   |
| 2.1.0               | 1.21.100  | 2.7.0               | 1.26.20   |
| 2.2.0               | 1.21.110  | 2.8.0               | 1.26.30   |
| 2.3.0               | 1.21.120  | 2.9.0               | 1.26.40   |
| 2.4.0               | 1.21.130  | 2.10.0              | 1.26.50   |
| 2.5.0               | 1.26.0    | 2.11.0              | 1.26.60   |

Use `2.11.0`, the newest stable version this skill was checked against, when `min_engine_version` is `[1, 26, 60]` or newer, as in projects Creator Tools creates. For an older target, use the newest version that target runs, and write the behavior with the APIs it has. When the pack already has a script module, keep its dependency as step 2 says (a 1.x module is a migration to ask about).

**Always ask the user before you raise an existing pack's `min_engine_version`**: the floor is the oldest game the pack promises to support. Ask even if the pack has no commands or functions, and even if you're sure it's needed. Skip the question only if the user explicitly approved raising this pack's floor to that version; asking for the latest features, or to test on the latest game, isn't approval. Don't raise it because validation suggests it, and don't run `fix setnewestminengineversion` here. If the user said the add-on must keep working on an older game, don't make a script, dependency, or block or item change that would break it there: ask first, and until they agree, do only the work that's compatible. When the floor is older than what you need:

- **Adding the first script module:** use `2.0.0` when the floor is older than 1.21.90 (no stable 2.x version runs there, and custom components need 1.21.90 too), or the lowest version with every API you call. Set each block or item file as step 3 says, leave `min_engine_version` as it is, and ask.
- **Extending an existing script module:** raise its `@minecraft/server` version only as far as the newer of two releases in the table: the floor's, and the one its current version already needs. If an API you need is newer, find another way with the APIs that allows. If there isn't one, don't change the dependency yet: a newer version stops the pack's existing scripts too, not just yours, on games between that release and the new one. Do the work that fits, and ask before raising the dependency and the floor.

When you ask, name the behavior pack, its current floor, and the proposed one: the release in the table for the version you used or need (`[1, 21, 90]` for 2.0.0). Explain:

- The new behavior needs that release or newer. Raising the floor stops older games from loading the pack at all.
- If you added the first script module: keeping the floor adds no new cutoff for loading the pack, but games older than that release can't run the script, and games older than 1.21.90 don't load blocks or items at `format_version` 1.21.90. Name any existing block or item you moved to 1.21.90, because those games lose it.
- If you're extending an existing script: you left its version alone, so the existing scripts keep working as before, and the parts that need the newer version wait for their answer.
- The behavior pack's `min_engine_version` also sets the command version its functions and other commands run with, plus some other backward-compatibility behavior. Raising it can change how existing commands, functions, and other content behave, so if they raise it, they should playtest the whole add-on, not only the new behavior.

Raise only the behavior pack's floor (and, for an existing script, its version), and only if they say yes; the resource pack's floor doesn't affect scripts or custom components. If they say no, leave it and tell them what that means for older games. If you can't wait for an answer, finish only the work above, and ask in your reply.

Never lower a `min_engine_version`. Keep a stable 2.x version the pack already declares if it has every API you call. Don't use 1.x or `-beta` versions for new scripts, or add `script_eval`.

| API                                                            | Lowest stable version |
| -------------------------------------------------------------- | --------------------- |
| `system.beforeEvents.startup` custom components, with `params` | 2.0.0                 |
| Block custom component `onBreak`                               | 2.4.0                 |
| `world.beforeEvents` (each event also has its own minimum)     | 1.4.0                 |
| `getComponent("minecraft:equippable")?.getEquipment(slot)`     | 1.18.0                |
| `getComponent("minecraft:rideable")?.addRider(entity)`         | 1.18.0                |
| `world.afterEvents.playerButtonInput`, `player.inputInfo`      | 1.18.0                |
| `dimension.spawnParticle(id, location, molangVariables?)`      | 1.5.0                 |
| `applyKnockback({ x, z }, verticalStrength)`, not four numbers | 2.0.0                 |

Put code under `behavior_packs/<pack>/scripts/`, inside the project folder. In a new project, create the pack at `behavior_packs/<pack>/` with its own `manifest.json`; never put a `manifest.json` directly in the project folder. JavaScript is fine; TypeScript is fine only if the project already builds it or you also leave the emitted `.js` entry that Minecraft loads.

## 3. Register custom components at startup

This step is for `@minecraft/server` 2.x. If the pack's existing script module is 1.x and you aren't migrating it (step 2), give new blocks and items the same custom-component setup as the pack's existing ones, register them the way its script already does, and skip the `format_version` rules below; or ask about the migration.

Register block and item custom components inside `system.beforeEvents.startup`. The registered name must be namespaced, and the same key must appear under the block or item `components` object.

```js
import { system } from "@minecraft/server";

system.beforeEvents.startup.subscribe((event) => {
  event.blockComponentRegistry.registerCustomComponent("demo:toggle", {
    onPlayerInteract: ({ block }) => {
      const isOn = block.permutation.getState("demo:is_on") === true;
      block.setPermutation(block.permutation.withState("demo:is_on", !isOn));
    }
  });

  event.itemComponentRegistry.registerCustomComponent("demo:weakening_strike", {
    onHitEntity: ({ hitEntity }) => {
      hitEntity?.addEffect("weakness", 100, { amplifier: 0 });
    }
  });
});
```

For example, the item JSON lists `"demo:weakening_strike": {}` in `components`, next to built-in components such as `minecraft:damage`. Do not use the old `minecraft:custom_components` array.

**The block or item file needs `format_version` `1.21.90` or newer** for a custom component listed this way. Below that, the game ignores the key and the callback never runs, while validation and the typecheck both still pass. Creator Tools generates blocks at `1.21.40` and items at `1.21.70`, so set `format_version` to `"1.21.90"` in every block or item file you give a custom component (leave a newer value as it is). If a file still has a `minecraft:custom_components` array, move each name in it to its own `"<name>": {}` key under `components`, then delete the array. If the pack's existing script module is 1.x, leave its blocks and items as they are: converting them is part of the migration that step 2 says to ask about.

A component's JSON value, such as `"demo:haste_beacon": { "radius": 6 }`, arrives as `params` in the callback's second argument. It's typed `unknown`, so cast it before reading it:

```js
onTick: ({ block }, { params }) => {
  const { radius = 6 } = /** @type {{ radius?: number }} */ (params ?? {});
  // ...
}
```

In TypeScript, write `params as { radius?: number }`.

## 4. Add JSON prerequisites

Some callbacks only fire when the JSON asks for them, and with 2.x none fire unless the file's `format_version` is `1.21.90` or newer (step 3).

- `onTick` needs a block `minecraft:tick` component. Use a modest interval; avoid every-tick work unless the request needs it.
- `onRandomTick` needs no extra component; it runs on the block's ordinary random ticks. Don't add `minecraft:random_ticking`, which is deprecated.
- `onStepOn` needs collision that players can step on; for non-full shapes, keep the collision box aligned with the visible top.
- `onConsume` needs an edible item (`minecraft:food`). Remove unsupported `effects` fields from `minecraft:food` and apply effects in script instead.
- State-changing blocks need `description.states` and permutations. Boolean states use `true` and `false`, not `0` and `1`.

For visual state changes, point `minecraft:material_instances` at terrain atlas keys in `terrain_texture.json`, not PNG basenames.

## 5. Use the right event shape

Common custom-component callbacks:

- Blocks: `onPlayerInteract`, `onStepOn`, `onTick`, `onPlace`, `beforeOnPlayerPlace`, `onPlayerBreak`, `onBreak`. `onPlace` has no `player`; use `beforeOnPlayerPlace` when you need who placed the block.
- Items: `onUse`, `onConsume`, `onHitEntity`, `onMineBlock`.

Common world events:

```js
import { world } from "@minecraft/server";

world.afterEvents.entityDie.subscribe(({ deadEntity }) => {
  if (deadEntity.typeId === "demo:goblin") world.sendMessage("A goblin was defeated!");
});
```

Use `system.runInterval` for periodic work and `system.runTimeout` for one delayed action; there is no `setTimeout`. Use after-events when they exist. Before-events, including `beforeOnPlayerPlace`, run in restricted-execution mode and can't change the world: wrap the change in `system.run(() => { ... })`. Other custom-component callbacks, such as `onUse` and `onTick`, can change it directly.

## 6. Keep behavior bounded

- Put a hard cap on area scans and chain reactions, and count the starting block toward it.
- Prefer `system.runInterval` at 10-20 ticks or slower for periodic effects, and clear intervals you no longer need with `system.clearRun(id)`.
- Use `system.runJob` only for generators that yield regularly.
- Do not use unbounded recursion, `while (true)`, or global scans every tick.
- Keep effect durations explicit: 30 seconds is `600` ticks; fire uses seconds in `setOnFire(seconds, true)`.

## 7. Typecheck before validating

Typecheck every script against the manifest's exact module versions from a scratch folder outside the add-on (commands in `references/typecheck.md`); a `package.json` in the project can make Creator Tools report SCRIPTMODULE errors. `references/api-patterns.md` has tested examples: an area-effect beacon block, a toggle, an item use effect, and a bounded tree feller.

Fix the code instead of silencing errors, and don't invent API names:

- `Cannot find name 'console'`: the typings don't declare it, so leave out debug logging.
- `does not exist on type 'unknown'`: cast `params` as in step 3.
- `does not exist on type` or `has no exported member`: the API needs a newer version (see the table) or doesn't exist. These don't: `startRiding` (use `addRider`), `DynamicPropertiesDefinition` (dynamic properties need no registration), and `Block.setDynamicProperty`.
- A string where the typings expect an enum: use the enum member, such as `EntityDamageCause.magic`.

One error is expected: custom block state names such as `demo:is_on` aren't in the vanilla typings, so `getState` and `withState` report them. Leave them, or cast them as `references/typecheck.md` shows.

## 8. Validate

Before validating, re-read both manifests. The behavior pack's must still have your script module (or the existing one), with the `entry` you edited, and the `@minecraft/server` dependency. Both must keep the `min_engine_version` they had when you started, unless the user approved raising the behavior pack's. Running `createMinecraftContent` on an existing project rewrites both manifests: it drops the script module and dependency, and resets `header.name` and `min_engine_version`. Restore each field you didn't mean to change, and keep your intended edits and any floor the user approved; never keep a floor a tool raised.

Then check that every block or item with your 2.x custom component has `format_version` `1.21.90` or newer. Validation doesn't check this.

Finish with the debug-addon skill: run its validation summary script, fix technical errors until none remain, and check warnings in the user's namespace. Marketplace-related findings can wait unless the user is preparing a Marketplace submission.

## If the MCP tools aren't available

This skill can be done by editing files directly. If Creator Tools MCP tools are available and the block or item doesn't exist yet, create it with create-block or create-item first (they generate into a scratch folder when the project already has packs), then edit the JSON and script. Never accept the Minecraft EULA for the user.
