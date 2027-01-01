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
