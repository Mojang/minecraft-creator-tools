# Script API patterns

These examples target `@minecraft/server` 2.11.0, and run on 2.0.0 and later. Every block or item that lists one of these custom components needs `format_version` `1.21.90` or newer (see SKILL.md step 3).

## Beacon block with a periodic area effect

Block JSON, with the radius as a component parameter:

```json
"components": {
  "demo:haste_beacon": { "radius": 6 },
  "minecraft:tick": { "interval_range": [20, 20], "looping": true }
}
```

Script:

```js
import { system } from "@minecraft/server";

system.beforeEvents.startup.subscribe((event) => {
  event.blockComponentRegistry.registerCustomComponent("demo:haste_beacon", {
    onTick: ({ block }, { params }) => {
      const { radius = 6 } = /** @type {{ radius?: number }} */ (params ?? {});
      for (const player of block.dimension.getPlayers({ location: block.center(), maxDistance: radius })) {
        player.addEffect("haste", 40, { amplifier: 0 });
      }
    }
  });
});
```

## Toggle block state

Define a boolean state and at least two permutations. In script, keep the value boolean:

```js
const next = block.permutation.withState("demo:is_on", !(block.permutation.getState("demo:is_on") === true));
block.setPermutation(next);
```

## Item use effect

```js
system.beforeEvents.startup.subscribe((event) => {
  event.itemComponentRegistry.registerCustomComponent("demo:blink", {
    onUse: ({ source }) => {
      source.addEffect("speed", 100, { amplifier: 1 });
    }
  });
});
```

## Mine-block component

`onMineBlock` fires for the item that mined the block. Check what was mined before doing anything, keep area work bounded, and defer destructive world changes with `system.run` so they happen after the mining event finishes. This axe fells connected logs:

```js
system.beforeEvents.startup.subscribe((event) => {
  event.itemComponentRegistry.registerCustomComponent("demo:tree_feller", {
    onMineBlock: ({ minedBlockPermutation, block }) => {
      const targetType = minedBlockPermutation.type.id;
      if (!targetType.endsWith("_log")) return;
      system.run(() => breakConnected(block.dimension, block.location, targetType, 64));
    }
  });
});

const NEIGHBORS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

// Breaks connected blocks of one type around `origin`, dropping their items: `limit` blocks in
// all, counting the one already mined at `origin`.
function breakConnected(dimension, origin, typeId, limit) {
  const seen = new Set([`${origin.x},${origin.y},${origin.z}`]);
  const queue = [origin];
  let broken = 1;
  while (queue.length > 0 && broken < limit) {
    const at = queue.shift();
    for (const [dx, dy, dz] of NEIGHBORS) {
      const next = { x: at.x + dx, y: at.y + dy, z: at.z + dz };
      const key = `${next.x},${next.y},${next.z}`;
      if (seen.has(key) || broken >= limit) continue;
      seen.add(key);
      if (dimension.getBlock(next)?.typeId !== typeId) continue;
      dimension.runCommand(`setblock ${next.x} ${next.y} ${next.z} air destroy`);
      broken++;
      queue.push(next);
    }
  }
}
```
