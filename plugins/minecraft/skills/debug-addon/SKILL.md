---
name: debug-addon
description: Find and fix problems in a Minecraft Bedrock Edition add-on (behavior packs and resource packs) using Minecraft Creator Tools validation. Use this whenever someone asks why their add-on, pack, mob, item, block, or texture isn't working, won't load, is invisible, shows a missing texture or raw name like item.foo:bar, has Content Log errors, fails validation, or needs checking and packaging as a .mcaddon for release. Also use it right after creating or changing add-on content, even if the user didn't ask for validation. To upgrade old content to a newer Minecraft version, use upgrade-content instead. Not for Minecraft Java Edition mods, datapacks, or plugins, and not for browser extensions (Firefox, Chrome) or Home Assistant add-ons.
---

# Debug a Minecraft Bedrock add-on

Validation catches most packaging and reference mistakes, so start there, then fall back to the runtime checklist for problems validation can't see. Keep going until there are no technical errors that stop content loading or working, then tell the user what was wrong and what you changed.

## 1. Find the project folder

Validate the folder that contains `behavior_packs/` and/or `resource_packs/`. A single pack folder (one with `manifest.json`) also works. If you can't tell which folder the user means, look for `manifest.json` files and ask if there's more than one candidate.

## 2. Run validation

Run the bundled summary script. Here and in later commands, `<this-skill-folder>` is the folder that contains this SKILL.md:

```bash
node "<this-skill-folder>/scripts/validate-summary.mjs" "<project-folder>"
```

It runs `npx -y @minecraft/creator-tools@latest validate -i <folder> --json --force` with its report files in a temporary folder, drops the dozens of "passed" entries, merges duplicates, lists vanilla (`minecraft:`) references separately, and moves known false positives into a "likely noise" section. It also checks what the CLI doesn't: that no two packs share a UUID (`PACKUUID`), and that each pack dependency matches a pack's exact uuid and version (`PACKDEP`); these two checks only see packs inside the folder you validate. Exit code 0 means no errors and 1 means errors remain. Exit code 2 means validation couldn't run, was interrupted, didn't finish every project, or found no project: its `RESULT:` line says `FAILED`, `INCOMPLETE`, or `NOTHING VALIDATED`. Then stop and report that validation didn't cover the project, even if no errors are listed; don't report success.

Read the whole output. Errors come first, so don't cut it short with `tail` or `head`. The last line, `RESULT:`, says whether anything is left. When the folder holds more than one add-on, the script skips its `PACKUUID` and `PACKDEP` checks; run it on each add-on's folder for them.

Before calling the CLI yourself, read "Running the CLI directly" in `references/validation-issues.md`: the CLI returns an earlier report from its output folder unless you pass `--force`.

## 3. Fix, in this order

1. **Technical errors.** These stop content from loading or working in Bedrock. Fix them. A manifest error, such as an invalid module type, stops its whole pack from loading, breaking everything in it, including what the user asked about: fix that manifest error even when they asked you to fix only one thing, and tell them why. Report other errors that don't affect what they asked about, rather than fixing them unasked.
2. **Warnings that point at the user's own content.** Treat these as real. An `UNLINK` warning pointing at the user's namespace (for example `geometry.tundra.frost_troll` not found) usually means something is invisible or missing in game.
3. **Can wait (Marketplace-related).** These are submission polish for Marketplace-bound content, not required for ordinary add-ons: missing, multiple, or wrong-size pack icons (`CPACKICON` rules 101/102/104), extraneous project files (`PRJINT101`), and file-naming rules. Creator Tools reports some of these (such as `CPACKICON` 102 and 104) as errors, but Bedrock still loads the pack, so the summary lists them separately and says so in its `RESULT:` line.
4. **Recommendations.** Optional, except a `format_version` lowered below what the file uses: older formats ignore components they don't know, so the game drops a texture, name, or behavior. If the user mentions downgrading, or a block, item, or entity file is far older than the rest of the pack, set it back to the version the pack's other files use (or the manifests' `min_engine_version`). Otherwise change these only when the user asks to upgrade or wants a clean report.

When two files disagree on a name (a texture key, geometry ID, or item ID), fix the one that's wrong; don't rename files that were fine to match it. If you can't tell which changed, follow the project's pattern: Creator Tools names texture keys `<namespace>_<block id>` for blocks and `<namespace>:<item id>` for items.

If two packs share a UUID (`PACKUUID`), don't give either one new UUIDs: worlds find their packs by UUID. Work out which one is the stray copy (often a folder with little besides a manifest), tell the user which and why, and remove it or merge what it adds into the real pack only after they agree.

Check each ID under "vanilla references": they're expected, since vanilla content lives outside the project, but a typo such as `minecraft:stik` is a real bug. Leave "likely noise" alone unless the user wants a spotless report; Bedrock accepts those files as they are.

Look up fixes in `references/validation-issues.md`. For anything not listed there, open the `docs:` link the script prints.

Do not rename files or folders just to satisfy Marketplace file-naming rules.

Missing pack icons are the most common finding, because new projects created with Creator Tools don't include them. Newer CLI versions report a missing `pack_icon.png` as a warning and older ones as an error. Minecraft still loads the pack with a default icon, so mention it rather than fixing it, unless the user asks or is about to share the add-on. Don't hand-write a PNG pack icon; for a placeholder, pass the pack folders that need one (only those that exist):

```bash
node "<this-skill-folder>/scripts/make-pack-icon.mjs" "<project>/behavior_packs/<pack>" "<project>/resource_packs/<pack>" --color "#3C8527"
```

It never replaces an existing icon. An unreadable existing icon is technical (`CPACKICON103`), but it's the user's file: tell them, and replace it (with `make-pack-icon.mjs --overwrite` or a real valid PNG) only after they agree.

## 4. Re-run until there are no technical errors

Run the summary script again after each round of fixes, and once more after your last edit, however small. Stop when every error and user-namespace warning in the part of the add-on you're working on is fixed or explained. Errors you were told to leave alone, or that don't affect the request, can stay; list them for the user. If a fix doesn't take effect, check you edited the file at the path the report shows (paths are relative to the project folder).

## 5. Tell the user

For each problem, say what was wrong, why that caused what they saw, and what you changed. For example: "The spawn rule tested for the biome tag `forrest`, which matches no biome, so the mob never spawned. I changed it to `forest`."

Then report the last validation run as its `RESULT:` line puts it, with the counts, and name anything still listed, such as an error or warning you left (and why) or a likely-noise `UNLINK`. Only call validation clean when that line says `CLEAN`.

## 6. If it still doesn't work in game

Validation only checks files. For symptoms like an invisible mob, a purple-and-black texture, or a raw name such as `entity.tundra:frost_troll.name`, work through `references/runtime-symptoms.md`. If the content is running in a Creator Tools session that your MCP connection can see, call `getMinecraftSessionLogs` to read the server's errors yourself, including script errors and JSON schema failures. Check `listMinecraftSessions` first: a session started with `createMinecraftSessionWithContent` on the same connection shows up, but one started by a separate `mct serve` process only does if you're connected to that process's `/mcp` endpoint. Otherwise, ask the user to turn on Minecraft's Content Log and paste what it shows; `references/content-log.md` explains how to turn it on and read it.

Raw names are the most common runtime complaint: content made by hand, or by Creator Tools 0.22 and earlier, often has no localization. Fix them all at once:

```bash
node "<this-skill-folder>/scripts/add-missing-names.mjs" "<project-folder>" --name "tundra:frost_troll=Frost Troll"
```

It adds missing mob and block names to the resource pack's `texts/en_US.lang` and a `minecraft:display_name` to items that lack one, and never changes existing names. Pass `--name` for anything whose ID doesn't title-case into the right name; `--dry-run` shows what it would do.

To see what content looks like without Minecraft (for example on a Mac), follow the preview-content skill. To browse it in 3D themselves, the user can run `npx -y @minecraft/creator-tools@latest view -i "<project-folder>"`, a read-only browser view with 3D previews. It runs until they stop it, so don't run it yourself.

## Upgrading an old add-on

To bring an add-on up to a newer Minecraft version (`min_engine_version`, old function commands, script module versions, item and block `format_version`s), use the **upgrade-content** skill. It upgrades a copy, rewrites commands only where they'll do the same thing, and explains what it left as it was.

Fixes that change files in place:

- `npx -y @minecraft/creator-tools@latest fix setnewestminengineversion -i "<folder>"` updates `min_engine_version` in every manifest except behavior packs that have commands (`.mcfunction` files, or commands in entity, item, block, animation or dialogue JSON). `min_engine_version` also sets the command version those commands run at, so the fix warns and leaves those packs alone: the commands have to be updated for the new version and playtested, with `min_engine_version` raised in the same change. Don't use this fix to get past something the upgrade kept: it doesn't make the upgrade's other checks, such as for Molang that newer versions no longer support.
- `fix setnewestformatversions` may report `updatedCount: 0` and change nothing. Update `format_version` by hand instead, only when you know the file's schema didn't change between versions, and re-validate after each change.
- `fix randomizealluids` is destructive: it breaks existing worlds that use the packs. Only run it when the user is copying a project to make a new one, and confirm first.

Run `npx -y @minecraft/creator-tools@latest fix --list` to see all fixes. They edit files in place, so suggest committing to git (or making a copy) first, and preview each with `-n` (`--dry-run`) before running it for real.

## Packaging for release

Once validation shows no technical errors:

```bash
npx -y @minecraft/creator-tools@latest export addon -i "<project-folder>" -o "<output-folder>"
```

This writes `<project>.mcaddon` for a behavior/resource pack pair, or `<project>.mcpack` for a single-pack project. Opening that file on a device with Minecraft installed imports it. Before exporting, check that each pack has a real `pack_icon.png` (not a placeholder, if the user cares) and a sensible `header.version` in `manifest.json`.

## Things to avoid

- Don't accept the Minecraft EULA for the user. Validation, fixes, and export don't need it. If a command says the EULA wasn't accepted, ask the user to run `npx -y @minecraft/creator-tools@latest eula` themselves.
- Don't edit files under a Minecraft installation's vanilla packs. Only change the user's project.
