const MIN_PASSAGE_CHARS = 12;

/**
 * Finds a quoted passage in the text, as offsets into it. Quotes come from a
 * model reading the proof: spacing can differ, and a quote can be spliced from
 * separate sentences. So whitespace is ignored, and when the whole quote is
 * not there the longest start of it that is counts.
 */
export function locatePassage(text: string, passage: string): { start: number; end: number } | null {
  const offsets: number[] = [];
  let packed = '';
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i]!)) continue;
    packed += text[i];
    offsets.push(i);
  }
  const wanted = passage.replace(/\s+/g, '');
  if (!wanted) return null;

  // Every start of a passage that occurs also occurs, so bisect on its length.
  let low = 0;
  let high = wanted.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (packed.includes(wanted.slice(0, middle))) low = middle;
    else high = middle - 1;
  }
  if (low < Math.min(MIN_PASSAGE_CHARS, wanted.length)) return null;
  const at = packed.indexOf(wanted.slice(0, low));
  return { start: offsets[at]!, end: offsets[at + low - 1]! + 1 };
}
