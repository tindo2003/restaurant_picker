export function parseStrictPositiveIntOpt(
  val: string | undefined,
  flagName: string,
): number | undefined {
  if (val === undefined) return undefined;
  const trimmed = val.trim();
  const n = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(n) || n < 1) {
    throw new Error(
      `Invalid value "${val}" for ${flagName}: expected a positive integer (>= 1).`,
    );
  }
  return n;
}

export function parseStrictNonNegIntOpt(
  val: string | undefined,
  flagName: string,
): number | undefined {
  if (val === undefined) return undefined;
  const trimmed = val.trim();
  const n = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(
      `Invalid value "${val}" for ${flagName}: expected a non-negative integer (>= 0).`,
    );
  }
  return n;
}

export function parseStrictNonNegFloatOpt(
  val: string | undefined,
  flagName: string,
): number | undefined {
  if (val === undefined) return undefined;
  const trimmed = val.trim();
  const n = Number(trimmed);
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
