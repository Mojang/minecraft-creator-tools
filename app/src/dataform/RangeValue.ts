// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Reads and writes the JSON shapes of an `intRange` or `floatRange` value for the form editor's range control
 * (dataformux/Range.tsx).
 *
 * Add-ons write the same "between min and max" range several ways:
 *   [min, max]                           e.g. minecraft:timer `time`, minecraft:movement.jump `jump_delay`
 *   { "min": a, "max": b }               e.g. minecraft:behavior.nearest_attackable_target `attack_interval`,
 *                                        which accepts only this shape from 1.26.0
 *   { "range_min": a, "range_max": b }   e.g. minecraft:attack `damage`, minecraft:explode `fuse_length`
 *   a single number                      a collapsed range, where min equals max
 * Either object key can be missing; vanilla content has `"attack_interval": { "max": 10 }`.
 *
 * An edit keeps the value's own two-value shape, its other keys, and its JSON comments, and drops a null end
 * rather than writing it back. A value that doesn't have a two-value shape yet (missing, or a single number) takes
 * the shape the field declares:
 *   - { "min", "max" } when its form has a `floatrange` or `intrange` sub-form. These are the fields Mojang's
 *     versioned metadata types as FloatRange or IntRange objects, which format 1.26 requires (and older formats
 *     also accept); arrays are rejected there.
 *   - otherwise, the shape of the field's samples, which come from vanilla content.
 * Generated form defaults aren't trusted for this: minecraft:attack `damage` defaults to { "min", "max" } but is
 * documented as a number, an array, or range_min/range_max. Without a declared shape, a single number stays a number
 * while both ends match, and anything else becomes [min, max]. Array and number shapes need both ends, so an edit
 * that leaves one end empty isn't saved until it has both.
 *
 * A missing value edits from the field's default value, so the ends the editor shows are the ends it saves.
 */

import IField from "./IField";
import { cloneJsonWithComments } from "../core/JsonUtilities";

export enum RangeShape {
  array = "array",
  minMax = "minMax",
  rangeMinMax = "rangeMinMax",
  scalar = "scalar",
}

export interface IRangeBounds {
  min?: number;
  max?: number;
}

export interface IRangeReadResult extends IRangeBounds {
  /** The value's shape, or undefined when the value isn't a range. */
  shape?: RangeShape;
}

export type RangeJsonValue = number | number[] | { [key: string]: unknown };

const MIN_MAX_KEYS = ["min", "max"];
const RANGE_MIN_MAX_KEYS = ["range_min", "range_max"];

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isTwoValueShape(shape: RangeShape | undefined): shape is RangeShape {
  return shape === RangeShape.array || shape === RangeShape.minMax || shape === RangeShape.rangeMinMax;
}

/** Reads the ends of a range in any of its JSON shapes. Ends that aren't finite numbers come back undefined. */
export function readRange(value: unknown): IRangeReadResult {
  if (typeof value === "number") {
    const num = finiteNumber(value);
    return num === undefined ? {} : { min: num, max: num, shape: RangeShape.scalar };
  }

  if (Array.isArray(value)) {
    return { min: finiteNumber(value[0]), max: finiteNumber(value[1]), shape: RangeShape.array };
  }

  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;

    if ("range_min" in obj || "range_max" in obj) {
      return { min: finiteNumber(obj.range_min), max: finiteNumber(obj.range_max), shape: RangeShape.rangeMinMax };
    }

    if ("min" in obj || "max" in obj) {
      return { min: finiteNumber(obj.min), max: finiteNumber(obj.max), shape: RangeShape.minMax };
    }
  }

  return {};
}

/**
 * Whether a value needs the range control rather than an object alternate's { min, max } sub-form, which can't read
 * it: an array (a malformed one is repaired there), or an object with range_min or range_max (other keys are kept
 * when it's edited).
 */
export function needsRangeControl(value: unknown): boolean {
  if (Array.isArray(value)) {
    return true;
  }

  return value !== null && typeof value === "object" && ("range_min" in value || "range_max" in value);
}

/** The two-value shape a field declares through a range sub-form or its samples, if it declares one. */
export function getDeclaredRangeShape(field: IField | undefined): RangeShape | undefined {
  if (field?.subFormId && /(^|\/)(float|int)range$/i.test(field.subFormId)) {
    return RangeShape.minMax;
  }

  if (!field?.samples) {
    return undefined;
  }

  for (const samplePath in field.samples) {
    for (const sample of field.samples[samplePath]) {
      const shape = readRange(sample.content).shape;

      if (isTwoValueShape(shape)) {
        return shape;
      }
    }
  }

  return undefined;
}

/**
 * The shape an edit to `value` is written in. An array that isn't two numbers ([4, null], [4], [4, "6"], [4, 6, 7]) is
 * being repaired, so it takes the field's declared shape when there is one: format 1.26 rejects arrays for
 * FloatRange and IntRange fields.
 */
export function getRangeWriteShape(value: unknown, field?: IField): RangeShape {
  const read = readRange(value);
  const existing = read.shape;

  if (
    existing === RangeShape.array &&
    ((value as unknown[]).length !== 2 || read.min === undefined || read.max === undefined)
  ) {
    return getDeclaredRangeShape(field) ?? existing;
  }

  if (isTwoValueShape(existing)) {
    return existing;
  }

  return getDeclaredRangeShape(field) ?? (existing === RangeShape.scalar ? RangeShape.scalar : RangeShape.array);
}

/** The ends the editor shows: the value's, or for a missing value, the field's default. */
export function getShownRangeBounds(value: unknown, field?: IField): IRangeBounds {
  const read = readRange(value);
  const { min, max } = read.shape === undefined ? readRange(field?.defaultValue) : read;

  return { min, max };
}

/**
 * Writes range ends in a shape. When `base` is already an object or array, the result is a copy of it that keeps its
 * other keys and comments. Object shapes leave out a missing end and drop unsafe ends (null, or not finite) under
 * either pair of keys.
 * Returns undefined when it can't write the ends: both are missing, or an array or number shape is missing one.
 */
export function writeRange(bounds: IRangeBounds, shape: RangeShape, base?: unknown): RangeJsonValue | undefined {
  const { min, max } = bounds;

  if (min === undefined && max === undefined) {
    return undefined;
  }

  if (shape === RangeShape.minMax || shape === RangeShape.rangeMinMax) {
    const [minKey, maxKey] = shape === RangeShape.minMax ? MIN_MAX_KEYS : RANGE_MIN_MAX_KEYS;
    const result: { [key: string]: unknown } =
      base !== null && typeof base === "object" && !Array.isArray(base)
        ? cloneJsonWithComments(base as { [key: string]: unknown })
        : {};

    for (const key of [...MIN_MAX_KEYS, ...RANGE_MIN_MAX_KEYS]) {
      if (isUnsafeEnd(result[key])) {
        delete result[key];
      }
    }

    if (min !== undefined) {
      result[minKey] = min;
    }

    if (max !== undefined) {
      result[maxKey] = max;
    }

    return result;
  }

  if (min === undefined || max === undefined) {
    return undefined;
  }

  if (shape === RangeShape.scalar && min === max) {
    return min;
  }

  const result: number[] = Array.isArray(base) ? cloneJsonWithComments(base) : [];
  result[0] = min;
  result[1] = max;
  result.length = 2;

  return result;
}

/**
 * Applies new ends to a stored range value and returns the value to save, in the shape getRangeWriteShape picks.
 * An end the edit leaves undefined keeps the end the editor shows. Returns `current` itself when the ends don't
 * change, so retyping a number in another form ("5.0" for 5) doesn't rewrite the value, and undefined when the
 * shape needs an end that's still missing.
 */
export function editRange(current: unknown, edit: IRangeBounds, field?: IField): unknown {
  const shown = getShownRangeBounds(current, field);
  const min = edit.min ?? shown.min;
  const max = edit.max ?? shown.max;
  const stored = readRange(current);

  // An unchanged edit leaves the value alone, unless it's malformed and so worth repairing ({ min: 4, max: null }).
  if (stored.shape !== undefined && min === stored.min && max === stored.max && !hasUnsafeEnd(current)) {
    return current;
  }

  return writeRange({ min, max }, getRangeWriteShape(current, field), current);
}

/**
 * Whether a value at an end can't be written back: null, or a number that isn't finite (a file's 1e309 loads as
 * Infinity), which JSON writes as null.
 */
function isUnsafeEnd(value: unknown): boolean {
  return value === null || (typeof value === "number" && !Number.isFinite(value));
}

/**
 * Whether a range can't be written back as it is: it has an unsafe end, or it's an array that isn't exactly two items
 * long (an overlong one can hide a null after its first two items).
 */
function hasUnsafeEnd(value: unknown): boolean {
  if (typeof value === "number") {
    return isUnsafeEnd(value);
  }

  if (Array.isArray(value)) {
    return value.length !== 2 || isUnsafeEnd(value[0]) || isUnsafeEnd(value[1]);
  }

  return (
    value !== null &&
    typeof value === "object" &&
    [...MIN_MAX_KEYS, ...RANGE_MIN_MAX_KEYS].some((key) => isUnsafeEnd((value as Record<string, unknown>)[key]))
  );
}

/**
 * Returns `baseline` (the value before the current edit) when `value` has the same ends, so an edit that comes back
 * to where it started, such as retyping 42 over 42 one digit at a time, keeps the original shape and comments.
 */
export function keepBaselineIfUnchanged(value: unknown, baseline: unknown): unknown {
  const edited = readRange(value);
  const original = readRange(baseline);

  return original.shape !== undefined &&
    edited.min === original.min &&
    edited.max === original.max &&
    !hasUnsafeEnd(baseline)
    ? baseline
    : value;
}

/**
 * Parses the text typed into one end of a range. Returns undefined for text that isn't a finite number, or for an
 * integer range, a whole number.
 */
export function parseRangeBound(text: string, isInt: boolean): number | undefined {
  const trimmed = text.trim();

  if (trimmed === "") {
    return undefined;
  }

  const num = Number(trimmed);

  return Number.isFinite(num) && (!isInt || Number.isInteger(num)) ? num : undefined;
}
