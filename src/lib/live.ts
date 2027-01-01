/**
 * Live updates, server side: screens showing a project hold a stream open
 * (/api/live) and are told when something in it changed, so they can ask for
 * it again. Only the fact that it changed is sent; what someone may see is
 * still decided by the actions they fetch it with.
 *
 * Kept in memory: Tamam runs as one process, next to its SQLite file.
 */

interface Hub {
  listeners: Set<(projectId: string) => void>;
  /** Closes each open stream. */
  streams: Set<() => void>;
  /** The server is shutting down; browsers that reconnect are turned away. */
  stopping: boolean;
}

const holder = globalThis as unknown as { __tamamLive?: Hub };

function createHub(): Hub {
  const hub: Hub = { listeners: new Set(), streams: new Set(), stopping: false };
  // The server waits for open connections before it exits, so a stream left
  // open would hold up every restart.
  const closeAll = () => {
    hub.stopping = true;
    [...hub.streams].forEach((close) => close());
  };
  process.once("SIGTERM", closeAll);
  process.once("SIGINT", closeAll);
  return hub;
}
// On globalThis because Next bundles routes and actions separately: each would
// otherwise have a hub of its own.
const hub = (holder.__tamamLive ??= createHub());

/** Tell everyone looking at the project that something in it changed. Call it once the change is saved. */
export function publishChange(projectId: string): void {
  for (const listener of hub.listeners) listener(projectId);
}

const MAX_STREAMS = 1000;
const HEARTBEAT_MS = 25_000;
/** Streams end and reconnect, which checks the session and access again. */
const LIFETIME_MS = 5 * 60_000;

/** A server-sent-events stream of changes to these projects, or null when there are too many, or the server is stopping. */
export function liveStream(projectIds: Set<string>, signal: AbortSignal): ReadableStream<Uint8Array> | null {
  if (hub.stopping || hub.streams.size >= MAX_STREAMS) return null;
  const encoder = new TextEncoder();
  let close = () => {};
  return new ReadableStream({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const onChange = (projectId: string) => {
        if (projectIds.has(projectId)) send("data: changed\n\n");
      };
      const heartbeat = setInterval(() => send(": still here\n\n"), HEARTBEAT_MS);
      const lifetime = setTimeout(() => close(), LIFETIME_MS);
      close = () => {
        clearInterval(heartbeat);
        clearTimeout(lifetime);
        hub.listeners.delete(onChange);
        hub.streams.delete(close);
        signal.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          // Already closed by the browser leaving.
        }
      };
      hub.listeners.add(onChange);
      hub.streams.add(close);
      signal.addEventListener("abort", close);
      send("retry: 2000\n\n");
      if (signal.aborted) close();
    },
    cancel: () => close(),
  });
}
