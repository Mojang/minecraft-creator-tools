# Common validation issues and how to fix them

Each entry uses the check ID shown in brackets by `validate-summary.mjs` (for example `[CPACKICON]`). For checks not listed here, open `https://learn.microsoft.com/minecraft/creator/reference/content/mctoolsvalreference/<check id in lowercase>`.

## Errors

### CPACKICON - pack icon problems

Creator Tools reports four pack-icon findings. Only an unreadable icon is a technical problem; Bedrock loads a pack despite the other three. The summary script lists 101, 102, and 104 under "Marketplace-related" and says so in its `RESULT:` line, but the CLI still counts 102 and 104 as errors.

- **103, "Pack Image (pack_icon.png) is not valid"**: the icon can't be read. Replace it with a valid PNG. It's the user's file, so ask before replacing it, then run `scripts/make-pack-icon.mjs <pack-folder> --overwrite` for a placeholder, or save a real readable PNG there.
- **101, "pack_icon image file not found"**: the pack has no `pack_icon.png` next to its `manifest.json`. Minecraft still loads it with a default icon, so newer CLI versions report this as a warning (older ones as an error). For a placeholder, run `scripts/make-pack-icon.mjs <pack-folder>`, which never replaces an existing icon; use a real icon before the pack is shared.
- **104, "pack_icon must be square with size 2, 4, ... 256"**: the icon must be square with a power-of-two size. Resize the user's image, or replace it with a placeholder once they agree. Copying a mob texture as the icon usually fails this check because entity textures are rarely square.
- **102, "Found multiple pack icon files"**: keep one `pack_icon.png` per pack. Ask the user which to keep before removing any.

### CHKMANIF - manifest problems

A manifest error stops the whole pack from loading, so everything in that pack breaks. Find the manifest the finding is about. If it's in a pack the user's request depends on, fix it even in a request scoped to one item, and say why; otherwise report it without changing it.

- **"must conform to format version [2]"**: the message doesn't name the file, so open each `manifest.json` in the project to find one with a `format_version` below 2 (format 3 is also valid), and fix that one. If you can't tell which manifest it is, say so rather than guessing. Keep `header.version`, `header.min_engine_version`, and each `modules[].version` as three-number arrays such as `[1, 0, 0]`.
- **"Invalid Module Type"**: the `detail` line shows the bad value. A behavior pack needs a `data` module (plus a `script` module, with `language` and `entry`, only if it runs Script API code). A resource pack needs a `resources` module. Anything else, often a typo, means Minecraft doesn't load the pack.
- Invalid UUIDs: every `header.uuid` and `modules[].uuid` must be a valid UUID. For duplicates, see `PACKUUID`.
- Dependencies: a behavior pack that needs its resource pack lists it under `dependencies` with the resource pack's `header.uuid` and `header.version`. Only add the dependency in that direction; don't make the resource pack depend back on the behavior pack.

### PACKUUID - two packs share a UUID (checked by validate-summary.mjs, not the CLI)

- Minecraft loads only one of the packs, so the other one's content silently disappears, and importing can fail.
- Don't give either pack new UUIDs to make the error go away. Worlds find their packs by UUID, so changing the UUID of a pack someone already uses disconnects it from their worlds.
- Usually one pack is a stray copy: a folder with little besides a manifest (the script points it out), an older copy of the pack, or a pack outside `behavior_packs/` and `resource_packs/`. The script's hint is a guess from file names, so look inside both folders yourself.
- Tell the user which folder you think is the copy and why. Merge anything it adds into the real pack and remove it only after they agree, and never delete a folder that holds content you don't recognize.
- New UUIDs are right only when the user is deliberately making a separate pack from a copy; then change the copy's `header.uuid` and every `modules[].uuid`, and update any `dependencies` that point at it.

## Warnings

### PACKDEP - pack dependency doesn't match a pack (checked by validate-summary.mjs, not the CLI)

- Bedrock matches a dependency on the exact `uuid` and `version` of the other pack's header. If either differs, enabling the behavior pack no longer brings its resource pack along. Copy both values from the other pack's `header`; don't change that pack's own `header.uuid` or `header.version` to match.
- The script checks only packs inside the folder you validated. A dependency on a script module by UUID (older add-ons do this for `@minecraft/server`), or on a pack the player installs separately, is fine: leave it. Only rewrite a dependency that should point at one of this project's own packs.
- "doesn't match any pack in this folder": if the dependency should point at this project's own resource pack, its `uuid` is wrong. This happens when manifests are copied between projects, and when `createMinecraftContent` adds content to an existing project (it rewrites the behavior pack's dependency).
- "asks for a version the other pack doesn't have": someone bumped a pack's `header.version` without updating the dependency. Keep the new version and update the dependency.

### UNLINK - reference to something that isn't in the project

- Pointing at your own namespace (for example `geometry.tundra.frost_troll`, `tundra:ice_pick`): real bug. Common causes are a typo, a file that was renamed, or a geometry identifier that doesn't match. Compare the name in the message with the `identifier` inside the target file and make them match.
- A particle that uses the vanilla atlas, `textures/particle/particles`: expected, and the summary script lists it under "vanilla references". Don't copy vanilla's `particles.png` into the pack; that would replace every particle in the game. Another `textures/particle/...` path is fine only if the target game version ships that texture.
- Pointing at `minecraft:...`: usually expected, because vanilla items and blocks live outside the project. The summary script lists these under "vanilla references". Check the spelling of each one; a typo such as `minecraft:stik` produces the same warning and is a real bug.
- "Link to item type is not found" for one of your own blocks (for example a block used in a recipe), on older Creator Tools versions: expected, since blocks can be used as items. The summary script lists these as likely noise too.

### STRICT - "Uses a minecraft: identifier override"

- Expected when the add-on deliberately replaces a vanilla file by identifier, such as an item or recipe override (see the override-vanilla skill). Leave it.
- In the user's own new content, it means an identifier uses the `minecraft` namespace by mistake: give it the add-on's namespace.

### COMJSON / JSON - file doesn't match the schema

- Read the `detail` line; it names the property and what was expected. Fix typos, wrong types (number vs string), and misplaced properties.
- `(format_version) does not have a value in the enumeration ...`: set `format_version` to one of the listed values, except in a file copied from vanilla Minecraft (an override), which keeps vanilla's version.
- Likely noise (Bedrock accepts these): `textures` as a single string in `item_texture.json`/`terrain_texture.json`, and a missing `uv_anim` in render controllers.

### FORMATVER - format_version newer than this file type supports

- For example spawn rules only accept `1.8.0`, `1.10.0`, or `1.12.0`. Use the expected version from the message.
- Exception: a file copied from vanilla Minecraft (see the override-vanilla skill) keeps vanilla's `format_version`, even when this check flags it. The game accepts its own files; leave them as they are.

## Marketplace-related (can wait)

These findings are Marketplace submission polish for ordinary add-ons. Leave them unless the user is preparing Marketplace content or asks for a clean Marketplace report.

### CPACKICON101/102/104 - missing, multiple, or wrong-size pack icon

- Bedrock loads the pack anyway, so these can wait. See `CPACKICON` above for the fixes; do not hand-write a PNG.

### PRJINT101 - extraneous project files

- Files such as editor backups, OS metadata, or extra folders may block Marketplace readiness but usually do not stop the add-on from loading. Remove them only during a Marketplace polish pass.

### FORBFILE102/103/104 - file types and names Marketplace doesn't allow

- Marketplace naming rules can require lowercase, no spaces, or restricted characters. Do not rename working files or folders just to satisfy these rules unless the user asks for Marketplace readiness, because renames can break references.

## Recommendations (optional)

### MINENGINEVER, FORMATVER, ENTITYTYPE, ITEMTYPE - older versions

- The file uses an older `format_version` or `min_engine_version` than current Minecraft. Content still loads.
- Exception: a `format_version` lowered below what the file uses is a real bug, even though it's listed here. Minecraft reads each file by its `format_version` and ignores components that version doesn't know, so a downgraded block or item can lose its texture, name, light, or creative-menu entry. Suspect this when the user mentions downgrading, or when one block, item, or entity file is far older than the rest of the pack. Set it back to the version the pack's other files use (or the manifests' `min_engine_version`), and re-validate.
- `fix setnewestminengineversion` updates manifests, except behavior packs that have commands: `min_engine_version` also sets the command version they run at, so their finding says to update the commands and raise it by hand in the same change, then playtest them. The upgrade-content skill makes both changes together in a copy, when it can show the commands work the same. By hand, update the commands and raise `min_engine_version` in the same change, because the new syntax doesn't load at the old version, then playtest that copy. Update other files' `format_version` by hand only when upgrading, one file type at a time, and re-validate, since newer formats sometimes rename or restructure components.

## Running the CLI directly

You can call `npx -y @minecraft/creator-tools@latest validate -i <folder> --json` yourself (the JSON has `errors`, `warnings`, and `recommendations` totals and a `projects[].items[]` list), but three things trip people up:

- The CLI writes report files into an `out/` folder in the current directory, which clutters the user's project. Pass `-o <temp folder>` to avoid it.
- Check the exit code as well as the JSON: 0 is clean, 2 to 4 mean warnings, errors, or failed tests, and 5 means a processing error. A project whose validation fails can be missing from the JSON, so with exit code 5, don't treat the projects that are listed as the whole result.
- Those reports double as a cache: without `--force`, re-validating returns the earlier results, so your fixes look like they did nothing.
- Most entries are `testPass`, `info`, or `featureAggregate` rows, which are not problems.

The CLI also skips the `PACKUUID` and `PACKDEP` checks. The MCP server's `validateFile` tool checks one file and always validates fresh (it has no `--force` option); `validate-summary.mjs` gives a cleaner result for whole projects.
