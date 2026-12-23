import type { ParsedClaim } from '@lale/document-parser';
import type { ProverOptions, VerificationMode } from '@lale/protocol';
import { Button, Panel, Pill, Section, Status } from '@lale/ui';
import type { ExtensionState } from '../../shared/messages';
import { ArgumentView } from '../components/ArgumentView';
import { Callout } from '../components/Callout';
import { InformalAudit } from '../components/InformalAudit';
import { LatexBlock } from '../components/Latex';
import { TermsView } from '../components/TermsView';
import { TopBar } from '../components/TopBar';
import { UpstreamPlan } from '../components/UpstreamPlan';
import { currentActivity, formatUsd, isComplete, keepableCount, modelLabel } from '../lib/argument';
import {
  blockedReason,
  capitalize,
  findRuntime,
  formatDocumentItemStatus,
  formatRunEventLine,
  formatRuntimeStage,
  isRunning,
  isVerifiableClaim,
  shortLabel,
  shownStatus,
  statusTone,
} from '../lib/status';

/** What a check can cost, said next to the button that starts it. */
function costHint(prover: ProverOptions, defaultModelId: string | null): string {
  const model = modelLabel(prover.model ?? defaultModelId);
  const step = prover.stepCeilingUsd ?? (prover.budget === 'hard' ? 25 : 2);
  return `Proving costs up to ${formatUsd(step)} a step, `
    + (prover.runCapUsd ? `${formatUsd(prover.runCapUsd)} in all` : 'with no limit in all')
    + `${model ? `, on ${model}` : ''}.`;
}

export function ClaimDetail({
  claim,
  state,
  onBack,
  onSelect,
  onVerify,
  onStop,
  onJumpToSource,
  onOpenSettings,
  onAcknowledge,
}: {
  claim: ParsedClaim;
  state: ExtensionState;
  onBack: () => void;
  onSelect: (claimId: string) => void;
  onVerify: (claimId: string, mode: VerificationMode, resumeFromRunId?: string) => void;
  onStop: (runId: string) => void;
  onJumpToSource: (claimId: string, passage?: string, anywhere?: boolean) => void;
  onOpenSettings: () => void;
  onAcknowledge: (runId: string, reason: string) => void;
}) {
  const verifiable = isVerifiableClaim(claim);
  const runtime = findRuntime(state, claim.id);
  const status = shownStatus(runtime);

  const checking = isRunning(status);
  const runId = runtime?.runId ?? null;
  const events = state.latestRunEvents.filter((event) => event.auditRunId === runId);
  const activity = checking && runId ? currentActivity(events, runId) : null;
  const stopping = runId !== null && state.stoppingRunId === runId;
  const isInformalPaused = state.informalAudit?.claimId === claim.id && state.informalAudit.paused;
  const reason = blockedReason(state, runtime);

  // While a new check starts, the last one's steps stay up until it has its own.
  const shown = state.arguments[claim.id] ?? null;
  const live = checking && shown?.runId === runId;
  const resumable = shown && claim.proof && (status === 'stale' || !isComplete(shown.argument)) ? shown : null;
  const terms = state.terms[claim.id] ?? null;
  const kept = resumable ? keepableCount(resumable.argument) : 0;

  return (
    <>
      <TopBar
        title={shortLabel(claim)}
        actions={
          <Button variant="quiet" onClick={onBack}>
            ← Back
          </Button>
        }
      />

      <div className="detail-meta">
        <Pill>{claim.kind}</Pill>
        <span className="lale-muted">line {claim.startLine}</span>
        <Status tone={statusTone(status)} pulse={isRunning(status)}>
          {formatDocumentItemStatus(claim, status)}
        </Status>
      </div>
      <p className="lale-muted detail-stage">{formatRuntimeStage(claim, runtime)}</p>

      {state.startError?.claimId === claim.id && (
        <Callout tone="bad" title="The check did not start" body={state.startError.message} />
      )}
      {state.error && <Callout tone="bad" title="Error" body={state.error} />}
      {reason && <Callout tone="warn" title="Why it stopped" body={reason} />}

      <div className="detail-actions">
        <div className="actions">
          <Button variant="quiet" onClick={() => onJumpToSource(claim.id)}>
            Show in paper
          </Button>
          {checking ? (
            <Button disabled={!runId || stopping} onClick={() => runId && onStop(runId)}>
              {stopping ? 'Stopping…' : 'Stop'}
            </Button>
          ) : verifiable ? (
            <>
              {/* Statement only: cheap, and enough to surface an ambiguous claim. */}
              <Button variant={claim.proof ? 'quiet' : 'primary'} onClick={() => onVerify(claim.id, 'formalizeOnly')}>
                Formalize only
              </Button>
              {resumable && (
                <Button variant="quiet" onClick={() => onVerify(claim.id, 'proofSkeleton')}>
                  Start over
                </Button>
              )}
              {claim.proof && (
                <Button variant="primary" onClick={() => onVerify(claim.id, 'proofSkeleton', resumable?.runId)}>
                  {resumable ? (status === 'stale' ? 'Check changes' : 'Continue check') : shown ? 'Check again' : 'Check proof steps'}
                </Button>
              )}
            </>
          ) : (
            <Button variant="primary" onClick={() => onVerify(claim.id, 'formalizeOnly')}>
              Formalize
            </Button>
          )}
        </div>
        {stopping ? (
          <p className="lale-muted actions-hint">
            Waiting for the model request in progress, which is already paid for. Finished steps are saved.
          </p>
        ) : !checking && claim.proof && verifiable ? (
          <p className="lale-muted actions-hint">
            {kept > 0
              ? status === 'stale'
                // How many the edit touched is known only once the proof is split again.
                ? 'Keeps the proved steps you haven’t changed, once Lean rechecks them. '
                : `Keeps the ${kept === 1 ? 'proved step' : `${kept} proved steps`}, once Lean rechecks ${kept === 1 ? 'it' : 'them'}. `
              : ''}
            {costHint(state.proverPreferences, state.proposerConfig?.modelId ?? null)}{' '}
            <button type="button" className="argument-jump" onClick={onOpenSettings}>Change</button>
          </p>
        ) : !checking && verifiable ? (
          <p className="lale-muted actions-hint">
            To check a proof, write it in a proof environment right after this claim.
          </p>
        ) : null}
      </div>

      <Section label={claim.kind === 'definition' ? 'Definition' : 'Statement'}>
        <LatexBlock source={claim.statement} />
      </Section>

      {terms && (
        <Section label="Terms">
          <TermsView
            terms={terms.terms}
            outdated={status === 'stale' || (checking && terms.runId !== runId)}
            claims={state.parsedDocument?.claims ?? []}
            onSelect={onSelect}
            onJump={(quote) => onJumpToSource(claim.id, quote, true)}
          />
        </Section>
      )}

      {verifiable && shown && (
        <Section label={checking && !live ? 'Your last check' : 'Your proof, step by step'}>
          <ArgumentView
            argument={shown.argument}
            live={live}
            activity={live ? activity : null}
            onJump={(passage) => onJumpToSource(claim.id, passage)}
          />
        </Section>
      )}

      {verifiable ? (
        <Section label="Proof">
          {shown && claim.proof ? (
            <details className="fold">
              <summary>Show the whole proof</summary>
              <LatexBlock source={claim.proof.text} />
            </details>
          ) : (
            <LatexBlock source={claim.proof?.text ?? 'No adjacent proof block detected.'} />
          )}
        </Section>
      ) : (
        <Section label="Formalization">
          <p className="lale-muted">
            {capitalize(claim.kind)} entries need faithful Lean declarations for downstream
            verification; no proof block is expected.
          </p>
        </Section>
      )}

      <Section label="Required upstream claims">
        <UpstreamPlan claim={claim} state={state} onSelect={onSelect} />
      </Section>

      <Section label="Downstream">
        {claim.dependents.length === 0 ? (
          <p className="lale-muted">Nothing depends on this claim.</p>
        ) : (
          <ul className="label-list">
            {claim.dependents.map((label) => (
              <li key={label} className="lale-mono">
                {label}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {verifiable && state.informalAudit?.claimId === claim.id && (
        <Section label="Informal advisory">
          <InformalAudit
            audit={state.informalAudit}
            claimId={claim.id}
            onAcknowledge={onAcknowledge}
          />
        </Section>
      )}

      {events.length > 0 && (
        <Section label={isInformalPaused ? 'Check paused' : checking ? 'Check in progress' : 'Last check'}>
          <details className="fold">
            <summary>Run log</summary>
            <Panel>
              <pre className="run-log">{events.map(formatRunEventLine).join('\n')}</pre>
            </Panel>
          </details>
        </Section>
      )}
    </>
  );
}
