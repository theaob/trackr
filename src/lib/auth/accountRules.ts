/** What an account's own details may be. Shared by every way of making or changing one. */

export const MIN_PASSWORD_LENGTH = 8;
const MAX_NAME_LENGTH = 100;

export const JOB_TITLES = ["Developer", "Senior Developer", "QA Lead", "Product Owner", "Project Lead"];

/** A name as it's saved: on one line, without stray spaces. */
export function cleanName(name: unknown): string {
  return typeof name === "string" ? name.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
}

/** Why a cleaned name can't be used, or null when it can. */
export function nameError(name: string): string | null {
  if (!name) return "Enter a name.";
  return name.length > MAX_NAME_LENGTH ? `A name can have at most ${MAX_NAME_LENGTH} characters.` : null;
}

export function passwordError(password: unknown): string | null {
  return typeof password === "string" && password.length >= MIN_PASSWORD_LENGTH
    ? null
    : `The password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
}

/** An address as accounts are stored under, or null when it isn't one. */
export function cleanEmail(email: unknown): string | null {
  const trimmed = typeof email === "string" ? email.trim().toLowerCase() : "";
  return trimmed.length <= 254 && /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+$/.test(trimmed) ? trimmed : null;
}
