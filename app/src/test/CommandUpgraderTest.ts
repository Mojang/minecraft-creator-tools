// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import { upgradeCommand } from "../upgrade/CommandUpgrader";
import { commandChangesBetween, COMMAND_CHANGES_REVIEWED_THROUGH } from "../upgrade/CommandVersionChanges";
import { modernBlockFor, SINGLE_VARIANT_BLOCKS } from "../upgrade/LegacyBlockData";
import { commandDiagnosticGenerator } from "../langcore/mcfunction/CommandDiagnostics";
import { DiagnosticSeverity } from "../langcore/json/JsonDiagnostics";
import { getBedrockKnowledge } from "../knowledge/BedrockKnowledge";

const OLD = "1.14.0";
const TO = COMMAND_CHANGES_REVIEWED_THROUGH;

interface ICase {
  name: string;
  line: string;
  from?: string;
  to?: string;
  kind: "unchanged" | "equivalent" | "manualReview";
  text?: string;
  /** For manualReview: text the reason contains. */
  because?: string;
}

const cases: ICase[] = [
  {
    name: "old execute with an offset, after a slash and a space",
    line: "/ execute @a ~ ~ ~12 say hi",
    kind: "equivalent",
    text: "/ execute as @a at @s positioned ~ ~ ~12 run say hi",
  },
  {
    name: "nested old executes and detect join into one chain, keeping indentation",
    line: "  execute @p ~ ~ ~ execute @s ~ ~ ~ detect ~ ~-1 ~ wool 14 tag @s add red",
    kind: "equivalent",
    text: "  execute as @p at @s if block ~ ~-1 ~ red_wool run tag @s add red",
  },
  {
    name: "a block data value in a command nested in current execute syntax",
    line: "execute as @a at @s run setblock ~ ~ ~ wool 14",
    from: "1.19.50",
    kind: "equivalent",
    text: "execute as @a at @s run setblock ~ ~ ~ red_wool",
  },
  {
    name: "a button names every state its data value set, including not pressed",
    line: "testforblock ~ ~ ~ stone_button 5",
    kind: "equivalent",
    text: 'testforblock ~ ~ ~ stone_button ["facing_direction"=5,"button_pressed_bit"=false]',
  },
  {
    name: "fill with a data value and a replace filter",
    line: "fill 0 0 0 1 1 1 air 0 replace wool 2",
    kind: "equivalent",
    text: "fill 0 0 0 1 1 1 air replace magenta_wool",
  },
  {
    name: "block states written with a colon",
    line: 'setblock ~ ~ ~ stone_button ["facing_direction":3]',
    from: "1.18.0",
    kind: "equivalent",
    text: 'setblock ~ ~ ~ stone_button ["facing_direction"=3]',
  },
  {
    name: "a player named like an old item is left alone",
    line: "give totem diamond 1",
    kind: "unchanged",
  },
  { name: "a pack already at the target", line: "execute @a ~ ~ ~ say hi", from: TO, kind: "unchanged" },
  {
    name: "any variant (-1) isn't expanded",
    line: "execute @a ~ ~ ~ detect ~ ~-1 ~ wool -1 tag @s add on_track",
    kind: "manualReview",
    because: "any variant of wool",
  },
  {
    name: "an unknown data value",
    line: "setblock ~ ~ ~ log 13",
    kind: "manualReview",
    because: 'no confirmed current block for "log"',
  },
  {
    name: "a block test of a split group's id, which current commands read as the whole group",
    line: "execute @a ~ ~ ~ detect ~ ~-1 ~ stone 0 say hi",
    kind: "manualReview",
    because: "split from it",
  },
  {
    name: "a placed block's data value 0 is the block of that id",
    line: "setblock ~ ~ ~ stone 0",
    kind: "equivalent",
    text: "setblock ~ ~ ~ stone",
  },
  {
    name: "current execute syntax in a pack that can't run it yet",
    line: "execute as @a at @s run say hi",
    kind: "manualReview",
    because: "may not load today",
  },
  {
    name: "a target named like an execute subcommand",
    line: "execute as ~ ~ ~ say hi",
    kind: "manualReview",
    because: 'player named "as"',
  },
  {
    name: "a selector volume, which selects by hitbox from 1.19.70, even after a nested argument",
    line: "kill @e[hasitem=[{item=stone}],dx=5]",
    kind: "manualReview",
    because: "Changed in 1.19.70",
  },
  {
    name: "a nested command that starts with a slash",
    line: "execute @e ~ ~ ~ /execute @s ~ ~ ~10 tp @s ~ ~ ~",
    kind: "manualReview",
    because: "starts with /",
  },
  {
    name: "a selector that doesn't parse, which an old pack skips but a current one fails the function on",
    line: "kill @e[tpye=zombie]",
    kind: "manualReview",
    because: "might not parse",
  },
  {
    name: "a selector type Minecraft doesn't list but accepts",
    line: "kill @e[type=item,r=5]",
    kind: "unchanged",
  },
  {
    name: "an entity type the engine lists that a current function rejects, whatever the pack's version",
    line: "kill @e[type=tripod_camera]",
    from: "1.20.0",
    kind: "manualReview",
    because: "might not parse",
  },
  {
    name: "a custom id that no pack in the input defines",
    line: "give @a myns:typo",
    kind: "manualReview",
    because: "isn't defined by a behavior pack",
  },
  {
    name: "a namespaced name where any name works, such as a scoreboard objective",
    line: "scoreboard players add @s safeguard:notify 1",
    kind: "unchanged",
  },
  {
    name: "message text with @ words and a quoted bracket, which current functions load",
    line: 'say @here, @a[name="Room ] A"]',
    kind: "unchanged",
  },
  {
    name: "damage's new cause name, which a pack before 1.20.70 doesn't load",
    line: "damage @e[type=cow] 1 self_destruct",
    from: "1.20.0",
    kind: "manualReview",
    because: "Changed in 1.20.70",
  },
  {
    name: "a time form from 1.26.60, when the target is older and doesn't read it, even inside an old execute",
    line: "execute @a ~ ~ ~ time pause",
    to: "1.26.50",
    kind: "manualReview",
    because: "after 1.26.50",
  },
  {
    name: "a behavior change after the target, which the raise doesn't cross",
    line: "fill 0 0 0 1 1 1 air replace stone",
    from: "1.21.0",
    to: "1.21.60",
    kind: "unchanged",
  },
  {
    name: "a command a later syntax change doesn't touch, for a target before that change",
    line: "locate structure minecraft:village",
    from: "1.21.0",
    to: "1.21.90",
    kind: "unchanged",
  },
  {
    name: "an old time form, for a target before the time change",
    line: "time set day",
    to: "1.26.50",
    kind: "unchanged",
  },
  {
    name: "a time form that loads only from 1.26.60, even with a known time name",
    line: "time set noon next",
    from: "1.26.50",
    kind: "manualReview",
    because: "Changed in 1.26.60",
  },
  {
    name: "a whole number outside 32 bits, which a current function rejects, even inside an old execute",
    line: "execute @a ~ ~ ~ scoreboard players set @s laps 2147483648",
    kind: "manualReview",
    because: "isn't a whole number Minecraft can read",
  },
  {
    name: "a position past the float limit, even where another reading could take it as a name",
    line: `tp @s ~~~${"35" + "0".repeat(37)}`,
    kind: "manualReview",
    because: "outside the range Minecraft reads",
  },
  {
    name: "a number too close to zero for a float, even one that rounds to 0",
    line: `tp @s 0.${"0".repeat(325)}1 0 0`,
    kind: "manualReview",
    because: "outside the range Minecraft reads",
  },
  {
    name: "a word another reading would take as a number, which only rules out that reading",
    line: "summon pig ~ ~ ~ facing @s",
    from: "1.20.0",
    kind: "unchanged",
  },
  {
    name: "a local position another reading would take as rotations",
    line: "summon pig ^1 ^ ^-1",
    from: "1.26.50",
    kind: "unchanged",
  },
  {
    name: "an optional argument left out before one that's given, which Minecraft doesn't read",
    line: 'give @a diamond_pickaxe {"minecraft:can_destroy":{"blocks":["stone"]}}',
    kind: "manualReview",
    because: "doesn't match /give's syntax",
  },
  {
    name: "structure load with every option, which only reads one way once arguments are filled in order",
    line: "structure load house ~ ~ ~ 90_degrees x true false",
    from: "1.20.0",
    kind: "unchanged",
  },
  {
    name: "a data value in a current execute's block test, in a pack before 1.19.70",
    line: "execute if block ~ ~-1 ~ wool 14 run say hi",
    from: "1.19.50",
    kind: "equivalent",
    text: "execute if block ~ ~-1 ~ red_wool run say hi",
  },
  {
    name: "a jigsaw pool, which is a path but not a function",
    line: "place jigsaw minecraft:trail_ruins/buildings minecraft:empty 1 0 -50 100",
    from: "1.21.0",
    kind: "unchanged",
  },
  {
    name: "a position just inside the float limit",
    line: `setblock 0 ${"34" + "0".repeat(37)} 0 stone`,
    kind: "unchanged",
  },
  {
    name: "a long number in message text, which isn't read as a number",
    line: `say build ${"1".repeat(39)}`,
    kind: "unchanged",
  },
  {
    name: "the smallest 32-bit whole number",
    line: "scoreboard players set @s laps -2147483648",
    kind: "unchanged",
  },
  {
    name: "a data value with a plus sign, which never loaded, so it isn't rewritten into a block that works",
    line: "setblock ~ ~ ~ wool +14",
    kind: "manualReview",
    because: "isn't a number Minecraft reads",
  },
  {
    name: "a hasitem slot without a location, which a current function rejects",
    line: "kill @a[hasitem={item=diamond,slot=0}]",
    kind: "manualReview",
    because: "might not parse",
  },
  {
    name: "summon in a pack where it faced the executor's way, which it no longer does",
    line: "summon armor_stand ~ ~ ~",
    from: "1.19.40",
    kind: "manualReview",
    because: "Changed in 1.19.70",
  },
  {
    name: "summon with local and world coordinates mixed, which isn't a position",
    line: "summon pig ^~^",
    from: "1.18.0",
    kind: "manualReview",
    because: "Changed in 1.19.70",
  },
  {
    name: "summon with anything but a position, such as facing without one, which Minecraft rejects",
    line: "summon pig facing @s",
    from: "1.18.0",
    kind: "manualReview",
    because: "Changed in 1.19.70",
  },
  {
    name: "a selector score that isn't a range",
    line: "execute @e[scores={laps=oops}] ~ ~ ~ say hi",
    kind: "manualReview",
    because: "might not parse",
  },
  {
    name: 'block states with an "=" that the pack\'s version doesn\'t read, even next to a ":"',
    line: 'setblock ~ ~ ~ stone_button ["facing_direction":3,"button_pressed_bit"=false]',
    from: "1.18.0",
    kind: "manualReview",
    because: "doesn't read",
  },
  {
    name: "a fill filter of a split group's id, which matched the whole group before 1.21.70",
    line: "fill 0 0 0 1 1 1 air replace stone",
    from: "1.20.0",
    kind: "manualReview",
    because: "Changed in 1.21.70",
  },
  {
    name: "block states that can't be decoded",
    line: 'setblock ~ ~ ~ stone_button ["facing_direction\\q":3]',
    from: "1.18.0",
    kind: "manualReview",
    because: "couldn't be read",
  },
  {
    name: "a command the target doesn't know, even with no listed change in between",
    line: "not_a_command",
    from: "1.26.30",
    kind: "manualReview",
    because: "doesn't know the command",
  },
  {
    name: "a block state the block doesn't have at the target",
    line: 'setblock ~ ~ ~ stone_button ["facing":3]',
    from: "1.18.0",
    kind: "manualReview",
    because: 'no block state "facing"',
  },
];

describe("CommandUpgrader", () => {
  for (const c of cases) {
    it(c.name, () => {
      const to = c.to ?? TO;
      const result = upgradeCommand(c.line, { from: c.from ?? OLD, to });
      assert.strictEqual(result.kind, c.kind, result.reasons.join(" "));
      if (c.text) assert.strictEqual(result.text, c.text);
      if (c.because) assert.include(result.reasons[0], c.because);
      if (result.kind === "equivalent") {
        const errors = commandDiagnosticGenerator
          .analyzeLine(result.text, 1, { minEngineVersion: to })
          .filter((d) => d.severity === DiagnosticSeverity.Error);
        assert.isEmpty(errors, errors.map((e) => e.message).join("; "));
      } else {
        assert.strictEqual(result.text, c.line);
      }
    });
  }

  it("only crosses the changes between the two versions", () => {
    assert.deepEqual(
      commandChangesBetween("1.19.50", "1.20.10").map((c) => c.id),
      ["blockData", "summonRotation", "selectorVolume", "blockStateSyntax"]
    );
  });

  it("maps data values only to blocks that have exactly the states the data value set", () => {
    const vanilla = getBedrockKnowledge().vanilla;
    const expected: [string, number, string][] = [
      ["wool", 14, "red_wool"],
      ["carpet", 0, "white_carpet"],
      ["concrete", 5, "lime_concrete"],
      ["concrete_powder", 15, "black_concrete_powder"],
      ["stained_glass", 8, "light_gray_stained_glass"],
      ["stained_hardened_clay", 8, "light_gray_terracotta"],
      ["planks", 5, "dark_oak_planks"],
      ["stone_button", 13, "stone_button"],
      ["wooden_button", 2, "wooden_button"],
    ];
    for (const [id, data, name] of expected) assert.strictEqual(modernBlockFor(id, data)?.name, name, `${id} ${data}`);
    const ids = [...expected.map(([id]) => id), ...Array.from(SINGLE_VARIANT_BLOCKS)];
    for (const id of ids) {
      for (let data = 0; data < 16; data++) {
        const block = modernBlockFor(id, data);
        if (!block) continue;
        const known = vanilla.blocks.find((b) => b.name === block.name || b.name === "minecraft:" + block.name);
        assert.ok(known, `${id} ${data} -> ${block.name} isn't a block`);
        assert.sameMembers(
          block.states.map(([name]) => name),
          known!.states,
          `${id} ${data} -> ${block.name}`
        );
        for (const [name, value] of block.states) {
          assert.include(
            vanilla.blockStates.find((s) => s.name === name)?.values ?? [],
            value,
            `${block.name} ${name}`
          );
        }
      }
    }
  });
});
