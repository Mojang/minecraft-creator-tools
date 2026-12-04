// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from "chai";
import { bindCommandOverloads, getMatchOverloads, matchCommandOverloads } from "./CommandOverloadMatcher";
import { findCommand } from "../../knowledge/BedrockKnowledge";
import { IKnowledgeCommand, IKnowledgeCommandOverload } from "../../knowledge/IBedrockKnowledge";

const bind = (command: string, tokens: string[]) =>
  bindCommandOverloads(getMatchOverloads(findCommand(command)!), tokens).map((b) =>
    b.params.map((p) => `${p.param.name}=${tokens.slice(p.start, p.end).join(" ")}`)
  );

describe("bindCommandOverloads", () => {
  it("says which tokens fill which parameter, and doesn't read a word as block states", () => {
    assert.deepEqual(bind("setblock", ["~", "~1", "~", "stone_button", '["facing_direction"=1]', "replace"]), [
      ["position=~ ~1 ~", "tileName=stone_button", 'blockStates=["facing_direction"=1]', "oldBlockHandling=replace"],
    ]);
    assert.deepEqual(bind("setblock", ["~", "~", "~", "stone", "replace"]), [
      ["position=~ ~ ~", "tileName=stone", "oldBlockHandling=replace"],
    ]);
    assert.deepEqual(bind("scriptevent", ["demo:event"]), [["messageId=demo:event"]], "the engine accepts no message");
  });

  it("returns every reading of ambiguous tokens, and stops an execute step where the chain goes on", () => {
    // "Bob" can be a name tag, a spawn event, or a rotation the matcher doesn't check.
    assert.isAbove(bind("summon", ["zombie", "Bob"]).length, 1);
    assert.deepEqual(bind("execute", ["as", "@a", "run", "say", "hi"]), [
      ["subcommand=as", "origin=@a", "chainedCommand=run say hi"],
    ]);
  });
});

describe("matchCommandOverloads", () => {
  it("accepts an empty gametest tag list, which the engine runs as the default suite", () => {
    // Preview's runset overload; Retail still has the older tag and rotationSteps overload.
    const runset: IKnowledgeCommandOverload = {
      params: [
        { name: "mode", type: "GAMETESTMODERUNSET", optional: false, enumName: "GameTestModeRunSet" },
        { name: "tag list (optional flags 'withoutTags' and 'rotationSteps')", type: "MESSAGE_ROOT", optional: false },
      ],
    };
    const gametest: IKnowledgeCommand = { ...findCommand("gametest")!, overloads: [runset] };
    assert.isTrue(matchCommandOverloads(gametest, ["runset"]).matched);
    assert.isFalse(matchCommandOverloads(findCommand("say")!, []).matched, "other free-text parameters stay required");
  });
});
