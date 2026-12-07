// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * React keys for the component forms in EntityTypeComponentSetEditor. DataForm keeps edits in its own state, so a
 * form has to remount when it starts showing another component set's copy of a component, and must not remount while
 * it shows the same one (that would drop focus and half-typed text).
 *
 * Set ids can't be used: an entity's own components and the state diagram's computed states both use the entity's
 * identifier, and a component group can have any name. So a set is identified by its object, except a set that's
 * rebuilt on every render (a diagram state's effective components), which passes a key of its own instead.
 */

const objectKeys = new WeakMap<object, number>();
let nextObjectKey = 0;

function getObjectKey(obj: object): number {
  let key = objectKeys.get(obj);

  if (key === undefined) {
    key = nextObjectKey++;
    objectKeys.set(obj, key);
  }

  return key;
}

/**
 * The componentSetKey for a state diagram state, from its component group adds and removes. JSON keeps
 * ["+a,+b"] and ["+a", "+b"] apart, since group names can contain commas.
 */
export function getDiagramStateKey(componentGroupAddRemoves: string[]): string {
  return "state:" + JSON.stringify(componentGroupAddRemoves);
}

/**
 * The key for one component's form. `componentSetKey` identifies a rebuilt-every-render set within its entity.
 */
export function getComponentFormKey(
  entityType: object,
  componentSet: object,
  componentId: string,
  componentSetKey?: string
): string {
  const setKey =
    componentSetKey !== undefined
      ? getObjectKey(entityType) + ":" + componentSetKey
      : String(getObjectKey(componentSet));

  return setKey + "|" + componentId;
}
