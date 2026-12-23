import type { ArgumentCitation, ArgumentStep, ProofArgument } from '@lale/protocol';
import { Panel, Pill, Status, type Tone } from '@lale/ui';
import {
  compositionUnsettled,
  formatUsd,
  stoppedAtCap,
  summarizeArgument,
  viewStep,
  type Activity,
} from '../lib/argument';
import { LatexBlock, LatexInline } from './Latex';

/**
 * The author's argument as Check proof steps found it: which steps held, which
 * did not and why, what was assumed from the literature, and whether the
 * steps reach the theorem. It fills in while the check runs. The gap report is the point of the whole mode, so
 * it is shown in full, not behind a disclosure.
 */

function citationTone(citation: ArgumentCitation): Tone {
  if (citation.status === 'discharged') return 'ok';
  if (citation.status === 'assumed') return 'warn';
  return 'bad';
}

const CITATION_LABEL: Record<ArgumentCitation['status'], string> = {
  assumed: 'assumed',
  discharged: 'proved',
  rejected: 'rejected',
  unstated: 'could not be stated',
};

function LeanDetails({ title, source, backtranslation }: { title: string; source: string | null; backtranslation: string | null }) {
  if (!source && !backtranslation) return null;
  return (
    <details className="argument-details">
      <summary>{title}</summary>
      {backtranslation ? <p className="lale-muted">Reads back as: {backtranslation}</p> : null}
      {source ? <pre className="lean-source">{source}</pre> : null}
    </details>
  );
}

function StepItem({
  step,
  citations,
  live,
  activity,
  onJump,
}: {
  step: ArgumentStep;
  citations: ArgumentCitation[];
  live: boolean;
  activity: Activity | null;
  onJump: (passage: string) => void;
}) {
  const cited = step.cites.map((i) => citations.find((c) => c.idx === i)).filter((c): c is ArgumentCitation => c !== undefined);
  const view = viewStep(step, live, activity);
  return (
    <li className="argument-step">
      <div className="argument-step-head">
        <span className="argument-index lale-mono">{step.idx}</span>
        <Status tone={view.tone} pulse={view.pulse}>{view.label}</Status>
        {view.tone === 'ok' && step.closedBy && step.closedBy !== 'agent' ? (
          <span className="lale-muted">by <span className="lale-mono">{step.closedBy}</span></span>
        ) : null}
        {step.reusedFrom && view.tone === 'ok' ? (
          <span className="lale-muted" title="Proved in an earlier check. Lean rechecked it in this one.">kept from last check</span>
        ) : null}
        {step.uses.length ? <span className="lale-muted">uses {step.uses.join(', ')}</span> : null}
        {cited.map((c) => (
          <Pill key={c.idx} title={c.statement}>cites <LatexInline source={c.name} /></Pill>
        ))}
        {step.turns && step.spentUsd ? <span className="lale-muted">{formatUsd(step.spentUsd)}</span> : null}
        <button type="button" className="argument-jump" title="Select this passage in Overleaf" onClick={() => onJump(step.sourceText)}>
          Show in paper
        </button>
      </div>
      <LatexBlock source={step.claim} />
      {view.explains && step.report ? (
        <div className="callout" data-tone={step.proofStatus === 'refuted' ? 'bad' : 'warn'}>
          <div className="callout-body">
            <span className="callout-title">
              {step.proofStatus === 'refuted' ? 'This step is false: Lean checked a counterexample' : 'What the prover found'}
            </span>
            <p>{step.report}</p>
          </div>
        </div>
      ) : null}
      {view.explains && !step.report && step.diagnostics.length ? (
        <p className="lale-muted argument-diagnostic">{step.diagnostics[0]}</p>
      ) : null}
      <LeanDetails title="Lean statement" source={step.leanStatement} backtranslation={step.backtranslation} />
      {step.refutation ? <LeanDetails title="Lean counterexample" source={step.refutation} backtranslation={null} /> : null}
    </li>
  );
}

export function ArgumentView({
  argument,
  live,
  activity,
  onJump,
}: {
  argument: ProofArgument;
  live: boolean;
  activity: Activity | null;
  onJump: (passage: string) => void;
}) {
  const composition = argument.composition;
  const unsettled = compositionUnsettled(argument);
  return (
    <div className="argument">
      <p className="lale-muted argument-summary" aria-live="polite">{summarizeArgument(argument, activity)}</p>

      {!live && stoppedAtCap(argument) ? (
        <div className="callout">
          <div className="callout-body">
            <span className="callout-title">The spending limit was reached</span>
            <p className="lale-muted">The steps marked “not attempted” were left for later. Continue the check to go on from here.</p>
          </div>
        </div>
      ) : null}

      <ol className="argument-steps">
        {argument.steps.map((step) => (
          <StepItem key={step.idx} step={step} citations={argument.citations} live={live} activity={activity} onJump={onJump} />
        ))}
      </ol>

      {live && activity?.stepIdx === null ? (
        <div className="callout">
          <div className="callout-body">
            <Status tone="warn" pulse>combining the steps</Status>
            <p className="lale-muted">Every step is proved. Checking that together they give the theorem.</p>
          </div>
        </div>
      ) : null}

      {composition && composition.status !== 'skipped' ? (
        <div className="callout" data-tone={composition.status === 'proved' ? 'ok' : unsettled ? 'warn' : 'bad'}>
          <div className="callout-body">
            <span className="callout-title">
              {composition.status === 'proved'
                ? composition.conditionalOn.length
                  ? 'The steps give the theorem, assuming the cited results below'
                  : 'The steps give the theorem'
                : unsettled
                  ? 'Every step holds, but the budget ran out while combining them'
                  : "The steps don't give the theorem"}
            </span>
            {unsettled ? (
              <p className="lale-muted">This says nothing about your proof yet. Continue the check to settle it.</p>
            ) : composition.status !== 'proved' && (composition.report ?? composition.diagnostics[0]) ? (
              <p>{composition.report ?? composition.diagnostics[0]}</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {argument.citations.length ? (
        <>
          <span className="lale-label argument-label">Cited results</span>
          <Panel>
            <ul className="argument-citations">
              {argument.citations.map((citation) => (
                <li key={citation.idx}>
                  <div className="argument-step-head">
                    <span className="argument-citation-name"><LatexInline source={citation.name} /></span>
                    <Status tone={citationTone(citation)}>{CITATION_LABEL[citation.status]}</Status>
                  </div>
                  <LatexBlock source={citation.statement} />
                  <p className="lale-muted">{citation.reason}</p>
                  <LeanDetails title="Lean statement" source={citation.leanSource} backtranslation={citation.backtranslation} />
                </li>
              ))}
            </ul>
          </Panel>
          {argument.citations.some((c) => c.status === 'assumed') ? (
            <p className="lale-muted advisory-note">
              Assumed results are checked against your wording and for easy contradictions, not proved.
              Check that each Lean statement says no more than the source you cite.
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
