# Custom block shapes

Custom block shapes are for objects that need a silhouette of their own, such as furniture or decorations. Use a plain full cube when the object can read as a cube; it keeps vanilla face culling and is simpler.

## Geometry file

Put block models in the resource pack, usually:

```text
resource_packs/<pack>/models/blocks/<id>.geo.json
```

Use format `1.12.0` or newer and a namespaced identifier:

```json
{
  "format_version": "1.12.0",
  "minecraft:geometry": [
    {
      "description": {
        "identifier": "geometry.demo.gravestone",
        "texture_width": 16,
        "texture_height": 16,
        "visible_bounds_width": 2,
        "visible_bounds_height": 2,
        "visible_bounds_offset": [0, 0.5, 0]
      },
      "bones": [
        {
          "name": "stone",
          "pivot": [0, 0, 0],
          "cubes": [
            {
              "origin": [-6, 0, -4], "size": [12, 2, 8],
              "uv": {
                "north": { "uv": [0, 0], "uv_size": [12, 2] }, "south": { "uv": [0, 0], "uv_size": [12, 2] },
                "east": { "uv": [0, 0], "uv_size": [8, 2] }, "west": { "uv": [0, 0], "uv_size": [8, 2] },
                "up": { "uv": [0, 0], "uv_size": [12, 8] }, "down": { "uv": [0, 0], "uv_size": [12, 8] }
              }
            },
            {
              "origin": [-5, 2, -1], "size": [10, 12, 3],
              "uv": {
                "north": { "uv": [0, 0], "uv_size": [10, 12] }, "south": { "uv": [0, 0], "uv_size": [10, 12] },
                "east": { "uv": [0, 0], "uv_size": [3, 12] }, "west": { "uv": [0, 0], "uv_size": [3, 12] },
                "up": { "uv": [0, 0], "uv_size": [10, 3] }, "down": { "uv": [0, 0], "uv_size": [10, 3] }
              }
            }
          ]
        }
      ]
    }
  ]
}
```

Keep cubes inside one block when you can: x and z from `-8` to `8`, y from `0` to `16`. A full cube is `origin [-8, 0, -8]`, `size [16, 16, 16]`. Do not mix this centered Bedrock geometry space with `0..16` x/z authoring space.

That's a recommendation, not an engine limit. The game accepts geometry up to 30 pixels along each axis, within 30 pixels of the origin (the bottom center of the block), as long as part of it is inside the block on every axis. Parts outside the block overlap the neighboring space, and they aren't solid or selectable: the collision box can be at most 16 × 24 × 16 pixels and the selection box at most one block. For trim, handles, knobs, or hinges that should stay within the block, inset the body (for example to `-7..7`) to leave room for them.

Before finishing, check the model file. This lists cubes outside the block, flags rotated bones and cubes for you to check by eye, and exits with 1 if the shape breaks the game's limits:

```bash
node -e '
const fs = require(`fs`);
const base = [[-8, 8], [0, 16], [-8, 8]];
const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
let fail = false;
for (const geo of JSON.parse(fs.readFileSync(process.argv[1], `utf8`))[`minecraft:geometry`] ?? [])
  for (const bone of geo.bones ?? [])
    for (const cube of bone.cubes ?? []) {
      const grow = cube.inflate ?? 0;
      const a = cube.origin.map((v) => v - grow), b = cube.origin.map((v, i) => v + cube.size[i] + grow);
      a.forEach((v, i) => (lo[i] = Math.min(lo[i], v)));
      b.forEach((v, i) => (hi[i] = Math.max(hi[i], v)));
      if (bone.rotation || cube.rotation) console.log(`${bone.name}: rotated, so check it by eye`);
      else if (a.some((v, i) => v < base[i][0]) || b.some((v, i) => v > base[i][1]))
        console.log(`${bone.name}: cube at ${cube.origin} reaches outside the block (fine if intended)`);
    }
[`x`, `y`, `z`].forEach((axis, i) => {
  const problems = [];
  if (hi[i] - lo[i] > 30) problems.push(`is ${hi[i] - lo[i]} pixels long; the limit is 30`);
  if (lo[i] < -30 || hi[i] > 30) problems.push(`reaches ${lo[i]}..${hi[i]}; it must stay within 30 of the origin`);
  if (hi[i] <= base[i][0] || lo[i] >= base[i][1]) problems.push(`has nothing inside the block`);
  for (const p of problems) console.log(`ERROR: along ${axis}, the shape ${p}`);
  fail ||= problems.length > 0;
});
process.exit(fail ? 1 : 0);
' "resource_packs/<pack>/models/blocks/<id>.geo.json"
```

Run it from the project folder with the model you wrote. It reads the cubes' `origin`, `size`, and `inflate`; it can't place rotated parts exactly.

With a 16×16 block texture, give each face its own `uv` and `uv_size` inside `0..16`, as above, so every face shows part of the texture like a vanilla slab does. Box UV (`"uv": [0, 0]` on a cube) needs a texture of 2 × (width + depth) by depth + height for each cube, which a 16×16 texture only fits for tiny cubes.

## Block JSON wiring

In the behavior pack block file:

```json
"components": {
  "minecraft:geometry": "geometry.demo.gravestone",
  "minecraft:material_instances": {
    "*": { "texture": "demo_gravestone", "render_method": "opaque" }
  },
  "minecraft:light_dampening": 0,
  "minecraft:collision_box": { "origin": [-6, 0, -4], "size": [12, 14, 8] },
  "minecraft:selection_box": { "origin": [-6, 0, -4], "size": [12, 14, 8] }
}
```

Any shape that isn't a full cube needs `"minecraft:light_dampening": 0`. Without it, the block blocks light like a solid cube (the default is 15) and casts a full-block shadow on the ground beside it.

In `resource_packs/<pack>/textures/terrain_texture.json`, define the same namespaced texture key:

```json
"texture_data": {
  "demo_gravestone": { "textures": "textures/blocks/gravestone" }
}
```

Opaque custom blocks should use fully opaque pixels. Use `render_method: "blend"` or `"alpha_test"` only for glass, plants, paper, holes, or edges that intentionally need transparency.

## Facing the player

If the block has a front, add the placement trait to `description` and rotate the geometry with permutations:

```json
"traits": {
  "minecraft:placement_direction": {
    "enabled_states": ["minecraft:cardinal_direction"],
    "y_rotation_offset": 180
  }
}
```

Then add four permutations using `minecraft:transformation` rotations. See `placement-and-worldgen.md` for the full snippet. Give the front face a distinct texture or shape so rotation is visible.

## Interactive shapes

Use add-script for any interactive behavior. This skill should still create the block, geometry, boxes, texture keys, and states that the script will use.
