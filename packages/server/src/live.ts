/// <reference lib="dom" />
import ReconnectingWebSocket from "partysocket/ws";
import { checkSignedIn } from "./page-shared.ts";

type LivePage = Readonly<{
  // what to do with each message, by its name
  on: Readonly<Record<string, (data: unknown) => void>>;
  // true once the connection opens; false when it drops, and again after each try that fails
  showConnection: (isLive: boolean) => void;
}>;

// Keeps a page live on PATH, one of the server's streams. The browser's WebSocket never connects
// again by itself, as an EventSource does, so partysocket does it, after longer and longer waits.
// Answers the function that ends it.
export const followLive = (path: string, { on, showConnection }: LivePage): (() => void) => {
  const url = `${location.origin.replace(/^http/, "ws")}${path}`;
  const socket = new ReconnectingWebSocket(url, undefined, {
    minReconnectionDelay: 1000,
    reconnectionDelayGrowFactor: 2,
    maxReconnectionDelay: 15_000,
    connectionTimeout: 10_000,
  });
  socket.addEventListener("open", () => showConnection(true));
  socket.addEventListener("message", (message) => {
    const { event, data }: Readonly<{ event: string; data: unknown }> = JSON.parse(message.data);
    on[event]?.(data);
  });
  socket.addEventListener("close", async () => {
    showConnection(false);
    const me = await checkSignedIn();
    if (me?.status === 401) socket.close();
  });
  return () => socket.close();
};
