import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { noopLogger } from "@yok/sdk";
import { Hono } from "hono";
import { websocket } from "hono/bun";
import { streamLive } from "./live-stream.ts";

type RunLoop = Parameters<typeof streamLive>[2];

// A server that sends a page what RUNLOOP sends, and that page: a raw socket, since a WebSocket
// cannot stop reading. It reads nothing until resumed.
const serveStalledPage = async (runLoop: RunLoop, stopping = new AbortController().signal) => {
  const app = new Hono().get("/live", (c) =>
    streamLive(c, { log: noopLogger, stopping }, async (stream) => {
      await runLoop(stream);
      while (!stream.isClosed() && !stopping.aborted) await Bun.sleep(20);
    }),
  );
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  let received = 0;
  const page = connect(Number(server.port), "127.0.0.1", () => {
    page.write(
      `GET /live HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    page.pause();
  });
  page.on("data", (chunk) => {
    received += chunk.length;
  });
  page.pause();
  await Bun.sleep(500);
  return { server, page, received: () => received };
};

// The bytes the page has once it reads all it can.
const readAll = async (
  { server, page, received }: Awaited<ReturnType<typeof serveStalledPage>>,
  expected: number,
): Promise<number> => {
  page.resume();
  const deadline = Date.now() + 5000;
  while (received() < expected && Date.now() < deadline) await Bun.sleep(25);
  page.destroy();
  await server.stop(true);
  return received();
};

const jsonOf = (size: number): string => JSON.stringify("x".repeat(size));

test.each([
  ["40 messages of 1 MB, far past Bun's 16 MB of unsent bytes", 40, 1_000_000],
  ["a first message of 20 MB and one after it", 2, 20_000_000],
])(
  "a page that reads slowly still gets %s",
  async (_name, count, size) => {
    const page = await serveStalledPage(async (stream) => {
      for (let sent = 0; sent < count; sent++) await stream.send("run", jsonOf(size));
    });
    expect(await readAll(page, count * size)).toBeGreaterThan(count * size);
  },
  15_000,
);

test("a slow page still gets what a second loop sends behind a 20 MB message", async () => {
  const page = await serveStalledPage(async (stream) => {
    await Promise.all([
      stream.send("run", jsonOf(20_000_000)),
      stream.send("run", jsonOf(1_000_000)),
    ]);
  });
  expect(await readAll(page, 21_000_000)).toBeGreaterThan(21_000_000);
}, 15_000);

test("a stopping server does not wait for a page that has stopped reading", async () => {
  const stopping = new AbortController();
  const { server, page } = await serveStalledPage(async (stream) => {
    for (let sent = 0; sent < 10; sent++) await stream.send("run", jsonOf(1_000_000));
  }, stopping.signal);
  stopping.abort();
  const stopped = await Promise.race([
    server.stop().then(() => true),
    Bun.sleep(3000).then(() => false),
  ]);
  page.destroy();
  expect(stopped).toBe(true);
}, 15_000);
