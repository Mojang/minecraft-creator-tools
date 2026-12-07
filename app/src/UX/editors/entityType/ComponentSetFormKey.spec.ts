// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { getComponentFormKey, getDiagramStateKey } from "./ComponentSetFormKey";

describe("getComponentFormKey", () => {
  it("keeps a component set's form across renders and gives other sets their own", () => {
    const entity = {};
    const group = {};

    expect(getComponentFormKey(entity, entity, "c")).to.equal(getComponentFormKey(entity, entity, "c"));
    expect(getComponentFormKey(entity, group, "c")).to.not.equal(getComponentFormKey(entity, entity, "c"));

    // A diagram state's set is a new object on every render, so it's keyed by its state within the entity.
    const stateKey = getDiagramStateKey(["+demo:a,+demo:b"]);
    const stateForm = getComponentFormKey(entity, {}, "c", stateKey);
    expect(getComponentFormKey(entity, {}, "c", getDiagramStateKey(["+demo:a,+demo:b"]))).to.equal(stateForm);
    expect(getComponentFormKey(entity, {}, "c", getDiagramStateKey(["+demo:a", "+demo:b"]))).to.not.equal(stateForm);
    expect(getComponentFormKey({}, {}, "c", stateKey)).to.not.equal(stateForm);
  });
});
