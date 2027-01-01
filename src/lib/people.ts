/**
 * Lists of people include deactivated accounts so that old work keeps its
 * names. Anything that offers someone for new work uses activeUsers.
 */
type MaybeDeactivated = { deactivatedAt?: string | Date | null };

export function activeUsers<T extends MaybeDeactivated>(users: T[]): T[] {
  return users.filter((u) => !u.deactivatedAt);
}

/** A name, saying so when the account is deactivated. */
export function personLabel(user: { name: string } & MaybeDeactivated): string {
  return user.deactivatedAt ? `${user.name} (deactivated)` : user.name;
}
