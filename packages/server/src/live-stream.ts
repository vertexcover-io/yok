import type { ILogger } from "@yok/sdk";
import type { Context } from "hono";
import { upgradeWebSocket } from "hono/bun";
import { GOING_AWAY } from "./terminal.ts";

// What a loop sends a page's live events through. It cannot close the socket: a loop ends it by
// returning or throwing.
export type LiveStream = Readonly<{
  isClosed: () => boolean;
  send: (event: string, json: string) => Promise<void>;
}>;

// How a stream's loop sleeps between two looks.
export type LoopSleep = (ms: number) => Promise<void>;

// The close code for a server that failed; the page connects again, as after any other.
const FAILED = 1011;

// Sends a page its live events over a WebSocket for as long as it is open: RUNLOOP returns when the
// page closes or the server stops.
export const streamLive = (
  c: Context,
  { log, stopping }: Readonly<{ log: ILogger; stopping: AbortSignal }>,
  runLoop: (stream: LiveStream) => Promise<void>,
): Response | Promise<Response> => {
  // upgradeWebSocket throws on a request it cannot upgrade, which would answer 500
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.text("This address answers only over a WebSocket.", 426, { upgrade: "websocket" });
  }
  let isGone = false;
  return upgradeWebSocket(c, {
    onOpen: async (_event, ws) => {
      const stream: LiveStream = {
        isClosed: () => isGone,
        // Bun drops what is sent while over 16 MB is still unsent, so a message waits for the
        // page to take what came before it. A stopping server does not wait for a stalled page.
        send: async (event, json) => {
          while (!isGone && !stopping.aborted && ws.raw?.getBufferedAmount()) await Bun.sleep(10);
          ws.send(`{"event":${JSON.stringify(event)},"data":${json}}`);
        },
      };
      try {
        await runLoop(stream);
        ws.close(GOING_AWAY, "server stopping");
      } catch (error) {
        log.error({ err: error, path: c.req.path }, "a page's live events failed");
        ws.close(FAILED, "failed");
      }
    },
    onClose: () => {
      isGone = true;
    },
  });
};
