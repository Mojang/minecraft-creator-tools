// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { randomUUID } from "crypto";
import CreatorToolsHost from "../app/CreatorToolsHost";
import { ContentGenerator, IGeneratedContent, IGeneratedFile } from "./ContentGenerator";
import { IMinecraftContentDefinition } from "./IContentMetaSchema";

const DEFINITION: IMinecraftContentDefinition = {
  schemaVersion: "1.0.0",
  namespace: "demo",
  itemTypes: [
    { id: "mushroom_stew_deluxe", displayName: "Deluxe Mushroom Stew", food: { nutrition: 8, saturation: 1.2 } },
    { id: "plain_bread", displayName: "Plain Bread", food: { nutrition: 5 }, events: { on_eat: {} } },
    { id: "pick", displayName: " ", tool: { durability: 100, miningLevel: "iron" } },
  ],
  blockTypes: [{ id: "lamp", displayName: "Glow Lamp", traits: ["lever"], geometry: { file: "lamp.geo.json" } }],
  recipes: [
    {
      id: "stew",
      type: "shapeless",
      ingredients: ["brown_mushroom"],
      result: "mushroom_stew_deluxe",
      unlocksWith: ["brown_mushroom"],
    },
  ],
  lootTables: [{ id: "chest", pools: [{ rolls: 1, entries: [{ item: "apple", killedByPlayer: true }] }] }],
};

function behavior(files: IGeneratedFile[], id: string, root: string): any {
  const file = files.find((f) => f.path.endsWith(`/${id}.json`));
  expect(file, id).to.not.equal(undefined);
  return (file!.content as any)[root];
}

/**
 * Runs a generated block script against a stand-in for @minecraft/server and returns the custom components it
 * registered, keyed by name.
 */
function registeredComponents(script: string): Record<string, any> {
  const components: Record<string, any> = {};
  const system = {
    beforeEvents: {
      startup: {
        subscribe: (listener: (event: object) => void) =>
          listener({
            blockComponentRegistry: { registerCustomComponent: (name: string, c: object) => (components[name] = c) },
          }),
      },
    },
  };
  new Function("system", script.replace(/^import .*$/m, ""))(system);
  return components;
}

describe("ContentGenerator output fidelity", () => {
  const originalGenerateUuid = CreatorToolsHost.generateUuid;
  let content: IGeneratedContent;

  before(async () => {
    CreatorToolsHost.generateUuid = () => randomUUID();
    content = await new ContentGenerator(DEFINITION).generate();
  });

  after(() => {
    CreatorToolsHost.generateUuid = originalGenerateUuid;
  });

  it("writes food saturation as the number given, defaulting to the food trait's 0.6", () => {
    const stew = behavior(content.itemBehaviors, "mushroom_stew_deluxe", "minecraft:item").components;
    expect(stew["minecraft:food"]).to.have.property("saturation_modifier", 1.2);
    expect(stew["minecraft:use_animation"]).to.equal("eat");
    expect(
      behavior(content.itemBehaviors, "plain_bread", "minecraft:item").components["minecraft:food"]
    ).to.have.property("saturation_modifier", 0.6);
  });

  it("gives items and blocks their display names through en_US.lang keys, unless the name is blank", () => {
    const item = behavior(content.itemBehaviors, "mushroom_stew_deluxe", "minecraft:item");
    const block = behavior(content.blockBehaviors, "lamp", "minecraft:block");

    expect(item.components["minecraft:display_name"]).to.deep.equal({ value: "item.demo:mushroom_stew_deluxe.name" });
    expect(block.components["minecraft:display_name"]).to.equal("tile.demo:lamp.name");
    expect(behavior(content.itemBehaviors, "pick", "minecraft:item").components).to.not.have.property(
      "minecraft:display_name"
    );
    expect((content.langFile!.content as string).split("\n")).to.include.members([
      "item.demo:mushroom_stew_deluxe.name=Deluxe Mushroom Stew",
      "tile.demo:lamp.name=Glow Lamp",
    ]);
    expect(content.languagesFile!.content).to.deep.equal(["en_US"]);
  });

  it("makes the lever trait a switch: a registered custom component flips its state, which powers redstone", () => {
    const block = behavior(content.blockBehaviors, "lamp", "minecraft:block");
    const geometryComponent = block.components["minecraft:geometry"];
    const model = (content.geometries.find((g) => g.path === "models/blocks/demo_lever.geo.json")!.content as any)[
      "minecraft:geometry"
    ][0];

    expect(block.components).to.not.have.property("minecraft:on_interact");
    expect(block.description.states).to.deep.equal({ "demo:lever_on": [false, true] });
    expect(block.components["minecraft:redstone_producer"]).to.deep.equal({ power: 0, strongly_powered_face: "down" });
    expect(block.permutations).to.deep.include({
      condition: "q.block_state('demo:lever_on')",
      components: { "minecraft:redstone_producer": { power: 15, strongly_powered_face: "down" } },
    });
    expect(content.blockBehaviors[0].content).to.have.property("format_version", "1.21.120");
    expect(model.description.identifier).to.equal(geometryComponent.identifier);
    expect(model.bones.map((b: any) => b.name)).to.include.members(Object.keys(geometryComponent.bone_visibility));

    const component = registeredComponents(content.scripts![0].content as string)["demo:lever_toggle"];
    expect(block.components).to.have.property("demo:lever_toggle");
    let state = false;
    const lever = {
      permutation: {
        getState: (name: string) => (name === "demo:lever_on" ? state : undefined),
        withState: (name: string, value: boolean) => (name === "demo:lever_on" ? value : state),
      },
      setPermutation: (value: boolean) => (state = value),
    };
    component.onPlayerInteract({ block: lever });
    expect(state).to.equal(true);
    component.onPlayerInteract({ block: lever });
    expect(state).to.equal(false);
  });

  it("writes recipe unlocks and warns about input it doesn't generate", () => {
    expect(behavior(content.recipes, "stew", "minecraft:recipe_shapeless").unlock).to.deep.equal([
      { item: "minecraft:brown_mushroom" },
    ]);

    const warnings = content.summary.warnings.join("\n");
    expect(warnings).to.contain("Block 'lamp': 'geometry' isn't generated yet");
    expect(warnings).to.contain("Item 'plain_bread': 'events' isn't generated yet");
    expect(warnings).to.contain("Item 'pick': 'tool.miningLevel' isn't generated yet");
    expect(warnings).to.contain("Loot table 'chest': 'pools[0].entries[0].killedByPlayer' isn't generated yet");
  });

  it("refuses a lever block whose other traits or states would keep it from switching, and doesn't list it", async () => {
    const result = await new ContentGenerator({
      schemaVersion: "1.0.0",
      namespace: "demo",
      blockTypes: [
        { id: "lamp", displayName: "Glow Lamp", traits: ["lever", "redstone_signal"] },
        { id: "dim", displayName: "Dim Lamp", traits: ["lever"], states: { "demo:lever_on": [true] } },
        { id: "same", displayName: "Same Lamp", traits: ["lever"], states: { "demo:lever_on": [false, true] } },
      ],
      recipes: [{ id: "lamp_recipe", type: "shapeless", ingredients: ["minecraft:stick"], result: "lamp" }],
    }).generate();

    const warnings = result.summary.warnings.join();
    expect(warnings).to.contain("Block 'lamp' wasn't generated").and.contain("Block 'dim' wasn't generated");
    expect(warnings).to.contain("Recipe 'lamp_recipe' makes 'demo:lamp', which wasn't generated");
    expect(result.blockBehaviors.map((b) => b.path)).to.deep.equal(["blocks/same.json"]);
    expect(result.summary.blockCount).to.equal(1);
    expect(Object.keys(result.blocksCatalog!.content as object)).to.deep.equal(["demo:same"]);
  });

  it("keeps a lever block's model apart from entity models, whatever the entity is called", async () => {
    const lever: NonNullable<IMinecraftContentDefinition["blockTypes"]>[number] = {
      id: "switch",
      displayName: "Switch",
      traits: ["lever"],
    };
    const separate = await new ContentGenerator({
      schemaVersion: "1.0.0",
      namespace: "demo",
      entityTypes: [{ id: "lever", displayName: "Lever Mob" }],
      blockTypes: [lever],
    }).generate();
    const clash = await new ContentGenerator({
      schemaVersion: "1.0.0",
      namespace: "demo",
      entityTypes: [{ id: "block.lever", displayName: "Clash" }],
      blockTypes: [lever],
    }).generate();

    expect(separate.summary.errors).to.deep.equal([]);
    expect(
      behavior(separate.blockBehaviors, "switch", "minecraft:block").components["minecraft:geometry"].identifier
    ).to.equal("geometry.demo.block.lever");
    // An entity can't take a block model's identifier, in this call or a later one.
    expect(clash.summary.errors.join()).to.contain("IDs that start with 'block.' are kept for block models");
    expect(clash.blockBehaviors).to.deep.equal([]);
  });

  it("generates nothing for a namespace that can't go into identifiers and scripts", async () => {
    const result = await new ContentGenerator({ ...DEFINITION, namespace: 'demo"x' }).generate();

    expect(result.summary.errors.join()).to.contain("Namespace 'demo\"x'");
    expect(result.blockBehaviors).to.deep.equal([]);
    expect(result.scripts).to.equal(undefined);
  });
});
