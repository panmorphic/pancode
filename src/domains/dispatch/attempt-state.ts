// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { RunToolBudgetEnvelope } from "../../core/run-budget-envelope.js";
import type { detectRunIdentity } from "../../core/run-identity.js";
import type { RunAgent } from "../../core/telemetry/run-schemas.js";
import type { BodyOf } from "../../lib/worker-wire/agentives.js";
import type { WorkerHookResultFrame } from "../../lib/worker-wire/protocol.js";
import type { DirectiveRecorder } from "../agentives/index.js";
import type { AgentRecipe } from "../agents/recipe.js";
import type { AgentAudience } from "../agents/spec.js";
import type { FlowRestrictionSet } from "../safety/information-flow.js";
import type { WorkerPermit } from "../safety/worker-permit.js";
import type { TelemetrySessionLease } from "../telemetry/session-journals.js";
import type { acquireAttemptLaunch, admitAttemptRoute, openAttemptAdmission } from "./attempt-admit.js";
import type { createAttemptFold, createAttemptMeters, createAttemptSteering } from "./attempt-fold.js";
import type { gradeAttemptResult } from "./attempt-grade.js";
import type { landAttemptWorktree } from "./attempt-land.js";
import type { AttemptLedgerSeat } from "./attempt-ledger.js";
import type { prepareAttemptWorker } from "./attempt-prepare.js";
import type { createAttemptReceiptDraft } from "./attempt-receipt.js";
import type { openAttemptRun } from "./attempt-run.js";
import type { spawnAttemptWorker } from "./attempt-spawn.js";
import type { verifyAttemptOnHost } from "./attempt-verify.js";
import type { AdmissionOrderTicket } from "./bundle-capacity.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { ActiveRun, DispatchLifecycleStage, ProbeClaim } from "./bundle-types.js";
import type { CheckoutSnapshot } from "./checkout-changes.js";
import type {
	DispatchAdmissionObserver,
	DispatchPrefixGroup,
	DispatchPreparationOptions,
	DispatchRequest,
} from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import type { createWorkerOutputCapture } from "./event-pump.js";
import type { ExecutionRole } from "./execution-role.js";
import type { FailureClass } from "./failure-classification.js";
import type { FleetChangeImport, FleetChangeReturn } from "./fleet-change-return.js";
import type { GradeVerdict } from "./grading.js";
import type { HeartbeatStamp } from "./heartbeat.js";
import type { BatchVerificationGate } from "./host-verification.js";
import type { Obligation } from "./obligation.js";
import type { ResolvedTerminalReason, RunTerminationEvidence } from "./outcome.js";
import type { runLedgerProjection } from "./path-scope.js";
import type { RouteResolutionSummary } from "./route-decision.js";
import type { settleRunResult } from "./run-settlement.js";
import type { RunTelemetryJournal } from "./run-telemetry.js";
import type { InFlightCall } from "./tool-stats.js";
import type {
	RunEnvelope,
	RunHostIdentity,
	RunKind,
	RunLineage,
	RunOutcome,
	RunOutcomeCode,
	RunResult,
	RunResultContractFact,
	RunResultDraft,
	RunResultOutput,
	RunSteeringProvenance,
} from "./types.js";
import type { createWorkerFactFold } from "./worker-event-fold.js";
import type { PrelaunchedWorker, SpawnedWorker, SpawnedWorkerResult, WorkerSpec } from "./worker-spawn.js";
import type { CheckoutRootLookup } from "./worktree/task-worktree.js";
import type { TaskWorktreeOverlay } from "./worktree/task-worktree-overlay.js";
import type { TaskWorktreePreview } from "./worktree/task-worktree-preview.js";

/**
 * One dispatch attempt, built phase by phase in admitDispatchAttempt
 * (bundle-attempt.ts). The interface holds the attempt's mutable state: the
 * fields closures from several phases read and write. Each phase returns the
 * values it settles, and the stage types below add them to the record, so a
 * phase only ever reads fields an earlier phase set.
 */
export interface NativeAttemptState {
	req: DispatchRequest;
	probeClaims: ProbeClaim[];
	observer: DispatchAdmissionObserver | undefined;
	preparation: DispatchPreparationOptions | undefined;
	settlement: BatchVerificationGate | undefined;
	/** The admission's checkout reader, shared with the request stage that opened it. */
	checkoutRoot: CheckoutRootLookup;
	/** FIFO admission ticket reserved synchronously when `dispatchRequest` started (265c). */
	admissionTicket: AdmissionOrderTicket | undefined;
	routeResolution: RouteResolutionSummary;
	remoteReturn: FleetChangeReturn | undefined;
	remoteImport: FleetChangeImport | undefined;
	specAutonomySettings: EffectiveSettings | undefined;
	escalationDeniedBy: "operator" | "main agent" | "safety judge" | undefined;
	spec: WorkerSpec;
	buildSpec: () => WorkerSpec;
	/** This attempt's seat on its collective, when its request carries one and the ledger could be opened. */
	ledgerSeat: AttemptLedgerSeat | null;
	unsubscribeAgentLedger: (() => void) | null;
	/** Set by the ledger binding for a seated member: its steers go on record as directives (R2). */
	directives?: DirectiveRecorder;
	answerHook: ((frame: WorkerHookResultFrame) => boolean) | undefined;
	/** Resolved host identity, initialized from placement and enriched once the worker announces. */
	host: RunHostIdentity;
	checkoutBaseline: CheckoutSnapshot | null;
	worker: SpawnedWorker;
	/** The worker process launched ahead of its spec, for a local run; taken at the spawn or killed. */
	prelaunched?: PrelaunchedWorker;
	heldFollower: boolean;
	onFollowerStarted: ((started: SpawnedWorker) => void) | null;
	followerWorker: SpawnedWorker | null;
	subscribeHeldBoard: (() => void) | null;
	peerOverlay: TaskWorktreeOverlay | null;
	runJournal: RunTelemetryJournal | undefined;
	parentJournal: TelemetrySessionLease | undefined;
	resolvedTerminal: ResolvedTerminalReason | undefined;
	prefixLeader: DispatchPrefixGroup | undefined;
	sendToWorker: ((value: unknown) => boolean) | undefined;
	callsAtAbort: InFlightCall[] | null;
	toolTelemetryIngestionErrors: number;
	startsCarryIds: boolean;
	runIdForPermissionAudit: string | null;
	finishContractAssistantText: string;
	finishContractAssistantTurnId: string | null;
	failureMessage: string | undefined;
	permissionDenialDetail: string | null;
	refusalLimit: "reached" | "reported" | null;
	providerErrorMessage: string | null;
	providerWait?: { delayMs: number; remainingMs: number };
	externalTelemetry: RunResultDraft["externalTelemetry"];
	outcomeCode: RunOutcomeCode | null;
	reportedRepairRounds: number | undefined;
	trustedFlow: FlowRestrictionSet | null;
	reportedUntrustedOutcome: boolean;
	workerPolicyPermissionCounter: number;
	workerFacts: ReturnType<typeof createWorkerFactFold>;
	envelope: RunEnvelope;
	runningRowPersisted: Promise<void>;
	lineage: RunLineage;
	identity: ReturnType<typeof detectRunIdentity>;
	resolveFinal: (receipt: RunResult) => void;
	rejectFinal: (error: unknown) => void;
	connectionOutcomeRecorded?: boolean;
	terminalEventEmitted?: boolean;
	assignmentCompleted?: boolean;
}

/** Shared lifecycle facts both native workers and ACP peers resolve during admission. */
type DriverLifecycle = Pick<
	DispatchLifecycleStage,
	| "admission"
	| "pathScope"
	| "cwd"
	| "readOnly"
	| "requestOrigin"
	| "compiledPromptHash"
	| "staticCompositionHash"
	| "sessionShellHash"
	| "dynamicHash"
	| "promptSignature"
	| "pipeline"
	| "briefing"
	| "personaOverride"
	| "decisionRefs"
	| "projectContext"
	| "rulesApplied"
	| "operatorProfileApplied"
	| "runtimeLimitations"
> & { toolSignature: string | null };

export interface DriverAdmission {
	req: DispatchRequest;
	routeResolution: RouteResolutionSummary;
	lifecycle: DriverLifecycle;
	connectionId: string;
	wireModelId: string;
	runtimeId: string;
	runtimeKind: RunKind;
	agentAudience?: AgentAudience;
	routeFrom?: string;
	routeSkipped: ReadonlyArray<{ target: string; reason: string }>;
	routeWarning?: string;
	budgetEnvelope: RunToolBudgetEnvelope;
	answerBudgetBytes: number;
	withheldPaths?: Parameters<typeof runLedgerProjection>[2];
	recipe: AgentRecipe | null;
	permit?: WorkerPermit;
	host: RunHostIdentity;
	launchHost: RunHostIdentity | null;
	launchEndpoint: Parameters<DispatchRuntime["capacity"]["acquireDispatchLaunch"]>[4];
	admissionEstimateUsd: number;
	fleetBoardExtras?: Record<string, unknown>;
	budgetExempt: boolean;
	stallTimeoutMs: number | null;
	beforeQueueGrant?: () => Promise<void>;
}

export interface DriverSpawned {
	pid: number | null;
	processCommand?: string;
	done: Promise<unknown>;
	abort(): void;
	kill(): void;
	killOnSetupFailure(): void;
	heartbeatAt: HeartbeatStamp;
	canSteer: boolean;
	peerQuestionOpen?: () => boolean;
	heldFollower: boolean;
	detached?: boolean;
	isDetached?: () => boolean;
	shellConfined?: true;
	activeHost: RunHostIdentity | null;
	seatRole: ExecutionRole;
	seatCapabilities: BodyOf<"member.join">["capabilities"];
	seatWorktree?: boolean;
	ledgerAgent(runId: string): RunAgent | undefined;
	extraLedgerFields?: Partial<RunEnvelope>;
	onRunOpened?(runId: string, seat: AttemptLedgerSeat | null): void;
	resolvePermission?: ActiveRun["resolvePermission"];
	holdPermission?: ActiveRun["holdPermission"];
	outputCaptureOptions: Parameters<typeof createWorkerOutputCapture>[0];
}

export interface DriverStream {
	events: AsyncIterable<unknown>;
	prelude?: ReadonlyArray<unknown>;
	fold(raw: unknown): void;
	observeFinishFact?(event: Record<string, unknown>): unknown;
	/** When omitted, shared fold records `pancode_tool_finish` stats/decisions and policy permission audits. */
	handlesToolAndPermissionFold?: true;
	progress?(event: unknown): unknown | null;
}

export interface DriverExited {
	rawResult: unknown;
	drained: boolean;
	endedAt: string;
	steering: ReadonlyArray<RunSteeringProvenance>;
	capturedOutput: RunResultOutput | undefined;
}

export interface DriverReceiptPayload {
	rawExitCode: number | null;
	outcomeDetail: string | null;
	failureMessage: string | undefined;
	finalToolStats: RunResultDraft["toolStats"];
	toolActivity: NonNullable<RunResultDraft["toolActivity"]>;
	verification: NonNullable<RunResultDraft["verification"]>;
	quality: NonNullable<RunResultDraft["quality"]>;
	safetyDecisions?: NonNullable<RunResultDraft["safety"]>["decisions"];
	safetyPermit: NonNullable<NonNullable<RunResultDraft["safety"]>["permit"]>;
	toolTelemetry: NonNullable<NonNullable<RunResultDraft["safety"]>["toolTelemetry"]>;
	safetyExtras?: Partial<NonNullable<RunResultDraft["safety"]>>;
	extras?: Partial<RunResultDraft>;
}

export interface DriverSettlement {
	evidence: RunTerminationEvidence;
	classifiedResult: SpawnedWorkerResult;
	finalOutcome: RunOutcome;
	finalDetail: string | null;
	obligation: Obligation;
	gradedRules: GradeVerdict["rules"];
	assurance?: NonNullable<RunResultDraft["verdict"]>["assurance"];
	worktreeReceipt: RunResultDraft["worktree"];
	accounted: TaskWorktreePreview | undefined;
	claimReleased?: boolean;
	discardIdleWorktree?: boolean;
	persistLedgerSync?: boolean;
	receipt: (failureClass: FailureClass) => DriverReceiptPayload;
	journalMeta(terminal: ResolvedTerminalReason): Parameters<typeof settleRunResult>[5];
	seatTainted(receipt: RunResult): boolean;
	afterSeal?(receipt: RunResult, worktreeReceipt: RunResultDraft["worktree"]): Promise<void>;
	afterConnectionOutcome?(receipt: RunResult, failureClass: FailureClass): void;
	afterJournalClosed?(receipt: RunResult): Promise<void>;
	afterAssignmentCompleted?(continues: boolean, worktreeReceipt: RunResultDraft["worktree"]): void;
	cleanup?(): void;
}

/** The single five-call driver interface implemented by native workers and ACP peers. */
export interface AttemptDriver<TState = unknown> {
	admit(attempt: OpenedAttempt): Promise<{ admission: DriverAdmission; state: TState }>;
	spawn(attempt: LaunchedAttempt, state: TState): Promise<DriverSpawned>;
	stream(attempt: DriverSpawnedAttempt, state: TState): DriverStream;
	steer(attempt: DriverSpawnedAttempt, state: TState, text: string, sequence: number): boolean;
	settle(attempt: DriverRunningAttempt, state: TState, exited: DriverExited): Promise<DriverSettlement>;
}

export type OpenedAttempt = NativeAttemptState & ReturnType<typeof openAttemptAdmission>;
export type LaunchedAttempt = OpenedAttempt & Awaited<ReturnType<typeof acquireAttemptLaunch>>;
export type DriverSpawnedAttempt = LaunchedAttempt & { spawned: DriverSpawned } & ReturnType<
		typeof createAttemptMeters
	> &
	ReturnType<typeof createAttemptSteering>;
export type DriverFoldingAttempt = DriverSpawnedAttempt & { stream: DriverStream } & ReturnType<
		typeof createAttemptFold
	>;
export type DriverRunningAttempt = DriverFoldingAttempt & Awaited<ReturnType<typeof openAttemptRun>>;

export type AdmittedAttempt = LaunchedAttempt & Awaited<ReturnType<typeof admitAttemptRoute>>;
export type PreparedAttempt = AdmittedAttempt & Awaited<ReturnType<typeof prepareAttemptWorker>>;
export type SpawnedAttempt = PreparedAttempt &
	Awaited<ReturnType<typeof spawnAttemptWorker>> &
	ReturnType<typeof createAttemptMeters> &
	ReturnType<typeof createAttemptSteering>;
export type RunningAttempt = SpawnedAttempt & { stream: DriverStream } & ReturnType<typeof createAttemptFold> &
	Awaited<ReturnType<typeof openAttemptRun>>;
export type FinalizingAttempt = RunningAttempt & ReturnType<typeof createAttemptReceiptDraft>;

/** The settlement of a native attempt after its worker exits: grade, host verification, landing, seal. */
export interface AttemptSettlementState {
	graded: GradeVerdict;
	finalOutcome: RunOutcome;
	finalDetail: string | null;
	sealedResultContractFact: RunResultContractFact | null;
	hypothesisBindings: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
	worktreeReceipt: RunResultDraft["worktree"];
	worktreeDiscarded: boolean;
	accounted: TaskWorktreePreview | undefined;
	claimReleased: boolean;
	landingFailure: { code: RunOutcomeCode | null; detail: string } | null;
	operatorMerged: boolean;
}

export type GradedSettlement = AttemptSettlementState & Awaited<ReturnType<typeof gradeAttemptResult>>;
export type VerifiedSettlement = GradedSettlement & Awaited<ReturnType<typeof verifyAttemptOnHost>>;
export type LandedSettlement = VerifiedSettlement & Awaited<ReturnType<typeof landAttemptWorktree>>;
