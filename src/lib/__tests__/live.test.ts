import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveStream, publishChange } from "@/lib/live";

const open = (ids: string[], abort = new AbortController()) => {
  const reader = liveStream(new Set(ids), abort.signal)!.getReader();
  const next = async () => {
    const { value, done } = await reader.read();
    return done ? null : new TextDecoder().decode(value);
  };
  return { next, abort, cancel: () => reader.cancel() };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the live update stream", () => {
  it("says a project changed, without saying what, and only to those watching it", async () => {
    const a = open(["p1"]);
    const b = open(["p2"]);
    expect(await a.next()).toBe("retry: 2000\n\n");
    await b.next();
    publishChange("p2");
    publishChange("p1");
    expect(await a.next()).toBe("data: changed\n\n");
    expect(await b.next()).toBe("data: changed\n\n");
    a.abort.abort();
    b.abort.abort();
    expect(await a.next()).toBeNull();
  });

  it("stops listening when the browser leaves", async () => {
    const a = open(["p1"]);
    await a.cancel();
    expect(() => publishChange("p1")).not.toThrow();
  });

  it("keeps the connection alive, then ends it so access is checked again", async () => {
    const a = open(["p1"]);
    await a.next();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await a.next()).toMatch(/^:/);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    let last: string | null = "";
    while (last !== null) last = await a.next();
  });

  it("closes every stream when the server is told to stop", async () => {
    const a = open(["p1"]);
    await a.next();
    // The handler the stream registered, without stopping the test runner.
    const handlers = process.listeners("SIGTERM");
    (handlers[handlers.length - 1] as () => void)();
    expect(await a.next()).toBeNull();
    expect(liveStream(new Set(["p1"]), new AbortController().signal)).toBeNull();
  });
});
