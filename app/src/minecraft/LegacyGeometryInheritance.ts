// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Combines 1.8.0 model geometry that inherits from another geometry, the way the game does.
 *
 * A 1.8.0 geometry file keys each geometry by its identifier, and a key such as
 * "geometry.witch:geometry.villager" says the child starts from the parent's bones. The parent can
 * be in the same file or in another one, and can inherit in turn. The model viewer neither follows
 * these links nor reads the inheritance fields ("reset", "neverRender", bone-level "inflate"), so
 * code that previews such geometry combines the chain first and hands the viewer the result.
 *
 * Used by local/ProjectContentRenderer.ts (geometry in a project) and VanillaProjectManager.ts
 * (getVanillaGeometry), so both follow the same rules. A child that only adds parts, such as the
 * witch (a hat, and a wart on the villager's nose), would otherwise be drawn as floating parts.
 */

import { IGeometry, IGeometryBone } from "./IModelGeometry";

/** A 1.8.0 bone, with the fields that matter when a child geometry inherits it. */
type LegacyGeometryBone = IGeometryBone & { reset?: boolean; neverRender?: boolean; inflate?: number };

/**
 * Combines a 1.8.0 child geometry with its (already combined) parent: the child starts with the
 * parent's bones, and a child bone with the name of a parent bone (in any case) changes that bone.
 * The child's fields win, and its cubes are added to the inherited ones; "reset" drops the
 * inherited cubes first. A bone-level inflate goes on the inherited cubes and on the child's cubes
 * that don't set their own, because the viewer only reads cube inflate. Other child bones are
 * added. "neverRender" stays a flag, so a later child can turn it off; applyLegacyBoneFields()
 * applies it once the chain is combined. The child's texture size and bounds win over the parent's.
 */
export function inheritLegacyGeometry(parent: IGeometry, child: IGeometry): IGeometry {
  const bones: LegacyGeometryBone[] = JSON.parse(JSON.stringify(parent.bones ?? []));

  for (const childBone of JSON.parse(JSON.stringify(child.bones ?? [])) as LegacyGeometryBone[]) {
    const name = (childBone.name ?? "").toLowerCase();
    const index = bones.findIndex((bone) => (bone.name ?? "").toLowerCase() === name);
    const inherited = index < 0 ? undefined : bones[index];
    const inheritedCubes = inherited && !childBone.reset ? (inherited.cubes ?? []) : [];
    const ownCubes = childBone.cubes ?? [];

    if (childBone.inflate !== undefined) {
      for (const cube of inheritedCubes) {
        cube.inflate = childBone.inflate;
      }

      for (const cube of ownCubes) {
        cube.inflate ??= childBone.inflate;
      }
    }

    const bone: LegacyGeometryBone = { ...inherited, ...childBone, name: inherited?.name ?? childBone.name };
    const cubes = [...inheritedCubes, ...ownCubes];
    bone.cubes = cubes.length > 0 ? cubes : undefined;

    if (childBone.reset) {
      bone.poly_mesh = childBone.poly_mesh;
      bone.texture_meshes = childBone.texture_meshes;
    }

    delete bone.reset;
    // The child's inflate is on the cubes now. An inherited one stays for applyLegacyBoneFields().
    if (childBone.inflate !== undefined) {
      delete bone.inflate;
    }

    if (index < 0) {
      bones.push(bone);
    } else {
      bones[index] = bone;
    }
  }

  const combined: { [key: string]: unknown } = { ...parent, ...child };
  delete combined.description;
  combined.texturewidth = child.texturewidth ?? parent.texturewidth ?? parent.description?.texture_width;
  combined.textureheight = child.textureheight ?? parent.textureheight ?? parent.description?.texture_height;
  combined.visible_bounds_width =
    child.visible_bounds_width ?? parent.visible_bounds_width ?? parent.description?.visible_bounds_width;
  combined.visible_bounds_height =
    child.visible_bounds_height ?? parent.visible_bounds_height ?? parent.description?.visible_bounds_height;
  combined.visible_bounds_offset =
    child.visible_bounds_offset ?? parent.visible_bounds_offset ?? parent.description?.visible_bounds_offset;
  combined.bones = bones;

  return combined as unknown as IGeometry;
}

/**
 * Applies the 1.8.0 bone fields the viewer doesn't read, to a complete geometry (with any parent
 * chain already combined): removes the cubes of bones marked "neverRender", keeping the bones for
 * the bones attached to them, and puts a bone-level inflate on that bone's cubes that don't set
 * their own. Use it for every 1.8.0 geometry that's drawn, inherited or not. Returns a copy.
 */
export function applyLegacyBoneFields(geometry: IGeometry): IGeometry {
  const copy = JSON.parse(JSON.stringify(geometry)) as IGeometry;

  for (const bone of (copy.bones ?? []) as LegacyGeometryBone[]) {
    if (bone.neverRender) {
      bone.cubes = undefined;
      bone.poly_mesh = undefined;
      bone.texture_meshes = undefined;
    } else if (bone.inflate !== undefined) {
      for (const cube of bone.cubes ?? []) {
        cube.inflate ??= bone.inflate;
      }
    }

    delete bone.neverRender;
    delete bone.inflate;
  }

  return copy;
}

/**
 * The geometry in parsed geometry file data whose identifier is `geometryId` (in any case), with
 * the parent a 1.8.0 key names. A copy, so callers can combine it without changing cached data.
 */
export function findGeometryInData(
  data: unknown,
  geometryId: string
): { geometry: IGeometry; parentId?: string } | undefined {
  const file = data as { [key: string]: unknown } | undefined;
  const wanted = geometryId.toLowerCase();

  if (!file || typeof file !== "object") {
    return undefined;
  }

  const list = file["minecraft:geometry"];
  if (Array.isArray(list)) {
    const geometry = list.find(
      (candidate) => (candidate as IGeometry | undefined)?.description?.identifier?.toLowerCase() === wanted
    );

    return geometry ? { geometry: JSON.parse(JSON.stringify(geometry)) } : undefined;
  }

  const key = Object.keys(file).find(
    (candidate) => candidate !== "format_version" && candidate.toLowerCase().split(":")[0].trim() === wanted
  );
  if (!key) {
    return undefined;
  }

  const separator = key.indexOf(":");

  return {
    geometry: JSON.parse(JSON.stringify(file[key])),
    parentId: separator > 0 ? key.substring(separator + 1).trim() || undefined : undefined,
  };
}
