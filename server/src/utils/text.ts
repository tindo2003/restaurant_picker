/**
 * Unicode & Vietnamese diacritic normalization helpers.
 * Ensures "Súp Cua Măng Tây", "sup cua mang tay", and "súp cua" match reliably.
 */
export function normalizeText(input: string): string {
  return input
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s&$]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function canonicalKey(input: string): string {
  return normalizeText(input).replace(/\s+/g, '_');
}

export interface TextVariantMatch {
  variant: string;
  snippet: string;
  price: string | null;
}

const PRICE_REGEX = /\$\s?\d{1,3}(?:\.\d{2})?/;

/**
 * Finds the best matching variant inside raw text (menu HTML, PDF text, or review)
 * using diacritic-insensitive word-boundary matching, returning a clean excerpt and nearby price.
 */
export function findVariantInText(
  rawText: string,
  variants: string[],
): TextVariantMatch | null {
  if (!rawText || variants.length === 0) return null;

  // Prefer longer, more specific variants first (e.g. "crab asparagus soup" before "crab soup")
  const sortedVariants = [...variants]
    .map((v) => v.trim())
    .filter((v) => v.length >= 3)
    .sort((a, b) => b.length - a.length);

  // Split into lines/sentences so excerpts stay tight and readable
  const lines = rawText
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);

  for (const variant of sortedVariants) {
    const normVariant = normalizeText(variant);
    if (!normVariant) continue;
    const escaped = normVariant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`, 'i');

    for (let i = 0; i < lines.length; i++) {
      const normLine = normalizeText(lines[i]);
      if (regex.test(normLine)) {
        // Look at current line and immediate next line for a menu price
        const combined =
          lines[i].length < 90 && lines[i + 1]
            ? `${lines[i]} ${lines[i + 1]}`
            : lines[i];
        const priceMatch = combined.match(PRICE_REGEX);
        const snippet =
          combined.length > 220 ? `${combined.slice(0, 217).trim()}…` : combined;
        return {
          variant,
          snippet,
          price: priceMatch ? priceMatch[0].replace(/\s+/g, '') : null,
        };
      }
    }
  }

  return null;
}

/**
 * Safely extracts the first valid JSON object or array from an LLM response,
 * stripping optional markdown code fences.
 */
export function extractJsonFromText<T>(raw: string): T | null {
  const cleaned = raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Fallback: locate outermost {...} or [...]
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return JSON.parse(cleaned.slice(firstObj, lastObj + 1)) as T;
      } catch {
        // continue
      }
    }
    const firstArr = cleaned.indexOf('[');
    const lastArr = cleaned.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      try {
        return JSON.parse(cleaned.slice(firstArr, lastArr + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}
