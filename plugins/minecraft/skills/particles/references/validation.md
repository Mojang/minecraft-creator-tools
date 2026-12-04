# Checking particle changes

## Validate

Typecheck any script you changed first (see below), then validate with a fresh run.

The debug-addon skill's summary script is the easiest way: load that skill (`getSkill` with `debug-addon`, or `mct skills debug-addon`) and run the summary command it gives, with the project folder in quotes. It validates fresh every time.

Without it, run the CLI with a fresh report written to a new empty folder outside the project, not the project's `out/`. On macOS or Linux:

```bash
report="$(mktemp -d)" && npx -y @minecraft/creator-tools@latest validate -i "<project-folder>" -o "$report" --json --force
echo "exit code: $?"
```

In PowerShell:

```powershell
$report = New-Item -ItemType Directory -ErrorAction Stop -Path (Join-Path $env:TEMP ("mct-validate-" + [guid]::NewGuid()))
npx -y @minecraft/creator-tools@latest validate -i "<project-folder>" -o "$($report.FullName)" --json --force
"exit code: $LASTEXITCODE"
```

Without `--force`, Creator Tools can return the report from an earlier run, so a file you just added can pass with the old result. Read the report's error and warning totals, and make sure it includes your project. Exit code `0` means no errors, though there can still be warnings; `3` means errors, `4` a failed test, `1` that validation couldn't start, and `5` that a project couldn't be processed, in which case the JSON can leave that project out.

In an existing add-on, validate once before you change anything when you can, so you can tell which findings are new. Fix the findings your change caused and report the others separately. If an existing problem stops the effect from working, explain it and ask before editing unrelated content. Delete the report folder when you're done with it.

## Problems validation won't catch

Validation passes on all of these, so check them by reading the files:

- **The block or item is below `format_version` `1.21.90`** but lists a 2.x custom component (a key under `components`). The component never runs. Raise the version, and move any `minecraft:custom_components` array entries to their own keys. Don't raise the behavior pack's `min_engine_version` to match; follow step 4 of the main guide to ask the user first.
- **Nothing starts the particle.** No block, item, script, command, animation, or controller names its exact identifier.
- **The emitter never ends.** A custom particle started by a script, command, block tick, or animation keyframe uses `minecraft:emitter_lifetime_looping`, or `minecraft:emitter_lifetime_expression` without an `expiration_expression` that becomes true. Use `minecraft:emitter_lifetime_once`.
- **The emitter doesn't emit what you designed.** A custom particle uses `minecraft:emitter_rate_manual`, which gives a single particle when a script or command starts it. Use `minecraft:emitter_rate_instant` or `minecraft:emitter_rate_steady`.
- **A vanilla particle is missing its Molang values**, such as `minecraft:note_particle` without `variable.note_color` (black notes).
- **A manifest's `min_engine_version` changed** without the user approving it, whether you raised it or a create step reset it. Restore the original value, and if the effect needs a newer floor, ask (main guide, step 4).
- **The script module's `entry` is a `.ts` file**, which Minecraft won't load. Point it at the emitted `.js` file, or include the build that emits it.
- **A second script module or entry file**, or the same component registered twice, after adding to a pack that already had scripts.
- **The trigger doesn't match the request**, such as an effect "while moving" that also plays while the mob stands still.

## Problems validation reports, but not always as errors

- `basic_render_parameters.texture` points to a custom texture that wasn't written. This shows up only as a warning ("Link to texture is not found in this pack"), so check that the PNG exists in the resource pack even when validation reports zero errors. The same warning for the vanilla atlas `textures/particle/particles` is expected: the game provides it. Another vanilla `textures/particle/...` path is fine only if the target game version ships that texture. Never copy a vanilla particle texture into the pack, which would replace it for every particle in the game.

## Typecheck scripts

Typecheck new or changed scripts against the `@minecraft/server` version in the behavior pack manifest, from a scratch folder outside the add-on. The commands are in add-script's `references/typecheck.md` (`getSkill` with `add-script` and that file, or `mct skills add-script references/typecheck.md`); pass the entry or source file in quotes. Fix API names instead of hiding errors.

## In the game

- With cheats on, `/particle <identifier> ~ ~1 ~` quickly shows a particle that ends on its own. Test a particle meant for a controller state through its mob instead, and check that it stops when the state ends. Vanilla particles that need Molang values may look wrong from `/particle`; test those with the real trigger.
- Then use the real trigger: place or click the block, use the item, open the chest, or spawn the mob and make it move. Check that the effect stops when it should.
- For entities, a client entity `particle_effects` map alone shows nothing; the animation or controller has to run.
- `npx -y @minecraft/creator-tools@latest view -i "<project-folder>"` opens a browser preview for browsing content. Suggest it to the user rather than running it yourself, because it keeps running until they stop it. The game is the final check for particles.
