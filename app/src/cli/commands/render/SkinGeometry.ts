// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { SkinModelTarget } from "../../../minecraft/skins/Skin";

type Vector3 = [number, number, number];
type Vector2 = [number, number];

interface ISkinCube {
  origin: Vector3;
  size: Vector3;
  uv: Vector2;
  inflate?: number;
  mirror?: boolean;
}

interface ISkinBone {
  name: string;
  parent?: string;
  pivot: Vector3;
  cubes?: ISkinCube[];
  locators?: Record<string, Vector3>;
}

function cube(origin: Vector3, size: Vector3, uv: Vector2, inflate?: number, mirror?: boolean): ISkinCube {
  return {
    origin,
    size,
    uv,
    ...(inflate === undefined ? {} : { inflate }),
    ...(mirror === undefined ? {} : { mirror }),
  };
}

function bone(
  name: string,
  pivot: Vector3,
  parent?: string,
  cubes?: ISkinCube[],
  extras?: Pick<ISkinBone, "locators">
): ISkinBone {
  return { name, ...(parent ? { parent } : {}), pivot, ...(cubes ? { cubes } : {}), ...extras };
}

function createSkinBones(slim: boolean): ISkinBone[] {
  const armWidth = slim ? 3 : 4;
  const armPivotY = slim ? 21.5 : 22;
  const armOriginY = slim ? 11.5 : 12;
  const rightArmOriginX = slim ? -7 : -8;
  const itemY = slim ? 14.5 : 15;

  return [
    bone("root", [0, 0, 0]),
    bone("waist", [0, 12, 0], "root"),
    bone("body", [0, 24, 0], "waist", [cube([-4, 12, -2], [8, 12, 4], [16, 16])]),
    bone("head", [0, 24, 0], "body", [cube([-4, 24, -4], [8, 8, 8], [0, 0])]),
    bone("hat", [0, 24, 0], "head", [cube([-4, 24, -4], [8, 8, 8], [32, 0], 0.5)]),
    bone("rightLeg", [-1.9, 12, 0], "root", [cube([-3.9, 0, -2], [4, 12, 4], [0, 16])]),
    bone("rightPants", [-1.9, 12, 0], "rightLeg", [cube([-3.9, 0, -2], [4, 12, 4], [0, 32], 0.25)]),
    bone("leftLeg", [1.9, 12, 0], "root", [cube([-0.1, 0, -2], [4, 12, 4], [16, 48], undefined, slim)]),
    bone("leftPants", [1.9, 12, 0], "leftLeg", [cube([-0.1, 0, -2], [4, 12, 4], [0, 48], 0.25)]),
    bone("leftArm", [5, armPivotY, 0], "body", [cube([4, armOriginY, -2], [armWidth, 12, 4], [32, 48])]),
    bone("leftSleeve", [5, armPivotY, 0], "leftArm", [cube([4, armOriginY, -2], [armWidth, 12, 4], [48, 48], 0.25)]),
    bone("leftItem", [6, itemY, 1], "leftArm"),
    bone("rightArm", [-5, armPivotY, 0], "body", [
      cube([rightArmOriginX, armOriginY, -2], [armWidth, 12, 4], [40, 16]),
    ]),
    bone("rightSleeve", [-5, armPivotY, 0], "rightArm", [
      cube([rightArmOriginX, armOriginY, -2], [armWidth, 12, 4], [40, 32], 0.25),
    ]),
    bone("rightItem", [-6, itemY, 1], "rightArm", undefined, { locators: { lead_hold: [-6, itemY, 1] } }),
    bone("jacket", [0, 24, 0], "body", [cube([-4, 12, -2], [8, 12, 4], [16, 32], 0.25)]),
    bone("cape", [0, 24, -3], "body"),
  ];
}

export function createSkinGeometry(modelTarget: SkinModelTarget): string {
  const slim = modelTarget === SkinModelTarget.CustomSlim;
  const identifier = slim ? "geometry.humanoid.customSlim" : "geometry.humanoid.custom";
  return JSON.stringify({
    format_version: "1.12.0",
    "minecraft:geometry": [
      {
        description: {
          identifier,
          texture_width: 64,
          texture_height: 64,
          visible_bounds_width: 1,
          visible_bounds_height: 2,
          visible_bounds_offset: [0, 1, 0],
        },
        bones: createSkinBones(slim),
      },
    ],
  });
}
