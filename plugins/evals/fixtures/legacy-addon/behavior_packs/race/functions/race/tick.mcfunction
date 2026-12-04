# Red wool marks the finish line; lime concrete counts a lap.
execute @a ~ ~ ~ detect ~ ~-1 ~ wool 14 tag @s add finished
execute @p ~ ~ ~ detect ~ ~-1 ~ concrete 5 scoreboard players add @s laps 1
