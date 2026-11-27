// A shim's `description` — one plain-English line saying what it does for the
// person ("Hides posts under 100 points"), shown under its name wherever shims
// are listed. Distinct from `intent`, the longer statement of purpose that
// leads authoring and repair turns: the description is for people, the intent
// for the model.

// A list row's second line: one short sentence. Longer text is cut at a word
// boundary with an ellipsis rather than rejected, so an authored value always lands.
export const MAX_DESCRIPTION_CHARS = 120;
const ELLIPSIS = '…';

// Coerce an authored description into its stored form: one line (any run of
// whitespace, newlines included, becomes a single space), trimmed, capped.
// Free prose, so this never throws: a non-string or empty value clears the
// field (returns undefined).
export function normalizeDescription(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const line = raw.replace(/\s+/g, ' ').trim();
  if (!line) return undefined;
  const chars = Array.from(line);
  if (chars.length <= MAX_DESCRIPTION_CHARS) return line;
  const kept = chars.slice(0, MAX_DESCRIPTION_CHARS - ELLIPSIS.length).join('');
  // Cut back to the last whole word when one ends reasonably late.
  const space = kept.lastIndexOf(' ');
  const cut = space >= MAX_DESCRIPTION_CHARS / 2 ? kept.slice(0, space) : kept;
  return `${cut.replace(/[\s.,;:–—-]+$/u, '')}${ELLIPSIS}`;
}
