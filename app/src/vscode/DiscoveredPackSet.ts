// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { IDiscoveredPack } from "./PackSchemaAssociations";

/**
 * The packs found through their manifest.json, keyed by manifest URI. Manifest reads finish in any order, so each
 * read commits only if it is still the latest for its manifest (no later read or delete) and no full rediscovery
 * started meanwhile; a slow read can't overwrite a newer one or bring back a deleted or removed manifest.
 */
export class DiscoveredPackSet {
  readonly packs = new Map<string, IDiscoveredPack>();
  private readonly revisions = new Map<string, number>();
  private epoch = 0;

  /** isInWorkspace is checked when a read finishes, so a manifest whose folder left the workspace isn't added. */
  constructor(private readonly isInWorkspace: (key: string) => boolean) {}

  /** Reads one manifest (load returns undefined when it isn't a Bedrock pack). Returns whether the packs changed. */
  async read(key: string, load: () => Promise<IDiscoveredPack | undefined>): Promise<boolean> {
    const revision = this.bump(key);
    const epoch = this.epoch;
    let pack: IDiscoveredPack | undefined;
    try {
      pack = await load();
    } catch {
      pack = undefined;
    }
    if (this.revisions.get(key) !== revision || this.epoch !== epoch) return false;
    if (!this.isInWorkspace(key)) pack = undefined;
    const previous = this.packs.get(key);
    if (pack) {
      this.packs.set(key, pack);
    } else {
      this.packs.delete(key);
    }
    return previous?.packType !== pack?.packType || previous?.folderPath !== pack?.folderPath;
  }

  /** Forgets a deleted manifest, including any read of it still in flight. Returns whether the packs changed. */
  delete(key: string): boolean {
    this.bump(key);
    return this.packs.delete(key);
  }

  /** Starts a full rediscovery: forgets every pack and drops every read still in flight. */
  reset(): void {
    this.epoch++;
    this.packs.clear();
    this.revisions.clear();
  }

  private bump(key: string): number {
    const revision = (this.revisions.get(key) ?? 0) + 1;
    this.revisions.set(key, revision);
    return revision;
  }
}
