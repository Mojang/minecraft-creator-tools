import { system } from "@minecraft/server";

system.beforeEvents.startup.subscribe((event) => {
  event.blockComponentRegistry.registerCustomComponent("chime:ring", {
    onPlayerInteract: ({ block, dimension }) => {
      dimension.playSound("chime.amethyst_block", block.center());
    },
  });
});
