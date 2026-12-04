// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import SharedPageRenderer, { RendererStartError, RenderTimeoutError } from "./SharedPageRenderer";

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected the promise to reject.");
}

describe("SharedPageRenderer", function () {
  function pool(startTimeoutMs = 1000, renderTimeoutMs = 1000, overrides: object = {}, maxConcurrentRenders = 3) {
    const browsers: { closed: number; ready: boolean }[] = [];
    const shared = new SharedPageRenderer(
      () => {
        const browser = {
          closed: 0,
          ready: false,
          initialize: async () => (browser.ready = true),
          isBrowserReady: () => browser.ready && browser.closed === 0,
          warmUp: async () => true,
          close: async () => {
            browser.closed++;
          },
          ...overrides,
        };
        browsers.push(browser);
        return browser;
      },
      startTimeoutMs,
      renderTimeoutMs,
      maxConcurrentRenders
    );
    return { shared, browsers };
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("starts one browser for concurrent callers", async function () {
    const { shared, browsers } = pool();

    const [a, b] = await Promise.all([shared.acquire(), shared.acquire()]);

    expect(a).to.equal(b);
    expect(browsers).to.have.length(1);
  });

  it("replaces a browser that disconnected", async function () {
    const { shared, browsers } = pool();

    (await shared.acquire()).ready = false;
    await shared.acquire();

    expect(browsers.map((browser) => browser.closed)).to.deep.equal([1, 0]);
  });

  it("keeps a timed-out browser open while another render still uses it", async function () {
    const { shared, browsers } = pool(1000, 200);
    let finishSecond = () => {};

    const first = shared.render(() => new Promise<string>(() => {}));
    await wait(100);
    const second = shared.render(() => new Promise<string>((resolve) => (finishSecond = () => resolve("second"))));

    expect(await rejectionOf(first)).to.be.instanceOf(RenderTimeoutError);
    const third = await shared.render(async (browser) => browsers.indexOf(browser));
    expect(browsers[0].closed, "still open while the second render uses it").to.equal(0);
    finishSecond();

    expect(await second).to.equal("second");
    expect(third, "a render after the timeout gets a fresh browser").to.equal(1);
    expect(
      browsers.map((browser) => browser.closed),
      "closed once the second render finished"
    ).to.deep.equal([1, 0]);

    await shared.closeAll();
    expect(browsers.map((browser) => browser.closed)).to.deep.equal([1, 1]);
  });

  it("closes the browser of a stuck render right away, so stuck renders don't pile up browsers", async function () {
    const { shared, browsers } = pool(1000, 50);

    for (let i = 0; i < 3; i++) {
      const error = await rejectionOf(shared.render(() => new Promise<string>(() => {})));
      expect(error).to.be.instanceOf(RenderTimeoutError);
    }

    expect(browsers.map((browser) => browser.closed)).to.deep.equal([1, 1, 1]);
  });

  it("reports work that throws without holding the browser", async function () {
    const { shared, browsers } = pool(1000, 50);

    const error = await rejectionOf(
      shared.render(() => {
        throw new Error("boom");
      })
    );
    expect(error.message).to.equal("boom");
    await shared.render(async () => "ok");

    expect(browsers).to.have.length(1);
  });

  it("won't start a browser after closeAll", async function () {
    const { shared } = pool();

    await shared.closeAll();

    const error = await rejectionOf(shared.acquire());
    expect(error).to.be.instanceOf(RendererStartError);
    expect(error.message).to.include("shutting down");
  });

  it("runs at most maxConcurrentRenders renders at once", async function () {
    const { shared } = pool(1000, 150, {}, 1);
    let finishFirst = () => {};
    let secondStarted = false;

    const first = shared.render(() => new Promise<string>((resolve) => (finishFirst = () => resolve("first"))));
    const second = shared.render(async () => {
      secondStarted = true;
      return "second";
    });
    await wait(100);
    expect(secondStarted, "waits for the first render's slot").to.equal(false);
    finishFirst();

    expect(await Promise.all([first, second])).to.deep.equal(["first", "second"]);
  });

  it("closes a browser that's still starting when closeAll runs", async function () {
    const { shared, browsers } = pool(100, 1000, { initialize: () => new Promise<boolean>(() => {}) });

    const starting = rejectionOf(shared.acquire());
    await wait(10);
    await shared.closeAll();

    expect(browsers.map((browser) => browser.closed)).to.deep.equal([1]);
    expect(await starting).to.be.instanceOf(RendererStartError);
  });
});
