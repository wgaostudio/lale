import { z } from 'zod';

export const ProtocolVersion = z.literal(1);
export type ProtocolVersion = z.infer<typeof ProtocolVersion>;

// ---------------------------------------------------------------------------
// Model roles & provider kinds
// ---------------------------------------------------------------------------

export const ModelRole = z.enum(['proposer', 'formalizer', 'auxiliary']);
export type ModelRole = z.infer<typeof ModelRole>;

export const ProviderKind = z.enum(['openrouter', 'openaiCompatible', 'local', 'manual']);
export type ProviderKind = z.infer<typeof ProviderKind>;

// ---------------------------------------------------------------------------
// Audit run status & phases
// ---------------------------------------------------------------------------

export const AuditRunStatus = z.enum(['queued', 'running', 'paused', 'cancelled', 'finished']);
export type AuditRunStatus = z.infer<typeof AuditRunStatus>;

export const RunPhase = z.enum([
  'parseSnapshot',
  'buildGraph',
  'selectContext',
  'informalAudit',
  'formalizeStatement',
  'faithfulness',
  'freezeHeader',
  'proofSteps',
  'proposerAttempt',
  'finalGate',
  'complete',
]);
export type RunPhase = z.infer<typeof RunPhase>;

// ---------------------------------------------------------------------------
// Verification outcome
// ---------------------------------------------------------------------------

// Every member here is produced by the pipeline and documented in
// docs/tester-quickstart.md. `claimContradicted` and `proofContradicted` used to
// sit in this list and were never once written: nothing in the pipeline can
// establish that a claim is false, only that no proposal of it was accepted.
export const VerificationOutcome = z.enum([
  'formalized',
  'verified',
  // The author's argument holds in Lean given the results it cites, which are
  // stated and screened but not proved. Not a pass of the theorem.
  'verifiedGivenCitations',
  'malformedClaim',
  'malformedProof',
  'proofIncomplete',
  'proofDoesNotSupportClaim',
  'formalizationUnfaithful',
  'dependencyMissing',
  'verificationBlocked',
]);
export type VerificationOutcome = z.infer<typeof VerificationOutcome>;

// ---------------------------------------------------------------------------
// Faithfulness verdict
// ---------------------------------------------------------------------------

export const FaithfulnessVerdict = z.enum([
  'faithful',
  'likelyFaithful',
  'unfaithful',
  'needsHumanReview',
]);
export type FaithfulnessVerdict = z.infer<typeof FaithfulnessVerdict>;

// ---------------------------------------------------------------------------
// Informal audit verdict
// ---------------------------------------------------------------------------

export const InformalAuditVerdict = z.enum([
  'noObviousIssue',
  'possibleTypo',
  'possibleGap',
  'possibleContradiction',
  'possibleClaimProofMismatch',
  'uncertain',
]);
export type InformalAuditVerdict = z.infer<typeof InformalAuditVerdict>;

// ---------------------------------------------------------------------------
// Claim status (derived, cached on extension)
// ---------------------------------------------------------------------------

export const ExtensionClaimStatus = z.enum([
  'pending',
  'formalized',
  'verified',
  'verifiedGivenCitations',
  'verifiedByOverride',
  'stale',
  'blocked',
  'failed',
  'checking',
]);
export type ExtensionClaimStatus = z.infer<typeof ExtensionClaimStatus>;

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

export const HealthResponse = z.object({
  protocolVersion: ProtocolVersion,
  /** Desktop build, so a report from a tester names the version it came from. */
  version: z.string().default('0.0.0-dev'),
  status: z.enum(['ok', 'degraded', 'unavailable']),
  lean: z.object({
    available: z.boolean(),
    version: z.string().nullable(),
    projectReady: z.boolean(),
  }),
  /** Unused. Extensions from before the proof cache was removed refuse a reply without it. */
  cache: z.object({ available: z.boolean(), entries: z.number().nullable() }).optional(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

// ---------------------------------------------------------------------------
// Overleaf document snapshot
// ---------------------------------------------------------------------------

export const OverleafDocumentSnapshot = z.object({
  source: z.literal('overleaf'),
  projectId: z.string().nullable(),
  documentText: z.string(),
  selectedText: z.string().nullable(),
  url: z.string().url().nullable(),
  capturedAt: z.string(),
});
export type OverleafDocumentSnapshot = z.infer<typeof OverleafDocumentSnapshot>;

// ---------------------------------------------------------------------------
// Verification request / response
// ---------------------------------------------------------------------------

/**
 * - `formalizeOnly`: stop after formalization and the faithfulness checks —
 *   cheap, and enough to surface an ambiguous statement.
 * - `proofSkeleton`: PROOF FORMALIZATION — split the author's proof into the
 *   steps it argues and state each in Lean under the theorem's hypotheses, then
 *   prove them. This audits the argument rather than the conclusion, so a gap
 *   localises to a step.
 */
export const VerificationMode = z.enum(['formalizeOnly', 'proofSkeleton']);
export type VerificationMode = z.infer<typeof VerificationMode>;

/**
 * Models offered for proving. GPT-6.2 Astra is the default; it and Claude Fable 5.2 led
 * research-level formalization benchmarks as of Nov 2026. OpenRouter IDs.
 */
export const ProverModel = z.enum(['openai/gpt-6.3-astra', 'openai/gpt-6.2-astra', 'anthropic/claude-fable-5.2']);
export type ProverModel = z.infer<typeof ProverModel>;

/**
 * Dollar budgets for the agent, per step. `standard` suits a lemma or a
 * textbook argument; `hard` is for research-level steps, where one step can
 * take an hour of agent work.
 */
export const ProverBudgetPreset = z.enum(['standard', 'hard']);
export type ProverBudgetPreset = z.infer<typeof ProverBudgetPreset>;

export const ProverOptions = z.object({
  /** Omitted: the configured proposer model. */
  model: ProverModel.optional(),
  budget: ProverBudgetPreset.default('standard'),
  /** Overrides the preset's dollar ceiling for each step; the presets jump from $2 to $25. */
  stepCeilingUsd: z.number().positive().max(25).optional(),
  /** Agent spend allowed for the whole run; steps that would go past it are not started. */
  runCapUsd: z.number().positive().optional(),
  /**
   * An earlier Check proof steps run of this claim, in this project, to resume
   * from. Its frozen statement is reused when the claim's statement is
   * unchanged; a step whose passage of the proof is unchanged keeps its Lean
   * statement, and its proof if it was proved, after Lean rechecks both. Only
   * steps that are new, revised or unproved go to the prover.
   */
  resumeFromRunId: z.string().min(1).optional(),
});
export type ProverOptions = z.infer<typeof ProverOptions>;

/** Prover spend for a whole check, where the person has not chosen a limit. */
export const DEFAULT_RUN_CAP_USD = 10;

/**
 * Clients from before the agent was the only verifier ask for `full`, or name
 * no mode. They get a check of the author's proof. They did not know the agent
 * spends on top of the run's token budget, so they also get the default cap.
 */
function verifyWithAgent(request: unknown): unknown {
  if (typeof request !== 'object' || request === null) return request;
  const { mode, prover } = request as { mode?: unknown; prover?: unknown };
  if (mode !== undefined && mode !== 'full') return request;
  return { ...request, mode: 'proofSkeleton', prover: { runCapUsd: DEFAULT_RUN_CAP_USD, ...(typeof prover === 'object' ? prover : {}) } };
}

export const VerificationRequest = z.preprocess(verifyWithAgent, z.object({
  protocolVersion: ProtocolVersion,
  requestId: z.string(),
  projectId: z.string().nullable(),
  claimId: z.string(),
  snapshot: OverleafDocumentSnapshot,
  parsedDocumentFingerprint: z.string(),
  parserVersion: z.string(),
  mode: VerificationMode,
  prover: ProverOptions.optional(),
}));
export type VerificationRequest = z.infer<typeof VerificationRequest>;

// Immediate 202 response — desktop accepted the run; client polls/streams for results.
export const AcceptedRunResponse = z.object({
  protocolVersion: ProtocolVersion,
  runId: z.string(),
  requestId: z.string(),
  claimId: z.string(),
  status: z.literal('accepted'),
});
export type AcceptedRunResponse = z.infer<typeof AcceptedRunResponse>;

// The author's argument as Check proof steps found it (GET /v1/runs/:runId).
export const ArgumentCitation = z.object({
  idx: z.number().int(),
  name: z.string(),
  statement: z.string(),
  status: z.enum(['assumed', 'discharged', 'rejected', 'unstated']),
  reason: z.string(),
  leanSource: z.string().nullable(),
  backtranslation: z.string().nullable(),
  /** Label of the cited claim this assumption was inherited through, if not the author's own citation here. */
  inheritedFrom: z.string().nullable().default(null),
});
export type ArgumentCitation = z.infer<typeof ArgumentCitation>;

export const ArgumentStep = z.object({
  idx: z.number().int(),
  claim: z.string(),
  sourceText: z.string(),
  /** Whether the step could be stated in Lean. */
  status: z.enum(['pending', 'checked', 'failed', 'blocked']),
  /** `refuted`: Lean accepted the step's negation, so it is false as stated. */
  proofStatus: z.enum(['proved', 'refuted', 'unproved', 'skipped']),
  closedBy: z.string().nullable(),
  uses: z.array(z.number().int()),
  cites: z.array(z.number().int()),
  /** The step as stated in Lean. */
  leanStatement: z.string().nullable(),
  backtranslation: z.string().nullable(),
  diagnostics: z.array(z.string()),
  /** The prover's account when it could not prove the step — often the gap. */
  report: z.string().nullable(),
  /** Lean proof of the step's negation, when refuted: the certified counterexample. */
  refutation: z.string().nullable().default(null),
  spentUsd: z.number().nullable(),
  turns: z.number().int().nullable(),
  /** The run this step's statement (and proof, if proved) was carried over from, after a recheck. */
  reusedFrom: z.string().nullable().default(null),
});
export type ArgumentStep = z.infer<typeof ArgumentStep>;

export const ArgumentComposition = z.object({
  status: z.enum(['proved', 'unproved', 'skipped']),
  conditionalOn: z.array(z.string()),
  closedBy: z.string().nullable(),
  report: z.string().nullable(),
  diagnostics: z.array(z.string()),
});
export type ArgumentComposition = z.infer<typeof ArgumentComposition>;

export const ProofArgument = z.object({
  steps: z.array(ArgumentStep),
  citations: z.array(ArgumentCitation),
  composition: ArgumentComposition.nullable(),
  agentSpendUsd: z.number(),
  proverModel: z.string().nullable(),
  budget: ProverBudgetPreset.nullable(),
});
export type ProofArgument = z.infer<typeof ProofArgument>;

/**
 * Where the meaning lale gave a word or symbol of a claim came from.
 *
 * - `paper`: the author's text or a definition the claim cites. lale found the
 *   quoted words, or the Lean definition; that they define the term is the
 *   model's reading.
 * - `mathlib`: Mathlib's own definition, which the Lean statement uses.
 * - `assumed`: the model said nothing in the text gives it, and chose one or left it open.
 * - `unconfirmed`: the model named a source that lale could not find.
 */
export const TermMeaning = z.object({
  term: z.string(),
  /** What it became in Lean. */
  lean: z.string(),
  origin: z.enum(['paper', 'mathlib', 'assumed', 'unconfirmed']),
  quote: z.string().nullable(),
  /** Label of the cited definition or claim that gives it. */
  definedIn: z.string().nullable(),
  /** The Lean declaration that gives it. */
  leanName: z.string().nullable(),
  /** For a term with no source: the Lean gives it no meaning either, and speaks of any property by that name. */
  leftOpen: z.boolean().default(false),
  /** For a term with no source: where in the paper it may be defined after all. */
  note: z.string().nullable(),
});
export type TermMeaning = z.infer<typeof TermMeaning>;

// Final run result (GET /v1/runs/:runId)
export const RunResult = z.object({
  protocolVersion: ProtocolVersion,
  runId: z.string(),
  claimId: z.string(),
  status: AuditRunStatus,
  outcome: VerificationOutcome.nullable(),
  faithfulnessVerdict: FaithfulnessVerdict.nullable(),
  leanSource: z.string().nullable(),
  diagnostics: z.array(z.string()),
  durationMs: z.number().nullable(),
  /** Present for Check proof steps runs that reached the steps. */
  argument: ProofArgument.nullable().default(null),
  /** Empty for runs that stated nothing in Lean, or are from before lale recorded this. */
  terms: z.array(TermMeaning).default([]),
});
export type RunResult = z.infer<typeof RunResult>;

// ---------------------------------------------------------------------------
// SSE run events (GET /v1/runs/:runId/events)
// ---------------------------------------------------------------------------

export const RunEventLevel = z.enum(['info', 'warning', 'error']);
export type RunEventLevel = z.infer<typeof RunEventLevel>;

export const RunEvent = z.object({
  eventId: z.string(),
  auditRunId: z.string(),
  timestamp: z.string(),
  phase: RunPhase,
  level: RunEventLevel,
  message: z.string(),
  payload: z.unknown().optional(),
});
export type RunEvent = z.infer<typeof RunEvent>;

// ---------------------------------------------------------------------------
// Project management
// ---------------------------------------------------------------------------

export const OverleafProjectContext = z.object({
  source: z.literal('overleaf'),
  projectId: z.string().nullable(),
  url: z.string().url().nullable(),
  detectedAt: z.string(),
});
export type OverleafProjectContext = z.infer<typeof OverleafProjectContext>;

export const DesktopProject = z.object({
  id: z.string(),
  name: z.string(),
  sourceKind: z.literal('overleaf'),
  overleafProjectId: z.string().nullable(),
  createdAt: z.string(),
  lastOpenedAt: z.string(),
  leanVersion: z.string(),
  mathlibRevision: z.string(),
});
export type DesktopProject = z.infer<typeof DesktopProject>;

export const DesktopClaimStatus = z.object({
  claimId: z.string(),
  claimFingerprint: z.string().nullable().default(null),
  label: z.string().nullable(),
  kind: z.string(),
  status: ExtensionClaimStatus,
  runId: z.string().nullable(),
  /** The latest Check proof steps run that saved its steps: what the panel shows, and can continue from. */
  argumentRunId: z.string().nullable().default(null),
  phase: RunPhase.nullable(),
  outcome: VerificationOutcome.nullable(),
  message: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type DesktopClaimStatus = z.infer<typeof DesktopClaimStatus>;

export const ProjectLookupRequest = z.object({
  protocolVersion: ProtocolVersion,
  sourceKind: z.literal('overleaf'),
  overleafProjectId: z.string().nullable(),
  overleafUrl: z.string().url().nullable(),
  documentFingerprint: z.string().nullable(),
});
export type ProjectLookupRequest = z.infer<typeof ProjectLookupRequest>;

export const ProjectLookupResponse = z.object({
  protocolVersion: ProtocolVersion,
  status: z.enum(['linked', 'notFound']),
  project: DesktopProject.nullable(),
  claimStatuses: z.array(DesktopClaimStatus).default([]),
});
export type ProjectLookupResponse = z.infer<typeof ProjectLookupResponse>;

export const CreateProjectRequest = z.object({
  protocolVersion: ProtocolVersion,
  sourceKind: z.literal('overleaf'),
  overleafProjectId: z.string().nullable(),
  overleafUrl: z.string().url().nullable(),
  documentFingerprint: z.string(),
  name: z.string(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequest>;

// ---------------------------------------------------------------------------
// Provider config (managed by desktop, surfaced to extension for display only)
// ---------------------------------------------------------------------------

/** What the panel shows for one model role. Every role reports the same shape. */
export const ProviderConfigSummary = z.object({
  providerConfigId: z.string(),
  /** Display name of the provider, e.g. `OpenRouter`. */
  provider: z.string(),
  modelId: z.string(),
  baseUrl: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
});
export type ProviderConfigSummary = z.infer<typeof ProviderConfigSummary>;

// GET /v1/provider-configs. One stored OpenRouter key backs all three roles, so
// key presence is a single flag rather than a field on each summary.
export const ProviderConfigsResponse = z.object({
  formalizerConfig: ProviderConfigSummary.nullable(),
  proposerConfig: ProviderConfigSummary.nullable(),
  auxiliaryConfig: ProviderConfigSummary.nullable(),
  hasKey: z.boolean(),
});
export type ProviderConfigsResponse = z.infer<typeof ProviderConfigsResponse>;

// ---------------------------------------------------------------------------
// Lean + Mathlib provisioning (§4 backend spec)
// ---------------------------------------------------------------------------

export const ProvisionStatus = z.enum(['idle', 'running', 'ready', 'failed']);
export type ProvisionStatus = z.infer<typeof ProvisionStatus>;

export const ProvisionStep = z.enum([
  'start',
  'detectElan',
  'installElan',
  'writeProject',
  'installToolchain',
  'lakeUpdate',
  'lakeCacheGet',
  'verify',
  'complete',
  'error',
]);
export type ProvisionStep = z.infer<typeof ProvisionStep>;

export const ProvisionEvent = z.object({
  eventId: z.string(),
  provisionId: z.string(),
  timestamp: z.string(),
  step: ProvisionStep,
  level: z.enum(['info', 'warning', 'error']),
  message: z.string(),
  payload: z.record(z.string(), z.unknown()).optional(),
});
export type ProvisionEvent = z.infer<typeof ProvisionEvent>;

export const ProvisionRequest = z.object({
  protocolVersion: ProtocolVersion,
  leanVersion: z.string().optional(),
  mathlibRevision: z.string().optional(),
  // If true, reprovision even when the project dir already looks ready.
  force: z.boolean().optional(),
});
export type ProvisionRequest = z.infer<typeof ProvisionRequest>;

export const AcceptedProvisionResponse = z.object({
  protocolVersion: ProtocolVersion,
  provisionId: z.string(),
  status: z.literal('accepted'),
});
export type AcceptedProvisionResponse = z.infer<typeof AcceptedProvisionResponse>;

export const ProvisionStateResponse = z.object({
  protocolVersion: ProtocolVersion,
  provisionId: z.string().nullable(),
  status: ProvisionStatus,
  leanVersion: z.string().nullable(),
  mathlibRevision: z.string().nullable(),
  projectDir: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  projectReady: z.boolean(),
});
export type ProvisionStateResponse = z.infer<typeof ProvisionStateResponse>;
