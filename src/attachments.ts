/**
 * The attachments of a message, read when the model asks for one (docs/protocol.md, section 3.7).
 *
 * The content comes from the service and was chosen by an outside person, and the name of the file
 * is theirs too. So:
 *
 * - the content must have exactly the size, the SHA-256 (when declared) and the type the message
 *   declared, judged by the bytes: nothing is written otherwise;
 * - the file is written only in a private folder of this process (0700), under a name built here
 *   from a counter, the id with every unusual character replaced, and the extension of the
 *   declared type: never from the name of the attachment;
 * - it is created with O_CREAT | O_EXCL | O_NOFOLLOW and mode 0600, so a link or a file planted at
 *   that path is never followed or overwritten, and the folder is checked again before each write;
 * - the folder is removed when the conversation closes, when the session ends or switches, when the
 *   process exits, and on the next start when its process is gone or it is older than a day.
 *
 * Nothing here writes a log, and no reason holds a path chosen by the service or a part of a file.
 */
import { createHash } from "node:crypto";
import { type BigIntStats, constants, rmSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATTACHMENT_EXTENSIONS,
  type AttachmentMediaType,
  imageMediaType,
  type MessageAttachment,
} from "./protocol.js";

/** The folder that holds the private folder of each process, under the temporary folder. */
export const ATTACHMENTS_FOLDER_NAME = "omp-channel-attachments";
/** A folder left by another process is removed at start after this long, even if it still runs. */
export const ATTACHMENTS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The private folder of a process: `<pid>-<6 random characters>`, as mkdtemp makes it. */
const PROCESS_FOLDER = /^(\d{1,10})-[A-Za-z0-9]{6}$/;

/** No access for the group and the others. */
const PRIVATE_BITS = 0o077;

// The flags that a platform does not have are undefined, which counts as 0.
const CREATE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

export const FOLDER_UNSAFE = "the private folder of the attachments is not safe";
export const FILE_EXISTS = "a file is already at the place of this attachment";
export const NOT_WRITTEN = "the attachment could not be written";

/** An attachment written to the private folder. */
export interface SavedAttachment {
  readonly attachment: MessageAttachment;
  readonly path: string;
  /** The content, when it was just written; a file found again is read from `path` when needed. */
  readonly content?: Uint8Array;
}

export interface AttachmentStoreOptions {
  /** The folder that holds the folders of the processes. Default: ATTACHMENTS_FOLDER_NAME in tmpdir. */
  readonly root?: string;
  /** The clock of the start-up clean-up (tests replace it). */
  readonly now?: () => number;
  /** Whether a process still runs (tests replace it). */
  readonly isAlive?: (pid: number) => boolean;
  /** Lets a test change the folder right before a file is created. */
  readonly beforeCreate?: (path: string) => void | Promise<void>;
}

/**
 * Why `bytes` are not the content an attachment declared, or undefined when they are: the exact
 * size, the SHA-256 when declared, and the type by the first bytes (PNG, JPEG, WebP, PDF) or by a
 * strict UTF-8 reading without NUL characters (text, CSV; JSON must also parse).
 */
export function contentProblem(
  bytes: Uint8Array,
  attachment: MessageAttachment,
): string | undefined {
  if (bytes.byteLength > attachment.bytes) {
    return "the content is larger than its message declared";
  }
  if (bytes.byteLength < attachment.bytes) {
    return "the content is smaller than its message declared";
  }
  if (
    attachment.sha256 !== undefined &&
    createHash("sha256").update(bytes).digest("hex") !== attachment.sha256
  ) {
    return "the content does not match the SHA-256 its message declared";
  }
  return typeOf(bytes, attachment.mediaType)
    ? undefined
    : `the content is not ${attachment.mediaType}`;
}

function typeOf(bytes: Uint8Array, mediaType: AttachmentMediaType): boolean {
  const image = imageMediaType(bytes);
  const pdf = startsWith(bytes, "%PDF-");
  switch (mediaType) {
    case "image/png":
    case "image/jpeg":
    case "image/webp":
      return image === mediaType;
    case "application/pdf":
      return pdf;
    default: {
      if (image !== undefined || pdf) {
        return false;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return false;
      }
      if (text.includes("\u0000")) {
        return false;
      }
      if (mediaType !== "application/json") {
        return true;
      }
      try {
        JSON.parse(text);
        return true;
      } catch {
        return false;
      }
    }
  }
}

function startsWith(bytes: Uint8Array, prefix: string): boolean {
  return [...prefix].every((char, index) => bytes[index] === char.charCodeAt(0));
}

/** The name of the local file: a counter, the id made safe, the extension of the declared type. */
export function localFileName(sequence: number, attachment: MessageAttachment): string {
  const id = attachment.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return `${sequence}-${id}.${ATTACHMENT_EXTENSIONS[attachment.mediaType]}`;
}

interface Folder {
  readonly path: string;
  readonly identity: string;
}

/** The private folder of this process and the files written in it. */
export class AttachmentStore {
  readonly #root: string;
  readonly #options: AttachmentStoreOptions;
  #folder: Promise<Folder> | undefined;
  #sequence = 0;
  readonly #saved = new Map<string, { path: string; identity: string; size: number }>();
  readonly #onExit = (): void => this.clearSync();
  /** The folder made, known without waiting, for the clean-up at exit. */
  #knownPath: string | undefined;

  constructor(options: AttachmentStoreOptions = {}) {
    this.#options = options;
    this.#root = options.root ?? join(tmpdir(), ATTACHMENTS_FOLDER_NAME);
  }

  /** The private folder, once it exists. */
  async folder(): Promise<string | undefined> {
    return this.#folder === undefined
      ? undefined
      : (await this.#folder.catch(() => undefined))?.path;
  }

  /**
   * Removes the folders that processes left behind: those of a process that no longer runs, and
   * those older than ATTACHMENTS_MAX_AGE_MS. Only names this store makes are touched, never by
   * following a link. Errors are ignored: this is housekeeping.
   */
  async sweep(): Promise<void> {
    const now = this.#options.now?.() ?? Date.now();
    const isAlive = this.#options.isAlive ?? processIsAlive;
    let names: string[];
    try {
      if (!(await this.#rootIsPrivate())) {
        return;
      }
      names = await readdir(this.#root);
    } catch {
      return;
    }
    const own = (await this.folder()) ?? "";
    for (const name of names) {
      const match = PROCESS_FOLDER.exec(name);
      const path = join(this.#root, name);
      if (match === null || path === own) {
        continue;
      }
      const facts = await lstat(path).catch(() => undefined);
      if (facts === undefined) {
        continue;
      }
      const pid = Number(match[1]);
      const stale = now - facts.mtimeMs > ATTACHMENTS_MAX_AGE_MS;
      if (pid === process.pid || (!stale && isAlive(pid))) {
        continue;
      }
      // rm never follows a link: a link is removed, not what it points to.
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * The file of an attachment already written, when it is still the one written. A file that was
   * removed or replaced is forgotten, and the attachment is read again.
   */
  async saved(attachment: MessageAttachment): Promise<SavedAttachment | undefined> {
    const known = this.#saved.get(attachment.id);
    if (known === undefined) {
      return undefined;
    }
    const facts = await lstat(known.path, { bigint: true }).catch(() => undefined);
    if (
      facts === undefined ||
      !facts.isFile() ||
      identity(facts) !== known.identity ||
      facts.size !== BigInt(known.size)
    ) {
      this.#saved.delete(attachment.id);
      return undefined;
    }
    return { attachment, path: known.path };
  }

  /** Writes checked content to a new file of the private folder. */
  async save(
    attachment: MessageAttachment,
    bytes: Uint8Array,
  ): Promise<SavedAttachment | { reason: string }> {
    const folder = await this.#privateFolder();
    if (folder === undefined) {
      return { reason: FOLDER_UNSAFE };
    }
    this.#sequence += 1;
    const path = join(folder.path, localFileName(this.#sequence, attachment));
    await this.#options.beforeCreate?.(path);
    // Checked again right before the file is made: the folder may have been swapped.
    if (!(await isFolder(folder))) {
      return { reason: FOLDER_UNSAFE };
    }
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(path, CREATE_FLAGS, 0o600);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return { reason: code === "EEXIST" || code === "ELOOP" ? FILE_EXISTS : NOT_WRITTEN };
    }
    try {
      await handle.writeFile(bytes);
      const facts = await handle.stat({ bigint: true });
      if (!facts.isFile() || facts.nlink !== 1n || facts.size !== BigInt(bytes.byteLength)) {
        throw new Error("unexpected file");
      }
      await handle.close();
      this.#saved.set(attachment.id, { path, identity: identity(facts), size: bytes.byteLength });
      return { attachment, path, content: bytes };
    } catch {
      await handle.close().catch(() => undefined);
      await unlink(path).catch(() => undefined);
      return { reason: NOT_WRITTEN };
    }
  }

  /** Removes the private folder and everything in it. The next save makes a new one. */
  async clear(): Promise<void> {
    const pending = this.#folder;
    this.#folder = undefined;
    this.#saved.clear();
    this.#knownPath = undefined;
    process.removeListener("exit", this.#onExit);
    const folder = await pending?.catch(() => undefined);
    if (folder !== undefined) {
      await rm(folder.path, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** The same, at the exit of the process, when nothing can be awaited. */
  clearSync(): void {
    this.#folder = undefined;
    this.#saved.clear();
    process.removeListener("exit", this.#onExit);
    const path = this.#knownPath;
    if (path !== undefined) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // Nothing more can be done at exit; the next start removes it.
      }
    }
    this.#knownPath = undefined;
  }

  async #privateFolder(): Promise<Folder | undefined> {
    if (this.#folder === undefined) {
      const making = this.#make();
      this.#folder = making;
      making.catch(() => {
        if (this.#folder === making) {
          this.#folder = undefined;
        }
      });
    }
    const folder = await this.#folder.catch(() => undefined);
    return folder !== undefined && (await isFolder(folder)) ? folder : undefined;
  }

  async #make(): Promise<Folder> {
    await mkdir(this.#root, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as { code?: unknown }).code !== "EEXIST") {
        throw error;
      }
    });
    if (!(await this.#rootIsPrivate())) {
      throw new Error(FOLDER_UNSAFE);
    }
    const made = await mkdtemp(join(this.#root, `${process.pid}-`));
    // The real path: the temporary folder itself can be reached through a link (macOS /var).
    const path = await realpath(made);
    const facts = await lstat(path, { bigint: true });
    const folder = { path, identity: identity(facts) };
    if (!(await isFolder(folder))) {
      throw new Error(FOLDER_UNSAFE);
    }
    this.#knownPath = path;
    process.once("exit", this.#onExit);
    return folder;
  }

  /** The root is a directory of this user, not a link, and private. */
  async #rootIsPrivate(): Promise<boolean> {
    const facts = await lstat(this.#root, { bigint: true });
    return facts.isDirectory() && !facts.isSymbolicLink() && isPrivate(facts);
  }
}

/** The folder is still the directory made for this process: same identity, private, no link. */
async function isFolder(folder: Folder): Promise<boolean> {
  try {
    const facts = await lstat(folder.path, { bigint: true });
    return (
      facts.isDirectory() &&
      identity(facts) === folder.identity &&
      isPrivate(facts) &&
      (await realpath(folder.path)) === folder.path
    );
  } catch {
    return false;
  }
}

/** Owned by this user and closed to the others. Windows has neither: its temporary folder is. */
function isPrivate(facts: BigIntStats): boolean {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    return true;
  }
  return facts.uid === BigInt(process.getuid()) && (facts.mode & BigInt(PRIVATE_BITS)) === 0n;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as { code?: unknown }).code === "EPERM";
  }
}

function identity(facts: BigIntStats): string {
  return `${facts.dev}:${facts.ino}`;
}
