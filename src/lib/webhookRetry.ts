/** When failed webhook deliveries are tried again. Free of server code, so settings can say so too. */

const MINUTE_MS = 60_000;

/** The wait after each failed attempt, so a receiver has most of a day to come back. */
export const RETRY_DELAYS_MS = [1, 5, 30, 2 * 60, 6 * 60, 12 * 60].map((minutes) => minutes * MINUTE_MS);

export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** When to try again after this many failed attempts, or null to give up. */
export function nextAttemptAfter(attempts: number, now = Date.now()): Date | null {
  const delay = RETRY_DELAYS_MS[attempts - 1];
  return delay === undefined ? null : new Date(now + delay);
}
