# Triggering particles

A particle file is inert until something starts an emitter. Every trigger below except an animation controller state starts a new emitter each time it fires, so custom particles started that way use `minecraft:emitter_lifetime_once` (see `particle-json.md`). Only a controller state stops its emitters when it ends, so only it can use an emitter that runs until stopped.

All snippets are additions: merge them into the existing files rather than replacing objects or arrays.

## Blocks and items: before you add a custom component

First check what the pack can run, as the start of the main guide's step 4 describes: the script module and its `@minecraft/server` version, a 1.x module, and older games the user must keep supporting. If your trigger can't run with a version the main guide's item 3 lets you use now, change nothing on the host or in the scripts until the user answers.

1. Set the block or item file's `format_version` to `1.21.90` (leave a newer value as it is). Custom components don't run in older files, and validation doesn't warn. If the file has a `minecraft:custom_components` array, in `components` or in a permutation's `components`, turn each name into its own key in that same object, keep any existing key's value, and delete the array. If the pack's script module is 1.x, follow the main guide's 1.x rule in step 4 instead of steps 1, 2, and 4 here. Never raise the behavior pack's `min_engine_version` yourself: follow step 4 of the main guide to ask the user, and for the matching Script API version.
2. Add the component key, such as `"demo:spark_emitter": {}`, under the file's `components`.
3. Follow the main guide's "Find or add the script module" rules in step 4: extend the existing module's entry if there is one, don't register a name twice, and ask before upgrading a `@minecraft/server` version older than `2.0.0`. Otherwise add a script module and a `@minecraft/server` dependency (`2.0.0` or newer) as add-script describes.
4. Register the component in a `system.beforeEvents.startup` subscription, as below.

## Blocks

Now and then: add `minecraft:tick` next to the component and use `onTick`, as in the main guide; `onTick` without `minecraft:tick` is a content error. Use `onRandomTick` only when the effect should follow random block ticks, which are rare (crops grow on them); it needs no extra component. Don't add `minecraft:random_ticking`, which is deprecated.

On interaction: use the callback that matches the request, with no timer. `onPlayerInteract` (clicked), `onStepOn` (stepped on; needs a collision box players can stand on), `onPlace`, and `onPlayerBreak`:

```js
import { system, MolangVariableMap } from "@minecraft/server";

system.beforeEvents.startup.subscribe((event) => {
  event.blockComponentRegistry.registerCustomComponent("demo:gong_notes", {
    onPlayerInteract: ({ block }) => {
      const { x, y, z } = block.location;
      const molang = new MolangVariableMap();
      molang.setColorRGB("variable.note_color", { red: 0.9, green: 0.8, blue: 0.2 });
      for (let i = 0; i < 3; i++) {
        block.dimension.spawnParticle(
          "minecraft:note_particle",
          { x: x + 0.3 + i * 0.2, y: y + 1.2, z: z + 0.5 },
          molang
        );
      }
    },
  });
});
```

`minecraft:note_particle` takes its color from `variable.note_color`; without it the notes are black.

## Items

Common callbacks: `onUse`, `onConsume`, `onHitEntity`, and `onMineBlock`. Keep the number of spawns small and fixed. If the item should also damage, teleport, apply effects, or have a cooldown, do that part with add-script.

```js
import { system } from "@minecraft/server";

system.beforeEvents.startup.subscribe((event) => {
  event.itemComponentRegistry.registerCustomComponent("demo:use_sparks", {
    onUse: ({ source }) => {
      const head = source.getHeadLocation();
      const view = source.getViewDirection();
      for (let step = 1; step <= 4; step++) {
        source.dimension.spawnParticle("demo:spark_burst", {
          x: head.x + view.x * step * 0.75,
          y: head.y + view.y * step * 0.75,
          z: head.z + view.z * step * 0.75,
        });
      }
    },
  });

  event.itemComponentRegistry.registerCustomComponent("demo:hit_burst", {
    onHitEntity: ({ hitEntity }) => {
      const { x, y, z } = hitEntity.location;
      hitEntity.dimension.spawnParticle("minecraft:critical_hit_emitter", { x, y: y + 1, z });
    },
  });
});
```

## World events

For a vanilla block or a game event, subscribe to an after-event and check for what you care about first, so the handler doesn't react to everything. World events need a script module too, set up by the same rules. Pick the event that matches the request:

- A container opening: `world.afterEvents.blockContainerOpened`, available from `@minecraft/server` `2.8.0`.
- A player tapping or clicking a block: `world.afterEvents.playerInteractWithBlock`. It repeats while the button is held, so check `isFirstEvent` for one effect per press. On a version older than `2.8.0`, it's also the closest match for opening a chest; tell the user it fires on every tap, not only when the chest opens.
- A player joining: `world.afterEvents.playerSpawn` with `initialSpawn`.

```js
import { world, MolangVariableMap } from "@minecraft/server";

world.afterEvents.blockContainerOpened.subscribe(({ block }) => {
  if (block.typeId !== "minecraft:chest") return;
  const { x, y, z } = block.location;
  block.dimension.spawnParticle("demo:confetti", { x: x + 0.5, y: y + 1, z: z + 0.5 });
});

world.afterEvents.playerInteractWithBlock.subscribe(({ block, isFirstEvent }) => {
  if (!isFirstEvent || block.typeId !== "minecraft:bell") return;
  const { x, y, z } = block.location;
  const molang = new MolangVariableMap();
  molang.setColorRGB("variable.note_color", { red: 0.3, green: 0.9, blue: 0.4 });
  block.dimension.spawnParticle("minecraft:note_particle", { x: x + 0.5, y: y + 1.2, z: z + 0.5 }, molang);
});

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn) return;
  const { x, y, z } = player.location;
  for (let i = 0; i < 12; i++) {
    const angle = (i / 12) * Math.PI * 2;
    player.dimension.spawnParticle("minecraft:villager_happy", {
      x: x + Math.cos(angle),
      y: y + 1,
      z: z + Math.sin(angle),
    });
  }
});
```

Before-events (`world.beforeEvents.*`) and custom component callbacks that run before something happens, such as `beforeOnPlayerPlace`, run in restricted-execution mode, where `spawnParticle` throws. Use the after-event when there is one; otherwise wrap the spawn in `system.run(() => { ... })`, and do the same anywhere `spawnParticle` throws a restricted-execution error. Other custom component callbacks, such as `onTick`, `onUse`, and `onPlayerInteract`, aren't restricted.

## Entities

Resource-pack entity effects need three connections:

1. The client entity's `description.particle_effects` maps a short name to a particle identifier.
2. An animation or animation controller names that short name in its `particle_effects`.
3. The client entity runs that animation or controller: map it in `description.animations` and list it in `description.scripts.animate`.

While the mob moves, with a controller state. The emitter stops when the state ends, so this particle can use `minecraft:emitter_lifetime_expression` with `minecraft:emitter_rate_steady`. Add these entries to the client entity's existing `description` objects, keeping every animation and `animate` entry already there. Pick short names (`trail`, `trail_controller`) that the mob doesn't already use:

```json
"particle_effects": { "trail": "demo:green_sparkle" },
"animations": { "trail_controller": "controller.animation.demo.trail" },
"scripts": { "animate": ["trail_controller"] }
```

In `resource_packs/<pack>/animation_controllers/<mob>.animation_controllers.json`:

```json
{
  "format_version": "1.10.0",
  "animation_controllers": {
    "controller.animation.demo.trail": {
      "initial_state": "default",
      "states": {
        "default": { "transitions": [{ "moving": "query.is_moving" }] },
        "moving": {
          "particle_effects": [{ "effect": "trail" }],
          "transitions": [{ "default": "!query.is_moving" }]
        }
      }
    }
  }
}
```

For "always", put the effect in the controller's only state with no transitions. To keep an effect such as orbiting orbs attached to a moving mob, add `"minecraft:emitter_local_space": { "position": true, "rotation": false }` to the particle; otherwise its particles stay where they spawned and trail behind.

For a burst at a moment in an animation, such as a footstep, use a timeline keyframe in the animation file; each loop of the animation starts a new emitter, so that particle uses `minecraft:emitter_lifetime_once`:

```json
"animation.demo.step_particles": {
  "loop": true,
  "animation_length": 0.5,
  "particle_effects": { "0.0": [{ "effect": "step_dust" }] }
}
```

To play it only while walking, don't list the animation in `scripts.animate` on its own, where it runs all the time. Map it in the client entity's `animations` under a new short name (`"step_particles": "animation.demo.step_particles"`) and play it from the controller's `moving` state: `"moving": { "animations": ["step_particles"], ... }`. Don't reuse a short name such as `walk` that the mob already maps, or you replace its existing animation.

A `locator` field places the effect on a named point that a geometry bone defines in its `locators` map, such as `"locators": { "wing_tip": [6, 14, 0] }`. Without one, the effect appears at the entity's origin. Generated models have no locators.

## Commands and functions

```mcfunction
particle demo:spark_burst ~ ~1 ~
```

In chat (with cheats on), add the leading `/`. In a function file, `behavior_packs/<pack>/functions/<name>.mcfunction`, leave it out: Bedrock rejects function lines that start with `/`. The player runs it with `/function <name>`, and `~` positions are relative to the player. Each line runs once, so a ring is several lines at different offsets.

## Passing values from a script

Inside a callback that has a `block`:

```js
const molang = new MolangVariableMap(); // import { MolangVariableMap } from "@minecraft/server"
molang.setColorRGBA("variable.tint", { red: 0.4, green: 0.8, blue: 1.0, alpha: 1.0 });
const { x, y, z } = block.location;
block.dimension.spawnParticle("demo:colored_mote", { x: x + 0.5, y: y + 1, z: z + 0.5 }, molang);
```

The particle then reads `variable.tint.r`, `.g`, `.b`, and `.a`, for example in `minecraft:particle_appearance_tinting`.
