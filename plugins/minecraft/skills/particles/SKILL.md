---
name: particles
description: Add visual particle effects to a Minecraft Bedrock Edition add-on, vanilla or custom resource-pack particles, and wire each one to the block, item, mob, animation, command, or script event that shows it; this skill covers the effect and its trigger only, not gameplay logic (add-script) or making the block, item, or mob itself (create-block, create-item, create-mob). Use this whenever someone wants visual effects such as "make my crystal release blue mist when struck", "add dust puffs behind a moving cart", "make a portal swirl appear on command", or "give my custom bird a trail of sparkles from its wings". For a new block, item, or mob, use its create skill first, then this skill for the effect. For custom models or textures use design-model, for broken add-ons use debug-addon, and for Creator Tools commands not covered here use creator-tools-cli. Not for Minecraft Java Edition mods (Forge, Fabric).
---

# Add particle effects

A particle effect has two parts, and it isn't done until both exist:

1. **A particle identifier.** Either a vanilla particle such as `minecraft:villager_happy`, or a custom file at `resource_packs/<pack>/particles/<name>.json`.
2. **A trigger that starts it.** A block or item custom component, an entity animation or animation controller, a `/particle` command, or a script event. A particle file that nothing starts never appears.

If the user only asks how something works, or wants a particle file with no trigger, give them that and a `/particle` command to try it; don't wire it to anything.

## Before you write anything

- **Change only what the effect needs:** the particle file, its texture, the trigger, and a script module if the trigger needs one. Keep existing names, UUIDs, versions, scripts, and unrelated files as they are.
- **Work in the packs that own the host.** Find the block, item, or mob by its exact identifier. Use the behavior pack that defines it and the resource pack that has its client files, or the one the behavior pack's manifest depends on. Pack folder names don't have to match the namespace. If more than one pack could be the target, ask.
- **Every snippet here is an addition.** Merge keys into the existing `components`, `particle_effects`, `animations`, and `scripts.animate`, and append to existing arrays; never replace those objects. Keep an existing `minecraft:tick`; if your effect should run less often, skip calls in your callback instead. Pick a particle identifier and file name that aren't taken.
- **Keep both packs' `min_engine_version`.** Note both manifests' values before you change anything. Never raise an existing pack's floor yourself: leave it, and ask as add-script's step 2 describes, unless the user explicitly approved raising this behavior pack's floor to that version. Only the behavior pack's floor ever changes, and only with that approval. If you can't wait for an answer, leave both floors as they are, do only the work add-script's step 2 allows, and ask in your reply. Don't raise a floor because validation suggests it, and don't run `fix setnewestminengineversion`. If a create step resets a floor, put the original back. A pack you add to an existing add-on gets the same `min_engine_version` as the add-on's behavior pack (or its resource pack, if it has no behavior pack yet); a pack in a new project gets `[1, 26, 60]`, as Creator Tools uses, unless the user names an older game to support.
- **Paths are relative to the project folder** (the one that contains `behavior_packs/` and `resource_packs/`). Write add-on files only inside it; validation reports and type packages go in a scratch folder outside it. If a tool needs an absolute path, build it from `pwd` (or `(Get-Location).Path` in PowerShell) run in the project folder and copy it whole.

## 1. Match the trigger to the request

Use the trigger the user described. An effect "while it walks" shouldn't play while the mob stands still, and an effect "when struck" shouldn't run on a timer. If the trigger is unclear ("when struck" could mean hit or broken), ask, or pick one and tell the user which.

| The effect should appear...                            | Trigger                                                                            | Emitter lifetime |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------- | ---------------- |
| When a block is clicked, stepped on, placed, or broken | Block custom component: `onPlayerInteract`, `onStepOn`, `onPlace`, `onPlayerBreak` | `once`           |
| Now and then from a block                              | Block custom component `onTick`, plus `minecraft:tick`                             | `once`           |
| When an item is used, eaten, or hits something         | Item custom component: `onUse`, `onConsume`, `onHitEntity`, `onMineBlock`          | `once`           |
| While a mob is in a state (moving, angry, or always)   | Animation controller state in the client entity                                    | `expression`     |
| At moments in a mob animation (footsteps, wing flaps)  | Animation timeline keyframe                                                        | `once`           |
| On command, or from a function                         | `/particle`                                                                        | `once`           |
| On a world event (a player joins, a chest is opened)   | Script event subscription                                                          | `once`           |

If the block, item, or mob already exists, edit its files in place. Don't regenerate it with a create skill or `createMinecraftContent`: generating into an existing project rewrites both pack manifests and can drop script modules and dependencies. If it doesn't exist yet, create it with create-block, create-item, or create-mob first; a new item needs a real icon, a 16x16 pixel-art silhouette of the object on a transparent background, with a dark outline and at least four colors, following the create-item skill's step 6, "Icon" (`getSkill` with `create-item`, or `mct skills create-item`), and previewed with `renderProjectContent`. When the project already has packs, those skills generate the new host into a scratch folder and copy in only its new files and catalog entries; never point `createMinecraftContent` at an existing project yourself.

Some effects have no custom host: a world event, a vanilla block or mob, or a function. Don't make a copy of a vanilla host for them. Put scripts and functions in the user's behavior pack and custom particles in its resource pack. If there's no project yet, create only the packs the effect needs. Writing their manifests directly is simplest; the creator-tools-cli skill's `create` command starts from a template, which can add content you don't need and needs the user to accept the Minecraft EULA. A function that only uses vanilla particles needs no script module or resource pack. If the request also needs gameplay (damage, cooldowns, effects, spawning), do that part with add-script. Never scan the world every tick to find blocks or mobs to decorate.

## 2. Pick vanilla or custom

Use a vanilla particle when its look fits. Common ones: `minecraft:villager_happy`, `minecraft:heart_particle`, `minecraft:basic_flame_particle`, `minecraft:basic_smoke_particle`, and `minecraft:critical_hit_emitter`. `minecraft:note_particle` takes its color from `variable.note_color`, so a script must pass one (see `references/triggering.md`); without it the notes are black. Don't guess names: `minecraft:heart`, for example, doesn't exist. Other vanilla particles also read Molang variables (a color, count, or direction) and look wrong without them, so check the vanilla file in `bedrock-samples` before using one you don't know.

Write a custom particle when the request needs a specific color, shape, count, motion, texture, or lifetime. Use the project's namespace, never `minecraft`, in its identifier. The file name doesn't have to match the identifier, but matching them is easier to maintain.

## 3. Write a custom particle file

A small burst of orange sparks, using a white sparkle from the vanilla atlas and tinting it:

```json
{
  "format_version": "1.10.0",
  "particle_effect": {
    "description": {
      "identifier": "demo:spark_burst",
      "basic_render_parameters": {
        "material": "particles_add",
        "texture": "textures/particle/particles"
      }
    },
    "components": {
      "minecraft:emitter_lifetime_once": {},
      "minecraft:emitter_rate_instant": { "num_particles": 8 },
      "minecraft:emitter_shape_sphere": {
        "radius": 0.08,
        "direction": ["Math.random(-0.2, 0.2)", "Math.random(0.4, 0.9)", "Math.random(-0.2, 0.2)"]
      },
      "minecraft:particle_lifetime_expression": { "max_lifetime": "Math.random(0.5, 1.1)" },
      "minecraft:particle_initial_speed": "Math.random(0.4, 1.0)",
      "minecraft:particle_motion_dynamic": {
        "linear_acceleration": [0, -0.4, 0],
        "linear_drag_coefficient": 0.4
      },
      "minecraft:particle_appearance_billboard": {
        "size": ["0.05 + variable.particle_random_1 * 0.05", "0.05 + variable.particle_random_1 * 0.05"],
        "facing_camera_mode": "lookat_xyz",
        "uv": { "texture_width": 128, "texture_height": 128, "uv": [16, 48], "uv_size": [8, 8] }
      },
      "minecraft:particle_appearance_tinting": {
        "color": {
          "gradient": {
            "0.0": [1.0, 0.75, 0.25, 1.0],
            "1.0": [0.6, 0.2, 0.05, 0.0]
          },
          "interpolant": "variable.particle_age / variable.particle_lifetime"
        }
      }
    }
  }
}
```

Three rules keep custom particles visible and stop them piling up:

- **Match the emitter lifetime to the trigger (the last column in step 1).** Every script call, command, block tick, or animation keyframe starts a new emitter. Use `minecraft:emitter_lifetime_once` for those so each one ends by itself; for a short stream rather than a burst, give it an `active_time` in seconds and use `minecraft:emitter_rate_steady`. Keep an open-ended `minecraft:emitter_lifetime_expression` for effects started by an animation controller state, which stops the emitter when the state ends. Started any other way, an expression lifetime ends only if its `expiration_expression` becomes true, and `minecraft:emitter_lifetime_looping` never ends.
- **Emit with `minecraft:emitter_rate_instant` (a burst) or `minecraft:emitter_rate_steady` (a stream).** Don't copy `minecraft:emitter_rate_manual` from vanilla files: the game decides when a manual emitter emits, so started by a script or `/particle` it gives a single particle, not the burst or stream you designed. That's why vanilla `villager_happy` and `heart_particle` show one sprite each.
- **Add `"minecraft:particle_appearance_lighting": {}` for smoke, dust, mist, drips, and anything else that shouldn't glow in the dark.** Leave it out for glowing effects such as sparks and magic.

For materials, use `particles_alpha` for crisp pixels, `particles_blend` for translucent smoke or mist, and `particles_add` for bright energy. With the vanilla atlas `textures/particle/particles`, the billboard needs a `uv` object with `texture_width`, `texture_height`, `uv`, and `uv_size`. For your own PNG, such as `resource_packs/<pack>/textures/particle/blue_mote.png`, reference it without `.png`: `"texture": "textures/particle/blue_mote"`. `references/particle-json.md` has streams, shapes, gravity, color over life, flipbooks, and Molang variables.

## 4. Wire the trigger

### Blocks and items (custom components)

Check what the pack can run before you edit the host or any script:

- **The script module and its `@minecraft/server` version (item 3).** Work these out first. If your trigger can't run with a version you can use now (the version item 3 picks; a first module at `2.0.0` counts even when the floor is older, because you leave the floor and ask), pick a compatible trigger that still fits the request. If there isn't one, leave the host and the existing scripts unchanged, do only the independent work (such as the particle file), and ask about the newer version. World events need the same check.
- **A 1.x script module you aren't migrating:** skip items 1, 2, and 4 below. Give the host the same custom-component setup as the pack's existing blocks and items, and register it the way its script already does (add-script's step 3). That needs no new floor. Converting them to 2.x is a migration to ask about.
- **The user said the add-on must keep working on an older game** than these steps need: ask before you change the host or the script, and until they agree do only the work that's compatible there.

1. **Set the block or item `format_version` to `1.21.90`** before you add a custom component (leave a newer value as it is). Custom components listed directly under `components` don't run in older files, and neither validation nor the typecheck warns about it. Creator Tools generates most blocks at `1.21.40` and items at `1.21.70`. If the file has a `minecraft:custom_components` array (in `components` or in a permutation's `components`), turn each name in it into its own key in that same `components` object, keep any existing key's value, and then delete the array.

   The effect then needs Minecraft 1.21.90 or newer, or the release add-script's table lists for the pack's `@minecraft/server` version if that's newer. If the behavior pack's floor is lower, leave it, finish the work, and ask whether to raise it, as add-script's step 2 describes. Name any existing block or item you moved to `format_version` 1.21.90, because games older than 1.21.90 no longer load it.

2. **Add the component key** to the block or item's `components`, next to the built-in ones. A block that should emit now and then also needs `minecraft:tick`:

   ```json
   "components": {
     "demo:spark_emitter": {},
     "minecraft:tick": { "interval_range": [40, 80], "looping": true }
   }
   ```

3. **Find or add the script module.** Custom components listed as keys under `components` and registered at startup need `@minecraft/server` `2.0.0` or newer.
   - If the behavior pack manifest already has a `script` module, add your code to the file its `entry` names, or to a new file you import from that entry. If the project builds that entry from TypeScript, edit the source instead. Don't add a second script module, and don't register a component name that's already registered; add your callback to the existing registration or pick a new name.
   - Keep the existing `@minecraft/server` version if it's `2.0.0` or newer and has every API you call. If it lacks an API you need, raise it only as far as add-script's step 2 allows for the pack's `min_engine_version`. If that isn't enough, use a trigger the allowed version supports, or leave the version and ask before raising it and the floor. If it's a 1.x version, follow the 1.x rule above. If it's a `-beta` version, keep it and use a trigger it supports, or ask before you change it; either change can break the scripts already there.
   - If the pack has a script module but no `@minecraft/server` dependency, add a stable 2.x version only if it has your trigger's APIs and runs at the pack's floor. Otherwise leave the dependency out and ask before adding one that needs a newer game.
   - If there's no script module, add one and a `@minecraft/server` dependency with add-script's first-module rule (step 2): the newest stable 2.x version the floor runs that has every API you call (never a 1.x or `-beta` version for a new module). If no such version does, and the user hasn't asked to keep older games working, use the lowest 2.x version that has them (`2.0.0` for these custom-component triggers and most world events, `2.8.0` for `blockContainerOpened`), leave the floor, and ask. If the pack already declares `@minecraft/server`, reuse it only if it meets that rule.
   - Keep the manifest's other modules, dependencies, and fields as they are.
4. **Register the component at startup** and spawn a bounded number of particles:

   ```js
   import { system } from "@minecraft/server";

   system.beforeEvents.startup.subscribe((event) => {
     event.blockComponentRegistry.registerCustomComponent("demo:spark_emitter", {
       onTick: ({ block }) => {
         if (Math.random() > 0.35) return;
         const { x, y, z } = block.location;
         block.dimension.spawnParticle("demo:spark_burst", { x: x + 0.5, y: y + 1.05, z: z + 0.5 });
       },
     });
   });
   ```

`references/triggering.md` has the item, interaction, world-event, entity, and command versions. World events use the same script module and floor rules as step 3.

### Mobs (client entity)

A mob's effect needs three connections in the resource pack: the client entity maps a short name to the particle identifier in `particle_effects`, an animation or animation controller names that short name, and the client entity runs that animation or controller. The `particle_effects` map alone shows nothing. Use a controller state for "while moving" or "always" effects and a timeline keyframe for one-off moments; `references/triggering.md` shows both.

To emit from a point on the model rather than the mob's feet, add a named locator to a bone in the geometry, such as `"locators": { "wing_tip": [6, 14, 0] }`, and use that name as the effect's `locator`. Generated models have no locators, so leave `locator` out unless you add one.

### Commands

`/particle demo:spark_burst ~ ~1 ~` needs no script. In a function file (`behavior_packs/<pack>/functions/<name>.mcfunction`), write the command without the leading `/`.

## 5. Check and report

1. If you added or changed a script, typecheck it against the manifest's `@minecraft/server` version (add-script's `references/typecheck.md`).
2. Validate with a fresh run, using the debug-addon skill's summary script or the command in `references/validation.md`. Fix the technical errors your change caused. In an existing add-on, report errors that were already there rather than fixing unrelated content, unless one stops the effect from working; then explain it and ask.

   A warning that `textures/particle/particles` is "not found in this pack" is expected: the game provides that atlas, and the debug-addon summary script lists it with the vanilla references. Leave it and tell the user why. Another vanilla `textures/particle/...` path gets the same warning; it's fine only if the target game version ships that texture (check `bedrock-samples` for that version). Never copy a vanilla particle texture into the pack; that replaces it for every particle in the game. The same warning for a texture under your own path means the PNG is missing.

3. Re-read the wiring, because validation passes without it: the trigger names the exact particle identifier, each block or item you gave a 2.x custom component is at `format_version` `1.21.90` or newer, both manifests keep the `min_engine_version` you noted (unless the user approved raising the behavior pack's), each emitter's lifetime matches its trigger, and any custom texture file exists. `references/validation.md` lists more.
4. In the game (with cheats on), `/particle <identifier> ~ ~1 ~` quickly shows a particle that ends on its own. Test a particle meant for a controller state through its mob instead, and check that it stops when the state ends. Then try the real trigger: place or click the block, use the item, or spawn the mob and make it move.

Tell the user which particle identifiers you added or reused, where each file is, what triggers each one, how to see it in the game, any defaults you chose, and whether anything was tested in the game. If an existing behavior pack's `min_engine_version` is older than the effect needs, ask whether to raise it, as add-script describes.

## If the MCP tools aren't available

This skill can be done by editing files directly. If Creator Tools MCP tools are available and the requested block, item, or mob doesn't exist yet, make it with its create skill first (step 1); otherwise edit the owning packs directly. Never accept the Minecraft EULA for the user.
