export type StrictNumericKind =
  | 'positive_int'
  | 'nonneg_int'
  | 'nonneg_float';

export function parseStrictNumericOpt(
  val: string | undefined,
  flagName: string,
  kind: StrictNumericKind,
): number | undefined {
  if (val === undefined) return undefined;
  const trimmed = val.trim();
  const n = Number(trimmed);

  if (kind === 'positive_int') {
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(n) || n < 1) {
      throw new Error(
        `Invalid value "${val}" for ${flagName}: expected a positive integer (>= 1).`,
      );
    }
    return n;
  }

  if (kind === 'nonneg_int') {
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(n) || n < 0) {
      throw new Error(
        `Invalid value "${val}" for ${flagName}: expected a non-negative integer (>= 0).`,
      );
    }
    return n;
  }

  if (
    trimmed === '' ||
    !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed) ||
    !Number.isFinite(n) ||
    n < 0
  ) {
    throw new Error(
      `Invalid value "${val}" for ${flagName}: expected a non-negative number (>= 0).`,
    );
  }
  return n;
}
