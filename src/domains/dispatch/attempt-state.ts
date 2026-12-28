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
import type { ActiveRun, ProbeClaim } from "./bundle-types.js";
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
import type { FleetChangeImport, FleetChangeReturn } from "./fleet-change-return.js";
import type { GradeVerdict } from "./grading.js";
import type { HeartbeatStamp } from "./heartbeat.js";
import type { BatchVerificationGate } from "./host-verification.js";
import type { ResolvedTerminalReason } from "./outcome.js";
import type { DispatchPathScope, runLedgerProjection } from "./path-scope.js";
import type { RouteResolutionSummary } from "./route-decision.js";
import type { RunTelemetryJournal } from "./run-telemetry.js";
import type { InFlightCall } from "./tool-stats.js";
import type {
	DispatchRequestOrigin,
	RunBriefingProvenance,
	RunEnvelope,
	RunHostIdentity,
	RunKind,
	RunLineage,
	RunOutcome,
	RunOutcomeCode,
	RunPersonaOverride,
	RunPipelineProvenance,
	RunProjectContextProvenance,
	RunResult,
	RunResultContractFact,
	RunResultDraft,
} from "./types.js";
import type { createWorkerFactFold } from "./worker-event-fold.js";
import type { PrelaunchedWorker, SpawnedWorker, WorkerSpec } from "./worker-spawn.js";
import type { CheckoutRootLookup } from "./worktree/task-worktree.js";
import type { TaskWorktreeOverlay } from "./worktree/task-worktree-overlay.js";
import type { TaskWorktreePreview } from "./worktree/task-worktree-preview.js";

/**
 * One native dispatch attempt, built phase by phase in admitDispatchAttempt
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

/** Admission facts returned by an attempt driver before the shared pipeline acquires capacity and opens telemetry. */
export interface DriverAdmission {
	req: DispatchRequest;
	routeResolution: RouteResolutionSummary;
	connectionId: string;
	wireModelId: string;
	runtimeId: string;
	runtimeKind: RunKind;
	requestOrigin: DispatchRequestOrigin;
	agentAudience?: AgentAudience;
	routeFrom?: string;
	routeSkipped: ReadonlyArray<{ target: string; reason: string }>;
	routeWarning?: string;
	resolutionWarnings?: ReadonlyArray<string>;
	cwd: string;
	readOnly: boolean;
	budgetEnvelope: RunToolBudgetEnvelope;
	answerBudgetBytes: number;
	pathScope: DispatchPathScope;
	withheldPaths?: Parameters<typeof runLedgerProjection>[2];
	hashes: {
		compiledPromptHash: string | null;
		staticCompositionHash: string | null;
		sessionShellHash: string | null;
		dynamicHash: string | null;
		promptSignature: string | null;
		toolSignature: string | null;
	};
	provenance: {
		pipeline: RunPipelineProvenance | null;
		briefing: RunBriefingProvenance | null;
		personaOverride: RunPersonaOverride | null;
		decisionRefs: ReadonlyArray<string> | null;
		projectContext: RunProjectContextProvenance;
		rulesApplied: string[];
		operatorProfileApplied: boolean;
	};
	recipe: AgentRecipe | null;
	permit?: WorkerPermit;
	host: RunHostIdentity;
	launchHost: RunHostIdentity | null;
	launchEndpoint: Parameters<DispatchRuntime["capacity"]["acquireDispatchLaunch"]>[4];
	queuedIdentity: Parameters<DispatchRuntime["capacity"]["acquireDispatchLaunch"]>[1];
	fleetBoardExtras?: Record<string, unknown>;
	budgetExempt: boolean;
	stallTimeoutMs: number | null;
	beforeQueueGrant?: () => Promise<void>;
}

/** Live handle returned by `driver.spawn` for the shared run-opening and settlement pipeline. */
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

/** Event stream and driver-specific fold/progress hooks returned by `driver.stream`. */
export interface DriverStream {
	events: AsyncIterable<unknown>;
	prelude?: ReadonlyArray<unknown>;
	fold(raw: unknown): void;
	/** Transform an event before `run.progressed`, or return `null` to omit it. */
	progress?(event: unknown): unknown | null;
}

export type OpenedAttempt = NativeAttemptState & ReturnType<typeof openAttemptAdmission>;

export type LaunchedAttempt = OpenedAttempt & Awaited<ReturnType<typeof acquireAttemptLaunch>>;

export type DriverSpawnedAttempt = LaunchedAttempt & {
	spawned: DriverSpawned;
} & ReturnType<typeof createAttemptMeters> &
	ReturnType<typeof createAttemptSteering>;

export type DriverFoldingAttempt = DriverSpawnedAttempt & {
	stream: DriverStream;
} & ReturnType<typeof createAttemptFold>;

export type DriverRunningAttempt = DriverFoldingAttempt & Awaited<ReturnType<typeof openAttemptRun>>;

export type AdmittedAttempt = LaunchedAttempt & Awaited<ReturnType<typeof admitAttemptRoute>>;

export type PreparedAttempt = AdmittedAttempt & Awaited<ReturnType<typeof prepareAttemptWorker>>;

export type SpawnedAttempt = PreparedAttempt &
	Awaited<ReturnType<typeof spawnAttemptWorker>> &
	ReturnType<typeof createAttemptMeters> &
	ReturnType<typeof createAttemptSteering>;

export type FoldingAttempt = SpawnedAttempt & {
	stream: DriverStream;
} & ReturnType<typeof createAttemptFold>;

export type RunningAttempt = FoldingAttempt & Awaited<ReturnType<typeof openAttemptRun>>;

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
