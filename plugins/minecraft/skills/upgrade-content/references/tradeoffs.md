# Tradeoffs: what the upgrade leaves for the creator

Read this when a plan has `noEquivalent`, `blocked`, or `manualReview` findings. The upgrade left each one as it was, so **doing nothing is always an option**: that part of the copy stays as it is in the original. For each one, tell the creator what the content does now, what changing it would cost, and their options. The finding's own `message` and `suggestion` are the most specific advice; this page explains the common cases in plain words.

## Item and block events (Holiday Creator Features): `noEquivalent`

**What it is.** The old experimental Holiday Creator Features let item and block JSON run events: `minecraft:on_use`, `minecraft:on_use_on`, `minecraft:weapon`, and `minecraft:chargeable` on items, and events in `minecraft:digger`, `minecraft:food`, and `minecraft:repairable`; `minecraft:on_interact`, `minecraft:on_step_on`, `minecraft:on_step_off`, `minecraft:on_placed`, `minecraft:on_player_destroyed`, `minecraft:on_player_placing`, `minecraft:on_fall_on`, `minecraft:queued_ticking`, `minecraft:random_ticking`, and `minecraft:ticking` on blocks; and the `events` section that held what they ran.

**Why there's no automatic upgrade.** These events stopped running at newer formats (the finding names the format where each one stopped), and no JSON replaces them. A **custom component** in a script does.

**What the upgrade does.** When the upgrade crosses that format, it reports each trigger component and the `events` section, and keeps the whole file at its `format_version`, so the copy's file is the same as the original's. Other files still upgrade. Whether the event runs for the creator today depends on their game, so check it in game rather than promising either way. (An item older than format 1.20.0 is reported as `manualReview` instead; see below.)

**Options:**

1. **Leave it** (the default). The file stays as it is, and the item or block can't use newer components.
2. **Rebuild the events as a custom component**, then upgrade again. This needs a behavior pack script that uses `@minecraft/server`: some JavaScript, and a script module dependency in the pack. The add-script skill walks through it, with custom components that need Minecraft and an item or block `format_version` of 1.21.90 or later and `@minecraft/server` 2.0.0 or later. For an older target, say the target would have to be at least 1.21.90 for that, and offer the older custom component form only if you check that the hook you need works on the target. Offer to write it with the creator one event at a time, recreating each event's actions (`run_command`, `damage`, `decrement_stack`, `set_block_state`, and so on) as script calls, then remove the old event components, and playtest it. The findings name the trigger components and the `events` section, not every event or action, so before removing anything, read the original definition and account for every event and action the creator wants to keep. The hook the report suggests for each (check that the `@minecraft/server` version the pack uses has it):

   | Old component                | Custom component hook            |
   | ---------------------------- | -------------------------------- |
   | `on_use`                     | `onUse`                          |
   | `on_use_on`                  | `onUseOn`                        |
   | `weapon`                     | `onHitEntity`                    |
   | `chargeable`                 | `onCompleteUse`                  |
   | `digger` events              | `onMineBlock`                    |
   | `food` events                | `onConsume`                      |
   | `on_interact`                | `onPlayerInteract`               |
   | `on_step_on` / `on_step_off` | `onStepOn` / `onStepOff`         |
   | `on_placed`                  | `onPlace`                        |
   | `on_player_destroyed`        | `onPlayerBreak`                  |
   | `on_player_placing`          | `beforeOnPlayerPlace`            |
   | `on_fall_on`                 | `onEntityFallOn`                 |
   | `queued_ticking`, `ticking`  | `onTick` (with `minecraft:tick`) |
   | `random_ticking`             | `onRandomTick`                   |

   `repairable` events have no hook.

3. **Remove the event components**, if the creator says they aren't needed, then upgrade again. Say exactly what players will no longer see.

## Item and block definitions that need a decision: `manualReview`

A definition moves to the target `format_version` only when every change it needs can be made safely. Otherwise the whole file keeps its old `format_version`, where Minecraft keeps reading it the old way. Common reasons:

- **Items older than format 1.20.0.** Item format changes before 1.20.0 aren't documented, so the upgrade can't check them. Move the item to 1.20.0 or later by hand, checking each component (or rebuild it with `mct add`), then upgrade again.
- **Components that were removed or changed meaning**, such as `minecraft:use_duration`, `minecraft:render_offsets`, `minecraft:unit_cube`, `minecraft:breathability`, `minecraft:part_visibility`, `minecraft:unwalkable`, `minecraft:friction`, and `minecraft:explosion_resistance`. The finding's `suggestion` names the replacement. These need the creator to choose a value that feels the same (a time in seconds, how slippery a block is), so playtest the result.
- **`minecraft:custom_components`**, when the upgrade crosses format 1.21.90: from then on each custom component is its own component, and the script that registers it changes with it.
- **Creative categories and menu groups** the upgrade can't map, such as a category that isn't a menu category.

The option is always the same: change the file by hand with the creator, validate, then upgrade again. Or leave it at its old format, which keeps working.

## Script modules (`scripts`)

- **Pre-1.0 module names** (`mojang-minecraft`, `mojang-gametest`, `mojang-minecraft-ui`, and similar), `manualReview`. They were renamed to `@minecraft/server`, `@minecraft/server-gametest`, and `@minecraft/server-ui`, and their imports, events, and methods changed, so changing the version alone would break every script. Keep them (they only load on the old versions that still support them), or port the scripts file by file and upgrade again.
- **A beta with no beta for the target**, `noEquivalent`. A beta (`-beta` in the version) only loads on the Minecraft release it was built for. Plan again with another target that has one, or move the scripts to stable APIs; beta-only APIs may not be in stable yet, so say which feature would be lost.
- **A new major version** (for example `1.x` to `2.0.0`), `manualReview`. A major version can remove or change APIs. The current one keeps working. To move, read the module's changes for that version, update the scripts, then change the version by hand.
- **A version newer than the target's**, `manualReview`. The upgrade never lowers a version, so players need the release that version was built for.
- **Versions that couldn't be looked up or tied to the target**, `manualReview`. Script module versions come from the npm registry, and a stable version counts for a release only if it was published with that release's beta. The CLI's `--dry-run`, `--offline`, and `--isolated` don't use the network. Otherwise, check the connection and plan again, or review the dependency by hand; don't substitute npm's `latest`.
- **`package.json`** entries are synced, dependency by dependency, with the module versions the packs it belongs to now use (also for a module that was already current), only within the same major version; a beta is pinned to its exact version, because a range can pick a beta built for another release. When those packs don't agree on a module, that entry is left as it is with a finding, because the scripts would build against a different API than the pack loads; other entries can still change. Script source files and lockfiles aren't changed.

## Functions kept as they are: `blocked` and `manualReview`

If any command in a behavior pack can't be shown to work the same at the target, none of the pack's commands change and its `min_engine_version` stays as it was. Other changes to the pack can still affect what its functions do, so retest them.

A pack older than 1.16.0 is also kept at any target older than the version Creator Tools checks commands against (the finding names it, and suggests upgrading to it). Such a pack skips a line its game can't read, but after the raise that line would stop its function, and Creator Tools can't tell which ids and commands an older game reads. That version can be older than the latest release. So for an old pack with commands, if the creator wants the commands converted and players can update, plan at the version the finding names. If players need an older target, explain that the commands can't be converted automatically there. To keep the commands as they are at any target, leave out the `functions` area and check the plan keeps both the commands and `min_engine_version`. See step 6 of the skill for the two options, and [command-changes.md](command-changes.md) for how to rewrite the lines.

## Command blocks kept as they are: `manualReview`

A command block in a structure whose command can't be shown to work the same at the target keeps its command and its command version byte for byte, so it runs by the same rules as before, though other upgraded content it uses, such as a function it calls, can still change what it does. That holds until someone opens and saves it in game, which moves it to the current command version. Tell the creator which blocks those are (the finding's `location`, counted from the structure's corner) and offer two options: leave them and don't edit them in game, or rewrite each by hand for the target and test it, for example by moving the command into a function that the block runs with `/function`. A blocked structure (a target newer than Creator Tools has checked commands for) keeps all its command blocks; upgrade to the newest version it names instead.

## Molang that uses `query.block_property`: `blocked`

Molang follows the pack's `min_engine_version` too, and from 1.20.50 it no longer supports `query.block_property`. So a pack that uses it (or `has_block_property`) keeps its version below 1.20.50. Replace `query.block_property` with `query.block_state` (and `has_block_property` with `has_block_state`), playtest, then upgrade again.

## Manifests that can't be changed: `manualReview`

- **`format_version: 1`**: that manifest format predates `min_engine_version`. Move the manifest to `format_version` 2 by hand (keep `header.version`, `min_engine_version`, and each module's `version` as three-number arrays such as `[1, 0, 0]`), validate, then upgrade again.
- **A manifest that only reads as JSON after fixes**, such as a raw tab inside a string: those fixes could change other text, so it wasn't touched. Make it valid JSON (comments are fine), then upgrade again.
- **A pack that changed but whose version wasn't raised**: Minecraft can keep using an installed copy with the same version. The finding names the file that stopped the raise.

## A world template's `base_game_version`

Not a missing equivalent, but a choice. It decides which version's vanilla behavior the world uses: world generation in new chunks, mob behavior, and redstone timing. Raising it can change how an adventure map or a redstone build plays, so the upgrade keeps it unless the creator opts in. Recommend keeping it for maps and builds that depend on exact vanilla behavior.

## Players on older versions

Every upgrade has one tradeoff that applies to everything: players need at least `minimumClientVersion`, the oldest version the copy is known to need from its manifests, item and block formats, command blocks in structures (kept or upgraded, when the `structures` area runs), and any script module the upgrade moved. Script modules it left alone can need more, and a beta module only loads on the release it was built for. If some of the creator's players can't update, suggest an older target that still covers what they need. The upgrade never lowers a version, so content that already needed a newer version than the target keeps needing it (the report notes it).
