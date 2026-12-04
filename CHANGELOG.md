# Changelog — @minecraft/creator-tools

All notable changes to the `@minecraft/creator-tools` npm package are documented below.

For the full commit history, see [Releases](https://github.com/Mojang/minecraft-creator-tools/releases).

---

## [0.22.0]

### Breaking changes

- **One-word render and export commands are deprecated**: they still work in this release, exactly
  like the grouped commands, but print a deprecation warning to stderr. They'll be removed in
  0.23.0, so switch scripts and tools to the grouped commands now. Help no longer lists them.

  | Deprecated command (removed in 0.23.0)       | Use instead            |
  | -------------------------------------------- | ---------------------- |
  | `rendermodel`, `rm`                          | `mct render model`     |
  | `renderstructure`, `renstruct`, `renderst`   | `mct render structure` |
  | `rendervanilla`, `rv`                        | `mct render vanilla`   |
  | `renderbatch`, `rb`                          | `mct render batch`     |
  | `exportaddon`                                | `mct export addon`     |
  | `exportworld`                                | `mct export world`     |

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
  The `--json` format is unchanged. See *Actionable validation output* below.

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
