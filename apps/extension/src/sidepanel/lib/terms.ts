import type { TermMeaning } from '@lale/protocol';

export function isUnsourced(term: TermMeaning): boolean {
  return term.origin === 'assumed' || term.origin === 'unconfirmed';
}

/** Says what was looked at, not that the paper defines everything: the model picks which terms to list. */
export function summarizeTerms(terms: TermMeaning[]): string {
  const missing = terms.filter(isUnsourced).length;
  if (missing > 0) return `${missing} of the ${terms.length} terms lale looked at may be undefined.`;
  return terms.length === 1 ? 'lale found a source for the one term it looked at.' : `lale found a source for each of the ${terms.length} terms it looked at.`;
}

export function termSource(term: TermMeaning): string {
  if (term.origin === 'mathlib') return `standard, from Mathlib${term.leanName ? `: ${term.leanName}` : ''}`;
  return term.definedIn ? `your definition ${term.definedIn}` : 'your paper';
}
