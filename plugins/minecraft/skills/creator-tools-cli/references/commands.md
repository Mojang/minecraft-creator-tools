<!-- Generated from the mct command definitions by CliReferenceGenerator. Don't edit by hand: run `npm run update-cli-skill-reference` in app/. -->

# mct command reference

Run commands as `npx -y @minecraft/creator-tools@latest <command> [arguments] [options]`, or `mct <command>` when Minecraft Creator Tools is installed globally. `<command> --help` prints the same details.

## Global options

These work with every command, though each command only uses the ones that apply to it.

- `-i, --input-folder [path]`: Path to the input folder. If not specified, the current working directory is used.
- `--if, --input-file <path>`: Path to the input MCWorld, MCTemplate, MCPack, MCAddon or other zip file.
- `--single`: When pointed at a folder via -i, force that folder to be processed as a single project.
- `-o, --output-folder <path>`: Path to the output project folder. If not specified, the current working directory + 'out' is used. Default: `out`.
- `--psw, --project-starts-with <prefix>`: Only process a project if it starts with the starter term; this can be used to subdivide processing.
- `--afs, --additional-files [paths]`: Comma-separated list of additional files to add to projects.
- `--bp, --base-path <path>`: Path, relative to the current working folder, where common data files and folders are found.
- `--of, --output-file [path]`: Path to the export file, if applicable for the command you are using.
- `--ot, --output-type [type]`: Type of output, if applicable for the command you are using.
- `--updatepc, --update-passcode [passcode]`: Sets update passcode.
- `--adminpc, --admin-passcode [passcode]`: Sets admin passcode.
- `--displaypc, --display-passcode [passcode]`: Sets display passcode.
- `--fullropc, --full-readonly-passcode [passcode]`: Sets full read only passcode.
- `-l, --launch`: Launches the final product in Minecraft when done.
- `--isolated`: Do not load vanilla Minecraft resources (e.g., textures, ground blocks) from the web.
- `--offline`: Same as --isolated. Useful in CI where the network is unreliable; some checks (e.g. latest version) may still use the network.
- `--betaapis, --beta-apis`: Ensures that the Beta APIs experiment is set for any worlds that are updated.
- `--no-betaapis, --no-beta-apis`: Removes the Beta APIs experiment if set.
- `-f, --force`: Force any updates.
- `--editor`: Ensures that the world is an Editor world.
- `--once`: When running as a server, only process one request and then shutdown.
- `--no-editor`: Removes the editor setting from the world.
- `--threads [count]`: Targeted number of threads to use.
- `-n, --dry-run`: Show what would be done without making changes or writing files. Commands that don't support it exit with an error before doing anything.
- `-d, --debug`: Add debug logging, options, and even more experimental commands.
- `--verbose`: Show verbose log messages.
- `-q, --quiet`: Suppress non-essential output. Only show errors and final results.
- `--warn-only`: Report validation errors as warnings without setting a failure exit code.
- `--json`: Output results in JSON format for machine parsing.
- `-y, --yes`: Auto-accept defaults for all interactive prompts (CI / non-interactive use).
- `--experimental-ssl-cert <path>`: (Experimental) Path to SSL certificate file in PEM format. Use with --experimental-ssl-key. This enables HTTPS. Use EITHER cert+key OR --experimental-ssl-pfx, not both.
- `--experimental-ssl-key <path>`: (Experimental) Path to SSL private key file in PEM format. Required when using --experimental-ssl-cert. Keep this file secure and never share it.
- `--experimental-ssl-pfx <path>`: (Experimental) Path to PKCS12/PFX certificate bundle containing both cert and key. Common on Windows. Use EITHER pfx OR --experimental-ssl-cert + --experimental-ssl-key, not both.
- `--experimental-ssl-pfx-passphrase <passphrase>`: (Experimental) Passphrase to decrypt the PFX file. Required only if your PFX is password-protected.
- `--experimental-ssl-ca <path>`: (Experimental) Path to CA certificate chain file (PEM format). Needed when using certificates from a Certificate Authority (e.g., Let's Encrypt, DigiCert) to provide the full trust chain. Not needed for self-signed certificates.
- `--experimental-ssl-port <port>`: (Experimental) Port for HTTPS server. Defaults to 443. Use a port > 1024 to avoid requiring admin privileges.
- `--experimental-ssl-only`: (Experimental) Only start HTTPS server, do not start HTTP. Use this for production to ensure all traffic is encrypted.

## Command groups

Use `mct help <group>` or `mct help <group> <command>` to explore a task.

- `export`: `addon`, `world`.
- `render`: `model`, `batch`, `skin`, `skinpack`, `vanilla`, `structure`.

## Commands

### Content

#### `view`

View Minecraft content in the browser (read-only)

#### `edit`

Edit Minecraft content in the browser (read-write)

#### `autotest`

Run auto-tests by deploying projects to BDS.

### Information

#### `info`

Aliases: `i`

Displays information about the current project.

#### `version`

Aliases: `ver`, `v`

Display version information.

#### `skills [name] [file]`

Aliases: `skill`

List agent skills: step-by-step guides that show AI agents how to do common add-on tasks. Name one to print it.

Arguments:

- `[name]`: Skill to print. Leave out to list every skill.
- `[file]`: A file inside the skill, such as references/behaviors.md. Defaults to SKILL.md.

### Project

#### `create [name] [template] [creator] [description]`

Aliases: `c`

Creates a new Minecraft project.

Arguments:

- `[name]`: Desired project name.
- `[template]`: Template name.
- `[creator]`: Creator name.
- `[description]`: Project description.

#### `add [type] [name]`

Aliases: `a`

Adds new content into this Minecraft project.

Arguments:

- `[type]`: Type of item to add: entity, block, item, spawnLootRecipes, worldGen, visuals, singleFiles, or a gallery template ID.
- `[name]`: Desired item namespace/name.

Options:

- `--list-types`: List the available content type categories and gallery template ids, then exit.

#### `fix [fix]`

Fixes or updates the project with a set of desired fixes.

Arguments:

- `[fix]`: Desired fix name: latestbetascriptversion - Update @minecraft script module dependencies to the latest beta versions randomizealluids - Regenerate all UUIDs in manifest files (use when cloning projects to avoid conflicts) setnewestformatversions - Update format_version fields across all definition files to the newest supported version setnewestminengineversion - Update min_engine_version in manifests to the newest supported version, except in behavior packs with commands. One of: `latestbetascriptversion`, `randomizealluids`, `setnewestformatversions`, `setnewestminengineversion`.

Options:

- `--list`: List all available fixes with safety/reversibility metadata, then exit.

#### `upgrade`

Upgrades add-on packs to a newer stable Minecraft version in a separate copy. Raises engine, format, and script module versions and rewrites old commands in functions and in structures' command blocks where that's safe, never changes the input, and writes a report of what changed and what to playtest.

Options:

- `--to <version>`: Stable Minecraft version to upgrade to, or "latest". Default: `latest`.
- `--areas <list>`: Comma-separated areas to upgrade. Default: all. See --list.
- `--include-base-game-version`: Also raise a world template's base_game_version. This changes vanilla behavior such as world generation.
- `--list`: List the upgrade areas and target versions, then exit.

#### `setup`

Ensures project configuration files are up to date and healthy.

#### `deploy <mode>`

Aliases: `dp`

Deploys Minecraft project packs to a destination. Use 'retail' or 'preview' for local Minecraft GDK folders, 'layout' for a flat pack layout to a custom folder.

Arguments:

- `<mode>`: Deployment target: 'retail' (Minecraft GDK), 'preview' (Minecraft Preview GDK), 'env' (reads MINECRAFT_PRODUCT from .env), 'layout' (flat packs to -o folder), 'server' (dedicated server, use --server-path), 'folder'/'output' (dev packs to -o folder), or a custom path.

Options:

- `--test-world`: Deploy as a generated test world containing the project packs.
- `--server-path <path>`: Dedicated server folder to deploy to, for `deploy server`.
- `--env-file <path>`: Custom .env file path for `deploy env` mode. Default: <project>/.env. Useful when the .env lives elsewhere (CI runners, monorepos).

#### `export addon`

Package your project's packs for sharing. Produces .mcaddon when both a behavior and resource pack are present, .mcpack for single-pack projects.

Options:

- `--format <format>`: Output format: 'auto' (default — picks mcaddon for BP+RP, mcpack otherwise), 'mcpack', or 'mcaddon'. Default: `auto`.

#### `export world`

Export a flat GameTest world with your project's packs.

### Render

#### `render model <geometryPath> [outputPath]`

Render a model from your project to an image. Uses a related texture when available.

Arguments:

- `<geometryPath>`: Path to the .geo.json file within the project to render.
- `[outputPath]`: Path to save the rendered PNG image. Defaults to <geometryName>.png.

Options:

- `--gpu`: Prefer hardware GPU rendering instead of SwiftShader software WebGL.
- `--no-gpu`: Use software WebGL and skip hardware detection, for repeatable images.
- `--appearance <mode>`: Choose how to show the model. One of: `textured`, `clay`, `wireframe`, `bones`. Default: `textured`.
- `--view <view>`: Choose a camera view (default: three-quarter) One of: `three-quarter`, `front`, `side`, `back`.
- `--all-views`: Combine three-quarter, front, side, and back in one labeled 2x2 image.
- `--no-grid`: Hide the ground grid while keeping the ground plane and shadows.
- `--skeleton`: Overlay bone pivots and their parent connections on named model geometry.
- `--environment <preset>`: Choose neutral or biome-inspired lighting, sky, and ground. One of: `neutral`, `plains`, `desert`, `snowy`, `transparent`. Default: `neutral`.
- `--time-of-day <time>`: Choose the time for a biome environment (default: noon) One of: `noon`, `sunset`, `night`.
- `--width <pixels>`: Set each view's width in pixels; a four-view sheet is twice as wide. Default: `1024`.
- `--height <pixels>`: Set each view's height in pixels, including sheet labels; scaled canvases are limited to 4096 pixels per side and 32 Mi pixels combined. Default: `1024`.
- `--vanilla`: Load vanilla Minecraft resources from mctools.dev for fallback textures.
- `--no-vanilla`: Skip the vanilla Minecraft texture fallback. Useful when the project ships its own textures; renders faster and avoids the mctools.dev network fetch.
- `--port <port>`: Use a specific localhost port for the temporary render server.
- `--port-start <port>`: First port in the random temporary render server range. Default: `6200`.
- `--port-end <port>`: Last port in the random temporary render server range. Default: `6299`.
- `--render-wait-ms <milliseconds>`: Milliseconds to wait after loading the model before capture.
- `--canvas-timeout-ms <milliseconds>`: Milliseconds to wait for the viewer canvas. Default: `15000`.

#### `render batch <manifestPath>`

Render model images from a JSON manifest in one process.

Arguments:

- `<manifestPath>`: Path to a JSON manifest describing the renders to perform.

Options:

- `--gpu`: Prefer hardware GPU rendering instead of SwiftShader software WebGL.
- `--no-gpu`: Use software WebGL and skip hardware detection, for repeatable images.
- `--appearance <mode>`: Choose how to show the model. One of: `textured`, `clay`, `wireframe`, `bones`. Default: `textured`.
- `--view <view>`: Choose a camera view (default: three-quarter) One of: `three-quarter`, `front`, `side`, `back`.
- `--all-views`: Combine three-quarter, front, side, and back in one labeled 2x2 image.
- `--no-grid`: Hide the ground grid while keeping the ground plane and shadows.
- `--skeleton`: Overlay bone pivots and their parent connections on named model geometry.
- `--environment <preset>`: Choose neutral or biome-inspired lighting, sky, and ground. One of: `neutral`, `plains`, `desert`, `snowy`, `transparent`. Default: `neutral`.
- `--time-of-day <time>`: Choose the time for a biome environment (default: noon) One of: `noon`, `sunset`, `night`.
- `--width <pixels>`: Set each view's width in pixels; a four-view sheet is twice as wide. Default: `1024`.
- `--height <pixels>`: Set each view's height in pixels, including sheet labels; scaled canvases are limited to 4096 pixels per side and 32 Mi pixels combined. Default: `1024`.
- `--vanilla`: Default to loading vanilla Minecraft resources from mctools.dev for fallback textures.
- `--no-vanilla`: Default to skipping the vanilla Minecraft texture fallback. Per-entry `vanilla` in the manifest overrides this.
- `--port <port>`: Use a specific localhost port for the temporary render server.
- `--port-start <port>`: First port in the random temporary render server range. Default: `6200`.
- `--port-end <port>`: Last port in the random temporary render server range. Default: `6299`.
- `--stdin`: Keep the process alive and read render requests from stdin. Each line is <manifestPath> or <projectDir>|<manifestPath>.
- `--render-wait-ms <milliseconds>`: Default milliseconds to wait after loading each model before capture.
- `--canvas-timeout-ms <milliseconds>`: Milliseconds to wait for the viewer canvas to become visible. Default: `15000`.

#### `render skin <skin> [outputPath]`

Render one skin from a skin-pack project to an image.

Arguments:

- `<skin>`: Exact localization name or texture path from skins.json.
- `[outputPath]`: PNG path. Defaults to <localization_name>.png.

Options:

- `--gpu`: Prefer hardware GPU rendering instead of SwiftShader software WebGL.
- `--no-gpu`: Use software WebGL and skip hardware detection, for repeatable images.
- `--appearance <mode>`: Choose how to show the model. One of: `textured`, `clay`, `wireframe`, `bones`. Default: `textured`.
- `--view <view>`: Choose a camera view (default: three-quarter) One of: `three-quarter`, `front`, `side`, `back`.
- `--all-views`: Combine three-quarter, front, side, and back in one labeled 2x2 image.
- `--no-grid`: Hide the ground grid while keeping the ground plane and shadows.
- `--skeleton`: Overlay bone pivots and their parent connections on named model geometry.
- `--environment <preset>`: Choose neutral or biome-inspired lighting, sky, and ground. One of: `neutral`, `plains`, `desert`, `snowy`, `transparent`. Default: `neutral`.
- `--time-of-day <time>`: Choose the time for a biome environment (default: noon) One of: `noon`, `sunset`, `night`.
- `--width <pixels>`: Set each view's width in pixels; a four-view sheet is twice as wide. Default: `1024`.
- `--height <pixels>`: Set each view's height in pixels, including sheet labels; scaled canvases are limited to 4096 pixels per side and 32 Mi pixels combined. Default: `1024`.
- `--skins-json <path>`: Skin catalog path within the project. Default: `skins.json`.
- `--port <port>`: Use a specific localhost port for the temporary render server.
- `--port-start <port>`: First port in the random temporary render server range. Default: `6200`.
- `--port-end <port>`: Last port in the random temporary render server range. Default: `6299`.
- `--render-wait-ms <milliseconds>`: Extra milliseconds to wait before capture; capture always waits for the skin texture to load. Default: `0`.
- `--canvas-timeout-ms <milliseconds>`: Milliseconds to wait for the viewer canvas. Default: `15000`.

#### `render skinpack <skinsJsonPath> [outputFolder]`

Render every skin in a skin-pack catalog while reusing one browser session.

Arguments:

- `<skinsJsonPath>`: Path to skins.json within the project.
- `[outputFolder]`: Folder for rendered PNGs. Defaults to a folder based on the catalog serialize_name.

Options:

- `--gpu`: Prefer hardware GPU rendering instead of SwiftShader software WebGL.
- `--no-gpu`: Use software WebGL and skip hardware detection, for repeatable images.
- `--appearance <mode>`: Choose how to show the model. One of: `textured`, `clay`, `wireframe`, `bones`. Default: `textured`.
- `--view <view>`: Choose a camera view (default: three-quarter) One of: `three-quarter`, `front`, `side`, `back`.
- `--all-views`: Combine three-quarter, front, side, and back in one labeled 2x2 image.
- `--no-grid`: Hide the ground grid while keeping the ground plane and shadows.
- `--skeleton`: Overlay bone pivots and their parent connections on named model geometry.
- `--environment <preset>`: Choose neutral or biome-inspired lighting, sky, and ground. One of: `neutral`, `plains`, `desert`, `snowy`, `transparent`. Default: `neutral`.
- `--time-of-day <time>`: Choose the time for a biome environment (default: noon) One of: `noon`, `sunset`, `night`.
- `--width <pixels>`: Set each view's width in pixels; a four-view sheet is twice as wide. Default: `1024`.
- `--height <pixels>`: Set each view's height in pixels, including sheet labels; scaled canvases are limited to 4096 pixels per side and 32 Mi pixels combined. Default: `1024`.
- `--port <port>`: Use a specific localhost port for the temporary render server.
- `--port-start <port>`: First port in the random temporary render server range. Default: `6200`.
- `--port-end <port>`: Last port in the random temporary render server range. Default: `6299`.
- `--render-wait-ms <milliseconds>`: Extra milliseconds to wait before each capture; capture always waits for skin textures to load. Default: `0`.
- `--canvas-timeout-ms <milliseconds>`: Milliseconds to wait for the viewer canvas. Default: `15000`.

#### `render vanilla <type> <identifier> [outputPath]`

Render vanilla blocks, entities, or items to images. Use comma-separated identifiers or @filename to render several at once.

Arguments:

- `<type>`: Type of vanilla content to render (block, mob, entity, item, attachable) One of: `block`, `mob`, `entity`, `item`, `attachable`.
- `<identifier>`: Identifier(s) to render (e.g., 'oak_stairs', 'pig,cow,sheep', '@blocks.txt')
- `[outputPath]`: Output path: file for single item, directory for batch.

Options:

- `--gpu`: Prefer hardware GPU rendering instead of SwiftShader software WebGL.
- `--no-gpu`: Use software WebGL and skip hardware detection, for repeatable images.
- `--appearance <mode>`: Choose how to show the model. One of: `textured`, `clay`, `wireframe`, `bones`. Default: `textured`.
- `--view <view>`: Choose a camera view (default: three-quarter) One of: `three-quarter`, `front`, `side`, `back`.
- `--all-views`: Combine three-quarter, front, side, and back in one labeled 2x2 image.
- `--no-grid`: Hide the ground grid while keeping the ground plane and shadows.
- `--skeleton`: Overlay bone pivots and their parent connections on named model geometry.
- `--environment <preset>`: Choose neutral or biome-inspired lighting, sky, and ground. One of: `neutral`, `plains`, `desert`, `snowy`, `transparent`. Default: `neutral`.
- `--time-of-day <time>`: Choose the time for a biome environment (default: noon) One of: `noon`, `sunset`, `night`.
- `--width <pixels>`: Set each view's width in pixels; a four-view sheet is twice as wide. Default: `1024`.
- `--height <pixels>`: Set each view's height in pixels, including sheet labels; scaled canvases are limited to 4096 pixels per side and 32 Mi pixels combined. Default: `1024`.

#### `render structure <structureName> [outputPath]`

Render a structure from your project to an image.

Arguments:

- `<structureName>`: Name of the .mcstructure file to render.
- `[outputPath]`: Path to save the output PNG.

Options:

- `--gpu`: Prefer hardware GPU rendering instead of SwiftShader software WebGL.
- `--no-gpu`: Use software WebGL and skip hardware detection, for repeatable images.
- `--appearance <mode>`: Choose how to show the model. One of: `textured`, `clay`, `wireframe`, `bones`. Default: `textured`.
- `--view <view>`: Choose a camera view (default: three-quarter) One of: `three-quarter`, `front`, `side`, `back`.
- `--all-views`: Combine three-quarter, front, side, and back in one labeled 2x2 image.
- `--no-grid`: Hide the ground grid while keeping the ground plane and shadows.
- `--skeleton`: Overlay bone pivots and their parent connections on named model geometry.
- `--environment <preset>`: Choose neutral or biome-inspired lighting, sky, and ground. One of: `neutral`, `plains`, `desert`, `snowy`, `transparent`. Default: `neutral`.
- `--time-of-day <time>`: Choose the time for a biome environment (default: noon) One of: `noon`, `sunset`, `night`.
- `--width <pixels>`: Set each view's width in pixels; a four-view sheet is twice as wide. Default: `1024`.
- `--height <pixels>`: Set each view's height in pixels, including sheet labels; scaled canvases are limited to 4096 pixels per side and 32 Mi pixels combined. Default: `1024`.
- `--isolated`: Use isolated mode (skip vanilla resources)

#### `buildstructure <inputPath> [outputPath]`

Aliases: `buildstruct`

Build an .mcstructure file from IBlockVolume JSON or a structure program (JavaScript)

Arguments:

- `<inputPath>`: Path to an IBlockVolume JSON file or a structure program (.js), or '-' to read from stdin.
- `[outputPath]`: Path to save the .mcstructure file.

Options:

- `--preview <path>`: Also render a PNG preview image to the specified path.
- `--overwrite`: Overwrite existing files without prompting.
- `--isolated`: Use isolated mode for preview (skip vanilla resources)
- `--program`: Treat the input as a structure program (implied for .js/.mjs/.cjs input)
- `--program-seed <seed>`: Seed for api.random/api.pick in a structure program.
- `--base <path>`: Existing .mcstructure for a structure program to edit.

### Server

#### `serve [features]`

Aliases: `server`

Start web server with Bedrock Dedicated Server support.

Arguments:

- `[features]`: Server features: all, allwebservices, basicwebservices, dedicatedserver.

Options:

- `--port <port>`: Server port (default: 6126)
- `--adminpc <passcode>`: Admin passcode.
- `--displaypc <passcode>`: Display read-only passcode.
- `--fullropc <passcode>`: Full read-only passcode.
- `--updatepc <passcode>`: Update state passcode.
- `--source-server-path <path>`: Path to source BDS installation.
- `--direct-server-path <path>`: Path to run BDS directly.
- `--gametest`: Enable GameTest framework.
- `--slot <slot>`: Server slot to use (default: 0)
- `--timeout <seconds>`: Auto-exit after N seconds (for testing)
- `--force-ink`: Force Ink UI even if not a TTY (for testing)
- `--mcp-require-auth`: Require authentication for MCP endpoint even from localhost.
- `--log-file <path>`: Write all server output to a log file continuously.

#### `mcp`

Run this command line as a local MCP server.

Options:

- `--input <folder>`: Same as -i/--input-folder: the working folder for MCP operations.

#### `dedicatedserve`

Aliases: `bds`, `dedicated`

Start only the Bedrock Dedicated Server (no web UI)

Options:

- `--source-server-path <path>`: Path to source BDS installation.
- `--direct-server-path <path>`: Path to run BDS directly.
- `--gametest`: Enable GameTest framework.
- `--slot <slot>`: Server slot to use (default: 0)

#### `passcodes`

Aliases: `pc`

Shows active pass codes for web server validation.

#### `setserverprops`

Aliases: `serverprops`

Display or set server properties.

Options:

- `--domain <name>`: Server domain name.
- `--port <port>`: Server port.
- `--title <title>`: Server title.
- `--motd <message>`: Server message of the day.

#### `minecrafteulaandprivacystatement`

Aliases: `eula`

See the Minecraft End User License Agreement.

Options:

- `--accept`: Accept the EULA + Privacy Statement non-interactively (no prompt). Equivalent to setting MCTOOLS_I_ACCEPT_EULA_AT_MINECRAFTDOTNETSLASHEULA=true.
- `--status`: Print current EULA acceptance state and exit. Honours --json.

### Validation

#### `validate [suite] [exclusions] [aggregateReports]`

Aliases: `val`

Validate the current project.

Arguments:

- `[suite]`: Specifies the type of validation suite to run: 'main' (default, most common checks), 'addon' (add-on packaging and structure checks), 'currentplatform' (platform-specific compatibility checks), 'marketplace' (Marketplace submission zip layout, Store Art, and image formats), 'all' (every available validator), 'default' (alias for main) One of: `all`, `default`, `addon`, `currentplatform`, `main`, `marketplace`. Default: `main`.
- `[exclusions]`: Specifies a comma-separated list of tests to exclude, e.g., PATHLENGTH,PACKSIZE.
- `[aggregateReports]`: Specify 'aggregate' to aggregate reports across projects at the end of the run. One of: `aggregatenoindex`, `aggregate`, `true`, `false`, `1`, `0`.

Options:

- `--offer-type <type>`: The Marketplace offer the package is for. The marketplace suite needs it for offer-specific layout and Store Art checks. One of: `world`, `addon`, `skin`, `texture`, `persona`, `music`, `mashup`, `edu`.

#### `aggregatereports [buildContentIndex]`

Aliases: `aggr`

Aggregates exported metadata about projects.

Arguments:

- `[buildContentIndex]`: Whether to build a content index. One of: `index`, `noindex`, `true`, `false`, `1`, `0`.

#### `search <search> [annotationCategory]`

Aliases: `s`

Uses a content index to perform a search.

Arguments:

- `<search>`: Search term to use.
- `[annotationCategory]`: Annotation category to search for.

### World

#### `world [mode]`

Display or set world settings.

Arguments:

- `[mode]`: Use 'set' to modify world settings.

#### `ensureworld`

Create/ensure a flat GameTest world for a project.
