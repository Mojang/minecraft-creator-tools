<h1 align="center">Minecraft Creator Tools</h1>

<p align="center">
  <strong>Got an idea? Let's craft it.</strong>
</p>

<p align="center">
  Build Minecraft: Bedrock Edition add-ons in your browser, in your terminal, or with your AI assistant.<br>
  Start from a template, preview your mob in 3D, catch mistakes before Minecraft does, and jump into a test world.
</p>

<p align="center">
  <a href="https://mctools.dev"><strong>Open the web editor</strong></a> ·
  <a href="#quickstart"><strong>Install the CLI</strong></a> ·
  <a href="#build-with-your-ai-assistant"><strong>Use with AI</strong></a> ·
  <a href="https://learn.microsoft.com/minecraft/creator/documents/mctoolsoverview"><strong>Docs</strong></a> ·
  <a href="CHANGELOG.md"><strong>What's new</strong></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@minecraft/creator-tools"><img src="https://img.shields.io/npm/v/@minecraft/creator-tools" alt="npm version"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node.js 22+"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <a href="https://skills.sh/mojang/minecraft-creator-tools"><img src="https://skills.sh/b/mojang/minecraft-creator-tools" alt="skills.sh installs"></a>
</p>

<p align="center">
  <img src="misc/readme/mct-splash.png" width="720" alt="A terminal running mct, which draws the MOJANG STUDIOS wordmark in block characters, then shows the tagline and GET STARTED with mct create and mct help">
</p>

## Three ways to create

|                       | Great for                                                                          | Get started                                            |
| :-------------------- | :--------------------------------------------------------------------------------- | :----------------------------------------------------- |
| **Web editor**        | Browsing templates and editing visually, with nothing to install.                  | Open [mctools.dev](https://mctools.dev)                |
| **Command line**      | Scaffolding, validating, and deploying from your terminal, scripts, or CI.         | [Install the CLI](#quickstart)                         |
| **Your AI assistant** | Describing what you want ("a rideable red panda") and letting your agent build it. | [Set up your assistant](#build-with-your-ai-assistant) |

## Quickstart

Install the CLI. You need [Node.js](https://nodejs.org/) 22 or later and npm 10 or later.

```bash
npm install -g @minecraft/creator-tools
```

Or skip the install and run any command with `npx @minecraft/creator-tools <command>`.

Now make your first add-on:

```bash
mct eula                                                # Read and accept the Minecraft EULA (one time)
mct create -o ./my-addon                                # Name your project and pick a template
mct add cow my_cow -i ./my-addon                        # Add a mob, starting from the cow
mct validate -i ./my-addon                              # Check it against Minecraft's rules
mct view -i ./my-addon                                  # Preview it in your browser
mct deploy retail -i ./my-addon --test-world --launch   # Play it in a Minecraft test world
```

`mct add --list-types` shows every mob, block, and item you can start from. Deploying needs Windows with Minecraft installed. On other platforms, `mct export addon` packages a `.mcaddon` you can open on any device with Minecraft.

## What you can do

Each row is a starting point. Point a command at your project with `-i <folder>`, run `mct help <command>` for its options, or run `mct --all-commands` to see everything.

| Task                                                      | Command                          |
| :-------------------------------------------------------- | :------------------------------- |
| Start a project from a template                           | `mct create`                     |
| Add a mob, block, or item                                 | `mct add`                        |
| Browse every template you can add                         | `mct add --list-types`           |
| Check an add-on against Minecraft's rules                 | `mct validate`                   |
| Apply automatic fixes, like updating format versions      | `mct fix --list`                 |
| Preview content in your browser                           | `mct view`                       |
| Edit content visually in your browser                     | `mct edit`                       |
| Try it in Minecraft or Minecraft Preview (Windows)        | `mct deploy retail --test-world` |
| Package a `.mcaddon` or `.mcpack` to share                | `mct export addon`               |
| Render your model to a PNG                                | `mct render model <geometry>`    |
| Render vanilla mobs, blocks, and items                    | `mct render vanilla mob pig`     |
| Build an `.mcstructure` from JSON or a JavaScript program | `mct buildstructure <file>`      |
| Let an AI assistant create, check, and design content     | `mct mcp`                        |

The [command reference](plugins/minecraft/skills/creator-tools-cli/references/commands.md) covers every command and option.

## Build with your AI assistant

Creator Tools gives AI assistants real Minecraft tools through the [Model Context Protocol](https://modelcontextprotocol.io/) (MCP): create mobs, blocks, and items, design models and textures, validate, and package. Its [agent skills](plugins/minecraft/README.md) teach your assistant how to put those tools together.

Creating content needs the Minecraft EULA, and your assistant can't accept it for you, so run `mct eula` (or `npx @minecraft/creator-tools eula`) once yourself.

**GitHub Copilot CLI and Claude Code:** install the `minecraft` plugin. It adds the MCP server and the skills in one step, with nothing else to install.

```bash
# GitHub Copilot CLI
copilot plugin marketplace add Mojang/minecraft-creator-tools
copilot plugin install minecraft@creator-tools
```

```text
# Claude Code
/plugin marketplace add Mojang/minecraft-creator-tools
/plugin install minecraft@creator-tools
```

<details>
<summary><strong>VS Code (GitHub Copilot)</strong></summary>

After installing the CLI, add `.vscode/mcp.json` to your project:

```json
{
  "servers": {
    "minecraft": {
      "type": "stdio",
      "command": "mct",
      "args": ["mcp", "-i", "${workspaceFolder}"]
    }
  }
}
```

</details>

<details>
<summary><strong>OpenAI Codex, Cursor, Claude Desktop, and more</strong></summary>

See [Set up MCP for your AI assistant](app/jsnode/README.md#set-up-mcp-for-your-ai-assistant) for each client's setup.

</details>

Then try asking:

- _"Make a hostile swamp goblin that spawns at night, and show me what it looks like."_
- _"Add a ruby ore that generates underground."_
- _"Why won't my add-on load?"_

**Agents that only use the terminal** can read the same skills with `mct skills`. Add this to your agent's instructions, such as `AGENTS.md`:

```text
Before running `mct`, run `mct skills creator-tools-cli` and follow it.
```

To copy the skills into your agent's skills folder instead, run `npx skills add Mojang/minecraft-creator-tools`.

## Documentation

| Page                                                                                                                         | What it covers                                                       |
| :--------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------- |
| [Creator Tools overview](https://learn.microsoft.com/minecraft/creator/documents/mctoolsoverview)                            | The web editor, templates, validation, and the CLI.                  |
| [Validation rules](https://learn.microsoft.com/minecraft/creator/reference/content/mctoolsvalreference/validationrulesindex) | Every validation rule, with guidance on common fixes.                |
| [Command reference](plugins/minecraft/skills/creator-tools-cli/references/commands.md)                                       | Every `mct` command and option, generated from the CLI itself.       |
| [CLI and MCP setup](app/jsnode/README.md)                                                                                    | The npm package guide, with MCP setup for more AI assistants.        |
| [Agent skills](plugins/minecraft/README.md)                                                                                  | What each skill does, what to ask, and how to install them.          |
| [Changelog](CHANGELOG.md)                                                                                                    | What changed in each release.                                        |
| [Minecraft Creator documentation](https://learn.microsoft.com/minecraft/creator/)                                            | Everything else about making content for Minecraft: Bedrock Edition. |

## Get help

- **Found a bug or have an idea?** [Open an issue](https://github.com/Mojang/minecraft-creator-tools/issues).
- **Have a question?** Ask in [Discussions](https://github.com/Mojang/minecraft-creator-tools/discussions).
- **Found a security vulnerability?** Report it as described in [SECURITY.md](SECURITY.md), not in a public issue.

> [!NOTE]
> Creator Tools is in preview, so commands and output can change between releases. Check the [changelog](CHANGELOG.md) when you upgrade.

## Contributing

We can't accept pull requests from the community yet (see [CONTRIBUTING.md](CONTRIBUTING.md)), but bug reports and ideas in [Issues](https://github.com/Mojang/minecraft-creator-tools/issues) help shape what we build next. This project has adopted the [Microsoft Open Source Code of Conduct](CODE_OF_CONDUCT.md).

<details>
<summary><strong>Build from source</strong></summary>

You need Node.js 22 or later and npm 10 or later. Everything builds from the `app` folder:

```bash
cd app
npm ci
npm run preparedevenv   # One time: download Minecraft types and resources
npm run web             # Run the web editor at http://localhost:3000, with hot reload
npm run jsnbuild        # Build the CLI, then run it with npx mct
```

Before running tests, build the sample add-on: in `samplecontent/addon`, run `npm ci`, then `npx gulp package`. [ProjectStructure.md](ProjectStructure.md) tours the codebase.

</details>

**Good luck, have fun!**

---

## License

Copyright (c) Mojang AB. Licensed under the [MIT License](LICENSE.md).

## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft trademarks or logos is subject to and must follow [Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/legal/intellectualproperty/trademarks/usage/general). Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship. Any use of third-party trademarks or logos is subject to those third parties' policies.
