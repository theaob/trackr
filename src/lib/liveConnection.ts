/**
 * The browser's side of live updates: one stream per project, shared by
 * everything on the page that shows it, and open only while the tab is
 * visible -- browsers allow few connections to one server, and a hidden tab
 * catches up when you return to it.
 */

const RETRY_MS = 30_000;

class Connection {
  readonly listeners = new Set<() => void>();
  private source: EventSource | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly url: string) {}

  private notify = () => this.listeners.forEach((listener) => listener());

  /** Connect or disconnect, as the tab's visibility asks. */
  sync = () => {
    if (document.visibilityState === "hidden") return this.close();
    if (this.source) return;
    const source = new EventSource(this.url);
    this.source = source;
    source.onmessage = this.notify;
    // Something may have changed while there was no connection.
    source.onopen = this.notify;
    source.onerror = () => {
      // A dropped connection retries by itself; a refused one doesn't.
      if (source.readyState !== EventSource.CLOSED) return;
      this.close();
      this.retry = setTimeout(this.sync, RETRY_MS);
    };
  };

  close = () => {
    clearTimeout(this.retry);
    this.source?.close();
    this.source = null;
  };
}

const connections = new Map<string, Connection>();

/** Calls `listener` whenever the project (any project you can see, for null) changes. Returns the way to stop. */
export function subscribeToChanges(projectId: string | null, listener: () => void): () => void {
  if (typeof EventSource === "undefined") return () => {};
  const url = projectId ? `/api/live?project=${encodeURIComponent(projectId)}` : "/api/live";
  let connection = connections.get(url);
  if (!connection) {
    connection = new Connection(url);
    connections.set(url, connection);
    document.addEventListener("visibilitychange", connection.sync);
  }
  const current = connection;
  current.listeners.add(listener);
  current.sync();

  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;
    document.removeEventListener("visibilitychange", current.sync);
    current.close();
    connections.delete(url);
  };
}
