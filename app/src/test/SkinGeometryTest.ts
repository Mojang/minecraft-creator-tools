// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import * as B from "babylonjs";
import { PNG } from "pngjs";
import { SkinModelTarget } from "../minecraft/skins/Skin";
import { createSkinGeometry } from "../cli/commands/render/SkinGeometry";
import { ModelMeshFactory } from "../UX/world/ModelMeshFactory";

interface IGeometryCube {
  size: number[];
  mirror?: boolean;
}

interface IGeometryBone {
  name: string;
  cubes?: IGeometryCube[];
}

function parseGeometry(target: SkinModelTarget) {
  const document = JSON.parse(createSkinGeometry(target));
  return document["minecraft:geometry"][0] as {
    description: { identifier: string; texture_width: number; texture_height: number };
    bones: IGeometryBone[];
  };
}

describe("SkinGeometry", () => {
  it("creates canonical classic player geometry", () => {
    const geometry = parseGeometry(SkinModelTarget.Custom);
    expect(geometry.description).to.include({
      identifier: "geometry.humanoid.custom",
      texture_width: 64,
      texture_height: 64,
    });
    expect(geometry.bones.find((bone) => bone.name === "rightArm")?.cubes?.[0].size).to.deep.equal([4, 12, 4]);
    expect(geometry.bones.find((bone) => bone.name === "leftLeg")?.cubes?.[0].mirror).to.equal(false);
    expect(geometry.bones.map((bone) => bone.name)).to.include.members(["hat", "jacket", "leftSleeve", "rightSleeve"]);
  });

  it("creates canonical slim player geometry", () => {
    const geometry = parseGeometry(SkinModelTarget.CustomSlim);
    expect(geometry.description.identifier).to.equal("geometry.humanoid.customSlim");
    expect(geometry.bones.find((bone) => bone.name === "rightArm")?.cubes?.[0].size).to.deep.equal([3, 12, 4]);
    expect(geometry.bones.find((bone) => bone.name === "leftArm")?.cubes?.[0].size).to.deep.equal([3, 12, 4]);
    expect(geometry.bones.find((bone) => bone.name === "leftLeg")?.cubes?.[0].mirror).to.equal(true);
  });

  it("mirrors face UVs and swaps the east and west faces", () => {
    const engine = new B.NullEngine();
    const scene = new B.Scene(engine);
    try {
      const factory = new ModelMeshFactory(scene);
      const cube = { origin: [0, 0, 0], size: [4, 12, 4], uv: [16, 48] };
      const normal = factory._calculateFaceUVs(cube, cube.size, 64, 64);
      const mirrored = factory._calculateFaceUVs({ ...cube, mirror: true }, cube.size, 64, 64);
      const flipU = (uv: B.Vector4) => [uv.z, uv.y, uv.x, uv.w];
      expect(mirrored[0].asArray()).to.deep.equal(flipU(normal[0]));
      expect(mirrored[1].asArray()).to.deep.equal(flipU(normal[1]));
      expect(mirrored[2].asArray()).to.deep.equal(flipU(normal[3]));
      expect(mirrored[3].asArray()).to.deep.equal(flipU(normal[2]));
      expect(mirrored[4].asArray()).to.deep.equal(flipU(normal[4]));
      expect(mirrored[5].asArray()).to.deep.equal(flipU(normal[5]));

      // Per-face UVs are authored explicitly, so the box-UV mirror flag leaves them alone.
      const face = { uv: [0, 0], uv_size: [4, 4] };
      const perFace = { ...cube, uv: { north: face, south: face, east: face, west: face, up: face, down: face } };
      expect(factory._calculateFaceUVs({ ...perFace, mirror: true }, cube.size, 64, 64)).to.deep.equal(
        factory._calculateFaceUVs(perFace, cube.size, 64, 64)
      );
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it("applies a bone's mirror flag to cubes that don't set their own", () => {
    const engine = new B.NullEngine();
    const scene = new B.Scene(engine);
    try {
      const factory = new ModelMeshFactory(scene);
      const texture = PNG.sync.write(new PNG({ width: 64, height: 64 }));
      const legUVs = (boneMirror?: boolean, cubeMirror?: boolean) => {
        const cube = {
          origin: [0, 0, 0],
          size: [4, 12, 4],
          uv: [16, 48],
          ...(cubeMirror === undefined ? {} : { mirror: cubeMirror }),
        };
        const geometry = {
          description: {
            identifier: "geometry.test",
            texture_width: 64,
            texture_height: 64,
            visible_bounds_width: 1,
            visible_bounds_height: 1,
            visible_bounds_offset: [0, 0, 0],
          },
          bones: [
            {
              name: "leg",
              pivot: [0, 12, 0],
              ...(boneMirror === undefined ? {} : { mirror: boneMirror }),
              cubes: [cube],
            },
          ],
        };
        const root = factory.createMesh("model", geometry, "test", texture)!;
        const leg = root.getChildMeshes().find((mesh) => mesh.name.includes("_bone_leg_cube_0"))!;
        return Array.from(leg.getVerticesData(B.VertexBuffer.UVKind)!);
      };
      expect(legUVs(true)).to.deep.equal(legUVs(undefined, true));
      expect(legUVs(true, false)).to.deep.equal(legUVs());
      expect(legUVs(true)).to.not.deep.equal(legUVs());
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});
