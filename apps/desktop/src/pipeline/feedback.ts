// ---------------------------------------------------------------------------
// Lean diagnostics fed back to a model on retry
//
// A retry prompt quotes what Lean said. Lean can say a great deal — one check
// printed a megabyte — and a prompt that size cannot fit the run's token
// budget, so the retry fails with "budget exhausted" instead of a repair. The
// first lines carry the errors a model can act on; the cap keeps those and
// says how much was left out.
// ---------------------------------------------------------------------------

export const MAX_DIAGNOSTIC_CHARS = 4_000;
export const MAX_FEEDBACK_CHARS = 16_000;

export function capDiagnostics(
  diagnostics: string[],
  perDiagnostic = MAX_DIAGNOSTIC_CHARS,
  total = MAX_FEEDBACK_CHARS,
): string {
  const kept: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const diagnostic of diagnostics) {
    const line = diagnostic.length > perDiagnostic
      ? `${diagnostic.slice(0, perDiagnostic)} … [${diagnostic.length - perDiagnostic} more characters omitted]`
      : diagnostic;
    if (used + line.length > total) {
      omitted += 1;
      continue;
    }
    kept.push(line);
    used += line.length + 1;
  }
  if (omitted > 0) kept.push(`[${omitted} more diagnostic${omitted === 1 ? '' : 's'} omitted]`);
  return kept.join('\n');
}
