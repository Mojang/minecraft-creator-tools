# Turning mob requests into a definition

Start with traits and behavior presets; they bundle the right native components and priorities. Reach for native `components` only for what they don't cover. The `createMinecraftContent` input schema is the source of truth for field names.

## Attitude and combat

| Request                   | Traits                       | Behavior presets           | Notes                                                 |
| ------------------------- | ---------------------------- | -------------------------- | ----------------------------------------------------- |
| Attacks players on sight  | `hostile`, `melee_attacker`  | `target_players`           | Add `"monster"` to `families` so iron golems fight it |
| Shoots from range         | `hostile`, `ranged_attacker` | `ranged_attack`            |                                                       |
| Explodes like a creeper   | `hostile`, `exploder`        |                            |                                                       |
| Fights back only when hit | `neutral`                    | `retaliate`                |                                                       |
| Harmless, runs when hurt  | `passive`                    | `wander`, `flee_when_hurt` |                                                       |
| Boss fight                | `boss`                       |                            | Raise `health` and `attackDamage`                     |

## Movement and body

| Request                    | Traits / fields                                       | Behavior presets |
| -------------------------- | ----------------------------------------------------- | ---------------- |
| Walks around               | `wanders` or preset                                   | `wander`         |
| Flies                      | `flying`                                              | `fly_around`     |
| Swims / lives in water     | `aquatic` (or `aquatic_only` if it can't leave water) | `swim`           |
| Climbs walls               | `arthropod`                                           | `climb`          |
| Small / large              | `scale` (0.5 = half size)                             |                  |
| Hides or burns in daylight | `undead`, `flees_daylight`                            | `hide_from_sun`  |
| Teleports                  | `teleporter`                                          |                  |

## Relationships with players

Use the trait, then adjust the native component it generates. The definition also accepts `tameable`, `rideable`, and `breedable` configuration objects, but Creator Tools (as of 0.18) ignores them and always uses the defaults below.

| Request              | Trait       | Behavior presets              | Then check in the generated entity                                                                                                                                                                                                |
| -------------------- | ----------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tameable pet         | `tameable`  | `follow_owner`, `sit_command` | `minecraft:tameable`: set `tame_items` (defaults to bone) and `probability`. The `tamed` component group adds following, sitting, and protecting the owner.                                                                       |
| Rideable             | `rideable`  |                               | Riding needs a saddle by default: `minecraft:rideable` and `minecraft:input_ground_controlled` sit in a `saddled` group. To ride without a saddle, move both into `components`. Set `seats[].position` to fit the model's height. |
| Breeds               | `breedable` | `follow_parent`, `tempt`      | `minecraft:breedable`: set `breed_items` (defaults to wheat), and set `breeds_with.mate_type` and `baby_type` to the mob's own identifier (the generator writes `self`, which isn't a documented value).                          |
| Can be put on a lead | `leasable`  |                               |                                                                                                                                                                                                                                   |
| Trades               | `trader`    |                               |                                                                                                                                                                                                                                   |
| Avoids players       |             | `avoid_players`               |                                                                                                                                                                                                                                   |

## Native components for common requests traits don't cover

Add these under `components` (or edit them into the generated entity file). A lower `priority` number wins when behaviors compete.

**Hunts a specific mob family** (rabbits here):

```json
"minecraft:behavior.nearest_attackable_target": {
  "priority": 2,
  "must_see": true,
  "entity_types": [
    { "filters": { "test": "is_family", "subject": "other", "value": "rabbit" }, "max_dist": 16 }
  ]
}
```

If the mob also has the `hostile` trait, merge this filter into the `hostile_angry` component group's `entity_types` rather than adding a second copy; the group's version replaces the base component while it's active.

**Scared of a mob family** (wolves here):

```json
"minecraft:behavior.avoid_mob_type": {
  "priority": 1,
  "entity_types": [
    { "filters": { "test": "is_family", "subject": "other", "value": "wolf" }, "max_dist": 10, "walk_speed_multiplier": 1.2, "sprint_speed_multiplier": 1.5 }
  ]
}
```

**Protects its owner** (tamed mobs, like wolves):

```json
"minecraft:behavior.owner_hurt_by_target": { "priority": 1 },
"minecraft:behavior.owner_hurt_target": { "priority": 2 }
```

**Burns in sunlight:** `"minecraft:burns_in_daylight": {}`.

## Spawning

`spawning` on the entity creates `spawn_rules/<id>.json`:

- `biomes` are biome tags such as `forest`, `plains`, `swamp`, `desert`, `taiga`, `ocean`, `jungle`, `mesa`.
- Night or darkness only: `"lightLevel": { "max": 7 }`. (`timeOfDay` isn't applied yet.)
- `weight` controls how common it is relative to other mobs; `groupSize` controls how many spawn together.
- After generating, set `population_control` to `monster` for hostile mobs or `water_animal` for aquatic ones.

Leave `spawning` out for mobs that should only appear via `/summon` or a spawn egg.

## Making it move

Mobs made by `createMinecraftContent` have no animations, so in game they slide around frozen. Add a walk cycle and a small idle motion after the model is final: animations refer to bones by name, and a redesign with design-model can rename them.

### 1. List the bones

Open `resource_packs/<pack>/models/entity/<id>.geo.json` and note each `bones[].name`, and which ones are legs, arms, wings, the head, or extras such as ears or horns. Animate only bones that exist; a misspelled bone name does nothing.

### 2. Write the animations

Create `resource_packs/<pack>/animations/<id>.animation.json`, using the real bone names. For a four-legged mob:

```json
{
  "format_version": "1.10.0",
  "animations": {
    "animation.<namespace>.<id>.walk": {
      "loop": true,
      "anim_time_update": "query.modified_distance_moved",
      "bones": {
        "<front left leg>": { "rotation": ["math.cos(query.anim_time * 38.17) * 40", 0, 0] },
        "<front right leg>": { "rotation": ["math.cos(query.anim_time * 38.17) * -40", 0, 0] },
        "<back left leg>": { "rotation": ["math.cos(query.anim_time * 38.17) * -40", 0, 0] },
        "<back right leg>": { "rotation": ["math.cos(query.anim_time * 38.17) * 40", 0, 0] }
      }
    },
    "animation.<namespace>.<id>.idle": {
      "loop": true,
      "bones": {
        "<head>": { "rotation": ["math.sin(query.life_time * 90) * 3", 0, 0] }
      }
    }
  }
}
```

- `anim_time_update` advances the walk with the distance moved, so the legs keep pace at any speed. Vanilla mobs use the same `38.17` factor.
- Diagonal legs swing together (same sign). With two legs, give them opposite signs, and swing each arm opposite to the leg on its side.
- About 40 degrees suits short legs; use less for long ones.
- For the idle, move something small and slow, such as a head nod or an ear sway of a few degrees, driven by `query.life_time`.
- Flying or swimming mobs move wings or fins instead of legs: give those bones a `math.sin(query.life_time * ...)` rotation, and play that animation always, or only off the ground with `{ "<name>": "!query.is_on_ground" }`.

### 3. Play them from the client entity

In `resource_packs/<pack>/entity/<id>.entity.json`, add to `description` (keep any `animations` or `scripts` already there):

```json
"animations": {
  "walk": "animation.<namespace>.<id>.walk",
  "idle": "animation.<namespace>.<id>.idle",
  "look_at_target": "animation.common.look_at_target"
},
"scripts": {
  "animate": ["idle", { "walk": "query.modified_move_speed" }, "look_at_target"]
}
```

- `{ "walk": "query.modified_move_speed" }` blends the walk in as the mob speeds up and out as it stops.
- `animation.common.look_at_target` is a vanilla animation that turns a bone named `head` toward what the mob looks at. Leave it out if there's no bone with that exact name.
- Every name in `animate` must be a key in `animations`, and every animation ID must exist in an animation file; a name that points at nothing is an error.

### 4. Check it

Validate with the debug-addon skill, then tell the user which animations the mob has and that they'll see them when they summon it in game.
