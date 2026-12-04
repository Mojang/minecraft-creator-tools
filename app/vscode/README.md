# Minecraft Creator Tools readme

### Copyright (c) 2026 Mojang AB

```
┌─────┐
│ ▄ ▄ │   Minecraft Creator Tools
│ ┌▀┐ │
└─────┘
```

- [License](LICENSE.md)
- [Changelog](CHANGELOG.md)

Minecraft Creator Tools (MCT) helps you build, validate, and manage Minecraft: Bedrock Edition add-on projects — from first-time creators to professional content studios. This extension brings MCT into Visual Studio Code: full language support for Bedrock add-on files, a chat participant, a set of language model tools for GitHub Copilot, and an embedded Model Context Protocol (MCP) server.

## What you can do in VS Code

### Write add-ons with language support built from the game

Everything the editor knows about commands, Molang, and vanilla content comes from data generated from Minecraft itself and updated automatically when Minecraft updates.

- **Functions (`.mcfunction`):** syntax highlighting, completion, hover help, signature help, problems, and formatting for every command, including selectors, coordinates, and JSON text components.
- **Pack JSON:** schema validation for behavior and resource pack files, plus completion, hover, and problems for commands and Molang inside JSON.
- **Molang:** completion and hover for queries and math functions, and problems for unknown queries or queries that aren't available for the file's `format_version`.
- **Localization (`.lang`):** problems, completion of missing keys for your entities, items, and blocks, and the **Add Missing Localization Entries** command.
- **Navigation:** go to definition, find references, and rename for functions, tags, scoreboard objectives, entities, items, blocks, and localization keys. Document and workspace symbols list them all.
- **Retail or Preview:** run **Minecraft: Select Minecraft Version to Validate Against** to check your content against the released game or Minecraft Preview.
- **Script API typings:** **Minecraft: Sync Script API Typings with Pack Manifests** installs the `@minecraft/*` npm packages that match the module versions in your manifests. You'll be offered this when they don't match.
- **Project helpers:** generate linked behavior and resource pack manifests, create a project cheat sheet, look up any command, Molang query, block, or identifier with **Minecraft: Look Up Bedrock Reference**, and run **Check Entire Project for Problems**, which runs the language checks above over every file in your packs. For the full Creator Tools validation of your project, use `@minecraft /validate`.

Projects set up for the Blockception extension work as they are: `.mcattributes`, `.mcdefinitions`, `.mcignore`, and `mc-disable` comments are all supported.

Language support needs desktop VS Code with the workspace on your machine. In a remote window (SSH, WSL, or a dev container) you'll see a warning that explains how to turn it on.

### Use with the Minecraft Bedrock Debugger

The [Minecraft Bedrock Debugger](https://marketplace.visualstudio.com/items?itemName=mojang-studios.minecraft-debugger) connects VS Code to the game. While a debug session is attached:

- Content log errors and script errors that name a file in your workspace appear in the **Problems** panel, on that file.
- **Minecraft: Reload Functions and Scripts in Minecraft** asks the Debugger to run `/reload` in every attached session. If a session might be on another machine, you're asked first.
- To reload when you save a `.mcfunction` file from your workspace in the active editor, turn on `mctools.debugger.reloadFunctionsOnSave` in your user settings. It's off by default, and auto save doesn't trigger it. It never reloads while a session connects to another machine, or when Creator Tools can't see every session: in a remote window (SSH, WSL, containers, codespaces), or when Creator Tools started after the window did, for example because it was just installed (reload the window). When the game connects to VS Code (`listen` mode, the usual setup for the Minecraft client), the Debugger can't tell where it connected from, so you're asked once per session first, and the next save reloads. VS Code can't tell your saves from another extension's saves of the file you're editing, so those reload too.
- For scripts, the Debugger has its own `minecraft-debugger.reloadOnSourceChanges` settings. They work separately and don't have these checks.

**Minecraft: Show Content Log Problems** loads the latest content log file into Problems, and **Minecraft: Open Latest Content Log** opens it. These work without the Debugger. In Minecraft, turn on **Settings > Creator > Content Log File** first. To search other folders, such as a Bedrock Dedicated Server's `logs` folder, add them to `mctools.contentLog.directories`.

Creator Tools' `@minecraft` chat participant, language model tools, and MCP server don't use the Debugger: they never run commands in the game through it.

### Chat with `@minecraft`

Use the `@minecraft` chat participant in the Copilot Chat view to get help with your Bedrock project:

- `@minecraft /validate` — Validate your Minecraft project for errors, warnings, and recommendations.
- `@minecraft /create` — Create new Minecraft content (entities, blocks, items, recipes, loot tables, and more).
- `@minecraft /explain` — Explain the currently open Minecraft file.
- `@minecraft /fix` — Find and fix issues in your Minecraft content.

### GitHub Copilot Agent mode (MCP)

MCT exposes a rich set of tools to GitHub Copilot (and any MCP-compatible assistant) so you can drive real project work from chat:

- **Project scaffolding** — Create complete add-on projects from templates (behavior pack, resource pack, script starter, editor starter, and more).
- **Content generation** — Add entities, blocks, items, attachables, recipes, loot tables, spawn rules, feature rules, biomes, animations, animation controllers, render controllers, and fog/lighting/PBR definitions.
- **Project analysis** — Inspect existing projects, infer their structure, and generate documentation.
- **Validation** — Run the full MCT validator over a project or a single file and get structured results.
- **3D model design** — Generate Bedrock-compatible geometry and textures for entities, blocks, and items, with automatic wiring to the matching content files. Starter templates are available for humanoids, animals, vehicles, birds, fish, blocks, items, and more.
- **Structure design** — Create `.mcstructure` files describing block volumes directly from chat.
- **Minecraft session management** — Register running Bedrock Dedicated Server slots as named sessions, create new sessions, and run commands against live servers (including teleporting players) for rapid iteration.
- **Local-first** — Validation and generation run locally against your workspace, so your content stays on your machine.

### Explorer integration

The **Minecraft Creator Tools** view in the Explorer surfaces your add-on projects, validation results, and quick actions for common authoring tasks.

## Moving from the Blockception extension

Run **Minecraft: Migrate Settings from Blockception Extension**. It copies your `BC-MC.*` settings to their `mctools.*` equivalents and offers to turn off the Blockception extension so problems aren't reported twice. Your project files don't need to change.

## Getting started

1. Open a folder that contains (or will contain) a Minecraft Bedrock add-on project.
2. Open any `.mcfunction`, `.lang`, or pack JSON file to get language support right away.
3. Open the Copilot Chat view and try `@minecraft /validate`, or switch to **Agent** mode and ask for something like _"Create a new Minecraft add-on project called my_addon"_ or _"Add a custom block called rainbow_ore."_
4. For full MCP setup details (including using MCT from outside VS Code), see the [Getting Started with MCP](https://github.com/Mojang/minecraft-creator-tools/blob/main/docs/McpGettingStarted.md) guide.

**Good luck, have fun!**
