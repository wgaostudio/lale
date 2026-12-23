import type { ParsedDocument } from '@lale/document-parser';
import type {
  VerificationMode,
  DesktopProject,
  ExtensionClaimStatus,
  HealthResponse,
  InformalAuditVerdict,
  OverleafDocumentSnapshot,
  OverleafProjectContext,
  ProofArgument,
  TermMeaning,
  ProverOptions,
  ProviderConfigSummary,
  ProvisionEvent,
  ProvisionStateResponse,
  RunEvent,
  RunPhase,
  VerificationOutcome,
} from '@lale/protocol';

/**
 * What the panel shows for one model role. An alias rather than a second
 * declaration: the wire shape is the protocol's, and a local copy of it only
 * typechecks against the desktop until one of the two gains a field.
 */
export type ProviderConfigInfo = ProviderConfigSummary;

export type DesktopConnectionStatus = 'unknown' | 'connected' | 'offline';
export type DesktopAuthStatus = 'unknown' | 'authorized' | 'unauthorized';
export type ProjectLinkStatus = 'unknown' | 'linked' | 'notLinked';

export interface ClaimRuntimeState {
  claimId: string;
  status: ExtensionClaimStatus;
  runId: string | null;
  /** The latest Check proof steps run with saved steps, which a new check can continue from. */
  argumentRunId: string | null;
  phase: RunPhase | null;
  lastMessage: string | null;
  outcome: VerificationOutcome | null;
  updatedAt: string | null;
}

export type InformalAuditStatus = 'pending' | 'noObviousIssue' | 'warning' | 'paused' | 'failed';

export interface InformalAuditState {
  runId: string;
  claimId: string;
  status: InformalAuditStatus;
  verdict: InformalAuditVerdict | null;
  confidence: 'low' | 'medium' | 'high' | null;
  findings: string[];
  paused: boolean;
  overridden: boolean;
  overrideReason: string | null;
  overriddenAt: string | null;
  message: string | null;
}

export interface ClaimArgument {
  runId: string;
  argument: ProofArgument;
}

/** Where a claim's terms got their meaning, as of the run that stated it in Lean. */
export interface ClaimTerms {
  runId: string;
  terms: TermMeaning[];
}

export interface ExtensionState {
  desktopStatus: DesktopConnectionStatus;
  desktopAuthStatus: DesktopAuthStatus;
  hasBearerToken: boolean;
  desktopHealth: HealthResponse | null;
  projectContext: OverleafProjectContext | null;
  projectStatus: ProjectLinkStatus;
  desktopProject: DesktopProject | null;
  snapshot: OverleafDocumentSnapshot | null;
  parsedDocument: ParsedDocument | null;
  claimStates: ClaimRuntimeState[];
  latestRunEvents: RunEvent[];
  informalAudit: InformalAuditState | null;
  formalizerConfig: ProviderConfigInfo | null;
  /** Proof generation — the deepest reasoning and the largest share of spend. */
  proposerConfig: ProviderConfigInfo | null;
  auxiliaryConfig: ProviderConfigInfo | null;
  // One OpenRouter key backs all three model roles.
  hasOpenRouterKey: boolean;
  provision: ProvisionStateResponse | null;
  // Most recent provisioning log lines for live progress. Capped to keep
  // chrome.storage payloads small.
  provisionEvents: ProvisionEvent[];
  /** Model and budget for Check proof steps; kept across sessions. */
  proverPreferences: ProverOptions;
  /** Step-by-step results by claim, filled in as a check runs and when a claim is opened. */
  arguments: Record<string, ClaimArgument>;
  /** By claim, read along with `arguments`. */
  terms: Record<string, ClaimTerms>;
  /** A check that could not be started, and why. */
  startError: { claimId: string; message: string } | null;
  /** A run asked to stop, which ends once its request in progress returns. */
  stoppingRunId: string | null;
  error: string | null;
  updatedAt: string;
}

export type ContentToBackgroundMessage =
  | { type: 'content.projectDetected'; project: OverleafProjectContext }
  | {
      type: 'content.snapshotCaptured';
      snapshot: OverleafDocumentSnapshot;
      parsedDocument: ParsedDocument;
    }
  | { type: 'content.captureFailed'; reason: string };

export type SidepanelToBackgroundMessage =
  | { type: 'sidepanel.getState' }
  | { type: 'sidepanel.refreshDesktop' }
  | { type: 'sidepanel.loadArgument'; claimId: string }
  | { type: 'sidepanel.stopRun'; runId: string }
  | { type: 'sidepanel.verifyClaim'; claimId: string; mode: VerificationMode; resumeFromRunId?: string }
  /** `passage`: a sentence to select instead of the claim itself: one of its proof, or with `anywhere`, of the paper. */
  | { type: 'sidepanel.jumpToSource'; claimId: string; passage?: string; anywhere?: boolean }
  | { type: 'sidepanel.acknowledgeInformalAudit'; runId: string; reason: string }
  | { type: 'sidepanel.requestPairing' }
  | { type: 'sidepanel.setBearerToken'; token: string }
  | { type: 'sidepanel.clearBearerToken' }
  | { type: 'sidepanel.startProvision'; force?: boolean }
  | { type: 'sidepanel.setOpenRouterKey'; key: string }
  | { type: 'sidepanel.clearOpenRouterKey' }
  | { type: 'sidepanel.setProverPreferences'; preferences: ProverOptions };

export type BackgroundToContentMessage = { type: 'content.jumpToSource'; startOffset: number; endOffset?: number };

export type BackgroundBroadcastMessage = { type: 'state.updated'; state: ExtensionState };
