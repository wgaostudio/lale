import assert from 'node:assert/strict';
import test from 'node:test';
import { containsObligation, scanTrustViolations, type LeanCheckOptions, type LeanCheckResult, type LeanRunner } from '@lale/lean-runner';
import { BudgetExceededError, ModelUnavailableError, type ChatMessage, type ModelClient } from '@lale/translator';
import { checkProofSkeleton, citedClaim, matchPriorSteps, ProofStepsInterruptedError, withPremises, type ProofSkeletonOptions } from '../src/pipeline/proof-steps.js';
import type { NormalizedClaimContext, ResolvedDependency } from '../src/pipeline/context.js';
import { TACTIC_LADDER } from '../src/pipeline/tactics.js';
import { composeLeanFile } from '../src/pipeline/formalize.js';

// The author-steps pipeline end to end, with every model and Lean faked:
// segmentation, citation and step statements, back-translation, the agent's
// tool calls, and Lean's verdicts are all scripted. What is under test is the
// orchestration — what gets frozen, assumed, proved, and composed.

const FROZEN = {
  leanSource: 'import Mathlib\ntheorem target : ∀ n : Nat, n + 0 = n := by sorry',
  theoremName: 'target',
  normalizedGoalTerm: 'GOAL(∀ n : Nat, n + 0 = n)',
};

const CONTEXT: NormalizedClaimContext = {
  targetClaimId: 'thm', targetLabel: 'thm:t', targetKind: 'theorem',
  statementText: 'For every n, n + 0 = n.', ambientContext: '',
  proofText: 'By the lemma of [X], n + 0 = n. Hence the claim.',
  resolvedDependencies: [], unresolvedDependencyLabels: [], parserIssues: [],
};

interface Scenario {
  citations?: Array<{ name: string; statement: string }>;
  steps: Array<{ claim: string; cites?: number[] }>;
  /** Theorem names the tactic ladder (or a composition tactic) can close. */
  ladderCloses?: Set<string>;
  /** Step claims whose first Lean statement reads back wrong. */
  misstatedOnce?: Set<string>;
  /** A line the formalizer puts before every step's theorem, e.g. `open Leaky`. */
  stepPreamble?: string;
  /** What the agent does, keyed by purpose. */
  agent?: { step?: 'prove' | 'giveUp' | 'refute'; composition?: 'prove' | 'giveUp'; citation?: 'prove' | 'giveUp' | 'refute' };
}

function goalOf(source: string, name: string): string | null {
  const match = new RegExp(`theorem ${name} : (.*?) := by`).exec(source);
  return match ? `GOAL(${match[1]})` : null;
}

function bodyOf(source: string, name: string): string {
  const start = source.indexOf(`theorem ${name} :`);
  const after = source.slice(source.indexOf(':= by', start) + 5);
  const lines: string[] = [];
  for (const line of after.split('\n').slice(1)) {
    if (!line.startsWith('  ')) break;
    lines.push(line.trim());
  }
  return lines.join('\n') || after.split('\n')[0]!.trim();
}

function fakeRunner(scenario: Scenario) {
  const checks: Array<{ source: string; options: LeanCheckOptions }> = [];
  const runner = {
    async check(source: string, options: LeanCheckOptions = {}): Promise<LeanCheckResult> {
      checks.push({ source, options });
      const base = { diagnostics: [], trustViolations: [], elapsedMs: 1, stdout: '', stderr: '' };
      // Lean accepts imports only at the start of a file.
      const firstCode = source.split('\n').findIndex((l) => l.trim() && !/^\s*import\s/.test(l));
      const lateImport = firstCode >= 0 && source.split('\n').slice(firstCode).some((l) => /^\s*import\s/.test(l));
      if (lateImport) {
        return { ...base, status: 'error', diagnostics: [{ kind: 'error', message: "invalid 'import' command, it must be used in the beginning of the file", line: 1 }] };
      }
      const violations = scanTrustViolations(source).filter((v) => !(options.allowTrustViolations ?? []).includes(v.name));
      if (violations.length) {
        return { ...base, status: 'blocked', trustViolations: violations, diagnostics: [{ kind: 'error', message: 'Trust policy violation' }] };
      }
      const name = options.declarationName;
      if (!name) return { ...base, status: 'ok' };
      // An `open Leaky` at the top level (outside any section) before the
      // declaration changes how it elaborates, as a real `open` can.
      let depth = 0;
      let leaked = false;
      for (const line of source.slice(0, source.indexOf(`theorem ${name} :`)).split('\n')) {
        const t = line.trim();
        if (t === 'section' || /^section\s/.test(t)) depth++;
        else if (t === 'end' && depth > 0) depth--;
        else if (t === 'open Leaky' && depth === 0) leaked = true;
      }
      const rawGoal = goalOf(source, name);
      const goal = rawGoal && leaked ? `LEAKED:${rawGoal}` : rawGoal;
      if (!goal) return { ...base, status: 'blocked', diagnostics: [{ kind: 'error', message: 'Missing kernel declaration certificate' }] };
      const body = bodyOf(source, name);
      const isLadderOrComposition = TACTIC_LADDER.includes(body) || /^(exact|intros|simpa)\b/.test(body);
      if (body !== 'sorry' && isLadderOrComposition && !scenario.ladderCloses?.has(name)) {
        return { ...base, status: 'error', diagnostics: [{ kind: 'error', message: `${body} failed`, line: 1 }] };
      }
      return { ...base, status: 'ok', certificate: { declarationName: name, normalizedGoalTerm: goal, axioms: [] } };
    },
  };
  return { runner: runner as unknown as LeanRunner, checks };
}

function fakeClients(scenario: Scenario) {
  const calls: string[] = [];
  let stepCounter = 0;
  const misstated = new Set<string>();
  const complete = async (system: string, user: string) => {
    let text: string;
    if (system.includes('proof analyst')) {
      calls.push('segment');
      text = JSON.stringify({
        citations: scenario.citations?.map((c) => ({ ...c, sourceText: 'by [X]' })) ?? [],
        steps: scenario.steps.map((s, i) => ({ claim: s.claim, sourceText: `sentence ${i + 1}`, uses: i ? [i] : [], cites: s.cites ?? [] })),
      });
    } else if (system.includes('ONE step')) {
      const claim = /## This step[^\n]*\n([^\n]+)/.exec(user)?.[1] ?? `step${stepCounter}`;
      const index = scenario.steps.findIndex((s) => user.includes(s.claim));
      calls.push(`stateStep:${index + 1}`);
      void claim;
      const name = `step${index + 1}`;
      text = JSON.stringify({ theoremName: name, leanSource: `import Mathlib\n${scenario.stepPreamble ? `${scenario.stepPreamble}\n` : ''}theorem ${name} : ∀ n : Nat, P${index + 1} n := by sorry` });
      stepCounter++;
    } else if (system.includes('autoformalization assistant')) {
      calls.push('stateCitation');
      text = JSON.stringify({ theoremName: 'cited', leanSource: 'import Mathlib\ntheorem cited : ∀ n : Nat, C n := by sorry' });
    } else if (system.includes('mathematical writing assistant')) {
      text = user.includes('P') ? `reads back: ${/theorem (\w+)/.exec(user)?.[1]}` : 'reads back';
    } else if (system.includes('proof step comparison')) {
      calls.push('compareStep');
      const thisStep = /## This step, in the author's words\n([^\n]*)/.exec(user)?.[1] ?? '';
      assert.match(user, /## Theorem being proved\nFor every n, n \+ 0 = n\./, 'the step is judged against the theorem');
      const stepClaim = scenario.steps.find((s) => s.claim === thisStep)?.claim;
      const wrong = stepClaim && scenario.misstatedOnce?.has(stepClaim) && !misstated.has(stepClaim);
      if (wrong) misstated.add(stepClaim!);
      text = JSON.stringify({ agreement: wrong ? 'disagree' : 'agree', explanation: wrong ? 'weaker than the step' : 'same' });
    } else if (system.includes('statement comparison')) {
      const stepClaim = scenario.steps.find((s) => user.includes(s.claim))?.claim;
      const wrong = stepClaim && scenario.misstatedOnce?.has(stepClaim) && !misstated.has(stepClaim);
      if (wrong) misstated.add(stepClaim!);
      text = JSON.stringify({ agreement: wrong ? 'disagree' : 'agree', explanation: wrong ? 'weaker than the step' : 'same' });
    } else {
      throw new Error(`Unexpected model call: ${system.slice(0, 60)}`);
    }
    return { text, usage: { inputTokens: 10, outputTokens: 10 } };
  };
  const client = { complete } as unknown as ModelClient;

  const agentPurposes: string[] = [];
  const agentClient = {
    async chat(messages: ChatMessage[]) {
      const first = (messages[1] as { content: string }).content;
      const purpose = first.includes('You are checking step') ? 'step' : first.includes('## Composition') ? 'composition' : 'citation';
      const turn = messages.filter((m) => m.role === 'assistant').length;
      if (turn === 0) agentPurposes.push(purpose);
      const action = scenario.agent?.[purpose as 'step'] ?? 'giveUp';
      const script = action === 'prove'
        ? [[['set_proof', { body: 'intro n\nexact helper n' }], ['submit', {}]]]
        : action === 'refute'
          ? [[['refute', { body: 'intro h\nexact h', explanation: `the ${purpose} fails at n = 1` }]]]
          : [[['give_up', { report: `cannot do the ${purpose}: missing link` }]]];
      const calls = script[Math.min(turn, script.length - 1)]!;
      return {
        message: { role: 'assistant' as const, content: null,
          toolCalls: calls.map(([name, args], i) => ({ id: `t${turn}_${i}`, name: name as string, arguments: JSON.stringify(args) })) },
        finishReason: 'tool_calls', reasoning: null, usage: { inputTokens: 1000, outputTokens: 100 },
      };
    },
  } as unknown as ModelClient;
  return { client, agentClient, calls, agentPurposes };
}

async function run(scenario: Scenario) {
  const { runner, checks } = fakeRunner(scenario);
  const { client, agentClient, calls, agentPurposes } = fakeClients(scenario);
  const options: ProofSkeletonOptions = {
    agent: { client: agentClient, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null,
      stepBudget: { ceilingUsd: 1, floorUsd: 0 } },
  };
  const result = await checkProofSkeleton(client, client, runner, FROZEN, CONTEXT, 'test', 'test', options);
  return { result, checks, calls, agentPurposes };
}

test('author steps are proved by the agent and composed into the frozen theorem', async () => {
  const { result, agentPurposes } = await run({
    steps: [{ claim: 'first fact' }, { claim: 'the conclusion' }],
    ladderCloses: new Set(['target']),
    agent: { step: 'prove' },
  });
  assert.deepEqual(result.steps.map((s) => [s.status, s.proof.status, s.proof.closedBy]), [
    ['checked', 'proved', 'agent'], ['checked', 'proved', 'agent'],
  ]);
  assert.deepEqual(agentPurposes, ['step', 'step']);
  assert.equal(result.composition.status, 'proved');
  assert.deepEqual(result.composition.conditionalOn, []);
  assert.equal(result.composition.closedBy, 'exact target_step2');
  const source = result.composition.leanSource!;
  assert.ok(source.indexOf('theorem target_step1') < source.indexOf('theorem target_step2'));
  assert.ok(source.indexOf('theorem target_step2') < source.indexOf('theorem target :'));
  assert.ok(containsObligation(FROZEN.leanSource, source, 'target'), 'the frozen header survives verbatim');
  // The final recheck of a claim with no dependencies: every part brought its
  // own `import`, and they must all end up at the top.
  const recheck = composeLeanFile('', source);
  assert.equal(recheck.split('\n').filter((l) => l.startsWith('import ')).length, 1);
  assert.ok(recheck.startsWith('import Mathlib\n'));
  const { runner } = fakeRunner({ steps: [], ladderCloses: new Set(['target']) });
  assert.equal((await runner.check(recheck, { declarationName: 'target' })).status, 'ok', 'Lean accepts the recheck file');
  assert.equal((await runner.check(source, { declarationName: 'target' })).status, 'error', 'and would reject it unhoisted');
  assert.ok(result.agentSpendUsd > 0);
});

test('a cited result is stated, screened, assumed, and makes the result conditional', async () => {
  const { result, checks } = await run({
    citations: [{ name: "Bergman's Gap Theorem", statement: 'No algebra has GK dimension strictly between 1 and 2.' }],
    steps: [{ claim: 'apply the gap theorem', cites: [1] }, { claim: 'the conclusion' }],
    ladderCloses: new Set(['target_givenCitations']),
    agent: { step: 'prove', citation: 'giveUp' },
  });
  const [citation] = result.citations;
  assert.equal(citation!.status, 'assumed');
  assert.equal(citation!.leanName, 'laleCite_target_1');
  assert.match(citation!.leanSource!, /def laleCite_target_1 : Prop := \(∀ n : Nat, C n\)/);
  assert.ok(checks.some((c) => c.options.declarationName === 'laleCite_target_1_refuted'), 'refutation was tried');

  assert.match(result.steps[0]!.leanSource!, /theorem target_step1 : laleCite_target_1 → \(∀ n : Nat, P1 n\)/, 'the citation is a premise of the step');
  assert.doesNotMatch(result.steps[1]!.leanSource!, /laleCite_target_1/);

  assert.equal(result.composition.status, 'proved');
  assert.deepEqual(result.composition.conditionalOn, ['laleCite_target_1']);
  assert.match(result.composition.obligation!, /theorem target_givenCitations : laleCite_target_1 → \(∀ n : Nat, n \+ 0 = n\)/);
  assert.ok(result.composition.leanSource!.startsWith('import Mathlib\nsection'), 'the citation prelude comes first');
  assert.ok(!scanTrustViolations(result.composition.leanSource!).length, 'no axioms, no sorry');
});

test('a citation Mathlib can prove is discharged, not assumed', async () => {
  const { result } = await run({
    citations: [{ name: 'a standard fact', statement: 'n + 0 = n' }],
    steps: [{ claim: 'the conclusion', cites: [1] }],
    ladderCloses: new Set(['laleCite_target_1_stmt', 'target']),
    agent: { step: 'prove' },
  });
  assert.equal(result.citations[0]!.status, 'discharged');
  assert.match(result.citations[0]!.leanSource!, /theorem laleCite_target_1_holds : laleCite_target_1/);
  assert.doesNotMatch(result.steps[0]!.leanSource!, /laleCite_target_1 →/, 'a discharged citation is not a premise');
  assert.deepEqual(result.composition.conditionalOn, []);
});

test('a citation Lean refutes is rejected, and the steps citing it are not checked', async () => {
  const { result, agentPurposes } = await run({
    citations: [{ name: 'a false lemma', statement: 'every n is 0' }],
    steps: [{ claim: 'apply it', cites: [1] }],
    ladderCloses: new Set(['laleCite_target_1_refuted']),
    agent: { step: 'prove' },
  });
  assert.equal(result.citations[0]!.status, 'rejected');
  assert.match(result.citations[0]!.reason, /refutes/);
  assert.equal(result.steps[0]!.proof.status, 'skipped');
  assert.match(result.steps[0]!.proof.diagnostics[0]!, /cited result 1 \(a false lemma\), which is rejected/);
  assert.deepEqual(agentPurposes, [], 'no agent ran on a step resting on a false premise');
  assert.equal(result.composition.status, 'skipped');
});

test("a step whose Lean statement does not read back as the author's is restated", async () => {
  const { result, calls } = await run({
    steps: [{ claim: 'the conclusion' }],
    misstatedOnce: new Set(['the conclusion']),
    ladderCloses: new Set(['target_step1', 'target']),
    agent: { step: 'prove' },
  });
  assert.deepEqual(calls.filter((c) => c.startsWith('stateStep')), ['stateStep:1', 'stateStep:1']);
  assert.equal(result.steps[0]!.status, 'checked');
  assert.equal(result.steps[0]!.proof.closedBy, 'rfl', 'the ladder runs before the agent');
});

test("an unprovable step carries the agent's account of the gap, and nothing is composed", async () => {
  const { result } = await run({
    steps: [{ claim: 'a step with a gap' }, { claim: 'the conclusion' }],
    agent: { step: 'giveUp' },
  });
  assert.equal(result.steps[0]!.proof.status, 'unproved');
  assert.equal(result.steps[0]!.proof.report, 'cannot do the step: missing link');
  assert.equal(result.composition.status, 'skipped');
});

test('steps that do not compose are reported as a gap at the end', async () => {
  const { result, agentPurposes } = await run({
    steps: [{ claim: 'first fact' }],
    agent: { step: 'prove', composition: 'giveUp' },
  });
  assert.equal(result.steps[0]!.proof.status, 'proved');
  assert.equal(result.composition.status, 'unproved');
  assert.equal(result.composition.report, 'cannot do the composition: missing link');
  assert.deepEqual(agentPurposes, ['step', 'composition']);
});

test('withPremises and containsObligation', () => {
  assert.equal(
    withPremises('import Mathlib\nopen Nat\ntheorem s : ∀ n, P n := by sorry', 's', ['laleCite_target_1', 'laleCite2']),
    'import Mathlib\nopen Nat\ntheorem s : laleCite_target_1 → laleCite2 → (∀ n, P n) := by sorry',
  );
  const frozen = 'import Mathlib\ntheorem t : True := by sorry';
  assert.ok(containsObligation(frozen, 'import Mathlib\ntheorem h : True := trivial\ntheorem t : True := by\n  exact h', 't'));
  assert.ok(!containsObligation(frozen, 'theorem t : False := by\n  exact h', 't'), 'a changed statement fails');
  assert.ok(!containsObligation(frozen, 'def t : Nat := 0\ntheorem t : True := by\n  trivial', 't'), 'a second declaration of the name fails');
  assert.ok(containsObligation(frozen, '-- theorem t : x\ntheorem t : True := by\n  trivial', 't'), 'comments do not count');
});

test('assumptions inherited from a cited claim become premises of every step and of the result', async () => {
  const scenario: Scenario = {
    steps: [{ claim: 'first fact' }, { claim: 'the conclusion' }],
    ladderCloses: new Set(['target_givenCitations']),
    agent: { step: 'prove' },
  };
  const { runner: r } = fakeRunner(scenario);
  const { client, agentClient } = fakeClients(scenario);
  const context: NormalizedClaimContext = {
    ...CONTEXT,
    resolvedDependencies: [{
      fingerprint: 'f', label: 'thm:three', kind: 'claim', statementText: 'Theorem 3', verified: true,
      leanDeclaration: 'def laleCite_three_1 : Prop := True\ntheorem three_givenCitations : laleCite_three_1 → Q := by exact x',
      assumes: [{ leanName: 'laleCite_three_1', name: 'Bergman', statement: 'no GK dim in (1,2)', from: 'thm:three' }],
    }],
  };
  const result = await checkProofSkeleton(client, client, r, FROZEN, context, 'test', 'test', {
    agent: { client: agentClient, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null },
  });
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0]!.inheritedFrom, 'thm:three');
  assert.equal(result.citationPrelude, '', 'the definition lives in the dependency, not here');
  for (const s of result.steps) assert.match(s.leanSource!, /: laleCite_three_1 → \(/);
  assert.equal(result.composition.status, 'proved');
  assert.deepEqual(result.composition.conditionalOn, ['laleCite_three_1']);
});

test('a step the prover refutes in Lean is reported as false, with the counterexample', async () => {
  const { result } = await run({ steps: [{ claim: 'every n squared is even' }, { claim: 'the conclusion' }], agent: { step: 'refute' } });
  const first = result.steps[0]!;
  assert.equal(first.proof.status, 'refuted');
  assert.equal(first.proof.report, 'the step fails at n = 1');
  assert.match(first.proof.refutationSource!, /theorem target_step1_refuted : ¬ \(∀ n : Nat, P1 n\)/);
  assert.equal(result.composition.status, 'skipped');
});

test('a cited result the prover refutes is rejected, never assumed', async () => {
  const { result, agentPurposes } = await run({
    citations: [{ name: 'a false lemma', statement: 'every n is 0' }],
    steps: [{ claim: 'apply it', cites: [1] }],
    agent: { step: 'prove', citation: 'refute' },
  });
  assert.equal(result.citations[0]!.status, 'rejected');
  assert.match(result.citations[0]!.reason, /refuted it in Lean/);
  assert.equal(result.steps[0]!.proof.status, 'skipped');
  assert.deepEqual(agentPurposes, ['citation']);
});

test("one step's opens do not change how a later step elaborates (live: Lemma 3)", async () => {
  // Every step's Lean source starts with `open Leaky`. Step 2 is frozen
  // without step 1 in the file and proved with it; unisolated, step 1's open
  // reached step 2 and the gate rejected a correct proof.
  const { result } = await run({
    steps: [{ claim: 'first fact' }, { claim: 'second fact' }],
    stepPreamble: 'open Leaky',
    ladderCloses: new Set(['target']),
    agent: { step: 'prove' },
  });
  assert.deepEqual(result.steps.map((s) => s.proof.status), ['proved', 'proved']);
  for (const source of result.provedSources) assert.match(source, /^import Mathlib\nsection\nopen Leaky\n/);
});

test('running out of model credit stops the whole run instead of failing each step', async () => {
  const scenario: Scenario = { steps: [{ claim: 'first fact' }, { claim: 'second fact' }] };
  const { runner } = fakeRunner(scenario);
  const { client } = fakeClients(scenario);
  let agentCalls = 0;
  const broke = { async chat() { agentCalls++; throw Object.assign(new Error('402 This request would exceed your available credits'), { status: 402 }); } } as unknown as ModelClient;
  await assert.rejects(
    checkProofSkeleton(client, client, runner, FROZEN, CONTEXT, 'test', 'test', {
      agent: { client: broke, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null, sleep: async () => {} },
    }),
    /lack of credit/,
  );
  assert.equal(agentCalls, 4, 'step 1 and its three retries; step 2 never started');
});

// ── Resume ──────────────────────────────────────────────────────────────────
// A resumed run keeps what an earlier run of the same claim established, after
// Lean rechecks it, and sends only new, revised or unproved steps to the prover.

const RESUME_CONTEXT: NormalizedClaimContext = { ...CONTEXT, proofText: 'sentence 1. Then sentence 2. Hence the claim.' };

async function runWith(scenario: Scenario, context: NormalizedClaimContext, prior?: ProofSkeletonOptions['prior']) {
  const { runner, checks } = fakeRunner(scenario);
  const { client, agentClient, calls, agentPurposes } = fakeClients(scenario);
  const prompts: string[] = [];
  const recording = {
    complete: async (system: string, user: string) => { prompts.push(user); return client.complete(system, user); },
  } as unknown as ModelClient;
  const options: ProofSkeletonOptions = {
    agent: { client: agentClient, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null, stepBudget: { ceilingUsd: 1, floorUsd: 0 } },
    ...(prior ? { prior } : {}),
  };
  const result = await checkProofSkeleton(recording, recording, runner, FROZEN, context, 'test', 'test', options);
  return { result, checks, calls, agentPurposes, prompts };
}

function asPrior(runId: string, result: Awaited<ReturnType<typeof runWith>>['result']): NonNullable<ProofSkeletonOptions['prior']> {
  return {
    runId,
    steps: result.steps.map((s) => ({
      idx: s.idx, claim: s.claim, sourceText: s.sourceText, uses: s.uses, cites: s.cites, status: s.status,
      leanSource: s.leanSource, theoremName: s.theoremName, backtranslation: s.backtranslation ?? null, proof: s.proof,
    })),
    citations: result.citations,
  };
}

test('resume: unproved steps keep their statements and only the proving is redone', async () => {
  const steps = [{ claim: 'first fact' }, { claim: 'the conclusion' }];
  const first = await runWith({ steps, agent: { step: 'giveUp' } }, RESUME_CONTEXT);
  assert.deepEqual(first.result.steps.map((s) => s.proof.status), ['unproved', 'unproved']);

  const second = await runWith({ steps, agent: { step: 'prove' }, ladderCloses: new Set(['target']) }, RESUME_CONTEXT, asPrior('run1', first.result));
  assert.equal(second.calls.includes('segment'), false, 'an unrevised proof is not segmented again');
  assert.equal(second.calls.some((c) => c.startsWith('stateStep')), false, 'statements are carried over, not restated');
  assert.equal(second.agentPurposes.filter((p) => p === 'step').length, 2, 'both unproved steps go to the prover');
  assert.deepEqual(second.result.steps.map((s) => [s.proof.status, s.reusedFrom]), [['proved', 'run1'], ['proved', 'run1']]);
  // Each carried statement was rechecked in Lean under its step name.
  for (const name of ['target_step1', 'target_step2']) {
    assert.ok(second.checks.some((c) => c.options.declarationName === name && c.options.allowTrustViolations?.includes('sorry')), name);
  }
  assert.equal(second.result.composition.status, 'proved');
});

test('resume: a proved step keeps its proof once the clean-room gate passes it again', async () => {
  const steps = [{ claim: 'first fact' }, { claim: 'the conclusion' }];
  const first = await runWith({ steps, agent: { step: 'prove' }, ladderCloses: new Set(['target']) }, RESUME_CONTEXT);
  assert.deepEqual(first.result.steps.map((s) => s.proof.status), ['proved', 'proved']);

  const second = await runWith({ steps, agent: { step: 'giveUp' }, ladderCloses: new Set(['target']) }, RESUME_CONTEXT, asPrior('run1', first.result));
  assert.equal(second.agentPurposes.includes('step'), false, 'no agent is paid to prove a step again');
  assert.deepEqual(second.result.steps.map((s) => [s.proof.status, s.proof.spentUsd]), [['proved', 0], ['proved', 0]]);
  // The carried proofs went through Lean, without sorry.
  assert.ok(second.checks.some((c) => c.options.declarationName === 'target_step1' && !c.options.allowTrustViolations?.includes('sorry')));
});

test('resume: a revised passage is segmented and stated afresh; the untouched step is reused', async () => {
  const steps = [{ claim: 'first fact' }, { claim: 'the conclusion' }];
  const first = await runWith({ steps, agent: { step: 'giveUp' } }, RESUME_CONTEXT);
  const revised: NormalizedClaimContext = { ...RESUME_CONTEXT, proofText: 'sentence 1. Then, more carefully, the revised second sentence. Hence the claim.' };

  const second = await runWith({ steps, agent: { step: 'giveUp' } }, revised, asPrior('run1', first.result));
  assert.ok(second.calls.includes('segment'), 'the revised proof is segmented again');
  assert.ok(second.prompts.some((p) => p.includes('Earlier segmentation of this proof') && p.includes('first fact')),
    'with the earlier steps in view');
  // Step 1's passage is unchanged: carried over. Step 2's passage is gone: stated afresh.
  assert.deepEqual(second.calls.filter((c) => c.startsWith('stateStep')), ['stateStep:2']);
  assert.deepEqual(second.result.steps.map((s) => s.reusedFrom ?? null), ['run1', null]);
});

test('resume: an earlier proof that no longer passes the gate is proved again, never trusted', async () => {
  const steps = [{ claim: 'first fact' }];
  const first = await runWith({ steps, agent: { step: 'prove' } }, RESUME_CONTEXT);
  const prior = asPrior('run1', first.result);
  // Tampered: the stored proof no longer contains the frozen step.
  prior.steps[0]!.proof = { ...prior.steps[0]!.proof, leanSource: 'import Mathlib\ntheorem target_step1 : True := by trivial' };

  const second = await runWith({ steps, agent: { step: 'giveUp' } }, RESUME_CONTEXT, prior);
  assert.ok(second.agentPurposes.includes('step'), 'the step went back to the prover');
  assert.equal(second.result.steps[0]!.proof.status, 'unproved');
});

test('a run cap cuts each agent to what is left and starts none once it is spent; the run still returns', async () => {
  const scenario: Scenario = { steps: [{ claim: 'first fact' }, { claim: 'second fact' }, { claim: 'third fact' }], agent: { step: 'giveUp' } };
  const { runner } = fakeRunner(scenario);
  const { client, agentClient, agentPurposes } = fakeClients(scenario);
  // Each give-up turn costs 1000 × 1e-6 + 100 × 4e-6 = $0.0014; the floor of 0
  // lets the agent give up at once. A cap of $0.2519 leaves $0.2505 after step 1,
  // so step 2 starts; after step 2, $0.2491 is under the $0.25 minimum, so step 3 does not.
  const result = await checkProofSkeleton(client, client, runner, FROZEN, CONTEXT, 'test', 'test', {
    agent: { client: agentClient, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null,
      stepBudget: { ceilingUsd: 5, floorUsd: 0 }, runCapUsd: 0.2519 },
  });
  assert.equal(agentPurposes.length, 2, 'the third step was not started');
  assert.deepEqual(result.steps.map((s) => s.proof.status), ['unproved', 'unproved', 'unproved']);
  assert.match(result.steps[2]!.proof.report ?? '', /Not attempted: the run's agent cap/);
  assert.ok(Math.abs(result.agentSpendUsd - 0.0028) < 1e-9);
});

test('a run cut short hands back what it proved, and a resume pays only for the rest', async () => {
  // Live: a dropped connection used up the token budget at step 12 of 15, and
  // the proofs found before it were never saved.
  const context = { ...RESUME_CONTEXT, proofText: 'sentence 1. sentence 2. sentence 3.' };
  const steps = [{ claim: 'first fact' }, { claim: 'second fact' }, { claim: 'the conclusion' }];
  const scenario: Scenario = { steps, agent: { step: 'prove' }, ladderCloses: new Set(['target']) };
  const { runner } = fakeRunner(scenario);
  const { client, agentClient } = fakeClients(scenario);
  const dying = {
    complete: async (system: string, user: string) => {
      if (system.includes('ONE step') && user.includes('second fact')) throw new BudgetExceededError('Run budget exhausted before the next request');
      return client.complete(system, user);
    },
  } as unknown as ModelClient;
  const error = await checkProofSkeleton(dying, dying, runner, FROZEN, context, 'test', 'test', {
    agent: { client: agentClient, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null, stepBudget: { ceilingUsd: 1, floorUsd: 0 } },
  }).then(() => null, (err: unknown) => err);

  assert.ok(error instanceof ProofStepsInterruptedError);
  assert.match(error.message, /Run budget exhausted/);
  assert.ok(error.partial.agentSpendUsd > 0, 'the spend is reported');
  assert.equal(error.partial.composition.status, 'skipped');
  // All three steps are there: a resume takes the segmentation from them.
  assert.deepEqual(error.partial.steps.map((s) => [s.claim, s.status, s.proof.status]),
    [['first fact', 'checked', 'proved'], ['second fact', 'blocked', 'skipped'], ['the conclusion', 'blocked', 'skipped']]);

  const resumed = await runWith(scenario, context, asPrior('cut', error.partial));
  assert.equal(resumed.calls.includes('segment'), false);
  assert.deepEqual(resumed.calls.filter((c) => c.startsWith('stateStep')), ['stateStep:2', 'stateStep:3']);
  assert.deepEqual(resumed.agentPurposes, ['step', 'step'], 'step 1 is not proved again');
  assert.equal(resumed.result.composition.status, 'proved');
});

test('a step whose proving is cut short keeps its Lean statement', async () => {
  const scenario: Scenario = { steps: [{ claim: 'first fact' }] };
  const { runner } = fakeRunner(scenario);
  const { client } = fakeClients(scenario);
  const broke = { async chat() { throw Object.assign(new Error('402 insufficient credits'), { status: 402 }); } } as unknown as ModelClient;
  const error = await checkProofSkeleton(client, client, runner, FROZEN, RESUME_CONTEXT, 'test', 'test', {
    agent: { client: broke, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null, sleep: async () => {} },
  }).then(() => null, (err: unknown) => err);
  assert.ok(error instanceof ProofStepsInterruptedError);
  assert.deepEqual([error.partial.steps[0]!.status, error.partial.steps[0]!.proof.status], ['checked', 'skipped']);
  assert.ok(error.partial.steps[0]!.leanSource);
});

test('resume: an unchanged proof is not re-segmented over a passage that is not a verbatim quote', async () => {
  const steps = [{ claim: 'first fact' }, { claim: 'the conclusion' }];
  const first = await runWith({ steps, agent: { step: 'giveUp' } }, RESUME_CONTEXT);
  const prior = asPrior('run1', first.result);
  prior.steps[1]!.sourceText = 'sentence 1. Hence the claim.'; // spliced around sentence 2
  const again = (p: typeof prior) => runWith({ steps, agent: { step: 'giveUp' } }, RESUME_CONTEXT, p);

  assert.equal((await again(prior)).calls.includes('segment'), true, 'without the earlier proof, it looks revised');
  const second = await again({ ...prior, proofText: RESUME_CONTEXT.proofText });
  assert.equal(second.calls.includes('segment'), false);
  assert.deepEqual(second.result.steps.map((s) => s.reusedFrom), ['run1', 'run1']);
});

test('a resume that stops early keeps the proofs it never got to', async () => {
  // Resuming a run with steps 1 and 3 proved, and stopping at step 2, must not
  // leave a record without step 3.
  const steps = [{ claim: 'first fact' }, { claim: 'second fact' }, { claim: 'third fact' }];
  const context = { ...RESUME_CONTEXT, proofText: 'sentence 1. sentence 2. sentence 3.' };
  const first = await runWith({ steps, agent: { step: 'prove' }, ladderCloses: new Set(['target']) }, context);
  const prior = { ...asPrior('run1', first.result), proofText: context.proofText };
  prior.steps[1] = { ...prior.steps[1]!, status: 'failed', leanSource: null, theoremName: null,
    proof: { status: 'skipped', closedBy: null, leanSource: null, diagnostics: [] } };

  const { runner } = fakeRunner({ steps });
  const down = { complete: async () => { throw new ModelUnavailableError('Model request failed: ECONNRESET', undefined); } } as unknown as ModelClient;
  const error = await checkProofSkeleton(down, down, runner, FROZEN, context, 'test', 'test', {
    agent: { client: down, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null }, prior,
  }).then(() => null, (err: unknown) => err);
  assert.ok(error instanceof ProofStepsInterruptedError, 'an unreachable model stops the run instead of failing the step');
  assert.deepEqual(error.partial.steps.map((s) => s.proof.status), ['proved', 'skipped', 'proved']);

  // And the record it leaves is a full one to resume from.
  const next = await runWith({ steps, agent: { step: 'prove' }, ladderCloses: new Set(['target']) }, context,
    { ...asPrior('run2', error.partial), proofText: context.proofText });
  assert.deepEqual(next.agentPurposes, ['step'], 'only step 2 is paid for');
  assert.equal(next.result.composition.status, 'proved');
});

test('each step is handed over for saving as soon as it is stated and again once finished', async () => {
  const scenario: Scenario = { steps: [{ claim: 'first fact' }, { claim: 'the conclusion' }], agent: { step: 'prove' }, ladderCloses: new Set(['target']) };
  const { runner } = fakeRunner(scenario);
  const { client, agentClient } = fakeClients(scenario);
  const saved: string[] = [];
  await checkProofSkeleton(client, client, runner, FROZEN, RESUME_CONTEXT, 'test', 'test', {
    agent: { client: agentClient, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null, stepBudget: { ceilingUsd: 1, floorUsd: 0 } },
    onCheckpoint: (partial) => saved.push(partial.steps.map((s) => `${s.status}/${s.proof.status}`).join(' ')),
  });
  assert.deepEqual(saved, [
    'blocked/skipped blocked/skipped',
    'checked/skipped blocked/skipped', 'checked/proved blocked/skipped',
    'checked/proved checked/skipped', 'checked/proved checked/proved',
  ]);
});

test('resume: a step added in the middle keeps the proofs after it, renumbered', async () => {
  const before = [{ claim: 'first fact' }, { claim: 'the conclusion' }];
  const first = await runWith({ steps: before, agent: { step: 'prove' }, ladderCloses: new Set(['target']) }, RESUME_CONTEXT);
  const prior = asPrior('run1', first.result);
  const [one, two] = prior.steps;
  const spec = (claim: string, sourceText: string) => ({ claim, sourceText, uses: [], cites: [] });
  const carried = matchPriorSteps(
    [spec('worded differently', one!.sourceText), spec('new', 'A sentence the author added.'), spec('the conclusion', two!.sourceText)],
    [one!, { ...two!, proof: { ...two!.proof, leanSource: 'theorem target_step2 : Q := target_step1 target_step2_aux target_step7' } }],
    () => true, 'target_step',
  );
  assert.deepEqual([...carried.keys()], [0, 2]);
  assert.equal(carried.get(0)!.claim, 'first fact');
  assert.equal(carried.get(2)!.theoremName, 'target_step3');
  assert.equal(carried.get(2)!.proof.leanSource, 'theorem target_step3 : Q := target_step1 target_step3_aux target_stepGone7',
    'and a name whose step is gone cannot come to mean another step');
  assert.equal(matchPriorSteps([spec('x', one!.sourceText)], prior.steps, () => false, 'target_step').size, 0);
});

test('resume: a sentence added to the proof is read, though every earlier passage is still there', async () => {
  const steps = [{ claim: 'first fact' }, { claim: 'the conclusion' }];
  const first = await runWith({ steps, agent: { step: 'prove' }, ladderCloses: new Set(['target']) }, RESUME_CONTEXT);
  const prior = { ...asPrior('run1', first.result), proofText: RESUME_CONTEXT.proofText };
  const added = { ...RESUME_CONTEXT, proofText: `${RESUME_CONTEXT.proofText} One more case remains.` };
  const second = await runWith({ steps, agent: { step: 'prove' }, ladderCloses: new Set(['target']) }, added, prior);
  assert.equal(second.calls.includes('segment'), true);
  assert.deepEqual(second.agentPurposes, [], 'and what was proved is not paid for again');
});

test('a run stopped while checking a citation keeps the split of the proof', async () => {
  const scenario: Scenario = { citations: [{ name: 'a standard fact', statement: 'n + 0 = n' }], steps: [{ claim: 'the conclusion', cites: [1] }] };
  const { runner } = fakeRunner(scenario);
  const { client } = fakeClients(scenario);
  let calls = 0;
  const splitThenDown = {
    complete: async (system: string, user: string) => {
      if (calls++ > 0) throw new BudgetExceededError('Run budget exhausted before the next request');
      return client.complete(system, user);
    },
  } as unknown as ModelClient;
  const error = await checkProofSkeleton(splitThenDown, splitThenDown, runner, FROZEN, RESUME_CONTEXT, 'test', 'test', {
    agent: { client: splitThenDown, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null },
  })
    .then(() => null, (err: unknown) => err);
  assert.ok(error instanceof ProofStepsInterruptedError);
  assert.deepEqual(error.partial.steps.map((s) => [s.claim, s.status]), [['the conclusion', 'blocked']]);
});

const PROVED_LEMMA: ResolvedDependency = {
  fingerprint: 'f', label: 'lem:1', kind: 'claim', statementText: 'If n is a number, C n.', verified: true,
  leanDeclaration: 'theorem firstLemma_step1 : 1 = 1 := by\n  rfl\n\ntheorem firstLemma : ∀ n : Nat, n = n := by\n  intro n\n  rfl',
};

test('an earlier claim of the paper is used as proved, not restated as an outside result', async () => {
  const scenario: Scenario = {
    citations: [{ name: 'Lemma~\\ref{lem:1}', statement: 'C n, its hypothesis forgotten' }],
    steps: [{ claim: 'apply the lemma', cites: [1] }],
    ladderCloses: new Set(['target']), agent: { step: 'prove' },
  };
  const { result, calls } = await runWith(scenario, { ...RESUME_CONTEXT, resolvedDependencies: [PROVED_LEMMA] });
  assert.equal(calls.includes('stateCitation'), false);
  const [citation] = result.citations;
  assert.deepEqual([citation!.status, citation!.leanName, citation!.statement], ['discharged', 'firstLemma', PROVED_LEMMA.statementText]);
  assert.equal(result.steps[0]!.proof.status, 'proved', 'the step that uses it is proved, not skipped');
  assert.doesNotMatch(result.steps[0]!.leanSource!, /laleCite/);
  assert.deepEqual([result.composition.status, result.composition.conditionalOn], ['proved', []]);
});

test('only a bare reference to one proved claim counts as citing it', () => {
  const cited = (name: string, sourceText = '', dependency = PROVED_LEMMA) => citedClaim({ name, sourceText }, [dependency])?.theoremName ?? null;
  assert.equal(cited('Lemma~\\ref{lem:1}'), 'firstLemma');
  assert.equal(cited('\\cref{lem:1}'), 'firstLemma');
  assert.equal(cited('Lemma 1', 'By Lemma~\\ref{lem:1}, we get'), 'firstLemma');
  assert.equal(cited("Lemma~\\ref{lem:1} and Bergman's theorem"), null);
  assert.equal(cited("Bergman's theorem", 'By Lemma~\\ref{lem:1}'), null);
  assert.equal(cited('Lemma~\\ref{lem:2}'), null);
  assert.equal(cited('Lemma 1', 'By \\ref{lem:1} and \\ref{lem:2}'), null);
  assert.equal(cited('Lemma~\\ref{lem:1}', '', { ...PROVED_LEMMA, verified: false }), null);
  assert.equal(cited('Lemma~\\ref{lem:1}', '', { ...PROVED_LEMMA, leanDeclaration: 'theorem firstLemma : 1 = 2 := by sorry' }), null, 'stated is not proved');
});

test('a run stopped before its citations were checked passes them on, still to be checked', async () => {
  const steps = [{ claim: 'the conclusion', cites: [1] }];
  const scenario: Scenario = { citations: [{ name: 'a standard fact', statement: 'n + 0 = n' }], steps, ladderCloses: new Set(['laleCite_target_1_stmt', 'target']), agent: { step: 'prove' } };
  const { runner } = fakeRunner(scenario);
  const { client } = fakeClients(scenario);
  let calls = 0;
  const splitThenDown = {
    complete: async (system: string, user: string) => {
      if (calls++ > 0) throw new BudgetExceededError('Run budget exhausted before the next request');
      return client.complete(system, user);
    },
  } as unknown as ModelClient;
  const error = await checkProofSkeleton(splitThenDown, splitThenDown, runner, FROZEN, RESUME_CONTEXT, 'test', 'test', {
    agent: { client: splitThenDown, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null },
  })
    .then(() => null, (err: unknown) => err) as ProofStepsInterruptedError;
  assert.equal(error.partial.citations.length, 1);

  const prior = { ...asPrior('run1', error.partial), proofText: RESUME_CONTEXT.proofText };
  const resumed = await runWith(scenario, RESUME_CONTEXT, prior);
  assert.equal(resumed.calls.includes('segment'), false);
  assert.ok(resumed.calls.includes('stateCitation'), 'it was never checked, so it is checked now');
  assert.equal(resumed.result.citations[0]!.status, 'discharged');

  const lost = await runWith(scenario, RESUME_CONTEXT, { ...prior, citations: [] });
  assert.ok(lost.calls.includes('segment'), 'a split whose citations were lost is not reused');
});

/** A prover that follows a script of turns, then fails with `after` or keeps repeating the last. */
function scriptedProver(turns: Array<[string, Record<string, unknown>]>, after?: Error) {
  const prompts: string[] = [];
  let n = 0;
  const client = {
    async chat(messages: ChatMessage[]) {
      if (messages.length === 2) prompts.push((messages[1] as { content: string }).content);
      if (n >= turns.length && after) throw after;
      const [name, args] = turns[Math.min(n++, turns.length - 1)]!;
      return {
        message: { role: 'assistant' as const, content: null, toolCalls: [{ id: `s${n}`, name, arguments: JSON.stringify(args) }] },
        finishReason: 'tool_calls', reasoning: null, usage: { inputTokens: 1000, outputTokens: 100 },
      };
    },
  } as unknown as ModelClient;
  return { client, prompts };
}

test('resume: a step whose proof was not finished goes on from the files it left', async () => {
  const scenario: Scenario = { steps: [{ claim: 'first fact' }], ladderCloses: new Set(['target']) };
  const context = { ...RESUME_CONTEXT, proofText: 'sentence 1.' };
  const { client } = fakeClients(scenario);
  const attempt = (prover: ModelClient, prior?: ProofSkeletonOptions['prior'], more: Partial<NonNullable<ProofSkeletonOptions['agent']>> = {},
    onCheckpoint?: ProofSkeletonOptions['onCheckpoint']) =>
    checkProofSkeleton(client, client, fakeRunner(scenario).runner, FROZEN, context, 'test', 'test', {
      agent: { client: prover, pricing: { prompt: 1e-6, completion: 4e-6 }, mathlibRoot: null, sleep: async () => {},
        stepBudget: { ceilingUsd: 1, floorUsd: 0 }, ...more },
      ...(prior ? { prior } : {}), ...(onCheckpoint ? { onCheckpoint } : {}),
    });
  const helper = 'theorem half : True := trivial -- LaleAux.target_step1.half';
  const write: [string, Record<string, unknown>] = ['write_file', { path: 'Half.lean', content: helper }];

  const first = await attempt(scriptedProver([write, ['give_up', { report: 'the other half is missing' }]]).client);
  const left = first.steps[0]!.proof;
  assert.deepEqual([left.status, left.unfinished], ['unproved', { files: [{ path: 'Half.lean', content: helper }], proof: '', note: 'the other half is missing' }]);

  // Cut off rather than given up: saved after every turn, so nothing depends on how it ended.
  const checkpoints: Array<string | undefined> = [];
  const cut = await attempt(scriptedProver([write], Object.assign(new Error('402 no credit'), { status: 402 })).client, undefined, {},
    (s) => checkpoints.push(s.steps[0]!.proof.unfinished?.files[0]?.path))
    .then(() => null, (err: unknown) => err) as ProofStepsInterruptedError;
  assert.equal(cut.partial.steps[0]!.proof.unfinished?.files[0]!.content, helper);
  assert.ok(checkpoints.includes('Half.lean'), 'a run killed outright has it too');

  const prior = { ...asPrior('run1', cut.partial), proofText: context.proofText };
  const next = scriptedProver([['set_proof', { body: 'intro n\nexact helper n' }], ['submit', {}]]);
  const second = await attempt(next.client, prior);
  assert.ok(next.prompts[0]!.includes(helper), 'the next attempt starts from it');
  assert.equal(second.steps[0]!.proof.status, 'proved');
  assert.match(second.steps[0]!.proof.leanSource!, /theorem half/);
  assert.equal(second.steps[0]!.proof.unfinished, undefined, 'nothing is left over once it is proved');

  // No money to start: the files stay for the resume after this one.
  const broke = await attempt(next.client, prior, { runCapUsd: 0.01 });
  assert.equal(broke.steps[0]!.proof.unfinished?.files[0]!.path, 'Half.lean');

  // Another step's number in front of it: the files follow their step's name.
  const spec = { claim: 'new', sourceText: 'Something new.', uses: [], cites: [] };
  const moved = matchPriorSteps([spec, { ...spec, claim: 'first fact', sourceText: prior.steps[0]!.sourceText }], prior.steps, () => true, 'target_step');
  assert.match(moved.get(1)!.proof.unfinished!.files[0]!.content, /LaleAux\.target_step2\.half/);
});
