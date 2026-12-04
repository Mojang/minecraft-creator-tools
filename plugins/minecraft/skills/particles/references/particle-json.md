# Particle JSON reference

Particle files live in `resource_packs/<pack>/particles/` and declare their identifier inside the file. Custom identifiers use the add-on's namespace, not `minecraft`.

## Required shape

```json
{
  "format_version": "1.10.0",
  "particle_effect": {
    "description": {
      "identifier": "demo:dust_puff",
      "basic_render_parameters": {
        "material": "particles_blend",
        "texture": "textures/particle/particles"
      }
    },
    "components": {}
  }
}
```

Most vanilla particles use format version `1.26.10` or newer, but `1.10.0` covers the components here and validates across 1.21.x through 1.26.

## Textures

- **Vanilla atlas:** `"texture": "textures/particle/particles"` (128×128, 8×8 cells). Give the billboard a `uv` object with `texture_width: 128`, `texture_height: 128`, `uv`, and `uv_size: [8, 8]`. White or grey cells tint well: `[16, 48]` is a small sparkle, `[0, 32]` a music note, and the eight smoke puffs run from `[0, 0]` to `[56, 0]`. Colored cells such as `[0, 40]` (heart) and `[16, 40]` (green star) keep their own colors.
- **Your own texture:** put a PNG under `resource_packs/<pack>/textures/particle/` and reference it without `.png`. If validation says the texture is missing, the path is wrong or the PNG wasn't written.
- Some vanilla particles use their own textures, such as `textures/particle/campfire_smoke`. Use those only when you know the texture exists in the target version.

## Emitter lifetime and rate

Pick the lifetime from what starts the emitter. Every script call, command, block tick, and animation keyframe starts a new emitter, so it must end by itself.

A burst, for any trigger:

```json
"minecraft:emitter_lifetime_once": {},
"minecraft:emitter_rate_instant": { "num_particles": 6 }
```

A short stream from a script, command, block tick, or keyframe (here, half a second):

```json
"minecraft:emitter_lifetime_once": { "active_time": 0.5 },
"minecraft:emitter_rate_steady": { "spawn_rate": 20, "max_particles": 15 }
```

A continuous stream, **only** for an animation controller state, which stops the emitter when the state ends:

```json
"minecraft:emitter_lifetime_expression": {},
"minecraft:emitter_rate_steady": { "spawn_rate": 6, "max_particles": 30 }
```

An expression lifetime with no `expiration_expression` never ends, and neither does `minecraft:emitter_lifetime_looping`. Started from a script, command, block tick, or keyframe, each trigger leaves another emitter running. If you need an expression lifetime elsewhere, give it an end, such as `"expiration_expression": "variable.emitter_age > 2"`.

If you use `minecraft:emitter_lifetime_looping` in a controller state, set its `active_time` (and `sleep_time` for pauses), such as `{ "active_time": 1, "sleep_time": 0.5 }`; both default to 0.

Don't use `minecraft:emitter_rate_manual` in your own particles. The game decides when a manual emitter emits, which is how vanilla drives effects such as flames, hearts, and smoke; started by a script or `/particle`, it gives a single particle, not the burst or stream you designed.

## Shapes

```json
"minecraft:emitter_shape_point": { "direction": [0, 1, 0] }
```

```json
"minecraft:emitter_shape_sphere": { "radius": 0.2, "direction": [0, 1, 0] }
```

```json
"minecraft:emitter_shape_box": { "offset": [0, 0.1, 0], "half_dimensions": [0.4, 0.05, 0.4], "direction": [0, 1, 0] }
```

## Motion and gravity

```json
"minecraft:particle_initial_speed": "Math.random(0.3, 1.0)",
"minecraft:particle_motion_dynamic": {
  "linear_acceleration": [0, -0.8, 0],
  "linear_drag_coefficient": 0.2
}
```

Every particle also needs a lifetime, such as `"minecraft:particle_lifetime_expression": { "max_lifetime": 1.5 }`.

## Appearance

Billboard that always faces the camera:

```json
"minecraft:particle_appearance_billboard": {
  "size": [0.12, 0.12],
  "facing_camera_mode": "lookat_xyz",
  "uv": { "texture_width": 128, "texture_height": 128, "uv": [16, 48], "uv_size": [8, 8] }
}
```

Tint and fade over lifetime:

```json
"minecraft:particle_appearance_tinting": {
  "color": {
    "gradient": {
      "0.0": [0.5, 0.8, 1.0, 1.0],
      "1.0": [0.1, 0.2, 0.5, 0.0]
    },
    "interpolant": "variable.particle_age / variable.particle_lifetime"
  }
}
```

World lighting, for smoke, dust, mist, drips, and anything else that shouldn't glow in the dark (leave it out for sparks and magic):

```json
"minecraft:particle_appearance_lighting": {}
```

Particles that move with the emitter, such as an aura around a walking mob, rather than staying where they spawned:

```json
"minecraft:emitter_local_space": { "position": true, "rotation": false }
```

Flipbook animation through the smoke puffs, as vanilla `basic_smoke` does:

```json
"uv": {
  "texture_width": 128,
  "texture_height": 128,
  "uv": [0, 0],
  "uv_size": [8, 8],
  "flipbook": {
    "base_UV": [56, 0],
    "size_UV": [8, 8],
    "step_UV": [-8, 0],
    "frames_per_second": 8,
    "max_frame": 8,
    "stretch_to_lifetime": true
  }
}
```

## Molang variables

Particle expressions can use `variable.emitter_age`, `variable.emitter_lifetime`, `variable.emitter_random_1` through `_4`, `variable.particle_age`, `variable.particle_lifetime`, and `variable.particle_random_1` through `_4`. A script can pass its own values with a `MolangVariableMap`; the particle then reads them under the name the script used. For example, `setColorRGBA("variable.tint", ...)` gives `variable.tint.r`, `.g`, `.b`, and `.a`, and `setFloat("variable.size", 0.2)` gives `variable.size`.
