/** Whether a caller's value is a CID as callers send them: a digit string. */
export function isCid(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,10}$/.test(value);
}
