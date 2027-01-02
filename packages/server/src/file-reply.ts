import { processEnv } from "@yok/sdk";
import type { Context } from "hono";
import { GIT_ENV, plainGit } from "./pull-request-rows.ts";

// A file found but not read yet: on disk, or held by the git of folder as the object id.
export type DiskFile = Readonly<{ etag: string; size: number; file: Blob }>;
export type FoundFile =
  | DiskFile
  | Readonly<{ etag: string; size: number; folder: string; id: string }>;

// PATH at COMMIT, or null when it holds no such file. A link is found as git holds it, as the text
// of its target.
export const findCommittedFile = async (
  folder: string,
  commit: string,
  path: string,
): Promise<FoundFile | null> => {
  const asked = ["ls-tree", "-z", "-l", "--full-tree", commit, "--", path];
  const { stdout } = await plainGit("git", ["--literal-pathspecs", ...asked], folder);
  // MODE blob ID SIZE, a tab, then the path
  const [, id, size, name] = /^\d+ blob (\S+) +(\d+)\t([^\0]*)\0$/.exec(stdout) ?? [];
  if (id === undefined || name !== path) return null;
  return { folder, id, size: Number(size), etag: `"${id}"` };
};

// Git starts with the first byte asked for and ends with the last one sent, or with the reader: a
// player holds its request open for as long as the person watches.
async function* readBlob(
  { folder, id }: Readonly<{ folder: string; id: string }>,
  { start, end }: Readonly<{ start: number; end: number }>,
): AsyncGenerator<Uint8Array> {
  const ran = Bun.spawn(["git", "cat-file", "blob", id], {
    cwd: folder,
    env: { ...processEnv(), ...GIT_ENV },
    stderr: "ignore",
  });
  try {
    let at = 0;
    for await (const chunk of ran.stdout) {
      const part = chunk.subarray(Math.max(0, start - at), Math.max(0, end - at));
      if (part.length > 0) yield part;
      at += chunk.length;
      if (at >= end) return;
    }
  } finally {
    ran.kill();
  }
}

// A video can be larger than the memory there is, so nothing here holds a file whole.
const readPart = (file: FoundFile, part: Readonly<{ start: number; end: number }>) => {
  if ("file" in file) return file.file.slice(part.start, part.end);
  const chunks = readBlob(file, part);
  return new ReadableStream<Uint8Array>(
    {
      pull: async (out) => {
        const { done, value } = await chunks.next();
        if (done) out.close();
        else out.enqueue(value);
      },
      cancel: async () => {
        await chunks.return(undefined);
      },
    },
    // git starts only once somebody reads
    { highWaterMark: 0 },
  );
};

// The first byte a "bytes=FROM-TO" or "bytes=-LAST" header asks for and the one after its last;
// null for none, or for a form no player sends, which the whole file answers.
const readRange = (
  header: string | undefined,
  size: number,
): Readonly<{ start: number; end: number }> | null => {
  const [, from = "", to = ""] = /^bytes=(\d*)-(\d*)$/.exec(header ?? "") ?? [];
  if (from === "" && to === "") return null;
  if (from === "") return { start: Math.max(0, size - Number(to)), end: size };
  return { start: Number(from), end: to === "" ? size : Math.min(size, Number(to) + 1) };
};

// What a browser shows by itself. Anything else comes as text: a page the agent wrote would
// otherwise open as one of yok's own.
const SHOWN_TYPE = /^(image|video|audio)\/|^application\/pdf$/;

// A file at a commit never changes. private: no proxy may keep what one person is allowed to see.
const KEPT = { "cache-control": "private, max-age=31536000, immutable" };

// A file's bytes, as they are. A player needs parts of a video to move through it. The code is not yok's
// own, so an SVG opened at this address runs no script; a browser shows no PDF under that rule, and a PDF
// cannot use it.
export const replyWithFile = (c: Context, path: string, file: FoundFile): Response => {
  const { etag, size } = file;
  const kept = "id" in file ? KEPT : {};
  // compressing an answer marks its tag as weak
  if (c.req.header("if-none-match")?.replace(/^W\//, "") === etag)
    return c.body(null, 304, { etag, ...kept });
  const { type } = Bun.file(path);
  const headers = {
    etag,
    ...kept,
    "content-type": SHOWN_TYPE.test(type) ? type : "text/plain; charset=utf-8",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    ...(type === "application/pdf" ? {} : { "content-security-policy": "sandbox" }),
  };
  const range = readRange(c.req.header("range"), size);
  if (range === null) return new Response(readPart(file, { start: 0, end: size }), { headers });
  const { start, end } = range;
  if (start >= end) {
    const nothing = { ...headers, "content-range": `bytes */${size}` };
    return new Response(null, { status: 416, headers: nothing });
  }
  return new Response(readPart(file, range), {
    status: 206,
    headers: { ...headers, "content-range": `bytes ${start}-${end - 1}/${size}` },
  });
};
