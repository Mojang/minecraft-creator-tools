// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Presentation captures wait for model textures that are still decoding. ModelMeshFactory binds a
 * gray 1x1 placeholder and records whether its decode replaced it; waitForTextureLoads holds the
 * capture until then and fails it instead of saving the placeholder. waitForMeshesReady then waits
 * for every mesh to be drawable.
 */

import { expect } from "chai";
import * as B from "babylonjs";
import { PNG } from "pngjs";
import { ModelMeshFactory } from "../UX/world/ModelMeshFactory";
import { waitForMeshesReady, waitForTextureLoads } from "../UX/world/RenderPresentationScene";

describe("Render presentation readiness", () => {
  let engine: B.NullEngine;
  let scene: B.Scene;

  beforeEach(() => {
    engine = new B.NullEngine();
    scene = new B.Scene(engine);
  });

  afterEach(() => {
    scene.dispose();
    engine.dispose();
  });

  function meshWithTextureLoad(textureLoad: Promise<unknown>): B.Mesh {
    const mesh = B.MeshBuilder.CreateBox("model", {}, scene);
    mesh.material = new B.StandardMaterial("model", scene);
    mesh.material.metadata = { textureLoad };
    return mesh;
  }

  it("waits for model texture decodes and fails on one that leaves the placeholder", async () => {
    // Node has no createImageBitmap, so this decode fails and the placeholder stays bound.
    const material = new ModelMeshFactory(scene).ensureMaterial(
      "skin",
      PNG.sync.write(new PNG({ width: 64, height: 64 }))
    );
    expect(await material.metadata?.textureLoad).to.equal(false);
    let failure: Error | undefined;
    await waitForTextureLoads([meshWithTextureLoad(Promise.resolve(false))], 1000).catch(
      (caught) => (failure = caught)
    );
    expect(failure?.message).to.match(/could not be decoded/);

    let decoded!: () => void;
    let ready = false;
    const wait = waitForTextureLoads(
      [meshWithTextureLoad(new Promise<boolean>((resolve) => (decoded = () => resolve(true))))],
      1000
    );
    void wait.then(() => (ready = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(ready).to.equal(false);
    decoded();
    await wait;
    expect(ready).to.equal(true);
  });

  it("records a decode that replaces the placeholder, for PNG and JPEG data", async () => {
    // Stand-ins for the browser decode APIs ModelMeshFactory uses.
    const globals = globalThis as any;
    const saved = { createImageBitmap: globals.createImageBitmap, OffscreenCanvas: globals.OffscreenCanvas };
    globals.createImageBitmap = async () => ({ width: 1, height: 1 });
    globals.OffscreenCanvas = class {
      getContext() {
        return { drawImage: () => undefined, getImageData: () => ({ data: new Uint8ClampedArray(4) }) };
      }
    };
    try {
      const factory = new ModelMeshFactory(scene);
      const png = factory.ensureMaterial("png", PNG.sync.write(new PNG({ width: 1, height: 1 })));
      const jpeg = factory.ensureMaterial("jpeg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]));
      expect(await png.metadata?.textureLoad).to.equal(true);
      expect(await jpeg.metadata?.textureLoad).to.equal(true);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete globals[name];
        else globals[name] = value;
      }
    }
  });

  it("waits for meshes to become drawable, up to a deadline", async () => {
    const mesh = B.MeshBuilder.CreateBox("model", {}, scene);
    let drawable = false;
    mesh.isReady = () => drawable;
    let failure: Error | undefined;
    await waitForMeshesReady([mesh], Date.now()).catch((caught) => (failure = caught));
    expect(failure?.message).to.match(/did not become ready/);

    const wait = waitForMeshesReady([mesh], Date.now() + 1000);
    drawable = true;
    await wait;
  });

  it("fails a capture whose textures never finish loading", async () => {
    const pending = meshWithTextureLoad(new Promise(() => undefined));
    let error: Error | undefined;
    await waitForTextureLoads([pending], 5).catch((caught: Error) => (error = caught));
    expect(error?.message).to.match(/did not finish loading within 5ms/);
  });
});
