# Pixel art for icons and textures

Use this for item icons, block textures, and other flat PNGs. Mob textures come from `designModel` instead.

## What to draw

- **Item icons:** 16x16 with a transparent background. Fill most of the frame, give the shape a dark outline, and use three or four shades of each material, lit from the top left. Tools and weapons usually run diagonally with the handle at the bottom left. Vanilla icons use about 7 to 11 colors; one or two flat colors look like a placeholder.
- **Block textures:** 16x16 with no outline. Use four or more close shades so the face has some grain, and make opposite edges continue into each other, because the face repeats across neighboring blocks. Keep every pixel opaque unless the block is meant to be see-through, such as glass, leaves, or plants (see the create-block skill for the material that shows transparency).
- **Other sizes:** match what the file is for. Armor layers are 64x32. Mob textures use the `texture_width` and `texture_height` in the model's `.geo.json`.

## Writing the image

Call `writeImageFileFromPixelArt` with:

- `filePath`: a new, unused, fully resolved absolute path in the resource pack, such as `<project>/resource_packs/<pack>/textures/items/<id>_custom_1.png`. The tool is create-only: it refuses existing files and paths that go through a symlink, such as `/tmp` on macOS (use `/private/tmp`).
- `lines`: one string per pixel row, top to bottom, each exactly as long as the image is wide.
- `palette`: each character's color, such as `{ "o": { "hex": "#3B2A12" } }`. Use `#RRGGBBAA` for partial transparency. A space is always transparent; don't map it.
- `scale` (optional): enlarges each pixel. Leave it out for the real texture.

This draws a 16x16 pocket compass icon:

```json
{
  "filePath": "/absolute/path/to/project/resource_packs/demo_rp/textures/items/pocket_compass_custom_1.png",
  "lines": [
    "      oooo      ",
    "    oobhhboo    ",
    "   obhwwwwbbo   ",
    "  ohwwwwgwwwbo  ",
    "  obwwwwrwwwbo  ",
    " ohwwwwwrwwwwbo ",
    " obwwwwrrswwsbo ",
    " obwwwwrkswwsbo ",
    " obwwwwkksswsbo ",
    " obwwwwwkwwwsbo ",
    " obswwwwkwwssbo ",
    "  obswwwwwssbo  ",
    "  obbsssssssbo  ",
    "   obbbbbbbbo   ",
    "    oobbbboo    ",
    "      oooo      "
  ],
  "palette": {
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
```

Count the rows and their lengths before you call the tool: a short row shifts the art, and a missing row changes the image size.

After the tool succeeds, point the atlas entry at the new file as the SKILL.md describes, adding a new key if anything outside the request uses the old one. Never delete, rename, or empty the old PNG to reuse its name.

If the tool refuses because image writes aren't enabled, don't draw the PNG another way. The refusal names the `prefs.json` that decides (usually `<project>/.mct/mcp/prefs.json`). Ask whether the user wants you to set `"allowImageFileWritesInDescendentFolders": true` in it, do so only after they say yes (keeping any other settings in the file), and then call the tool again. It reads that file on every call, so no restart is needed. Validation and export skip `.mct/`.

## Check the result

The tool returns the image it wrote. Look at it before you finish: the shape should read as the object at a glance, the colors should match the request, and icons should have a transparent background while block textures fill the frame. If it's off, write a new revision under another unused name (`_custom_2`) and point the atlas at that one.
