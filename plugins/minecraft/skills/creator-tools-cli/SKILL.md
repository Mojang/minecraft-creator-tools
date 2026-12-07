---
name: creator-tools-cli
description: Run the Minecraft Creator Tools command line (mct, the @minecraft/creator-tools npm package) for Minecraft Bedrock Edition add-ons. Use this whenever you need a Creator Tools command that isn't an MCP tool, or the MCP server isn't connected, for example validating or fixing a project, packaging it as a .mcaddon or .mcpack, deploying it to Minecraft, rendering vanilla content or a batch of models to PNGs, opening the browser viewer or editor, creating a project from a template, running a local server, or looking up a command's options. For creating mobs, items, or blocks use create-mob, create-item, or create-block, for seeing how a project's own mob, block, item, or structure looks use preview-content, and for finding and fixing validation problems use debug-addon. Not for Minecraft Java Edition.
---

# Run Minecraft Creator Tools commands

Run commands with:

```bash
npx -y @minecraft/creator-tools@latest <command> [arguments] [options]
```

If the user has it installed globally, `mct <command>` works too. Most commands work on a project folder passed with `-i <folder>`: the folder that contains `behavior_packs/` and/or `resource_packs/`, or a single pack folder.

`references/commands.md` lists every command with its arguments and options. It's generated from the CLI itself, so trust it over memory or older docs. `<command> --help` prints the same details.

Discover rendering with `mct help render`, then `mct help render model` (or `structure`, `vanilla`, `batch`). Discover packaging with `mct help export`, then `mct help export addon` or `mct help export world`. Bare groups show help and exit 1; explicit help exits 0 without running a task.

## CLI or MCP tools?

When the Minecraft Creator Tools MCP server is connected, prefer its tools for what they cover: `createMinecraftContent` (new mobs, items, and blocks), `designModel`, `designStructure`, `renderProjectContent` (images of a project's mobs, blocks, items, and structures), the `writeImageFile*` tools, `validateFile`, and `upgradeContent`. Use the CLI for everything else: whole-project validation, fixes, packaging, deploying, other rendering (vanilla content, batches, or a server without `renderProjectContent`), and the browser viewer. To check how content looks, follow the preview-content skill.

The `writeImageFile*` tools create unused output paths only. For a new look on an existing item or block, follow design-model step 5: create a new image and edit the existing atlas entry to reference it, keeping the old image. These image tools do not edit the atlas JSON.

## Pick a command

| Task                                 | Command                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| Check a project for problems         | `validate -i <folder>` (use the debug-addon skill, which wraps this)            |
| Apply an automatic fix               | `fix --list`, then `fix <fix-name> -i <folder>`                                 |
| Upgrade to a newer Minecraft version | `upgrade -i <folder> -o <new-folder>` (use the upgrade-content skill)           |
| Package for sharing                  | Validate first (debug-addon), then `export addon -i <folder> -o <output-folder>` |
| Package a flat GameTest world        | `export world -i <folder> -o <output-folder>` |
| Copy packs into Minecraft (Windows)  | `deploy retail -i <folder>` (or `preview` for Minecraft Preview)                |
| Render a model to a PNG              | `render model <file>.geo.json <output>.png -i <folder>`                          |
| Render a structure to a PNG          | `render structure <file>.mcstructure <output>.png -i <folder>` |
| Render models from a manifest        | `render batch <manifest>.json -i <folder>` |
| Render a vanilla block, mob, or item | `render vanilla <block\|mob\|item> <id> <output>.png` (no `minecraft:` prefix)   |
| Let the user browse or edit content  | Give the user `view -i <folder>` or `edit -i <folder>` to run (see Rules)       |
| Create a project from a template     | `create <name> <template> <creator> <description> -y` (creates `./<name>`)      |
| Add template content to a new, empty project | `add --list-types --json` for a gallery template ID, then `add <template-id> <name> -i <folder> -y`. It writes into the packs and updates manifests, so for a project with content use create-mob, create-item, or create-block instead |
| Show project details                 | `info -i <folder>`                                                              |
| Show the installed version           | `version`                                                                       |

## Non-interactive execution and results

- Pass explicit input and output paths, quoting paths with spaces. Global options work before or after a command, including between a group and its leaf. Put command-specific flags after the leaf: `mct --offline -i "./My Addon" render model mob.geo.json preview.png --no-vanilla --no-gpu`.
- Rendering writes to its positional PNG path (or each manifest entry's `outputPath`), not `-o`. Preserve manifest fields such as `geometryPath`, `vanilla`, and `cameraX`/`cameraY`/`cameraZ`. `--no-gpu` explicitly selects software; omitting it keeps automatic GPU selection.
- For exports, use `--json` and check the per-project records plus the exit code and the files at `outputPath`. Their `schemaVersion` is `2.0.0`, and their `command` fields are `export addon` and `export world`. For one precise destination, with one add-on as input and a file name that isn't taken yet, use, for example, `mct --json -i "./My Addon" -o ./packages --of ./packages/demo.mcpack export addon`; with several projects, `--of` would write each to the same file, so use a fresh `-o` folder instead. With several projects, `--json` prints one document, `{ schemaVersion, command, projectCount, results, failed }`, which you can tell apart by its `projectCount`: `results` has an entry per project attempted (check each one's `success`), and `failed` counts the entries whose `success` is false. One project prints its record on its own, as before.
- Rendering does not supply an export-style JSON result. Check the exit code and that each PNG exists and decodes. For `render batch --stdin`, check each `RENDER_DONE` or `RENDER_ERROR` frame and its output files; exit 0 alone does not mean every request succeeded. Request lines remain `<manifestPath>` or `<projectDir>|<manifestPath>`. An empty initial manifest is the browser-ready handshake.

## Rules

- **Never accept the Minecraft EULA for the user**, including with `eula --accept` or the `MCTOOLS_I_ACCEPT_EULA_AT_MINECRAFTDOTNETSLASHEULA` environment variable. Validation, fixes, packaging, and rendering don't need it. Creating from templates and running servers do: if a command says the EULA wasn't accepted, ask the user to run `npx -y @minecraft/creator-tools@latest eula` themselves.
- **Don't leave a viewer or server running.** `view`, `edit`, `serve`, `dedicatedserve`, and `mcp` run until someone stops them. Don't run one as a blocking step, and don't finish with one still running in the background: a non-interactive session waits for background processes before it exits (GitHub Copilot CLI waits 10 minutes), and the server stops with the session anyway. Give the user the full command to run in their own terminal; `view` and `edit` open the browser themselves, and Ctrl+C stops them. To check the command first, start it in the background with `MCT_NO_OPEN_BROWSER=1` set, wait for its `http://localhost:<port>` line, then stop it before you reply.
- **Avoid interactive prompts.** `create`, `add`, and some other commands ask questions when arguments are missing. Pass every argument and add `-y` (`--yes`). Without a terminal they don't ask; they stop and name the missing argument.
- **Quote paths.** Project folders often contain spaces, so pass them quoted: `-i "<folder>"`.
- **Keep the user's project clean.** Several commands write reports to `./out` by default; pass `-o <temp-folder>` when you only need the output. Add `--json` when you'll parse the result.
- **Commands such as `fix` edit files in place.** Suggest committing to git (or making a copy) first, and use `-n` (`--dry-run`) to preview where it's supported.
