# Typecheck Script API code

Check scripts against the `@minecraft/server` version in the behavior pack manifest, the way Minecraft runs them: modern JavaScript with no browser or Node.js globals. Install the type packages in a scratch folder outside the add-on, so the project never gets a `package.json` or `node_modules`.

## Commands

Replace `2.11.0` with the manifest's version, and add any other `@minecraft/*` module the manifest declares to the install, such as `@minecraft/server-ui@2.3.0`. Run the check from the project folder and pass the manifest's `entry` script, quoted; TypeScript follows its imports. The install downloads TypeScript and the typings from npm, so tell the user before the first run if your environment asks before network access.

macOS or Linux:

```bash
types="${TMPDIR:-/tmp}/minecraft-types-2.11.0"
npm install --prefix "$types" --no-audit --no-fund --ignore-scripts typescript@5.9.3 @minecraft/server@2.11.0
node "$types/node_modules/typescript/bin/tsc" --noEmit --allowJs --checkJs --skipLibCheck --target es2022 --module es2022 --moduleResolution bundler --lib es2022 --baseUrl "$types/node_modules" "behavior_packs/<pack>/scripts/main.js"
```

Windows PowerShell:

```powershell
$types = Join-Path $env:TEMP "minecraft-types-2.11.0"
npm install --prefix $types --no-audit --no-fund --ignore-scripts typescript@5.9.3 "@minecraft/server@2.11.0"
node "$types\node_modules\typescript\bin\tsc" --noEmit --allowJs --checkJs --skipLibCheck --target es2022 --module es2022 --moduleResolution bundler --lib es2022 --baseUrl "$types\node_modules" "behavior_packs\<pack>\scripts\main.js"
```

If `npm install` exits with an error, fix that first; a failed install makes every import look missing. The scripts typecheck when the `node` line prints nothing and exits with 0. Run the install once per version and reuse the folder; after edits, only the `node` line needs to run again. The folder name includes the version so different versions don't mix; if it holds anything other than this install, pick another name.

`--lib es2022` leaves out browser and Node.js globals. Minecraft has none of them except `console`, which the typings don't declare, so use `system.runTimeout` and `system.runInterval` instead of `setTimeout` and `setInterval`. For TypeScript sources, check the `.ts` entry the same way; Minecraft still loads the compiled `.js` file named in the manifest.

## Reading errors

- `Cannot find name 'console'`: leave out debug logging. `console` exists in game, but the typings don't declare it.
- `Property 'radius' does not exist on type 'unknown'`: cast custom component parameters, as in `/** @type {{ radius?: number }} */ (params ?? {})`.
- `Property 'getEquipment' does not exist on type 'EntityComponent'` (or `addRider`, `currentValue`, `container`): the manifest declares a version before 1.18.0, where `getComponent` results aren't typed. Cast the result to the component type if that version's typings export it. If they don't, the API is newer than the declared version, so ask before changing it: the table in SKILL.md doesn't list 1.x releases.
- `has no exported member 'X'`, or `Property 'X' does not exist on type 'Y'`: `X` is newer than the declared version, or doesn't exist. Check the facts below and the table in SKILL.md; don't guess a similar name.
- `Expected 2 arguments, but got 4` on `applyKnockback`: 2.x takes `({ x, z }, verticalStrength)`. Normalize the old direction and multiply it by the old horizontal strength.
- `Type '"x"' is not assignable to type 'SomeEnum'`: import the enum and use its member, such as `EntityDamageCause.magic`.
- `Cannot find module '@minecraft/server-ui'`: add the module to the manifest's `dependencies` and to the install command.
- `Argument of type '"demo:is_on"' is not assignable to parameter of type 'keyof BlockStateSuperset'`: expected for custom block states; see below.

## Custom block states

The typings list only vanilla block states, so `getState("demo:is_on")` and `withState("demo:is_on", true)` report the name even though the code works in game. To get a clean check, cast the name to `keyof BlockStateSuperset`, which `@minecraft/vanilla-data` exports (`@minecraft/server` doesn't):

```js
const IS_ON = /** @type {keyof import("@minecraft/vanilla-data").BlockStateSuperset} */ ("demo:is_on");
```

```ts
import type { BlockStateSuperset } from "@minecraft/vanilla-data";
const IS_ON = "demo:is_on" as keyof BlockStateSuperset;
```

Both are type-only, so the pack doesn't need a `@minecraft/vanilla-data` dependency.

## API facts by version

Each fact was checked against the published typings of every stable `@minecraft/server` version from 1.0.0 to 2.11.0.

- 2.0.0 replaced `world.beforeEvents.worldInitialize` with `system.beforeEvents.startup` for registering components, renamed the block callback `onPlayerDestroy` to `onPlayerBreak` and `world.afterEvents.worldInitialize` to `worldLoad`, changed `applyKnockback`, and removed `runCommandAsync` (use `runCommand`).
- Before 1.18.0, `getComponent` returns an untyped component, so `getEquipment`, `addRider`, health, and inventory calls don't typecheck without a cast.
- Button input (`world.afterEvents.playerButtonInput` with `button` and `newButtonState`, `player.inputInfo`, `InputButton`, and `ButtonState`) needs 1.18.0.
- The block callback `onBreak` needs 2.4.0, `onRedstoneUpdate` needs 2.5.0, and custom slash commands (`customCommandRegistry` on the startup event) need 2.1.0.
- Before-events have their own minimums: `itemUse` 1.4.0, `playerBreakBlock` 1.6.0, `explosion` 1.9.0, and `playerInteractWithBlock` 1.15.0. No stable version has `chatSend`. Before-events run in restricted-execution mode, so wrap world changes in `system.run`.
- `system.runJob` and `system.waitTicks` need 1.12.0.
- Store data with `setDynamicProperty` on the world, an entity, or an item stack. It needs no registration (no stable version has `DynamicPropertiesDefinition`), and blocks have no dynamic properties.
- No stable version has `player.startRiding`; use the rideable component's `addRider`.
- `onPlace` has no `player`; `beforeOnPlayerPlace` does.
