// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The text of the three version fields in Project Settings while the creator edits them.
 *
 * The fields keep their own text, so one can be cleared and retyped without snapping back to a default. A typed
 * version is only applied when the creator is done with it (see ProjectPropertyEditor._commitVersion), and a change
 * that's refused, or a version that changes underneath the fields, only replaces the text when the creator hasn't typed
 * anything newer.
 */
export default class VersionDraft {
  /** What the fields show. */
  text: string[];

  /** What the creator typed and hasn't applied yet. */
  private pending?: string[];

  /** Counts edits, so the result of an older change can tell whether the creator typed since. */
  private edits = 0;

  constructor(text: string[]) {
    this.text = text;
  }

  /** Records what the creator typed in one field. */
  edit(part: number, value: string) {
    this.text = this.text.slice();
    this.text[part] = value;
    this.pending = this.text;
    this.edits++;
  }

  /**
   * Returns the typed version to apply, once all three fields hold whole numbers, and clears it, or undefined when
   * there's nothing new to apply. `edit` identifies it for `refused`.
   */
  takeVersionToApply(): { version: number[]; edit: number } | undefined {
    if (!this.pending) {
      return undefined;
    }

    const version = this.pending.map((text) => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN));

    if (!version.every((part) => Number.isSafeInteger(part))) {
      return undefined;
    }

    this.pending = undefined;

    return { version, edit: this.edits };
  }

  /**
   * A change taken at `edit` was refused: shows `projectText`, the version the project kept, unless the creator has
   * typed since. Returns whether the text changed.
   */
  refused(edit: number, projectText: string[]) {
    if (edit !== this.edits) {
      return false;
    }

    this.text = projectText;

    return true;
  }

  /**
   * The project's version changed, such as when a rescan reads it from the manifests: shows `projectText`, unless the
   * creator is typing a version that isn't applied yet. Returns whether the text changed.
   */
  projectChanged(projectText: string[]) {
    if (this.pending) {
      return false;
    }

    this.text = projectText;

    return true;
  }
}
