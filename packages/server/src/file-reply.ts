import { MAX_SOURCE_BYTES, renderRepoMarkdown } from "@yok/core";
import { processEnv } from "@yok/sdk";
import type { Context } from "hono";
import { GIT_ENV, plainGit } from "./pull-request-rows.ts";

// A file found but not read yet: on disk at abs, or held by the git of folder as blob.
export type FoundFile = Readonly<{ etag: string; size: number }> &
  (Readonly<{ abs: string }> | Readonly<{ folder: string; blob: string }>);

// A document shows pictures its change may not have touched.
export const isPicture = (path: string): boolean => Bun.file(path).type.startsWith("image/");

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
  const [, blob, size, name] = /^\d+ blob (\S+) +(\d+)\t([^\0]*)\0$/.exec(stdout) ?? [];
  if (blob === undefined || name !== path) return null;
  return { folder, blob, size: Number(size), etag: `"${blob}"` };
};

// Git starts with the first byte asked for and ends with the last one sent, or with the reader: a
// player holds its request open for as long as the person watches.
async function* readBlob(
  { folder, blob }: Readonly<{ folder: string; blob: string }>,
  { start, end }: Readonly<{ start: number; end: number }>,
): AsyncGenerator<Uint8Array> {
  const ran = Bun.spawn(["git", "cat-file", "blob", blob], {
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
  if ("abs" in file) return Bun.file(file.abs).slice(part.start, part.end);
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

// A file as the Code tab shows it: its bytes, or with ?as=html its Markdown drawn. A player needs
// parts of a video to move through it. The code is not yok's own, so an SVG opened at this address
// runs no script; a browser shows no PDF under that rule, and a PDF cannot use it.
export const replyWithFile = async (
  c: Context,
  path: string,
  file: FoundFile,
): Promise<Response> => {
  const { etag, size } = file;
  const whole = { start: 0, end: size };
  if (c.req.query("as") === "html") {
    if (size > MAX_SOURCE_BYTES) return c.text("it is too long to draw", 413);
    return c.text(renderRepoMarkdown(await new Response(readPart(file, whole)).text()));
  }
  // compressing an answer marks its tag as weak
  if (c.req.header("if-none-match")?.replace(/^W\//, "") === etag)
    return c.body(null, 304, { etag });
  const { type } = Bun.file(path);
  const headers = {
    etag,
    "content-type": SHOWN_TYPE.test(type) ? type : "text/plain; charset=utf-8",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    ...(type === "application/pdf" ? {} : { "content-security-policy": "sandbox" }),
  };
  const range = readRange(c.req.header("range"), size);
  if (range === null) return new Response(readPart(file, whole), { headers });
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
