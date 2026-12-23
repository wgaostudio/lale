import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PARSER_VERSION, parseLatexDocument } from '@lale/document-parser';
import { LeanRunner } from '@lale/lean-runner';
import { VerificationRequest, type ProverOptions, type VerificationMode } from '@lale/protocol';
import { BudgetExceededError, ModelClient } from '@lale/translator';
import { readPriorArgument, readTermMeanings } from '../src/argument.js';
import { openDb } from '../src/db.js';
import { acknowledgeInformalAudit, runPipeline, stopRun } from '../src/pipeline/run.js';

test('pipeline preserves theorem/definition semantics and resumes the selected mode', async (t) => {
  // Stub the optional OS keychain before running the real orchestration. No
  // keychain access, model request, or Lean subprocess occurs in this test.
  const keytar = await import('keytar').catch(() => null);
  if (!keytar) { t.skip('Optional keytar module is unavailable'); return; }
  t.mock.method(keytar.default, 'getPassword', async () => 'test-key');
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec(`
    INSERT INTO projects VALUES ('project', 'overleaf', NULL, NULL, 'Test', 'now', 'now', '{}');
    INSERT INTO model_provider_configs
      (providerConfigId, projectId, role, providerKind, baseUrl, modelId, apiKeyRef, createdAt, updatedAt)
      VALUES ('config', 'project', 'formalizer', 'local', 'https://openrouter.ai/api/v1', 'test', 'lale:test', 'now', 'now');
  `);

  // Prices for `test` only. Nothing else may reach the network.
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    if (String(url).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'test', pricing: { prompt: '0.000001', completion: '0.00001' } }] }));
    if (String(url).endsWith('/credits')) return new Response(JSON.stringify({ data: { total_credits: 100, total_usage: 0 } }));
    throw new Error(`Unexpected request: ${String(url)}`);
  });

  let modelCalls = 0;
  let pauseNextAudit = false;
  let segmented = 0;
  let onSegment: (() => void) | null = null;
  let backtranslated = 0;
  // Set to an error the next step-formalization call should throw, so a failure
  // can be injected after formalization and faithfulness have already passed.
  let stepFormalizationError: Error | null = null;
  let terms: unknown = undefined;
  const theorem = 'import Mathlib\ntheorem addZero : ∀ (n : Nat), n + 0 = n := by sorry';
  t.mock.method(ModelClient.prototype, 'complete', async (system: string) => {
    modelCalls++;
    let text: string;
    if (system.includes('proofreader')) {
      text = JSON.stringify({ verdict: pauseNextAudit ? 'possibleGap' : 'noObviousIssue', confidence: 'high', findings: [] });
      pauseNextAudit = false;
    } else if (system.includes('proof analyst')) {
      segmented++;
      onSegment?.();
      text = JSON.stringify({ steps: [{ claim: 'n + 0 = n', sourceText: 'By addition.', uses: [] }] });
    } else if (system.includes('mathematical writing assistant')) {
      backtranslated++;
      text = 'For every natural number n, n + 0 = n.';
    } else if (system.includes('statement comparison')) {
      text = JSON.stringify({ agreement: 'agree', explanation: 'Same content.' });
    } else if (system.includes('mathematical definition')) {
      text = JSON.stringify({ declarationName: 'zero', declarationKind: 'def', leanSource: 'def zero : Nat := 0' });
    } else if (system.includes('ONE step')) {
      if (stepFormalizationError) throw stepFormalizationError;
      text = JSON.stringify({ theoremName: 'stepOne', leanSource: theorem.replace('addZero', 'stepOne') });
    } else if (system.includes('autoformalization assistant')) {
      text = JSON.stringify({ theoremName: 'addZero', leanSource: theorem, terms });
    } else {
      throw new Error(`Unexpected model call: ${system.slice(0, 80)}`);
    }
    return { text, usage: { inputTokens: 10, outputTokens: 10 } };
  });
  t.mock.method(LeanRunner.prototype, 'check', async (_source: string, options = {}) => {
    const name = (options as { declarationName?: string }).declarationName;
    return {
      status: 'ok', diagnostics: [], trustViolations: [], elapsedMs: 0, stdout: '', stderr: '',
      ...(name ? { certificate: { declarationName: name, normalizedGoalTerm: 'test-goal', axioms: [] } } : {}),
    };
  });

  async function start(latex: string, claimId: string, mode: VerificationMode, prover?: ProverOptions) {
    return runPipeline(db, {
      requestId: crypto.randomUUID(), projectId: 'project', claimId,
      documentText: latex, parsedDocumentFingerprint: parseLatexDocument(latex).fingerprint,
      parserVersion: 'old-extension-parser', leanProjectDir: '/nonexistent/lale-test', mode, ...(prover ? { prover } : {}),
    }, {
      leanVersion: 'test', mathlibRevision: 'test', tokenBudgetCap: 250_000, wallClockCapMs: 100,
      proposerConfigId: 'config', formalizerConfigId: 'config', auxiliaryConfigId: 'config',
    });
  }

  async function waitFor(runId: string, status: string) {
    for (let i = 0; i < 200; i++) {
      const row = db.prepare('SELECT status, outcome FROM audit_runs WHERE auditRunId = ?')
        .get(runId) as { status: string; outcome: string | null };
      if (row.status === status) return row;
      if (row.status === 'finished') assert.fail(`Run finished unexpectedly: ${row.outcome}`);
      await delay(5);
    }
    assert.fail(`Run did not reach ${status}`);
  }

  const latex = String.raw`\begin{lemma}\label{lem:a} For natural $n$, $n + 0 = n$.\end{lemma}
\begin{proof}By addition.\end{proof}`;

  await t.test('formalize-only theorem uses the theorem path and cannot become a proven dependency', async () => {
    const runId = await start(latex, 'lem:a', 'formalizeOnly');
    assert.equal((await waitFor(runId, 'finished')).outcome, 'formalized');
    const row = db.prepare('SELECT artifactsJson FROM frozen_headers WHERE auditRunId = ?')
      .get(runId) as { artifactsJson: string };
    const artifact = JSON.parse(row.artifactsJson);
    assert.equal(artifact.artifactKind, 'theorem');
    assert.match(artifact.leanSource, /theorem addZero/);
    assert.deepEqual(db.prepare('SELECT DISTINCT parserVersion FROM document_snapshots').all(), [{ parserVersion: PARSER_VERSION }]);

    const dependent = latex + String.raw`\begin{theorem}\label{thm:b} By \ref{lem:a}, $n + 0 = n$.\end{theorem}`;
    const dependentRun = await start(dependent, 'thm:b', 'proofSkeleton');
    assert.equal((await waitFor(dependentRun, 'finished')).outcome, 'dependencyMissing');
  });

  await t.test('definitions remain definitions', async () => {
    const runId = await start(String.raw`\begin{definition}\label{def:zero} Let zero be $0$.\end{definition}`, 'def:zero', 'formalizeOnly');
    assert.equal((await waitFor(runId, 'finished')).outcome, 'formalized');
    const row = db.prepare('SELECT artifactsJson FROM frozen_headers WHERE auditRunId = ?')
      .get(runId) as { artifactsJson: string };
    assert.equal(JSON.parse(row.artifactsJson).artifactKind, 'definition');
  });

  await t.test('acknowledging a paused proof-skeleton run still checks its steps', async () => {
    pauseNextAudit = true;
    const runId = await start(latex, 'lem:a', 'proofSkeleton');
    await waitFor(runId, 'paused');
    assert.equal(segmented, 0);
    const acknowledgement = await acknowledgeInformalAudit(db, runId, 'Continue the test.', '/nonexistent/lale-test');
    assert.equal(acknowledgement.resumed, true);
    assert.equal((await waitFor(runId, 'finished')).outcome, 'verified');
    assert.equal(segmented, 1);
    assert.deepEqual(db.prepare('SELECT status FROM proof_steps WHERE auditRunId = ?').all(runId), [{ status: 'checked' }]);
  });

  await t.test('a Verify request from an older extension checks the author\'s proof, within the default cap', async () => {
    const old = {
      protocolVersion: 1, requestId: crypto.randomUUID(), projectId: null, claimId: 'lem:a', parsedDocumentFingerprint: 'f', parserVersion: 'p',
      snapshot: { source: 'overleaf', projectId: null, documentText: latex, selectedText: null, url: null, fileName: null, capturedAt: new Date().toISOString() },
    };
    for (const request of [old, { ...old, mode: 'full' }]) {
      const parsed = VerificationRequest.parse(request);
      assert.deepEqual([parsed.mode, parsed.prover], ['proofSkeleton', { budget: 'standard', runCapUsd: 10 }]);
    }
    assert.equal(VerificationRequest.parse({ ...old, mode: 'formalizeOnly' }).prover, undefined);
    assert.equal(VerificationRequest.parse({ ...old, mode: 'proofSkeleton', prover: { runCapUsd: 3 } }).prover?.runCapUsd, 3);
    assert.equal(VerificationRequest.safeParse({ ...old, mode: 'other' }).success, false);

    // One that was already waiting for an answer when lale was updated.
    pauseNextAudit = true;
    const runId = await start(latex, 'lem:a', 'proofSkeleton');
    await waitFor(runId, 'paused');
    db.prepare("UPDATE audit_runs SET mode = 'full' WHERE auditRunId = ?").run(runId);
    await acknowledgeInformalAudit(db, runId, 'Continue the test.', '/nonexistent/lale-test');
    assert.equal((await waitFor(runId, 'finished')).outcome, 'verified');
    assert.equal(db.prepare('SELECT * FROM proof_steps WHERE auditRunId = ?').all(runId).length, 1);
    assert.match((db.prepare("SELECT message FROM run_events WHERE auditRunId = ? AND message LIKE 'Prover:%'").get(runId) as { message: string }).message, /\$10\.00 for the run/);
  });

  await t.test('a claim with no proof, or a model with no price, stops before anything is spent', async () => {
    const before = modelCalls;
    const bare = await start(latex.slice(0, latex.indexOf('\\begin{proof}')), 'lem:a', 'proofSkeleton');
    assert.equal((await waitFor(bare, 'finished')).outcome, 'malformedProof');
    const unpriced = await start(latex, 'lem:a', 'proofSkeleton', { budget: 'standard', model: 'openai/gpt-6.3-astra' });
    assert.equal((await waitFor(unpriced, 'finished')).outcome, 'verificationBlocked');
    assert.ok(db.prepare("SELECT 1 FROM run_events WHERE auditRunId = ? AND message LIKE 'No price found for model \"openai/gpt-6.3-astra\"%'").get(unpriced));
    assert.equal(modelCalls, before);
  });

  await t.test('a term the paper never defines is flagged, and still is when the statement is carried over', async () => {
    terms = [
      { term: 'natural', lean: 'Nat', source: 'paper', quote: 'For natural $n$' },
      { term: 'tame', lean: 'n < 3', source: 'assumed' },
    ];
    const tame = latex.replace('For natural $n$', 'For natural $n$ that is tame');
    const first = await start(tame, 'lem:a', 'proofSkeleton');
    assert.equal((await waitFor(first, 'finished')).outcome, 'verified', 'a flag is advice, not a failure');
    terms = undefined;
    const flags = (runId: string) => db.prepare("SELECT message FROM run_events WHERE auditRunId = ? AND message LIKE 'Possibly undefined%'").all(runId) as Array<{ message: string }>;
    assert.deepEqual(readTermMeanings(db, first).map((m) => [m.term, m.origin, m.note]), [['natural', 'paper', null], ['tame', 'assumed', null]]);
    assert.match(flags(first)[0]!.message, /“tame”/);

    // The definition is added after the fact, but the Lean statement was written without it.
    const defined = `We call $n$ \\emph{tame} if $n < 5$.\n\n${tame}`;
    const second = await start(defined, 'lem:a', 'proofSkeleton', { budget: 'standard', resumeFromRunId: first });
    assert.equal((await waitFor(second, 'finished')).outcome, 'verified');
    assert.match(readTermMeanings(db, second)[1]!.note!, /^Line 1 may define it.*Start over/);
    assert.equal(flags(second).length, 1);

    const without = await start(latex, 'lem:a', 'formalizeOnly');
    await waitFor(without, 'finished');
    assert.deepEqual([readTermMeanings(db, without), flags(without)], [[], []]);
  });

  await t.test('the logged cost ceiling says when it leaves out the step prover', async () => {
    stepFormalizationError = new BudgetExceededError('stop before any step is proved');
    try {
      const ceiling = async (mode: VerificationMode): Promise<string> => {
        const runId = await start(latex, 'lem:a', mode);
        await waitFor(runId, 'finished');
        return (db.prepare("SELECT message FROM run_events WHERE auditRunId = ? AND message LIKE 'Cost ceiling%'").get(runId) as { message: string }).message;
      };
      assert.match(await ceiling('proofSkeleton'), /not counting the step prover, which is billed on top: \$2\.50/);
      assert.match(await ceiling('formalizeOnly'), /^Cost ceiling for this run: \$2\.50/);
    } finally {
      stepFormalizationError = null;
    }
  });

  // `proofIncomplete` is a statement about the author's mathematics; a run that
  // simply ran out of budget has said nothing about it. The step path used to
  // record the exhaustion as a step diagnostic, which made an unproved step,
  // which made a run that told the author their proof had a gap.
  await t.test('a spent run budget blocks the run rather than faulting the proof', async () => {
    stepFormalizationError = new BudgetExceededError('Run budget exhausted before the next request');
    try {
      const runId = await start(latex, 'lem:a', 'proofSkeleton');
      assert.equal((await waitFor(runId, 'finished')).outcome, 'verificationBlocked');
      // What it established is saved, and complete enough to resume from.
      const saved = readPriorArgument(db, runId, 'project', 'lem:a');
      assert.ok(typeof saved !== 'string', String(saved));
      assert.deepEqual(saved.prior.steps.map((s) => [s.claim, s.status]), [['n + 0 = n', 'blocked']]);
      assert.equal(saved.prior.proofText?.trim(), 'By addition.');
      assert.equal(saved.frozen?.theoremName, 'addZero');

      // Unfinished proof files come back from the database as they went in.
      const unfinished = { files: [{ path: 'A.lean', content: 'theorem a : True := trivial' }], proof: 'intro n', note: null };
      db.prepare("UPDATE proof_steps SET artifactsJson = json_set(artifactsJson, '$.proof.unfinished', json(?)) WHERE auditRunId = ?")
        .run(JSON.stringify(unfinished), runId);
      const again = readPriorArgument(db, runId, 'project', 'lem:a');
      assert.ok(typeof again !== 'string');
      assert.deepEqual(again.prior.steps[0]!.proof.unfinished, unfinished);
    } finally {
      stepFormalizationError = null;
    }
  });

  await t.test('a run stopped by the person keeps its steps and can be continued', async () => {
    let runId = '';
    onSegment = () => { assert.equal(stopRun(db, runId), true); };
    try {
      runId = await start(latex, 'lem:a', 'proofSkeleton');
      assert.equal((await waitFor(runId, 'cancelled')).outcome, null, 'a stop is not a verdict on the proof');
    } finally {
      onSegment = null;
    }
    assert.equal(stopRun(db, runId), false, 'already stopped');
    assert.deepEqual(db.prepare('SELECT statusCache FROM claim_identities WHERE currentLabel = ?').get('lem:a'), { statusCache: 'pending' });
    assert.deepEqual(db.prepare('SELECT status FROM proof_steps WHERE auditRunId = ?').all(runId), [{ status: 'blocked' }]);

    const before = segmented;
    const next = await start(latex, 'lem:a', 'proofSkeleton', { budget: 'standard', resumeFromRunId: runId });
    assert.equal((await waitFor(next, 'finished')).outcome, 'verified');
    assert.equal(segmented, before, 'the split it paid for is reused');

    pauseNextAudit = true;
    const paused = await start(latex, 'lem:a', 'proofSkeleton');
    await waitFor(paused, 'paused');
    assert.equal(stopRun(db, paused), true, 'a run waiting for an answer can be stopped too');
    await waitFor(paused, 'cancelled');
  });

  await t.test('a resume reuses the faithfulness verdict only while its inputs are the same', async () => {
    const prover = (runId: string) => ({ budget: 'standard' as const, resumeFromRunId: runId });
    const first = await start(latex, 'lem:a', 'proofSkeleton');
    assert.equal((await waitFor(first, 'finished')).outcome, 'verified');

    backtranslated = 0;
    const second = await start(latex, 'lem:a', 'proofSkeleton', prover(first));
    assert.equal((await waitFor(second, 'finished')).outcome, 'verified');
    assert.equal(backtranslated, 0, 'no model call is spent on it');
    const verdicts = (id: string) => db.prepare('SELECT kind, verdict, artifactsJson FROM faithfulness_checks WHERE auditRunId = ? ORDER BY kind').all(id);
    assert.deepEqual(verdicts(second), verdicts(first), 'the verdict is on the new run too, for the next resume');

    // The surrounding text is part of what the statement means.
    const moved = String.raw`Throughout, $n$ is even.` + '\n\n' + latex;
    const third = await start(moved, 'lem:a', 'proofSkeleton', prover(second));
    await waitFor(third, 'finished');
    assert.ok(backtranslated > 0, 'checked again');

    // A run from before the key was stored, in the same document: carried only
    // if nothing accepted since could have changed a dependency.
    const { key: _key, ...old } = JSON.parse((verdicts(second)[1] as { artifactsJson: string }).artifactsJson) as Record<string, unknown>;
    db.prepare("UPDATE faithfulness_checks SET artifactsJson = ? WHERE auditRunId = ? AND kind = 'roundtrip'").run(JSON.stringify(old), second);
    backtranslated = 0;
    await waitFor(await start(latex, 'lem:a', 'proofSkeleton', prover(second)), 'finished');
    assert.ok(backtranslated > 0, 'other runs were accepted since');
    db.prepare("UPDATE audit_runs SET finishedAt = '2000-01-01' WHERE auditRunId != ?").run(second);
    backtranslated = 0;
    await waitFor(await start(latex, 'lem:a', 'proofSkeleton', prover(second)), 'finished');
    assert.equal(backtranslated, 0);
  });

  // The other side of that line: a step the model genuinely could not state is
  // a fact about the proof, and must keep reading as one.
  await t.test('a step the model cannot state is still proofIncomplete', async () => {
    stepFormalizationError = new Error('Model returned non-JSON response');
    try {
      const runId = await start(latex, 'lem:a', 'proofSkeleton');
      assert.equal((await waitFor(runId, 'finished')).outcome, 'proofIncomplete');
      assert.deepEqual(db.prepare('SELECT status FROM proof_steps WHERE auditRunId = ?').all(runId), [{ status: 'blocked' }]);
    } finally {
      stepFormalizationError = null;
    }
  });
});
