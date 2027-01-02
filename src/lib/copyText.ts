/**
 * Copies text. Browsers only offer the clipboard on HTTPS and localhost, and
 * plenty of installs are reached over plain HTTP, so there's an older way too.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Not allowed; try the other way.
  }
  const box = document.createElement("textarea");
  box.value = text;
  box.style.position = "fixed";
  box.style.opacity = "0";
  // Inside an open dialog, which would otherwise take the focus straight back.
  const dialogs = document.querySelectorAll("[role=dialog]");
  (dialogs[dialogs.length - 1] ?? document.body).appendChild(box);
  const focused = document.activeElement as HTMLElement | null;
  box.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    box.remove();
    focused?.focus();
  }
}
