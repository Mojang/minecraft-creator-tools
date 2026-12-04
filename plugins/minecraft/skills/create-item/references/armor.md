# Making custom armor visible when worn

`createMinecraftContent` gives armor items `minecraft:wearable` and `minecraft:armor`, which make them equippable and protective. To draw the armor on the player, each piece also needs an **attachable** in the resource pack and an **armor texture**.

## 1. Armor textures

Bedrock armor uses two 64x32 textures laid out like the vanilla armor textures:

- Layer 1 (`<material>_1.png`): helmet, chestplate, and boots.
- Layer 2 (`<material>_2.png`): leggings.

Save them in `resource_packs/<pack>/textures/models/armor/` with Creator Tools' image tools, at unused filenames. If a tool says image writes aren't enabled, offer to create `.mct/mcp/prefs.json` as `references/icons.md` describes; never create it without the user's yes, and don't write the PNG some other way. For a quick placeholder, a solid-color 64x32 PNG works: `writeImageFileFromSvg` with a `width` of 64, a `height` of 32, and a single `<rect>`. For a proper look, start from Mojang's vanilla textures in the `Mojang/bedrock-samples` GitHub repository (`resource_pack/textures/models/armor/iron_1.png` and `iron_2.png`) and recolor them, so the pixels line up with the armor geometry.

The image tools create new files only. When redrawing existing armor, choose an unused filename for each changed layer (for example `ruby_custom_1.png`), then use your agent's normal JSON-editing tools to update `description.textures.default` in each affected attachable's `minecraft:attachable` object to the new path without `.png`. Keep the old image, unrelated attachable fields, and enchanted-texture reference unchanged. Armor layers use attachable references, not `item_texture.json`; an inventory icon is a separate image handled by design-model step 5.

## 2. One attachable per armor piece

Create `resource_packs/<pack>/attachables/<item id>.json`. Example for a chestplate:

```json
{
  "format_version": "1.10.0",
  "minecraft:attachable": {
    "description": {
      "identifier": "tinker:brass_chestplate",
      "materials": { "default": "armor", "enchanted": "armor_enchanted" },
      "textures": {
        "default": "textures/models/armor/brass_1",
        "enchanted": "textures/misc/enchanted_actor_glint"
      },
      "geometry": { "default": "geometry.humanoid.armor.chestplate" },
      "scripts": { "parent_setup": "variable.chest_layer_visible = 0.0;" },
      "render_controllers": ["controller.render.armor"]
    }
  }
}
```

Change these per piece:

| Piece      | `geometry.default`                   | `parent_setup`                         | Texture layer |
| ---------- | ------------------------------------ | -------------------------------------- | ------------- |
| Helmet     | `geometry.humanoid.armor.helmet`     | `variable.helmet_layer_visible = 0.0;` | `_1`          |
| Chestplate | `geometry.humanoid.armor.chestplate` | `variable.chest_layer_visible = 0.0;`  | `_1`          |
| Leggings   | `geometry.humanoid.armor.leggings`   | `variable.leg_layer_visible = 0.0;`    | `_2`          |
| Boots      | `geometry.humanoid.armor.boots`      | `variable.boot_layer_visible = 0.0;`   | `_1`          |

The `identifier` must match the item's identifier exactly. The geometry, materials, render controller, and glint texture are vanilla, so they don't need to exist in the pack.

## 3. Check it

Run the debug-addon validation script. Then tell the user to equip the piece in game (or in `npx -y @minecraft/creator-tools@latest view`) to confirm it shows up; validation can't confirm the look.
