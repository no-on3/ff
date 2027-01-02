/** A value as a form shows it in JSON, '' for none. */
export const jsonText = (value: Record<string, unknown> | null): string => (value ? JSON.stringify(value, null, 2) : '');

/** The JSON object a form holds: null when it is empty, undefined when it holds anything else. */
export function jsonObject(text: string): Record<string, unknown> | null | undefined {
  if (text.trim() === '') return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The access policy a form holds, SQS's or SNS's: none when empty, undefined when it isn't a JSON object with a Statement. */
export function policyFrom(text: string): Record<string, unknown> | null | undefined {
  const policy = jsonObject(text);
  return policy && !('Statement' in policy) ? undefined : policy;
}
