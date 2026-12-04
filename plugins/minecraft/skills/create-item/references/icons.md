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

## What makes a good icon

- A transparent background, with the item filling most of the 16x16 frame.
- A dark outline and three or four shades of each material, lit from the top left. Vanilla icons use about 7 to 11 colors; one or two flat colors look like a placeholder.
- Tools and weapons usually run diagonally with the handle at the bottom left.
- A silhouette that says what the item is. Draw the parts that set it apart from similar items, such as a shovel's flat blade against a hoe's bent one.

## Redrawing an icon

Use this to restyle an existing item or replace a generated placeholder. Armor textures follow the same create-only rule; see `references/armor.md`.

1. **Draw a new file.** Call `writeImageFileFromPixelArt` with `lines` and a `palette` in the format above (a flat `{ "o": { "hex": "#3B2A12" } }` map; there's no `scaleMode` or `generate` here, and a space is always transparent). Pass `filePath` as a new, unused, fully resolved absolute path in the same resource pack, such as `<project>/resource_packs/<pack>/textures/items/<id>_custom_1.png`, and choose a new suffix for every revision. The tool never overwrites an existing file, and refuses paths that go through a symlink, such as `/tmp` on macOS (use `/private/tmp`).
2. **Wait for success.** The tool returns the image, so you can check it. If it refuses because the path exists, choose another unused name.
3. **Point the item at it.** In `resource_packs/<pack>/textures/item_texture.json`, change only `texture_data["<namespace>:<id>"].textures` to `textures/items/<id>_custom_1` (no `.png`). Keep the key, the item's `minecraft:icon`, and every other entry unchanged. If another item's `minecraft:icon` uses the same key, add a new key for the new image and point only this item's `minecraft:icon` at it instead.
4. **Keep the old image.** Don't delete, rename, or empty it to reuse its name.

If a tool refuses because image writes aren't enabled, don't draw the PNG some other way. The refusal names the `prefs.json` that decides (usually `<project>/.mct/mcp/prefs.json`, in the folder with `behavior_packs/` and `resource_packs/`). Tell the user that Creator Tools can write the icon once that file has `"allowImageFileWritesInDescendentFolders": true`, ask whether they want you to set it, and do so only after they say yes, keeping any other settings in the file. The tool reads that file on every call, so call it again right away. Validation and export skip `.mct/`.

## Check the result

Look at the icon before you finish. Check that the silhouette reads as the item at a glance, the colors match the request, and the background is transparent. If it doesn't, draw another revision under a new name and point the atlas at that one.
