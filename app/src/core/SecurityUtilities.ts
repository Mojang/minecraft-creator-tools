// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Security utilities for input validation and sanitization
 */
export default class SecurityUtilities {
  // Lower-level unzip safety ceiling: 2 GiB. This is the absolute total decompressed
  // size we are willing to inflate. It is intentionally well above the Marketplace
  // content limit so MCT can fully inspect a package (including non-content files) and
  // return a specific, structured content-size error rather than aborting mid-decompress.
  public static readonly MAX_DECOMPRESSED_SIZE = 2 * 1024 * 1024 * 1024;

  // Maximum compressed upload size. Keep this aligned with the unzip safety ceiling so
  // large-but-inspectable packages can return specific decompressed-size errors.
  public static readonly MAX_UPLOAD_SIZE = SecurityUtilities.MAX_DECOMPRESSED_SIZE;

  // Maximum number of files in a ZIP
  public static readonly MAX_ZIP_FILES = 50000;

  // Marketplace content limit: 500 MiB. This applies ONLY to files under the top-level
  // "Content/" folder. Non-content files (e.g. build artifacts, docs) do not count toward
  // this limit, so they cannot push an otherwise-valid package over the content ceiling.
  public static readonly MAX_CONTENT_DECOMPRESSED_SIZE = 500 * 1024 * 1024;

  // Top-level folder whose decompressed size is governed by MAX_CONTENT_DECOMPRESSED_SIZE.
  public static readonly CONTENT_PATH_PREFIX = "Content/";

  // Rate limiting: max attempts per IP
  private static readonly authAttempts: Map<string, { count: number; resetTime: number }> = new Map();
  private static readonly MAX_AUTH_ATTEMPTS = 5;
  private static readonly AUTH_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

  /**
   * Validates that a path doesn't contain directory traversal sequences
   */
  public static validatePath(path: string): boolean {
    if (!path) {
      return false;
    }

    // Normalize the path
    const normalized = path.replace(/\\/g, "/");

    // Check for directory traversal patterns
    if (
      normalized.includes("../") ||
      normalized.includes("/..") ||
      normalized.startsWith("..") ||
      normalized.includes("/../") ||
      normalized.match(/[/\\]\.\./) ||
      normalized.includes("\0") // null byte
    ) {
      return false;
    }

    // Check for absolute paths
    if (
      normalized.startsWith("/") ||
      normalized.match(/^[a-zA-Z]:/) // Windows drive letter
    ) {
      return false;
    }

    return true;
  }

  /**
   * Whether `name` can be used as one file or folder name, unchanged, on every platform Creator Tools writes to.
   * Unlike validatePath, it checks a single name, so it refuses what validatePath lets through in one: "." and "..",
   * any "/" or "\\", and names that Windows changes when it opens them. Windows drops a trailing dot or space
   * (so ".. " can be read as ".."), reads a ":" as a drive or a stream of another file, and opens a reserved
   * device name (CON, NUL, COM1, ...) as that device, even with an extension. It also refuses the other characters
   * Windows doesn't allow in names (< > " | ? *) and control characters (C0, DEL, and C1, which terminals act on),
   * and names longer than MAX_SEGMENT_BYTES in UTF-8 (Linux and macOS limit names by bytes, not characters).
   */
  public static isSafePathSegment(name: string): boolean {
    if (typeof name !== "string" || name.length === 0 || name === "." || name === "..") {
      return false;
    }

    if (SecurityUtilities.getUtf8Length(name) > SecurityUtilities.MAX_SEGMENT_BYTES) {
      return false;
    }

    if (/[\x00-\x1f\x7f-\x9f/\\:<>"|?*]/.test(name) || /[. ]$/.test(name)) {
      return false;
    }

    // Windows reserves these names with any extension ("nul.txt"), and ignores spaces before the dot ("con .x").
    const baseName = name.split(".")[0].replace(/ +$/, "");

    return !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i.test(baseName);
  }

  /**
   * Makes `name` (a display name, such as a world's) into a name isSafePathSegment accepts: characters it refuses
   * become "_", and trailing dots and spaces are removed. Returns `fallback` when the result still isn't safe,
   * such as for "..", an empty name, or a reserved device name.
   */
  public static toSafePathSegment(name: string, fallback: string): string {
    const result = SecurityUtilities.truncateToUtf8Length(
      (name ?? "").replace(/[\x00-\x1f\x7f-\x9f/\\:<>"|?*]/g, "_"),
      SecurityUtilities.MAX_SEGMENT_BYTES
    ).replace(/[. ]+$/, "");

    return SecurityUtilities.isSafePathSegment(result) ? result : fallback;
  }

  /**
   * Like toSafePathSegment, but a name that has to change also gets a short hash of itself, so two names that would
   * otherwise make the same folder name (such as "A: B" and "A_ B") don't share a folder. A safe name is unchanged.
   */
  public static toDistinctSafePathSegment(name: string, fallback: string): string {
    if (SecurityUtilities.isSafePathSegment(name)) {
      return name;
    }

    // FNV-1a: short, and the same everywhere Creator Tools runs.
    let hash = 0x811c9dc5;

    for (let index = 0; index < name.length; index++) {
      hash = Math.imul(hash ^ name.charCodeAt(index), 0x01000193);
    }

    const suffix = "_" + (hash >>> 0).toString(16).padStart(8, "0");

    const base = SecurityUtilities.toSafePathSegment(name, fallback);

    return SecurityUtilities.truncateToUtf8Length(base, SecurityUtilities.MAX_SEGMENT_BYTES - suffix.length) + suffix;
  }

  /** The longest file or folder name, in UTF-8 bytes, that Windows, macOS, and Linux all accept. */
  public static readonly MAX_SEGMENT_BYTES = 255;

  /** How many bytes `text` takes in UTF-8. */
  private static getUtf8Length(text: string): number {
    let bytes = 0;

    for (const character of text) {
      const code = character.codePointAt(0) ?? 0;
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }

    return bytes;
  }

  /** The longest start of `text` that fits in `maxBytes` of UTF-8, cut between characters. */
  private static truncateToUtf8Length(text: string, maxBytes: number): string {
    let bytes = 0;
    let result = "";

    for (const character of text) {
      bytes += SecurityUtilities.getUtf8Length(character);

      if (bytes > maxBytes) {
        break;
      }

      result += character;
    }

    return result;
  }

  /**
   * Validates that a path doesn't contain directory traversal sequences.
   * Unlike validatePath, this allows leading slashes for storage-relative paths.
   */
  public static validatePathTraversal(path: string): boolean {
    if (!path) {
      return false;
    }

    // Normalize the path
    const normalized = path.replace(/\\/g, "/");

    // Check for directory traversal patterns
    if (
      normalized.includes("../") ||
      normalized.includes("/..") ||
      normalized.startsWith("..") ||
      normalized.includes("/../") ||
      normalized.match(/[/\\]\.\./) ||
      normalized.includes("\0") // null byte
    ) {
      return false;
    }

    return true;
  }

  /**
   * Sanitizes a storage path by removing dangerous characters while preserving leading slash.
   * For use with internal storage system that expects paths like "/images/file.png".
   */
  public static sanitizeStoragePath(path: string): string {
    if (!path) {
      return "";
    }

    // Remove null bytes
    path = path.replace(/\0/g, "");

    // Normalize slashes
    path = path.replace(/\\/g, "/");

    // Remove drive letters
    path = path.replace(/^[a-zA-Z]:/, "");

    // Split into segments and validate each (filter out . and ..)
    const hasLeadingSlash = path.startsWith("/");
    const segments = path.split("/").filter((segment) => {
      return segment && segment !== "." && segment !== "..";
    });

    return (hasLeadingSlash ? "/" : "") + segments.join("/");
  }

  /**
   * Sanitizes a path by removing dangerous characters and sequences
   */
  public static sanitizePath(path: string): string {
    if (!path) {
      return "";
    }

    // Remove null bytes
    path = path.replace(/\0/g, "");

    // Normalize slashes
    path = path.replace(/\\/g, "/");

    // Remove leading slashes and drive letters
    path = path.replace(/^[a-zA-Z]:/, "");
    path = path.replace(/^\/+/, "");

    // Split into segments and validate each
    const segments = path.split("/").filter((segment) => {
      return segment && segment !== "." && segment !== "..";
    });

    return segments.join("/");
  }

  /**
   * Validates that a file size is within acceptable limits
   */
  public static validateFileSize(size: number, maxSize: number = SecurityUtilities.MAX_UPLOAD_SIZE): boolean {
    return size > 0 && size <= maxSize;
  }

  /**
   * Returns whether a zip-relative path lives under the top-level "Content/" folder.
   * Marketplace content (the thing governed by the 500 MiB limit) lives here; everything
   * else (build artifacts, docs, etc.) is excluded from the content-size budget.
   */
  public static isContentPath(path: string): boolean {
    if (!path) {
      return false;
    }

    // Normalize separators and strip a leading slash so "/Content/..." and "Content/..." match.
    let normalized = path.replace(/\\/g, "/");

    if (normalized.startsWith("/")) {
      normalized = normalized.substring(1);
    }

    // Marketplace ingestion routes "content/" case-insensitively, so "content/..." counts too.
    return normalized.toLowerCase().startsWith(SecurityUtilities.CONTENT_PATH_PREFIX.toLowerCase());
  }

  /**
   * Evaluates decompressed-size limits for a set of zip entries.
   *
   * Two distinct ceilings are enforced:
   *  - maxContentSize: applies only to entries under "Content/" (the Marketplace content limit).
   *  - maxTotalSize: the lower-level unzip safety ceiling across ALL entries.
   *
   * The total/safety ceiling is evaluated first: if the package as a whole is too large to
   * safely inflate we report "total" and don't bother distinguishing content. Otherwise, if
   * the Content/ subtree is over budget we report "content". Limits are parameters (defaulting
   * to the production constants) so tests can exercise the logic with small synthetic values.
   */
  public static checkDecompressedSizeLimits(
    entries: { path: string; uncompressedSize: number }[],
    maxContentSize: number = SecurityUtilities.MAX_CONTENT_DECOMPRESSED_SIZE,
    maxTotalSize: number = SecurityUtilities.MAX_DECOMPRESSED_SIZE
  ): { totalSize: number; contentSize: number; violation?: "content" | "total" } {
    let totalSize = 0;
    let contentSize = 0;

    for (const entry of entries) {
      if (!entry || typeof entry.uncompressedSize !== "number" || entry.uncompressedSize <= 0) {
        continue;
      }

      totalSize += entry.uncompressedSize;

      if (SecurityUtilities.isContentPath(entry.path)) {
        contentSize += entry.uncompressedSize;
      }
    }

    let violation: "content" | "total" | undefined = undefined;

    if (totalSize > maxTotalSize) {
      violation = "total";
    } else if (contentSize > maxContentSize) {
      violation = "content";
    }

    return { totalSize, contentSize, violation };
  }

  /**
   * Validates Minecraft command input to prevent injection
   */
  public static sanitizeCommand(command: string): string {
    if (!command) {
      return "";
    }

    // Remove control characters (including newlines, carriage returns, etc.)
    command = command.replace(/[\x00-\x1F\x7F]/g, "");

    // Trim whitespace
    command = command.trim();

    // Remove leading slash if present (will be added by server)
    if (command.startsWith("/")) {
      command = command.substring(1);
    }

    return command;
  }

  /**
   * Validates that a command is safe to execute
   */
  public static isCommandSafe(command: string): boolean {
    if (!command) {
      return false;
    }

    // Check for command separators or multiple commands
    if (command.includes("\n") || command.includes("\r") || command.includes(";")) {
      return false;
    }

    // Check for excessive length
    if (command.length > 1000) {
      return false;
    }

    return true;
  }

  /**
   * Rate limiting for authentication attempts
   */
  public static checkAuthRateLimit(identifier: string): boolean {
    const now = Date.now();
    const attempt = SecurityUtilities.authAttempts.get(identifier);

    if (!attempt) {
      SecurityUtilities.authAttempts.set(identifier, { count: 1, resetTime: now + SecurityUtilities.AUTH_WINDOW_MS });
      return true;
    }

    // Reset if window has passed
    if (now > attempt.resetTime) {
      SecurityUtilities.authAttempts.set(identifier, { count: 1, resetTime: now + SecurityUtilities.AUTH_WINDOW_MS });
      return true;
    }

    // Check if under limit
    if (attempt.count < SecurityUtilities.MAX_AUTH_ATTEMPTS) {
      attempt.count++;
      return true;
    }

    return false;
  }

  /**
   * Reset rate limit for an identifier (on successful auth)
   */
  public static resetAuthRateLimit(identifier: string): void {
    SecurityUtilities.authAttempts.delete(identifier);
  }

  /**
   * Validates JSON object doesn't contain prototype pollution
   */
  public static sanitizeJsonObject(obj: any): any {
    if (obj === null || typeof obj !== "object") {
      return obj;
    }

    // Remove dangerous properties
    const dangerous = ["__proto__", "constructor", "prototype"];
    for (const key of dangerous) {
      if (key in obj) {
        delete obj[key];
      }
    }

    // Recursively sanitize nested objects
    for (const key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        obj[key] = SecurityUtilities.sanitizeJsonObject(obj[key]);
      }
    }

    return obj;
  }

  /**
   * Validates that a string contains only safe characters for player names
   */
  public static sanitizePlayerName(name: string): string {
    if (!name) {
      return "";
    }

    // Only allow alphanumeric, spaces, underscores, and hyphens
    return name.replace(/[^a-zA-Z0-9 _-]/g, "");
  }
}

/**
 * Result of Authenticode signature verification
 */
export interface ISignatureVerificationResult {
  /** Whether the signature is valid */
  isValid: boolean;
  /** Status string from signature verification */
  status: string;
  /** Subject (signer) of the certificate, if available */
  signer?: string;
  /** Error message if verification failed */
  error?: string;
  /** Whether the signer is Microsoft/Mojang */
  isMicrosoftSigned?: boolean;
}
