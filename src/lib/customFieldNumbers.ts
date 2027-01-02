import prisma from "@/lib/db";
import { numberValueOf } from "@/lib/customFieldValues";

/**
 * Give number fields' values the number searches compare by, where it's
 * missing: values from before 0.50.0, and those of a field that has just
 * become a number field.
 */
export async function fillNumberValues(): Promise<void> {
  const missing = { numberValue: null, customField: { type: "NUMBER" } };
  const values = await prisma.customFieldValue.findMany({ where: missing, distinct: ["value"], select: { value: true } });
  for (const { value } of values) {
    const numberValue = numberValueOf(value);
    if (numberValue === null) continue;
    await prisma.customFieldValue.updateMany({ where: { ...missing, value }, data: { numberValue } });
  }
}
