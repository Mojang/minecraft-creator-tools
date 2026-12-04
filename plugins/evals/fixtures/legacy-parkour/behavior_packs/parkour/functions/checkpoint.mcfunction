# Any color of wool is a checkpoint; a gold block is the finish.
execute @a ~ ~ ~ detect ~ ~-1 ~ wool -1 spawnpoint @s ~ ~ ~
execute @a ~ ~ ~ detect ~ ~-1 ~ gold_block 0 tag @s add finished
