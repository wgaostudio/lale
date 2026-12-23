import type { ParsedClaim } from '@lale/document-parser';
import type { TermMeaning } from '@lale/protocol';
import { isUnsourced, summarizeTerms, termSource } from '../lib/terms';
import { LatexInline } from './Latex';

/**
 * Where lale got the meaning of each word and symbol of a claim. A term the
 * paper does not define is the finding, so it is shown in full; the rest are
 * behind a disclosure, for checking that lale read the paper right.
 */

function Unsourced({ term }: { term: TermMeaning }) {
  return (
    <li className="callout" data-tone="warn">
      <div className="callout-body">
        <span className="callout-title">Possibly undefined: <LatexInline source={term.term} /></span>
        <p className="lale-muted">
          {term.origin === 'assumed'
            ? 'lale found no definition with this claim'
            : 'lale took this as defined, but could not find where'}
          {term.leftOpen
            ? ', so its meaning is left open. The Lean statement is about any property by this name.'
            : '. It used this meaning:'}
        </p>
        {term.leftOpen ? null : <pre className="lean-source">{term.lean}</pre>}
        {term.note ? <p className="lale-muted">{term.note}</p> : null}
      </div>
    </li>
  );
}

export function TermsView({
  terms,
  outdated,
  claims,
  onSelect,
  onJump,
}: {
  terms: TermMeaning[];
  /** They are from a check of an earlier text, or the check in progress has not got to them. */
  outdated: boolean;
  claims: ParsedClaim[];
  onSelect: (claimId: string) => void;
  onJump: (quote: string) => void;
}) {
  const unsourced = terms.filter(isUnsourced);
  const sourced = terms.filter((term) => !isUnsourced(term));
  return (
    <div className="terms">
      <p className="lale-muted terms-summary">{outdated ? 'From your last check. ' : ''}{summarizeTerms(terms)}</p>
      {unsourced.length > 0 ? (
        <ul className="terms-unsourced">
          {unsourced.map((term, index) => <Unsourced key={index} term={term} />)}
        </ul>
      ) : null}
      {sourced.length > 0 ? (
        <details className="fold">
          <summary>Where {unsourced.length > 0 ? 'the other meanings' : 'each meaning'} came from</summary>
          <ul className="terms-sourced">
            {sourced.map((term, index) => {
              const source = termSource(term);
              const cited = term.definedIn ? claims.find((claim) => claim.label === term.definedIn) : undefined;
              return (
                <li key={index}>
                  <div className="terms-head">
                    <LatexInline source={term.term} />
                    <span className="lale-muted">{source}</span>
                    {cited ? (
                      <button type="button" className="argument-jump" onClick={() => onSelect(cited.id)}>Open {term.definedIn}</button>
                    ) : term.quote ? (
                      <button type="button" className="argument-jump" title="Select these words in Overleaf" onClick={() => onJump(term.quote!)}>
                        Show in paper
                      </button>
                    ) : null}
                  </div>
                  {term.quote ? <p className="lale-muted terms-quote"><LatexInline source={term.quote} /></p> : null}
                  <code className="lale-mono terms-lean">{term.lean}</code>
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
