import { AsyncLocalStorage } from "async_hooks";
import type { SessionUser } from "@/lib/auth/publicUser";

/**
 * Lets a request authenticated by an access token use the same server actions
 * the UI does. Those take their caller from getCurrentUser(), which looks here
 * before the session cookie, so permissions, notifications, activity and
 * webhooks all behave as if the token's owner had clicked the button.
 *
 * Only server code that has already authenticated someone may call runAsUser.
 */
const storage = new AsyncLocalStorage<SessionUser>();

export function runAsUser<T>(user: SessionUser, work: () => Promise<T>): Promise<T> {
  return storage.run(user, work);
}

export function actingUser(): SessionUser | null {
  return storage.getStore() ?? null;
}
