// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * CommandBlockNbt - finds the command blocks in a .mcstructure file's bytes and changes their command and
 * command version, leaving every other byte exactly as it was.
 *
 * A .mcstructure file is one little-endian NBT root compound. Each block entity is at
 *   structure/palette/<palette>/block_position_data/<index>/block_entity_data
 * where <index> is the block's position in the structure, x * (sizeY * sizeZ) + y * sizeZ + z. A command block's
 * block entity has id "CommandBlock", a string Command, and an int Version: the command version the command
 * runs at (CommandBlockVersions.ts). Entities (structure/entities/<n>) can hold commands too, such as command
 * block minecarts; they're found so they can be reported, but never changed.
 *
 * Why not NbtBinary: reading and writing through it rebuilds every tag, which can change bytes the upgrade
 * didn't mean to touch. Here the file is only scanned, and an edit splices in the new Command string and Version
 * int. That's safe because NBT compounds and lists record how many tags they hold, not how many bytes, so only
 * the edited string's own length prefix changes.
 *
 * Anything unexpected (truncated data, an unknown tag type, more than one root, bytes after the root, nesting
 * deeper than MAX_DEPTH) throws CommandBlockNbtError rather than guess. A Command that isn't valid UTF-8, or a
 * compound with Command or Version twice, is marked unreadable, so the caller leaves it alone.
 */

const TAG_END = 0;
const TAG_BYTE = 1;
const TAG_SHORT = 2;
const TAG_INT = 3;
const TAG_LONG = 4;
const TAG_FLOAT = 5;
const TAG_DOUBLE = 6;
const TAG_BYTE_ARRAY = 7;
const TAG_STRING = 8;
const TAG_LIST = 9;
const TAG_COMPOUND = 10;
const TAG_INT_ARRAY = 11;
const TAG_LONG_ARRAY = 12;

const MAX_DEPTH = 512;
/** The most bytes an NBT string holds. */
export const MAX_STRING_BYTES = 0xffff;

export class CommandBlockNbtError extends Error {}

export interface ICommandHolder {
  /** "block" for a block entity in block_position_data, "entity" for an entity (a command block minecart). */
  kind: "block" | "entity";
  /** The block entity's id ("CommandBlock") or the entity's identifier ("minecraft:command_block_minecart"). */
  id?: string;
  /** The command, decoded as UTF-8. Undefined when it isn't valid UTF-8. */
  command?: string;
  /** The saved command version. Undefined when there's no int Version tag. */
  version?: number;
  /** Why it can't be read safely, such as a second Command tag. */
  unreadable?: string;
  customName?: string;
  /** For a block: its index in block_position_data, which gives its position in the structure. */
  blockIndex?: number;
  /** Slash-separated compound names from the root, for reports. */
  path: string;
  /** Bytes of the Command tag's payload (length prefix and text). */
  commandSpan?: [number, number];
  /** Offset of the Version tag's 4-byte payload. */
  versionOffset?: number;
}

export interface IStructureCommands {
  /** The structure's size in blocks, when the root has a three-int size list. */
  size?: [number, number, number];
  holders: ICommandHolder[];
}

export interface ICommandHolderEdit {
  holder: ICommandHolder;
  command: string;
  version: number;
}

// ignoreBOM keeps a leading byte order mark as text, so a rewritten command keeps it and a tag named with one
// doesn't match "Command".
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LOOSE_UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();
/** A tag name "Command": length 7, then the name. Any tag type, so a Command that isn't a string is reported too. */
const COMMAND_TAG = [7, 0, 67, 111, 109, 109, 97, 110, 100];

/** Quick filter: true when the bytes contain a tag named "Command". */
export function mayContainCommands(data: Uint8Array): boolean {
  outer: for (let i = 0; i + COMMAND_TAG.length <= data.length; i++) {
    for (let j = 0; j < COMMAND_TAG.length; j++) {
      if (data[i + j] !== COMMAND_TAG[j]) continue outer;
    }
    return true;
  }
  return false;
}

/** The kind of holder a compound at this path is: a block entity, an entity, or neither. */
function holderKind(path: string[]): { kind: "block" | "entity"; blockIndex?: number } | undefined {
  if (
    path.length === 6 &&
    path[0] === "structure" &&
    path[1] === "palette" &&
    path[3] === "block_position_data" &&
    path[5] === "block_entity_data" &&
    /^\d+$/.test(path[4])
  ) {
    return { kind: "block", blockIndex: parseInt(path[4], 10) };
  }
  if (path.length === 3 && path[0] === "structure" && path[1] === "entities") return { kind: "entity" };
  return undefined;
}

class Scanner {
  readonly holders: ICommandHolder[] = [];
  size?: [number, number, number];
  private view: DataView;

  constructor(private data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  private need(i: number, count: number) {
    if (count < 0 || i + count > this.data.length) {
      throw new CommandBlockNbtError(`The NBT ends unexpectedly at byte ${i}.`);
    }
  }

  private int(i: number) {
    this.need(i, 4);
    return this.view.getInt32(i, true);
  }

  /** A string's bytes: [start of text, end of text]. */
  private stringAt(i: number): [number, number] {
    this.need(i, 2);
    const length = this.view.getUint16(i, true);
    this.need(i + 2, length);
    return [i + 2, i + 2 + length];
  }

  private text(span: [number, number], strict: boolean): string | undefined {
    const bytes = this.data.subarray(span[0], span[1]);
    try {
      return (strict ? STRICT_UTF8 : LOOSE_UTF8).decode(bytes);
    } catch {
      return undefined;
    }
  }

  scan() {
    this.need(0, 1);
    if (this.data[0] !== TAG_COMPOUND) throw new CommandBlockNbtError("The file doesn't start with a compound tag.");
    const name = this.stringAt(1);
    const end = this.compound(name[1], [], 0);
    if (end !== this.data.length) {
      throw new CommandBlockNbtError(`There are ${this.data.length - end} bytes after the structure's NBT.`);
    }
  }

  private payload(type: number, i: number, path: string[], depth: number): number {
    switch (type) {
      case TAG_BYTE:
        this.need(i, 1);
        return i + 1;
      case TAG_SHORT:
        this.need(i, 2);
        return i + 2;
      case TAG_INT:
      case TAG_FLOAT:
        this.need(i, 4);
        return i + 4;
      case TAG_LONG:
      case TAG_DOUBLE:
        this.need(i, 8);
        return i + 8;
      case TAG_BYTE_ARRAY:
        return this.array(i, 1);
      case TAG_INT_ARRAY:
        return this.array(i, 4);
      case TAG_LONG_ARRAY:
        return this.array(i, 8);
      case TAG_STRING:
        return this.stringAt(i)[1];
      case TAG_LIST: {
        if (depth > MAX_DEPTH) throw new CommandBlockNbtError("The NBT is nested too deeply.");
        this.need(i, 5);
        const childType = this.data[i];
        const count = this.int(i + 1);
        if (count < 0) throw new CommandBlockNbtError(`A list at byte ${i} has a negative length.`);
        let next = i + 5;
        for (let n = 0; n < count; n++) {
          next = this.payload(childType, next, [...path, String(n)], depth + 1);
        }
        return next;
      }
      case TAG_COMPOUND:
        return this.compound(i, path, depth + 1);
      default:
        throw new CommandBlockNbtError(`Unknown NBT tag type ${type} at byte ${i}.`);
    }
  }

  private array(i: number, elementSize: number) {
    const count = this.int(i);
    this.need(i + 4, count * elementSize);
    return i + 4 + count * elementSize;
  }

  private compound(i: number, path: string[], depth: number): number {
    if (depth > MAX_DEPTH) throw new CommandBlockNbtError("The NBT is nested too deeply.");
    const holder: Partial<ICommandHolder> & { commands: number; versions: number } = { commands: 0, versions: 0 };

    for (;;) {
      this.need(i, 1);
      const type = this.data[i++];
      if (type === TAG_END) break;
      const nameSpan = this.stringAt(i);
      const name = this.text(nameSpan, false)!;
      const start = nameSpan[1];
      const end = this.payload(type, start, [...path, name], depth);

      if (name === "Command") {
        holder.commands++;
        if (type === TAG_STRING) {
          const span = this.stringAt(start);
          holder.commandSpan = [start, end];
          holder.command = this.text(span, true);
          if (holder.command === undefined) holder.unreadable = "Its command isn't valid UTF-8.";
        } else {
          holder.unreadable = "Its Command tag isn't a string.";
        }
      } else if (name === "Version") {
        holder.versions++;
        if (type === TAG_INT) {
          holder.versionOffset = start;
          holder.version = this.int(start);
        } else {
          holder.unreadable = "Its Version tag isn't a number Minecraft reads.";
        }
      } else if ((name === "id" || name === "identifier") && type === TAG_STRING) {
        holder.id = this.text(this.stringAt(start), false);
      } else if (name === "CustomName" && type === TAG_STRING) {
        holder.customName = this.text(this.stringAt(start), false) || undefined;
      } else if (path.length === 0 && name === "size" && type === TAG_LIST) {
        this.readSize(start);
      }
      i = end;
    }

    const where = holderKind(path);
    if (holder.commands && where) {
      if (holder.commands > 1 || holder.versions > 1)
        holder.unreadable = "It has more than one Command or Version tag.";
      this.holders.push({
        kind: where.kind,
        blockIndex: where.blockIndex,
        id: holder.id,
        command: holder.command,
        version: holder.version,
        unreadable: holder.unreadable,
        customName: holder.customName,
        path: path.join("/"),
        commandSpan: holder.commandSpan,
        versionOffset: holder.versionOffset,
      });
    }
    return i;
  }

  private readSize(i: number) {
    if (this.data[i] !== TAG_INT || this.int(i + 1) !== 3) return;
    this.size = [this.int(i + 5), this.int(i + 9), this.int(i + 13)];
  }
}

/** The command blocks, and entities with commands, in a .mcstructure file's bytes. */
export function findStructureCommands(data: Uint8Array): IStructureCommands {
  const scanner = new Scanner(data);
  scanner.scan();
  return { size: scanner.size, holders: scanner.holders };
}

/** A block's position in the structure, from its block_position_data index and the structure's size. */
export function blockPosition(index: number, size: [number, number, number]): [number, number, number] {
  const [, sizeY, sizeZ] = size;
  return [Math.floor(index / (sizeY * sizeZ)), Math.floor(index / sizeZ) % sizeY, index % sizeZ];
}

/** Whether a string fits in an NBT string tag (at most MAX_STRING_BYTES of UTF-8). */
export function fitsInNbtString(value: string): boolean {
  return encoder.encode(value).length <= MAX_STRING_BYTES;
}

function encodeString(value: string): Uint8Array {
  const bytes = encoder.encode(value);
  if (bytes.length > MAX_STRING_BYTES) throw new CommandBlockNbtError("The command is too long to store in NBT.");
  const out = new Uint8Array(bytes.length + 2);
  out[0] = bytes.length & 0xff;
  out[1] = bytes.length >> 8;
  out.set(bytes, 2);
  return out;
}

/** The bytes with each edited holder's Command and Version replaced. The input isn't changed. */
export function patchCommandHolders(data: Uint8Array, edits: ICommandHolderEdit[]): Uint8Array {
  const replacements: { start: number; end: number; bytes: Uint8Array }[] = [];
  for (const { holder, command, version } of edits) {
    if (!holder.commandSpan || holder.versionOffset === undefined || holder.unreadable) {
      throw new CommandBlockNbtError(`${holder.path} can't be edited.`);
    }
    replacements.push({ start: holder.commandSpan[0], end: holder.commandSpan[1], bytes: encodeString(command) });
    const versionBytes = new Uint8Array(4);
    new DataView(versionBytes.buffer).setInt32(0, version, true);
    replacements.push({ start: holder.versionOffset, end: holder.versionOffset + 4, bytes: versionBytes });
  }

  replacements.sort((a, b) => a.start - b.start);
  for (let n = 1; n < replacements.length; n++) {
    if (replacements[n].start < replacements[n - 1].end) throw new CommandBlockNbtError("Command block edits overlap.");
  }

  const size = replacements.reduce((total, r) => total + r.bytes.length - (r.end - r.start), data.length);
  const out = new Uint8Array(size);
  let read = 0;
  let write = 0;
  for (const r of replacements) {
    out.set(data.subarray(read, r.start), write);
    write += r.start - read;
    out.set(r.bytes, write);
    write += r.bytes.length;
    read = r.end;
  }
  out.set(data.subarray(read), write);
  return out;
}
