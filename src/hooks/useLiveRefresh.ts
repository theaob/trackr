"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { subscribeToChanges } from "@/lib/liveConnection";

/** Changes arriving together (a bulk edit, a reorder) are fetched once. */
const GATHER_MS = 400;
/** How often to look again while someone is typing in a field a refresh would replace. */
const TYPING_RETRY_MS = 1500;

/** Mark a region with this when a refresh would overwrite what's being typed in it. */
export const HOLD_WHILE_TYPING = { "data-live-hold": "" };

function isTypingInHeldField(): boolean {
  const focused = document.activeElement;
  return !!focused?.matches("input:not([type=checkbox]), textarea") && !!focused.closest("[data-live-hold]");
}

/**
 * Keeps what's on screen current: `load` runs when something in the project
 * changes, whoever changed it, and when you come back to the tab.
 *
 * It returns a function that puts the result on screen, or null for nothing to
 * show. That waits while a `holding` function runs (a drag, a save) and is
 * dropped for a newer fetch if one began meanwhile, so a refresh never undoes
 * what's being done.
 *
 * `projectId` is null for every project you can see.
 */
export function useLiveRefresh(projectId: string | null, load: () => Promise<(() => void) | null>) {
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });
  const state = useRef({ needed: false, loading: false, holds: 0, lastHold: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined });

  const request = useCallback((delay = GATHER_MS) => {
    const s = state.current;
    s.needed = true;
    if (s.timer || s.loading || s.holds > 0) return;
    s.timer = setTimeout(async () => {
      s.timer = undefined;
      // Coming back to the tab asks again.
      if (!s.needed || s.holds > 0 || document.visibilityState === "hidden") return;
      if (isTypingInHeldField()) return request(TYPING_RETRY_MS);
      s.needed = false;
      s.loading = true;
      const startedAt = s.lastHold;
      try {
        const show = await latest.current();
        if (s.holds > 0 || s.lastHold !== startedAt || isTypingInHeldField()) s.needed = true;
        else show?.();
      } catch (error) {
        console.error("Failed to refresh", error);
      } finally {
        s.loading = false;
        if (s.needed) request();
      }
    }, delay);
  }, []);

  /** Hold refreshes back until the returned function is called. */
  const hold = useCallback(() => {
    const s = state.current;
    s.holds++;
    s.lastHold++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      s.holds--;
      if (s.needed) request();
    };
  }, [request]);

  /** The same function, holding refreshes back while it runs. */
  const holding = useCallback(
    <A extends unknown[], R>(work: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        const release = hold();
        try {
          return await work(...args);
        } finally {
          release();
        }
      },
    [hold]
  );

  useEffect(() => {
    const s = state.current;
    const onReturn = () => {
      if (document.visibilityState !== "hidden") request();
    };
    const unsubscribe = subscribeToChanges(projectId, () => request());
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
      clearTimeout(s.timer);
      s.timer = undefined;
      s.needed = false;
    };
  }, [projectId, request]);

  return useMemo(() => ({ hold, holding }), [hold, holding]);
}
