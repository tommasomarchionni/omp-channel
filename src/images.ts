/**
 * Reads the files that go with a reply as images. The paths come from the model, which an outside
 * person can try to steer, so a file is sent only when all of this holds:
 *
 * - its real path is inside the working folder of the session or a temporary folder;
 * - what was opened is that same file: no link, swapped in after the check, leads elsewhere;
 * - it is a regular file with one name, small enough, and its content is PNG, JPEG or WebP.
 *
 * Nothing here writes a log, and no reason holds a path or a part of a file.
 */
import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, lstat, open, readlink, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import {
  IMAGE_MAX_BYTES,
  imageMediaType,
  parseImageInput,
  REPLY_MAX_IMAGES,
  type ReplyImage,
} from "./protocol.js";

export interface LoadImagesOptions {
  /** False: images are turned off, and no file is looked at. */
  readonly enabled: boolean;
  /** The working folder of the session. Relative paths start from it. */
  readonly workingFolder: string | undefined;
  /** Defaults to the temporary folders of the system. */
  readonly temporaryFolders?: readonly string[] | undefined;
  /** Defaults to the home folder of the person who runs the agent. */
  readonly homeFolders?: readonly string[] | undefined;
  /** Lets a test change the files between two steps. */
  readonly hooks?: {
    readonly beforeOpen?: () => void;
    readonly afterOpen?: () => void;
    /** Between the two looks at the path that the verification takes. */
    readonly betweenChecks?: () => void;
    readonly beforeRead?: () => void;
  };
}

/** An image that is not sent: its 0-based place in the tool call (absent: the whole list). */
export interface RefusedImage {
  readonly position?: number;
  readonly reason: string;
}

export interface LoadedImages {
  readonly images: readonly ReplyImage[];
  /** For each image in `images`, its place in the tool call. */
  readonly positions: readonly number[];
  readonly refused: readonly RefusedImage[];
}

export const NO_IMAGES: LoadedImages = { images: [], positions: [], refused: [] };

const OFF = "images are turned off in the configuration";
const TOO_MANY = `at most ${REPLY_MAX_IMAGES} images go with one reply`;
const MISSING = "there is no file at that path";
const OUTSIDE = "the file is not in the working folder or a temporary folder";
const NO_WORKING_FOLDER =
  " (this working folder does not count: it must be a folder other than a file system root, the home folder and the folders above it)";
const NOT_REGULAR = "it is not a regular file";
const LINKED = "the file has more than one hard link";
const TOO_LARGE = `the file is larger than ${IMAGE_MAX_BYTES / (1024 * 1024)} MiB`;
const NOT_AN_IMAGE = "the file is not a PNG, JPEG or WebP image";
const CHANGED = "the file changed while it was read";
const UNREADABLE = "the file cannot be read";

/** macOS: refuses a symbolic link anywhere in the path. Node has no name for it. */
const O_NOFOLLOW_ANY = 0x20000000;

// Without O_NONBLOCK a FIFO put at the path would hold the open until a writer came. The flags
// that a platform does not have are undefined, which counts as 0.
const OPEN_FLAGS =
  constants.O_RDONLY |
  constants.O_NONBLOCK |
  (process.platform === "darwin" ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW);

/** Reads each image of a reply. A refused one never stops the others, and nothing is thrown. */
export async function loadReplyImages(
  raw: unknown,
  options: LoadImagesOptions,
): Promise<LoadedImages> {
  if (raw === undefined || raw === null) {
    return NO_IMAGES;
  }
  if (!Array.isArray(raw)) {
    return { ...NO_IMAGES, refused: [{ reason: options.enabled ? "images must be a list" : OFF }] };
  }
  if (raw.length === 0) {
    return NO_IMAGES;
  }
  if (!options.enabled) {
    return { ...NO_IMAGES, refused: raw.map((_, position) => ({ position, reason: OFF })) };
  }
  const folders = await allowedFolders(options);
  const images: ReplyImage[] = [];
  const positions: number[] = [];
  const refused: RefusedImage[] = [];
  // One after the other: at most one file is held open.
  for (const [position, item] of raw.entries()) {
    const read =
      position < REPLY_MAX_IMAGES ? await readImage(item, folders, options) : { reason: TOO_MANY };
    if ("reason" in read) {
      refused.push({ position, reason: read.reason });
    } else {
      images.push(read);
      positions.push(position);
    }
  }
  return { images, positions, refused };
}

interface Folders {
  /** Real paths of the folders a file may come from. */
  readonly allowed: readonly string[];
  readonly workingFolderCounts: boolean;
}

/**
 * A folder counts when it is an absolute path to a directory that is neither a file system root
 * nor the home folder nor a folder above it. Folders are compared by what they are on disk, so
 * another spelling or a link to the home folder is seen too.
 */
async function allowedFolders(options: LoadImagesOptions): Promise<Folders> {
  const aboveHome = await folderIdentities(options.homeFolders ?? systemHomeFolders());
  const counted = async (folder: string | undefined): Promise<string | undefined> => {
    if (folder === undefined || !isAbsolute(folder)) {
      return undefined;
    }
    try {
      const real = await realpath(folder);
      const facts = await stat(real, { bigint: true });
      return facts.isDirectory() && parse(real).root !== real && !aboveHome.has(identity(facts))
        ? real
        : undefined;
    } catch {
      return undefined;
    }
  };
  // Without a known home folder, the working folder cannot be told apart from it.
  const working = aboveHome.size === 0 ? undefined : await counted(options.workingFolder);
  const temporary = await Promise.all(
    (options.temporaryFolders ?? systemTemporaryFolders()).map(counted),
  );
  return {
    allowed: [working, ...temporary].filter((folder) => folder !== undefined),
    workingFolderCounts: working !== undefined,
  };
}

/** What each home folder and every folder above it is on disk. */
async function folderIdentities(homes: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const home of homes.filter((folder) => isAbsolute(folder))) {
    const real = await realpath(home).catch(() => home);
    for (const start of [resolve(home), real]) {
      let folder = start;
      for (;;) {
        const facts = await stat(folder, { bigint: true }).catch(() => undefined);
        if (facts !== undefined) {
          found.add(identity(facts));
        }
        if (dirname(folder) === folder) {
          break;
        }
        folder = dirname(folder);
      }
    }
  }
  return found;
}

/** The home folder by the environment and by the user account: either one can be missing. */
function systemHomeFolders(): string[] {
  const homes = [homedir, () => userInfo().homedir].flatMap((read) => {
    try {
      return [read()];
    } catch {
      return [];
    }
  });
  // macOS shows the same folders again under its data volume, where the parents differ.
  return process.platform === "darwin"
    ? homes.flatMap((home) => [home, join("/System/Volumes/Data", home)])
    : homes;
}

function systemTemporaryFolders(): string[] {
  return process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"];
}

async function readImage(
  item: unknown,
  folders: Folders,
  options: LoadImagesOptions,
): Promise<ReplyImage | { reason: string }> {
  const parsed = parseImageInput(item);
  if (!parsed.ok) {
    return { reason: parsed.reason };
  }
  const { path, alt } = parsed.value;
  let real: string;
  try {
    real = await realpath(resolve(options.workingFolder ?? "", path));
  } catch {
    return { reason: MISSING };
  }
  if (!isInside(folders.allowed, real)) {
    return { reason: folders.workingFolderCounts ? OUTSIDE : `${OUTSIDE}${NO_WORKING_FOLDER}` };
  }
  let handle: FileHandle | undefined;
  try {
    // Checked before opening, so that a device is never opened, and again on what was opened.
    const before = unfit(await lstat(real, { bigint: true }));
    if (before !== undefined) {
      return { reason: before };
    }
    options.hooks?.beforeOpen?.();
    handle = await open(real, OPEN_FLAGS);
    options.hooks?.afterOpen?.();
    const opened = await handle.stat({ bigint: true });
    const problem = unfit(opened);
    if (problem !== undefined) {
      return { reason: problem };
    }
    if (!(await isStillAt(handle, opened, real, folders.allowed, options.hooks))) {
      return { reason: CHANGED };
    }
    options.hooks?.beforeRead?.();
    const bytes = await readAtMost(handle, IMAGE_MAX_BYTES);
    if (bytes.length > IMAGE_MAX_BYTES) {
      return { reason: TOO_LARGE };
    }
    const mediaType = imageMediaType(bytes);
    if (mediaType === undefined) {
      return { reason: NOT_AN_IMAGE };
    }
    return { mediaType, data: bytes.toString("base64"), ...(alt === undefined ? {} : { alt }) };
  } catch (error) {
    // The message of a file system error holds the path: it is not passed on.
    const code = (error as { code?: unknown }).code;
    return { reason: code === "ELOOP" ? CHANGED : UNREADABLE };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Why a file cannot be sent, by what the file system says about it. */
function unfit(facts: BigIntStats): string | undefined {
  if (facts.isSymbolicLink()) {
    return CHANGED;
  }
  if (!facts.isFile()) {
    return NOT_REGULAR;
  }
  // Another name of the file can be anywhere, so its folder says nothing about it.
  if (facts.nlink > 1n) {
    return LINKED;
  }
  return facts.size > BigInt(IMAGE_MAX_BYTES) ? TOO_LARGE : undefined;
}

/**
 * Whether the open file is the one at the checked path: a folder of that path can have become a
 * link between the check and the opening. Linux also names the path of the open file itself.
 */
async function isStillAt(
  handle: FileHandle,
  opened: BigIntStats,
  real: string,
  allowed: readonly string[],
  hooks: LoadImagesOptions["hooks"],
): Promise<boolean> {
  if (
    process.platform === "linux" &&
    !isInside(allowed, await readlink(`/proc/self/fd/${handle.fd}`))
  ) {
    return false;
  }
  if ((await realpath(real)) !== real) {
    return false;
  }
  hooks?.betweenChecks?.();
  return identity(await lstat(real, { bigint: true })) === identity(opened);
}

/** Reads from the start of a file, at most one byte more than `limit`. */
export async function readAtMost(handle: FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) {
      break;
    }
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

function isInside(folders: readonly string[], path: string): boolean {
  return folders.some((folder) => {
    const within = relative(folder, path);
    return (
      within !== "" && within !== ".." && !within.startsWith(`..${sep}`) && !isAbsolute(within)
    );
  });
}

function identity(facts: BigIntStats): string {
  return `${facts.dev}:${facts.ino}`;
}
