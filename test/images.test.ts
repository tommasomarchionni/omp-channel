import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type LoadImagesOptions, loadReplyImages, readAtMost } from "../src/images.js";
import { IMAGE_MAX_BYTES } from "../src/protocol.js";
import { JPEG_BYTES, PNG_BYTES, WEBP_BYTES } from "./helpers.js";

/** A file of this repository: it is neither in a working folder nor in a temporary one here. */
const REPOSITORY_FILE = fileURLToPath(new URL("../package.json", import.meta.url));
const POSIX = process.platform !== "win32";

/**
 * base/home/work is the working folder, base/temp the temporary one, base/outside neither. The
 * folders that count are injected, so that base itself (in the real temporary folder) does not.
 */
let base = "";
let home = "";
let work = "";
let temp = "";
let outside = "";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omp-channel-images-")));
  home = join(base, "home");
  work = join(home, "work");
  temp = join(base, "temp");
  outside = join(base, "outside");
  for (const folder of [work, temp, outside]) {
    mkdirSync(folder, { recursive: true });
  }
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function file(path: string, bytes: Buffer = PNG_BYTES): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

const load = (images: unknown, overrides: Partial<LoadImagesOptions> = {}) =>
  loadReplyImages(images, {
    enabled: true,
    workingFolder: work,
    temporaryFolders: [temp],
    homeFolders: [home],
    ...overrides,
  });

/** The one reason a single image is refused with. Fails when it is sent. */
async function refusal(path: string, overrides: Partial<LoadImagesOptions> = {}): Promise<string> {
  const result = await load([{ path }], overrides);
  assert.deepEqual(result.images, [], `${path} must not be sent`);
  assert.equal(result.refused.length, 1);
  assert.equal(result.refused[0]?.position, 0);
  return result.refused[0]?.reason ?? "";
}

async function sent(path: string, overrides: Partial<LoadImagesOptions> = {}): Promise<void> {
  const result = await load([{ path }], overrides);
  assert.deepEqual(result.refused, []);
  assert.equal(result.images.length, 1);
}

const OUTSIDE = /not in the working folder or a temporary folder/;
const NOT_AN_IMAGE = /not a PNG, JPEG or WebP image/;
const TOO_LARGE = /larger than 5 MiB/;

describe("reading the images of a reply", () => {
  it("takes the type from the content, never from the name", async () => {
    file(join(work, "a.txt"), PNG_BYTES);
    file(join(work, "b.png"), JPEG_BYTES);
    file(join(temp, "c"), WEBP_BYTES);
    const result = await load([
      { path: "a.txt", alt: "  A chart  " },
      { path: join(work, "b.png") },
      { path: join(temp, "c") },
    ]);
    assert.deepEqual(result.refused, []);
    assert.deepEqual(result.images, [
      { mediaType: "image/png", data: PNG_BYTES.toString("base64"), alt: "A chart" },
      { mediaType: "image/jpeg", data: JPEG_BYTES.toString("base64") },
      { mediaType: "image/webp", data: WEBP_BYTES.toString("base64") },
    ]);
    assert.deepEqual(result.positions, [0, 1, 2]);
  });

  it("refuses a file that is not PNG, JPEG or WebP", async () => {
    const others: [string, Buffer][] = [
      ["text.png", Buffer.from("a secret")],
      ["empty.png", Buffer.alloc(0)],
      ["short.png", PNG_BYTES.subarray(0, 7)],
      ["gif.png", Buffer.from("GIF89a......")],
      ["wave.webp", Buffer.from("RIFF....WAVEfmt ")],
      ["svg.png", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")],
    ];
    for (const [name, bytes] of others) {
      file(join(work, name), bytes);
      assert.match(await refusal(name), NOT_AN_IMAGE, name);
    }
  });

  it("accepts 5 MiB and refuses one byte more without reading the file", async () => {
    const exact = file(join(work, "exact.png"));
    truncateSync(exact, IMAGE_MAX_BYTES);
    const result = await load([{ path: exact }]);
    assert.equal(Buffer.from(result.images[0]?.data ?? "", "base64").length, IMAGE_MAX_BYTES);
    const large = file(join(work, "large.png"));
    truncateSync(large, IMAGE_MAX_BYTES + 1);
    let reads = 0;
    const hooks = {
      beforeRead: () => {
        reads += 1;
      },
    };
    assert.match(await refusal(large, { hooks }), TOO_LARGE);
    assert.equal(reads, 0);
  });

  it("refuses a file that grew past the limit after its size was checked", async () => {
    const growing = file(join(work, "growing.png"));
    const hooks = { beforeRead: () => appendFileSync(growing, Buffer.alloc(IMAGE_MAX_BYTES)) };
    assert.match(await refusal(growing, { hooks }), TOO_LARGE);
  });

  it("never reads more than the limit plus one byte", async () => {
    const handle = await open(file(join(work, "long"), Buffer.alloc(100, 7)), "r");
    try {
      assert.equal((await readAtMost(handle, 10)).length, 11);
      assert.equal((await readAtMost(handle, 200)).length, 100);
    } finally {
      await handle.close();
    }
  });

  it("sends the first four and refuses each one beyond them", async () => {
    const path = file(join(work, "a.png"));
    const result = await load(Array.from({ length: 6 }, () => ({ path })));
    assert.equal(result.images.length, 4);
    assert.deepEqual(result.positions, [0, 1, 2, 3]);
    assert.deepEqual(
      result.refused.map((item) => item.position),
      [4, 5],
    );
    assert.match(result.refused[0]?.reason ?? "", /at most 4 images/);
  });

  it("keeps the images that pass when others are refused", async () => {
    file(join(work, "a.png"));
    file(join(work, "b.jpg"), JPEG_BYTES);
    const result = await load([{ path: "missing.png" }, { path: "a.png" }, 7, { path: "b.jpg" }]);
    assert.deepEqual(
      result.images.map((image) => image.mediaType),
      ["image/png", "image/jpeg"],
    );
    assert.deepEqual(result.positions, [1, 3]);
    assert.deepEqual(
      result.refused.map((item) => item.position),
      [0, 2],
    );
    assert.match(result.refused[0]?.reason ?? "", /no file at that path/);
  });

  it("refuses an entry that does not have the expected shape", async () => {
    file(join(work, "a.png"));
    const cases: [unknown, RegExp][] = [
      ["a.png", /must be an object/],
      [null, /must be an object/],
      [{}, /path must be/],
      [{ path: "" }, /path must be/],
      [{ path: 7 }, /path must be/],
      [{ path: "a.png\u0000.txt" }, /path must be/],
      [{ path: "a".repeat(5000) }, /path must be/],
      [{ path: "a.png", caption: "x" }, /only path and alt/],
      [{ path: "a.png", alt: 7 }, /alt must be/],
      [{ path: "a.png", alt: "   " }, /alt must be/],
      [{ path: "a.png", alt: "x".repeat(201) }, /alt must be/],
      [{ path: "a.png", alt: "one\ntwo" }, /alt must be/],
      [{ path: "a.png", alt: "one two" }, /alt must be/],
      [{ path: "a.png", alt: "bell\u0007" }, /alt must be/],
    ];
    for (const [entry, reason] of cases) {
      const result = await load([entry]);
      assert.deepEqual(result.images, [], JSON.stringify(entry));
      assert.match(result.refused[0]?.reason ?? "", reason, JSON.stringify(entry));
    }
    const longest = await load([{ path: "a.png", alt: "é".repeat(200) }]);
    assert.equal(longest.images.length, 1);
  });

  it("does nothing without images, and refuses a value that is not a list", async () => {
    for (const none of [undefined, null, []]) {
      assert.deepEqual(await load(none), { images: [], positions: [], refused: [] });
    }
    for (const other of ["a.png", { path: "a.png" }, 3]) {
      const result = await load(other);
      assert.deepEqual(result.images, []);
      assert.deepEqual(result.refused, [{ reason: "images must be a list" }]);
    }
  });

  it("opens no file when images are turned off", async () => {
    const path = file(join(work, "a.png"));
    let opens = 0;
    const hooks = {
      beforeOpen: () => {
        opens += 1;
      },
    };
    const result = await load([{ path }, { path }], { enabled: false, hooks });
    assert.equal(opens, 0);
    assert.deepEqual(result.images, []);
    assert.deepEqual(
      result.refused.map((item) => [item.position, item.reason]),
      [
        [0, "images are turned off in the configuration"],
        [1, "images are turned off in the configuration"],
      ],
    );
  });

  it("never names a path in a reason", async () => {
    file(join(outside, "private-name.png"));
    file(join(work, "private-name.txt"), Buffer.from("private content"));
    const result = await load([
      { path: join(outside, "private-name.png") },
      { path: "private-name.txt" },
      { path: "private-name.missing" },
      { path: work },
    ]);
    assert.equal(result.refused.length, 4);
    assert.doesNotMatch(JSON.stringify(result), /private|omp-channel-images/);
  });
});

describe("the folders images may come from", () => {
  it("refuses a file outside them, also when the path climbs out with ..", async () => {
    const target = file(join(outside, "a.png"));
    assert.match(await refusal(target), OUTSIDE);
    assert.match(await refusal("../../outside/a.png"), OUTSIDE);
    assert.match(await refusal(`${work}/../../outside/a.png`), OUTSIDE);
    assert.match(await refusal(`${temp}/../outside/a.png`), OUTSIDE);
  });

  it("does not take a sibling whose name starts like an allowed folder", async () => {
    assert.match(await refusal(file(join(`${work}-other`, "a.png"))), OUTSIDE);
    assert.match(await refusal(file(join(`${temp}-other`, "a.png"))), OUTSIDE);
  });

  it("accepts a name that starts with two dots inside an allowed folder", async () => {
    await sent(file(join(work, "..a.png")));
    await sent(file(join(work, "..shots", "a.png")));
  });

  it("does not follow a symbolic link that leads outside", { skip: !POSIX }, async () => {
    const target = file(join(outside, "a.png"));
    symlinkSync(target, join(work, "link.png"));
    symlinkSync(outside, join(temp, "folder"));
    symlinkSync(join(temp, "folder"), join(work, "chain"));
    for (const path of ["link.png", join(temp, "folder", "a.png"), "chain/a.png"]) {
      assert.match(await refusal(path), OUTSIDE, path);
    }
  });

  it("follows a symbolic link that stays inside", { skip: !POSIX }, async () => {
    symlinkSync(file(join(temp, "a.png")), join(work, "link.png"));
    await sent("link.png");
  });

  it("counts the system temporary folders by default", async () => {
    const folders = [tmpdir(), ...(POSIX ? ["/tmp"] : [])];
    for (const folder of folders) {
      const made = mkdtempSync(join(folder, "omp-channel-default-"));
      try {
        const path = file(join(made, "a.png"));
        const result = await loadReplyImages([{ path }], {
          enabled: true,
          workingFolder: undefined,
        });
        assert.deepEqual(result.refused, [], folder);
      } finally {
        rmSync(made, { recursive: true, force: true });
      }
    }
    const result = await loadReplyImages([{ path: REPOSITORY_FILE }], {
      enabled: true,
      workingFolder: undefined,
    });
    assert.match(result.refused[0]?.reason ?? "", OUTSIDE);
  });

  it("does not count the real home folder or a root as a working folder", async () => {
    for (const workingFolder of [homedir(), parse(REPOSITORY_FILE).root]) {
      const result = await loadReplyImages([{ path: REPOSITORY_FILE }], {
        enabled: true,
        workingFolder,
      });
      assert.match(result.refused[0]?.reason ?? "", OUTSIDE, workingFolder);
    }
  });

  it("sees the home folder from the data volume of macOS", {
    skip: process.platform !== "darwin",
  }, async () => {
    const volume = "/System/Volumes/Data";
    // Only meaningful for a checkout that the data volume shows under its own path.
    const path = join(volume, REPOSITORY_FILE);
    assert.ok(existsSync(path));
    const result = await loadReplyImages([{ path }], { enabled: true, workingFolder: volume });
    assert.match(result.refused[0]?.reason ?? "", OUTSIDE);
  });

  it("does not count a working folder that is the home folder, above it, or a root", async () => {
    const inHome = file(join(home, "pictures", "a.png"));
    for (const workingFolder of [home, base, dirname(base), parse(base).root]) {
      const reason = await refusal(inHome, { workingFolder });
      assert.match(reason, OUTSIDE, workingFolder);
      assert.match(reason, /this working folder does not count/);
    }
    await sent(inHome, { workingFolder: join(home, "pictures") });
    // The temporary folders still count.
    await sent(file(join(temp, "a.png")), { workingFolder: home });
  });

  it("sees the home folder behind a symbolic link", { skip: !POSIX }, async () => {
    const inHome = file(join(home, "a.png"));
    symlinkSync(home, join(base, "to-home"));
    assert.match(await refusal(inHome, { workingFolder: join(base, "to-home") }), OUTSIDE);
    assert.match(
      await refusal(inHome, { homeFolders: [join(base, "to-home")], workingFolder: home }),
      OUTSIDE,
    );
  });

  it("sees the home folder written in another case", async (context) => {
    const upper = join(base, "HOME");
    if (!existsSync(upper)) {
      context.skip("the file system tells upper from lower case");
      return;
    }
    const inHome = file(join(home, "a.png"));
    assert.match(await refusal(inHome, { homeFolders: [upper], workingFolder: home }), OUTSIDE);
  });

  it("does not count a temporary folder that is the home folder or above it", async () => {
    const inHome = file(join(home, "a.png"));
    for (const folder of [home, base, parse(base).root]) {
      const overrides = { workingFolder: undefined, temporaryFolders: [folder] };
      assert.match(await refusal(inHome, overrides), OUTSIDE, folder);
    }
  });

  it("does not count a working folder when no home folder is known, or a relative one", async () => {
    const path = file(join(work, "a.png"));
    assert.match(await refusal(path, { homeFolders: [] }), OUTSIDE);
    assert.match(await refusal(path, { workingFolder: "" }), OUTSIDE);
    // "." is the folder of this process, which holds the file: it still does not count.
    assert.match(await refusal(REPOSITORY_FILE, { workingFolder: "." }), OUTSIDE);
    assert.match(await refusal(REPOSITORY_FILE, { temporaryFolders: ["."] }), OUTSIDE);
  });

  it("does not count a file system root, also when no home folder is known", async () => {
    const path = file(join(work, "a.png"));
    const overrides = { homeFolders: [], temporaryFolders: [parse(base).root] };
    assert.match(await refusal(path, overrides), OUTSIDE);
  });
});

describe("what is opened", { skip: !POSIX }, () => {
  it("refuses a folder", async () => {
    mkdirSync(join(work, "folder.png"));
    assert.match(await refusal("folder.png"), /not a regular file/);
  });

  it("refuses a FIFO without opening it", { timeout: 10_000 }, async () => {
    execFileSync("mkfifo", [join(work, "pipe.png")]);
    let opens = 0;
    const hooks = {
      beforeOpen: () => {
        opens += 1;
      },
    };
    assert.match(await refusal("pipe.png", { hooks }), /not a regular file/);
    assert.equal(opens, 0);
  });

  it("does not wait on a FIFO put there after the check", { timeout: 10_000 }, async () => {
    const path = file(join(work, "a.png"));
    const hooks = {
      beforeOpen: () => {
        unlinkSync(path);
        execFileSync("mkfifo", [path]);
      },
    };
    assert.match(await refusal(path, { hooks }), /not a regular file/);
  });

  it("refuses a file with another hard link", async () => {
    linkSync(file(join(outside, "a.png")), join(work, "hard.png"));
    assert.match(await refusal("hard.png"), /more than one hard link/);
  });

  it("refuses a file swapped for a link to the outside after the check", async () => {
    const target = file(join(outside, "a.png"));
    const path = file(join(work, "a.png"));
    const hooks = {
      beforeOpen: () => {
        unlinkSync(path);
        symlinkSync(target, path);
      },
    };
    assert.match(await refusal(path, { hooks }), /changed while it was read/);
  });

  it("refuses a file whose folder was swapped for a link to the outside", async () => {
    file(join(outside, "a.png"));
    const folder = join(work, "shots");
    const path = file(join(folder, "a.png"));
    let opened = false;
    const hooks = {
      beforeOpen: () => {
        renameSync(folder, join(work, "moved"));
        symlinkSync(outside, folder);
      },
      afterOpen: () => {
        opened = true;
      },
    };
    assert.match(await refusal(path, { hooks }), /changed while it was read/);
    // macOS refuses a link anywhere in the path at the moment of opening.
    assert.equal(opened, process.platform !== "darwin");
  });

  it("refuses what was opened when the folder is put back before the verification", async () => {
    file(join(outside, "a.png"));
    const folder = join(work, "shots");
    const path = file(join(folder, "a.png"));
    const hooks = {
      beforeOpen: () => {
        renameSync(folder, join(work, "moved"));
        symlinkSync(outside, folder);
      },
      afterOpen: () => {
        unlinkSync(folder);
        renameSync(join(work, "moved"), folder);
      },
    };
    assert.match(await refusal(path, { hooks }), /changed while it was read/);
  });

  // On Linux only the name of the open file tells; macOS does not open it at all.
  it("refuses it also when the folder changes between the looks at the path", async () => {
    file(join(outside, "a.png"));
    const folder = join(work, "shots");
    const path = file(join(folder, "a.png"));
    const swap = () => {
      renameSync(folder, join(work, "moved"));
      symlinkSync(outside, folder);
    };
    const hooks = {
      beforeOpen: swap,
      afterOpen: () => {
        unlinkSync(folder);
        renameSync(join(work, "moved"), folder);
      },
      betweenChecks: swap,
    };
    assert.match(await refusal(path, { hooks }), /changed while it was read/);
  });

  it("refuses an opened file that is no longer the one at its path", async () => {
    const path = file(join(work, "a.png"));
    const other = file(join(work, "b.png"), JPEG_BYTES);
    const hooks = { afterOpen: () => renameSync(other, path) };
    assert.match(await refusal(path, { hooks }), /changed while it was read/);
  });
});
