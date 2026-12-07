// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import IField, { FieldDataType } from "./IField";
import { RangeShape, editRange, keepBaselineIfUnchanged, parseRangeBound, readRange } from "./RangeValue";
import { parseJsonWithComments, stringifyJsonWithComments } from "../core/JsonUtilities";

const withObjectSample: IField = {
  id: "interval",
  dataType: FieldDataType.intRange,
  samples: { "/vanilla/entity.json": [{ path: "/interval/", content: { min: 10, max: 10 } }] },
};

// Like minecraft:timer time: a legacy/floatrange sub-form, which Mojang's 1.26 metadata types as a { min, max } object.
const withRangeSubForm: IField = {
  id: "time",
  dataType: FieldDataType.floatRange,
  defaultValue: { max: 0, min: 0 },
  subFormId: "legacy/floatrange",
};

// Like minecraft:attack damage: a generated { min, max } default, but documented as arrays or range_min/range_max.
const withObjectDefault: IField = {
  id: "damage",
  dataType: FieldDataType.floatRange,
  defaultValue: { max: 0, min: 0 },
};

describe("RangeValue", () => {
  it("reads every range shape, leaving ends that aren't numbers undefined", () => {
    const cases: [unknown, object][] = [
      [[1, 3], { min: 1, max: 3, shape: RangeShape.array }],
      [
        { min: 1, max: 3 },
        { min: 1, max: 3, shape: RangeShape.minMax },
      ],
      [
        { range_min: 1, range_max: 3 },
        { min: 1, max: 3, shape: RangeShape.rangeMinMax },
      ],
      [{ max: 10 }, { min: undefined, max: 10, shape: RangeShape.minMax }],
      [[3, null], { min: 3, max: undefined, shape: RangeShape.array }],
      [5, { min: 5, max: 5, shape: RangeShape.scalar }],
      [undefined, {}],
      ["5", {}],
    ];

    for (const [value, expected] of cases) {
      expect(readRange(value), JSON.stringify(value)).to.deep.equal(expected);
    }
  });

  it("keeps a value's two-value shape, other keys and comments, and never writes null", () => {
    expect(editRange({ min: 1, max: 3 }, { min: 4 })).to.deep.equal({ min: 4, max: 3 });
    expect(editRange([1, 3], { min: 4 }, withObjectSample)).to.deep.equal([4, 3]);
    expect(editRange({ range_min: 1, range_max: 3, note: "x" }, { max: 6 })).to.deep.equal({
      range_min: 1,
      range_max: 6,
      note: "x",
    });
    expect(editRange({ max: 10 }, { max: 12 })).to.deep.equal({ max: 12 });
    expect(editRange({ min: 1, max: null }, { min: 2 })).to.deep.equal({ min: 2 });
    expect(editRange({ range_min: 7, range_max: 21, min: null }, { max: 12 })).to.deep.equal({
      range_min: 7,
      range_max: 12,
    });
    expect(editRange({ min: 1, max: "q.x" }, { min: 2 })).to.deep.equal({ min: 2, max: "q.x" });

    // An array needs both ends, so it isn't written until the missing one is entered. Repairing one takes the
    // field's declared shape, since format 1.26 rejects arrays for FloatRange fields.
    expect(editRange([3, null], { min: 4 })).to.equal(undefined);
    expect(editRange([3, null], { min: 4, max: 6 })).to.deep.equal([4, 6]);
    expect(editRange([3, null], { max: 6 }, withRangeSubForm)).to.deep.equal({ min: 3, max: 6 });
    expect(editRange([3], { max: 6 }, withRangeSubForm)).to.deep.equal({ min: 3, max: 6 });
    expect(editRange([3, 5, 7], { max: 6 }, withRangeSubForm)).to.deep.equal({ min: 3, max: 6 });

    const commented = parseJsonWithComments('{ "min": 1, // fastest\n "max": 3 }');
    expect(stringifyJsonWithComments(editRange(commented, { max: 6 }))).to.match(/"min": 1,\s*\/\/ fastest\s*"max": 6/);
  });

  it("writes a missing or single-number value in the shape its range sub-form or samples declare", () => {
    expect(editRange(undefined, { max: 2 }, withRangeSubForm)).to.deep.equal({ min: 0, max: 2 });
    expect(editRange(5, { max: 8 }, withRangeSubForm)).to.deep.equal({ min: 5, max: 8 });
    expect(editRange(undefined, { min: 2 }, withObjectSample)).to.deep.equal({ min: 2 });

    // A generated default shows its ends but doesn't set the shape; without one, both ends are needed.
    expect(editRange(undefined, { max: 2 }, withObjectDefault)).to.deep.equal([0, 2]);
    expect(editRange(5, { max: 8 }, withObjectDefault)).to.deep.equal([5, 8]);
    expect(editRange(undefined, { min: 2 })).to.equal(undefined);
    expect(editRange(-25, { min: -30 }, { id: "cured_discount", dataType: FieldDataType.intRange })).to.deep.equal([
      -30, -25,
    ]);
  });

  it("leaves a value alone when an edit doesn't change its ends", () => {
    const scalar = 5;
    const object = { min: 1, max: 3 };

    expect(editRange(scalar, { min: 5.0 }, withObjectSample)).to.equal(scalar);
    expect(editRange(object, { max: 3 })).to.equal(object);
    expect(editRange({ min: 4, max: null }, { min: 4 })).to.deep.equal({ min: 4 });
    expect(editRange([4, 6, 7], { min: 4 }, withRangeSubForm)).to.deep.equal({ min: 4, max: 6 });

    // Retyping 42 over 42 one digit at a time passes through [4, 42], then comes back to the original 42.
    expect(keepBaselineIfUnchanged(editRange([4, 42], { min: 42 }), 42)).to.equal(42);
    expect(keepBaselineIfUnchanged([4, 42], 42)).to.deep.equal([4, 42]);

    // ...but never comes back to a stored value with an end that can't be written (null, or 1e309 loaded as Infinity).
    expect(keepBaselineIfUnchanged({ min: 1 }, { min: 1, max: null })).to.deep.equal({ min: 1 });
    expect(editRange({ min: 1, max: Infinity }, { min: 2 })).to.deep.equal({ min: 2 });
  });

  it("parses only finite numbers, and only whole numbers for integer ranges", () => {
    expect(parseRangeBound(" 2 ", true)).to.equal(2);
    expect(parseRangeBound("0.5", false)).to.equal(0.5);
    expect(parseRangeBound("0.5", true)).to.equal(undefined);

    for (const text of ["", "-", "1e", "abc", "Infinity", "1e309"]) {
      expect(parseRangeBound(text, false), text).to.equal(undefined);
    }
  });
});
