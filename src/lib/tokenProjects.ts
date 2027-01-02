/** The projects an access token is limited to, for showing: "APOLLO and GEMINI". */
export function tokenProjectNames(stored: string, projects: { id: string; key: string }[]): string {
  let ids: string[];
  try {
    ids = JSON.parse(stored);
  } catch {
    ids = [];
  }
  const keys = ids.map((id) => projects.find((p) => p.id === id)?.key).filter((key): key is string => !!key);
  // Deleted, archived, or no longer shared with its owner.
  const others = ids.length - keys.length;
  if (others > 0) keys.push(others === 1 ? "1 other project" : `${others} other projects`);
  return keys.length ? new Intl.ListFormat("en").format(keys) : "no projects";
}
