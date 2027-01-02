import { AsyncLocalStorage } from "async_hooks";
import type { SessionUser } from "@/lib/auth/publicUser";

/**
 * Lets work that doesn't come from a signed-in browser use the same server
 * actions the UI does: a request authenticated by an access token, or an
 * automation rule. Those actions take their caller from getCurrentUser(),
 * which looks here before the session cookie, so permissions, notifications,
 * activity and webhooks all behave as if that person had clicked the button.
 *
 * Only server code that has already established who someone is may call runAsUser.
 */
interface Acting {
  user: SessionUser;
  /** The only projects this work may reach; absent when it may reach all of the user's. */
  projectIds?: string[] | null;
  /** The automation rule doing the work, and whoever set it off. */
  rule?: { name: string; causedById: string | null };
}

const storage = new AsyncLocalStorage<Acting>();

export function runAsUser<T>(user: SessionUser, work: () => Promise<T>, limits: Omit<Acting, "user"> = {}): Promise<T> {
  return storage.run({ user, ...limits }, work);
}

export function actingUser(): SessionUser | null {
  return storage.getStore()?.user ?? null;
}

/** The projects an access token is limited to, or null without such a limit. */
export function projectLimit(): string[] | null {
  return storage.getStore()?.projectIds ?? null;
}

export function withinProjectLimit(projectId: string): boolean {
  const limit = projectLimit();
  return !limit || limit.includes(projectId);
}

/** The automation rule making the current change, if one is. */
export function actingRule(): Acting["rule"] | null {
  return storage.getStore()?.rule ?? null;
}
