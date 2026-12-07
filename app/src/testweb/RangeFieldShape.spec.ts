/**
 * RangeFieldShape.spec.ts - the form editor's range control saves a range in the shape the add-on needs.
 *
 * minecraft:behavior.nearest_attackable_target's attack_interval must be { "min", "max" } in Minecraft 1.26.
 * Editing one end in the "Random number between" control must keep an existing { "min", "max" } value in that
 * shape (it used to save [min, null]), and must write a missing value in that shape too (it used to save an
 * array). The shape rules themselves are unit tested in src/dataform/RangeValue.spec.ts; this test covers the
 * control and the save path a creator uses.
 *
 * Each entity and component group has its own copy of the component, so the test also edits it in a component
 * group and in a second entity, which must not show or overwrite the first one's edits.
 *
 * It runs `mct edit` from the built CLI (`npm run jsnbuild`) on a small pack in a temporary folder, so the save
 * reaches disk and the test reads the files Minecraft would load.
 */

import { test, expect, Page } from "@playwright/test";
import { spawn, ChildProcess } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { cliEnv } from "../test/TestDataDir";

const APP_DIR = path.resolve(__dirname, "../..");
const CLI_PATH = path.join(APP_DIR, "toolbuild", "jsn", "cli", "index.mjs");
const ENTITIES_PATH = path.join("behavior_packs", "bp", "entities");
const COMPONENT_ID = "minecraft:behavior.nearest_attackable_target";
const SERVER_START_TIMEOUT_MS = 30000;
const SERVER_STOP_TIMEOUT_MS = 10000;
/** The passcode the test sets with --adminpc; edit doesn't print one, so the browser signs in with this. */
const EDIT_PASSCODE = "rangepc1";

function writeEntity(root: string, name: string, targetComponent: object, angryTargetComponent?: object) {
  fs.writeFileSync(
    path.join(root, ENTITIES_PATH, name + ".json"),
    JSON.stringify({
      format_version: "1.26.0",
      "minecraft:entity": {
        description: { identifier: "demo:" + name, is_spawnable: true, is_summonable: true },
        component_groups: angryTargetComponent ? { "demo:angry": { [COMPONENT_ID]: angryTargetComponent } } : {},
        components: { "minecraft:physics": {}, [COMPONENT_ID]: targetComponent },
      },
    })
  );
}

function writeFixture(root: string) {
  fs.mkdirSync(path.join(root, ENTITIES_PATH), { recursive: true });

  fs.writeFileSync(
    path.join(root, "behavior_packs", "bp", "manifest.json"),
    JSON.stringify({
      format_version: 2,
      header: {
        name: "Range shape test",
        description: "Range shape test pack",
        uuid: "7d2c4b1a-1111-4e5f-9a0b-1c2d3e4f5a6b",
        version: [1, 0, 0],
        min_engine_version: [1, 21, 0],
      },
      modules: [{ type: "data", uuid: "7d2c4b1a-2222-4e5f-9a0b-1c2d3e4f5a6b", version: [1, 0, 0] }],
    })
  );

  const entityTypes = [{ filters: { test: "is_family", subject: "other", value: "player" }, max_dist: 16 }];
  writeEntity(
    root,
    "guard",
    { priority: 2, attack_interval: { min: 1, max: 3 }, entity_types: entityTypes },
    { priority: 1, attack_interval: { min: 7, max: 9 }, entity_types: entityTypes }
  );
  writeEntity(root, "scout", { priority: 2, entity_types: entityTypes });
  writeEntity(root, "broken", { priority: 2, attack_interval: [4, null], entity_types: entityTypes });
}

function readTargetComponent(root: string, name: string, group?: string): { [key: string]: unknown } | undefined {
  try {
    const entity = JSON.parse(fs.readFileSync(path.join(root, ENTITIES_PATH, name + ".json"), "utf8"))[
      "minecraft:entity"
    ];
    return (group ? entity.component_groups[group] : entity.components)[COMPONENT_ID];
  } catch {
    // The editor may be partway through writing the file.
    return undefined;
  }
}

/** Resolves with the editor URL, signed in with EDIT_PASSCODE, once `mct edit` prints its page URL. */
function waitForEditUrl(serverProcess: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(
      () => reject(new Error(`mct edit didn't start within ${SERVER_START_TIMEOUT_MS} ms: ${output}`)),
      SERVER_START_TIMEOUT_MS
    );

    serverProcess.stdout?.on("data", (data) => {
      output += data.toString();
      const match = output.match(/(http:\/\/127\.0\.0\.1:\d+\/\?mode=project&contentUrl=\/api\/content\/)/);

      if (match) {
        clearTimeout(timeout);
        resolve(match[1] + "#tempPasscode=" + EDIT_PASSCODE);
      }
    });
    serverProcess.stderr?.on("data", (data) => {
      output += data.toString();
    });
    serverProcess.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    serverProcess.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`mct edit exited with code ${code}: ${output}`));
    });
  });
}

function waitForExit(serverProcess: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      serverProcess.off("exit", onExit);
      resolve(false);
    }, timeoutMs);

    serverProcess.once("exit", onExit);
  });
}

/** Stops `mct edit`, force-killing it if it hasn't exited within the deadline. */
async function stopServer(serverProcess: ChildProcess) {
  if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
    return;
  }

  const exited = waitForExit(serverProcess, SERVER_STOP_TIMEOUT_MS);
  serverProcess.kill();

  if (!(await exited)) {
    const killed = waitForExit(serverProcess, SERVER_STOP_TIMEOUT_MS);
    serverProcess.kill("SIGKILL");
    await killed;
  }
}

async function openAttackInterval(page: Page, entityName: string) {
  await page.getByRole("treeitem", { name: entityName }).click();
  // The overview lists the base component first, then any copies in component groups.
  await page
    .getByRole("button", { name: /Target Nearest Enemy/ })
    .first()
    .click();

  return {
    min: page.getByRole("textbox", { name: "Attack Interval minimum" }),
    max: page.getByRole("textbox", { name: "Attack Interval maximum" }),
  };
}

test.describe("Range field JSON shape @focused", () => {
  test("saves attack_interval edits as { min, max } numbers in each entity and group @focused", async ({ page }) => {
    expect(fs.existsSync(CLI_PATH), "Build the CLI with `npm run jsnbuild` first").toBe(true);

    const contentPath = fs.mkdtempSync(path.join(os.tmpdir(), "mct-range-shape-"));
    let serverProcess: ChildProcess | undefined;

    try {
      writeFixture(contentPath);
      serverProcess = spawn(process.execPath, [CLI_PATH, "edit", "-i", contentPath, "--adminpc", EDIT_PASSCODE], {
        cwd: APP_DIR,
        env: { ...cliEnv(), MCT_NO_OPEN_BROWSER: "1" },
      });

      await page.goto(await waitForEditUrl(serverProcess));

      const guard = await openAttackInterval(page, "guard");
      await expect(guard.min).toHaveValue("1");
      await expect(guard.max).toHaveValue("3");

      // Attack Interval takes whole numbers. Ctrl+S saves what the boxes show; a rejected entry after it (6.5, or 5.5
      // with its 5 typed on the way) never reaches the file, even when saving again before leaving the box.
      await guard.max.fill("6");
      await page.keyboard.press("Control+s");
      await guard.max.press("End");
      await guard.max.pressSequentially(".5");
      await expect(page.getByText("Enter a whole number.")).toBeVisible();
      await page.keyboard.press("Control+s");
      await guard.min.selectText();
      await expect(guard.max).toHaveValue("6");
      await guard.min.pressSequentially("5.5");
      await page.keyboard.press("Control+s");
      await guard.max.focus();
      await expect(guard.min).toHaveValue("1");
      await expect.poll(() => readTargetComponent(contentPath, "guard")?.attack_interval).toEqual({ min: 1, max: 6 });

      await guard.min.fill("4");

      // The same component in a component group must show and save its own values, not the base edit.
      await page.getByRole("button", { name: "angry state" }).click();
      await expect(guard.min).toHaveValue("7");
      await guard.max.fill("12");

      // scout has no attack_interval, so the boxes show the field's default.
      const scout = await openAttackInterval(page, "scout");
      await expect(scout.min).toHaveValue("0");
      await scout.max.fill("5");

      // A broken stored value ([4, null]) is only replaced by a complete, valid entry: the rejected 6.5 never reaches
      // the file, and a 6 committed with Ctrl+S repairs it in the { min, max } shape 1.26 needs.
      const broken = await openAttackInterval(page, "broken");
      await expect(broken.max).toHaveValue("");
      await broken.max.pressSequentially("6.5");
      await broken.min.focus();
      await expect(broken.max).toHaveValue("");
      await broken.max.fill("6");
      await page.keyboard.press("Control+s");
      await expect.poll(() => readTargetComponent(contentPath, "broken")?.attack_interval).toEqual({ min: 4, max: 6 });

      await page.getByRole("button", { name: "Save (Ctrl+S)" }).click();

      await expect.poll(() => readTargetComponent(contentPath, "guard")?.attack_interval).toEqual({ min: 4, max: 6 });
      await expect
        .poll(() => readTargetComponent(contentPath, "guard", "demo:angry"))
        .toMatchObject({ priority: 1, attack_interval: { min: 7, max: 12 } });
      await expect.poll(() => readTargetComponent(contentPath, "scout")?.attack_interval).toEqual({ min: 0, max: 5 });

      // Ctrl+W closes a tab without moving focus out of the box, and the editor is saved before it's replaced. The
      // entry still goes into the closed entity's file; a rejected one (2.5, with its 2 typed on the way) never does.
      await broken.max.fill("8");
      await page.keyboard.press("Control+w");
      await expect(page.getByRole("tab", { name: /^broken/ })).toHaveCount(0);
      await openAttackInterval(page, "scout");
      await scout.min.selectText();
      await scout.min.pressSequentially("2.5");
      await expect(page.getByText("Enter a whole number.")).toBeVisible();
      await page.keyboard.press("Control+w");
      await expect(page.getByRole("tab", { name: /^scout/ })).toHaveCount(0);
      await page.keyboard.press("Control+s");

      await expect.poll(() => readTargetComponent(contentPath, "broken")?.attack_interval).toEqual({ min: 4, max: 8 });
      // scout's file already held { min: 0, max: 5 }, so check what its editor holds (what any save writes) instead.
      await openAttackInterval(page, "scout");
      await expect(scout.min).toHaveValue("0");
      await expect(scout.max).toHaveValue("5");
    } finally {
      try {
        // Wait for the server to exit so Windows releases the pack's files before the folder is removed.
        if (serverProcess) {
          await stopServer(serverProcess);
        }
      } finally {
        fs.rmSync(contentPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  });
});
