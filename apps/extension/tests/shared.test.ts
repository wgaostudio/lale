import assert from 'node:assert/strict';
import test from 'node:test';
import type { ArgumentStep, ProofArgument, RunEvent } from '@lale/protocol';
import { documentMacros } from '../src/shared/macros.ts';
import { locatePassage } from '../src/shared/passage.ts';
import { compositionUnsettled, currentActivity, isComplete, provedCount, summarizeArgument, viewStep } from '../src/sidepanel/lib/argument.ts';

test('a quoted passage is found whatever its spacing, and by its start when spliced', () => {
  const text = 'Assume not.\n  Then $a_1\\cdots\n a_k$ is zero, which is absurd. Later: so $k = 1$.';
  const at = (passage: string) => { const f = locatePassage(text, passage); return f && text.slice(f.start, f.end); };
  assert.equal(at('Then $a_1\\cdots a_k$ is zero'), 'Then $a_1\\cdots\n a_k$ is zero');
  assert.equal(at('Then $a_1\\cdots a_k$ is zero [...] so $k = 1$'), 'Then $a_1\\cdots\n a_k$ is zero');
  assert.equal(at('Assume not.'), 'Assume not.');
  assert.equal(at('A sentence that is not there'), null);
  assert.equal(at('  '), null);
});

test("the document's own commands are read", () => {
  assert.deepEqual(documentMacros(String.raw`
\newcommand{\GKDim}{\operatorname{GKDim}} % \newcommand{\no}{x}
\renewcommand*\K[1]{\dim_{K}\!#1}
\providecommand{\half}{\frac{1}{2}}
\def\R{\mathbb{R}}
\DeclareMathOperator{\Hom}{Hom} \DeclareMathOperator*{\colim}{colim}
\newcommand{\opt}[2][x]{#1#2}
\newcommand{\broken}{\frac{1}`), {
    '\\GKDim': '\\operatorname{GKDim}', '\\K': '\\dim_{K}\\!#1', '\\half': '\\frac{1}{2}', '\\R': '\\mathbb{R}',
    '\\Hom': '\\operatorname{Hom}', '\\colim': '\\operatorname*{colim}',
  });
});

const step = (idx: number, patch: Partial<ArgumentStep> = {}): ArgumentStep => ({
  idx, claim: '', sourceText: '', status: 'checked', proofStatus: 'proved', closedBy: 'agent', uses: [], cites: [],
  leanStatement: null, backtranslation: null, diagnostics: [], report: null, refutation: null, spentUsd: 0.5, turns: 3, reusedFrom: null, ...patch,
});
const argument = (steps: ArgumentStep[], patch: Partial<ProofArgument> = {}): ProofArgument =>
  ({ steps, citations: [], composition: null, agentSpendUsd: 1, proverModel: 'openai/gpt-6.3-astra', budget: 'standard', ...patch });

test('a step reads as what is known about it, during a check and after', () => {
  const unreached = step(2, { status: 'blocked', proofStatus: 'skipped', diagnostics: ['Not reached: the run stopped before this'] });
  assert.equal(viewStep(unreached, true, null).label, 'waiting');
  assert.equal(viewStep(unreached, true, { stepIdx: 2, label: 'proving', spentUsd: 0 }).label, 'proving');
  assert.equal(viewStep(unreached, false, null).label, 'not reached');

  // Proved by an earlier run and not rechecked: never shown, or counted, as proved.
  const old = step(1, { diagnostics: ['Kept from run r, not rechecked: Stopped'] });
  assert.equal(viewStep(old, false, null).label, 'proved before, not rechecked');
  assert.equal(provedCount(argument([old, step(2)])), 1);

  const capped = step(3, { proofStatus: 'unproved', report: "Not attempted: the run's agent cap of $2.00 is spent ($0.01 left)." });
  assert.deepEqual([viewStep(capped, false, null).tone, viewStep(capped, false, null).explains], ['idle', false]);
  assert.equal(viewStep(step(4, { proofStatus: 'refuted' }), false, null).tone, 'bad');
});

test('running out of budget while combining is not a finding about the proof', () => {
  const composition = { status: 'unproved' as const, conditionalOn: [], closedBy: null, report: null, diagnostics: ['Agent stopped (budget)'] };
  assert.equal(compositionUnsettled(argument([step(1)], { composition })), true);
  assert.equal(isComplete(argument([step(1)], { composition })), false);
  assert.equal(isComplete(argument([step(1)], { composition: { ...composition, status: 'proved' } })), true);
});

test('activity comes from the run asked about, with the spend of the step in progress', () => {
  const event = (auditRunId: string, message: string, payload: unknown): RunEvent =>
    ({ eventId: message, auditRunId, timestamp: '', phase: 'proofSteps', level: 'info', message, payload });
  const events = [
    event('a', 'Step 3: proving', { idx: 3 }),
    event('a', 'Agent (step 3): turn 10, $0.40 spent', { type: 'turn', turn: 10, spentUsd: 0.4 }),
    event('b', 'Step 9: proving', { idx: 9 }),
  ];
  const activity = currentActivity(events, 'a');
  assert.deepEqual(activity, { stepIdx: 3, label: 'proving', spentUsd: 0.4 });
  assert.equal(summarizeArgument(argument([step(1)]), activity), '1 of 1 steps proved · $1.40 on GPT-6.3 Astra');
  assert.equal(currentActivity([...events, event('a', 'Composing the theorem from the proved steps', {})], 'a')?.stepIdx, null);
});
