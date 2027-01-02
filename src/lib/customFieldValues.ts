/** A custom field's stored value is text; an empty multi-select is stored as "[]". */
export function isBlankFieldValue(value: string | null | undefined): boolean {
  const text = (value ?? "").trim();
  return text === "" || text === "[]";
}

export function missingRequiredField<F extends { id: string; required: boolean }>(
  fields: F[],
  values: Record<string, string>
): F | undefined {
  return fields.find((f) => f.required && isBlankFieldValue(values[f.id]));
}

/** What a select or multi-select offers, from its stored options. */
export function parseFieldOptions(optionsStr: string | null | undefined): string[] {
  if (!optionsStr) return [];
  try {
    const parsed = JSON.parse(optionsStr);
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  return optionsStr.split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * A value as a number, kept next to its text so searches can compare it:
 * as text, 9 comes after 10. Null when it isn't one.
 */
export function numberValueOf(value: string): number | null {
  const number = value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
}
