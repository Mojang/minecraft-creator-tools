# Item icons

## Drawing the icon in the item definition

For a new item, `createMinecraftContent` draws the icon from pixel art and registers it in `item_texture.json`. It needs no image permission. Add `icon` to the item; this one draws a 16x16 pocket compass:

```json
"icon": {
  "generate": { "type": "none" },
  "pixelArt": [
    {
      "scaleMode": "exact",
      "lines": [
        "......oooo......",
        "....oobhhboo....",
        "...obhwwwwbbo...",
        "..ohwwwwgwwwbo..",
        "..obwwwwrwwwbo..",
        ".ohwwwwwrwwwwbo.",
        ".obwwwwrrswwsbo.",
        ".obwwwwrkswwsbo.",
        ".obwwwwkksswsbo.",
        ".obwwwwwkwwwsbo.",
        ".obswwwwkwwssbo.",
        "..obswwwwwssbo..",
        "..obbsssssssbo..",
        "...obbbbbbbbo...",
        "....oobbbboo....",
        "......oooo......"
      ],
      "palette": {
        ".": { "hex": "#00000000" },
        "o": { "hex": "#3B2A12" },
        "b": { "hex": "#B5893A" },
        "h": { "hex": "#E3C26A" },
        "w": { "hex": "#EDE6D3" },
        "s": { "hex": "#C9BFA6" },
        "g": { "hex": "#FFFFFF" },
        "r": { "hex": "#C8322B" },
        "k": { "hex": "#2B2B33" }
      }
    }
  ]
}
```

- `"generate": { "type": "none" }` keeps the background transparent, and `"scaleMode": "exact"` makes each character one pixel.
- Write exactly 16 strings of exactly 16 characters. A space is transparent, and so is a key mapped to `#00000000`, which keeps the rows easy to count.
- Running the tool again won't replace an icon that already exists. To change one, follow "Redrawing an icon" below.

Swords and tools run diagonally, with the tip at the top right and the handle at the bottom left. This flame sword has a three-shade blade (light on the lit edge, dark on the shadow edge), a crossguard, a grip, and a pommel, all inside a dark outline. Keep the outline and the shapes, and change the palette or blade shape for other swords and tools:

```json
"pixelArt": [
  {
    "scaleMode": "exact",
    "lines": [
      "                ",
      "            oo  ",
      "           ollo ",
      "          olmdo ",
      "         olmdo  ",
      "        olmdo   ",
      "   o   olmdo    ",
      "  oGo olmdo     ",
      "   oGolmdo      ",
      "    ogodo       ",
      "   ohogo        ",
      "  oho ogo       ",
      " oppo  o        ",
      " opo            ",
      "  o             ",
      "                "
    ],
    "palette": {
      "o": { "hex": "#2B1D1D" },
      "l": { "hex": "#FFE07A" },
      "m": { "hex": "#FF8C1A" },
      "d": { "hex": "#C83214" },
      "G": { "hex": "#8F673C" },
      "g": { "hex": "#5C4026" },
      "h": { "hex": "#6E482A" },
      "p": { "hex": "#FFC83D" }
    }
  }
]
```

## What makes a good icon

Follow the rules in step 6 of this skill's SKILL.md. Beyond them:

- Vanilla icons use about 7 to 11 colors; one or two flat colors look like a placeholder.
- Draw the parts that set the item apart from similar ones, such as a shovel's flat blade against a hoe's bent one.
- 32x32 also works for a redrawn file, with the same proportions.

## Redrawing an icon

Use this to restyle an existing item or replace a generated placeholder. Armor textures follow the same create-only rule; see `references/armor.md`.

1. **Draw a new file.** Call `writeImageFileFromPixelArt` with `lines` and a `palette` in the format above (a flat `{ "o": { "hex": "#3B2A12" } }` map; there's no `scaleMode` or `generate` here, and a space is always transparent). Pass `filePath` as a new, unused, fully resolved absolute path in the same resource pack, such as `<project>/resource_packs/<pack>/textures/items/<id>_custom_1.png`, and choose a new suffix for every revision. The tool never overwrites an existing file, and refuses paths that go through a symlink, such as `/tmp` on macOS (use `/private/tmp`).
2. **Wait for success.** The tool returns the image, so you can check it. If it refuses because the path exists, choose another unused name.
3. **Point the item at it.** In `resource_packs/<pack>/textures/item_texture.json`, change only `texture_data["<namespace>:<id>"].textures` to `textures/items/<id>_custom_1` (no `.png`). Keep the key, the item's `minecraft:icon`, and every other entry unchanged. If another item's `minecraft:icon` uses the same key, add a new key for the new image and point only this item's `minecraft:icon` at it instead.
4. **Keep the old image.** Don't delete, rename, or empty it to reuse its name.

If a tool refuses because image writes aren't enabled, don't draw the PNG some other way. The refusal names the `prefs.json` that decides (usually `<project>/.mct/mcp/prefs.json`, in the folder with `behavior_packs/` and `resource_packs/`). Tell the user that Creator Tools can write the icon once that file has `"allowImageFileWritesInDescendentFolders": true`, ask whether they want you to set it, and do so only after they say yes, keeping any other settings in the file. The tool reads that file on every call, so call it again right away. Validation and export skip `.mct/`.

## Check the result

Preview every new or redrawn icon before you finish. Call `renderProjectContent` with the project folder as `projectPath`, `contentType` `"item"`, and the item's identifier as `name`; it draws the icon the way the game finds it, through the item's `minecraft:icon` and `textures/item_texture.json`. Without that tool, open the PNG the atlas names. Then check:

- **The icon is wired.** The response names the file it drew and anything missing, and it should be your new PNG. If it isn't, fix the reference, not the art: the item's `minecraft:icon` names a key in `texture_data`, and that key's `textures` is the PNG's path from the resource pack root, without `.png`.
- **It reads as the item at a glance**, with the colors the user asked for and the rules in step 6. The preview draws the icon on an inventory slot, so open the PNG itself to check that its background is transparent.

If the art fails, draw another revision under a new name (see "Redrawing an icon") and point the atlas at that one.
