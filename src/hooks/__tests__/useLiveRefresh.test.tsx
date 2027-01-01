// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";

class FakeEventSource {
  static CLOSED = 2;
  static all: FakeEventSource[] = [];
  readyState = 1;
  onopen?: () => void;
  onmessage?: () => void;
  onerror?: () => void;
  constructor(public url: string) {
    FakeEventSource.all.push(this);
  }
  close() {
    this.readyState = 2;
  }
}

let live: ReturnType<typeof useLiveRefresh>;
const show = vi.fn();
let load = vi.fn(async (): Promise<(() => void) | null> => show);

function Screen({ project = "p1" }: { project?: string | null }) {
  live = useLiveRefresh(project, () => load());
  return (
    <div data-live-hold="">
      <input aria-label="points" />
    </div>
  );
}
const change = () => FakeEventSource.all.at(-1)!.onmessage!();
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const setVisibility = (value: string) => {
  Object.defineProperty(document, "visibilityState", { value, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", FakeEventSource);
  FakeEventSource.all = [];
  show.mockClear();
  load = vi.fn(async () => show);
});
afterEach(() => {
  cleanup();
  setVisibility("visible");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useLiveRefresh", () => {
  it("fetches once for changes arriving together", async () => {
    render(<Screen />);
    change();
    change();
    await wait(500);
    change();
    await wait(500);
    expect(load).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledTimes(2);
  });

  it("waits for a drag or a save to finish", async () => {
    render(<Screen />);
    const release = live.hold();
    change();
    await wait(5000);
    expect(load).not.toHaveBeenCalled();
    release();
    await wait(500);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("drops what it fetched if a drag began meanwhile, and fetches again after", async () => {
    let finish!: (show: () => void) => void;
    const stale = vi.fn();
    load.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    render(<Screen />);
    change();
    await wait(500);
    const release = live.hold();
    release();
    finish(stale);
    await wait(500);
    expect(stale).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("waits while someone types in a field it would replace", async () => {
    const { getByLabelText } = render(<Screen />);
    getByLabelText("points").focus();
    change();
    await wait(5000);
    expect(load).not.toHaveBeenCalled();
    (document.activeElement as HTMLElement).blur();
    await wait(2000);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("shares one connection, closes it in a hidden tab and catches up on return", async () => {
    render(
      <>
        <Screen />
        <Screen />
      </>
    );
    expect(FakeEventSource.all).toHaveLength(1);
    setVisibility("hidden");
    expect(FakeEventSource.all[0].readyState).toBe(2);
    setVisibility("visible");
    expect(FakeEventSource.all).toHaveLength(2);
    await wait(500);
    expect(load).toHaveBeenCalled();
  });

  it("keeps what's shown when a fetch fails, and recovers", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    load.mockRejectedValueOnce(new Error("offline"));
    render(<Screen project={null} />);
    expect(FakeEventSource.all[0].url).toBe("/api/live");
    change();
    await wait(500);
    change();
    await wait(500);
    expect(show).toHaveBeenCalledTimes(1);
  });
});
