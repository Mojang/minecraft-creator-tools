// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Tracks which files have diagnostics published by a whole-project scan ("Diagnose project"), as
 * opposed to diagnostics for open documents. The language server uses it to decide what to do with a
 * file's diagnostics when the file is closed, deleted, or the project is scanned again:
 * - close: a scanned file keeps project diagnostics (recomputed from disk); any other file is cleared.
 * - delete: the file's diagnostics are cleared and it is forgotten.
 * - re-scan: files from the previous scan that the new scan no longer reports are cleared.
 * - workspace folder removed: files under it (and no remaining folder) are cleared and forgotten.
 * - settings or index change: closed scanned files are recomputed, or cleared if now excluded.
 *
 * Recomputing a closed file reads it from disk asynchronously, so a read can finish after the file was
 * deleted, reopened, or read again. Each recompute takes a generation token with `beginPublish()` and
 * publishes only if `canPublish()` still accepts it; any later recompute, publish, or clear for the file
 * supersedes the token, so a stale read can't bring back diagnostics for a deleted file or overwrite a
 * newer result. Tokens come from one counter, so dropping a file's entry never lets an old token match.
 * A project scan takes a token for each file before reading it too, so a file deleted or closed during
 * the scan is neither published nor recorded as scanned.
 */
export class ProjectDiagnosticsState {
  private readonly scanned = new Set<string>();
  private readonly generations = new Map<string, number>();
  private nextGeneration = 0;

  /** Whether a file's diagnostics came from a project scan and should outlive its editor. */
  public isScanned(uri: string): boolean {
    return this.scanned.has(uri);
  }

  /**
   * Records the files a project scan published diagnostics for, and returns the files from the previous
   * scan that it didn't cover. Their diagnostics are stale and should be cleared, unless the file is open
   * (open documents get their own diagnostics).
   */
  public recordScan(uris: Iterable<string>, isOpen: (uri: string) => boolean = () => false): string[] {
    const next = new Set(uris);
    const stale = Array.from(this.scanned).filter((uri) => !next.has(uri) && !isOpen(uri));
    this.scanned.clear();
    next.forEach((uri) => this.scanned.add(uri));
    return stale;
  }

  /** Records files from a scan that didn't cover the whole project, keeping earlier results; returns nothing to clear. */
  public addScanned(uris: Iterable<string>): string[] {
    for (const uri of uris) this.scanned.add(uri);
    return [];
  }

  /** Forgets a file, for example after it is deleted, and supersedes any pending recompute for it. */
  public forget(uri: string) {
    this.scanned.delete(uri);
    this.generations.delete(uri);
  }

  /** Supersedes any pending recompute for a file, because its diagnostics were just published or cleared. */
  public invalidate(uri: string) {
    this.generations.delete(uri);
  }

  /** Starts recomputing a file's diagnostics, superseding earlier recomputes, and returns its token. */
  public beginPublish(uri: string): number {
    const generation = ++this.nextGeneration;
    this.generations.set(uri, generation);
    return generation;
  }

  /** Whether a recompute's result is still wanted: nothing superseded it and the file is still scanned. */
  public canPublish(uri: string, generation: number): boolean {
    return this.scanned.has(uri) && this.isCurrent(uri, generation);
  }

  /**
   * Whether nothing superseded a token since `beginPublish()`. A project scan uses this for each file it
   * reads, because the file isn't in the scanned set until the scan is recorded.
   */
  public isCurrent(uri: string, generation: number): boolean {
    return this.generations.get(uri) === generation;
  }

  /**
   * Whether a file still has a token, so it wasn't deleted, or closed and cleared, since a scan published
   * it. The scan leaves such files out of the scanned set, so their cleared Problems stay cleared.
   */
  public hasToken(uri: string): boolean {
    return this.generations.has(uri);
  }

  /**
   * Forgets every matching file that a scan published, for example files under a workspace folder that was removed,
   * and returns the ones that aren't open, whose diagnostics should be cleared. That includes files a scan still
   * running has published but not recorded yet: dropping their token also keeps that scan from recording them.
   */
  public forgetWhere(matches: (uri: string) => boolean, isOpen: (uri: string) => boolean = () => false): string[] {
    const forgotten = Array.from(new Set([...this.scanned, ...this.generations.keys()])).filter(matches);
    forgotten.forEach((uri) => this.forget(uri));
    return forgotten.filter((uri) => !isOpen(uri));
  }

  /**
   * After settings or the index change, splits the scanned files that aren't open into those whose
   * diagnostics must be recomputed and those that are now excluded (cleared and forgotten), so no stale
   * scan result outlives the state that produced it. Open files are revalidated as documents.
   */
  public planRefresh(
    isOpen: (uri: string) => boolean,
    isExcluded: (uri: string) => boolean
  ): { recompute: string[]; clear: string[] } {
    const recompute: string[] = [];
    const clear: string[] = [];
    for (const uri of this.scanned) {
      if (isOpen(uri)) continue;
      if (isExcluded(uri)) clear.push(uri);
      else recompute.push(uri);
    }
    clear.forEach((uri) => this.forget(uri));
    return { recompute, clear };
  }
}
