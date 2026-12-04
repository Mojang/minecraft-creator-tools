/**
 * The default host launch notice precedes the opener, and opener failures propagate unchanged.
 * CliJsonContractTest covers the real open package and platform invocation in disposable children.
 */

import { assert } from "chai";
import "../app/Project";
import type CreatorTools from "../app/CreatorTools";
import LocalTools from "../local/LocalTools";

const worldName = "simple Test World";
const uri = "minecraft://mode/?load=" + worldName;
const creatorTools = {} as CreatorTools;

describe("LocalTools.launchWorld with the default launch logger", () => {
  for (const fails of [false, true]) {
    it(`prints the notice before opening the world${fails ? " and propagates an opener failure" : ""}`, async () => {
      const events: string[] = [];
      const failure = new Error("Test launch failure");
      const opener = async (target: string) => {
        events.push("open " + target);
        if (fails) {
          throw failure;
        }
      };
      const log = console.log;
      let launch: Promise<void>;
      // The default notice is synchronous; restore the console before any asynchronous work.
      console.log = (message: string) => events.push(message);
      try {
        launch = LocalTools.launchWorld(creatorTools, worldName, undefined, opener);
      } finally {
        console.log = log;
      }

      let rejection: unknown;
      try {
        await launch;
      } catch (error) {
        rejection = error;
      }
      assert.strictEqual(rejection, fails ? failure : undefined);
      assert.deepEqual(events, ["Running " + uri, "open " + uri]);
    });
  }
});
