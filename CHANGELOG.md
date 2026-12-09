# Changelog — @minecraft/creator-tools

All notable changes to the `@minecraft/creator-tools` npm package are documented below.

For the full commit history, see [Releases](https://github.com/Mojang/minecraft-creator-tools/releases).

---

## [0.23.1] (2026-12-09)

### Fixed

- **Large archives open in the web app in seconds again**: since 0.23.0, opening an archive with
  thousands of files in one folder could sit on "Loading…" for many minutes. Such archives now open in
  seconds.

---

## [0.23.0] (2026-12-06)

### Breaking changes

- **One-word render and export commands are removed**: the names deprecated in 0.22.0 are now
  unknown commands and exit with code 1, also for `mct help <name>`. The error names the grouped
  command to use instead, which takes the same arguments and flags. (`mct <name> --help` prints
  general help, as it does for any unknown command.)

  | Removed command                            | Use instead            |
  | ------------------------------------------ | ---------------------- |
  | `rendermodel`, `rm`                        | `mct render model`     |
  | `renderstructure`, `renstruct`, `renderst` | `mct render structure` |
  | `rendervanilla`, `rv`                      | `mct render vanilla`   |
  | `renderbatch`, `rb`                        | `mct render batch`     |
  | `exportaddon`                              | `mct export addon`     |
  | `exportworld`                              | `mct export world`     |

  Creator Tools 0.21.0 and later accept the grouped commands, so scripts can switch before upgrading.
  Scripts that read `--json` from `export addon` or `export world` should also expect the schema
  2.0.0 records that 0.22.0 introduced (see below).

- **`--json` prints one document for several projects**: with two or more projects (or worlds),
  `info`, `setup`, `export addon`, `export world`, `deploy`, `world`, and `add` used to print one
  JSON line per project (per world for `world`). They now print one document, so all of stdout
  parses as one JSON value: `{ "schemaVersion": "1.0.0", "command", "projectCount", "results", "failed" }`.
  Scripts that read multi-project output line by line should parse it once and read `results`. One
  project (one world for `world`) still prints its record on its own, unchanged and at the same
  point as before.
  - A single record never has `projectCount`, so that tells them apart. `projectCount` is how many
    projects were selected.
  - `results` has one entry per project attempted (per world for `world`), in order: the record
    that project prints on its own, with `project` added where the record doesn't name it (`info`
    records name it in `name`, and `setup` records in `projectPath`), and `"success": false` and
    `error` when the project failed; or `{ "project", "success": false, "error" }` when it failed
    without a record.
  - `failed` counts the entries with `"success": false`. An error that doesn't set an exit code
    (such as a missing project folder in `setup`) still counts, so `failed` can be more than 0 when
    the exit code is 0.
  - `add --json` records also gain `schemaVersion` and `command`. `fix --json` still prints its own
    document for any number of projects, now `{ "schemaVersion", "command", "fixes", "projectCount" }`.
    With several projects, a `fixes` entry whose project didn't complete gains `failed` (how many of
    its updates failed), or `error` without an `updatedCount` when it threw (how much it did isn't
    known), and `fix` still prints what was done when a later project throws.
  - Exit codes and stderr don't change. With no project matching `--psw`, a command still exits 1
    with the error on stderr and prints no JSON; one project with nothing to report
    (`setup --dry-run`, or `world` with no world) prints nothing, as before. With several projects,
    `setup --dry-run` now lists each one, with `"dryRun": true`.

- **MCP over HTTP needs a passcode, even from localhost**: `mct serve` now requires the update or
  admin passcode in an `mctpc` header on every MCP request to its endpoint (`/mcp`), because any
  program on your computer can connect to `localhost`. (Browsers' CORS preflight requests don't
  need it; they don't reach the MCP tools.) A request without a valid passcode gets status 401, and
  one with a read-only passcode gets 403: read-only passcodes can't use the MCP tools. The web UI's
  session token, as a cookie or a bearer token, doesn't count either. Choose a passcode when you
  start the server, and send it from your MCP client:

  ```bash
  mct serve --updatepc <passcode> -i <folder>
  ```

  In VS Code (`.vscode/mcp.json`):

  ```json
  {
    "servers": {
      "minecraft": {
        "type": "http",
        "url": "http://127.0.0.1:6126/mcp",
        "headers": { "mctpc": "${input:mctpc}" }
      }
    },
    "inputs": [
      {
        "id": "mctpc",
        "type": "promptString",
        "description": "Creator Tools passcode",
        "password": true
      }
    ]
  }
  ```

  In Claude Code: `claude mcp add --transport http minecraft http://127.0.0.1:6126/mcp --header "mctpc: <passcode>"`.
  To connect an agent on your own computer without a passcode, use `mct mcp`.
  `--mcp-require-auth` is still accepted, but has no effect.

- **MCP project tools stay inside `-i`**: when you start `mct mcp` or `mct serve` with
  `-i <folder>`, the `createProject` and `addItem` tools only create and change projects inside that
  folder, checking the path through links. They refuse names that are paths or contain `:` (pass
  `pear`, not `demo:pear`), a path with a `..` folder, a project that holds a hard-linked file or a
  link leading outside `-i` or to a network path such as `\\server\share`, and a project folder
  they can't read or that has too many entries to check. `mct serve` without `-i` refuses them.
  `mct mcp` without `-i` works as before. Other MCP tools that write files, such as `designModel`,
  aren't limited to `-i`.
- **Passcodes aren't printed in URLs**: `mct serve`, `mct view`, and `mct edit` no longer put
  their passcode in the URLs they print, so it doesn't end up in terminal, CI, or Docker logs.
  - Over HTTP, they give the address they listen on, such as `http://127.0.0.1:6126`, rather than
    `localhost`, which can lead to another program on your computer. Projects and settings that
    `serve`'s web UI saved in your browser at `http://localhost:6126` stay at that address; open it
    to export them.
  - `view` and `edit` still open your browser signed in. To sign in from another browser, open the
    address they print with `#tempPasscode=<passcode>` added, in a new tab.
  - A passcode they generate is shown on its own line only in an interactive terminal. Elsewhere,
    choose one: `--adminpc` for `serve` and `edit`, or `--fullropc` for `view`. The Docker images
    never show a generated passcode or their startup command, so set `MCTOOLS_ADMIN_PASSCODE`.
  - Server logs also hide passcodes from `?pc=` sign-in links.
- **Stricter project paths for MCP write tools**: `designModel`, `designStructure`, and
  `createMinecraftContent` now follow the path rules `renderProjectContent` already used. A project
  path can't contain a `..` folder, go through a symbolic link, or be a network (UNC) path such as
  `\\wsl.localhost\...`, so the folder written is the one named. On macOS, `/tmp` is a link to
  `/private/tmp`; the error names the resolved path to use instead. A `modelId`, `structureId`, or
  `createMinecraftContent` `namespace` that's a path (with `/`, `\`, or `..`) is refused.
- **Image tools and `upgradeContent` refuse a `..` folder anywhere in the path**: `writeImageFile`,
  `writeImageFileFromSvg`, `writeImageFileFromPixelArt`, and `upgradeContent` used to accept a path
  such as `textures/link/../x.png` when removing `link/..` left an allowed path, but the file system
  follows `link` first, so the file could be outside the allowed folder. Pass the path without `..`.
- **`createMinecraftContent` writes where you point it**: it used to write two folders up from any
  `outputPath` that held a `manifest.json`, into whichever pack was listed first there, which could be
  an installed pack in `com.mojang`. Given a pack inside a project's `behavior_packs/` or
  `resource_packs/`, it now writes that pack's type of content into that pack; given any other pack
  folder, or a pack with only the older `pack_manifest.json`, it asks for the project folder or a new,
  empty folder instead.
- **Design tools and pack folders**: when `designModel` or `designStructure` is given a pack folder
  (one with a `manifest.json` or `pack_manifest.json`) as `projectPath`, it still saves the model or
  structure, but not the editable design or a preview copy, which would ship inside the pack; the
  result says so. Pass the project folder that holds `behavior_packs/` and `resource_packs/` to keep
  them. `designModel` refuses a behavior pack folder, and `designStructure` a resource pack folder,
  instead of nesting a pack of the other type inside it. They also don't write into a pack whose
  manifest isn't valid JSON, and `designStructure` doesn't change a structure kept in a behavior
  pack other than the one exports package; move it into that pack to keep editing it.
- **Base64 ZIPs get the same path checks**: the `validateContent` MCP tool and share-link imports
  now reject a base64 ZIP with an unsafe entry path, as other ways of opening a ZIP already did.
  Uploads still return HTTP 422 with `ZIP_INVALID_PATH`, but the error no longer repeats the
  rejected path.
- **MCP tools no longer write through symbolic links in a project**: `designModel`,
  `designStructure`, and `createMinecraftContent` could follow a symbolic link (or Windows junction)
  inside a project and overwrite a file outside it, such as one a link in a cloned add-on pointed
  to, while reporting success. They now refuse a file or folder that's a link, leave it unchanged,
  and say which one. A design or preview copy that can't be saved for this reason is listed under
  Notes in the result. `designModel` and `designStructure` replace a hard-linked file instead of
  writing through it; `createMinecraftContent` leaves one as it is and says so. A `manifest.json`
  that's a link isn't followed either, and one that can't be read isn't treated as missing: these
  tools don't write into a project or pack that has one, or replace it, and don't save design or
  preview copies in a folder that has one.
- **Script build problems stop exports and deploys**: `mct export addon` and `mct export world` now
  exit with code 3 when a script imports a file that doesn't exist, as they already did for a
  syntax error, and `mct deploy` exits with code 1 when a project's scripts don't build, instead of
  reporting success. See _CLI exports and deploys of TypeScript projects include their scripts_
  below.
- **Exports and deploys refuse unsafe pack folder names and links**: `mct export world` and
  `mct deploy` exit 1 when a pack folder name they would write can't be a folder name everywhere,
  such as `..` or a name that ends in a dot. Deploys to a dedicated server also check the file and
  folder names inside packs and worlds. Deploys stop for a symbolic link in the destination, and
  network (UNC) destinations aren't supported.
  See _Deploys stay inside the folder you deploy to_ below.
- **`createMinecraftContent` refuses some input it used to accept**: a `namespace` that can't be used
  in identifiers, such as `minecraft`, an entity ID that starts with `block.`, or a model identifier
  that another model in the resource pack already defines now stops the call, and a `lever` block
  that couldn't switch is no longer generated. See _`createMinecraftContent` writes what you ask for_
  below.

### Changed

- **`renderProjectContent` keeps only the 20 newest previews**: each preview is still saved under
  `<project>/.mct/previews/`, but the tool now removes its older previews there, so iterating on a
  model no longer leaves hundreds of large PNGs in the project. Only the tool's own previews are
  removed; `designModel`'s and `designStructure`'s previews and other files in that folder are left
  alone. Removal is best effort, at most 200 files per save, so a file that's in use or a large
  backlog is removed by later saves. Pass `save: false` to get the image without saving a copy (the
  result then has no `previewImagePath`), for example when the user doesn't want files written to
  the project. Because the tool now removes files, it's marked `destructiveHint: true`, so MCP
  clients that approve non-destructive tools automatically may ask before running it.
- **Item icons in the agent skills**: skills that add items now share one set of icon rules: a
  16x16 transparent PNG with one centered, outlined, shaded silhouette, wired through
  `item_texture.json` and previewed with `renderProjectContent`, instead of a placeholder.
- **Smaller install**: the npm package no longer includes source maps or the desktop app's Electron
  bundle, which the CLI, the MCP server, and the web UI never load. Built from the same source, it's
  about 12 MB (27%) smaller to download and 66 MB (35%) smaller on disk, so
  `npx @minecraft/creator-tools` downloads less the first time and after each update. Error stack
  traces still name the function, because the CLI bundles aren't minified. The `.tgz` attached to
  each GitHub release is now the same file that npm publishes.

### Fixed

- **CLI exports and deploys of TypeScript projects include their scripts**: `mct export addon`,
  `mct export world`, and `mct deploy` printed the compiled script bundle to the terminal instead of
  putting it in the pack. So the `.mcaddon`, `.mcpack`, or `.mcworld` had an empty `scripts/`
  folder, the add-on's scripts didn't run in the game, the command still reported success, and
  `--json` output didn't parse. Now the pack gets the compiled entry script that its manifest names,
  such as `scripts/main.js`, and the bundle no longer goes to the terminal; build warnings are still
  shown on stderr. Files an earlier build left in `dist/scripts/` are no longer copied into the pack.
  0.21.0 and 0.22.0 are affected; projects with only JavaScript scripts, and the web app, aren't.
  - Imports resolve the way TypeScript resolves them: a relative import in a subfolder, such as
    `./b` in `scripts/lib/a.ts`, finds `scripts/lib/b.ts` instead of a file in `scripts/`; `./lib`
    finds `scripts/lib/index.ts`; and `./state` and `./state.js` are one module, not two copies.
    `@minecraft/vanilla-data` is now bundled, since the game doesn't provide it. This applies to the
    web app too.
  - When the scripts don't build, because of a syntax error or an import of a file that doesn't
    exist, these commands now fail and list each problem, with its file and line when it has them,
    such as `scripts/main.ts:3:1: Expected ")" but found "const"`. An import of a missing file used
    to give a pack whose scripts don't work; the exports now exit with code 3 for it, as they already
    did for a syntax error. `mct deploy` used to report success in both cases; it now exits 1, and
    with `--json` its record has `"success": false` and the `error`. A behavior pack that has its
    script entry itself, such as `behavior_packs/<pack>/scripts/main.js`, keeps it when `scripts/`
    has no source for it.
- **Deploys stay inside the folder you deploy to**: a pack whose folder name is `" .. "` (with
  spaces), in a ZIP uploaded to `mct serve` or an MCP session for example, could be deployed one
  level above a dedicated server's `development_behavior_packs` folder.
  - Deploying to a dedicated server and `mct deploy` now refuse a pack whose folder or file name
    can't be used as a folder name everywhere, such as `..`, a name with `/`, `\` or `:`, one that
    ends in a dot or a space, one over 255 bytes, or one Windows reserves, such as `CON`. The error
    names it, so you can rename it; `mct serve` returns it with status 422.
  - A project's or world's own name can be anything: where a deploy or a world backup names a
    folder after it, it uses a safe version of the name.
  - Deploys also stop with an error instead of writing through a symbolic link (or Windows
    junction) in the destination; a dedicated server checks its pack and world folders before it
    changes them. The links Creator Tools makes to cached packs in a server's pack folders are kept.
  - For `mct deploy retail` and `preview`, a `com.mojang` folder that is itself a link still works,
    and so do `development_behavior_packs`, `development_resource_packs`, and `minecraftWorlds`
    folders moved to another drive with a link; other `mct deploy` destinations can't be links,
    including the `--server-path` of `mct deploy server`. A dedicated server that Creator Tools runs,
    such as for `mct serve`, can be in a folder that's a link, but its `development_*_packs`,
    `worlds`, and `worlds/defaultWorld` folders have to be real folders.
  - Network (UNC) paths aren't supported as deploy destinations; use a drive letter.
- **`createMinecraftContent` writes what you ask for**: food `saturation` is written as the number
  you give, instead of the string `"custom"`, and food plays the eating animation. Item, block, and
  entity `displayName`s show in the game, through `texts/en_US.lang` (and `minecraft:display_name`
  for items and blocks), instead of raw keys such as `tile.demo:lamp.name`. The `lever` block trait
  makes a lever that switches on and off when used and powers redstone while it's on, through a
  script custom component, instead of the removed `minecraft:on_interact` trigger and a model that
  didn't exist; it needs Minecraft 1.21.120 or later. Shaped and shapeless recipes get their
  `unlocksWith` items as `unlock`. Input the tool doesn't generate, such as a block's `geometry`, an
  item's `events`, or a field the schema doesn't know, now gets a warning instead of being dropped
  silently. A `lever` block that also has a trait that would keep it from switching
  (`redstone_signal`, or a shape such as `slab` or `door`) is no longer generated, and the warning
  names the trait to remove; a recipe that makes it says so too. A
  `namespace` that can't be used in identifiers, such as `minecraft`, or an entity ID that starts
  with `block.`, which is kept for block models, is refused before anything is written, and so is
  content whose model would reuse an identifier that another model in the resource pack already
  defines. The command bar's `/add` and the content wizard get the same fixes, and show the
  warnings.
- **Adding content to a project keeps it working**: `createMinecraftContent` now adds to an existing
  project's manifests instead of replacing them, so pack names, descriptions, comments, script
  modules, and dependencies are kept, and the behavior pack depends on the resource pack's actual
  UUID and version. A behavior pack manifest that isn't valid JSON stops the call before anything is
  written. Files that already exist are kept, and the result lists them; one it would add to but
  that's hard-linked to another file is left as it is and listed under "Not written". When generated
  blocks need a script and your project has its own script entry, the tool tells you the import to
  add instead of changing your code. Pack-wide catalogs such as `terrain_texture.json` keep your
  entries when content is added again. The command bar's `/add` and the content wizard also link the
  behavior and resource packs they create, so the game loads what they add, no longer replace an
  existing `terrain_texture.json` or `item_texture.json`, and report a file they couldn't read or
  save, such as a pack manifest or the script entry, as an error instead of success; a file they
  couldn't read, or one whose name (or folder's name) differs only in case from the one they'd
  write, such as `Texts/` for `texts/`, is left as it is.
- **`validate --json` on several projects accounts for every project**: a project whose validation
  didn't finish, such as a worker that exits or a cached report that isn't valid, is listed in a new
  `failures` array, `[{ "project", "error" }]`, instead of being left out while the other projects'
  results are kept; without such a project, there's no `failures`. With several projects, the
  results are also printed when saving the aggregated reports (with the `aggregate` argument)
  fails, which still exits 1. One project's document keeps its shape, but a worker result that
  isn't valid now gives that document and exit code 5, with the cause on stderr, instead of exit
  code 1 and no JSON; and a processing error is reported on stderr with `--json` too.
- **TypeScript editing no longer stops with "Could not find source file"**: opening a TypeScript
  file in a project that lists a script with no content, such as one left behind by renaming a
  script, no longer shows "Something went wrong". If a TypeScript file can't be compiled, the
  status area now says that its compiled JavaScript in `lib/scripts` may be out of date.
- **`--fullropc` works**: the full read-only passcode option (`--fullropc`,
  `--full-readonly-passcode`) was ignored. `mct serve`, `mct view`, and `mct passcodes` now use it.
- **Project backups restore properly**: uploading the zip from **Download project backup (.zip)**
  on the home page now brings back each project in it as its own project, under its own name (with
  a number added when you already have a project by that name), instead of one project with
  everything nested in folders that couldn't export a `.mcaddon` or a world ("the project's scripts
  could not be built"). Backups made with earlier versions restore the same way while they keep
  their `mctbackup.<date>.zip` name, and so do a backup that was unzipped and zipped again and a zip
  of a single project folder. If an older backup still opens as one project, unzip it and import the
  projects or packs separately. Projects named "test" are no longer left out of backups.
- **TypeScript source stays out of downloads**: `.mcaddon` and world downloads no longer put `.ts`
  files in the behavior pack. This happened to projects restored from a backup, projects opened
  from a folder that already had `dist/` or `lib/` build folders, and projects whose root folder is
  a behavior pack. Building the first two no longer writes `.js` files into their `scripts/` folder.
- **Valid subpacks no longer get a false JSON warning**: `mct validate`, the MCP validation tools,
  and the Project Inspector (on the web, in the desktop app, and in VS Code) flagged every subpack in
  a resource pack manifest with "Structure issue ... object value found, but a string is required"
  (`JSON114`), even though `folder_name`, `name`, `memory_tier`, and `memory_performance_tier`
  entries are what Minecraft expects. Subpacks are now checked as objects, so `JSON114` only reports
  real mistakes, such as a subpack written as a plain string or a `memory_performance_tier` above 5.
  The JSON editor on the web and in the desktop app no longer underlines valid subpacks either.
- **Design files no longer end up in a pack that ships**: when a folder above the project had a name
  such as `design-model-run`, `resources`, or `my_rpg`, Creator Tools could mistake one pack for
  another. `designModel` and `designStructure` then saved their design files inside the behavior pack,
  where `mct export addon` shipped them, or put new content in the wrong pack. Packs are now told apart
  by their manifest and by folder names inside the project only (a resource pack in a folder named
  `visual_bp_assets` is a resource pack, for validation and export too), a pack the game loads is never used
  for design files (even one in a folder named, say, `design-assets/`), and packaged copies saved in
  the project (such as `dist/packages/*.mcaddon`) no longer take the place of the project's own packs.
  Design files go to `design_packs/`, never into an archive.
- **`createMinecraftContent` keeps existing catalog entries**: it replaced a `terrain_texture.json`,
  `item_texture.json`, `blocks.json`, or sound catalog that had a comment or trailing comma, or that it
  couldn't read, with only its new entries. It now reads them the way it reads manifests, and lists
  one it can't read or parse under "Not written" instead of replacing it.
- **`designModel` keeps each model's design with that model**: designing `beetle` in a project that
  already had `glow_beetle` could save the new design over `glow_beetle`'s.
- **`mct validate` warns about deprecated components**: a block, entity, or item that uses a component
  Minecraft marks deprecated, such as the block `minecraft:on_interact`, now gets a warning that names
  the component, instead of passing validation while the component does nothing in the game. For
  Holiday Creator Features block event components, the warning names the script custom component
  event to use instead (for example, `onPlayerInteract`). The list of deprecated components comes
  from the game's own JSON schemas, and a component is flagged only in content whose format version
  is at least the one it was deprecated in, or, for Holiday Creator Features components, in a pack
  whose `min_engine_version` is 1.21.20 or later, where they no longer run. These are warnings, not
  errors.
- **Validating a behavior pack folder that only has `blocks/` or `items/`**: `mct validate` no longer
  reports that no pack manifest was found, or that the pack's `manifest.json` is a loose sound
  definition, when you validate a behavior pack folder whose only content is blocks or items and
  whose name doesn't say it's a behavior pack. Creator Tools now reads the manifest's `data` module
  to recognize the pack.
- **Textures your scripts show no longer count as unused**: `mct validate` no longer warns "Texture
  does not have any items in this pack that are using this" (UNLINK) for a texture that a script
  names by its path, such as a form button icon in
  `new ActionFormData().button("Shop", "textures/menu/shop")`. Validation looks for texture paths
  written out in full in the script's code, in the resource packs that load with the script. It
  doesn't count a path in a comment, or one the script builds as it runs, such as
  `"textures/menu/" + name`.
- **Range boxes in the visual editor keep your add-on valid**: the "Random number between" boxes,
  such as Attack Interval on Target Nearest Enemy (`minecraft:behavior.nearest_attackable_target`),
  now show the values already in your file and save them in the same shape, whether that's
  `[min, max]`, `{ "min", "max" }`, or `{ "range_min", "range_max" }`; a single number stays a
  number until you edit it. Editing an `attack_interval` of `{ "min": 1, "max": 3 }` used to show 0
  and 100 and save `[4, null]`, which Minecraft 1.26 rejects. A new value, or an edited single
  number, for a range that format 1.26 requires as `{ "min", "max" }`, such as `attack_interval`,
  timer `time`, or jump delay, is saved in that shape. Decimals such as 0.5 can be typed into
  decimal ranges, and an entry that isn't a usable number (a whole number, for whole-number ranges)
  is flagged and never saved.
- **Switching mobs or states no longer edits the previous one**: after you edited a component on
  one mob and then selected another mob, or another state of the same mob, the Components tab could
  show the first one's values and save them over the second one's component.
- **Renaming a block renames it consistently**: renaming a block in the project now also renames its
  identifier, its `blocks.json` entry, the textures named after it, and its name translation,
  instead of only moving its file. The block's file name matches its new identifier. Textures that
  other blocks use or that share a vanilla texture's name, a display name you wrote yourself, and
  copies of your packs saved in the project (such as backups) are kept. When other JSON files in
  your packs, such as loot tables, recipes, features, or UI files, or the block's own custom
  components, use the block or its name translation, the rename is refused and lists them: update
  or remove those uses, rename the block, then point them at its new identifier. A rename is also
  refused, and changes nothing, when another block, an item, a `blocks.json` entry, or a
  translation already has the new name, another block shares the identifier, or the block is
  inside an archive, has other copies (such as variants), or is in a pack folder for a specific
  Minecraft version. The block keeps its namespace, and texture image files keep their names.
  Scripts, `.mcfunction` files, structures, and blocks already placed in worlds still use the old
  identifier.
- **New blocks no longer bring the sample's other blocks**: a block added from a gallery template,
  such as Solid Cube Block Starter, no longer adds `blocks.json`, texture, and translation entries
  for the sample's other blocks (such as the crate), and its display name comes from the name you
  give it instead of the template's, such as "Simple Cube".
- **Renaming files in browser storage no longer loses them**: in a project stored in the browser,
  renaming a script or other file and then closing or reloading the page before saving brought the
  file back under its old name with no content, and the renamed file was gone. Renames, including
  ones from the file view, now save right away, and if one can't finish, the file keeps its old name
  and content. A renamed item no longer shows up twice in the project list, and renaming or
  deleting an item now saves the project's item list too, so reopening the project doesn't bring the
  old name back.
- **A failed save says so**: when saving a project fails, the status area now says why, instead of
  staying on "Saving project".
- **Projects made in another browser tab stay listed**: with Creator Tools open in more than one
  browser tab, saving the project list in one tab could drop projects another tab had created, and
  two tabs could create projects with the same name. Each tab now keeps the projects the others
  add, and each new project gets its own name and folder.
- **Renaming a project sticks**: the Name in Project Settings is saved, so the project keeps its new
  name after you reopen it, the home page lists it under that name, and downloads and exports such
  as the `.mcaddon` are named after it. Name and Title are now separate: typing a name no longer
  changes the Title, which is the pack name Minecraft shows. A project opened from or saved to a
  folder on your device is named after its folder, so its Name can't be changed there.
- **Project version reaches your packs**: the Version in Project Settings is written into the
  `header.version` of the behavior and resource pack manifests that exports ship, so Minecraft sees
  an updated pack as newer than the copy it already has. References to those packs that pointed at
  the old version move to the new one: dependencies, such as the behavior pack's dependency on the
  resource pack, and the pack lists of worlds in the project. A version change that can't be
  applied to both packs, such as when one is inside an archive or its manifest isn't valid JSON, is
  refused and changes nothing. The version is applied when you leave the version fields or press
  Enter, and a cleared field no longer snaps back to a default while you type.
- **The desktop app saves text containing `|` in full**: some text files the desktop app saved, such
  as project settings with a `|` in a name or description, were cut off at the first `|`.
- **A pack archive in a project no longer hides unused textures**: with a pack archive saved in a
  project, such as an exported `.mcpack` or the packs an `.mcaddon` brings, validation could count
  the project's other files as part of that archive's pack. Textures and sounds that nothing uses
  then weren't reported (`UNLINK191`), other checks that look at where a file is in its pack, such
  as which vanilla textures a pack overrides, skipped those files, and the project's own
  `sound_definitions.json` could be reported as a second one in the archive's pack (`SNDSDEF101`).
  Validation now finds the pack that holds each of those files.
- **A subpack tier outside 0–5 no longer stops texture checks**: a resource pack subpack with a
  `memory_performance_tier` such as 6 or -1 made validation stop the texture check with an internal
  error (`TEXTUREIMAGE500`), so the pack's texture memory budgets weren't checked and its minimum
  performance tier came out as 0. Creator Tools now reads `memory_performance_tier` the way
  Minecraft does for a manifest with `format_version` 1 or 2: a whole-number tier above 5 counts as
  5 and one below 0 as 0, and a tier that isn't a whole number counts as 0 unless the subpack has a
  whole-number `memory_tier`. Texture budgets and the minimum performance tier follow that tier,
  and the manifest still gets a warning for the value.

## [0.22.0] (2026-12-04)

### Breaking changes

- **One-word render and export commands are deprecated**: they still work in this release, exactly
  like the grouped commands, but print a deprecation warning to stderr. They'll be removed in
  0.23.0, so switch scripts and tools to the grouped commands now. Help no longer lists them.

  | Deprecated command (removed in 0.23.0)     | Use instead            |
  | ------------------------------------------ | ---------------------- |
  | `rendermodel`, `rm`                        | `mct render model`     |
  | `renderstructure`, `renstruct`, `renderst` | `mct render structure` |
  | `rendervanilla`, `rv`                      | `mct render vanilla`   |
  | `renderbatch`, `rb`                        | `mct render batch`     |
  | `exportaddon`                              | `mct export addon`     |
  | `exportworld`                              | `mct export world`     |

- **Export JSON records are schema 2.0.0**: `mct export addon --json` and `mct export world --json`
  (and the deprecated one-word forms) report `schemaVersion` `"2.0.0"` with `command`
  `"export addon"` or `"export world"`, instead of `"exportaddon"` or `"exportworld"`.
- **`mct set` is gone**: the command was disabled and only printed an error. It now fails like any
  unknown command, still with exit code 1.
- **Deploy targets `mcuwp` and `mcpreview` are gone**: use `retail` and `preview`, which deploy to
  the same folders. `mct deploy mcuwp` and `mct deploy mcpreview` are now treated like any other
  folder name: without a folder by that name, they list the valid targets and exit with code 1.
- **MCP image tools don't overwrite files**: `writeImageFile`, `writeImageFileFromSvg`, and
  `writeImageFileFromPixelArt` now create a new file and refuse a path that already exists or goes
  through a symbolic link, leaving the existing file unchanged. Choose a new, unused output path.
- **Forbidden-file checks match whole paths, as warnings**: `mct validate` now checks the blocked
  names it always listed against whole, case-insensitive path segments within each pack, so it
  finds files such as `contents.json`, `ui/mcoin.png`, `credits/end.txt`, and a `shaders/` folder,
  but not `foo_contents.json` or a pack folder that happens to be named `shaders`. In the default
  validation suite these findings (`FORBFILE`) are now **warnings**, so a project that ships one of
  these files still validates.
- **`content/` counts as the content root**: the content size limit (`CONTENT_SIZE_EXCEEDED`) now
  treats a lowercase `content/` folder like `Content/`.
- **`mct validate` output**: errors now go to stderr, while warnings and suggestions go to stdout.
  The `--json` format is unchanged. See _Actionable validation output_ below.

### Added

- **`mct upgrade`**: upgrades add-on packs to a newer stable Minecraft version in a separate copy.
  It raises engine, format, and script module versions, and rewrites old commands in functions and
  in structures' command blocks where that's safe. It never changes the input, holds back a pack
  whose commands can't be rewritten safely, and writes a report of what changed and what to
  playtest. Run `mct upgrade --list` for the upgrade areas and target versions.
- **`upgradeContent` MCP tool**: runs the same upgrade from an agent, with an `upgrade-content`
  skill that explains when to use it and what to playtest.
- **Skin rendering**: `mct render skin` renders one skin from a skin-pack project to an image, and
  `mct render skinpack` renders every skin in a skin pack's catalog in one browser session.
- **Transparent render backgrounds**: `--environment transparent` renders a model, structure, or
  vanilla content without a sky or ground, on a transparent background.
- **`renderProjectContent` MCP tool**: renders content that's already in a
  project to an image, so agents can see what they made without Minecraft: a
  mob (from its client entity's geometry and texture), an attachable, a block
  (its geometry with its `material_instances` or `blocks.json` textures), an
  item's inventory icon, a `.mcstructure`, or any `.geo.json`. It works on
  Windows, macOS, and Linux, saves each image under
  `<project>/.mct/previews/`, and lists the files it used and anything that's
  missing. From a file with several geometries it draws only the one the
  content uses, including the bones an older 1.8.0 geometry inherits from its
  parent. When the headless browser can't start or a sandbox blocks its local
  port, it returns a tool error instead of stopping the MCP server. Like the
  image tools, it refuses paths with `..` or through symbolic links and reads
  only files inside the project folder.

- **More agent skills**: `add-script` (gameplay logic with the Script API), `override-vanilla`
  (changing what vanilla mobs drop, where they spawn, and vanilla recipes, trades, and loot),
  `particles` (particle effects wired to blocks, items, mobs, and events), `preview-content`
  (rendering existing content to an image without Minecraft), and `upgrade-content`. The existing
  skills were revised, too.
  `mct skills` lists them, and the MCP server serves them through `getSkill`.

### Changed

- **Actionable validation output**: `mct validate` groups findings by file and severity,
  shows totals without double-counting failed checks, and surfaces previously hidden warnings
  and suggestions. Color-coded labels, spacing, and wrapped messages improve readability.
  It lists confirmed report and index locations; `--quiet` keeps the summary and errors.
  Errors go to stderr, while warnings and suggestions go to stdout; `--json` is unchanged.
  Report-write failures retain exit 5 with a stderr diagnostic, even with `--warn-only`.
  When successful writes cannot be confirmed,
  artifact status is reported as unknown/partial rather than claiming no files were written.
- **MCP session tool descriptions**: `createMinecraftSessionWithContent` and
  the other Minecraft session tools now say that they run Bedrock Dedicated
  Server, which needs Windows or Linux, and point to `renderProjectContent`
  for seeing what content looks like.
- **`mct render` file matching**: `render model`, `render batch`, and
  `render structure` now prefer an exact file name over a longer one that
  contains it (`mob.geo.json` no longer finds `big_mob.geo.json` first), and
  among equally good matches, the file closest to the project folder.
- **Preview Bedrock knowledge**: the Minecraft Preview data that language support and validation
  use is updated to 1.27.0.20.
- **Translations**: updated user interface translations.
- **Welcome splash**: running `mct` with no command in an interactive terminal shows a short Mojang
  Studios splash instead of the full help. `mct help` still prints the full help.

### Fixed

- **Models are no longer drawn as mirror images**: model previews, `mct render model`, `batch`,
  `skin`, `skinpack`, and `vanilla`, and the `renderProjectContent` MCP tool showed every model
  reversed left to right. Text on a skin read backwards, and a front view put the right arm on the
  right of the image. Models now render as they do in game, including rotated bones and cubes and
  each face's texture orientation. Side and three-quarter views still look from the model's +X
  (east) side, so models in those images now face the other way. Manifest
  `cameraX`/`cameraY`/`cameraZ` positions are unchanged scene positions, so they can now show a
  model's other side.
- **`full_block_v1` blocks are full blocks**: blocks whose `minecraft:geometry` is
  `minecraft:geometry.full_block_v1`, which `mct upgrade` writes for format 1.26.0 and later, are
  shown as full blocks in the block editor and in previews, instead of as missing custom geometry.
- **Missing pack icons are warnings**: `mct validate` now reports a pack without a `pack_icon.png`
  (`CPACKICON101`) as a warning instead of an error, because Minecraft still loads the pack and
  shows a default icon. Add a real icon before sharing the pack.
- **Fewer false validation errors**: `mct validate` no longer flags these add-ons that load fine
  in the game. A loot table or recipe that names a block from its own pack, or from a pack that
  always loads with it (one it depends on, or one its world applies), no longer gets "Link to
  item type is not found" (UNLINK), because every block also exists as an item. A packaged copy
  of the add-on saved in the project, such as an `.mcaddon` of `.mcpack` files next to the packs
  or an `.mcpack` inside a pack's folder, no longer causes "Packs must have exactly one manifest"
  (CHKMANIF) or "multiple manifests detected" (PRJINT); the packs in the archive are validated on
  their own, and the rest of the manifest checks run again. JSON files in Creator Tools' own
  `design_packs/` and `.mct/` folders at the project root, such as editable model designs, are no
  longer reported as unknown JSON (UNKJSON).
- **More false validation errors fixed**: worldgen subfolders in a behavior pack are no longer
  treated as creator folders by the add-on checks, and resource pack animations with
  `format_version` `1.8.0` are accepted.
- **`mct fix` no longer raises `min_engine_version` for behavior packs with commands**: a pack's
  `min_engine_version` also sets the command version its functions run at, so raising it could
  break the pack's commands. `mct validate` no longer suggests the fix for these packs, and the fix
  leaves them unchanged with a warning; use `mct upgrade`, which rewrites the commands too.
- **HTML validation reports keep pack text inert**: pack names, descriptions, paths, and messages in
  a saved HTML report can no longer run as script, and the report only runs its own scripts.
- **`mct serve` and `mct mcp` retry failed vanilla downloads**: they download Minecraft's vanilla
  packs as they need them. When a folder or file in them couldn't be downloaded, for example without
  a network, it stayed missing until the server restarted, even after the network came back: `add`
  kept saying it couldn't download the template, and other features that read vanilla content saw
  none. A folder or file that fails to download because of a network error, a timeout, or a server
  error is now requested again the next time it's needed, five seconds later at the earliest. Ones
  that downloaded, or that the server doesn't have, still aren't requested again.
- **MCP `addItem` no longer reports success when it can't download a template**: without a
  network, adding a template that's downloaded, such as the `allay` entity, replied "Additional
  items were added." but copied none or only some of its files, and could leave empty packs
  behind. `addItem` now returns an error before it changes anything, and says it couldn't
  download the template.
- **MCP server keeps working when its local port is taken**: when another process holds the port,
  the MCP server and its tools keep running instead of failing.
- **Adding gallery content keeps your project's files**: adding an item from the gallery keeps the
  project's existing `.lang` entries, catalog headers, and namespace instead of replacing them.
- **The project dashboard exports a real `.mcaddon`**, and its validation progress bar hides as
  soon as validation finishes.
- **Saving in the web app**: saves no longer overlap after moving a folder, which made Chrome reject
  them, and picked files are read as soon as they're picked, so Chrome on Android no longer fails to
  read a picked file when creating a project.

## 0.16.2 – 0.21.0

Changes released after 0.16.1, through 0.21.0 (2026-04-06 to 2026-11-06).

### Added

- **Skills in the MCP server**: `mct mcp` now serves agent skills for creating
  mobs, items, and blocks, designing models, debugging add-ons, and running
  `mct` commands. They match the installed version. Agents get them through
  the new `getSkill` tool, which lists the available skills.
- **`mct skills` command**: lists the same skills and prints one
  (`mct skills <name> [file]`, with `--json` for machine-readable output), and
  `mct --help` now names them, so agents that only use the command line can
  find them too.

### Changed

- **Render and export commands are grouped by task**: render with `mct render model`,
  `mct render structure`, `mct render vanilla`, and `mct render batch`, and package with
  `mct export addon` and `mct export world`. They take the same arguments and options as the
  commands they replace. `mct help render` and `mct help export` list them.
- **Inspector view**: PASSED rule rows are now hidden by default. Errors,
  warnings, and recommendations remain visible. To show passed rows again,
  toggle the "Passed" filter chip at the top of the Inspector panel.
- **Format on save**: now OFF by default. Hand-formatted JSON (compact arrays,
  inline component groups, comments) is preserved on save. To re-enable
  auto-format on every save, open the Settings panel and turn on
  "Format JSON and script on save".

### Fixed

- **`mct fix` saves its changes**: `setnewestminengineversion` and `setnewestformatversions`
  printed "Updated N …" but never wrote the files. They now save each manifest they update, count
  only files that were written, keep the manifest's comments, and never lower a version that's
  already newer than the target. In `format_version` 3 manifests, which require strings, they
  write the version as a string (`"1.26.50"`). Manifests that can't be parsed are left untouched,
  and `--dry-run` still writes nothing. **Exit code change:** when these fixes can't determine the
  target version or can't save a file, `mct fix` now lists what changed and what failed and exits
  with code 1 instead of 0.
- **Render commands no longer wait for Edge's updater**: after rendering with Microsoft Edge,
  `mct` could wait for Edge's updater to finish before it exited, because the updater keeps the
  browser's output open. On macOS, a long `mct render batch` could take several seconds longer,
  or exit 1 with "Timed out while trying to close renderer." even though it wrote every image.
  Render sessions no longer start the browser's updater, and closing the browser now finishes once
  the browser itself has exited, even if a process it started is still running. That process
  isn't stopped.
- **Render commands no longer leave empty temporary folders**: each time `mct` started a browser
  to render, in the render commands or for `mct mcp` previews, it left two empty folders
  (`playwright-artifacts-*` and `playwright_chromiumdev_profile-*`) in the temporary folder for
  each browser it tried that isn't installed, such as Google Chrome on a computer that only has
  Microsoft Edge. It now skips browsers that aren't installed, so it doesn't create those
  folders. It tries browsers in the same order as before, and successful renders are unchanged.
- **`--dry-run` safety**: commands that don't support `--dry-run` now stop before doing
  anything and exit 1 with "`mct <command>` doesn't support --dry-run yet, so nothing was
  changed." Previously most commands ignored it and made real changes. Without `-o`, some
  wrote into the project folder, and the `docsgenerate*` commands deleted its contents.
  `fix`, `setup`, `export addon`, and `render vanilla` still support it. `add`, `render model`,
  and `render batch` supported it only in part, so they now reject it too. With `--dry-run`,
  the output folder (`-o`) is no longer created, and passcode flags aren't saved. Without
  `-i`, `fix --dry-run` now names the projects in `-o` (`./out` by default), which a real
  run changes, instead of the current folder's project.
- **Render commands no longer hang when a page never loads**: when a render page never finished
  loading, for example because the local render server didn't respond, `mct render model`,
  `mct render structure`, and `mct render vanilla` with one item could hang after the timeout
  instead of failing. They now fail with the timeout error and exit 1. Before closing the page,
  `mct` waits at most a second for it to release its scene. Timeout values and successful renders
  are unchanged.
- **No more stray `./out` folder**: commands that don't write to the output folder, such as
  `version`, `info`, `mcp`, `eula`, `passcodes`, `setup`, `serve`, and the render commands,
  no longer create an empty `./out` in the current folder (or in your project, when run from
  it), and the `mct` header line no longer names an output folder for them. Neither do `add`,
  `create`, `fix`, `view`, and `edit` given `-i` or `--if`. Commands that write reports or
  packages there, such as `validate` and `export addon`, still write them to `./out` by default.
  Without `-i`, `add`, `create`, `fix`, `view`, `edit`, and `world set` still use `./out` as
  before.
- **Interrupted commands no longer exit 0**: when Ctrl+C (SIGINT) or SIGTERM stops a command
  that runs to completion, such as `mct validate`, `mct` now exits with code 130 (SIGINT) or 143
  (SIGTERM) once its shutdown finishes, and no longer prints "Graceful shutdown complete.".
  Before, it exited 0, so scripts and CI treated an interrupted run as a success, and after
  Ctrl+C, `mct validate … && next-step` ran `next-step`. **Exit code change:** interrupted
  one-shot commands exit 130 or 143 instead of 0. Servers that you stop with Ctrl+C or SIGTERM
  (`serve`, `dedicatedserve`, `view`, `edit`, and `mcp`) still exit 0.
- **MCP EULA check**: `createProject`, `addItem`, and `createMinecraftSessionWithContent`
  now return an error asking the user to run `mct eula` when the Minecraft EULA hasn't been
  accepted. Previously `createProject` reported success without creating any files.
  Accepting in another terminal takes effect without restarting the MCP server.
- **Server API commands**: `mct serve`'s HTTP API for tool commands (`/api/commands`, which
  `mct edit` also offers) now runs only the commands that opt in to it: `add`, `create`,
  `script`, and `server`. It no longer lists the others, such as `deploy`, `remove`, and
  `rename`, and returns 404 for them. `create` and `add` there now fail with HTTP 451 and say how
  to accept the Minecraft EULA when it isn't accepted, instead of creating a project. The API
  also refuses file and folder paths, such as `create`'s `output` folder, `server`'s `project`
  folder, and names or creators like `../folder`, `C:temp`, `CON`, or ones with control
  characters, and flags that a command doesn't have or that have the wrong type of value.
  Projects are created only in the server's projects folder. `add` now checks its input before
  it creates a starter project, so a failed `add`, through the API or the command bar, no longer
  leaves a new project behind.
- **`add` no longer reports success when it can't download a template**: without a network,
  adding a template that's downloaded, such as an entity with `mct add allay`, or `add entity`
  through `mct serve`'s API or the command bar, said it added the content but wrote nothing, and
  could leave an empty resource pack or a new starter project behind. `add` now fails before it
  changes anything, and says it couldn't download the template and to check your internet
  connection. With `--offline` or `--isolated`, `mct add` says to run it without them.
  **Exit code change:** `mct add` exits 1 instead of 0 when it can't download the template.
- **`mct eula` consent**: `--yes` and `--json` no longer accept the Minecraft
  EULA. Accept it with `mct eula --accept`, by setting the
  `MCTOOLS_I_ACCEPT_EULA_AT_MINECRAFTDOTNETSLASHEULA` environment variable to
  `true`, or by answering yes at the prompt. Scripts that relied on
  `mct eula --yes` or `mct eula --json` to accept it now exit 1 with
  instructions.
- **Commands no longer skipped**: `mct` used to do nothing and exit 0 when any argument
  contained `jest`, `mocha`, or `vitest` (for example, `mct validate -i ./my-jest-addon`), or
  when `NODE_ENV` was `test`, which Jest and Vitest set by default. A validation step in CI
  could pass without checking the add-on. `mct` now always runs the command.
- **Clean machine output**: with `--json`, and in `mct mcp`, stdout now holds only the JSON
  document or the MCP protocol messages. `mct validate --json` no longer prints validation log
  lines before the JSON, and no longer cuts the JSON off when stdout is a pipe and validation
  finds problems. When the reader stops early, as `| head` does, `--json` commands now exit with
  their own exit code instead of 1. The `--debug` notice ("Using debug mode.") and `mct mcp` log
  messages go to stderr.
- **MCP over HTTP checks Host and Origin**: `mct serve` now checks the `Host` and `Origin`
  headers of requests to its MCP endpoint (`/mcp`), as the MCP specification requires for
  local servers, so web pages open in your browser can't call MCP tools. Requests must be
  addressed to `localhost`, `127.0.0.1`, or the server's domain, on the port it listens on.
  When `serve` listens on every interface (`0.0.0.0`, as in Docker), remote clients can use any
  address but must send a passcode, as before.
  Browser requests must come from the server's own origin, or from a configured CORS origin
  with a passcode. MCP clients that connect to `http://localhost:<port>/mcp` aren't affected.
- **No MCP endpoint on temporary servers**: `mct view`, `mct edit`, and the render commands
  no longer serve MCP tools at `/mcp` from the web servers they start. Use `mct mcp`, or
  `mct serve` for MCP over HTTP.
- **No prompts without a terminal**: `mct create`, `mct add`, and `mct eula` now prompt only
  when stdin and stdout are both terminals. In CI, in a pipe, or under an AI agent, a prompt
  used to write cursor-control codes into the output, take piped input as its answer, or wait
  on a pipe that stayed open. These commands now exit 1 right away and say what's missing and
  how to pass it, such as `mct create <name> <template> --yes` or `mct eula --accept`. Piped
  answers no longer count: `echo y | mct eula` doesn't accept the EULA. Commands given every
  argument, or `--yes`, work as before.
- **Fewer color codes in pipes**: the `mct` header line and command messages such as
  `Error: …` are colored only on a terminal that supports color, as help already was.
  `NO_COLOR` turns color off and `FORCE_COLOR` turns it on, as they do for help.
- **Render timeouts say what the page was waiting for**: when a render page doesn't become
  ready in time, `mct render` commands now follow the timeout error with the requests that
  failed or were still pending, the page's latest console errors, and any error the viewer
  reported, at most five of each. When requests to mctools.dev didn't finish, the error
  suggests checking your internet connection. URLs show only their origin and path. Timeout
  values and successful renders are unchanged.

## [0.16.1] (2026-04-03)

- Bug fixes in the serve UX
- Fix forms for mctools.dev

## [0.16.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.16.0) (2026-04-02)

- Modernized CLI entry point (ESM modules).
- Added interactive Ink-based terminal UI for richer CLI experiences.
- Integrated `@minecraft/bedrock-schemas` for schema-aware validation.
- Added WebSocket-based server communication (`ws`).
- Added JSONC (JSON with comments) support via `comment-json`.
- Added PNG rendering capabilities (`pngjs`).
- Upgraded `commander` to 14.x for improved CLI argument handling.
- Added MCP (Model Context Protocol) server support (`mct mcp`)
- Added supply-chain provenance attestations (SLSA).

## [0.15.6](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.15.6) (2026-03-25)

- First release with SLSA provenance attestations on npm.
- Bug fixes and stability improvements.

## [0.15.5](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.15.5) (2026-02-19)

- Bug fixes and maintenance updates.

## [0.15.3](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.15.3) (2025-12-31)

- Bug fixes and content updates.

## [0.15.2](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.15.2) (2025-12-10)

- Bug fixes.

## [0.15.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.15.1) (2025-12-09)

- Expanded bundled content (additional forms and schemas).
- Bug fixes and improvements.

## [0.15.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.15.0) (2025-11-18)

- New minor release with additional features and content.

## [0.14.4](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.14.4) (2025-10-15)

- Bug fixes.

## [0.14.3](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.14.3) (2025-10-04)

- Bug fixes.

## [0.14.2](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.14.2) (2025-09-29)

- Bug fixes and content updates.

## [0.14.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.14.1) (2025-09-10)

- Bug fixes.

## [0.14.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.14.0) (2025-09-08)

- Added JSONC parsing support (`jsonc-parser`) for Minecraft content files with comments.
- Added deterministic JSON serialization (`json-stable-stringify`).
- Expanded bundled content and form definitions.

## [0.13.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.13.1) (2025-08-27)

- Bug fixes.

## [0.13.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.13.0) (2025-08-14)

- Expanded content definitions and validation forms.
- Bug fixes and dependency cleanup.

## [0.12.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.12.1) (2025-07-30)

- Bug fixes.

## [0.12.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.12.0) (2025-07-28)

- Upgraded minimum Node.js runtime from 20.x to 22.x.
- Added Zod schema validation (`zod`).
- Added JSON Schema support (`json-schema`).
- Significant expansion of bundled content and validation rules.
- Removed legacy threading and AJV dependencies.

## [0.11.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.11.1) (2025-05-29)

- Bug fixes.

## [0.11.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.11.0) (2025-05-16)

- New features and expanded content handling.

## [0.10.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.10.1) (2025-04-22)

- Bug fixes.

## [0.10.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.10.0) (2025-04-11)

- Significant expansion of bundled content and validation forms.
- Added content moderation support (`obscenity`).

## [0.9.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.9.1) (2025-04-04)

- Bug fixes and stabilization.

## [0.9.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.9.0) (2025-03-18)

- Added TGA texture file support (`@lunapaint/tga-codec`).
- Expanded content definitions.

## [0.8.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.8.0) (2025-03-03)

- Major expansion of bundled content and web assets.
- Added `view` and `edit` web-based UX commands for content inspection and editing.

## [0.7.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.7.0) (2025-02-11)

- New features and improvements.

## [0.6.3](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.6.3) (2025-01-07)

- Bug fixes.

## [0.6.2](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.6.2) (2024-12-17)

- Updated dependencies (`ajv`, `@octokit/rest`).

## [0.6.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.6.1) (2024-12-05)

- Bug fixes.

## [0.6.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.6.0) (2024-11-21)

- Expanded content and validation support.
- Removed `trash` dependency.

## [0.5.1](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.5.1) (2024-10-17)

- Bug fixes.

## [0.5.0](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.5.0) (2024-10-10)

- Expanded content definitions.

## [0.4.6](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.4.6) (2024-09-16)

- Bug fixes.

## [0.4.5](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.4.5) (2024-09-16)

- Bug fixes.

## [0.4.4](https://www.npmjs.com/package/@minecraft/creator-tools/v/0.4.4) (2024-09-09)

- Initial public release on npm.
- Core CLI commands: `validate`, `create`, `info`, `deploy`, `serve`.
- Minecraft Bedrock add-on validation and project management.
