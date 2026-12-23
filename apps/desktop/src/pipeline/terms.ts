import type { ParsedClaim, ParsedDocument } from '@lale/document-parser';
import type { LeanConstant } from '@lale/lean-runner';
import type { TermMeaning } from '@lale/protocol';
import type { FormalizedTerm } from '@lale/translator';
import type { NormalizedClaimContext, ResolvedDependency } from './context.js';

// ---------------------------------------------------------------------------
// Where each term's meaning came from
//
// Lean needs a meaning for every word of a claim, so where the paper gives none
// the formalizer has to supply one. It is asked to say so, and to back up any
// other answer: with the paper's words, or with a Lean name. Those are checked
// here, and a term whose source cannot be found is reported like one that has
// none. What this cannot check is that a quote which is there does define the
// term; that stays the model's reading, and the panel shows the quote.
// ---------------------------------------------------------------------------

export interface TermSources {
  context: NormalizedClaimContext;
  doc: ParsedDocument;
  documentText: string;
  /** The Lean the terms are explained in. */
  leanSource: string;
  /** From the statement's certificate; absent when the runner did not report them. */
  constants: LeanConstant[] | undefined;
  /** The Lean statement is an earlier run's, written before any later edits to the text. */
  carriedOver?: boolean;
}

export function isUnsourced(term: TermMeaning): boolean {
  return term.origin === 'assumed' || term.origin === 'unconfirmed';
}

export function resolveTerms(terms: FormalizedTerm[], sources: TermSources): TermMeaning[] {
  return terms.map((entry) => {
    const found = entry.source === 'assumed' ? null : findSource(entry, sources);
    const base = { term: entry.term, lean: entry.lean, quote: null, definedIn: null, leanName: null, leftOpen: false, note: null };
    if (found) return { ...base, ...found };
    return {
      ...base,
      origin: entry.source === 'assumed' ? 'assumed' : 'unconfirmed',
      leftOpen: isLeftOpen(entry.lean, sources.leanSource),
      note: findElsewhere(entry.term, sources),
    };
  });
}

/**
 * Whether a term became a variable of the statement: `tame G`, where the
 * theorem begins `∀ (tame : SimpleGraph V → Prop)`. Such a statement says
 * nothing of what the word means, which the author should not have to spot.
 */
function isLeftOpen(lean: string, leanSource: string): boolean {
  const head = /^[(\s]*(?:fun\s[^=]*=>\s*)?([\p{L}_][\p{L}\p{N}_']*)(?![\p{L}\p{N}_'.])/u.exec(lean)?.[1];
  // The binder's type may contain brackets of its own, one level deep.
  return !!head && new RegExp(`[({]\\s*(?:[^(){}:]*\\s)?${head}(?:\\s[^(){}:]*)?:(?:[^(){}]|\\([^()]*\\))*\\bProp\\s*[)}]`, 'u').test(leanSource);
}

/** One line for the run log. */
export function describeUnsourced(terms: TermMeaning[]): string {
  const names = terms.map((t) => `“${t.term}”`).join(', ');
  const open = terms.filter((t) => t.leftOpen).length;
  const what = open === 0 ? 'chose a meaning' : open === terms.length ? 'left the meaning open' : 'chose a meaning or left it open';
  return `Possibly undefined: ${names}. lale found no definition with this claim and ${what}.`;
}

// ---------------------------------------------------------------------------
// Checking a source the model named
// ---------------------------------------------------------------------------

type Found = Partial<TermMeaning> & Pick<TermMeaning, 'origin'>;

/**
 * Any source that holds up will do, whichever one the model named: a term
 * quoted badly from a definition the claim cites is still defined.
 */
function findSource(entry: FormalizedTerm, sources: TermSources): Found | null {
  return findQuote(entry, sources.context)
    ?? findDependency(entry, sources)
    ?? findInLibrary(entry, sources.constants);
}

function findQuote({ term, quote }: FormalizedTerm, context: NormalizedClaimContext): Found | null {
  if (!quote) return null;
  const read = squash(`${context.statementText}\n${context.ambientContext}`);
  // `\nu` with a lone backslash reaches here as a line break and "u".
  for (const text of new Set([quote, quote.replace(/\n(?=[a-z])/g, '\\n')])) {
    const words = squash(text);
    // Repeating the term is not evidence of what it means.
    if (!words || squash(term).includes(words)) continue;
    if (read.includes(words)) return { origin: 'paper', quote: text };
    const cited = context.resolvedDependencies.find((d) => squash(d.statementText).includes(words));
    if (cited) return { origin: 'paper', quote: text, definedIn: cited.label };
  }
  return null;
}

function findDependency(entry: FormalizedTerm, { context, constants }: TermSources): Found | null {
  for (const name of [entry.name, ...leanNames(entry.lean)]) {
    if (!name) continue;
    if (constants && !constants.some((c) => c.module === null && sameName(c.name, name))) continue;
    const cited = context.resolvedDependencies.find((d) => declares(d, name));
    if (cited) return { origin: 'paper', definedIn: cited.label, leanName: name };
  }
  return null;
}

function findInLibrary(entry: FormalizedTerm, constants: LeanConstant[] | undefined): Found | null {
  // With nothing to check against, the model's word stands: a flag has to mean
  // that something was looked for and not found.
  if (!constants) return entry.source === 'mathlib' ? { origin: 'mathlib', leanName: entry.name } : null;
  // A word said to be defined in the paper, whose quote is not there, is not
  // explained by some library name occurring in its Lean.
  if (entry.source !== 'mathlib') return null;
  // Short of the name asked for, only what the Lean term starts with says what
  // it is: `Fin n → A` contains library names and is no one's definition.
  const head = /^\(?([\p{L}_][\p{L}\p{N}_'.]*)(?!.*→)/u.exec(entry.lean)?.[1];
  for (const name of [entry.name, head]) {
    const constant = name && constants.find((c) => c.module !== null && sameName(c.name, name));
    if (constant) return { origin: 'mathlib', leanName: constant.name };
  }
  return null;
}

/** Identifiers in a Lean term that could name a declaration, leaving out short bound variables. */
function leanNames(lean: string): string[] {
  return (lean.match(/[\p{L}_][\p{L}\p{N}_'.]*/gu) ?? []).filter((name) => name.length >= 3);
}

function sameName(full: string, name: string): boolean {
  return full === name || full.endsWith(`.${name}`);
}

function declares(dependency: ResolvedDependency, name: string): boolean {
  const last = name.split('.').at(-1)!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `\\b(?:def|abbrev|structure|class|inductive|theorem|lemma)\\s+(?:[\\p{L}\\p{N}_'.]+\\.)?${last}(?![\\p{L}\\p{N}_'])`, 'u',
  ).test(dependency.leanDeclaration ?? '');
}

/** Letters and digits only, so spacing, `$` and emphasis do not matter when looking for a quote. */
function squash(text: string): string {
  return stripMarkup(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function stripMarkup(text: string): string {
  return text.replace(/\\(?:emph|text(?:bf|it|sl|sc|rm)?|math(?:rm|it|bf)|operatorname\*?|left|right|label\{[^}]*\})(?![A-Za-z])/g, '');
}

// ---------------------------------------------------------------------------
// Looking for the definition elsewhere in the paper
//
// The formalizer sees the claim, the prose leading up to it and what it cites.
// A definition anywhere else was missed by lale, not by the author, so before
// calling a term undefined say where it may be.
// ---------------------------------------------------------------------------

function findElsewhere(term: string, sources: TermSources): string | null {
  const { context, doc, carriedOver } = sources;
  const mentions = mentionPattern(term);
  if (!mentions) return null;
  const cited = new Set(context.resolvedDependencies.map((d) => d.label));

  for (const claim of doc.claims) {
    if (claim.kind !== 'definition' || claim.id === context.targetClaimId || !definesTerm(claim, term, mentions)) continue;
    if (claim.label && cited.has(claim.label)) {
      if (carriedOver) return `“${claim.label}” may define it, but this Lean statement is from an earlier check. Start over to use it.`;
      continue;
    }
    return claim.label
      ? `“${claim.label}” may define it, but this claim doesn’t cite it. Add \\ref{${claim.label}} to the claim so lale uses it.`
      : `The definition at line ${claim.startLine} may define it. Give it a \\label and cite it in this claim so lale uses it.`;
  }

  const line = findDefiningLine(mentions, sources);
  if (line === null) return null;
  return carriedOver
    ? `Line ${line} may define it, but this Lean statement is from an earlier check. Start over to use it.`
    : `Line ${line} may define it, but it is too far from this claim for lale to have read it. Put it in a definition and cite that here.`;
}

/** What a paper sets in italics in a definition is what it defines. */
const EMPHASIS = /\\(?:emph|textit|textbf|textsl|defn|term)\s*\{([^{}]*)\}/g;
const DEFINING = /\\(?:emph|textit|textbf|textsl|defn|term)\b|\b(?:call(?:ed)?|say|said to be|defin(?:e|es|ed|ing)|denot\w*|means?|stands? for|write)\b|:=|\\coloneqq/i;

function definesTerm(claim: ParsedClaim, term: string, mentions: RegExp): boolean {
  const emphasized = [...claim.body.matchAll(EMPHASIS)].map((m) => plain(m[1]!).trim());
  if (claim.title) emphasized.push(plain(claim.title).trim());
  if (emphasized.length === 0) return mentions.test(plain(claim.statement));
  // A definition of "tame" is one of "tame graph". One of "graph" is not.
  const words = plain(term).toLowerCase();
  return emphasized.some((phrase) => mentions.test(phrase)
    || (phrase.length >= 4 && ` ${words}`.includes(` ${phrase.toLowerCase()} `)));
}

function findDefiningLine(mentions: RegExp, { context, doc, documentText, carriedOver }: TermSources): number | null {
  const read = squash(`${context.statementText}\n${context.ambientContext}`);
  // Blanked, not cut, so that offsets still give line numbers.
  const blank = (span: string): string => ' '.repeat(span.length);
  let text = documentText.replace(/(?<!\\)%[^\n]*/g, blank);
  // A definition comes before its use, and a proof's notation is its own.
  const end = doc.claims.find((c) => c.id === context.targetClaimId)?.startOffset ?? text.length;
  for (const claim of doc.claims) {
    const span = claim.kind === 'definition' ? claim : claim.proof;
    if (span) text = text.slice(0, span.startOffset) + blank(text.slice(span.startOffset, span.endOffset)) + text.slice(span.endOffset);
  }
  const start = Math.max(0, text.indexOf('\\begin{document}'));

  for (const match of text.slice(start, end).matchAll(/(?:(?![.!?]\s|\n\s*\n)[\s\S])+/g)) {
    const at = start + match.index;
    const sentence = match[0];
    const defining = DEFINING.exec(sentence);
    if (!defining || !mentions.test(plain(sentence))) continue;
    if (!carriedOver && read.includes(squash(sentence))) continue;
    return documentText.slice(0, at + defining.index).split('\n').length;
  }
  return null;
}

/** Text as a reader would search it: no markup or math delimiters, single spaces, one kind of dash. */
function plain(text: string): string {
  return stripMarkup(text).replace(/[{}$~]|\\[()[\]]/g, ' ').replace(/[-–—]+/g, '-').replace(/\s+/g, ' ');
}

/**
 * Finds the term itself in text. Models describe as they list ("the generators
 * of A over K"), so a phrase is cut back to its head noun and qualifiers, and
 * a symbol has to occur as it is written.
 */
function mentionPattern(term: string): RegExp | null {
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const text = plain(term).replace(/\([^)]*\s[^)]*\)/g, ' ').trim();
  if (/^[\p{L}\s'-]+$/u.test(text) && /\p{L}{3}/u.test(text)) {
    const head = text
      .replace(/^(?:an?|the)\s+/i, '')
      .split(/\s+(?:of|over|for|on|in|with|as|is|are|that|to|from)\s+/i)[0]!
      .trim();
    if (head.replace(/[^\p{L}]/gu, '').length < 4) return null;
    return new RegExp(`(?<![\\p{L}-])${escape(head).replace(/ /g, '[ -]')}(?:e?s)?(?![\\p{L}])`, 'iu');
  }
  const symbol = text.replace(/\s+/g, '');
  if (symbol.length < 3 || /\p{L}{4}/u.test(symbol.replace(/\\[A-Za-z]+/g, ''))) return null;
  return new RegExp(`(?<![\\p{L}\\\\])${[...symbol].map(escape).join('\\s*')}(?![\\p{L}\\p{N}])`, 'u');
}
