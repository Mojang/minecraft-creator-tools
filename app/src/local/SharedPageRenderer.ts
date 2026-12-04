// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * SharedPageRenderer - one headless browser that concurrent renders share, with time limits.
 *
 * For MCP tools, which must answer even when the browser can't start or a page never finishes
 * loading:
 * - acquire() starts the browser once for concurrent callers. One time limit covers launching it
 *   and warming it up, because either can hang in a container or sandbox. A start that fails or
 *   runs out of time closes that browser, and the next call starts again.
 * - render() runs at most maxConcurrentRenders renders at once; later calls wait for a slot, so many
 *   concurrent tool calls don't open a browser page each. Each render's time limit starts when it
 *   gets a slot.
 * - render() runs one render within a time limit. A render that runs out of time is abandoned and
 *   its browser retired: later renders start a fresh browser, and the retired one closes right
 *   away, which stops the abandoned render, or once the other renders still using it settle. So a
 *   slow render never stops another one, and a stuck one doesn't keep a browser running.
 *   closeAll() closes every browser this started, including one that's still starting.
 *
 * Every promise this starts has a rejection handler, because ServerManager exits the process on
 * an uncaught exception, which would stop the MCP server.
 *
 * Used by the renderProjectContent tool (MinecraftMcpServer). The design tools manage their own
 * cached renderer (MinecraftMcpServer._ensurePreviewRenderer).
 */

import Log from "../core/Log";
import type PlaywrightPageRenderer from "./PlaywrightPageRenderer";

/** The renderer methods SharedPageRenderer uses. Tests pass fakes. */
export type ISharedRenderer = Pick<PlaywrightPageRenderer, "initialize" | "warmUp" | "isBrowserReady" | "close">;

/** The browser didn't start. The message says why, such as "it didn't start within 60 seconds". */
export class RendererStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RendererStartError";
  }
}

/** A render took longer than the time limit. */
export class RenderTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderTimeoutError";
  }
}

/** Settles with `work`, or rejects with `onTimeout()` after `ms`. A later rejection of `work` is handled. */
export async function withTimeLimit<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeLimit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });

  try {
    return await Promise.race([work, timeLimit]);
  } finally {
    clearTimeout(timer);
  }
}

export default class SharedPageRenderer<T extends ISharedRenderer> {
  private _current: T | undefined;
  private _starting: Promise<T> | undefined;
  /** The browser _start() is launching or warming up, so closeAll() can close it too. */
  private _launching: T | undefined;
  /** Renders holding a slot, and the callers waiting for one (see render()). */
  private _running = 0;
  private readonly _waiting: (() => void)[] = [];
  private _closed = false;
  /** Renders in progress, per browser. */
  private readonly _active = new Map<T, number>();
  /** Browsers that close when their last render settles. */
  private readonly _retired = new Set<T>();

  constructor(
    private readonly _create: () => T,
    readonly startTimeoutMs: number,
    readonly renderTimeoutMs: number,
    readonly maxConcurrentRenders = 3
  ) {}

  /** The running browser, started if needed. Throws RendererStartError. */
  acquire(): Promise<T> {
    if (this._current?.isBrowserReady()) {
      return Promise.resolve(this._current);
    }

    if (!this._starting) {
      this._starting = this._start().finally(() => {
        this._starting = undefined;
      });
    }

    return this._starting;
  }

  /**
   * Runs `work` on the shared browser within the time limit, once fewer than maxConcurrentRenders
   * renders are running. Throws RendererStartError or RenderTimeoutError.
   */
  async render<R>(work: (renderer: T) => Promise<R>): Promise<R> {
    await this._takeSlot();

    try {
      return await this._renderInSlot(work);
    } finally {
      this._releaseSlot();
    }
  }

  private async _renderInSlot<R>(work: (renderer: T) => Promise<R>): Promise<R> {
    const renderer = await this.acquire();
    this._active.set(renderer, (this._active.get(renderer) ?? 0) + 1);

    let running: Promise<R>;
    try {
      running = work(renderer);
    } catch (error) {
      running = Promise.reject(error);
    }

    let abandoned = false;
    const release = () => {
      if (!abandoned) {
        this._release(renderer);
      }
    };
    running.then(release, release);

    return withTimeLimit(running, this.renderTimeoutMs, () => {
      // The render that ran out of time no longer holds its browser, so retiring closes the
      // browser now (which stops that render) unless another render is still using it.
      abandoned = true;
      this._decrement(renderer);
      this._retire(renderer);
      return new RenderTimeoutError(`The render took longer than ${SharedPageRenderer.seconds(this.renderTimeoutMs)}.`);
    });
  }

  /** Closes every browser this started, including one that's still starting. Later calls fail. */
  async closeAll(): Promise<void> {
    this._closed = true;

    const renderers = new Set(this._retired);
    for (const renderer of [this._current, this._launching]) {
      if (renderer) {
        renderers.add(renderer);
      }
    }

    this._current = undefined;
    this._launching = undefined;
    this._retired.clear();
    this._active.clear();

    await Promise.all([...renderers].map((renderer) => SharedPageRenderer._close(renderer)));
  }

  private async _start(): Promise<T> {
    if (this._closed) {
      throw new RendererStartError("the server is shutting down");
    }

    // A browser that disconnected (it crashed or was closed) is replaced.
    if (this._current) {
      this._retire(this._current);
    }

    const renderer = this._create();
    this._launching = renderer;
    let reason = "no browser could start";

    try {
      const started = await withTimeLimit(
        (async () => {
          if (!(await renderer.initialize())) {
            return false;
          }

          await renderer.warmUp();
          return true;
        })(),
        this.startTimeoutMs,
        () => new RendererStartError(`it didn't start within ${SharedPageRenderer.seconds(this.startTimeoutMs)}`)
      );

      if (started && !this._closed) {
        this._current = renderer;
        return renderer;
      }

      if (this._closed) {
        reason = "the server is shutting down";
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    } finally {
      if (this._launching === renderer) {
        this._launching = undefined;
      }
    }

    void SharedPageRenderer._close(renderer);
    throw new RendererStartError(reason);
  }

  private async _takeSlot(): Promise<void> {
    if (this._running < this.maxConcurrentRenders) {
      this._running++;
      return;
    }

    // _releaseSlot() hands its slot straight to the next caller, so the count stays the same.
    await new Promise<void>((resolve) => this._waiting.push(resolve));
  }

  private _releaseSlot() {
    const next = this._waiting.shift();

    if (next) {
      next();
    } else {
      this._running--;
    }
  }

  /** Stops handing out `renderer`, and closes it now, or when the renders still using it settle. */
  private _retire(renderer: T) {
    if (this._current === renderer) {
      this._current = undefined;
    }

    if (this._active.get(renderer)) {
      this._retired.add(renderer);
    } else {
      this._retired.delete(renderer);
      void SharedPageRenderer._close(renderer);
    }
  }

  private _release(renderer: T) {
    if (this._decrement(renderer) === 0 && this._retired.delete(renderer)) {
      void SharedPageRenderer._close(renderer);
    }
  }

  /** Counts one render fewer on `renderer`, and returns how many are left. */
  private _decrement(renderer: T): number {
    const remaining = (this._active.get(renderer) ?? 1) - 1;

    if (remaining > 0) {
      this._active.set(renderer, remaining);
    } else {
      this._active.delete(renderer);
    }

    return remaining;
  }

  private static async _close(renderer: ISharedRenderer): Promise<void> {
    try {
      await renderer.close();
    } catch (error) {
      Log.debug("Couldn't close a headless browser: " + (error instanceof Error ? error.message : String(error)));
    }
  }

  static seconds(ms: number): string {
    const value = Math.round(ms / 1000);
    return `${value} second${value === 1 ? "" : "s"}`;
  }
}
