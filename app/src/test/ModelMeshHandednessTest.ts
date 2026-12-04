// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Checks ModelMeshFactory output against how Bedrock shows a model in game, in both left- and
 * right-handed scenes. Cameras are placed relative to the rendered faces (each found by the UV
 * rect it shows), never from the factory's own axis conventions, so a mirrored model fails:
 *   - a front view puts the model's right arm (geometry -X) on the left of the screen;
 *   - each face's texture reads as in game, from Java's ModelPart cube and Blockbench's box-UV
 *     table: side and top faces read normally, the box-UV bottom reads mirrored, and a
 *     per-face `down` rect is turned 180°.
 */

import { assert } from "chai";
import * as B from "babylonjs";
import { ModelMeshFactory } from "../UX/world/ModelMeshFactory";
import { IGeometry, IGeometryBoneCube } from "../minecraft/IModelGeometry";

type Face = "north" | "south" | "east" | "west" | "up" | "down";

// Body cube origin [-4, 0, -2], size [8, 12, 4], box UV [0, 0]: [u, v, width, height] per face.
const RECTS: Record<Face, number[]> = {
  west: [0, 4, 4, 12],
  north: [4, 4, 8, 12],
  east: [12, 4, 4, 12],
  south: [16, 4, 8, 12],
  up: [4, 0, 8, 4],
  down: [12, 0, 8, 4],
};

interface RenderedFace {
  center: B.Vector3;
  normal: B.Vector3;
  corners: { position: B.Vector3; u: number; top: number }[];
}

function geometry(body: IGeometryBoneCube): IGeometry {
  return {
    description: {
      identifier: "geometry.handedness",
      texture_width: 64,
      texture_height: 64,
      visible_bounds_width: 2,
      visible_bounds_height: 2,
      visible_bounds_offset: [0, 0, 0],
    },
    bones: [
      { name: "body", pivot: [0, 12, 0], cubes: [body] },
      { name: "rightArm", pivot: [-5, 12, 0], cubes: [{ origin: [-8, 0, -2], size: [4, 12, 4], uv: [32, 0] }] },
    ],
  };
}

/** Each Babylon box face's world corners and outward normal, keyed by the UV rect it shows. */
function boxFaces(mesh: B.AbstractMesh) {
  mesh.computeWorldMatrix(true);
  const world = mesh.getWorldMatrix();
  const positions = mesh.getVerticesData(B.VertexBuffer.PositionKind)!;
  const normals = mesh.getVerticesData(B.VertexBuffer.NormalKind)!;
  const uvs = mesh.getVerticesData(B.VertexBuffer.UVKind)!;
  return [0, 1, 2, 3, 4, 5].map((face) => {
    const corners = [0, 1, 2, 3].map((corner) => {
      const index = face * 4 + corner;
      return {
        position: B.Vector3.TransformCoordinates(B.Vector3.FromArray(positions, index * 3), world),
        u: Math.round(uvs[index * 2] * 64),
        top: Math.round((1 - uvs[index * 2 + 1]) * 64),
      };
    });
    const us = corners.map((corner) => corner.u);
    const tops = corners.map((corner) => corner.top);
    const rect = [
      Math.min(...us),
      Math.min(...tops),
      Math.max(...us) - Math.min(...us),
      Math.max(...tops) - Math.min(...tops),
    ];
    const center = corners.reduce((sum, corner) => sum.add(corner.position), B.Vector3.Zero()).scale(0.25);
    const normal = B.Vector3.TransformNormal(B.Vector3.FromArray(normals, face * 12), world).normalize();
    return { rect, face: { center, normal, corners } as RenderedFace };
  });
}

function renderedFaces(mesh: B.AbstractMesh): Map<string, RenderedFace> {
  const faces = new Map<string, RenderedFace>();
  for (const { rect, face } of boxFaces(mesh)) {
    const name = (Object.keys(RECTS) as Face[]).find((key) => RECTS[key].join() === rect.join());
    assert.exists(name, `A box face shows an unexpected rect ${rect}`);
    faces.set(name!, face);
  }
  return faces;
}

/** Screen-space (right, up) of a point for a camera at eye looking at target, as the scene's cameras compute it. */
function viewer(scene: B.Scene, eye: B.Vector3, target: B.Vector3, up: B.Vector3) {
  const view = scene.useRightHandedSystem ? B.Matrix.LookAtRH(eye, target, up) : B.Matrix.LookAtLH(eye, target, up);
  return (point: B.Vector3) => B.Vector3.TransformCoordinates(point, view);
}

/** Whether texture-right runs screen-right, and texture-top is screen-up, viewing the face from outside. */
function reading(scene: B.Scene, face: RenderedFace, up: B.Vector3) {
  const project = viewer(scene, face.center.add(face.normal.scale(4)), face.center, up);
  const average = (pick: (corner: RenderedFace["corners"][0]) => boolean, axis: "x" | "y") => {
    const values = face.corners.filter(pick).map((corner) => project(corner.position)[axis]);
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  };
  const minU = Math.min(...face.corners.map((corner) => corner.u));
  const minTop = Math.min(...face.corners.map((corner) => corner.top));
  return {
    uRight: average((corner) => corner.u !== minU, "x") > average((corner) => corner.u === minU, "x"),
    topUp: average((corner) => corner.top === minTop, "y") > average((corner) => corner.top !== minTop, "y"),
  };
}

describe("ModelMeshFactory handedness", () => {
  const perFace = Object.fromEntries(
    (Object.keys(RECTS) as Face[]).map((face) => [face, { uv: RECTS[face].slice(0, 2), uv_size: RECTS[face].slice(2) }])
  );
  const cases = [
    { name: "box UV", uv: [0, 0], mirror: false, down: { uRight: false, topUp: true } },
    { name: "per-face UV", uv: perFace, mirror: false, down: { uRight: false, topUp: false } },
    { name: "mirrored box UV", uv: [0, 0], mirror: true, down: { uRight: true, topUp: true } },
  ];

  for (const rightHanded of [false, true]) {
    for (const testCase of cases) {
      it(`renders ${testCase.name} as in game in a ${rightHanded ? "right" : "left"}-handed scene`, () => {
        const engine = new B.NullEngine();
        const scene = new B.Scene(engine);
        scene.useRightHandedSystem = rightHanded;
        try {
          const body = { origin: [-4, 0, -2], size: [8, 12, 4], uv: testCase.uv, mirror: testCase.mirror };
          const root = new ModelMeshFactory(scene).createMesh("model", geometry(body as IGeometryBoneCube), "test")!;
          const meshes = root.getChildMeshes();
          const bodyMesh = meshes.find((mesh) => mesh.metadata?.modelBone === "body")!;
          const armMesh = meshes.find((mesh) => mesh.metadata?.modelBone === "rightArm")!;
          const faces = renderedFaces(bodyMesh);
          const front = faces.get("north")!;
          const bodyCenter = bodyMesh.getAbsolutePosition();
          const armCenter = armMesh.getAbsolutePosition();

          const frontView = viewer(scene, front.center.add(front.normal.scale(4)), front.center, B.Vector3.Up());
          assert.isBelow(frontView(armCenter).x, frontView(bodyCenter).x, "Front view shows the right arm on the left");
          assert.isAbove(B.Vector3.Dot(faces.get("up")!.normal, B.Vector3.Up()), 0.99);
          assert.isBelow(B.Vector3.Dot(faces.get("south")!.normal, front.normal), -0.99);
          // The west slot is the model's right side (toward the right arm); mirror swaps east and west.
          const westTowardArm = B.Vector3.Dot(faces.get("west")!.normal, armCenter.subtract(bodyCenter)) > 0;
          assert.equal(westTowardArm, !testCase.mirror);

          const back = faces.get("south")!.center.subtract(bodyCenter).normalize();
          for (const [name, face] of faces) {
            const flat = name === "up" || name === "down";
            const expected = name === "down" ? testCase.down : { uRight: !testCase.mirror, topUp: true };
            assert.deepEqual(reading(scene, face, flat ? back : B.Vector3.Up()), expected, name);
          }
        } finally {
          scene.dispose();
          engine.dispose();
        }
      });
    }

    it(`rotates cubes as in game in a ${rightHanded ? "right" : "left"}-handed scene`, () => {
      // Zombie animations raise the arms forward with -90° X and swing a left arm out with negative Z.
      // In Bedrock's (and Blockbench's) convention, a positive Y angle turns +X toward -Z (the front).
      const engine = new B.NullEngine();
      const scene = new B.Scene(engine);
      scene.useRightHandedSystem = rightHanded;
      try {
        const armCenters = (rotate: boolean) => {
          const model = geometry({ origin: [-4, 0, -2], size: [8, 12, 4], uv: [0, 0] } as IGeometryBoneCube);
          model.bones!.push({
            name: "leftArm",
            pivot: [6, 12, 0],
            cubes: [{ origin: [4, 0, -2], size: [4, 12, 4], uv: [32, 0] }],
          });
          model.bones!.push({
            name: "tail",
            pivot: [0, 6, 0],
            cubes: [{ origin: [4, 5, -1], size: [4, 2, 2], uv: [0, 32] }],
          });
          if (rotate) {
            Object.assign(model.bones![1].cubes![0], { pivot: [-6, 12, 0], rotation: [-90, 0, 0] });
            Object.assign(model.bones![2].cubes![0], { pivot: [6, 12, 0], rotation: [0, 0, -30] });
            Object.assign(model.bones![3].cubes![0], { pivot: [0, 6, 0], rotation: [0, 90, 0] });
          }
          const root = new ModelMeshFactory(scene).createMesh(rotate ? "rotated" : "rest", model, "test")!;
          root.computeWorldMatrix(true);
          const center = (bone: string) => {
            const mesh = root.getChildMeshes().find((child) => child.metadata?.modelBone === bone)!;
            mesh.computeWorldMatrix(true);
            return mesh.getAbsolutePosition().clone();
          };
          return {
            body: center("body"),
            front: renderedFaces(root.getChildMeshes().find((child) => child.metadata?.modelBone === "body")!).get(
              "north"
            )!.normal,
            right: center("rightArm"),
            left: center("leftArm"),
            tail: center("tail"),
          };
        };
        const rest = armCenters(false);
        const rotated = armCenters(true);
        const right = rotated.right.subtract(rest.right);
        const left = rotated.left.subtract(rest.left);
        assert.isAbove(B.Vector3.Dot(right, rest.front), 0.3, "The right arm swings forward");
        assert.isAbove(right.y, 0.3, "The right arm rises");
        assert.isAbove(B.Vector3.Dot(left, rest.left.subtract(rest.body)), 0, "The left arm swings outward");
        assert.isAbove(B.Vector3.Dot(rotated.tail.subtract(rest.tail), rest.front), 0.3, "+X turns to the front");
      } finally {
        scene.dispose();
        engine.dispose();
      }
    });

    it(`draws a zero-thickness cube as one two-sided surface in a ${rightHanded ? "right" : "left"}-handed scene`, () => {
      const engine = new B.NullEngine();
      const scene = new B.Scene(engine);
      scene.useRightHandedSystem = rightHanded;
      try {
        // A wing-like cube, flat in X, with different art in its west and east rects.
        const west = { uv: [0, 0], uv_size: [8, 12] };
        const east = { uv: [8, 0], uv_size: [8, 12] };
        const flat = { origin: [0, 0, -4], size: [0, 12, 8], uv: { west, east } };
        const root = new ModelMeshFactory(scene).createMesh("model", geometry(flat as IGeometryBoneCube), "test")!;
        const mesh = root.getChildMeshes().find((child) => child.metadata?.modelBone === "body")!;
        const faces = boxFaces(mesh);
        const flatFaces = [0, 1, 2, 3, 4, 5].filter((index) => faces[index].rect[2] > 0 && faces[index].rect[3] > 0);
        assert.lengthOf(flatFaces, 2);
        // Both faces draw from the same triangles, so they can't depth-fight; nothing else draws.
        const indices = mesh.getIndices()!;
        const positions = mesh.getVerticesData(B.VertexBuffer.PositionKind)!;
        const triangles = (offset: number) =>
          [0, 3].map((t) =>
            [0, 1, 2]
              .map((k) =>
                Array.from(positions.slice(indices[offset + t + k] * 3, indices[offset + t + k] * 3 + 3)).join()
              )
              .sort()
              .join("|")
          );
        assert.lengthOf(indices, 12);
        assert.sameMembers(triangles(0), triangles(6));
        // Each face winds like an ordinary box face relative to its own normal, so it's front-facing from its side.
        const normals = mesh.getVerticesData(B.VertexBuffer.NormalKind)!;
        const winding = (t: number) => {
          const [a, b, c] = [0, 1, 2].map((k) => B.Vector3.FromArray(positions, indices[t + k] * 3));
          const cross = B.Vector3.Cross(b.subtract(a), c.subtract(a));
          return Math.sign(B.Vector3.Dot(cross, B.Vector3.FromArray(normals, indices[t] * 3)));
        };
        assert.deepEqual(
          [3, 6, 9].map(winding),
          [0, 0, 0].map(() => winding(0))
        );
        // East draws second, so it covers west where both are opaque, in either handedness.
        const uvs = mesh.getVerticesData(B.VertexBuffer.UVKind)!;
        assert.isAtLeast(Math.min(...[6, 7, 8, 9, 10, 11].map((i) => Math.round(uvs[indices[i] * 2] * 64))), 8);
        // Each face still reads as in game from its own side.
        for (const index of flatFaces) {
          assert.deepEqual(reading(scene, faces[index].face, B.Vector3.Up()), { uRight: true, topUp: true });
        }
      } finally {
        scene.dispose();
        engine.dispose();
      }
    });
  }
});
