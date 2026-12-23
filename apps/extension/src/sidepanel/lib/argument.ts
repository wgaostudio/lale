/** Reading a Check proof steps result, finished or still being filled in. */
import type { ArgumentStep, ProofArgument, RunEvent } from '@lale/protocol';
import type { Tone } from '@lale/ui';

export function modelLabel(modelId: string | null): string | null {
  if (!modelId) return null;
  if (modelId === 'openai/gpt-6.3-astra') return 'GPT-6.3 Astra';
  if (modelId === 'openai/gpt-6.2-astra') return 'GPT-6.2 Astra';
  if (modelId === 'anthropic/claude-fable-5.2') return 'Claude Fable 5.2';
  return modelId;
}

export function formatUsd(amount: number): string {
  return amount >= 0.01 || amount === 0 ? `$${amount.toFixed(2)}` : `$${amount.toFixed(4)}`;
}

/** What a running check is doing now, from its events: the results are saved only between steps. */
export interface Activity {
  /** Null while the steps are being combined. */
  stepIdx: number | null;
  label: string;
  /** What the prover has spent on this step so far, not yet in the run's total. */
  spentUsd: number;
}

export function currentActivity(events: RunEvent[], runId: string): Activity | null {
  let spentUsd: number | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.auditRunId !== runId || event.phase !== 'proofSteps') continue;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (payload['type'] === 'turn' && spentUsd === null && typeof payload['spentUsd'] === 'number') spentUsd = payload['spentUsd'];
    if (payload['type'] === 'stop') spentUsd = 0;
    if (event.message.startsWith('Composing the theorem')) return { stepIdx: null, label: 'combining the steps', spentUsd: spentUsd ?? 0 };
    if (typeof payload['idx'] !== 'number') continue;
    const label = /: (proving|continuing)/.test(event.message) ? 'proving'
      : /: stating/.test(event.message) ? 'stating in Lean' : 'rechecking';
    return { stepIdx: payload['idx'], label, spentUsd: spentUsd ?? 0 };
  }
  return null;
}

// The desktop writes these reasons into a step's diagnostics and report.
const has = (step: ArgumentStep, start: string): boolean => step.diagnostics.some((d) => d.startsWith(start));

/** Carried from an earlier run that this one stopped before rechecking. */
const notRechecked = (step: ArgumentStep): boolean => has(step, 'Kept from run');

export const isProved = (step: ArgumentStep): boolean =>
  step.status === 'checked' && step.proofStatus === 'proved' && !notRechecked(step);

export const provedCount = (argument: ProofArgument): number => argument.steps.filter(isProved).length;

/** Proved now or before: what a continued run does not pay to prove again. */
export const keepableCount = (argument: ProofArgument): number =>
  argument.steps.filter((s) => s.status === 'checked' && s.proofStatus === 'proved').length;

export const isComplete = (argument: ProofArgument): boolean =>
  argument.composition?.status === 'proved' && argument.steps.every(isProved);

export interface StepView {
  tone: Tone;
  label: string;
  pulse: boolean;
  /** Whether the step's report or first diagnostic says something about the author's proof. */
  explains: boolean;
}

export function viewStep(step: ArgumentStep, live: boolean, activity: Activity | null): StepView {
  const quiet = (label: string): StepView => ({ tone: 'idle', label, pulse: false, explains: false });
  if (isProved(step)) return { tone: 'ok', label: 'proved', pulse: false, explains: false };
  if (live && activity?.stepIdx === step.idx) return { tone: 'warn', label: activity.label, pulse: true, explains: false };
  if (step.proofStatus === 'refuted') return { tone: 'bad', label: 'false', pulse: false, explains: true };
  if (notRechecked(step)) return quiet(step.proofStatus === 'proved' ? 'proved before, not rechecked' : 'not reached');
  if (has(step, 'Not reached:')) return quiet(live ? 'waiting' : 'not reached');
  if (has(step, 'Proof cut short:')) return quiet(live ? 'waiting' : 'unfinished');
  if (step.report?.startsWith('Not attempted:')) return quiet('not attempted');
  if (step.status !== 'checked') {
    return { tone: 'bad', label: step.status === 'blocked' ? 'could not be checked' : 'could not be stated', pulse: false, explains: true };
  }
  if (step.proofStatus === 'skipped') return { tone: 'idle', label: 'not attempted', pulse: false, explains: true };
  return { tone: 'warn', label: 'not proved', pulse: false, explains: true };
}

/** The steps hold but combining them ran out of budget: no finding about the proof. */
export const compositionUnsettled = (argument: ProofArgument): boolean =>
  argument.composition?.status === 'unproved' && argument.composition.diagnostics.some((d) => d.includes('(budget)'));

export const stoppedAtCap = (argument: ProofArgument): boolean =>
  argument.steps.some((s) => s.report?.startsWith('Not attempted:'));

export function summarizeArgument(argument: ProofArgument, activity: Activity | null = null): string {
  const parts = [`${provedCount(argument)} of ${argument.steps.length} steps proved`];
  const refuted = argument.steps.filter((s) => s.proofStatus === 'refuted').length;
  if (refuted) parts.push(`${refuted} shown false in Lean`);
  const assumed = argument.citations.filter((c) => c.status === 'assumed').length;
  if (assumed) parts.push(`${assumed} cited result${assumed === 1 ? '' : 's'} assumed`);
  const spent = argument.agentSpendUsd + (activity?.spentUsd ?? 0);
  if (spent > 0) {
    const model = modelLabel(argument.proverModel);
    parts.push(`${formatUsd(spent)}${model ? ` on ${model}` : ''}`);
  }
  return parts.join(' · ');
}
