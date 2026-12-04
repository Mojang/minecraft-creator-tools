// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** In-memory upgrade source and destination for content upgrader tests (see upgrade/UpgradeFiles.ts). */

import {
  IUpgradeDestination,
  IUpgradeInputListing,
  IUpgradeSource,
  isLeftOutFile,
  isLeftOutFolder,
} from "../upgrade/UpgradeFiles";

export default class MemoryUpgradeFiles implements IUpgradeSource, IUpgradeDestination {
  readonly files = new Map<string, Uint8Array>();
  readonly folders = new Set<string>();

  /** `source` is what copyFile copies from, when this is a destination. */
  constructor(private readonly source?: MemoryUpgradeFiles) {}

  put(path: string, content: string | Uint8Array) {
    this.files.set(path, typeof content === "string" ? new TextEncoder().encode(content) : content);
    return this;
  }

  text(path: string): string | undefined {
    const bytes = this.files.get(path);
    return bytes && new TextDecoder().decode(bytes);
  }

  json(path: string): any {
    const text = this.text(path);
    return text === undefined ? undefined : JSON.parse(text);
  }

  async list(): Promise<IUpgradeInputListing> {
    const listing: IUpgradeInputListing = { files: [], emptyFolders: [], leftOut: [] };
    for (const path of Array.from(this.files.keys()).sort()) {
      const parts = path.split("/");
      const leftOutAt = parts.slice(0, -1).findIndex(isLeftOutFolder);
      if (leftOutAt >= 0) {
        const folder = parts.slice(0, leftOutAt + 1).join("/") + "/";
        if (!listing.leftOut.includes(folder)) listing.leftOut.push(folder);
      } else if (isLeftOutFile(path)) {
        listing.leftOut.push(path);
      } else {
        listing.files.push(path);
      }
    }
    listing.emptyFolders = Array.from(this.folders).filter(
      (f) => !Array.from(this.files.keys()).some((p) => p.startsWith(f + "/"))
    );
    return listing;
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`Missing ${path}`);
    return bytes;
  }

  async copyFile(path: string): Promise<void> {
    await this.writeFile(path, await this.source!.readBytes(path));
  }

  async writeFile(path: string, content: Uint8Array): Promise<void> {
    if (this.files.has(path)) throw new Error(`${path} already exists`);
    this.files.set(path, content);
  }

  async createFolder(path: string): Promise<void> {
    this.folders.add(path);
  }
}
