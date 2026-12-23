import {
  BudgetExceededError,
  ModelUnavailableError,
  RunStoppedError,
  backtranslate,
  compareFaithfulness,
  compareStepFaithfulness,
  formalizeProofStep,
  formalizeStatement,
  segmentProof,
  type CitedResultSpec,
  type ModelClient,
  type ProofStepSpec,
  type TokenPricing,
  type TokenUsage,
} from '@lale/translator';
import { LeanRunner, containsObligation, fillObligation, parseObligation, stripLeanCommentsAndStrings } from '@lale/lean-runner';
import { tryTacticLadder } from './tactics.js';
import { capDiagnostics } from './feedback.js';
import { composeLeanFile } from './formalize.js';
import { formatDependencyDeclarations, type NormalizedClaimContext, type ResolvedDependency } from './context.js';
import type { ProverBudgetPreset } from '@lale/protocol';
import {
  DEFAULT_COMPOSITION_MAX_LINES,
  runAgentProver,
  type AgentBudget,
  type AgentEvent,
  type AgentProverResult,
  type AgentPurpose,
  type NamedFact,
  type UnfinishedProof,
} from './agent/prover.js';
import type { FrozenTheorem } from './agent/workspace.js';
import { isolateScopes } from './lean-scope.js';

// ---------------------------------------------------------------------------
// Proof skeleton: checking the author's argument
//
// This stage answers "does this argument hold together", not "is this theorem
// true": the first is the question lale exists for. A
// model left free to prove a theorem will often find its own route — on
// research mathematics, usually a different one — and a pass then says nothing
// about the proof on the page. So the author's argument is fixed first and
// proved second:
//
//   1. The proof is split into the steps it argues, and the results it cites
//      without proving are listed separately.
//   2. Each cited result is stated in Lean as a `Prop` definition — a premise,
//      never an axiom — and screened: does it say what the author cited, can
//      Lean refute it outright (a false premise makes everything after it
//      vacuous), and is it simply provable from Mathlib, in which case it is
//      discharged rather than assumed.
//   3. Each step is stated in Lean, with the cited results it invokes as
//      hypotheses, and frozen. Its statement is back-translated and compared
//      with the author's step. Then it is proved: Lean's tactic ladder first,
//      then the agent, which may fill in detail but cannot move the step.
//   4. The theorem is composed from the steps by a short proof with no helper
//      files. A step chain that needs a long argument to reach the theorem has
//      a gap at the end, and that is reported as one.
//
// A pass with assumed citations is a pass *given those citations*, and the
// outcome says so; it is not a pass of the theorem.
// ---------------------------------------------------------------------------

export type ProofStepStatus = 'checked' | 'failed' | 'blocked';

export interface ProofStepProof {
  /** `refuted`: Lean accepted the step's negation — the step is false as stated. */
  status: 'proved' | 'refuted' | 'unproved' | 'skipped';
  /** The tactic that closed it, `model` in runs from before the agent, `agent` for the agent, else null. */
  closedBy: string | null;
  leanSource: string | null;
  diagnostics: string[];
  /** The agent's account when it could not prove the step: often the gap itself. */
  report?: string | null;
  /** The Lean proof of the step's negation, when refuted. */
  refutationSource?: string | null;
  /** The prover's files when it stopped short, for the next attempt to go on from. */
  unfinished?: UnfinishedProof | null;
  spentUsd?: number;
  turns?: number;
}

export interface ProofStepResult {
  idx: number;
  claim: string;
  sourceText: string;
  uses: number[];
  /** Citation indices (1-based) this step invokes. */
  cites: number[];
  leanSource: string | null;
  theoremName: string | null;
  status: ProofStepStatus;
  diagnostics: string[];
  /** Back-translation of the Lean step, for the author to compare with their own. */
  backtranslation?: string | null;
  proof: ProofStepProof;
  /** Set when the statement (and proof, if proved) came from an earlier run, rechecked by Lean. */
  reusedFrom?: string | null;
}

export type CitationStatus =
  /** Stated faithfully, not refuted, and not provable cheaply: a premise of the result. */
  | 'assumed'
  /** Proved, from Mathlib or as an earlier claim of this paper, so nothing is assumed. */
  | 'discharged'
  /** Stated, but unfaithful or refuted by Lean; steps citing it cannot be checked. */
  | 'rejected'
  /** Could not be stated in Lean at all. */
  | 'unstated';

export interface CitationResult {
  idx: number;
  name: string;
  statement: string;
  sourceText: string;
  /**
   * `laleCite_<theorem>_<idx>`, the `Prop` definition steps take as a hypothesis.
   * For an earlier claim of the paper, that claim's own theorem.
   */
  leanName: string;
  /**
   * The definition, or for a discharged citation the definition plus its proof.
   * Null for an earlier claim of the paper: its proof is already in the dependencies.
   */
  leanSource: string | null;
  status: CitationStatus;
  reason: string;
  backtranslation: string | null;
  /** Set for an assumption inherited from a cited claim rather than cited here. */
  inheritedFrom?: string;
}

export interface CompositionResult {
  status: 'proved' | 'unproved' | 'skipped';
  /** Lean names of the citations the composed theorem is conditional on. */
  conditionalOn: string[];
  /** The obligation that was proved: the frozen theorem, or `cites → theorem`. */
  obligation: string | null;
  /** Everything needed to recheck it: step proofs, citation prelude, composition. */
  leanSource: string | null;
  closedBy: string | null;
  diagnostics: string[];
  report: string | null;
}

export interface ProofSkeletonResult {
  steps: ProofStepResult[];
  citations: CitationResult[];
  composition: CompositionResult;
  /** Lean sources of the steps that were proved, usable as lemmas downstream. */
  provedSources: string[];
  /** Harness-owned citation definitions every step and the composition elaborate after. */
  citationPrelude: string;
  totalUsage: TokenUsage;
  /** Dollars spent by agent runs; their tokens are also in `totalUsage`. */
  agentSpendUsd: number;
}

/** What the agent needs to run. */
export interface ProofSkeletonAgentConfig {
  client: ModelClient;
  pricing: TokenPricing;
  stepBudget?: AgentBudget;
  compositionBudget?: AgentBudget;
  /** Spend on trying to prove a cited result from Mathlib before assuming it. */
  citationBudget?: AgentBudget;
  mathlibRoot?: string | null;
  /**
   * Agent spend allowed across the whole run: steps, citations and the
   * composition together. Each agent's ceiling is cut to what is left, and
   * one with too little left is not started, so the run ends normally with
   * everything it established saved, instead of failing partway on an empty
   * account.
   */
  runCapUsd?: number;
  checkTimeoutMs?: number;
  maxTurnsPerStep?: number;
  /** Waits between the prover's retries; tests shorten them. */
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  onEvent?: (scope: string, event: AgentEvent) => void;
}

/** Below this an agent cannot do useful work; under a run cap it is not started. */
export const MIN_AGENT_START_USD = 0.25;
export const DEFAULT_STEP_BUDGET: AgentBudget = { ceilingUsd: 2, floorUsd: 0.25 };
export const DEFAULT_COMPOSITION_BUDGET: AgentBudget = { ceilingUsd: 1, floorUsd: 0 };
export const DEFAULT_CITATION_BUDGET: AgentBudget = { ceilingUsd: 1, floorUsd: 0 };

/**
 * Per-run presets. Uncalibrated starting points: `hard` is sized from one
 * public data point, a research theorem proved by an agent for about $22 in 94
 * minutes, spread over the handful of steps a paper's proof usually has.
 */
export const AGENT_BUDGET_PRESETS: Record<ProverBudgetPreset, {
  step: AgentBudget; composition: AgentBudget; citation: AgentBudget; maxTurnsPerStep: number;
}> = {
  standard: { step: DEFAULT_STEP_BUDGET, composition: DEFAULT_COMPOSITION_BUDGET, citation: DEFAULT_CITATION_BUDGET, maxTurnsPerStep: 150 },
  hard: {
    step: { ceilingUsd: 25, floorUsd: 5 },
    composition: { ceilingUsd: 3, floorUsd: 0 },
    citation: { ceilingUsd: 2, floorUsd: 0 },
    maxTurnsPerStep: 400,
  },
};

/** A step of an earlier run of the same claim, as stored. */
export interface PriorStep {
  idx: number;
  claim: string;
  sourceText: string;
  uses: number[];
  cites: number[];
  status: ProofStepStatus;
  leanSource: string | null;
  theoremName: string | null;
  backtranslation: string | null;
  proof: ProofStepProof;
}

/** An earlier Check proof steps run of the same claim in the same project, to resume from. */
export interface PriorArgument {
  runId: string;
  steps: PriorStep[];
  citations: CitationResult[];
  /** The proof that run checked. Identical now: nothing was revised, whatever the passages say. */
  proofText?: string | null;
}

/**
 * Something other than the author's argument stopped the steps partway: run
 * budget, account credit, a lost connection. `partial` is what was established
 * by then, for the caller to save so a later run can resume from it. Every
 * step is in it, the unreached ones as `blocked`, because a resume takes the
 * whole segmentation from these rows.
 */
export class ProofStepsInterruptedError extends Error {
  constructor(message: string, readonly partial: ProofSkeletonResult, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProofStepsInterruptedError';
  }
}

export interface ProofSkeletonOptions {
  onProgress?: (message: string, payload?: Record<string, unknown>) => void;
  /**
   * Called with everything established so far each time a step is stated or
   * finished, so the caller can save it: a killed process gives no error to
   * catch. Same shape as `ProofStepsInterruptedError.partial`.
   */
  onCheckpoint?: (partial: ProofSkeletonResult) => void;
  /**
   * Resume: unchanged steps keep their Lean statements, and proved steps their
   * proofs, once Lean rechecks them here. Nothing is taken on trust — a step
   * whose recheck fails is stated and proved afresh.
   */
  prior?: PriorArgument;
  /** Aborted when the person stops the run: nothing new is started, and what is done is saved. */
  signal?: AbortSignal;
  /** Valid Mathlib modules, so a step's imports get the same help a statement's do. */
  mathlibImportHints?: string[];
  agent: ProofSkeletonAgentConfig;
}

/** The frozen theorem as the pipeline froze it; composition proves exactly this. */
export interface FrozenStatement {
  leanSource: string;
  theoremName: string;
  normalizedGoalTerm: string;
}


// Two repair attempts per step: enough to fix an elaboration slip, not enough to
// let the model search for a statement Lean will accept regardless of meaning.
const MAX_STEP_ATTEMPTS = 3;
const MAX_CITATION_ATTEMPTS = 2;

/**
 * Running out of run budget is a fact about the harness, not about the author's
 * argument. Recorded as a step diagnostic it becomes an unproved step, and an
 * unproved step finishes the run as `proofIncomplete` — which tells the author
 * their proof has a gap. Let it out instead: the pipeline's own handler reports
 * `verificationBlocked`.
 */
function rethrowIfNotAboutTheProof(error: unknown): void {
  if (error instanceof BudgetExceededError || error instanceof ModelUnavailableError) throw error;
}

function addUsage(total: TokenUsage, usage: TokenUsage): void {
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
}

/**
 * Named after the theorem as well as the index: an accepted proof carries its
 * citation definitions, and a claim that cites two such proofs would otherwise
 * see `laleCite1` declared twice.
 */
export function citationName(theoremName: string, idx: number): string {
  return `laleCite_${theoremName}_${idx}`;
}

/**
 * Restates a frozen obligation with premises in front of its proposition:
 * `theorem n : P := by sorry` becomes `theorem n : A → B → (P) := by sorry`,
 * keeping its imports and opens. The premises are harness-chosen names.
 */
export function withPremises(source: string, theoremName: string, premises: string[], rename?: string): string {
  const obligation = parseObligation(source, theoremName);
  const proposition = premises.length
    ? `${premises.map((p) => `${p} → `).join('')}(${obligation.proposition})`
    : obligation.proposition;
  return `${obligation.preamble}theorem ${rename ?? theoremName} : ${proposition} := by sorry`;
}

/**
 * `def laleCiteN : Prop := (P)`, in its own section so the citation's opens
 * cannot leak into the files composed after it.
 */
function citationDefinition(source: string, theoremName: string, leanName: string): { imports: string[]; body: string } {
  const obligation = parseObligation(source, theoremName);
  const imports: string[] = [];
  const opens: string[] = [];
  for (const line of obligation.preamble.split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (line.startsWith('import ')) imports.push(line);
    else opens.push(line);
  }
  return {
    imports,
    body: ['section', ...opens, `def ${leanName} : Prop := (${obligation.proposition})`, 'end'].join('\n'),
  };
}

export async function checkProofSkeleton(
  auxiliaryClient: ModelClient,
  formalizerClient: ModelClient,
  runner: LeanRunner,
  frozen: FrozenStatement,
  context: NormalizedClaimContext,
  leanVersion: string,
  mathlibRevision: string,
  options: ProofSkeletonOptions,
): Promise<ProofSkeletonResult> {
  const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  let agentSpendUsd = 0;
  const depDecls = formatDependencyDeclarations(context.resolvedDependencies);
  const skipped: CompositionResult = {
    status: 'skipped', conditionalOn: [], obligation: null, leanSource: null, closedBy: null, diagnostics: [], report: null,
  };
  const empty = (): ProofSkeletonResult => ({
    steps: [], citations: [], composition: skipped, provedSources: [], citationPrelude: '', totalUsage, agentSpendUsd,
  });

  if (!context.proofText) return empty();

  // Resuming: if the proof is word for word the one the earlier run read, its
  // segmentation is reused as it stands. Otherwise the author revised it;
  // segment again with the earlier steps in view, and match the untouched ones
  // below. That every earlier passage is still there is not enough: a sentence
  // the author added would then belong to no step and never be checked.
  const prior = options.prior;
  const proofNorm = normalizeSpace(context.proofText);
  const sameProof = !!prior?.proofText && normalizeSpace(prior.proofText) === proofNorm;
  const stillInProof = (step: { sourceText: string }): boolean =>
    sameProof || passageOccurs(normalizeSpace(step.sourceText), proofNorm);
  // A run stopped before its citations were saved left steps citing entries that
  // are not there; reusing that split would silently drop what they rest on.
  const citationsKept = !!prior && prior.steps.every((step) => step.cites.every((c) => c <= prior.citations.length));
  const priorIntact = prior !== undefined && prior.steps.length > 0 && citationsKept
    && (sameProof || !prior.proofText && prior.steps.every(stillInProof));
  const ownPriorCitations = prior?.citations.filter((c) => c.inheritedFrom === undefined) ?? [];
  const segmented = priorIntact
    ? {
        steps: prior.steps.map(({ claim, sourceText, uses, cites }) => ({ claim, sourceText, uses, cites })),
        citations: ownPriorCitations.map(({ name, statement, sourceText }) => ({ name, statement, sourceText })),
        usage: { inputTokens: 0, outputTokens: 0 },
      }
    : await segmentProof(auxiliaryClient, {
        statementText: context.statementText,
        proofText: context.proofText,
        ...(context.ambientContext ? { ambientContext: context.ambientContext } : {}),
        ...(prior?.steps.length ? { previousSteps: prior.steps.map(({ claim, sourceText }) => ({ claim, sourceText })) } : {}),
      });
  addUsage(totalUsage, segmented.usage);
  const carried = prior
    ? matchPriorSteps(segmented.steps, prior.steps, stillInProof, `${frozen.theoremName}_step`)
    : new Map<number, PriorStep>();
  // The same passage keeps the claim read from it before: a reworded claim
  // would mean stating and proving an untouched step again.
  for (const [index, step] of carried) segmented.steps[index]!.claim = step.claim;
  if (prior) {
    const revised = prior.steps.filter((step) => !stillInProof(step)).map((step) => step.idx);
    options.onProgress?.(priorIntact
      ? `Resuming run ${prior.runId}: the proof is unchanged, so its ${prior.steps.length} steps are reused`
      : !prior.steps.length || sameProof
        ? `Resuming run ${prior.runId}: it stopped before its split of the proof was saved, so the proof was segmented again; `
          + `${carried.size} of ${segmented.steps.length} steps carry over`
      : `Resuming run ${prior.runId}: the proof was revised${revised.length ? ` (step${revised.length === 1 ? '' : 's'} ${revised.join(', ')})` : ''}, so it was segmented again; `
        + `${carried.size} of ${segmented.steps.length} steps carry over`,
    { resumeFrom: prior.runId, revisedSteps: revised });
  }
  options.onProgress?.(
    `Author's proof split into ${segmented.steps.length} steps`
    + (segmented.citations.length ? `, citing ${segmented.citations.length} result${segmented.citations.length === 1 ? '' : 's'}` : ''),
    { stepCount: segmented.steps.length, citationCount: segmented.citations.length },
  );

  const stopIfAsked = (): void => {
    if (options.signal?.aborted) throw new RunStoppedError();
  };

  const runAgent = async (scope: string, frozenTheorem: FrozenTheorem, deps: string, purpose: AgentPurpose,
    budget: AgentBudget, statementText?: string, work?: UnfinishedWork): Promise<AgentProverResult> => {
    const agent = options.agent;
    if (agent.runCapUsd !== undefined) {
      const left = agent.runCapUsd - agentSpendUsd;
      if (left < MIN_AGENT_START_USD) {
        return {
          outcome: 'proofIncomplete', stopReason: 'budget', acceptedLeanSource: null, refutationLeanSource: null,
          report: `Not attempted: the run's agent cap of $${agent.runCapUsd.toFixed(2)} is spent ($${Math.max(left, 0).toFixed(2)} left).`,
          turns: 0, spentUsd: 0, usage: { inputTokens: 0, outputTokens: 0 }, elapsedMs: 0,
          workspace: { files: [], proof: '' }, transcript: [],
        };
      }
      budget = { ceilingUsd: Math.min(budget.ceilingUsd, left), floorUsd: Math.min(budget.floorUsd, left) };
    }
    const result = await runAgentProver({
      client: agent.client,
      runner,
      frozen: frozenTheorem,
      dependencyDeclarations: deps,
      purpose,
      pricing: agent.pricing,
      budget,
      ...(statementText ? { statementText } : {}),
      ...(context.ambientContext ? { ambientContext: context.ambientContext } : {}),
      proofText: purpose.kind === 'theorem' ? null : context.proofText,
      ...(agent.mathlibRoot !== undefined ? { mathlibRoot: agent.mathlibRoot } : {}),
      ...(agent.checkTimeoutMs !== undefined ? { checkTimeoutMs: agent.checkTimeoutMs } : {}),
      ...(agent.maxTurnsPerStep !== undefined ? { maxTurns: agent.maxTurnsPerStep } : {}),
      ...(agent.sleep ? { sleep: agent.sleep } : {}),
      ...(work?.resume ? { resume: work.resume } : {}),
      ...(work ? { onWorkspace: work.onChange } : {}),
      ...(agent.signal ? { signal: agent.signal } : {}),
      onEvent: (event) => agent.onEvent?.(scope, event),
    });
    addUsage(totalUsage, result.usage);
    agentSpendUsd += result.spentUsd;
    // Out of credit is a fact about the account, not the proof: stop the run
    // here rather than fail every remaining step the same way.
    if (result.stopReason === 'credit') throw new BudgetExceededError(result.report ?? 'Model provider credit exhausted');
    // A proof accepted while the person was stopping the run is kept; it was paid for.
    if (result.outcome !== 'verified') stopIfAsked();
    return result;
  };

  // ── Steps ─────────────────────────────────────────────────────────────────
  const results: InternalStepResult[] = [];
  // Only steps that checked out are offered as context: a step stated wrongly
  // would otherwise propagate its encoding into everything that follows.
  const established: string[] = [];
  // Proved steps become usable lemmas for the steps after them, which is what
  // makes the chain an argument rather than a list of isolated facts.
  const proved: string[] = [];
  const provedFacts: NamedFact[] = [];
  const citations: CitationResult[] = [];
  let citationPrelude = '';

  // Stated, with its proof under way: keeps its statement if the run stops there.
  let current: InternalStepResult | null = null;
  let currentWork: UnfinishedProof | null = null;
  const matchingPrior = (index: number): PriorStep | undefined => {
    const step = carried.get(index);
    return step?.status === 'checked' ? step : undefined;
  };

  // Every step, finished or not: a resume takes the segmentation from these.
  // A step this run never reached keeps what the resumed run had for it.
  // Otherwise a chain of resumes would drop every proof after the first stop.
  // Safe to record unchecked: a resume puts all of it through Lean again.
  const soFar = (why: string): ProofSkeletonResult => {
    const steps: ProofStepResult[] = results.map(stripInternal);
    if (current) {
      steps.push({
        ...stripInternal(current),
        proof: {
          status: 'skipped', closedBy: null, leanSource: null, diagnostics: [`Proof cut short: ${why}`],
          ...(currentWork ? { unfinished: currentWork } : {}),
        },
      });
    }
    for (const [index, spec] of segmented.steps.entries()) {
      if (index < steps.length) continue;
      const kept = matchingPrior(index);
      if (kept) {
        steps.push({
          idx: index + 1, claim: spec.claim, sourceText: spec.sourceText, uses: spec.uses, cites: spec.cites,
          leanSource: kept.leanSource, theoremName: kept.theoremName, status: kept.status, backtranslation: kept.backtranslation,
          diagnostics: [`Kept from run ${prior!.runId}, not rechecked: ${why}`],
          proof: { ...kept.proof, spentUsd: 0, turns: 0 }, reusedFrom: prior!.runId,
        });
        continue;
      }
      steps.push({
        idx: index + 1, claim: spec.claim, sourceText: spec.sourceText, uses: spec.uses, cites: spec.cites,
        leanSource: null, theoremName: null, status: 'blocked', diagnostics: [`Not reached: ${why}`],
        proof: { status: 'skipped', closedBy: null, leanSource: null, diagnostics: [] },
      });
    }
    return {
      steps,
      // Those not reached too: the steps refer to them by position.
      citations: [...citations, ...segmented.citations.slice(citations.length).map((spec, i): CitationResult => ({
        idx: citations.length + i + 1, name: spec.name, statement: spec.statement, sourceText: spec.sourceText,
        leanName: citationName(frozen.theoremName, citations.length + i + 1), leanSource: null, status: 'unstated',
        reason: CITATION_NOT_REACHED, backtranslation: null,
      }))],
      composition: skipped, provedSources: [...proved], citationPrelude, totalUsage: { ...totalUsage }, agentSpendUsd,
    };
  };
  const checkpoint = (): void => options.onCheckpoint?.(soFar('the run stopped before this'));
  // The split alone is worth saving: a run stopped while a citation is being
  // checked would otherwise be read, and split, from the start again.
  checkpoint();

  // ── Cited results ─────────────────────────────────────────────────────────
  try {
    for (const [index, spec] of segmented.citations.entries()) {
      stopIfAsked();
      // An earlier claim of this paper is not an outside result to be restated:
      // its theorem is in scope, proved. Restating it from the citing proof's
      // paraphrase lost its hypotheses, and every step using it with them.
      const claim = citedClaim(spec, context.resolvedDependencies);
      if (claim) {
        citations.push({
          idx: index + 1, name: spec.name, statement: claim.dependency.statementText, sourceText: spec.sourceText,
          leanName: claim.theoremName, leanSource: null, status: 'discharged',
          reason: `Proved earlier in this paper (${claim.dependency.label})${claim.dependency.assumes?.length ? ', given the results it cites' : ''}`, backtranslation: null,
        });
        options.onProgress?.(`Cited result ${index + 1} (${spec.name}): proved earlier in this paper, used as ${claim.theoremName}`, {
          citation: index + 1, status: 'discharged',
        });
        continue;
      }
      // A citation stated, back-translated and tried for refutation in the
      // earlier run, from the same words, in the same project, is not redone.
      const earlier = ownPriorCitations.find((c) =>
        c.name === spec.name && c.statement === spec.statement && c.sourceText === spec.sourceText && c.reason !== CITATION_NOT_REACHED);
      if (earlier) {
        const citation = { ...earlier, idx: index + 1 };
        citations.push(citation);
        options.onProgress?.(`Cited result ${citation.idx} (${citation.name}): ${citation.status}, carried over from run ${prior!.runId}`, {
          citation: citation.idx, status: citation.status,
        });
        continue;
      }
      const citation = await checkCitation(
        frozen.theoremName, auxiliaryClient, formalizerClient, runner, spec, index + 1, depDecls, context, leanVersion, mathlibRevision, options,
        runAgent, totalUsage,
      );
      citations.push(citation);
      options.onProgress?.(`Cited result ${citation.idx} (${citation.name}): ${citation.status} — ${citation.reason}`, {
        citation: citation.idx, status: citation.status,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ProofStepsInterruptedError(message, soFar(message), { cause: err });
  }
  // Assumptions inherited from cited claims proved only given their own
  // citations. Their definitions are already in the dependency sources; they
  // become premises of every step and of the composition, because which step
  // leans on the cited claim is not known.
  const seenInherited = new Set<string>();
  for (const dependency of context.resolvedDependencies) {
    for (const assumption of dependency.assumes ?? []) {
      if (seenInherited.has(assumption.leanName)) continue;
      seenInherited.add(assumption.leanName);
      citations.push({
        idx: citations.length + 1, name: assumption.name, statement: assumption.statement, sourceText: '',
        leanName: assumption.leanName, leanSource: null, status: 'assumed',
        reason: `Assumed by ${assumption.from}, which this proof cites`, backtranslation: null, inheritedFrom: assumption.from,
      });
    }
  }
  const inherited = citations.filter((c) => c.inheritedFrom !== undefined);
  if (inherited.length) {
    options.onProgress?.(`Inherits ${inherited.length} assumption${inherited.length === 1 ? '' : 's'} from cited claims`, {
      inherited: inherited.map((c) => c.leanName),
    });
  }

  // Rejected and unstated citations contribute nothing a step could use.
  citationPrelude = citations
    .filter((c) => (c.status === 'assumed' || c.status === 'discharged') && c.leanSource)
    .map((c) => isolateScopes(c.leanSource!))
    .join('\n\n');
  const stepEnvironment = [depDecls, citationPrelude].filter(Boolean).join('\n\n');

  try {
    for (const [index, spec] of segmented.steps.entries()) {
      stopIfAsked();
      const own = spec.cites.map((i) => citations[i - 1]).filter((c): c is CitationResult => c !== undefined && c.inheritedFrom === undefined);
      const cited = [...own, ...inherited];
      const unusable = cited.filter((c) => c.status === 'rejected' || c.status === 'unstated');
      const premises = cited.filter((c) => c.status === 'assumed').map((c) => c.leanName);

      const earlier = matchingPrior(index);
      const reused = earlier
        ? await reuseStepStatement(runner, earlier, prior!.runId, `${frozen.theoremName}_step${index + 1}`, spec, stepEnvironment, options)
        : null;
      const result = reused ?? await checkStep(
        auxiliaryClient, formalizerClient, runner,
        { frozenStatement: frozen.leanSource, theoremName: frozen.theoremName, depDecls: stepEnvironment, leanVersion, mathlibRevision },
        context, spec, index + 1, established, premises, options,
        segmented.steps.slice(0, index).map((s) => s.claim),
      );
      addUsage(totalUsage, { inputTokens: result.usageInput, outputTokens: result.usageOutput });

      if (unusable.length > 0 && result.status === 'checked') {
        result.proof = {
          status: 'skipped', closedBy: null, leanSource: null,
          diagnostics: unusable.map((c) => `Relies on cited result ${c.idx} (${c.name}), which is ${c.status}: ${c.reason}`),
        };
      } else if (result.status === 'checked' && result.leanSource && result.theoremName && result.normalizedGoalTerm) {
        const available = [stepEnvironment, ...proved].filter(Boolean).join('\n\n');
        const carried = reused && earlier ? await reuseStepProof(runner, earlier, prior!.runId, result, available, options) : null;
        if (!carried) options.onProgress?.(`Step ${result.idx}: proving`, { idx: result.idx });
        current = result;
        // Files written for this exact statement; one stated afresh starts clean.
        currentWork = reused && earlier ? earlier.proof.unfinished ?? null : null;
        if (!carried && currentWork) {
          const { files, proof } = currentWork;
          options.onProgress?.(`Step ${result.idx}: continuing the unfinished proof from run ${prior!.runId} `
            + `(${files.length} file${files.length === 1 ? '' : 's'}${proof.trim() ? ' and a proof body' : ''})`, { idx: result.idx });
        }
        checkpoint();
        const proof = carried ?? await proveStep(
          runner, result, spec, available, segmented.steps.length, provedFacts, cited, runAgent, options,
          { resume: currentWork, onChange: (work) => { currentWork = work; checkpoint(); } },
        );
        result.proof = proof.proof;
        addUsage(totalUsage, proof.usage);
        if (proof.proof.status === 'proved' && proof.proof.leanSource) {
          // Isolated: its opens must not change how later steps elaborate.
          proved.push(isolateScopes(proof.proof.leanSource));
          provedFacts.push({ leanName: result.theoremName, text: spec.claim });
        }
      }

      results.push(result);
      current = null;
      currentWork = null;
      checkpoint();
      if (result.status === 'checked' && result.leanSource) established.push(result.leanSource);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ProofStepsInterruptedError(message, soFar(message), { cause: err });
  }

  // ── Composition ───────────────────────────────────────────────────────────
  const allProved = results.length > 0 && results.every((r) => r.status === 'checked' && r.proof.status === 'proved');
  let composition: CompositionResult = skipped;
  if (allProved) {
    try {
      composition = await composeTheorem(
        runner, frozen, stepEnvironment, citationPrelude, proved, provedFacts, citations, context, runAgent, options,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ProofStepsInterruptedError(message, soFar(message), { cause: err });
    }
  }

  return {
    steps: results.map(stripInternal),
    citations,
    composition,
    provedSources: proved,
    citationPrelude,
    totalUsage,
    agentSpendUsd,
  };
}

type AgentRunner = (scope: string, frozen: FrozenTheorem, deps: string, purpose: AgentPurpose,
  budget: AgentBudget, statementText?: string, work?: UnfinishedWork) => Promise<AgentProverResult>;

/** An attempt's files: where it starts from, and where they go as they change. */
interface UnfinishedWork {
  resume: UnfinishedProof | null;
  onChange: (work: UnfinishedProof) => void;
}

interface StepEnvironment {
  frozenStatement: string;
  /** Steps are renamed `<theorem>_step<idx>`, so two claims' proofs can be cited together. */
  theoremName: string;
  depDecls: string;
  leanVersion: string;
  mathlibRevision: string;
}

type InternalStepResult = ProofStepResult & { usageInput: number; usageOutput: number; normalizedGoalTerm: string | null };

function stripInternal(result: InternalStepResult): ProofStepResult {
  const { usageInput: _in, usageOutput: _out, normalizedGoalTerm: _goal, ...rest } = result;
  return rest;
}

const CITATION_NOT_REACHED = 'Not reached: the run stopped before this';

/** A citation as a prover is told of it: by the name it can use in Lean. */
function citationFact(c: CitationResult): NamedFact {
  if (c.status !== 'discharged') return { leanName: c.leanName, text: `${c.name}: ${c.statement}` };
  return c.leanSource === null
    ? { leanName: c.leanName, text: `${c.name}: ${c.statement} (proved earlier in this paper; in scope as this theorem)` }
    : { leanName: `${c.leanName}_holds`, text: `${c.name}: ${c.statement} (proved from Mathlib; use the lemma)` };
}

const CLAIM_KIND = '(?:the\\s+|our\\s+)?(?:theorem|lemma|proposition|corollary|claim|thm|lem|prop|cor)\\.?';

/**
 * The proved claim of this paper a citation names, if that is all it names.
 * Only a reference counts, never likeness of statement; and anything beside it
 * ("Lemma 1 and Bergman's theorem") leaves it to be checked as an outside
 * result. A mistake here cannot make a proof pass, since Lean is only ever
 * given what was proved, but it would tell the author the wrong thing.
 */
export function citedClaim(
  spec: Pick<CitedResultSpec, 'name' | 'sourceText'>,
  dependencies: ResolvedDependency[],
): { dependency: ResolvedDependency; theoremName: string } | null {
  const reference = /\\(?:[cC]ref|autoref|ref)\*?\s*\{([^{}]+)\}/g;
  const labels = (text: string): string[] => [...new Set([...text.matchAll(reference)].map((m) => m[1]!.trim()))];
  const plain = (text: string): string => text.replace(/[~\s]+/g, ' ').trim();

  let named = labels(spec.name);
  if (named.length) {
    if (!new RegExp(`^(?:${CLAIM_KIND})?$`, 'i').test(plain(spec.name.replace(reference, ' ')).replace(/[().,]/g, '').trim())) return null;
  } else {
    // "Lemma 1", where the sentence citing it has the reference.
    if (!new RegExp(`^${CLAIM_KIND}\\s*[\\d.]*$`, 'i').test(plain(spec.name))) return null;
    named = labels(spec.sourceText);
  }
  if (named.length !== 1) return null;
  const dependency = dependencies.find((d) => d.label === named[0]);
  if (!dependency?.verified || dependency.kind !== 'claim' || !dependency.leanDeclaration) return null;
  // Accepted proofs end with the theorem they prove. One only stated is no proof.
  const code = stripLeanCommentsAndStrings(dependency.leanDeclaration);
  const theoremName = [...code.matchAll(/^(?:theorem|lemma)\s+([^\s:({\[]+)/gm)].at(-1)?.[1];
  return theoremName && !/\b(?:sorry|admit)\b/.test(code) ? { dependency, theoremName } : null;
}

async function checkCitation(
  frozenTheoremName: string,
  auxiliaryClient: ModelClient,
  formalizerClient: ModelClient,
  runner: LeanRunner,
  spec: CitedResultSpec,
  idx: number,
  depDecls: string,
  context: NormalizedClaimContext,
  leanVersion: string,
  mathlibRevision: string,
  options: ProofSkeletonOptions,
  runAgent: AgentRunner,
  totalUsage: TokenUsage,
): Promise<CitationResult> {
  const leanName = citationName(frozenTheoremName, idx);
  const result: CitationResult = {
    idx, name: spec.name, statement: spec.statement, sourceText: spec.sourceText, leanName,
    leanSource: null, status: 'unstated', reason: 'Could not be stated in Lean', backtranslation: null,
  };

  // The formalizer names the theorem; it is renamed to a harness name so two
  // citations, or a citation and a step, cannot collide.
  const stmtName = `${leanName}_stmt`;
  let header: { leanSource: string; normalizedGoalTerm: string } | null = null;
  let previousError: string | undefined;
  for (let attempt = 0; attempt < MAX_CITATION_ATTEMPTS && !header; attempt++) {
    try {
      const formalized = await formalizeStatement(formalizerClient, {
        statementText: spec.statement,
        ...(context.ambientContext ? { ambientContext: context.ambientContext } : {}),
        proofText: null,
        dependencyDeclarations: depDecls,
        leanVersion,
        mathlibRevision,
        ...(previousError !== undefined ? { previousError } : {}),
        ...(options.mathlibImportHints?.length ? { mathlibImportHints: options.mathlibImportHints } : {}),
      });
      addUsage(totalUsage, formalized.usage);
      const renamed = withPremises(formalized.leanSource, formalized.theoremName, [], stmtName);
      const check = await runner.check(composeLeanFile(depDecls, renamed), {
        allowTrustViolations: ['sorry'], declarationName: stmtName,
      });
      if (check.status === 'ok' && check.certificate) {
        header = { leanSource: renamed, normalizedGoalTerm: check.certificate.normalizedGoalTerm };
      } else {
        previousError = `Previous source:\n${formalized.leanSource}\nDiagnostics:\n${capDiagnostics(check.diagnostics.map((d) => d.message))}`;
      }
    } catch (err) {
      rethrowIfNotAboutTheProof(err);
      previousError = String(err);
      result.reason = `Could not be stated in Lean: ${String(err)}`;
    }
  }
  if (!header) return result;

  // Does the Lean statement say what the author cited? A citation stated more
  // strongly than the literature would make every step that uses it unsound.
  try {
    const { nlStatement, usage } = await backtranslate(auxiliaryClient, header.leanSource);
    addUsage(totalUsage, usage);
    result.backtranslation = nlStatement;
    const comparison = await compareFaithfulness(auxiliaryClient, spec.statement, nlStatement, context.ambientContext);
    addUsage(totalUsage, comparison.usage);
    if (comparison.agreement === 'disagree') {
      return { ...result, status: 'rejected', reason: `Lean statement does not match the cited result: ${comparison.explanation}` };
    }
  } catch (err) {
    rethrowIfNotAboutTheProof(err);
    return { ...result, status: 'rejected', reason: `Faithfulness of the cited statement could not be checked: ${String(err)}` };
  }

  // A premise Lean can refute is false as stated, and a false premise proves
  // anything. Cheap to rule out the easy cases; the hard ones are why the
  // citation is reported to the author rather than trusted silently.
  const refutationName = `${leanName}_refuted`;
  const refuted = await tryTacticLadder(runner, negatedObligation(header.leanSource, stmtName, refutationName), refutationName, depDecls);
  if (refuted) {
    return { ...result, status: 'rejected', reason: `Lean refutes it as stated (closed by ${refuted.closedBy}); the formalization is false, so it cannot be assumed` };
  }

  const definition = citationDefinition(header.leanSource, stmtName, leanName);
  const definitionSource = [...definition.imports, definition.body].join('\n');
  const defCheck = await runner.check(composeLeanFile(depDecls, definitionSource));
  if (defCheck.status !== 'ok') {
    return { ...result, status: 'unstated', reason: `Definition did not elaborate: ${defCheck.diagnostics.map((d) => d.message).join('; ').slice(0, 400)}` };
  }

  // Provable from Mathlib? Then it is a lemma, not an assumption: the source
  // carries the statement's proof and a bridge to the definition.
  const bridge = `theorem ${leanName}_holds : ${leanName} := by\n  unfold ${leanName}\n  exact ${stmtName}`;
  const discharged = (proofSource: string, by: string): CitationResult => ({
    ...result, status: 'discharged', reason: `Proved from Mathlib (${by})`,
    leanSource: [definitionSource, proofSource, bridge].join('\n\n'),
  });
  const ladder = await tryTacticLadder(runner, header.leanSource, stmtName, depDecls);
  if (ladder) return discharged(ladder.leanSource, ladder.closedBy);

  // Why it was not discharged, attempt by attempt: an easy citation left as
  // an assumption is a lale failure worth diagnosing, not just a fact.
  const attempts: string[] = ['tactic ladder did not close it'];
  const oneLine = (text: string, max: number): string => text.replace(/\s+/g, ' ').slice(0, max);
  let agentResult: AgentProverResult | null = null;
  try {
    agentResult = await runAgent(
      `citation ${idx}`,
      { leanSource: header.leanSource, theoremName: stmtName, normalizedGoalTerm: header.normalizedGoalTerm },
      depDecls, { kind: 'theorem' }, options.agent.citationBudget ?? DEFAULT_CITATION_BUDGET, spec.statement,
    );
  } catch (err) {
    rethrowIfNotAboutTheProof(err);
    attempts.push(`prover error: ${oneLine(String(err), 200)}`);
  }
  // A cited result the prover refutes is false as formalized: never a premise.
  if (agentResult?.outcome === 'refuted') {
    return {
      ...result, status: 'rejected', leanSource: definitionSource,
      reason: `The prover refuted it in Lean, so as formalized it is false and cannot be assumed: ${oneLine(agentResult.report ?? '', 300)}`,
    };
  }
  if (agentResult && !(agentResult.outcome === 'verified' && agentResult.acceptedLeanSource)) {
    attempts.push(`prover stopped (${agentResult.stopReason}) after ${agentResult.turns} turns, $${agentResult.spentUsd.toFixed(2)}`
      + (agentResult.report ? `: ${oneLine(agentResult.report, 300)}` : ''));
  }
  if (agentResult?.outcome === 'verified' && agentResult.acceptedLeanSource) {
    const candidate = [definitionSource, agentResult.acceptedLeanSource, bridge].join('\n\n');
    const recheck = await runner.check(composeLeanFile(depDecls, candidate), { declarationName: `${leanName}_holds` });
    if (recheck.status === 'ok' && recheck.certificate) return discharged(agentResult.acceptedLeanSource, 'agent');
    attempts.push(`prover proved it, but linking the proof to the citation failed (${recheck.status}): `
      + oneLine(recheck.diagnostics.map((d) => d.message).join('; '), 400));
  }

  return {
    ...result, status: 'assumed', leanSource: definitionSource,
    reason: `Stated faithfully and not refuted; not proved here (${attempts.join('; ')})`,
  };
}

function negatedObligation(source: string, theoremName: string, name: string): string {
  const obligation = parseObligation(source, theoremName);
  return `${obligation.preamble}theorem ${name} : ¬ (${obligation.proposition}) := by sorry`;
}

async function checkStep(
  auxiliaryClient: ModelClient,
  formalizerClient: ModelClient,
  runner: LeanRunner,
  env: StepEnvironment,
  context: NormalizedClaimContext,
  spec: ProofStepSpec,
  idx: number,
  established: string[],
  premises: string[],
  options: ProofSkeletonOptions,
  /** The author's earlier steps, which this step's statement may assume. */
  earlierClaims: string[] = [],
): Promise<InternalStepResult> {
  const base: InternalStepResult = {
    idx,
    claim: spec.claim,
    sourceText: spec.sourceText,
    uses: spec.uses,
    cites: spec.cites,
    leanSource: null,
    theoremName: null,
    status: 'blocked',
    diagnostics: [],
    proof: { status: 'skipped', closedBy: null, leanSource: null, diagnostics: [] },
    usageInput: 0,
    usageOutput: 0,
    normalizedGoalTerm: null,
  };

  let previousError: string | undefined;
  const stepName = `${env.theoremName}_step${idx}`;

  for (let attempt = 0; attempt < MAX_STEP_ATTEMPTS; attempt++) {
    options.onProgress?.(`Step ${idx}: stating in Lean (attempt ${attempt + 1})`, { idx, attempt });

    let formalized: { leanSource: string; theoremName: string; usage: TokenUsage };
    try {
      formalized = await formalizeProofStep(formalizerClient, {
        frozenStatement: env.frozenStatement,
        stepClaim: spec.claim,
        stepSourceText: spec.sourceText,
        priorSteps: established.join('\n\n'),
        dependencyDeclarations: env.depDecls,
        leanVersion: env.leanVersion,
        mathlibRevision: env.mathlibRevision,
        ...(context.ambientContext ? { ambientContext: context.ambientContext } : {}),
        ...(previousError !== undefined ? { previousError } : {}),
        ...(options.mathlibImportHints?.length ? { mathlibImportHints: options.mathlibImportHints } : {}),
      });
    } catch (err) {
      rethrowIfNotAboutTheProof(err);
      base.diagnostics = [`Step formalization failed: ${String(err)}`];
      previousError = String(err);
      continue;
    }

    base.usageInput += formalized.usage.inputTokens;
    base.usageOutput += formalized.usage.outputTokens;

    let stepSource: string;
    try {
      parseObligation(formalized.leanSource, formalized.theoremName);
      // Cited results the step invokes become its hypotheses: the step is
      // checked *given* them, exactly as the author argues it.
      stepSource = withPremises(formalized.leanSource, formalized.theoremName, premises, stepName);
    } catch (err) {
      base.leanSource = formalized.leanSource;
      base.theoremName = formalized.theoremName;
      base.status = 'failed';
      base.diagnostics = [`Step is not a single closed proposition: ${String(err)}`];
      previousError = `Previous step source:\n${formalized.leanSource}\nProblem:\n${String(err)}`;
      continue;
    }
    base.leanSource = stepSource;
    base.theoremName = stepName;

    const leanResult = await runner.check(
      composeLeanFile(env.depDecls, stepSource),
      { allowTrustViolations: ['sorry'], declarationName: stepName },
    );

    if (leanResult.status === 'blocked') {
      base.status = 'blocked';
      base.diagnostics = leanResult.diagnostics.map((d) => d.message);
      return base;
    }
    if (leanResult.status !== 'ok' || !leanResult.certificate) {
      base.status = 'failed';
      base.diagnostics = leanResult.diagnostics.map((d) => d.message);
      previousError = `Previous step source:\n${formalized.leanSource}\nDiagnostics:\n${base.diagnostics.join('\n')}`;
      continue;
    }

    // A step that elaborates can still be the wrong step: trivially weaker,
    // about other objects, or the whole theorem again. The prover would then
    // check something the author did not argue.
    try {
      const { nlStatement, usage } = await backtranslate(auxiliaryClient, formalized.leanSource);
      base.usageInput += usage.inputTokens;
      base.usageOutput += usage.outputTokens;
      base.backtranslation = nlStatement;
      // A step's Lean statement has to close over what the proof fixed and
      // assumed, so it is judged as a step of this proof, not as a theorem.
      // Judged as a theorem, "there is k with a = 2k" against "every even a
      // has such a k" was rejected for doing exactly what it must.
      const comparison = await compareStepFaithfulness(auxiliaryClient, {
        theorem: context.statementText, earlierSteps: earlierClaims, step: spec.claim,
        backtranslated: nlStatement, ambientContext: context.ambientContext,
      });
      base.usageInput += comparison.usage.inputTokens;
      base.usageOutput += comparison.usage.outputTokens;
      if (comparison.agreement === 'disagree') {
        base.status = 'failed';
        base.diagnostics = [`Lean statement does not match the author's step: ${comparison.explanation}`];
        previousError = `Previous step source:\n${formalized.leanSource}\nIt reads back as: ${nlStatement}\nwhich does not match the step: ${comparison.explanation}`;
        continue;
      }
    } catch (err) {
      rethrowIfNotAboutTheProof(err);
      // An advisory check that could not run does not fail the step.
    }

    base.status = 'checked';
    base.diagnostics = [];
    base.normalizedGoalTerm = leanResult.certificate.normalizedGoalTerm;
    return base;
  }

  return base;
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Whether an earlier step's passage is still in the proof. A passage can be
 * spliced from separate sentences, so it may occur in up to three pieces, in
 * order; each must be long enough not to turn up by chance.
 */
function passageOccurs(passage: string, proof: string): boolean {
  let rest = passage;
  let from = 0;
  for (let piece = 0; rest && piece < 3; piece++) {
    const words = rest.split(' ');
    let low = 0;
    let high = words.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (proof.indexOf(words.slice(0, mid).join(' '), from) >= 0) low = mid;
      else high = mid - 1;
    }
    const found = words.slice(0, low).join(' ');
    if (!found || found.length < Math.min(25, passage.length)) return false;
    from = proof.indexOf(found, from) + found.length;
    rest = words.slice(low).join(' ');
  }
  return passage.length > 0 && !rest;
}

/**
 * The earlier steps a new segmentation still contains, by position in it.
 * Steps match on their passage, in order; several steps read from one passage
 * match only if there are as many of them as before. Adding or removing a step
 * renumbers the ones after it, and their Lean names carry the number, so those
 * are renamed throughout. A name whose step is gone becomes one that nothing
 * declares, so a proof that relied on it fails its recheck and is redone.
 */
export function matchPriorSteps(
  steps: ProofStepSpec[],
  priorSteps: PriorStep[],
  untouched: (step: PriorStep) => boolean,
  namePrefix: string,
): Map<number, PriorStep> {
  const byPassage = <T extends { sourceText: string }>(items: T[]): Map<string, number[]> => {
    const groups = new Map<string, number[]>();
    items.forEach((item, i) => {
      const passage = normalizeSpace(item.sourceText);
      groups.set(passage, [...(groups.get(passage) ?? []), i]);
    });
    return groups;
  };
  const now = byPassage(steps);
  const pairs = new Map<number, number>();
  for (const [passage, before] of byPassage(priorSteps)) {
    const after = now.get(passage);
    if (!passage || after?.length !== before.length) continue;
    before.forEach((i, n) => {
      if (untouched(priorSteps[i]!) && sameNumbers(priorSteps[i]!.cites, steps[after[n]!]!.cites)) pairs.set(after[n]!, i);
    });
  }

  const renumbered = new Map([...pairs].map(([index, i]) => [priorSteps[i]!.idx, index + 1]));
  const numbered = new RegExp(`${namePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)`, 'g');
  const rename = (text: string): string =>
    text.replace(numbered, (_name, n: string) => `${namePrefix}${renumbered.get(Number(n)) ?? `Gone${n}`}`);
  return new Map([...pairs].map(([index, i]) => {
    const step = priorSteps[i]!;
    return [index, {
      ...step,
      idx: index + 1,
      theoremName: step.theoremName && rename(step.theoremName),
      leanSource: step.leanSource && rename(step.leanSource),
      proof: {
        ...step.proof,
        leanSource: step.proof.leanSource && rename(step.proof.leanSource),
        ...(step.proof.refutationSource ? { refutationSource: rename(step.proof.refutationSource) } : {}),
        ...(step.proof.unfinished ? {
          unfinished: {
            ...step.proof.unfinished,
            files: step.proof.unfinished.files.map((f) => ({ ...f, content: rename(f.content) })),
            proof: rename(step.proof.unfinished.proof),
          },
        } : {}),
      },
    }];
  }));
}

function sameNumbers(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * An earlier run's Lean statement of an unchanged step, rechecked in this
 * run's environment. Its faithfulness was judged in that run against the same
 * claim; what is rechecked here is that it still elaborates, under the name
 * this run gives it, so its goal term is this environment's.
 */
async function reuseStepStatement(
  runner: LeanRunner,
  earlier: PriorStep,
  runId: string,
  stepName: string,
  spec: ProofStepSpec,
  stepEnvironment: string,
  options: ProofSkeletonOptions,
): Promise<InternalStepResult | null> {
  if (!earlier.leanSource || earlier.theoremName !== stepName) return null;
  const check = await runner.check(
    composeLeanFile(stepEnvironment, earlier.leanSource),
    { allowTrustViolations: ['sorry'], declarationName: stepName },
  );
  if (check.status !== 'ok' || !check.certificate) {
    options.onProgress?.(`Step ${earlier.idx}: the statement from run ${runId} no longer checks; stating it afresh`, { idx: earlier.idx });
    return null;
  }
  options.onProgress?.(`Step ${earlier.idx}: statement carried over from run ${runId}, rechecked in Lean`, { idx: earlier.idx, reusedFrom: runId });
  return {
    idx: earlier.idx,
    claim: spec.claim,
    sourceText: spec.sourceText,
    uses: spec.uses,
    cites: spec.cites,
    leanSource: earlier.leanSource,
    theoremName: stepName,
    status: 'checked',
    diagnostics: [],
    backtranslation: earlier.backtranslation,
    proof: { status: 'skipped', closedBy: null, leanSource: null, diagnostics: [] },
    reusedFrom: runId,
    usageInput: 0,
    usageOutput: 0,
    normalizedGoalTerm: check.certificate.normalizedGoalTerm,
  };
}

/**
 * An earlier run's proof of the same step, put through the same clean-room
 * gate as a fresh one: the frozen step verbatim, standard axioms only, and the
 * kernel's goal equal to the step's. A refutation is carried as it stands — it
 * can only fail the claim, never pass it. Anything else is proved again.
 */
async function reuseStepProof(
  runner: LeanRunner,
  earlier: PriorStep,
  runId: string,
  step: InternalStepResult,
  available: string,
  options: ProofSkeletonOptions,
): Promise<{ proof: ProofStepProof; usage: TokenUsage } | null> {
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  if (earlier.proof.status === 'refuted' && earlier.proof.refutationSource) {
    options.onProgress?.(`Step ${step.idx}: refutation carried over from run ${runId}`, { idx: step.idx, reusedFrom: runId });
    return { proof: { ...earlier.proof, spentUsd: 0, turns: 0 }, usage };
  }
  const source = earlier.proof.status === 'proved' ? earlier.proof.leanSource : null;
  if (!source || !containsObligation(step.leanSource!, source, step.theoremName!)) return null;
  const check = await runner.check(composeLeanFile(available, source), { declarationName: step.theoremName! });
  if (check.status !== 'ok' || check.certificate?.normalizedGoalTerm !== step.normalizedGoalTerm) {
    options.onProgress?.(`Step ${step.idx}: the proof from run ${runId} no longer passes the clean-room check (${check.status}); proving afresh`, { idx: step.idx });
    return null;
  }
  options.onProgress?.(`Step ${step.idx}: proof carried over from run ${runId}, rechecked by the clean-room gate`, { idx: step.idx, reusedFrom: runId });
  return { proof: { ...earlier.proof, spentUsd: 0, turns: 0 }, usage };
}

async function proveStep(
  runner: LeanRunner,
  step: InternalStepResult,
  spec: ProofStepSpec,
  available: string,
  totalSteps: number,
  earlierSteps: NamedFact[],
  cited: CitationResult[],
  runAgent: AgentRunner,
  options: ProofSkeletonOptions,
  work: UnfinishedWork,
): Promise<{ proof: ProofStepProof; usage: TokenUsage }> {
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  const stepSource = step.leanSource!;
  const theoremName = step.theoremName!;

  const ladder = await tryTacticLadder(runner, stepSource, theoremName, available);
  if (ladder) {
    return { proof: { status: 'proved', closedBy: ladder.closedBy, leanSource: ladder.leanSource, diagnostics: [] }, usage };
  }

  let result: AgentProverResult;
  try {
    result = await runAgent(
      `step ${step.idx}`,
      { leanSource: stepSource, theoremName, normalizedGoalTerm: step.normalizedGoalTerm! },
      available,
      {
        kind: 'authorStep', index: step.idx, total: totalSteps, claim: spec.claim, sourceText: spec.sourceText,
        earlierSteps,
        citations: cited.map(citationFact),
      },
      options.agent.stepBudget ?? DEFAULT_STEP_BUDGET,
      spec.claim,
      work,
    );
  } catch (err) {
    rethrowIfNotAboutTheProof(err);
    return { proof: { status: 'unproved', closedBy: null, leanSource: null, diagnostics: [`Agent error: ${String(err)}`] }, usage };
  }
  const common = { spentUsd: result.spentUsd, turns: result.turns };
  if (result.outcome === 'verified' && result.acceptedLeanSource) {
    return { proof: { status: 'proved', closedBy: 'agent', leanSource: result.acceptedLeanSource, diagnostics: [], report: null, ...common }, usage };
  }
  if (result.outcome === 'refuted' && result.refutationLeanSource) {
    return {
      proof: {
        status: 'refuted', closedBy: 'agent', leanSource: null,
        diagnostics: ['Lean accepts the negation of this step: it is false as stated'],
        report: result.report, refutationSource: result.refutationLeanSource, ...common,
      },
      usage,
    };
  }
  // An attempt that wrote nothing (no budget left to start) leaves the earlier work standing.
  const { files, proof } = result.workspace;
  const unfinished: UnfinishedProof | null = files.length > 0 || proof.trim()
    ? { files, proof, note: result.stopReason === 'gaveUp' ? result.report : work.resume?.note ?? null }
    : work.resume;
  return {
    proof: {
      status: 'unproved', closedBy: null, leanSource: null, ...(unfinished ? { unfinished } : {}),
      diagnostics: [`Agent stopped (${result.stopReason}) after ${result.turns} turns, $${result.spentUsd.toFixed(2)}`],
      report: result.report, ...common,
    },
    usage,
  };
}

/** Tactics that compose a theorem from its last step; tried before any model call. */
function compositionTactics(stepNames: string[]): string[] {
  const last = stepNames.at(-1)!;
  return [
    `exact ${last}`,
    `intros; exact ${last} ‹_›`,
    `intros; apply ${last} <;> assumption`,
    `exact fun h => ${last} h`,
  ];
}

async function composeTheorem(
  runner: LeanRunner,
  frozen: FrozenStatement,
  stepEnvironment: string,
  citationPrelude: string,
  provedSources: string[],
  steps: NamedFact[],
  citations: CitationResult[],
  context: NormalizedClaimContext,
  runAgent: AgentRunner,
  options: ProofSkeletonOptions,
): Promise<CompositionResult> {
  const assumed = citations.filter((c) => c.status === 'assumed').map((c) => c.leanName);
  const available = [stepEnvironment, ...provedSources].filter(Boolean).join('\n\n');
  const result: CompositionResult = {
    status: 'unproved', conditionalOn: assumed, obligation: null, leanSource: null, closedBy: null, diagnostics: [], report: null,
  };

  // With no assumptions the target is the frozen theorem itself, so a pass is
  // a proof of the claim. With assumptions it is `cites → theorem`, which is
  // all the author's argument establishes.
  let target: FrozenTheorem;
  if (assumed.length === 0) {
    target = { leanSource: frozen.leanSource, theoremName: frozen.theoremName, normalizedGoalTerm: frozen.normalizedGoalTerm };
  } else {
    const name = `${frozen.theoremName}_givenCitations`;
    const source = withPremises(frozen.leanSource, frozen.theoremName, assumed, name);
    const check = await runner.check(composeLeanFile(available, source), { allowTrustViolations: ['sorry'], declarationName: name });
    if (check.status !== 'ok' || !check.certificate) {
      return { ...result, diagnostics: ['The conditional theorem did not elaborate', ...check.diagnostics.map((d) => d.message)] };
    }
    target = { leanSource: source, theoremName: name, normalizedGoalTerm: check.certificate.normalizedGoalTerm };
  }
  result.obligation = target.leanSource;
  options.onProgress?.('Composing the theorem from the proved steps', { conditionalOn: assumed });

  for (const tactic of compositionTactics(steps.map((s) => s.leanName))) {
    const candidate = fillObligation(target.leanSource, tactic, target.theoremName);
    const check = await runner.check(composeLeanFile(available, candidate), { declarationName: target.theoremName });
    if (check.status === 'ok' && check.certificate?.normalizedGoalTerm === target.normalizedGoalTerm) {
      return { ...result, status: 'proved', closedBy: tactic, leanSource: assemble(citationPrelude, provedSources, candidate) };
    }
  }

  let agentResult: AgentProverResult | null;
  try {
    agentResult = await runAgent(
      'composition', target, available,
      {
        kind: 'composition', steps,
        citations: citations.filter((c) => c.status === 'assumed' || c.status === 'discharged').map(citationFact),
        // Each step has to be applied, and its conclusion fitted to the next
        // one's hypotheses, so what is short depends on how many there are.
        maxProofLines: Math.max(DEFAULT_COMPOSITION_MAX_LINES, 4 * steps.length),
      },
      options.agent.compositionBudget ?? DEFAULT_COMPOSITION_BUDGET,
      context.statementText,
    );
  } catch (err) {
    rethrowIfNotAboutTheProof(err);
    return { ...result, diagnostics: [`Agent error: ${String(err)}`] };
  }
  if (agentResult?.outcome === 'verified' && agentResult.acceptedLeanSource) {
    return { ...result, status: 'proved', closedBy: 'agent', leanSource: assemble(citationPrelude, provedSources, agentResult.acceptedLeanSource) };
  }
  return {
    ...result,
    diagnostics: agentResult ? [`Composition agent stopped (${agentResult.stopReason})`] : ['No composition tactic closed the goal'],
    report: agentResult?.report ?? null,
  };
}

/**
 * One self-contained source for the final recheck: citation prelude, step
 * proofs, composition. The claim's own dependencies are left out — the caller
 * composes them in, as it does for any accepted proof.
 */
function assemble(citationPrelude: string, provedSources: string[], composition: string): string {
  return [citationPrelude, ...provedSources, composition].filter(Boolean).join('\n\n');
}
