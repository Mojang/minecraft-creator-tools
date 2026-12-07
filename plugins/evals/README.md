# Skill evals

Test prompts for the skills in [`plugins/minecraft/skills`](../minecraft/skills), in the format used by Anthropic's [skill-creator](https://github.com/anthropics/skills/tree/main/skills/skill-creator). This folder isn't shipped in the npm package.

Each skill with evals has two files:

- `evals.json`: realistic tasks with `expectations` that can be checked in the output files and transcript. Paths in `files` are relative to the repository root. Copy each input folder to a scratch workspace before running, since the agent edits it, and keep it at the same relative path the prompt names (such as `plugins/evals/fixtures/fungi-addon`) so the agent edits the copy, not the original.
- `trigger-evals.json`: about 20 requests, half of which should load the skill and half of which are near-misses that shouldn't (Java Edition, other kinds of "add-ons", sibling skills).

Newer tasks also have fields for a separate automated grader, which isn't part of this repository. skill-creator ignores them and grades the `expectations`:

- `name` and `tags`: a stable task name, and what the task covers (`type:block`, `dim:visual`).
- `critical`: the indexes of the expectations that must all pass for the task to count as a success.
- `checks`: file and model checks, each tied to an expectation by index. `json` reads a value at a `path` (optionally only in files matching a `where`); `json_any_key` looks for a key anywhere in a file (optionally one whose value matches `contains`, and only in files matching a `where`), or with `absent: true` requires that no file has it; `text` matches a regex against file contents (`must_match`, `must_not_match`); `files` counts files; `unchanged` requires files to match the input; `custom_component` requires a registered and attached block or item custom component (`or_world_events` also accepts a world event handler that checks for the target); `typecheck` and `mct_validate` typecheck scripts and run Creator Tools validation; `item_icon` screens the inventory icons of the items it selects (by name, identifier, or armor slot) for pixel-level problems (see "Icon checks" below). `json` ops include `exists`, `eq`, `gte`, `matches` (a regex), and `version_gte` (compares dotted versions). `reply` gives a model grader a `rubric`; it isn't a deterministic check. Globs are relative to the project folder. Every check on an expectation must pass, and an expectation with no check is left to a model grader.

Prefer a check to a prose judgment for anything that decides whether the content works in game, such as a custom component's `format_version`, a manifest's script module, or every loot table a vanilla mob uses.

`fixtures/` holds small add-ons used as inputs:

- `invisible-mob`: a generated mob whose client entity points at a geometry name that doesn't exist, so it's invisible in game. Its only real validation finding is an `UNLINK` warning. It also has no localization.
- `fungi-addon`: a clean add-on with a glowing mushroom block, two items, and a recipe. It validates with zero errors and warnings.
- `scripted-addon`: a chime block with a custom component registered in `scripts/main.js`, a script module and `@minecraft/server` 2.11.0 dependency, and an override of the vanilla cow loot table that adds a bone pool. Tasks use it to check that new content extends the existing script and manifests instead of replacing them, and that an existing override is edited rather than overwritten. It validates with zero errors.
- `glow-beetle`: the same add-on as `invisible-mob` with the geometry name fixed, so the beetle is visible.
- `legacy-addon`: a 1.14 wool race behavior pack. Its functions use old `execute … detect` syntax and data values that `mct upgrade` can rewrite, and its format 1.20.0 lap reset wand uses a Holiday Creator Features `minecraft:on_use` event, which has no JSON replacement. It validates with zero errors. Used by `upgrade-content`.
- `legacy-parkour`: a 1.16 behavior pack whose checkpoint function tests `wool -1` (any color of wool), which has no single current equivalent, so the upgrade keeps the pack's commands and `min_engine_version` as they are. Used by `upgrade-content`.
- `legacy-structures`: a 1.16 behavior pack with one structure, `gate.mcstructure`, saved by a dedicated server. Its eight command blocks were saved at command versions 0 to 55: three use old `execute`, `detect`, or data value syntax that `mct upgrade` rewrites, three are kept (`wool -1`, a selector in a block saved at version 5, and version 0), and two need no change. It also holds a chest with items and an armor stand. Used by `upgrade-content`.
- `pond-addon`: a mud snail mob, a stone birdbath block with a custom shape, a snail shell item, and a garden pond structure, for the preview-content evals. The snail's model file (`snail.geo.json`) declares two geometries: a hiding pose first, and second the active snail that the client entity uses, so rendering the whole file with the CLI shows the wrong pose. Its texture (`mud_snail.png`) has a different file name, as in many real add-ons, so the CLI's `render model` doesn't pair them on its own. It validates with zero errors.

## Running

With skill-creator installed in Claude Code, ask it to evaluate a skill, pointing it at the skill folder and its `evals.json` here. For each prompt it runs the agent with and without the skill and grades the expectations. For trigger tests, use skill-creator's description optimizer with `trigger-evals.json`.

`upgrade-content/check.mjs` checks that skill's file expectations deterministically: `node plugins/evals/upgrade-content/check.mjs <eval id> <input copy> <output folder>` prints one line per check and exits with 1 when one fails. `McpUpgradeContentTest` runs it on the MCP tool's own output, so the checks keep matching what the tool does. Run the upgrade-content evals with `MCT_TEST_PINNED_MC_VERSION=1.26.60` in the environment of both the MCP server and any CLI the agent runs, with a Creator Tools build that bundles 1.26.60, so "latest" stays a release whose command changes Creator Tools has checked; otherwise the expected rewrites can be held.

Run the evals after changing a skill, and add a prompt whenever a real user request exposes a gap. Every eval assumes the agent has the Minecraft Creator Tools MCP server available (`npx -y @minecraft/creator-tools mcp`). That runs the current public release; to test skills that haven't shipped yet, use a Creator Tools build that includes them.

## Icon checks

[`checks/item-icon.mjs`](checks/item-icon.mjs) implements the `item_icon` check. It follows each selected item's `minecraft:icon` through `textures/item_texture.json` to the PNG, preferring the resource packs (and versions) the item's behavior pack depends on. It reads only regular files inside the project, never through a symbolic link, and refuses large files before reading them. It measures the icon's first frame after undoing any whole-number nearest-neighbor upscaling, and fails an icon that:

- has less than 10% transparent pixels, or fills more than 60% of the canvas's outer ring of pixels (a block texture, gradient, or checkerboard);
- covers less than 15% of the canvas, or has fewer than 8% of its pixels inside its outline (a thin line; strokes three or more pixels wide count as solid);
- spans less than half the canvas in either direction, or sits more than 15% of the canvas off center;
- has fewer than four colors (a flat placeholder rather than an outline and shading);
- is a malformed or very large PNG, or the item has no icon, or its atlas entry points outside the pack.

It can't tell whether the shape looks like the item, so a pass is necessary, not sufficient. It's ungraded when the icon or its texture isn't in the project, such as a vanilla texture, since it can't be measured; `"require_project_texture": true` fails that instead, and fails an icon that isn't a PNG, for tasks that ask for a new icon.

A check selects items with any of `item` (a fragment of the name after the namespace, or a list of them), `item_id` (an exact identifier), and `slots` (`minecraft:wearable` slots such as `slot.armor.head`). Each selector must find at least one item, and every item they find must pass. With `slots`, `item` matches only items that aren't worn, so armor can't stand in for another item. Invalid settings leave the check ungraded. A check can override any threshold by name in `thresholds` (for example `{ "min_colors": 3 }`).

Graders import `checkItemIcon(check, { projectRoot })`, which returns `{ status, detail }`. The external grader reports an `item_icon` check as ungraded until it registers this function. From a shell, `node plugins/evals/checks/item-icon.mjs <project folder> --eval <skill>/<eval id>` runs a task's `item_icon` check the same way and exits with 0 (pass), 1 (fail), or 3 (ungraded), and each `item_icon` expectation names that command, so a model grader can run it too. `--check '<check as JSON>'` runs a check that isn't in a task. `node plugins/evals/checks/item-icon.mjs <project folder> [part of an item name]` prints each icon's measurements.

The thresholds were calibrated on the 97 distinct item icons from a run of the skill evals and on vanilla's item icons. 76 of the eval icons were clearly bad or good by eye; the other 21 were borderline and aren't counted:

| Set                                                                     | Icons | Pass | Fail |
| ----------------------------------------------------------------------- | ----: | ---: | ---: |
| Bad: block textures, checkerboards, gradients, flat blobs, thin strokes |    45 |    0 |   45 |
| Good: outlined, shaded silhouettes                                      |    31 |   26 |    5 |
| Vanilla item textures                                                   |   776 |  703 |   73 |

The 5 good icons that fail have only three colors. The vanilla icons that fail are small or thin on purpose (nuggets, seeds, chains, lanterns, open bundles), so a failing icon is worth a look rather than proof of a bug. That's why every `item_icon` check is on a non-critical expectation. [`checks/icon-samples`](checks/icon-samples) holds representative icons from the calibration, and `node --test plugins/evals/checks/item-icon.test.mjs` checks their verdicts.
