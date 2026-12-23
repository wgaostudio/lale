import type { Database } from 'better-sqlite3';
import {
  ArgumentCitation,
  ArgumentComposition,
  FaithfulnessVerdict,
  ProverBudgetPreset,
  TermMeaning,
  type ArgumentStep,
  type ProofArgument,
} from '@lale/protocol';
import { formalizedTerms, type FormalizedTerm } from '@lale/translator';
import type { FaithfulnessCheckResult } from './pipeline/faithfulness.js';
import type { UnfinishedProof } from './pipeline/agent/prover.js';
import type { CitationResult, PriorArgument, PriorStep } from './pipeline/proof-steps.js';

// ---------------------------------------------------------------------------
// The author's argument, as stored by a Check proof steps run
//
// Steps live in `proof_steps` (one row each, details in artifactsJson);
// citations and composition in `proof_arguments`. Both are written by the
// pipeline as JSON, so everything is read back through the protocol's own
// schemas: a row from an older build reports a field as absent rather than
// failing the side panel's parse.
// ---------------------------------------------------------------------------

function parseJson(text: string | null | undefined): unknown {
  if (!text) return null;
  try { return JSON.parse(text) as unknown; } catch { return null; }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ints = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)) : []);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

const STEP_STATUSES = new Set(['pending', 'checked', 'failed', 'blocked']);
const PROOF_STATUSES = new Set(['proved', 'refuted', 'unproved', 'skipped']);

export function readProofArgument(db: Database, runId: string): ProofArgument | null {
  const stepRows = db
    .prepare('SELECT idx, sourceText, status, artifactsJson FROM proof_steps WHERE auditRunId = ? ORDER BY idx')
    .all(runId) as Array<{ idx: number; sourceText: string; status: string; artifactsJson: string }>;
  const argumentRow = db
    .prepare('SELECT citationsJson, compositionJson, agentSpendUsd FROM proof_arguments WHERE auditRunId = ?')
    .get(runId) as { citationsJson: string; compositionJson: string | null; agentSpendUsd: number } | undefined;
  if (stepRows.length === 0 && !argumentRow) return null;

  const steps: ArgumentStep[] = stepRows.map((row) => {
    const artifacts = record(parseJson(row.artifactsJson));
    const proof = record(artifacts['proof']);
    const cites = Array.isArray(artifacts['cites'])
      ? (artifacts['cites'] as unknown[]).map((c) => (typeof c === 'number' ? c : num(record(c)['idx']))).filter((c): c is number => c !== null)
      : [];
    const proofStatus = str(proof['status']);
    return {
      idx: row.idx,
      claim: str(artifacts['claim']) ?? row.sourceText,
      sourceText: row.sourceText,
      status: (STEP_STATUSES.has(row.status) ? row.status : 'blocked') as ArgumentStep['status'],
      proofStatus: (proofStatus && PROOF_STATUSES.has(proofStatus) ? proofStatus : 'skipped') as ArgumentStep['proofStatus'],
      closedBy: str(proof['closedBy']),
      uses: ints(artifacts['uses']),
      cites,
      leanStatement: str(artifacts['leanSource']),
      backtranslation: str(artifacts['backtranslation']),
      diagnostics: [...strings(artifacts['diagnostics']), ...strings(proof['diagnostics'])],
      report: str(proof['report']),
      refutation: str(proof['refutationSource']),
      spentUsd: num(proof['spentUsd']),
      turns: num(proof['turns']),
      reusedFrom: str(artifacts['reusedFrom']),
    };
  });

  const rawCitations = parseJson(argumentRow?.citationsJson);
  const citations = (Array.isArray(rawCitations) ? rawCitations : [])
    .map((c) => ArgumentCitation.safeParse(c).data)
    .filter((c): c is ArgumentCitation => c !== undefined);
  const compositionRecord = record(parseJson(argumentRow?.compositionJson));
  const composition = ArgumentComposition.safeParse(compositionRecord).data ?? null;

  return {
    steps,
    citations,
    composition,
    agentSpendUsd: argumentRow?.agentSpendUsd ?? 0,
    proverModel: str(compositionRecord['proverModel']),
    budget: ProverBudgetPreset.safeParse(compositionRecord['budget']).data ?? null,
  };
}

/** Where the meaning of each of the claim's terms came from, for a run that stated it in Lean. */
export function readTermMeanings(db: Database, runId: string): TermMeaning[] {
  const row = db.prepare('SELECT artifactsJson FROM frozen_headers WHERE auditRunId = ? ORDER BY rowid DESC LIMIT 1')
    .get(runId) as { artifactsJson: string } | undefined;
  const meanings = record(parseJson(row?.artifactsJson))['termMeanings'];
  return (Array.isArray(meanings) ? meanings : [])
    .map((m) => TermMeaning.safeParse(m).data)
    .filter((m): m is TermMeaning => m !== undefined);
}

function readUnfinished(value: unknown): UnfinishedProof | null {
  const work = record(value);
  const files = (Array.isArray(work['files']) ? work['files'] : []).flatMap((entry) => {
    const path = str(record(entry)['path']);
    const content = str(record(entry)['content']);
    return path !== null && content !== null ? [{ path, content }] : [];
  });
  const proof = str(work['proof']) ?? '';
  return files.length || proof.trim() ? { files, proof, note: str(work['note']) } : null;
}

/**
 * What a resumed run needs from an earlier one: the run must be a finished
 * or stopped Check proof steps run of the same claim label in the same project. Returns
 * a reason instead when it is not, so the run can say why it will not resume.
 */
export function readPriorArgument(
  db: Database,
  runId: string,
  projectId: string,
  label: string | null,
): { prior: PriorArgument; statement: string; frozen: { theoremName: string; leanSource: string; terms: FormalizedTerm[] } | null } | string {
  const run = db.prepare(
    `SELECT ar.projectId, ar.status, ar.mode, cr.label, cr.statement, cr.proofText
     FROM audit_runs ar JOIN claim_revisions cr ON cr.claimRevisionId = ar.targetClaimRevisionId
     WHERE ar.auditRunId = ?`,
  ).get(runId) as { projectId: string; status: string; mode: string; label: string | null; statement: string; proofText: string | null } | undefined;
  if (!run) return `run ${runId} not found`;
  if (run.projectId !== projectId) return `run ${runId} belongs to another project, whose definitions its steps were stated against`;
  if (run.mode !== 'proofSkeleton') return `run ${runId} was not a Check proof steps run`;
  // A run the person stopped saved its steps like any other.
  if (run.status !== 'finished' && run.status !== 'cancelled') return `run ${runId} has not finished`;
  if ((run.label ?? null) !== (label ?? null)) return `run ${runId} checked ${run.label ?? 'another claim'}, not ${label ?? 'this claim'}`;

  const stepRows = db
    .prepare('SELECT idx, sourceText, status, artifactsJson FROM proof_steps WHERE auditRunId = ? ORDER BY idx')
    .all(runId) as Array<{ idx: number; sourceText: string; status: string; artifactsJson: string }>;
  const steps: PriorStep[] = stepRows.map((row) => {
    const a = record(parseJson(row.artifactsJson));
    const proof = record(a['proof']);
    const unfinished = readUnfinished(proof['unfinished']);
    const proofStatus = str(proof['status']);
    const cites = Array.isArray(a['cites'])
      ? (a['cites'] as unknown[]).map((c) => (typeof c === 'number' ? c : num(record(c)['idx']))).filter((c): c is number => c !== null)
      : [];
    return {
      idx: row.idx,
      claim: str(a['claim']) ?? row.sourceText,
      sourceText: row.sourceText,
      uses: ints(a['uses']),
      cites,
      status: (row.status === 'checked' || row.status === 'failed' ? row.status : 'blocked'),
      leanSource: str(a['leanSource']),
      theoremName: str(a['theoremName']),
      backtranslation: str(a['backtranslation']),
      proof: {
        status: (proofStatus && PROOF_STATUSES.has(proofStatus) ? proofStatus : 'skipped') as PriorStep['proof']['status'],
        closedBy: str(proof['closedBy']),
        leanSource: str(proof['leanSource']),
        diagnostics: strings(proof['diagnostics']),
        report: str(proof['report']),
        refutationSource: str(proof['refutationSource']),
        ...(unfinished ? { unfinished } : {}),
      },
    };
  });

  const argumentRow = db.prepare('SELECT citationsJson FROM proof_arguments WHERE auditRunId = ?')
    .get(runId) as { citationsJson: string } | undefined;
  const rawCitations = parseJson(argumentRow?.citationsJson);
  const citations: CitationResult[] = (Array.isArray(rawCitations) ? rawCitations : []).flatMap((entry) => {
    const c = record(entry);
    const status = str(c['status']);
    if (!status || !['assumed', 'discharged', 'rejected', 'unstated'].includes(status)) return [];
    return [{
      idx: num(c['idx']) ?? 0,
      name: str(c['name']) ?? '',
      statement: str(c['statement']) ?? '',
      // Older runs did not store it; such a citation never matches and is checked again.
      sourceText: str(c['sourceText']) ?? '',
      leanName: str(c['leanName']) ?? '',
      leanSource: str(c['leanSource']),
      status: status as CitationResult['status'],
      reason: str(c['reason']) ?? '',
      backtranslation: str(c['backtranslation']),
      ...(str(c['inheritedFrom']) ? { inheritedFrom: str(c['inheritedFrom'])! } : {}),
    }];
  });

  const frozenRow = db.prepare('SELECT theoremName, artifactsJson FROM frozen_headers WHERE auditRunId = ? LIMIT 1')
    .get(runId) as { theoremName: string; artifactsJson: string } | undefined;
  const frozenArtifacts = record(parseJson(frozenRow?.artifactsJson));
  const frozenSource = str(frozenArtifacts['leanSource']);
  const frozen = frozenRow && frozenSource && frozenArtifacts['artifactKind'] === 'theorem'
    ? {
        theoremName: frozenRow.theoremName,
        leanSource: frozenSource,
        terms: formalizedTerms(frozenArtifacts['terms']),
      }
    : null;

  return { prior: { runId, steps, citations, proofText: run.proofText }, statement: run.statement, frozen };
}

/**
 * The faithfulness verdict of an earlier run, if asking again would be asking
 * the same question. The caller has already established that the frozen Lean
 * statement is that run's, and rechecked it.
 *
 * `key` hashes everything the verdict depended on. Runs from before it was
 * stored have none; for those the same must follow from the records: the same
 * document snapshot (so the same claim and surrounding text), the same
 * toolchain, and nothing accepted in the project since that run began, which
 * could have changed what a dependency means. Only a passing verdict is
 * carried: anything else ended the run before it reached the steps.
 */
export function readPriorFaithfulness(
  db: Database,
  priorRunId: string,
  runId: string,
  key: string,
): FaithfulnessCheckResult | null {
  const latest = (kind: string) => db.prepare(
    `SELECT verdict, artifactsJson FROM faithfulness_checks
     WHERE auditRunId = ? AND kind = ? ORDER BY createdAt DESC, rowid DESC LIMIT 1`,
  ).get(priorRunId, kind) as { verdict: string; artifactsJson: string } | undefined;
  const roundtrip = latest('roundtrip');
  const backtranslation = latest('backtranslation');
  if (!roundtrip || !backtranslation) return null;

  const verdict = FaithfulnessVerdict.safeParse(roundtrip.verdict).data;
  if (verdict !== 'faithful' && verdict !== 'likelyFaithful') return null;

  const r = record(parseJson(roundtrip.artifactsJson));
  const storedKey = str(r['key']);
  if (storedKey !== null ? storedKey !== key : !sameInputsByRecord(db, priorRunId, runId)) return null;

  const b = record(parseJson(backtranslation.artifactsJson));
  const agreement = str(b['agreement']);
  return {
    verdict,
    backtranslationAgreement: agreement === 'agree' || agreement === 'uncertain' ? agreement : null,
    backtranslatedNL: str(b['backtranslatedNL']),
    roundtripTier: r['tier'] === 1 || r['tier'] === 2 ? r['tier'] : null,
    roundtripEvidence: str(r['evidence']),
    s2Source: str(r['s2Source']),
    totalUsage: { inputTokens: 0, outputTokens: 0 },
  };
}

function sameInputsByRecord(db: Database, priorRunId: string, runId: string): boolean {
  const same = db.prepare(
    `SELECT 1 FROM audit_runs p JOIN audit_runs n ON n.auditRunId = ?
     WHERE p.auditRunId = ? AND p.projectId = n.projectId
       AND p.snapshotId IS NOT NULL AND p.snapshotId = n.snapshotId
       AND p.targetClaimRevisionId IS NOT NULL AND p.targetClaimRevisionId = n.targetClaimRevisionId
       AND p.leanVersion = n.leanVersion AND p.mathlibRevision = n.mathlibRevision`,
  ).get(runId, priorRunId);
  if (!same) return false;
  return !db.prepare(
    `SELECT 1 FROM audit_runs p JOIN audit_runs o ON o.projectId = p.projectId
     WHERE p.auditRunId = ? AND o.auditRunId NOT IN (p.auditRunId, ?)
       AND o.finishedAt >= p.startedAt
       AND o.outcome IN ('formalized', 'verified', 'verifiedGivenCitations')`,
  ).get(priorRunId, runId);
}
