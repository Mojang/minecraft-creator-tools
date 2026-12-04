/*
 * ==========================================================================================
 * MODEL MESH FACTORY ARCHITECTURE NOTES
 * ==========================================================================================
 *
 * OVERVIEW:
 * ---------
 * Creates 3D Babylon.js meshes from Minecraft entity geometry definitions (.geo.json).
 * Used by MobViewer, ModelViewer, and VolumeEditor for rendering entities.
 *
 * Last Updated: December 2026
 *
 * COORDINATE SYSTEMS (HANDEDNESS):
 * --------------------------------
 * Bedrock geometry space:
 *   - +Y is up; units are 1/16 of a block (divide by 16 for block units).
 *   - The model's front is the north (-Z) face. Its right side is -X: the player's
 *     right arm is at x = -8, and the left-most box-UV side slot (west) is the outer
 *     face of the right arm.
 *   - That makes geometry space a mirror image of a right-handed space. Blockbench
 *     negates X on import for exactly this reason. In game, an entity at yaw 0 faces
 *     south, and its geometry maps to the right-handed world as (x, y, -z).
 *
 * Babylon scenes:
 *   - Default scenes (VolumeEditor, BlockViewer, CLI presentation) are left-handed.
 *     WorldRenderer sets scene.useRightHandedSystem.
 *
 * Conversion (_toScenePosition / _toSceneRotation), chosen from the scene:
 *   - Left-handed:  (x, y, z) -> (-x, y, -z) / 16. This is a 180° turn about Y, not
 *     a reflection: the front still faces +Z, and the model's +X side is scene -X.
 *   - Right-handed: (x, y, z) -> ( x, y, -z) / 16. This is the in-game placement.
 *   Either way, a front view shows the model's right arm on the LEFT of the image,
 *   and text painted on a chest reads correctly.
 *
 *   COMMON PITFALL: negating Z alone in a left-handed scene renders every model as
 *   its mirror image. Symmetric mobs hide it; skins with text expose it. Convert
 *   positions, rotations, and face UVs only through the helpers below, and never
 *   correct one model or face with its own sign flip or offset.
 *
 * GEOMETRY STRUCTURE (IGeometry):
 * -------------------------------
 * Bones have:
 *   - name: Identifier for the bone
 *   - pivot: [x, y, z] - The rotation/animation pivot point in world coordinates
 *   - parent: Name of parent bone (optional, root bones have no parent)
 *   - bind_pose_rotation: [x, y, z] degrees - rotation applied to the bone's default pose
 *   - rotation: [x, y, z] degrees - Additional rotation (used in animation)
 *   - cubes: Array of cube definitions attached to this bone
 *
 * Cubes have:
 *   - origin: [x, y, z] - The **minimum corner** of the cube in world coordinates
 *   - size: [width, height, depth] - Dimensions of the cube
 *   - pivot/rotation: Optional per-cube rotation
 *   - inflate: Uniform expansion (commonly used for outer layer like hat on player)
 *   - uv: Either [u, v] for box UV mapping or object with per-face UVs
 *
 * KEY INSIGHT: Cube origin is the MINIMUM corner (not center).
 * Cube center = origin + size/2. Cubes are defined in WORLD coordinates.
 *
 * ROTATIONS (bind_pose_rotation and per-cube rotation):
 * -----------------------------------------------------
 * Both use the same convention: degrees, applied about the pivot in X, then Y, then
 * Z order. In geometry space, a positive X angle tilts +Y toward -Z (north), so a
 * zombie arm's -90° X swings the hanging arm forward to -Z, and a left arm's negative
 * Z angle swings it outward (+X). Blockbench's Bedrock codec encodes the same
 * convention: it negates X and Y angles and keeps Z when it negates X positions.
 *
 * _toSceneRotation conjugates that rotation by the position conversion. In
 * left-handed scenes the Babylon angles equal the Bedrock angles; in right-handed
 * scenes Y and Z are negated. It builds a quaternion, because Babylon's Euler
 * `rotation` applies Z, then X, then Y, which is wrong for multi-axis rotations.
 * Cubes under a rotated node are placed with the same _toScenePosition offsets as
 * every other cube. Don't leave any axis unconverted "because the node handles it".
 *
 * bind_pose_rotation is used by legacy quadrupeds such as sheep, panda, and turtle,
 * whose body bone has [90, 0, 0]. VanillaGeometryTransforms detaches children that
 * are authored in model space.
 *
 * CRITICAL TEXTURE SETTINGS (ensureMaterial):
 * -------------------------------------------
 * texture = new BABYLON.Texture(dataUrl, scene, true, true, NEAREST_SAMPLINGMODE)
 *                                               ↑    ↑
 *                                         noMipmap  invertY
 *
 * - invertY MUST remain true - Critical for correct texture orientation
 * - noMipmap = true for pixel art
 *
 * ALPHA / TRANSPARENCY:
 * - Minecraft custom block / entity textures may contain BOTH fully-transparent
 *   cutout pixels (alpha == 0) AND semi-transparent pixels (e.g. glass / water /
 *   fishbowl, alpha somewhere between 1 and 254). For example,
 *   `bubble_fish_blue.png` (the fishbowl + fish in the custom_blocks sample) has
 *   ~2900 alpha-0 pixels and a wide distribution of intermediate alpha values for
 *   the glass shell.
 *
 * - Correct settings:
 *     texture.hasAlpha = true
 *     mat.useAlphaFromDiffuseTexture = true
 *     mat.transparencyMode = BABYLON.Material.MATERIAL_ALPHATESTANDBLEND
 *
 *   ALPHATESTANDBLEND treats fully-transparent pixels as cutouts (so they don't
 *   blend or write depth) AND blends semi-transparent pixels properly.
 *
 *   forceDepthWrite is also enabled so opaque pixels in an otherwise-translucent
 *   texture still write to the depth buffer -- without this, a solid sub-mesh
 *   (e.g. the fish inside a glass bowl) ends up showing its back face through its
 *   front face because Babylon's transparent pass skips depth writes by default.
 *
 * - DO NOT use these (each has visible problems):
 *     mat.transparencyMode = MATERIAL_OPAQUE      ← ignores alpha (no glass)
 *     mat.transparencyMode = MATERIAL_ALPHATEST   ← binary only (no glass shading)
 *     mat.alphaMode = ALPHA_COMBINE alone         ← no cutouts, sort artifacts
 *
 * UV COORDINATE MAPPING (_uvToVector4):
 * -------------------------------------
 * With invertY=true, V coordinates need to be flipped:
 *   const vMin = 1 - (v + height) / texHeight;
 *   const vMax = 1 - v / texHeight;
 *
 * FACE UV ORIENTATION (_calculateFaceUVs):
 * ----------------------------------------
 * Box UV lays faces out as  [ - ][ up ][down][ - ]  over  [west][north][east][south].
 * In game, each face's texture runs as follows in geometry space (from Java's ModelPart
 * cube, which shares the skin layout, and Blockbench's box-UV table):
 *   face    +u (texture right)   texture down
 *   north   +X                   -Y      (reads correctly from the front)
 *   south   -X                   -Y
 *   west    -Z                   -Y
 *   east    +Z                   -Y
 *   up      +X                   -Z      (texture top edge is at the back, +Z)
 *   down    +X                   -Z      (box UV; per-face `down` UVs run +Z instead)
 * Babylon's CreateBox has its own fixed layout per face (see BOX_FACES_*), so each
 * handedness has a table of which Bedrock face lands on each Babylon face and which
 * axes to flip. The `mirror` flag swaps east/west and reverses U on every face before
 * that table is applied. ModelMeshHandednessTest checks the result against the table above.
 *
 * FLAT PLANES (zero-thickness cubes — wings, fins, ears, capes):
 * -------------------------------------------------------------
 * A cube with a 0 dimension (e.g. the allay's wings [0,5,8]) is built as a box with
 * that dimension 0, so its two visible faces use the same box UV net and face table as
 * every other cube:
 *   - size x = 0: west  [u, v+d, d, h] / east  [u+d, v+d, d, h]
 *   - size y = 0: up    [u+d, v, w, d] / down  [u+d+w, v, w, d]
 *   - size z = 0: north [u, v, w, h]   / south [u+w, v, w, h]
 * Sampling the raw [u,v] origin instead lands on the (usually blank) top/bottom
 * strip — the classic "allay has no wings" bug, where the wing plane sampled the
 * transparent [16,14] region and vanished.
 * The two faces become one two-sided surface (_shareFlatFaceTriangles): each keeps its
 * own UVs, but both use the same triangles, so they can't depth-fight. Entity materials
 * draw both faces, as the game does, so a face's transparent texels show the other
 * face's art: the allay's wings have art only in the west slot and still show from the
 * east. Where both faces are opaque, the south, east, or down face covers the other from
 * both sides; choosing the facing texture per side would need a custom shader.
 *
 * VANILLA GEOMETRY TRANSFORMS (VanillaGeometryTransforms.ts):
 * -----------------------------------------------------------
 * Some vanilla models need corrections for hardcoded Minecraft rendering quirks.
 * Transforms are applied before mesh creation via applyGeometryTransforms().
 *
 * KNOWN LIMITATIONS:
 * ------------------
 * 1. Dynamic shader coloring (sheep wool, tropical fish patterns) - renders raw texture
 * 2. Some models may appear smaller/floating - camera positioning may need per-entity tuning
 * 3. Variant geometries (e.g., pig.saddle) may not render all parts
 *
 * KEY METHODS:
 * ------------
 * - createMesh(): Entry point, creates parent mesh, iterates bones, creates cube meshes
 *   Each drawable mesh retains metadata.modelBone so cloned meshes can be colored
 *   consistently by named bone in CLI RenderPresentationScene without parsing display names.
 *   Optional modelSkeleton metadata uses that same nearest bind-pose transform
 *   for pivots, with authored parent links retained separately. Do not use the
 *   stacked _bone_ TransformNodes for this overlay: cubes do not follow them.
 * - _toScenePosition() / _toSceneRotation(): The only Bedrock-to-scene conversions
 * - _calculateFaceUVs(): Maps Minecraft UV to Babylon.js face UVs
 *
 * DEBUGGING TIPS:
 * ---------------
 * - Model is a mirror image (text reversed, right arm on screen right in a front
 *   view): something converted a position or rotation without the helpers
 * - Textures upside down: Check _uvToVector4 V coordinate calculation
 * - Ghostly/transparent: Remove alpha settings from material
 * - Completely white: Check texture loading (console logs, verify URL/data)
 * - Parts floating: Check parent bone rotation chaining
 * - Model rotated 90°: Body bone has bind_pose_rotation not being applied
 * - Cow laying flat: bind_pose_rotation [90,0,0] not processed; check BoneTransform map
 *
 * ==========================================================================================
 */

import CreatorToolsHost from "../../app/CreatorToolsHost";
import * as BABYLON from "babylonjs";
import Log from "../../core/Log";
import IBlockVolumeBounds from "../../minecraft/IBlockVolumeBounds";
import {
  IGeometry,
  IGeometryBoneCube,
  IGeometryUVFaces,
  IGeometryUVFace,
  IGeometryPolyMesh,
  IGeometryBoneTextureMesh,
} from "../../minecraft/IModelGeometry";
import { applyGeometryTransforms } from "../../minecraft/VanillaGeometryTransforms";
import ImageCodec from "../../core/ImageCodec";
import { SkeletonJoint } from "../../app/RenderPresentation";

// Bone transform data for applying bind_pose_rotation
interface BoneTransform {
  pivot: number[];
  rotation: number[]; // bind_pose_rotation in degrees [x, y, z]
  parentName?: string;
}

type BedrockFace = "north" | "south" | "east" | "west" | "up" | "down";

interface BoxFace {
  face: BedrockFace;
  flipU?: boolean;
  flipV?: boolean;
}

// Bedrock face shown on each Babylon CreateBox face (+Z, -Z, +X, -X, +Y, -Y, with wrap: true),
// and the flips that orient its texture as in game. See FACE UV ORIENTATION in the header.
const BOX_FACES_LEFT_HANDED: BoxFace[] = [
  { face: "north" },
  { face: "south" },
  { face: "west" },
  { face: "east" },
  { face: "up", flipU: true, flipV: true },
  { face: "down", flipU: true },
];

const BOX_FACES_RIGHT_HANDED: BoxFace[] = [
  { face: "north", flipU: true },
  { face: "south", flipU: true },
  { face: "east", flipU: true },
  { face: "west", flipU: true },
  { face: "up", flipV: true },
  { face: "down" },
];

const flipU = (uv: BABYLON.Vector4) => new BABYLON.Vector4(uv.z, uv.y, uv.x, uv.w);
const flipV = (uv: BABYLON.Vector4) => new BABYLON.Vector4(uv.x, uv.w, uv.z, uv.y);

export class ModelMeshFactory {
  _scene: BABYLON.Scene;
  _bounds: IBlockVolumeBounds | undefined;

  _materials: Map<string, BABYLON.StandardMaterial> = new Map();

  constructor(scene: BABYLON.Scene, bounds?: IBlockVolumeBounds) {
    this._scene = scene;
    this._bounds = bounds;
  }

  /** Sign applied to geometry X: -1 in Babylon's default left-handed scenes, +1 in right-handed ones. */
  get _xSign(): number {
    return this._scene.useRightHandedSystem ? 1 : -1;
  }

  /** Converts a geometry-space point or offset (1/16 block units) to scene units. */
  _toScenePosition(x: number, y: number, z: number): BABYLON.Vector3 {
    return new BABYLON.Vector3((this._xSign * x) / 16, y / 16, -z / 16);
  }

  /** Converts a geometry rotation (degrees, applied X then Y then Z) to a scene rotation. */
  _toSceneRotation(rotation: number[]): BABYLON.Quaternion {
    const [x, y, z] = rotation.map((degrees) => BABYLON.Tools.ToRadians(degrees || 0));
    // Babylon matrices multiply row vectors, so X * Y * Z applies X first.
    const matrix = BABYLON.Matrix.RotationX(x)
      .multiply(BABYLON.Matrix.RotationY(-this._xSign * y))
      .multiply(BABYLON.Matrix.RotationZ(-this._xSign * z));
    return BABYLON.Quaternion.FromRotationMatrix(matrix);
  }

  createMesh(
    name: string,
    model: IGeometry,
    textureName: string,
    textureData?: Uint8Array,
    textureUrl?: string,
    geometryId?: string,
    authoredModel: IGeometry = model,
    includeSkeleton = false
  ): BABYLON.Mesh | undefined {
    const parentMesh = new BABYLON.Mesh(name, this._scene);
    this._applyMeshSettings(parentMesh);

    // Debug: Log incoming model structure
    const boneCount = model.bones?.length || 0;
    let totalCubes = 0;
    if (model.bones) {
      for (const bone of model.bones) {
        totalCubes += bone.cubes?.length || 0;
      }
    }
    // Only log for complex models to reduce console noise
    if (totalCubes > 20) {
      Log.verbose(
        `[ModelMeshFactory.createMesh] name=${name}, bones=${boneCount}, totalCubes=${totalCubes}, identifier=${model.description?.identifier}`
      );
    }

    // Apply vanilla geometry transforms if applicable
    // This handles models that need corrections for hardcoded Minecraft rendering quirks
    // The geometryId can be explicitly passed (useful for v1 format) or extracted from description
    const effectiveGeometryId = geometryId || model.description?.identifier || "";
    const transformedModel = applyGeometryTransforms(model, effectiveGeometryId);

    // Get texture dimensions from model
    const texWidth = transformedModel.description?.texture_width || transformedModel.texturewidth || 64;
    const texHeight = transformedModel.description?.texture_height || transformedModel.textureheight || 64;

    const mat = this.ensureMaterial(textureName, textureData, textureUrl, texWidth, texHeight);

    // Build bone transform map for handling bind_pose_rotation
    const boneTransforms: Map<string, BoneTransform> = new Map();
    // Map of bone name to Babylon TransformNode for proper scene graph hierarchy
    const boneNodes: Map<string, BABYLON.TransformNode> = new Map();

    if (transformedModel.bones) {
      // First pass: create BoneTransform data and TransformNodes for all bones
      for (const bone of transformedModel.bones) {
        boneTransforms.set(bone.name, {
          pivot: bone.pivot || [0, 0, 0],
          rotation: bone.bind_pose_rotation || [0, 0, 0],
          parentName: bone.parent,
        });

        // Create a TransformNode for this bone at its pivot point
        const boneNode = new BABYLON.TransformNode(name + "_bone_" + bone.name, this._scene);
        const pivot = bone.pivot || [0, 0, 0];

        boneNode.position = this._toScenePosition(pivot[0], pivot[1], pivot[2]);

        if (bone.bind_pose_rotation) {
          boneNode.rotationQuaternion = this._toSceneRotation(bone.bind_pose_rotation);
        }

        boneNodes.set(bone.name, boneNode);
      }

      // Second pass: set up parent-child relationships between bone nodes
      for (const bone of transformedModel.bones) {
        const boneNode = boneNodes.get(bone.name);
        if (!boneNode) continue;

        if (bone.parent) {
          const parentNode = boneNodes.get(bone.parent);
          if (parentNode) {
            // Child bones need their position adjusted relative to parent
            const parentPivot = boneTransforms.get(bone.parent)?.pivot || [0, 0, 0];
            const bonePivot = bone.pivot || [0, 0, 0];

            // Position is relative to parent's pivot in parent's local space
            boneNode.position = this._toScenePosition(
              bonePivot[0] - parentPivot[0],
              bonePivot[1] - parentPivot[1],
              bonePivot[2] - parentPivot[2]
            );

            boneNode.parent = parentNode;
          } else {
            // Parent not found, attach to root
            boneNode.parent = parentMesh;
          }
        } else {
          // Root bone - attach to parent mesh
          boneNode.parent = parentMesh;
        }
      }

      // Third pass: create cube meshes
      // Use a single bone hierarchy with one TransformNode per bone that has rotation
      // This properly applies rotation to all cubes belonging to a bone and its children

      // Walk up the bone hierarchy to find the nearest ancestor with bind_pose_rotation.
      // Child bone cubes are positioned relative to the rotated parent, so they need
      // the parent's rotation applied. Entities where child bones should NOT inherit
      // parent rotation (e.g., sheep legs are in world space) use VanillaGeometryTransforms
      // to detach those bones (removeParent) before this code runs.
      const getAccumulatedRotation = (
        boneName: string
      ): { pivot: number[]; rotation: number[]; name: string } | null => {
        let name = boneName;
        let current = boneTransforms.get(boneName);
        const visited = new Set<string>();
        while (current) {
          if (visited.has(name)) throw new Error("Bone parent hierarchy contains a cycle: " + name);
          visited.add(name);
          if (current.rotation[0] !== 0 || current.rotation[1] !== 0 || current.rotation[2] !== 0) {
            return { pivot: current.pivot, rotation: current.rotation, name };
          }
          if (current.parentName) {
            name = current.parentName;
            current = boneTransforms.get(current.parentName);
          } else {
            break;
          }
        }
        return null;
      };

      // Create rotation TransformNodes for bones with bind_pose_rotation
      // These will be positioned at the bone's pivot and rotated
      const rotationNodes: Map<string, BABYLON.TransformNode> = new Map();
      for (const bone of transformedModel.bones) {
        if (
          bone.bind_pose_rotation &&
          (bone.bind_pose_rotation[0] !== 0 || bone.bind_pose_rotation[1] !== 0 || bone.bind_pose_rotation[2] !== 0)
        ) {
          const pivot = bone.pivot || [0, 0, 0];
          const rotNode = new BABYLON.TransformNode(name + "_rotpivot_" + bone.name, this._scene);
          rotNode.position = this._toScenePosition(pivot[0], pivot[1], pivot[2]);
          rotNode.rotationQuaternion = this._toSceneRotation(bone.bind_pose_rotation);
          rotNode.parent = parentMesh;
          rotationNodes.set(bone.name, rotNode);
        }
      }

      if (includeSkeleton) {
        const parents = new Map(authoredModel.bones?.map((bone) => [bone.name, bone.parent]));
        const joints: SkeletonJoint[] = transformedModel.bones.map((bone) => {
          const pivot = bone.pivot ?? [0, 0, 0];
          const effective = getAccumulatedRotation(bone.name);
          const node = effective ? rotationNodes.get(effective.name) : undefined;
          let position = this._toScenePosition(pivot[0], pivot[1], pivot[2]);
          if (effective && node) {
            node.computeWorldMatrix(true);
            // Match cube placement under the nearest bind-pose node. The separate
            // stacked _bone_ hierarchy is not used.
            position = BABYLON.Vector3.TransformCoordinates(
              this._toScenePosition(
                pivot[0] - effective.pivot[0],
                pivot[1] - effective.pivot[1],
                pivot[2] - effective.pivot[2]
              ),
              node.getWorldMatrix()
            );
          }
          return { name: bone.name, parent: parents.get(bone.name), position: [position.x, position.y, position.z] };
        });
        parentMesh.metadata = { ...parentMesh.metadata, modelSkeleton: joints };
      }

      for (const bone of transformedModel.bones) {
        if (bone.cubes && bone.cubes.length > 0) {
          // Find the effective rotation (from this bone or any ancestor)
          const effectiveTransform = getAccumulatedRotation(bone.name);

          for (let cubeIndex = 0; cubeIndex < bone.cubes.length; cubeIndex++) {
            const cube = bone.cubes[cubeIndex];
            const effectiveCube =
              cube.mirror === undefined && bone.mirror !== undefined ? { ...cube, mirror: bone.mirror } : cube;

            const origin = cube.origin;
            const size = cube.size;
            const mesh = this._createCubeBox(
              name + "_bone_" + bone.name + "_cube_" + cubeIndex,
              effectiveCube,
              texWidth,
              texHeight,
              mat
            );

            // Cube origins and pivots are in model space, not relative to the bone.
            const center = [origin[0] + size[0] / 2, origin[1] + size[1] / 2, origin[2] + size[2] / 2];

            if (cube.rotation && (cube.rotation[0] !== 0 || cube.rotation[1] !== 0 || cube.rotation[2] !== 0)) {
              const cubePivot = cube.pivot || center;
              const cubeRotNode = new BABYLON.TransformNode(
                name + "_bone_" + bone.name + "_cube_" + cubeIndex + "_rot",
                this._scene
              );
              cubeRotNode.position = this._toScenePosition(cubePivot[0], cubePivot[1], cubePivot[2]);
              cubeRotNode.rotationQuaternion = this._toSceneRotation(cube.rotation);
              cubeRotNode.parent = parentMesh;
              mesh.position = this._toScenePosition(
                center[0] - cubePivot[0],
                center[1] - cubePivot[1],
                center[2] - cubePivot[2]
              );
              mesh.parent = cubeRotNode;
            } else if (effectiveTransform && rotationNodes.has(effectiveTransform.name)) {
              const pivot = effectiveTransform.pivot;
              mesh.position = this._toScenePosition(center[0] - pivot[0], center[1] - pivot[1], center[2] - pivot[2]);
              mesh.parent = rotationNodes.get(effectiveTransform.name)!;
            } else {
              mesh.position = this._toScenePosition(center[0], center[1], center[2]);
              mesh.parent = parentMesh;
            }

            mesh.metadata = { ...mesh.metadata, modelBone: bone.name };
            this._applyMeshSettings(mesh);
          }
        }

        // Handle poly_mesh if present
        if (bone.poly_mesh) {
          const polyMesh = this._createPolyMesh(
            name + "_bone_" + bone.name + "_polymesh",
            bone.poly_mesh,
            [0, 0, 0],
            texWidth,
            texHeight,
            mat
          );

          if (polyMesh) {
            polyMesh.metadata = { ...polyMesh.metadata, modelBone: bone.name };
            polyMesh.parent = parentMesh;
          }
        }

        // Handle texture_meshes if present (used by items like bow, crossbow)
        // A texture_mesh renders the full texture as a flat sprite plane.
        if (bone.texture_meshes && bone.texture_meshes.length > 0) {
          for (let tmIndex = 0; tmIndex < bone.texture_meshes.length; tmIndex++) {
            const texMesh = bone.texture_meshes[tmIndex];
            const tmName = name + "_bone_" + bone.name + "_texmesh_" + tmIndex;

            const spriteMesh = this._createTextureMeshSprite(tmName, texMesh, texWidth, texHeight, mat);

            if (spriteMesh) {
              spriteMesh.metadata = { ...spriteMesh.metadata, modelBone: bone.name };
              spriteMesh.parent = parentMesh;
            }
          }
        }
      }
    }

    return parentMesh;
  }

  /**
   * Builds a cube's box, centered on the origin, with its face UVs. A zero-thickness cube (wing,
   * fin) stays a box so its two visible faces use the same UV net and face table as any other
   * cube. CreateBox treats a 0 dimension as 1, so those vertices are collapsed afterwards.
   */
  _createCubeBox(
    name: string,
    cube: IGeometryBoneCube,
    texWidth: number,
    texHeight: number,
    material: BABYLON.StandardMaterial
  ): BABYLON.Mesh {
    const inflate = cube.inflate || 0;
    const dimensions = cube.size.map((value) => value + inflate * 2);
    const flatAxes = [0, 1, 2].filter((axis) => dimensions[axis] === 0);
    const mesh = BABYLON.MeshBuilder.CreateBox(
      name,
      {
        width: (dimensions[0] || 1) / 16,
        height: (dimensions[1] || 1) / 16,
        depth: (dimensions[2] || 1) / 16,
        faceUV: this._calculateFaceUVs(cube, cube.size, texWidth, texHeight),
        wrap: true,
      },
      this._scene
    );
    if (flatAxes.length > 0) {
      const positions = mesh.getVerticesData(BABYLON.VertexBuffer.PositionKind)!;
      for (let index = 0; index < positions.length; index += 3) {
        for (const axis of flatAxes) positions[index + axis] = 0;
      }
      if (flatAxes.length === 1) {
        this._shareFlatFaceTriangles(mesh, positions, flatAxes[0]);
      }
      mesh.setVerticesData(BABYLON.VertexBuffer.PositionKind, positions);
      mesh.refreshBoundingInfo();
    }
    mesh.material = material;
    return mesh;
  }

  /**
   * Create a flat sprite mesh from a texture_mesh definition.
   *
   * A texture_mesh renders the entire texture as a flat double-sided plane in 3D space,
   * where each pixel maps to 1/16 of a block unit. This is used by items like bow and
   * crossbow to display their 2D item sprites.
   *
   * IMPORTANT: The rotation/position in the geometry JSON is designed for in-hand display
   * (how the item looks when held by a player), NOT for standalone viewing. For standalone
   * rendering, we ignore the rotation and present the sprite face-on to the camera,
   * centered in the scene at a reasonable height.
   *
   * @param meshName - Babylon mesh name
   * @param texMesh - The texture_mesh definition from the geometry bone
   * @param texWidth - Texture width in pixels
   * @param texHeight - Texture height in pixels
   * @param material - Babylon material with the texture already loaded
   */
  private _createTextureMeshSprite(
    meshName: string,
    texMesh: IGeometryBoneTextureMesh,
    texWidth: number,
    texHeight: number,
    material: BABYLON.StandardMaterial
  ): BABYLON.Mesh | undefined {
    // Each pixel = 1/16 block unit, so the plane size in block units is texSize / 16
    const planeWidth = texWidth / 16;
    const planeHeight = texHeight / 16;

    // Orient the sprite like a north face, so it reads correctly from the model's front.
    const fullUV = this._xSign < 0 ? new BABYLON.Vector4(1, 0, 0, 1) : new BABYLON.Vector4(0, 0, 1, 1);

    const plane = BABYLON.MeshBuilder.CreatePlane(
      meshName,
      {
        width: planeWidth,
        height: planeHeight,
        sideOrientation: BABYLON.Mesh.DOUBLESIDE,
        frontUVs: fullUV,
        backUVs: fullUV,
      },
      this._scene
    );

    plane.material = material;

    // For standalone item rendering, ignore the in-geometry rotation/position
    // (which is designed for in-hand display) and present the sprite face-on.
    // Position centered, raised half the plane height so it sits on the ground plane.
    plane.position = new BABYLON.Vector3(0, planeHeight / 2, 0);

    // Apply scale if present
    if (texMesh.scale) {
      plane.scaling = new BABYLON.Vector3(texMesh.scale[0], texMesh.scale[1], texMesh.scale[2]);
    }

    this._applyMeshSettings(plane);

    return plane;
  }

  /**
   * Turns a zero-thickness cube into one two-sided surface: its two faces keep their own UVs but
   * share one face's triangles (reversed for the other), and the zero-area side faces are dropped.
   * Entity materials such as entity_alphatest disable culling, so the game draws both faces: the
   * allay's wings, whose art is only in the west slot, still show from the east. CreateBox splits
   * the ±Z faces along different diagonals, so faces left as built would depth-fight. The south,
   * east, or down face draws second, in either handedness, so it covers the other where both are
   * opaque.
   */
  _shareFlatFaceTriangles(mesh: BABYLON.Mesh, positions: BABYLON.FloatArray, axis: number) {
    const outerFace = [2, 4, 0][axis]; // CreateBox faces: +Z, -Z, +X, -X, +Y, -Y
    const table = this._scene.useRightHandedSystem ? BOX_FACES_RIGHT_HANDED : BOX_FACES_LEFT_HANDED;
    const [first, second] = ["south", "east", "down"].includes(table[outerFace].face)
      ? [outerFace + 1, outerFace]
      : [outerFace, outerFace + 1];
    const samePoint = (a: number, b: number) =>
      [0, 1, 2].every((k) => Math.abs(positions[a * 3 + k] - positions[b * 3 + k]) < 1e-6);
    const partner = (vertex: number) => {
      for (let other = second * 4; other < second * 4 + 4; other++) if (samePoint(vertex, other)) return other;
      throw new Error("A flat cube's faces don't share corners.");
    };
    const kept = Array.from(mesh.getIndices()!.slice(first * 6, first * 6 + 6));
    const mirrored = [0, 3].flatMap((t) => [partner(kept[t]), partner(kept[t + 2]), partner(kept[t + 1])]);
    mesh.setIndices([...kept, ...mirrored]);
  }

  /**
   * Returns the UV rect for each Babylon CreateBox face (+Z, -Z, +X, -X, +Y, -Y) so every face
   * shows its texture as it appears in game. See FACE UV ORIENTATION in the header.
   */
  _calculateFaceUVs(cube: IGeometryBoneCube, size: number[], texWidth: number, texHeight: number): BABYLON.Vector4[] {
    const faces: Partial<Record<BedrockFace, BABYLON.Vector4>> = {};

    if (Array.isArray(cube.uv) && cube.uv.length === 2) {
      // Box UV net, left to right in the texture:
      //
      //          u    u+d    u+d+w  u+2d+w  u+2d+2w
      //     v         +------+------+
      //               |  up  | down |              <- height d
      //     v+d  +----+------+------+------+
      //          |west|north | east |south |       <- height h
      //   v+d+h  +----+------+------+------+
      //
      // West is the model's right side: on a player skin it is the outer face of the right arm.
      const u = cube.uv[0];
      const v = cube.uv[1];
      const w = size[0];
      const h = size[1];
      const d = size[2];
      faces.west = this._uvToVector4(u, v + d, d, h, texWidth, texHeight);
      faces.north = this._uvToVector4(u + d, v + d, w, h, texWidth, texHeight);
      faces.east = this._uvToVector4(u + d + w, v + d, d, h, texWidth, texHeight);
      faces.south = this._uvToVector4(u + d + w + d, v + d, w, h, texWidth, texHeight);
      faces.up = this._uvToVector4(u + d, v, w, d, texWidth, texHeight);
      faces.down = this._uvToVector4(u + d + w, v, w, d, texWidth, texHeight);

      // Bedrock's mirror flag reflects the unwrap across X; per-face UVs are authored explicitly.
      if (cube.mirror) {
        const west = faces.west;
        faces.west = flipU(faces.east);
        faces.east = flipU(west);
        for (const face of ["north", "south", "up", "down"] as const) {
          faces[face] = flipU(faces[face]!);
        }
      }
    } else if (cube.uv && typeof cube.uv === "object") {
      const uvFaces = cube.uv as IGeometryUVFaces;
      for (const face of ["north", "south", "east", "west", "up", "down"] as const) {
        faces[face] = this._faceUVToVector4(uvFaces[face], texWidth, texHeight);
      }
      // A per-face `down` rect runs toward +Z, the opposite of the box-UV `down` slot.
      faces.down = flipV(faces.down!);
    } else {
      const defaultUV = new BABYLON.Vector4(0, 0, 1, 1);
      return [defaultUV, defaultUV, defaultUV, defaultUV, defaultUV, defaultUV];
    }

    const table = this._scene.useRightHandedSystem ? BOX_FACES_RIGHT_HANDED : BOX_FACES_LEFT_HANDED;
    return table.map((slot) => {
      let uv = faces[slot.face] || new BABYLON.Vector4(0, 0, 1, 1);
      if (slot.flipU) uv = flipU(uv);
      if (slot.flipV) uv = flipV(uv);
      return uv;
    });
  }

  _uvToVector4(
    u: number,
    v: number,
    width: number,
    height: number,
    texWidth: number,
    texHeight: number
  ): BABYLON.Vector4 {
    // Convert pixel coordinates to normalized UV coordinates
    // Minecraft UV: origin at top-left, V increases downward (0 = top, texHeight = bottom)
    // Babylon UV with invertY=true: texture is flipped, so effectively top-left origin too
    // BUT faceUV Vector4 (uMin, vMin, uMax, vMax) still uses bottom-left convention
    // So we need to flip V coordinates for faceUV
    const uMin = u / texWidth;
    const uMax = (u + width) / texWidth;
    // Flip V for faceUV: Minecraft top (v) -> Babylon bottom (1 - (v+height)/texHeight)
    const vMin = 1 - (v + height) / texHeight;
    const vMax = 1 - v / texHeight;

    return new BABYLON.Vector4(uMin, vMin, uMax, vMax);
  }

  _faceUVToVector4(face: IGeometryUVFace | undefined, texWidth: number, texHeight: number): BABYLON.Vector4 {
    if (!face || !face.uv || !face.uv_size) {
      return new BABYLON.Vector4(0, 0, 0, 0); // Invisible face
    }

    const u = face.uv[0];
    const v = face.uv[1];
    const width = face.uv_size[0];
    const height = face.uv_size[1];

    return this._uvToVector4(u, v, width, height, texWidth, texHeight);
  }

  _createPolyMesh(
    name: string,
    polyMesh: IGeometryPolyMesh,
    bonePivot: number[],
    texWidth: number,
    texHeight: number,
    material: BABYLON.StandardMaterial
  ): BABYLON.Mesh | undefined {
    if (!polyMesh.positions || !polyMesh.polys) {
      return undefined;
    }

    const positions: number[] = [];
    const indices: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];

    const srcPositions = polyMesh.positions;
    const srcNormals = polyMesh.normals || [];
    const srcUVs = polyMesh.uvs || [];
    const normalizedUVs = polyMesh.normalized_uvs || false;
    const reflects = this._xSign > 0;

    // Handle different poly formats
    if (Array.isArray(polyMesh.polys)) {
      let vertexIndex = 0;

      for (const poly of polyMesh.polys) {
        const vertexCount = poly.length;

        // Each vertex in the polygon is [posIndex, normalIndex, uvIndex]
        for (let i = 0; i < vertexCount; i++) {
          const vertex = poly[i];
          const posIdx = vertex[0];
          const normIdx = vertex[1];
          const uvIdx = vertex[2];

          const pos = srcPositions[posIdx];
          const scenePosition = this._toScenePosition(
            pos[0] - bonePivot[0],
            pos[1] - bonePivot[1],
            pos[2] - bonePivot[2]
          );
          positions.push(scenePosition.x, scenePosition.y, scenePosition.z);

          if (srcNormals[normIdx]) {
            const norm = srcNormals[normIdx];
            normals.push(this._xSign * norm[0], norm[1], -norm[2]);
          } else {
            normals.push(0, 1, 0);
          }

          // UV
          if (srcUVs[uvIdx]) {
            const uv = srcUVs[uvIdx];
            if (normalizedUVs) {
              uvs.push(uv[0], 1 - uv[1]);
            } else {
              uvs.push(uv[0] / texWidth, 1 - uv[1] / texHeight);
            }
          } else {
            uvs.push(0, 0);
          }
        }

        // Fan-triangulate. The right-handed conversion negates one axis, which reverses
        // the polygon's winding, so the indices are reversed to keep its front face.
        for (let i = 1; i < vertexCount - 1; i++) {
          if (reflects) {
            indices.push(vertexIndex, vertexIndex + i + 1, vertexIndex + i);
          } else {
            indices.push(vertexIndex, vertexIndex + i, vertexIndex + i + 1);
          }
        }

        vertexIndex += vertexCount;
      }
    }

    if (positions.length === 0) {
      return undefined;
    }

    const mesh = new BABYLON.Mesh(name, this._scene);
    const vertexData = new BABYLON.VertexData();

    vertexData.positions = positions;
    vertexData.indices = indices;
    vertexData.normals = normals;
    vertexData.uvs = uvs;

    vertexData.applyToMesh(mesh);
    mesh.material = material;

    this._applyMeshSettings(mesh);
    return mesh;
  }

  _applyMeshSettings(mesh: BABYLON.Mesh) {
    mesh.cullingStrategy = BABYLON.AbstractMesh.CULLINGSTRATEGY_BOUNDINGSPHERE_ONLY;
  }

  /**
   * Apply a tint color to all materials on a mesh and its children.
   * Used for entities with colored overlays (e.g., sheep wool).
   * Multiplies the material's diffuse color by the tint.
   */
  applyTintColor(mesh: BABYLON.Mesh, tint: { r: number; g: number; b: number; a: number }) {
    const applyToMat = (mat: BABYLON.Material | null) => {
      if (mat instanceof BABYLON.StandardMaterial) {
        mat.unfreeze();
        mat.diffuseColor = new BABYLON.Color3(tint.r, tint.g, tint.b);
        if (tint.a < 1.0) {
          mat.alpha = tint.a;
        }
        mat.freeze();
      }
    };

    applyToMat(mesh.material);
    for (const child of mesh.getChildMeshes()) {
      applyToMat(child.material);
    }
  }

  /**
   * Make all materials on a mesh fully opaque by disabling alpha.
   * Used for entities whose textures have near-zero alpha body pixels
   * designed for multi-layer overlay rendering (e.g., sheep).
   */
  applyIgnoreAlpha(mesh: BABYLON.Mesh) {
    const applyToMat = (mat: BABYLON.Material | null) => {
      if (mat instanceof BABYLON.StandardMaterial) {
        mat.unfreeze();
        if (mat.diffuseTexture) {
          mat.diffuseTexture.hasAlpha = false;
        }
        mat.transparencyMode = BABYLON.Material.MATERIAL_OPAQUE;
        mat.useAlphaFromDiffuseTexture = false;
        mat.alpha = 1.0;
        mat.freeze();
      }
    };

    applyToMat(mesh.material);
    for (const child of mesh.getChildMeshes()) {
      applyToMat(child.material);
    }
  }

  _ensureMaterialByPath(path: string) {
    let mat = this._materials.get(path);

    if (!mat) {
      mat = new BABYLON.StandardMaterial("mat." + name, this._scene);
      mat.alpha = 1.0;

      const texture = new BABYLON.Texture(CreatorToolsHost.getVanillaContentRoot() + path, this._scene, true, false, 8);
      texture.anisotropicFilteringLevel = 10;
      texture.hasAlpha = true;

      mat.diffuseTexture = texture;
      mat.backFaceCulling = true;
      // mat.opacityTexture = texture;

      this._materials.set(path, mat);
      mat.freeze();
    }

    return mat;
  }

  ensureMaterial(
    name: string,
    imageData?: Uint8Array,
    textureUrl?: string,
    textureWidth?: number,
    textureHeight?: number,
    fileExtension?: string
  ): BABYLON.StandardMaterial {
    // Create a unique key that includes texture data characteristics
    // to prevent reusing materials with different textures
    let textureHash: string;
    if (imageData && imageData.length > 0) {
      textureHash =
        imageData.length +
        "_" +
        (imageData.length > 0 ? imageData[0] : 0) +
        "_" +
        (imageData.length > 100 ? imageData[100] : 0) +
        "_" +
        (imageData.length > 500 ? imageData[500] : 0);
    } else if (textureUrl) {
      textureHash = "url_" + textureUrl;
    } else {
      textureHash = "empty";
    }
    const materialKey = name + "_" + textureHash;

    let mat = this._materials.get(materialKey);

    if (!mat) {
      mat = new BABYLON.StandardMaterial("mat." + materialKey, this._scene);
      mat.alpha = 1.0;

      let texture: BABYLON.Texture | BABYLON.RawTexture;

      // Detect image format - check explicit formats first
      const isPng = imageData && imageData.length > 0 && ImageCodec.isPngData(imageData);
      const isJpeg = imageData && imageData.length > 0 && ImageCodec.isJpegData(imageData);

      // Check if this is a TGA file - by extension or header detection
      // Also treat unknown formats (not PNG/JPEG) as potential TGA since TGA has no magic number
      const isTga =
        fileExtension?.toLowerCase() === "tga" || (imageData && imageData.length > 0 && this._isTgaData(imageData));

      // If imageData exists but isn't PNG/JPEG, assume it might be TGA (fallback)
      const treatAsTga = isTga || (imageData && imageData.length > 0 && !isPng && !isJpeg);

      if (imageData && imageData.length > 0 && treatAsTga) {
        // TGA file (or unknown format we'll try to decode as TGA)
        // Decode asynchronously and update material when ready
        Log.verbose(
          `[ModelMeshFactory] TGA texture detected (ext=${fileExtension}, bytes[0-2]=${imageData[0]},${imageData[1]},${imageData[2]}), decoding...`
        );

        // Create a 1x1 placeholder texture while TGA is being decoded
        const placeholderData = new Uint8Array([128, 128, 128, 255]); // Gray pixel
        texture = new BABYLON.RawTexture(
          placeholderData,
          1,
          1,
          BABYLON.Engine.TEXTUREFORMAT_RGBA,
          this._scene,
          false, // generateMipMaps
          true, // invertY
          BABYLON.Texture.NEAREST_SAMPLINGMODE
        );

        // Decode TGA asynchronously and update the texture
        this._trackTextureLoad(
          mat,
          texture,
          this._decodeTgaAndUpdateMaterial(mat, imageData, textureWidth || 64, textureHeight || 64)
        );
      } else if (imageData && imageData.length > 0 && (isPng || isJpeg)) {
        // PNG/JPG - decode to raw RGBA pixels and use RawTexture
        // This approach is more reliable than using data URLs which can cause
        // "texImage2D: bad image data" errors due to timing issues

        // Create a 1x1 placeholder texture (gray) while image is being decoded
        const placeholderData = new Uint8Array([128, 128, 128, 255]);
        texture = new BABYLON.RawTexture(
          placeholderData,
          1,
          1,
          BABYLON.Engine.TEXTUREFORMAT_RGBA,
          this._scene,
          false, // generateMipMaps
          true, // invertY
          BABYLON.Texture.NEAREST_SAMPLINGMODE
        );

        // Decode PNG/JPEG asynchronously and update material
        this._trackTextureLoad(
          mat,
          texture,
          this._decodePngAndUpdateMaterial(mat, imageData, textureWidth || 64, textureHeight || 64)
        );
      } else if (textureUrl) {
        // Check if the URL points to a TGA file - browsers can't load TGA directly
        const urlLower = textureUrl.toLowerCase();
        if (urlLower.endsWith(".tga")) {
          // TGA URL - need to fetch and decode asynchronously
          Log.verbose(`[ModelMeshFactory] TGA texture URL detected: ${textureUrl}`);

          // Create a 1x1 placeholder texture while TGA is being fetched and decoded
          const placeholderData = new Uint8Array([128, 128, 128, 255]); // Gray pixel
          texture = new BABYLON.RawTexture(
            placeholderData,
            1,
            1,
            BABYLON.Engine.TEXTUREFORMAT_RGBA,
            this._scene,
            false, // generateMipMaps
            true, // invertY
            BABYLON.Texture.NEAREST_SAMPLINGMODE
          );

          // Fetch and decode TGA asynchronously
          this._trackTextureLoad(
            mat,
            texture,
            this._fetchAndDecodeTgaUrl(mat, textureUrl, textureWidth || 64, textureHeight || 64)
          );
        } else {
          // PNG/JPG URL - load directly via Babylon.js
          texture = new BABYLON.Texture(
            textureUrl,
            this._scene,
            true, // noMipmap - true for pixel art to keep sharp edges
            true, // invertY - true to flip texture from PNG top-left origin to Babylon bottom-left
            BABYLON.Texture.NEAREST_SAMPLINGMODE,
            undefined,
            (message) => {
              Log.verbose("Error loading texture from URL: " + textureUrl + " - " + message);
            }
          );
        }
      } else {
        // No texture data or URL, create a placeholder
        Log.debugAlert("No texture data or URL provided for material: " + name);
        texture = new BABYLON.Texture(null, this._scene, true, true, BABYLON.Texture.NEAREST_SAMPLINGMODE);
      }

      texture.anisotropicFilteringLevel = 1; // Disable for pixel art
      texture.hasAlpha = true;
      texture.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
      texture.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;

      mat.diffuseTexture = texture;
      // Alpha test + blend: Minecraft custom-block / entity textures often combine
      // hard cutout pixels (alpha == 0) with semi-transparent pixels (glass,
      // water, the fishbowl in bubble_fish_blue.png). ALPHATESTANDBLEND handles
      // both in one pass: cutouts don't blend or write depth, and intermediate
      // alpha values blend correctly for the glass look.
      mat.useAlphaFromDiffuseTexture = true;
      mat.transparencyMode = BABYLON.Material.MATERIAL_ALPHATESTANDBLEND;
      // Force depth writes even though the material is in the transparent pass.
      // Without this, fully-opaque pixels in an otherwise-translucent texture do
      // not write to the depth buffer, so back faces of the same mesh can draw on
      // top of front faces (visible symptom on bubble_fish: the solid fish cube
      // inside the glass bowl appears to show its interior / back surface
      // through the front). With forceDepthWrite the opaque parts of the texture
      // occlude geometry behind them correctly; the alpha-tested cutout pixels
      // are still rejected before the depth write, so glass translucency through
      // those cutouts continues to composite correctly.
      mat.forceDepthWrite = true;
      // Disable back-face culling for entity models. In Minecraft, entity rendering
      // shows back faces — important for entities with alpha-tested textures
      // (like the skeleton's rib cage) where back faces must be visible through
      // transparent gaps in the front face.
      mat.backFaceCulling = false;
      // Enable two-sided lighting so back faces receive proper illumination
      // instead of appearing dark (which happens when normals point away from camera).
      mat.twoSidedLighting = true;

      this._materials.set(materialKey, mat);
      mat.freeze();
    }

    return mat;
  }

  /**
   * Records an asynchronous texture decode as material.metadata.textureLoad, resolving to whether it
   * replaced the placeholder. CLI presentation captures wait on it (RenderPresentationScene.whenReady).
   */
  _trackTextureLoad(material: BABYLON.StandardMaterial, placeholder: BABYLON.BaseTexture, load: Promise<void>) {
    material.metadata = { textureLoad: load.then(() => material.diffuseTexture !== placeholder) };
  }

  /**
   * Check if the image data looks like a TGA file by checking the header.
   * Delegates to ImageCodec for consistent format detection.
   * @deprecated Use ImageCodec.isTgaData() directly
   */
  _isTgaData(data: Uint8Array): boolean {
    return ImageCodec.isTgaData(data);
  }

  /**
   * Decode TGA data asynchronously and update the material's texture.
   */
  async _decodeTgaAndUpdateMaterial(
    material: BABYLON.StandardMaterial,
    tgaData: Uint8Array,
    expectedWidth: number,
    expectedHeight: number
  ): Promise<void> {
    try {
      const decoded = await ImageCodec.decodeTga(tgaData);
      if (!decoded) {
        Log.verbose("[ModelMeshFactory] Failed to decode TGA");
        return;
      }

      const width = decoded.width;
      const height = decoded.height;

      Log.verbose(`[ModelMeshFactory] TGA decoded: ${width}x${height}`);

      // The decoded pixels are already in RGBA format
      const rgbaData = decoded.pixels;

      // Create a new RawTexture with the decoded data
      const newTexture = new BABYLON.RawTexture(
        rgbaData,
        width,
        height,
        BABYLON.Engine.TEXTUREFORMAT_RGBA,
        this._scene,
        false, // generateMipMaps
        true, // invertY - TGA origin is usually bottom-left
        BABYLON.Texture.NEAREST_SAMPLINGMODE
      );

      newTexture.anisotropicFilteringLevel = 1;
      newTexture.hasAlpha = true;
      newTexture.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
      newTexture.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;

      // Unfreeze the material to update it
      material.unfreeze();

      // Dispose the old placeholder texture
      if (material.diffuseTexture) {
        material.diffuseTexture.dispose();
      }

      // Set the new texture
      material.diffuseTexture = newTexture;
      material.freeze();

      Log.verbose(`[ModelMeshFactory] TGA texture applied successfully`);
    } catch (error) {
      Log.verbose("[ModelMeshFactory] Failed to decode TGA: " + error);
    }
  }

  /**
   * Decode PNG/JPEG data asynchronously and update the material's texture.
   * Uses browser's createImageBitmap for reliable decoding without WebGL timing issues.
   */
  async _decodePngAndUpdateMaterial(
    material: BABYLON.StandardMaterial,
    pngData: Uint8Array,
    expectedWidth: number,
    expectedHeight: number
  ): Promise<void> {
    try {
      // ensureMaterial routes both PNG and JPEG data here; createImageBitmap decodes either.
      const isPng = ImageCodec.isPngData(pngData);
      if (!isPng && !ImageCodec.isJpegData(pngData)) {
        Log.debug("[ModelMeshFactory] Texture data is neither PNG nor JPEG");
        return;
      }

      const blob = new Blob([pngData], { type: isPng ? "image/png" : "image/jpeg" });

      // Use createImageBitmap for async decoding (available in modern browsers)
      const imageBitmap = await createImageBitmap(blob);

      const width = imageBitmap.width;
      const height = imageBitmap.height;

      // Draw to canvas to extract RGBA pixels
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        Log.debug("[ModelMeshFactory] Failed to get canvas context");
        return;
      }

      ctx.drawImage(imageBitmap, 0, 0);
      const imageData = ctx.getImageData(0, 0, width, height);
      const rgbaData = new Uint8Array(imageData.data.buffer);

      // Create a new RawTexture with the decoded data
      const newTexture = new BABYLON.RawTexture(
        rgbaData,
        width,
        height,
        BABYLON.Engine.TEXTUREFORMAT_RGBA,
        this._scene,
        false, // generateMipMaps
        true, // invertY - PNG origin is top-left
        BABYLON.Texture.NEAREST_SAMPLINGMODE
      );

      newTexture.anisotropicFilteringLevel = 1;
      newTexture.hasAlpha = true;
      newTexture.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
      newTexture.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;

      // Unfreeze the material to update it
      material.unfreeze();

      // Dispose the old placeholder texture
      if (material.diffuseTexture) {
        material.diffuseTexture.dispose();
      }

      // Set the new texture
      material.diffuseTexture = newTexture;
      material.freeze();
    } catch (error) {
      Log.debug("[ModelMeshFactory] Failed to decode PNG: " + error);
    }
  }

  /**
   * Fetch TGA data from URL and decode it to update the material's texture.
   * Used when textureUrl points to a .tga file which browsers can't load directly.
   */
  async _fetchAndDecodeTgaUrl(
    material: BABYLON.StandardMaterial,
    tgaUrl: string,
    expectedWidth: number,
    expectedHeight: number
  ): Promise<void> {
    try {
      Log.verbose(`[ModelMeshFactory] Fetching TGA from URL: ${tgaUrl}`);

      const response = await fetch(tgaUrl);
      if (!response.ok) {
        Log.verbose(`[ModelMeshFactory] Failed to fetch TGA: ${response.status} ${response.statusText}`);
        return;
      }

      const arrayBuffer = await response.arrayBuffer();
      const tgaData = new Uint8Array(arrayBuffer);

      Log.verbose(`[ModelMeshFactory] TGA fetched, size=${tgaData.length} bytes`);

      // Decode TGA using the existing method
      await this._decodeTgaAndUpdateMaterial(material, tgaData, expectedWidth, expectedHeight);
    } catch (error) {
      Log.verbose("[ModelMeshFactory] Failed to fetch/decode TGA from URL: " + error);
    }
  }
  /**
   * Load a texture from a data URL and update the material when ready.
   * This avoids WebGL "bad image data" errors that occur when rendering before texture is decoded.
   */
  async _loadTextureFromDataUrl(
    material: BABYLON.StandardMaterial,
    dataUrl: string,
    expectedWidth: number,
    expectedHeight: number
  ): Promise<void> {
    return new Promise((resolve) => {
      const newTexture = new BABYLON.Texture(
        dataUrl,
        this._scene,
        true, // noMipmap - true for pixel art to keep sharp edges
        true, // invertY - true to flip texture from PNG top-left origin to Babylon bottom-left
        BABYLON.Texture.NEAREST_SAMPLINGMODE,
        () => {
          // Texture loaded successfully - swap it into the material
          newTexture.anisotropicFilteringLevel = 1;
          newTexture.hasAlpha = true;
          newTexture.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
          newTexture.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;

          // Unfreeze the material to update it
          material.unfreeze();

          // Dispose the old placeholder texture
          if (material.diffuseTexture) {
            material.diffuseTexture.dispose();
          }

          // Set the new texture
          material.diffuseTexture = newTexture;
          material.freeze();

          resolve();
        },
        (message, exception) => {
          Log.debug("[ModelMeshFactory] Error loading texture from data URL: " + message + " " + exception);
          resolve();
        }
      );
    });
  }
}
