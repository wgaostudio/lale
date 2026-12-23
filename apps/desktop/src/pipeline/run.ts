import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import {
  isVerifiableClaimKind,
  PARSER_VERSION,
  parseLatexDocument,
  type ParsedDocument,
} from '@lale/document-parser';
import { LeanRunner, containsObligation } from '@lale/lean-runner';
import { RunBudget, ModelClient, informalAudit as runInformalAudit, type TokenPricing } from '@lale/translator';
import type { VerificationOutcome, RunPhase } from '@lale/protocol';
import type { AuditRunRow, ProviderConfigRow } from '../db.js';
import {
  buildAuditGraph,
  selectReachableContext,
  formatDependencyDeclarations,
  type NormalizedClaimContext,
} from './context.js';
import {
  composeLeanFile,
  formalizeAndCheck,
  formalizeDefinitionAndCheck,
  type FormalizeProgressEvent,
  type StatementAttempt,
} from './formalize.js';
import { describeUnsourced, isUnsourced, resolveTerms } from './terms.js';
import { checkDefinitionFaithfulness, checkFaithfulness } from './faithfulness.js';
import { ACCEPTABLE_FAITHFULNESS, runFinalGate } from './gate.js';
import {
  AGENT_BUDGET_PRESETS,
  checkProofSkeleton,
  ProofStepsInterruptedError,
  type ProofSkeletonResult,
} from './proof-steps.js';
import type { AgentEvent } from './agent/prover.js';
import type { InheritedAssumption } from './context.js';
import { mathlibSourceRoot } from './agent/mathlib-search.js';
import { extractLeanImports, getMathlibImportIndex } from './mathlib-index.js';
import { DEFAULT_RUN_CAP_USD, ProverOptions, type VerificationMode } from '@lale/protocol';
import { getAccountBalance, getModelPricing, formatUsd } from '../pricing.js';
import { withHeartbeat } from './heartbeat.js';
import { sha256 } from './hash.js';
import { readPriorArgument, readPriorFaithfulness } from '../argument.js';

// ---------------------------------------------------------------------------
// Key storage (keytar only — keys are entered in the extension settings UI)
// ---------------------------------------------------------------------------

async function resolveApiKey(config: ProviderConfigRow): Promise<string> {
  if (!config.apiKeyRef) {
    throw new Error(
      `No API key configured for ${config.role} model ${config.modelId}. ` +
        `Add your OpenRouter API key in the lale extension settings.`,
    );
  }

  // Try keytar (OS secure storage).
  try {
    const keytar = await import('keytar');
    const [service, account] = config.apiKeyRef.split(':');
    if (!service || !account) throw new Error(`Invalid keyRef format: ${config.apiKeyRef}`);
    const key = await keytar.default.getPassword(service, account);
    if (!key) throw new Error(`Key not found in keychain for ref: ${config.apiKeyRef}`);
    return key;
  } catch (err) {
    throw new Error(`Failed to retrieve API key: ${String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Budget tracking
// ---------------------------------------------------------------------------

function checkBudget(budget: RunBudget): void {
  if (budget.inputTokens + budget.outputTokens >= budget.cap) throw new Error('Run token budget exhausted');
}

// ---------------------------------------------------------------------------
// Run event helpers
// ---------------------------------------------------------------------------

type EventEmitter = (
  phase: RunPhase,
  level: 'info' | 'warning' | 'error',
  message: string,
  payload?: unknown,
) => void;

function makeEventEmitter(db: Database, auditRunId: string): EventEmitter {
  return (phase, level, message, payload) => {
    const event = {
      eventId: randomUUID(),
      auditRunId,
      timestamp: new Date().toISOString(),
      phase,
      level,
      message,
      payload,
    };

    db.prepare(
      `INSERT INTO run_events (eventId, auditRunId, timestamp, phase, level, message, payloadJson)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.eventId,
      event.auditRunId,
      event.timestamp,
      event.phase,
      event.level,
      event.message,
      payload !== undefined ? JSON.stringify(payload) : null,
    );

    emitSse(auditRunId, 'run_event', event);
    logRunEvent(event);
  };
}

function logRunEvent(event: {
  auditRunId: string;
  phase: RunPhase;
  level: 'info' | 'warning' | 'error';
  message: string;
  payload?: unknown;
}): void {
  const log = event.level === 'error' ? console.error : event.level === 'warning' ? console.warn : console.info;
  const runPrefix = event.auditRunId.slice(0, 8);
  const payload = summarizePayload(event.payload);
  log(`[lale run ${runPrefix}] [${event.phase}] ${event.message}${payload ? ` ${payload}` : ''}`);
}

function summarizePayload(payload: unknown): string {
  if (payload === undefined) return '';
  try {
    const serialized = JSON.stringify(payload);
    return serialized.length > 1400 ? `${serialized.slice(0, 1400)}…` : serialized;
  } catch {
    return String(payload);
  }
}

function updateRunStatus(
  db: Database,
  auditRunId: string,
  status: string,
  phase?: string,
  outcome?: string,
  finishedAt?: string,
  durationMs?: number,
): void {
  db.prepare(
    `UPDATE audit_runs SET status = ?, phase = ?, outcome = ?, finishedAt = ?, durationMs = ?
     WHERE auditRunId = ?`,
  ).run(status, phase ?? null, outcome ?? null, finishedAt ?? null, durationMs ?? null, auditRunId);
}

function updateClaimStatusCacheForOutcome(
  db: Database,
  auditRunId: string,
  outcome: VerificationOutcome,
): void {
  setClaimStatusCache(db, auditRunId, claimStatusForOutcome(outcome));
}

function setClaimStatusCache(db: Database, auditRunId: string, statusCache: string): void {
  db.prepare(
    `UPDATE claim_identities
     SET statusCache = ?
     WHERE claimIdentityId = (
       SELECT cr.claimIdentityId
       FROM audit_runs ar
       JOIN claim_revisions cr ON cr.claimRevisionId = ar.targetClaimRevisionId
       WHERE ar.auditRunId = ?
     )`,
  ).run(statusCache, auditRunId);
}

function claimStatusForOutcome(outcome: VerificationOutcome): string {
  switch (outcome) {
    case 'verified':
      return 'verified';
    // Its own status, never `verified`: claims that cite it must not inherit a
    // pass that rests on unproved citations.
    case 'verifiedGivenCitations':
      return 'verifiedGivenCitations';
    case 'formalized':
      return 'formalized';
    case 'dependencyMissing':
    case 'verificationBlocked':
      return 'blocked';
    default:
      return 'failed';
  }
}

export class InformalAuditNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InformalAuditNotFoundError';
  }
}

export interface InformalAuditAcknowledgementResult {
  acknowledgedAt: string;
  resumed: boolean;
  wasPaused: boolean;
}

// ---------------------------------------------------------------------------
// SSE subscriber registry (keyed by runId)
// ---------------------------------------------------------------------------

type SseCallback = (event: string) => void;

const sseSubscribers = new Map<string, Set<SseCallback>>();

export function subscribeSse(runId: string, callback: SseCallback): () => void {
  let set = sseSubscribers.get(runId);
  if (!set) {
    set = new Set();
    sseSubscribers.set(runId, set);
  }
  set.add(callback);
  return () => {
    set!.delete(callback);
    if (set!.size === 0) sseSubscribers.delete(runId);
  };
}

function emitSse(runId: string, eventName: string, data: unknown): void {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const cb of sseSubscribers.get(runId) ?? []) cb(payload);
}

// ---------------------------------------------------------------------------
// Build model clients from DB config rows
// ---------------------------------------------------------------------------

function heartbeatTick(emit: EventEmitter, phase: RunPhase, label: string): (elapsedMs: number) => void {
  return (elapsedMs) =>
    emit(phase, 'info', `${label}: still working (${Math.round(elapsedMs / 1000)}s)`, { elapsedMs });
}

function formatSpend(budget: RunBudget): string {
  const spent = budget.spentUsd;
  return spent === null ? '' : ` (${formatUsd(spent)})`;
}

/**
 * Prices the run and checks the account can pay for it. Returns false only when
 * the balance cannot cover a single worst-case request — the condition that
 * otherwise surfaces as a 402 partway through, after earlier calls have already
 * been billed. A balance that merely looks tight is reported, not blocked.
 */
async function preflightCost(
  db: Database,
  config: PipelineConfig,
  budget: RunBudget,
  mode: VerificationMode,
  emit: EventEmitter,
): Promise<boolean> {
  const proposerRow = db
    .prepare('SELECT * FROM model_provider_configs WHERE providerConfigId = ?')
    .get(config.proposerConfigId) as ProviderConfigRow | undefined;
  if (!proposerRow) return true;

  const pricing = await getModelPricing(proposerRow.baseUrl, proposerRow.modelId);
  if (!pricing) {
    emit('selectContext', 'info', 'Model prices unavailable; tracking tokens only');
    return true;
  }
  budget.pricing = pricing;

  const worstCaseUsd = budget.remainingWorstCaseUsd ?? 0;
  // The provider holds credit against `max_tokens` for the whole request, so a
  // single request needs the ceiling covered up front, not the average.
  const singleRequestUsd = (proposerRow.maxTokens ?? 32_768) * pricing.completion;

  let balanceNote = '';
  try {
    const balance = await getAccountBalance(proposerRow.baseUrl, await resolveApiKey(proposerRow));
    if (balance) {
      balanceNote = `, balance ${formatUsd(balance.remainingUsd)}`;
      if (balance.remainingUsd < singleRequestUsd) {
        emit(
          'selectContext',
          'error',
          `Insufficient credit: one request reserves up to ${formatUsd(singleRequestUsd)} but the balance is ${formatUsd(balance.remainingUsd)}. Add credits at https://openrouter.ai/credits.`,
        );
        return false;
      }
    }
  } catch {
    // No key, no keychain, or the endpoint is down: let the run proceed and let
    // the provider be the authority on whether it can be paid for.
  }

  emit(
    'selectContext',
    'info',
    `Cost ceiling for this run${mode === 'proofSkeleton' ? ', not counting the step prover, which is billed on top' : ''}: ${formatUsd(worstCaseUsd)} (${budget.cap} tokens at ${formatUsd(pricing.completion * 1_000_000)}/M output)${balanceNote}`,
  );
  return true;
}

/** The step prover's model and its prices, or why it cannot run: without prices its spend has no bound. */
async function pricedProver(
  db: Database,
  config: PipelineConfig,
  chosenModel: string | undefined,
  runPricing: TokenPricing | null,
): Promise<{ model: string; pricing: TokenPricing } | string> {
  const row = db
    .prepare('SELECT * FROM model_provider_configs WHERE providerConfigId = ?')
    .get(config.proposerConfigId) as ProviderConfigRow | undefined;
  if (!row) return `Provider config not found: ${config.proposerConfigId}`;
  const model = chosenModel ?? row.modelId;
  const pricing = (model === row.modelId ? runPricing : null) ?? await getModelPricing(row.baseUrl, model);
  return pricing ? { model, pricing }
    : `No price found for model "${model}", so what checking the proof costs cannot be limited, and the proof was not checked. `
      + 'Either the price list at openrouter.ai could not be reached, or it does not list this model (see openrouter.ai/models).';
}

async function buildModelClient(
  db: Database,
  configId: string,
  budget: RunBudget,
  emit: EventEmitter,
  auditRunId: string,
  modelOverride?: string,
): Promise<ModelClient> {
  const stored = db
    .prepare('SELECT * FROM model_provider_configs WHERE providerConfigId = ?')
    .get(configId) as ProviderConfigRow | undefined;

  if (!stored) throw new Error(`Provider config not found: ${configId}`);
  // Same provider, key and effort; only the model differs. Every supported
  // prover model is on OpenRouter, so the stored key serves it.
  const row: ProviderConfigRow = modelOverride ? { ...stored, modelId: modelOverride } : stored;

  const apiKey = await resolveApiKey(row);

  // Events are attributed to whatever phase the run is in when the model
  // answers, which can be several stages after the client was built.
  const currentPhase = (): RunPhase => {
    const row = db
      .prepare('SELECT phase FROM audit_runs WHERE auditRunId = ?')
      .get(auditRunId) as { phase: RunPhase | null } | undefined;
    return row?.phase ?? 'complete';
  };

  const clientConfig: import('@lale/translator').ModelClientConfig = {
    apiKey, budget,
    onNotice: message => emit(currentPhase(), 'warning', message, { model: row.modelId, role: row.role }),
    onUsage: usage => emit(currentPhase(), 'info', 'Model request completed', { model: row.modelId, role: row.role, reasoningEffort: row.reasoningEffort, usage, totalTokens: budget.inputTokens + budget.outputTokens }),
    modelId: row.modelId,
    ...(row.reasoningEffort ? { reasoningEffort: row.reasoningEffort } : {}),
    ...(row.baseUrl != null ? { baseURL: row.baseUrl } : {}),
    ...(row.maxTokens != null ? { maxTokens: row.maxTokens } : {}),
    ...(row.temperature != null ? { temperature: row.temperature } : {}),
    timeoutMs: modelTimeoutMs(),
  };
  return new ModelClient(clientConfig);
}

function modelTimeoutMs(): number {
  const raw = process.env['LALE_MODEL_TIMEOUT_MS'];
  if (!raw) return 600_000;

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 600_000;
}

// ---------------------------------------------------------------------------
// Save snapshot to DB and resolve claim revision
// ---------------------------------------------------------------------------

function upsertSnapshot(
  db: Database,
  projectId: string,
  doc: ParsedDocument,
  documentText: string,
  parserVersion: string,
): string {
  const existing = db
    .prepare(
      `SELECT snapshotId FROM document_snapshots
       WHERE projectId = ? AND documentFingerprint = ? AND parserVersion = ?`,
    )
    .get(projectId, doc.fingerprint, parserVersion) as { snapshotId: string } | undefined;

  if (existing) return existing.snapshotId;

  const snapshotId = randomUUID();
  db.prepare(
    `INSERT INTO document_snapshots
       (snapshotId, projectId, documentFingerprint, parserVersion, capturedAt, documentText, parsedDocumentJson, issuesJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    snapshotId,
    projectId,
    doc.fingerprint,
    parserVersion,
    new Date().toISOString(),
    documentText,
    JSON.stringify(doc),
    JSON.stringify(doc.issues),
  );

  return snapshotId;
}

// ---------------------------------------------------------------------------
// Staleness propagation (§12)
// ---------------------------------------------------------------------------

/**
 * Marks the changed claim stale, along with everything that transitively
 * depends on it — editing a lemma invalidates the theorems that cite it.
 *
 * The graph comes from the parse the run is already holding. The `§10.6`
 * `dependency_edges` table was designed for this, but an edge row keys both
 * endpoints to `claim_revisions` and a run materializes a revision only for its
 * own target, so filling it would mean persisting a revision for every claim in
 * the document. The parser has already resolved these edges, and reading them
 * needs no new rows at all.
 */
export function propagateStaleness(
  db: Database,
  projectId: string,
  doc: ParsedDocument,
  changedClaimId: string,
): void {
  // `edge.from` depends on `edge.to`, so dependents are found by walking back.
  const dependents = new Map<string, string[]>();
  for (const edge of doc.edges) {
    const existing = dependents.get(edge.to);
    if (existing) existing.push(edge.from);
    else dependents.set(edge.to, [edge.from]);
  }

  // Only a claim that had been established loses something by going stale;
  // pending and failed ones are already not verified.
  const markStale = db.prepare(
    `UPDATE claim_identities SET statusCache = 'stale'
     WHERE claimIdentityId = ? AND statusCache IN ('verified','verifiedByOverride','formalized')`,
  );
  const findIdentity = db.prepare(
    'SELECT claimIdentityId FROM claim_identities WHERE projectId = ? AND currentLabel = ?',
  );
  const claimsById = new Map(doc.claims.map((claim) => [claim.id, claim]));

  const visited = new Set<string>();
  const queue = [changedClaimId];

  while (queue.length > 0) {
    const claimId = queue.shift()!;
    if (visited.has(claimId)) continue;
    visited.add(claimId);

    // Identities exist only for claims that have been run before; the rest have
    // nothing cached to invalidate, but their dependents still might.
    const identityKey = claimsById.get(claimId)?.label ?? claimId;
    const identity = findIdentity.get(projectId, identityKey) as
      | { claimIdentityId: string }
      | undefined;
    if (identity) markStale.run(identity.claimIdentityId);

    queue.push(...(dependents.get(claimId) ?? []));
  }
}

function upsertClaimRevision(
  db: Database,
  projectId: string,
  snapshotId: string,
  claimId: string,
  doc: ParsedDocument,
): string {
  const claim = doc.claims.find((c) => c.id === claimId);
  if (!claim) throw new Error(`Claim not found in parsed document: ${claimId}`);

  // Find or create claim identity.
  let identity = db
    .prepare(
      `SELECT claimIdentityId FROM claim_identities WHERE projectId = ? AND currentLabel = ?`,
    )
    .get(projectId, claim.label ?? claimId) as { claimIdentityId: string } | undefined;

  const identityWasNew = !identity;

  if (!identity) {
    const identityId = randomUUID();
    db.prepare(
      `INSERT INTO claim_identities (claimIdentityId, projectId, currentLabel, currentKind, firstSeenAt, lastSeenAt, statusCache)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      identityId,
      projectId,
      claim.label ?? null,
      claim.kind,
      new Date().toISOString(),
      new Date().toISOString(),
      'pending',
    );
    identity = { claimIdentityId: identityId };
  } else {
    db.prepare(
      `UPDATE claim_identities SET lastSeenAt = ?, currentKind = ? WHERE claimIdentityId = ?`,
    ).run(new Date().toISOString(), claim.kind, identity.claimIdentityId);
  }

  // Upsert claim revision.
  const existing = db
    .prepare(
      `SELECT claimRevisionId FROM claim_revisions
       WHERE claimIdentityId = ? AND claimFingerprint = ?`,
    )
    .get(identity.claimIdentityId, claim.fingerprint) as { claimRevisionId: string } | undefined;

  if (existing) return existing.claimRevisionId;

  // New revision for an existing identity — propagate staleness to verified dependents.
  if (!identityWasNew) {
    propagateStaleness(db, projectId, doc, claimId);
  }

  const revisionId = randomUUID();
  const proofFingerprint = claim.proof ? sha256(claim.proof.text) : null;

  db.prepare(
    `INSERT INTO claim_revisions
       (claimRevisionId, claimIdentityId, snapshotId, label, kind, title, statement, body, proofText,
        startLine, endLine, startOffset, endOffset, claimFingerprint, proofFingerprint, dependenciesJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    revisionId,
    identity.claimIdentityId,
    snapshotId,
    claim.label ?? null,
    claim.kind,
    claim.title ?? null,
    claim.statement,
    claim.body,
    claim.proof?.text ?? null,
    claim.startLine,
    claim.endLine,
    claim.startOffset,
    claim.endOffset,
    claim.fingerprint,
    proofFingerprint,
    JSON.stringify(claim.dependencies),
  );

  return revisionId;
}

// ---------------------------------------------------------------------------
// Main pipeline entry point
// ---------------------------------------------------------------------------

export interface PipelineInput {
  requestId: string;
  projectId: string;
  claimId: string;
  documentText: string;
  parsedDocumentFingerprint: string;
  parserVersion: string;
  leanProjectDir: string;
  mode: VerificationMode;
  prover?: ProverOptions;
}

/** Per-run caps, used both to start a run and to rehydrate a paused one. */
export const DEFAULT_TOKEN_BUDGET_CAP = 250_000;

// The agent's own ledger: a runaway guard only. Its dollar budgets bound spend.
const AGENT_LEDGER_TOKEN_CAP = 2_000_000_000;
const AGENT_LEDGER_MAX_CALLS = 20_000;
/** Agent turns are logged every this many turns, not every turn. */
const AGENT_TURN_EVENT_EVERY = 10;

function describeAgentEvent(scope: string, event: AgentEvent): string {
  switch (event.type) {
    case 'turn':
      return `Agent (${scope}): turn ${event.turn}, ${formatUsd(event.spentUsd)} spent`;
    case 'pushback':
      return `Agent (${scope}) tried to give up at ${formatUsd(event.spentUsd)}; sent back to work (floor ${formatUsd(event.floorUsd)})`;
    case 'stop':
      return `Agent (${scope}) stopped: ${event.reason} after ${event.turn} turns, ${formatUsd(event.spentUsd)}`;
    case 'tool':
      return `Agent (${scope}): ${event.tool}`;
  }
}
export const DEFAULT_WALL_CLOCK_CAP_MS = 60_000;

export interface PipelineConfig {
  leanVersion: string;
  mathlibRevision: string;
  proposerConfigId: string;
  formalizerConfigId: string;
  auxiliaryConfigId: string;
  tokenBudgetCap: number;
  wallClockCapMs: number;
}

interface ExecutePipelineOptions {
  initialTokenUsage?: {
    inputTokens: number;
    outputTokens: number;
  };
  skipInformalAudit?: boolean;
}

export async function runPipeline(
  db: Database,
  input: PipelineInput,
  config: PipelineConfig,
): Promise<string> {
  // Create the audit run record immediately.
  const auditRunId = randomUUID();
  const startedAt = new Date().toISOString();

  db.prepare(
    `INSERT INTO audit_runs
       (auditRunId, projectId, requestId, mode, proverOptionsJson, status, phase, startedAt,
        leanVersion, mathlibRevision, proposerConfigId, formalizerConfigId, auxiliaryConfigId)
     VALUES (?, ?, ?, ?, ?, 'queued', 'parseSnapshot', ?, ?, ?, ?, ?, ?)`,
  ).run(
    auditRunId,
    input.projectId,
    input.requestId,
    input.mode,
    input.prover ? JSON.stringify(input.prover) : null,
    startedAt,
    config.leanVersion,
    config.mathlibRevision,
    config.proposerConfigId,
    config.formalizerConfigId,
    config.auxiliaryConfigId,
  );

  // Run asynchronously without blocking the caller.
  void executePipeline(db, auditRunId, input, config, startedAt);

  return auditRunId;
}

/** Runs in progress, by id, so a request can stop one. */
const activeRuns = new Map<string, AbortController>();

/**
 * Stops a run. A model request already sent is billed whether or not anyone
 * waits for it, so the run ends when that request returns, with its finished
 * steps saved for a later run to continue from. False if it is not running.
 */
export function stopRun(db: Database, auditRunId: string): boolean {
  const controller = activeRuns.get(auditRunId);
  if (controller) {
    if (!controller.signal.aborted) {
      controller.abort();
      const row = db.prepare('SELECT phase FROM audit_runs WHERE auditRunId = ?').get(auditRunId) as { phase: RunPhase | null } | undefined;
      makeEventEmitter(db, auditRunId)(row?.phase ?? 'complete', 'info', 'Stopping once the request in progress returns');
    }
    return true;
  }
  // Paused on an advisory: nothing is executing, so there is nothing to wait for.
  const paused = db.prepare("SELECT startedAt FROM audit_runs WHERE auditRunId = ? AND status = 'paused'")
    .get(auditRunId) as { startedAt: string } | undefined;
  if (!paused) return false;
  markStopped(db, auditRunId, paused.startedAt);
  return true;
}

function markStopped(db: Database, auditRunId: string, startedAt: string): void {
  updateRunStatus(db, auditRunId, 'cancelled', 'complete', undefined, new Date().toISOString(),
    Date.now() - new Date(startedAt).getTime());
  setClaimStatusCache(db, auditRunId, 'pending');
  makeEventEmitter(db, auditRunId)('complete', 'info', 'Run stopped');
  emitSse(auditRunId, 'complete', { auditRunId, status: 'cancelled' });
}

export async function acknowledgeInformalAudit(
  db: Database,
  auditRunId: string,
  reason: string,
  leanProjectDir: string,
): Promise<InformalAuditAcknowledgementResult> {
  const trimmedReason = reason.trim();
  if (!trimmedReason) throw new Error('Acknowledgement reason is required.');

  const audit = db
    .prepare(
      `SELECT informalAuditId, paused
       FROM informal_audits
       WHERE auditRunId = ?
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(auditRunId) as { informalAuditId: string; paused: number } | undefined;

  if (!audit) {
    throw new InformalAuditNotFoundError('No informal audit found for this run');
  }

  const run = db
    .prepare('SELECT * FROM audit_runs WHERE auditRunId = ?')
    .get(auditRunId) as AuditRunRow | undefined;

  if (!run) {
    throw new InformalAuditNotFoundError('Run not found');
  }

  const acknowledgedAt = new Date().toISOString();
  const wasPaused = run.status === 'paused' && audit.paused === 1;

  db.prepare(
    `UPDATE informal_audits
     SET paused = 0, overriddenAt = ?, overrideReason = ?
     WHERE informalAuditId = ?`,
  ).run(acknowledgedAt, trimmedReason, audit.informalAuditId);

  const emit = makeEventEmitter(db, auditRunId);
  emit(
    'informalAudit',
    'info',
    wasPaused
      ? 'Advisory acknowledged; resuming formal verification'
      : 'Advisory acknowledged',
    {
      paused: false,
      overridden: true,
      overrideReason: trimmedReason,
      overriddenAt: acknowledgedAt,
    },
  );

  if (wasPaused) {
    void resumePipelineAfterInformalAcknowledgement(db, auditRunId, leanProjectDir);
  }

  return { acknowledgedAt, resumed: wasPaused, wasPaused };
}

async function executePipeline(
  db: Database,
  auditRunId: string,
  input: PipelineInput,
  config: PipelineConfig,
  startedAt: string,
  options: ExecutePipelineOptions = {},
): Promise<void> {
  const emit = makeEventEmitter(db, auditRunId);
  const budget = new RunBudget(config.tokenBudgetCap,
    options.initialTokenUsage?.inputTokens ?? 0, options.initialTokenUsage?.outputTokens ?? 0);
  const controller = new AbortController();
  activeRuns.set(auditRunId, controller);
  budget.signal = controller.signal;

  const finish = (outcome: VerificationOutcome, phase: RunPhase = 'complete'): void => {
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - new Date(startedAt).getTime();
    updateRunStatus(db, auditRunId, 'finished', phase, outcome, finishedAt, durationMs);
    updateClaimStatusCacheForOutcome(db, auditRunId, outcome);
    emit(phase, 'info', `Run finished: ${outcome}`, { outcome });
    emitSse(auditRunId, 'complete', { auditRunId, outcome });
  };

  try {
    updateRunStatus(db, auditRunId, 'running', 'parseSnapshot');

    // ── §3.1-3.2 Parse snapshot ──────────────────────────────────────────
    emit('parseSnapshot', 'info', 'Parsing document snapshot');
    const doc: ParsedDocument = parseLatexDocument(input.documentText);

    if (doc.fingerprint !== input.parsedDocumentFingerprint) {
      emit('parseSnapshot', 'warning', 'Document fingerprint mismatch — using desktop parse');
    }

    const targetClaim = doc.claims.find((claim) => claim.id === input.claimId);
    if (!targetClaim) {
      emit('parseSnapshot', 'error', `Document item not found: ${input.claimId}`);
      finish('verificationBlocked', 'parseSnapshot');
      return;
    }
    // Definitions never carry a proof; `formalizeOnly` opts a provable claim
    // out of proof generation for this run.
    const targetIsTheorem = isVerifiableClaimKind(targetClaim.kind);
    const targetNeedsProof = targetIsTheorem && input.mode !== 'formalizeOnly';
    const artifactLabel = targetIsTheorem ? 'Statement' : 'Definition';
    if (input.mode === 'formalizeOnly' && targetIsTheorem) {
      emit('selectContext', 'info', 'Formalize-only run: statement and faithfulness checks, no proof attempt');
    }
    if (doc.issues.some(issue => issue.severity === 'error')) {
      emit('parseSnapshot', 'error', 'Resolve document parser errors before verification');
      finish('verificationBlocked', 'parseSnapshot');
      return;
    }

    const snapshotId = upsertSnapshot(
      db,
      input.projectId,
      doc,
      input.documentText,
      PARSER_VERSION,
    );
    const claimRevisionId = upsertClaimRevision(
      db,
      input.projectId,
      snapshotId,
      input.claimId,
      doc,
    );

    db.prepare('UPDATE audit_runs SET snapshotId = ?, targetClaimRevisionId = ? WHERE auditRunId = ?')
      .run(snapshotId, claimRevisionId, auditRunId);

    // ── §3.3-3.4 Build graph and select context ──────────────────────────
    emit('buildGraph', 'info', 'Building audit graph');
    updateRunStatus(db, auditRunId, 'running', 'buildGraph');
    const graph = buildAuditGraph(doc);

    emit('selectContext', 'info', 'Selecting reachable context');
    updateRunStatus(db, auditRunId, 'running', 'selectContext');
    const context = hydrateDependencyDeclarations(
      db,
      input.projectId,
      selectReachableContext(graph, input.claimId, doc),
    );

    if (context.unresolvedDependencyLabels.length > 0) {
      emit('selectContext', 'warning', `Unresolved dependencies: ${context.unresolvedDependencyLabels.join(', ')}`);
      finish('dependencyMissing', 'selectContext');
      return;
    }

    const missingFormalizedDependencies = context.resolvedDependencies
      .filter((dependency) => !dependency.leanDeclaration)
      .map((dependency) => dependency.label);
    if (missingFormalizedDependencies.length > 0) {
      emit(
        'selectContext',
        'warning',
        `Referenced items need current accepted formalizations first: ${missingFormalizedDependencies.join(', ')}`,
      );
      finish('dependencyMissing', 'selectContext');
      return;
    }

    // Both stops below come before the first paid request.
    if (targetNeedsProof && !context.proofText?.trim()) {
      emit('selectContext', 'error', 'No proof found after this claim. Write one in a proof environment right after it, or use Formalize only.');
      finish('malformedProof', 'selectContext');
      return;
    }

    // ── Cost preflight ───────────────────────────────────────────────────
    // Priced before the first request, so an underfunded account is told now
    // rather than after three quarters of a run has been paid for.
    if (!(await preflightCost(db, config, budget, input.mode, emit))) {
      finish('verificationBlocked', 'selectContext');
      return;
    }

    const prover = targetNeedsProof ? await pricedProver(db, config, input.prover?.model, budget.pricing ?? null) : null;
    if (typeof prover === 'string') {
      emit('selectContext', 'error', prover);
      finish('verificationBlocked', 'selectContext');
      return;
    }

    // Build all model clients once, used across all pipeline stages.
    checkBudget(budget);
    const formalizerClient = await buildModelClient(db, config.formalizerConfigId, budget, emit, auditRunId);
    const auxiliaryClient = await buildModelClient(db, config.auxiliaryConfigId, budget, emit, auditRunId);
    const proposerClient = await buildModelClient(db, config.proposerConfigId, budget, emit, auditRunId);

    const runner = new LeanRunner({
      projectDir: input.leanProjectDir,
      wallClockCapMs: config.wallClockCapMs,
    });

    const depDecls = formatDependencyDeclarations(context.resolvedDependencies);

    // Resume from an earlier Check proof steps run of this claim. Refused
    // outright when that run cannot serve: a resume that silently started
    // over would spend what the author asked to save.
    const resumeFrom = input.mode === 'proofSkeleton' ? input.prover?.resumeFromRunId : undefined;
    const priorRun = resumeFrom ? readPriorArgument(db, resumeFrom, input.projectId, targetClaim.label ?? null) : null;
    if (typeof priorRun === 'string') {
      emit('selectContext', 'error', `Cannot resume: ${priorRun}`);
      finish('verificationBlocked', 'selectContext');
      return;
    }

    // ── §3.5 Informal advisory audit ─────────────────────────────────────
    if (targetNeedsProof && !options.skipInformalAudit) {
      emit('informalAudit', 'info', 'Running informal advisory audit');
      updateRunStatus(db, auditRunId, 'running', 'informalAudit');

      let informalVerdict = 'uncertain';
      let informalConfidence = 'low';
      let informalFindings: string[] = [];

      try {
        const informalResult = await withHeartbeat(
          () => runInformalAudit(
            auxiliaryClient,
            context.statementText,
            context.proofText ?? '',
            depDecls,
          ),
          heartbeatTick(emit, 'informalAudit', 'Informal advisory'),
        );
        informalVerdict = informalResult.verdict;
        informalConfidence = informalResult.confidence;
        informalFindings = informalResult.findings;
      } catch (err) {
        emit('informalAudit', 'warning', `Informal audit failed (non-blocking): ${String(err)}`);
      }

      const shouldPause = shouldPauseForInformalAudit(informalVerdict, informalConfidence);
      const informalPolicy = 'pauseOnHighConfidenceIssue';

      db.prepare(
        `INSERT INTO informal_audits
           (informalAuditId, auditRunId, verdict, confidence, findingsJson, policy, paused)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        randomUUID(),
        auditRunId,
        informalVerdict,
        informalConfidence,
        JSON.stringify(informalFindings),
        informalPolicy,
        shouldPause ? 1 : 0,
      );

      if (informalVerdict !== 'noObviousIssue') {
        const payload = {
          verdict: informalVerdict,
          confidence: informalConfidence,
          findings: informalFindings,
          policy: informalPolicy,
          paused: shouldPause,
          tokenUsage: {
            inputTokens: budget.inputTokens,
            outputTokens: budget.outputTokens,
          },
        };

        if (shouldPause) {
          updateRunStatus(db, auditRunId, 'paused', 'informalAudit');
          emit(
            'informalAudit',
            'warning',
            `High-confidence advisory requires acknowledgement before formal verification: ${informalVerdict}`,
            payload,
          );
          return;
        }

        emit('informalAudit', 'warning', `Advisory: ${informalVerdict} (${informalConfidence} confidence)`, payload);
      } else {
        emit('informalAudit', 'info', 'No obvious issues found');
      }
    }

    // ── §3.7 Formalize statement ─────────────────────────────────────────
    emit('formalizeStatement', 'info', targetIsTheorem ? 'Formalizing statement' : 'Formalizing definition');
    updateRunStatus(db, auditRunId, 'running', 'formalizeStatement');
    checkBudget(budget);

    const onFormalizationAttempt = (attempt: StatementAttempt): void => {
      const diagnostics = attempt.diagnostics.slice(0, 5);
      emit(
        'formalizeStatement',
        attempt.status === 'ok' ? 'info' : 'warning',
        `${artifactLabel} formalization attempt ${attempt.attemptIndex + 1}: ${attempt.status}`,
        {
          attemptIndex: attempt.attemptIndex,
          status: attempt.status,
          leanStatus: attempt.leanResult?.status ?? null,
          elapsedMs: attempt.leanResult?.elapsedMs ?? null,
          diagnosticCount: attempt.diagnostics.length,
          diagnostics,
          leanSourcePreview: attempt.leanSource.slice(0, 2000),
        },
      );
    };

    const onFormalizationProgress = (event: FormalizeProgressEvent): void => {
      emit(
        'formalizeStatement',
        'info',
        event.message,
        {
          attemptIndex: event.attemptIndex,
          stage: event.stage,
          ...(event.payload ?? {}),
        },
      );
    };

    emit('formalizeStatement', 'info', 'Building local Mathlib import index');
    const mathlibImportIndex = await getMathlibImportIndex(input.leanProjectDir, config.mathlibRevision);
    emit(
      'formalizeStatement',
      mathlibImportIndex ? 'info' : 'warning',
      mathlibImportIndex
        ? `Local Mathlib import index ready (${mathlibImportIndex.moduleCount} modules)`
        : 'Local Mathlib import index unavailable; relying on Lean diagnostics',
      mathlibImportIndex
        ? { moduleCount: mathlibImportIndex.moduleCount, oleanCount: mathlibImportIndex.oleanCount }
        : undefined,
    );

    // The frozen statement of the run being resumed, if the claim's statement
    // is unchanged and it still checks: the reused steps were stated against
    // it, and composition has to reach the theorem they were stated for.
    const reusedFrozen = targetIsTheorem && priorRun?.frozen && priorRun.statement === targetClaim.statement
      ? await (async () => {
          const frozenPrior = priorRun.frozen!;
          const check = await runner.check(composeLeanFile(depDecls, frozenPrior.leanSource),
            { allowTrustViolations: ['sorry'], declarationName: frozenPrior.theoremName });
          if (check.status !== 'ok' || !check.certificate) {
            emit('formalizeStatement', 'warning', `The frozen statement of run ${priorRun.prior.runId} no longer checks; formalizing afresh`);
            return null;
          }
          emit('formalizeStatement', 'info', `Statement carried over from run ${priorRun.prior.runId}, rechecked in Lean`);
          return {
            ok: true as const, artifactKind: 'theorem' as const, theoremName: frozenPrior.theoremName,
            leanSource: frozenPrior.leanSource, terms: frozenPrior.terms, sourceHash: sha256(frozenPrior.leanSource),
            ...(check.certificate.constants ? { constants: check.certificate.constants } : {}),
            normalizedGoalTerm: check.certificate.normalizedGoalTerm, attempts: [], totalUsage: { inputTokens: 0, outputTokens: 0 },
          };
        })()
      : null;
    if (priorRun && targetIsTheorem && priorRun.statement !== targetClaim.statement) {
      emit('formalizeStatement', 'info', `The statement changed since run ${priorRun.prior.runId}; formalizing afresh`);
    }

    const formalized = reusedFrozen ?? (targetIsTheorem
      ? await formalizeAndCheck(
          formalizerClient,
          runner,
          context,
          config.leanVersion,
          config.mathlibRevision,
          { onAttempt: onFormalizationAttempt, onProgress: onFormalizationProgress, mathlibImportIndex },
        )
      : await formalizeDefinitionAndCheck(
          formalizerClient,
          runner,
          context,
          config.leanVersion,
          config.mathlibRevision,
          { onAttempt: onFormalizationAttempt, onProgress: onFormalizationProgress, mathlibImportIndex },
        ));

    if (!formalized.ok) {

      if (formalized.attempts.length === 0) {
        db.prepare(
          `INSERT INTO statement_attempts (statementAttemptId, auditRunId, attemptIndex, status, artifactsJson)
           VALUES (?, ?, 0, 'failed', '{}')`,
        ).run(randomUUID(), auditRunId);
      }

      for (const attempt of formalized.attempts) {
        db.prepare(
          `INSERT INTO statement_attempts (statementAttemptId, auditRunId, attemptIndex, status, artifactsJson)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(
          randomUUID(),
          auditRunId,
          attempt.attemptIndex,
          attempt.status,
          JSON.stringify({ leanSource: attempt.leanSource, diagnostics: attempt.diagnostics }),
        );
      }

      finish(formalized.outcome, 'formalizeStatement');
      return;
    }


    // Persist statement attempt + frozen header.
    for (const attempt of formalized.attempts) {
      db.prepare(
        `INSERT INTO statement_attempts (statementAttemptId, auditRunId, attemptIndex, status, artifactsJson)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        randomUUID(),
        auditRunId,
        attempt.attemptIndex,
        attempt.status,
        JSON.stringify({ leanSource: attempt.leanSource, diagnostics: attempt.diagnostics }),
      );
    }

    const termMeanings = resolveTerms(formalized.terms, {
      context, doc, documentText: input.documentText, leanSource: formalized.leanSource, constants: formalized.constants, carriedOver: reusedFrozen !== null,
    });
    const frozenHeaderId = randomUUID();
    db.prepare(
      `INSERT INTO frozen_headers (frozenHeaderId, auditRunId, theoremName, sourceHash, artifactsJson)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      frozenHeaderId,
      auditRunId,
      formalized.theoremName,
      formalized.sourceHash,
      JSON.stringify({
        normalizedGoalTerm: formalized.normalizedGoalTerm,
        artifactKind: formalized.artifactKind,
        leanSource: formalized.leanSource,
        terms: formalized.terms,
        termMeanings,
      }),
    );

    emit(
      'formalizeStatement',
      'info',
      `${artifactLabel} formalized: ${formalized.theoremName}`,
    );
    // A finding for the author, not a failure: the run goes on with the chosen meaning.
    const unsourced = termMeanings.filter(isUnsourced);
    if (unsourced.length > 0) {
      emit('formalizeStatement', 'warning', describeUnsourced(unsourced), { terms: unsourced });
    }

    // ── §3.8 Faithfulness check ──────────────────────────────────────────
    emit('faithfulness', 'info', 'Running faithfulness checks');
    updateRunStatus(db, auditRunId, 'running', 'faithfulness');
    checkBudget(budget);

    // Everything the verdict was reached from. A resumed run with the same key
    // would ask the same question again: ten minutes and over a dollar each.
    const faithfulnessKey = sha256(JSON.stringify([
      formalized.leanSource, context.statementText, context.ambientContext, context.resolvedDependencies,
      config.leanVersion, config.mathlibRevision,
    ]));
    const carriedFaithfulness = reusedFrozen && priorRun
      ? readPriorFaithfulness(db, priorRun.prior.runId, auditRunId, faithfulnessKey)
      : null;
    if (carriedFaithfulness) {
      emit('faithfulness', 'info',
        `Faithfulness checks carried over from run ${priorRun!.prior.runId}: same Lean statement, claim, context and dependencies`);
    }

    const faithfulness = carriedFaithfulness ?? await withHeartbeat(
      () => targetIsTheorem
      ? checkFaithfulness(
          auxiliaryClient,
          formalizerClient,
          proposerClient,
          runner,
          formalized,
          context.statementText,
          context.ambientContext,
          context.resolvedDependencies,
          config.leanVersion,
          config.mathlibRevision,
        )
      : checkDefinitionFaithfulness(
          auxiliaryClient,
          formalizerClient,
          runner,
          formalized,
          context.statementText,
          context.ambientContext,
          context.resolvedDependencies,
          config.leanVersion,
          config.mathlibRevision,
        ),
      heartbeatTick(emit, 'faithfulness', 'Faithfulness checks'),
    );

    // Persist faithfulness checks.
    db.prepare(
      `INSERT INTO faithfulness_checks (faithfulnessCheckId, auditRunId, kind, verdict, createdAt, artifactsJson)
       VALUES (?, ?, 'backtranslation', ?, ?, ?)`,
    ).run(
      randomUUID(),
      auditRunId,
      faithfulness.backtranslationAgreement === 'disagree' ? 'unfaithful' : 'likelyFaithful',
      new Date().toISOString(),
      JSON.stringify({
        backtranslatedNL: faithfulness.backtranslatedNL,
        agreement: faithfulness.backtranslationAgreement,
      }),
    );

    db.prepare(
      `INSERT INTO faithfulness_checks (faithfulnessCheckId, auditRunId, kind, verdict, createdAt, artifactsJson)
       VALUES (?, ?, 'roundtrip', ?, ?, ?)`,
    ).run(
      randomUUID(),
      auditRunId,
      faithfulness.verdict,
      new Date().toISOString(),
      JSON.stringify({
        tier: faithfulness.roundtripTier,
        evidence: faithfulness.roundtripEvidence,
        s2Source: faithfulness.s2Source,
        key: faithfulnessKey,
      }),
    );

    if (faithfulness.verdict === 'unfaithful') {
      emit(
        'faithfulness',
        'warning',
        `Formalization rejected as unfaithful: ${faithfulness.roundtripEvidence ?? 'no explanation recorded'}`,
        { backtranslatedNL: faithfulness.backtranslatedNL },
      );
      // What failed here is the formalization, not a proof — no proof has been
      // attempted at this point, and for a `formalizeOnly` run none ever will.
      // `proofDoesNotSupportClaim` named the wrong artifact and contradicted the
      // outcome table in docs/tester-quickstart.md.
      finish('formalizationUnfaithful', 'faithfulness');
      return;
    }

    // The final gate accepts only `faithful` and `likelyFaithful`, so any other
    // verdict has already decided the run — proving cannot rescue it. Stop here
    // rather than paying for a proof that could never be accepted.
    if (!ACCEPTABLE_FAITHFULNESS.has(faithfulness.verdict)) {
      const reason = faithfulness.roundtripEvidence ?? faithfulness.verdict;
      emit(
        'faithfulness',
        'warning',
        targetNeedsProof
          ? `Faithfulness verdict ${faithfulness.verdict} cannot pass the final gate, so no proof is attempted: ${reason}`
          : `${artifactLabel} formalization needs human review: ${reason}`,
        { verdict: faithfulness.verdict },
      );
      finish('verificationBlocked', 'faithfulness');
      return;
    }

    emit(
      'faithfulness',
      'info',
      `Faithfulness verdict: ${faithfulness.verdict} (roundtrip: `
      + `${faithfulness.roundtripTier ? `closed at tier ${faithfulness.roundtripTier}` : 'not established'})`,
      { verdict: faithfulness.verdict, roundtripTier: faithfulness.roundtripTier },
    );

    // ── §3.9 Header is now frozen (already recorded above) ───────────────
    emit('freezeHeader', 'info', `Header frozen: ${formalized.theoremName}`);

    // ── Proof skeleton: check the author's argument, not just the theorem ──
    if (prover) {
      emit('proofSteps', 'info', "Formalizing the author's proof, step by step");
      updateRunStatus(db, auditRunId, 'running', 'proofSteps');

      // The agent has its own ledger: it re-sends its whole history each turn,
      // which the run's token cap was never sized for. Its dollar ceilings are
      // what bound its spend.
      const basePreset = AGENT_BUDGET_PRESETS[input.prover?.budget ?? 'standard'];
      const stepCeiling = input.prover?.stepCeilingUsd;
      const preset = stepCeiling === undefined ? basePreset : {
        ...basePreset,
        step: { ceilingUsd: stepCeiling, floorUsd: Math.min(basePreset.step.floorUsd, stepCeiling) },
        // Composing many steps costs as much as proving one.
        composition: { ...basePreset.composition, ceilingUsd: Math.max(basePreset.composition.ceilingUsd, stepCeiling) },
      };
      const agentLedger = new RunBudget(AGENT_LEDGER_TOKEN_CAP, 0, 0, AGENT_LEDGER_MAX_CALLS);
      agentLedger.signal = controller.signal;
      const agentConfig = {
        signal: controller.signal,
        client: await buildModelClient(db, config.proposerConfigId,
          agentLedger, emit, auditRunId, prover.model),
        pricing: prover.pricing,
        stepBudget: preset.step,
        compositionBudget: preset.composition,
        citationBudget: preset.citation,
        maxTurnsPerStep: preset.maxTurnsPerStep,
        ...(input.prover?.runCapUsd !== undefined ? { runCapUsd: input.prover.runCapUsd } : {}),
        mathlibRoot: mathlibSourceRoot(input.leanProjectDir),
        onEvent: (scope: string, event: AgentEvent) => {
          if (event.type === 'turn' && event.turn % AGENT_TURN_EVENT_EVERY !== 0) return;
          if (event.type === 'tool') return;
          emit('proofSteps', event.type === 'pushback' ? 'warning' : 'info', describeAgentEvent(scope, event), { scope, ...event });
        },
      };
      emit('proofSteps', 'info',
        `Prover: ${prover.model}, ${input.prover?.budget ?? 'standard'} budget (up to ${formatUsd(preset.step.ceilingUsd)} a step`
        + `${input.prover?.runCapUsd !== undefined ? `, ${formatUsd(input.prover.runCapUsd)} for the run` : ''})`);

      // Rewrites the run's rows, so it can be called after every step.
      const saveArgument = db.transaction((skeleton: ProofSkeletonResult): void => {
        db.prepare('DELETE FROM proof_steps WHERE auditRunId = ?').run(auditRunId);
        db.prepare(
          `INSERT OR REPLACE INTO proof_arguments (auditRunId, citationsJson, compositionJson, agentSpendUsd, createdAt)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(
          auditRunId,
          JSON.stringify(skeleton.citations.map(({ idx, name, statement, sourceText, status, reason, leanSource, backtranslation, leanName, inheritedFrom }) =>
            ({ idx, name, statement, sourceText, status, reason, leanSource, backtranslation, leanName, inheritedFrom: inheritedFrom ?? null }))),
          JSON.stringify({
            status: skeleton.composition.status,
            conditionalOn: skeleton.composition.conditionalOn,
            // What a claim citing this one inherits, if it passes conditionally.
            assumptions: skeleton.citations
              .filter((c) => skeleton.composition.conditionalOn.includes(c.leanName))
              .map((c) => ({ leanName: c.leanName, name: c.name, statement: c.statement, ...(c.inheritedFrom ? { from: c.inheritedFrom } : {}) })),
            closedBy: skeleton.composition.closedBy,
            report: skeleton.composition.report,
            diagnostics: skeleton.composition.diagnostics,
            proverModel: prover.model,
            budget: input.prover?.budget ?? 'standard',
          }),
          skeleton.agentSpendUsd,
          new Date().toISOString(),
        );
        for (const step of skeleton.steps) {
          db.prepare(
            `INSERT INTO proof_steps (proofStepId, auditRunId, idx, sourceText, status, artifactsJson)
             VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(
            randomUUID(),
            auditRunId,
            step.idx,
            step.sourceText || step.claim,
            step.status,
            JSON.stringify({
              claim: step.claim,
              uses: step.uses,
              cites: step.cites.map((i) => {
                const c = skeleton.citations[i - 1];
                return c ? { idx: c.idx, name: c.name, status: c.status } : { idx: i };
              }),
              leanSource: step.leanSource,
              theoremName: step.theoremName,
              backtranslation: step.backtranslation ?? null,
              diagnostics: step.diagnostics,
              proof: step.proof,
              reusedFrom: step.reusedFrom ?? null,
            }),
          );
        }
      });

      const skeleton = await withHeartbeat(
        () => checkProofSkeleton(
          auxiliaryClient,
          formalizerClient,
          runner,
          { leanSource: formalized.leanSource, theoremName: formalized.theoremName, normalizedGoalTerm: formalized.normalizedGoalTerm },
          context,
          config.leanVersion,
          config.mathlibRevision,
          {
            onProgress: (message: string, payload?: Record<string, unknown>) =>
              emit('proofSteps', 'info', message, payload),
            // The frozen statement's imports are already known to exist and to
            // be compiled, and every step has to elaborate in that same
            // environment. Step formalization was the one path getting no
            // import hints at all.
            mathlibImportHints: extractLeanImports(formalized.leanSource),
            onCheckpoint: saveArgument,
            signal: controller.signal,
            agent: agentConfig,
            // Steps were stated against the frozen theorem; only reuse them when
            // it is the same one.
            ...(priorRun && reusedFrozen ? { prior: priorRun.prior } : {}),
          },
        ),
        heartbeatTick(emit, 'proofSteps', 'Proof steps'),
      ).catch((err: unknown) => {
        // Still ends as verificationBlocked, but what was proved was paid for:
        // save it, so a run resumed from this one does not pay again.
        if (err instanceof ProofStepsInterruptedError) {
          const { steps, agentSpendUsd } = err.partial;
          saveArgument(err.partial);
          emit('proofSteps', 'warning',
            `Steps cut short; saved ${steps.filter((s) => s.proof.status === 'proved').length} proved of ${steps.length} `
            + `(agent spend ${formatUsd(agentSpendUsd)}). Resume from this run to continue.`);
        }
        throw err;
      });
      if (skeleton.agentSpendUsd > 0) {
        emit('proofSteps', 'info', `Agent spend on the proof's steps: ${formatUsd(skeleton.agentSpendUsd)}`);
      }

      for (const citation of skeleton.citations) {
        emit(
          'proofSteps',
          citation.status === 'assumed' || citation.status === 'discharged' ? 'info' : 'warning',
          `Cited result ${citation.idx} (${citation.name}) ${citation.status}: ${citation.reason}`,
          { citation: citation.idx, status: citation.status, statement: citation.statement,
            leanSource: citation.leanSource, backtranslation: citation.backtranslation },
        );
      }

      saveArgument(skeleton);

      for (const step of skeleton.steps) {
        const ok = step.status === 'checked' && step.proof.status === 'proved';
        const unprovedDetail = step.proof.report ? `${step.proof.report}` : step.proof.diagnostics.join('; ');
        emit(
          'proofSteps',
          ok ? 'info' : 'warning',
          ok
            ? `Step ${step.idx} proved (${step.proof.closedBy}): ${step.claim}`
            : step.proof.status === 'refuted'
              ? `Step ${step.idx} is false: Lean accepts its negation: ${step.claim} — ${unprovedDetail.slice(0, 600)}`
            : step.status !== 'checked'
              ? `Step ${step.idx} could not be stated in Lean (${step.status}): ${step.claim} — ${step.diagnostics.join('; ').slice(0, 400)}`
              : `Step ${step.idx} stated but not proved: ${step.claim} — ${unprovedDetail.slice(0, 600)}`,
          { idx: step.idx, status: step.status, proof: step.proof.status, closedBy: step.proof.closedBy,
            ...(step.proof.report ? { report: step.proof.report } : {}) },
        );
      }

      const unstated = skeleton.steps.filter((step) => step.status !== 'checked');
      const unproved = skeleton.steps.filter((step) => step.proof.status !== 'proved');
      emit(
        'proofSteps',
        'info',
        `Proof skeleton: ${skeleton.steps.length - unstated.length}/${skeleton.steps.length} steps stated, `
        + `${skeleton.steps.length - unproved.length}/${skeleton.steps.length} proved`,
      );

      const budgetLine = (): void => emit(
        'finalGate',
        'info',
        `Budget used: ${budget.inputTokens + budget.outputTokens} / ${budget.cap} tokens${formatSpend(budget)}`
        + (skeleton.agentSpendUsd > 0 ? `, plus ${formatUsd(skeleton.agentSpendUsd)} agent spend` : ''),
      );

      if (skeleton.steps.length === 0 || unstated.length > 0 || unproved.length > 0) {
        budgetLine();
        // The argument did not survive in full, so the claim is not established
        // by it — whatever the theorem's truth may be.
        finish('proofIncomplete');
        return;
      }

      const composition = skeleton.composition;
      if (composition.status !== 'proved' || !composition.leanSource) {
        emit('proofSteps', 'warning',
          `Every step holds, but ${composition.diagnostics.some((d) => d.includes('(budget)'))
            ? 'composing them into the theorem ran out of budget, so whether they give it is not settled'
            : 'they do not compose to the theorem'}: ${(composition.report ?? composition.diagnostics.join('; ')).slice(0, 600)}`,
          { composition });
        budgetLine();
        finish('proofIncomplete');
        return;
      }

      if (composition.conditionalOn.length > 0) {
        // A pass of `cites → theorem`. Recheck it like any accepted proof,
        // and hold it to the same faithfulness bar, but report it as what it is.
        const conditionalName = `${formalized.theoremName}_givenCitations`;
        const recheck = await runner.check(composeLeanFile(depDecls, composition.leanSource), { declarationName: conditionalName });
        if (recheck.status !== 'ok' || !recheck.certificate || !composition.obligation
          || !containsObligation(composition.obligation, composition.leanSource, conditionalName)) {
          emit('finalGate', 'error', 'Final kernel recheck of the composed proof failed', { diagnostics: recheck.diagnostics });
          budgetLine();
          finish('verificationBlocked');
          return;
        }
        const faithful = ACCEPTABLE_FAITHFULNESS.has(faithfulness.verdict);
        db.prepare(
          `INSERT INTO final_proof_artifacts
             (finalProofId, auditRunId, leanSource, leanSourceHash, cacheKey,
              trustPolicyViolationsJson, finalDiagnosticsJson, acceptedByLean, createdAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          randomUUID(), auditRunId, composition.leanSource, sha256(composition.leanSource), null,
          JSON.stringify(faithful ? [] : [`Faithfulness check failed: ${faithfulness.verdict}`]),
          JSON.stringify([`Conditional on: ${composition.conditionalOn.join(', ')}`]), 1, new Date().toISOString(),
        );
        const assumed = skeleton.citations.filter((c) => composition.conditionalOn.includes(c.leanName));
        emit('finalGate', 'info',
          `The argument holds given ${assumed.length} cited result${assumed.length === 1 ? '' : 's'}: ${assumed.map((c) => c.name).join('; ')}`,
          { conditionalOn: assumed.map((c) => ({ idx: c.idx, name: c.name, statement: c.statement })) });
        budgetLine();
        finish(faithful ? 'verifiedGivenCitations' : 'proofDoesNotSupportClaim');
        return;
      }

      // An unconditional proof of the frozen theorem, built from the author's steps.
      emit('proofSteps', 'info', `Every step holds and they compose to the theorem (${composition.closedBy})`);

      // ── §3.13 Final gate ────────────────────────────────────────────────
      emit('finalGate', 'info', 'Running final gate checks');
      updateRunStatus(db, auditRunId, 'running', 'finalGate');
      const accepted = composition.leanSource;
      const recheck = await runner.check(composeLeanFile(depDecls, accepted), { declarationName: formalized.theoremName });
      if (recheck.status !== 'ok' || recheck.certificate?.normalizedGoalTerm !== formalized.normalizedGoalTerm) {
        emit('finalGate', 'error', 'Final kernel recheck failed', { diagnostics: recheck.diagnostics });
        budgetLine();
        finish('verificationBlocked');
        return;
      }
      const gate = runFinalGate(formalized, faithfulness, accepted);
      db.prepare(
        `INSERT INTO final_proof_artifacts
           (finalProofId, auditRunId, leanSource, leanSourceHash, cacheKey,
            trustPolicyViolationsJson, finalDiagnosticsJson, acceptedByLean, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        randomUUID(), auditRunId, accepted, sha256(accepted), null,
        JSON.stringify(gate.violations), JSON.stringify([]), gate.passed ? 1 : 0, new Date().toISOString(),
      );
      if (gate.violations.length > 0) {
        emit('finalGate', 'warning', `Gate violations: ${gate.violations.join('; ')}`);
      }
      budgetLine();
      finish(gate.outcome);
      return;
    }

    emit('finalGate', 'info', `Budget used: ${budget.inputTokens + budget.outputTokens} / ${budget.cap} tokens${formatSpend(budget)}`);
    finish('formalized');
  } catch (err) {
    if (controller.signal.aborted) {
      markStopped(db, auditRunId, startedAt);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    const outcome: VerificationOutcome = 'verificationBlocked';
    emit('complete', 'error', `Pipeline error: ${message}`, { error: message });
    finish(outcome);
  } finally {
    activeRuns.delete(auditRunId);
  }
}

// ---------------------------------------------------------------------------
// Resume helpers
// ---------------------------------------------------------------------------

interface RehydratedPipelineRun {
  config: PipelineConfig;
  initialTokenUsage: {
    inputTokens: number;
    outputTokens: number;
  };
  input: PipelineInput;
  startedAt: string;
}



async function resumePipelineAfterInformalAcknowledgement(
  db: Database,
  auditRunId: string,
  leanProjectDir: string,
): Promise<void> {
  const emit = makeEventEmitter(db, auditRunId);

  try {
    const rehydrated = rehydratePipelineRun(db, auditRunId, leanProjectDir);
    await executePipeline(
      db,
      auditRunId,
      rehydrated.input,
      rehydrated.config,
      rehydrated.startedAt,
      {
        initialTokenUsage: rehydrated.initialTokenUsage,
        skipInformalAudit: true,
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const outcome: VerificationOutcome = 'verificationBlocked';
    const finishedAt = new Date().toISOString();
    const run = db
      .prepare('SELECT startedAt FROM audit_runs WHERE auditRunId = ?')
      .get(auditRunId) as { startedAt: string } | undefined;
    const startedAt = run?.startedAt ?? finishedAt;
    const durationMs = Date.now() - new Date(startedAt).getTime();

    emit('complete', 'error', `Pipeline resume error: ${message}`, { error: message });
    updateRunStatus(db, auditRunId, 'finished', 'complete', outcome, finishedAt, durationMs);
    // `finish()` always pairs the run update with the claim's cached status;
    // this path has to as well, or the claim stays `checking` forever while its
    // run reads `verificationBlocked`.
    updateClaimStatusCacheForOutcome(db, auditRunId, outcome);
    emitSse(auditRunId, 'complete', { auditRunId, outcome });
  }
}

function rehydratePipelineRun(
  db: Database,
  auditRunId: string,
  leanProjectDir: string,
): RehydratedPipelineRun {
  const run = db
    .prepare('SELECT * FROM audit_runs WHERE auditRunId = ?')
    .get(auditRunId) as AuditRunRow | undefined;

  if (!run) throw new Error(`Run not found: ${auditRunId}`);
  if (!run.snapshotId) throw new Error(`Run has no snapshot: ${auditRunId}`);
  if (!run.targetClaimRevisionId) throw new Error(`Run has no target claim revision: ${auditRunId}`);
  if (!run.leanVersion || !run.mathlibRevision) {
    throw new Error(`Run is missing Lean or Mathlib pin: ${auditRunId}`);
  }
  if (!run.proposerConfigId || !run.formalizerConfigId || !run.auxiliaryConfigId) {
    throw new Error(`Run is missing provider configuration: ${auditRunId}`);
  }

  const snapshot = db
    .prepare(
      `SELECT documentText, documentFingerprint, parserVersion
       FROM document_snapshots
       WHERE snapshotId = ?`,
    )
    .get(run.snapshotId) as {
      documentText: string;
      documentFingerprint: string;
      parserVersion: string;
    } | undefined;

  if (!snapshot) throw new Error(`Snapshot not found: ${run.snapshotId}`);

  const revision = db
    .prepare(
      `SELECT label, kind, startOffset, endOffset, claimFingerprint
       FROM claim_revisions
       WHERE claimRevisionId = ?`,
    )
    .get(run.targetClaimRevisionId) as {
      label: string | null;
      kind: string;
      startOffset: number;
      endOffset: number;
      claimFingerprint: string;
    } | undefined;

  if (!revision) throw new Error(`Claim revision not found: ${run.targetClaimRevisionId}`);

  const doc = parseLatexDocument(snapshot.documentText);
  const targetClaim = doc.claims.find((claim) => claim.fingerprint === revision.claimFingerprint)
    ?? doc.claims.find((claim) => (
      revision.label != null &&
      claim.label === revision.label &&
      claim.kind === revision.kind
    ))
    ?? doc.claims.find((claim) => (
      claim.startOffset === revision.startOffset &&
      claim.endOffset === revision.endOffset
    ));

  if (!targetClaim) {
    throw new Error(`Target claim not found in stored snapshot: ${run.targetClaimRevisionId}`);
  }

  const runtimeSettings = readPipelineRuntimeSettings(db, run.projectId);
  const prover = parseStoredProverOptions(run.proverOptionsJson)
    ?? (run.mode === 'full' ? ProverOptions.parse({ runCapUsd: DEFAULT_RUN_CAP_USD }) : null);

  return {
    startedAt: run.startedAt,
    initialTokenUsage: readPausedInformalTokenUsage(db, auditRunId),
    input: {
      requestId: run.requestId,
      projectId: run.projectId,
      claimId: targetClaim.id,
      documentText: snapshot.documentText,
      parsedDocumentFingerprint: snapshot.documentFingerprint,
      parserVersion: snapshot.parserVersion,
      leanProjectDir,
      // Paused before the agent was the only verifier: it continues as one that never chose a limit.
      mode: run.mode === 'full' ? 'proofSkeleton' : run.mode,
      ...(prover ? { prover } : {}),
    },
    config: {
      leanVersion: run.leanVersion,
      mathlibRevision: run.mathlibRevision,
      proposerConfigId: run.proposerConfigId,
      formalizerConfigId: run.formalizerConfigId,
      auxiliaryConfigId: run.auxiliaryConfigId,
      tokenBudgetCap: runtimeSettings.tokenBudgetCap,
      wallClockCapMs: runtimeSettings.wallClockCapMs,
    },
  };
}

function parseStoredProverOptions(json: string | null): ProverOptions | null {
  if (!json) return null;
  try { return ProverOptions.safeParse(JSON.parse(json)).data ?? null; } catch { return null; }
}

function readPipelineRuntimeSettings(
  db: Database,
  projectId: string,
): { tokenBudgetCap: number; wallClockCapMs: number } {
  const row = db
    .prepare('SELECT settingsJson FROM projects WHERE projectId = ?')
    .get(projectId) as { settingsJson: string } | undefined;

  if (!row) {
    return {
      tokenBudgetCap: DEFAULT_TOKEN_BUDGET_CAP,
      wallClockCapMs: DEFAULT_WALL_CLOCK_CAP_MS,
    };
  }

  try {
    const settings = JSON.parse(row.settingsJson) as Record<string, unknown>;
    return {
      tokenBudgetCap: typeof settings['tokenBudgetCap'] === 'number'
        ? settings['tokenBudgetCap']
        : DEFAULT_TOKEN_BUDGET_CAP,
      wallClockCapMs: typeof settings['wallClockCapMs'] === 'number'
        ? settings['wallClockCapMs']
        : DEFAULT_WALL_CLOCK_CAP_MS,
    };
  } catch {
    return {
      tokenBudgetCap: DEFAULT_TOKEN_BUDGET_CAP,
      wallClockCapMs: DEFAULT_WALL_CLOCK_CAP_MS,
    };
  }
}

function readPausedInformalTokenUsage(
  db: Database,
  auditRunId: string,
): { inputTokens: number; outputTokens: number } {
  const rows = db
    .prepare(
      `SELECT payloadJson
       FROM run_events
       WHERE auditRunId = ? AND phase = 'informalAudit'
       ORDER BY timestamp DESC`,
    )
    .all(auditRunId) as Array<{ payloadJson: string | null }>;

  for (const row of rows) {
    if (!row.payloadJson) continue;
    try {
      const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
      const tokenUsage = payload['tokenUsage'] as Record<string, unknown> | undefined;
      const inputTokens = tokenUsage?.['inputTokens'];
      const outputTokens = tokenUsage?.['outputTokens'];
      if (typeof inputTokens === 'number' && typeof outputTokens === 'number') {
        return { inputTokens, outputTokens };
      }
    } catch {
      // Ignore malformed historic payloads; resume can still enforce the cap for
      // stages after the acknowledgement.
    }
  }

  return { inputTokens: 0, outputTokens: 0 };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function shouldPauseForInformalAudit(verdict: string, confidence: string): boolean {
  return (
    confidence === 'high' &&
    verdict !== 'noObviousIssue' &&
    verdict !== 'uncertain'
  );
}

function hydrateDependencyDeclarations(
  db: Database,
  projectId: string,
  context: NormalizedClaimContext,
): NormalizedClaimContext {
  return {
    ...context,
    resolvedDependencies: context.resolvedDependencies.map((dependency) => {
      const accepted = latestAcceptedLeanDeclaration(db, projectId, dependency.label, dependency.fingerprint);
      return accepted
        ? { ...dependency, leanDeclaration: accepted.source, verified: true,
            ...(accepted.assumes.length ? { assumes: accepted.assumes } : {}) }
        : dependency;
    }),
  };
}

export function latestAcceptedLeanDeclaration(
  db: Database,
  projectId: string,
  label: string,
  fingerprint: string,
): { source: string; assumes: InheritedAssumption[] } | null {
  const row = db
    .prepare(
      `SELECT fh.artifactsJson, fpa.leanSource AS provenSource, ar.outcome, pa.compositionJson
       FROM frozen_headers fh
       JOIN audit_runs ar ON ar.auditRunId = fh.auditRunId
       LEFT JOIN final_proof_artifacts fpa ON fpa.auditRunId = ar.auditRunId AND fpa.acceptedByLean = 1
       LEFT JOIN proof_arguments pa ON pa.auditRunId = ar.auditRunId
       JOIN claim_revisions cr ON cr.claimRevisionId = ar.targetClaimRevisionId
       JOIN claim_identities ci ON ci.claimIdentityId = cr.claimIdentityId
       WHERE ci.projectId = ?
         AND cr.label = ?
         AND cr.claimFingerprint = ?
         AND ci.statusCache IN ('verified', 'verifiedGivenCitations', 'formalized')
         AND ar.status = 'finished'
         AND ar.outcome IN ('verified', 'verifiedGivenCitations', 'formalized')
       ORDER BY ar.finishedAt DESC
       LIMIT 1`,
    )
    .get(projectId, label, fingerprint) as {
      artifactsJson: string; provenSource: string | null; outcome: string; compositionJson: string | null;
    } | undefined;

  if (!row) return null;

  if (row.provenSource) {
    if (row.outcome !== 'verifiedGivenCitations') return { source: row.provenSource, assumes: [] };
    // A conditional proof is usable only with its assumptions attached. If
    // they cannot be read back, it is not usable at all.
    const assumes = readStoredAssumptions(row.compositionJson, label);
    return assumes ? { source: row.provenSource, assumes } : null;
  }
  try {
    const artifacts = JSON.parse(row.artifactsJson) as { artifactKind?: unknown; leanSource?: unknown };
    // A formalized theorem still contains sorry. Only accepted definitions can
    // be reused without a kernel-accepted proof artifact.
    return artifacts.artifactKind === 'definition' && typeof artifacts.leanSource === 'string' && artifacts.leanSource.trim()
      ? { source: artifacts.leanSource, assumes: [] }
      : null;
  } catch {
    return null;
  }
}

function readStoredAssumptions(compositionJson: string | null, label: string): InheritedAssumption[] | null {
  try {
    const parsed = JSON.parse(compositionJson ?? '') as { assumptions?: unknown };
    if (!Array.isArray(parsed.assumptions) || parsed.assumptions.length === 0) return null;
    const assumes: InheritedAssumption[] = [];
    for (const entry of parsed.assumptions as Array<Record<string, unknown>>) {
      const { leanName, name, statement } = entry;
      if (typeof leanName !== 'string' || typeof name !== 'string' || typeof statement !== 'string') return null;
      // An assumption inherited from further down keeps the label it came
      // through; one the dependency cited itself is attributed to it.
      assumes.push({ leanName, name, statement, from: typeof entry['from'] === 'string' ? entry['from'] : label });
    }
    return assumes;
  } catch {
    return null;
  }
}
