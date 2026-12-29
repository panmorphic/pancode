// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One session's mail host: it listens on the session's mailbox, admits what arrives by the session's ownership
 * graph, records its half of every envelope in the session's own agent ledger, keeps the tasks it holds (start gate,
 * deadline, receipts), bridges owner-fenced local control requests for cross-host discovery/opening/watching, and
 * offers the model's comms operations. The delivery seam in session-control hands what it admits to the model;
 * nothing here starts a turn or touches a terminal.
 *
 * Task control admission is strictly one hop (`mail-reach.ts`), from this session's own ledger: its direct creator
 * (boss) and the children it created. Live sessions in the same trusted canonical workspace may exchange messages and
 * replies as workspace peers, while `assign`, task receipts, `close`, and foreground command interrupt stay strictly
 * one hop. Heartbeat `createdBy` is read-only metadata for listing the full tree, surfacing orphans and naming the
 * owner in refusal reasons; it never grants authority. Only host-side operator rail messages (`operatorSend`) cross
 * workspace and hop boundaries (local only — never over cross-host relays).
 */
import { randomUUID } from "node:crypto";
import type { RouteEntryValue } from "../../core/route-layers.js";
import type { TeamRouteTable, TeamRouting } from "../../core/session-routing.js";
import { runInOwnTurn } from "../../core/timers.js";
import { COMPLETION_FACT_NOTES, factsRaiseDoubt, type TurnEnd } from "../../core/turn-end.js";
import { UNTRUSTED_CONTENT_BANNER } from "../../core/untrusted-content.js";
import { sanitizeCallTargetText, sanitizeMultilineDisplayText } from "../../lib/call-target/call-target.js";
import {
	type LiveSessionView,
	listLiveSessions,
	liveSessionView,
	ownerOnThisHost,
	setSessionLiveCreator,
} from "../../lib/heartbeat/heartbeat.js";
import { takeControlRequests, writeControlReply } from "../../lib/mailbox/control.js";
import {
	addressedSession,
	type Envelope,
	type EnvelopeDraft,
	isSessionAddress,
	type LaunchRecord,
	type MailReceipt,
	parseEnvelope,
	type SessionAddress,
	sessionAddress,
	TASK_RECEIPT_STATES,
	TASK_TERMINAL_STATES,
	type TaskReceiptState,
	type WithdrawOutcome,
} from "../../lib/mailbox/envelope.js";
import {
	endpointsMatch,
	type HostPin,
	normalizeRelayEndpoint,
	registeredEndpoint,
	sameHostPin,
} from "../../lib/mailbox/registered.js";
import {
	type ClaimedMail,
	forgetLaunch,
	launchedSession,
	launchUnpublished,
	mailboxRoot,
	mailRoute,
	newLaunchToken,
	type OpenMailbox,
	openMailbox,
	publishLaunchClaim,
	RETURN_ROUTE_HOST_ID,
	readReceipt,
	returnRouteHash,
	routedLaunches,
	stageLaunch,
	sweepMailboxes,
	takeLaunch,
} from "../../lib/mailbox/store.js";
import { parseActiveToolSnapshot } from "../../lib/mailbox/watch.js";
import { normalizeLedgerId } from "./contests.js";
import {
	createMailOps,
	type MailOpsPost,
	type MailOpsResult,
	reachOp,
	resolveProvenanceTarget,
} from "./mail-host-ops.js";
import {
	applyMailLine,
	assignedTaskIdInUse,
	foldMail,
	type HeldTask,
	type MailRecord,
	type MailState,
	type PendingLaunch,
	type ReadableMail,
	taskKey,
} from "./mail-lines.js";
import type {
	ActiveToolSnapshot,
	AgentCommsOps,
	LaunchFirst,
	MailSendResult,
	MailTaskState,
	RemoteListResult,
	RemoteWatchResult,
	SessionLaunch,
} from "./mail-ops.js";
import { type CreationTree, invertKin, kinOf, type ReachOp, reachRefusal } from "./mail-reach.js";
import { createReceiptWatcher, renderLateRefusalNotice } from "./mail-receipt-watcher.js";
import {
	closeMailRelays,
	openRemotePair,
	type RelayEndpoint,
	registerLeadRelayHooks,
	resumeMailRelays,
	stageHostLaunch,
} from "./mail-relay.js";
import {
	createRoutedCreationTree,
	hasLocalLiveSession,
	PEER_LEASE_MS,
	resolveSessionCwd,
	serveControlRequest,
	type VerifiedPeerLease,
} from "./mail-remote.js";
import { type ActiveToolSidecarWriter, createActiveToolSidecarWriter } from "./mail-tool-activity.js";
import { readAgentLedgerFiles } from "./store.js";
import { crossHostWorkspaceKeyOf, workspaceKeyOf } from "./workspace.js";
import { heldLedger, hostLedger, releaseHostLedger } from "./writer-registry.js";

/** Poll interval while watching a pending envelope's receipt in the background. */
const LATE_RECEIPT_POLL_MS = 2000;
/** setTimeout's ceiling; a later deadline is re-armed when this fires. */
const TIMER_MAX_MS = 2_147_000_000;
/** Receipt states recorded and shown but never handed to the model: they start no turn (maintainer, 2026-12-10). */
const SILENT_RECEIPTS: ReadonlySet<string> = new Set<TaskReceiptState>(["claimed"]);
/** How much of a message's text names it in the waiting-mail notice. */
const LABEL_SUBJECT_CHARS = 60;
const LAUNCH_TOKEN = /^[0-9a-f]{32}$/u;

/** One admitted envelope for the model, rendered under the untrusted-content banner with its sender's address. */
export interface MailDelivery {
	/** The envelope id, or a host notice's own id. */
	id: string;
	text: string;
	/** Who sent it, in words for the transcript. */
	origin: string;
	urgent: boolean;
	/**
	 * Host-derived authority to stop a foreground `bash` or `run_script` command: set only for explicit
	 * `urgent: true` messages/replies from this session's ledger-recorded direct creator or the operator rail.
	 */
	interruptCommand?: true;
	/** The held task this delivery starts, `assigner\ntaskId`. */
	task?: string;
	/** What the mail is about, for the session title: a task's title or a message's text. A receipt or notice has none. */
	subject?: string;
	/** Its kind, sender and task id or subject in a few words, for the waiting-mail notice. A host notice has none. */
	label?: string;
	/** Plain transcript block, without the model's envelope or instructions. */
	display?: { text: string };
}

export interface MailHost extends AgentCommsOps {
	readonly sessionId: string;
	/** This session's direct creator (boss), as its own ledger records it; null when the operator started it. */
	creator(): SessionAddress | null;
	/** Operator-initiated message from the rail; crosses hops locally, never over cross-host relays. */
	operatorSend(input: { to: string; text: string; urgent?: boolean }): Promise<MailSendResult>;
	/** Whether a held task can still be started (not settled, not timed out). */
	taskOpen(task: string): boolean;
	/** The seam handed this task to the model. */
	claimed(task: string): void;
	/** Record a launch this session staged, so the child that claims it is recognised as created here. */
	noteLaunch(line: Extract<MailRecord, { kind: "launch" | "launch.cancel" }>): Promise<void>;
	/** Only the settled turn that carried the task can authorize a successful receipt. */
	settled(task: string, end: TurnEnd | null, failure: string | null): void;
	/** The mail waiting for this session's turn boundary, taken from the seam: each is handed over once, here. */
	inbox(): MailDelivery[];
	/** The session that claimed a launch this session staged, once recorded here; null after `timeoutMs`. */
	childOf(token: string, timeoutMs: number, signal?: AbortSignal): Promise<SessionAddress | null>;
	/** Return the latest in-memory active-tool snapshot published via `setActiveTool`, or null. */
	activeTool(): ActiveToolSnapshot | null;
	/** Publish this session's reduced active-tool snapshot (or null when idle) to memory and the mailbox sidecar. */
	setActiveTool?(snapshot: ActiveToolSnapshot | null): void;
	/** Discover allowed direct-child or verified same-workspace peer sessions on one user-registered fleet host. */
	listRemote(hostId: string, signal?: AbortSignal): Promise<RemoteListResult>;
	/** Fetch or watch one verified direct child's tasks and active tool on a user-registered fleet host. */
	watchRemote(
		target: string,
		seconds: number,
		onSnapshot?: (result: RemoteWatchResult) => void,
		signal?: AbortSignal,
	): Promise<RemoteWatchResult>;
	/** Sorted user-registered `fleet.hosts` ids from the user's `settings.yaml`. */
	registeredHosts(): string[];
	/** The route table this session keeps for the sessions it started, if it ever set one. */
	teamRoutes(): TeamRouteTable | undefined;
	/** Change one key of that table (null clears it), here at once and in every direct child through mail. */
	setTeamRoute(key: string, value: RouteEntryValue | null): void;
	close(): Promise<void>;
}

interface MailHostOptions {
	sessionId: string;
	deliver(delivery: MailDelivery): void;
	interruptTask?(task: string, notice: string): Promise<string>;
	turnAuthoredCheckLine?(): string | null;
	holdTaskDone?(task: string): boolean;
	takeWaiting?(): MailDelivery[];
	/** The ids of the mail the conversation's record holds, which is the mail its model read. */
	readMail?(): ReadonlySet<string>;
	withdraw?(mailId: string): WithdrawOutcome;
	/** Put this session's team tables in force; a string says why the one its creator sent cannot be. */
	takeTeamRoutes?(team: TeamRouting): string | null;
	fresh?: boolean;
	wake?: { nudge?: boolean; watch?: boolean; pollMs?: number };
	cwd?: string;
	root?: { mailbox?: string; ledger?: string };
}

const hosts = new Map<string, MailHost>();
const openingHosts = new Map<string, Promise<MailHost>>();
const closingHosts = new Map<string, Promise<void>>();
const hostMailRoots = new WeakMap<MailHost, string>();
let swept = false;

/** The mail host this process runs for a session, if any. */
export function mailHost(sessionId: string): MailHost | undefined {
	return hosts.get(sessionId);
}

const shortId = (address: string): string => address.slice(0, "session:".length + 8);

const RENDER_KIND: Record<Envelope["kind"], string> = {
	message: "message",
	reply: "reply",
	"task.assign": "task",
	"task.status": "task receipt",
	withdraw: "withdrawal",
	routes: "route table",
};

/** JSON keeps a field's own newlines and markup inside its line, so mail text cannot close the block. */
const quoted = (text: string): string => JSON.stringify(text).replaceAll("</", "<\\/");

function brief(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length <= LABEL_SUBJECT_CHARS ? line : `${line.slice(0, LABEL_SUBJECT_CHARS - 3)}...`;
}

/** The mail ids in `text`, as {@link renderMail} writes them. */
export function mailIdsIn(text: string): string[] {
	return [...text.matchAll(/\[PanCode mail ([0-9a-f-]{36})\]/gu)].map(([, id = ""]) => id);
}

function renderMail(envelope: ReadableMail, name: string | undefined, me: SessionAddress): string {
	const from = `${envelope.from}${name === undefined ? "" : ` (${quoted(name)})`}`;
	const header =
		envelope.operator === true
			? `[PanCode mail ${envelope.id}] operator message via ${from}`
			: `[PanCode mail ${envelope.id}] ${RENDER_KIND[envelope.kind]} from ${from}`;
	const lines = [header, UNTRUSTED_CONTENT_BANNER, "<mail>"];
	const after: string[] = [];
	switch (envelope.kind) {
		case "message":
			lines.push(`text: ${quoted(envelope.body.text)}`);
			if (envelope.operator !== true) {
				after.push(
					`If it needs an answer: gateway(op="call", capability="agents", args={action:"reply", inReplyTo:"${envelope.id}", text:"..."}).`,
				);
			}
			break;
		case "reply":
			lines.push(`in reply to: ${envelope.inReplyTo ?? "?"}`, `text: ${quoted(envelope.body.text)}`);
			break;
		case "task.assign": {
			const task = envelope.body;
			lines.push(`task: ${task.taskId}`, `title: ${quoted(task.title)}`, `note: ${quoted(task.note)}`);
			if (task.acceptance !== undefined) lines.push(`acceptance: ${quoted(task.acceptance)}`);
			if (task.role !== undefined) lines.push(`role: ${task.role}`);
			if (task.dependsOn.length > 0) lines.push(`started after: ${task.dependsOn.join(", ")} (done)`);
			if (task.deadlineAt !== undefined) lines.push(`deadline: ${task.deadlineAt}`);
			if (task.timeoutMs !== undefined) lines.push(`timeout: ${Math.round(task.timeoutMs / 1000)} s from receipt`);
			after.push(
				`${envelope.from} assigned this task to ${me}. Do it only as far as it fits what your operator wants of this session.`,
			);
			if (task.role !== undefined) after.push(`Dispatch a ${task.role} worker for it and report from its result.`);
			after.push(
				`Report it: gateway(op="call", capability="agents", args={action:"status", taskId:"${task.taskId}", state:"done" or "blocked" or "failed", note:"..."}).`,
			);
			break;
		}
		case "task.status": {
			const status = envelope.body;
			if (status.assigner !== me) lines.push(`assigner: ${status.assigner}`);
			lines.push(`task: ${status.taskId}`, `state: ${status.state}`);
			if (status.note !== undefined) lines.push(`note: ${quoted(status.note)}`);
			break;
		}
	}
	lines.push("</mail>", ...after);
	return lines.join("\n");
}

/** Host-derived foreground command-stop authority: explicit urgent mail from ledger creator or operator rail only; never peers. */
function grantsCommandInterrupt(
	envelope: ReadableMail,
	creator: SessionAddress | null,
	relayedKind?: "launch" | "peer",
): boolean {
	if (relayedKind === "peer") return false;
	if ((envelope.kind !== "message" && envelope.kind !== "reply") || envelope.urgent !== true) return false;
	return envelope.from === creator || (envelope.kind === "message" && envelope.operator === true);
}

function deliveryOf(
	envelope: ReadableMail,
	name: string | undefined,
	me: SessionAddress,
	creator: SessionAddress | null,
	task?: string,
	relayedKind?: "launch" | "peer",
): MailDelivery {
	const who = `${shortId(envelope.from)}${name === undefined ? "" : ` (${name})`}`;
	const taskMail = envelope.kind === "task.assign" || envelope.kind === "task.status";
	const label = taskMail
		? `${RENDER_KIND[envelope.kind]} ${envelope.body.taskId} from ${who}`
		: `${envelope.operator === true ? "operator message via" : `${RENDER_KIND[envelope.kind]} from`} ${who}: ${quoted(brief(envelope.body.text))}`;
	const body = taskMail
		? [envelope.kind === "task.assign" ? envelope.body.title : envelope.body.state, envelope.body.note]
				.filter(Boolean)
				.join("\n")
		: envelope.body.text;
	const sender = sanitizeCallTargetText(name ?? "") || shortId(envelope.from).replace(/^session:/u, "");
	// Only the host writes flush-left headings, even if the message itself says "Mail from ...".
	const display = `Mail from ${sender}\n  ${sanitizeMultilineDisplayText(body).text.replaceAll("\n", "\n  ")}`;
	const interruptCommand = grantsCommandInterrupt(envelope, creator, relayedKind);
	return {
		id: envelope.id,
		text: renderMail(envelope, name, me),
		display: { text: display },
		origin: `mail from ${who}`,
		urgent:
			envelope.urgent === true ||
			envelope.kind === "reply" ||
			(envelope.kind === "task.status" && envelope.body.assigner === me),
		...(interruptCommand ? { interruptCommand: true as const } : {}),
		label,
		...(task === undefined ? {} : { task }),
		...(envelope.kind === "task.assign"
			? { subject: envelope.body.title }
			: envelope.kind === "task.status"
				? {}
				: { subject: envelope.body.text }),
	};
}

/**
 * A session's local view of the creation tree over its mail state and same-machine live heartbeats.
 */
function createMailTree(me: SessionAddress, sessionId: string, state: MailState, cwd?: string) {
	const allLive = (): LiveSessionView[] =>
		listLiveSessions().sessions.filter(
			(view) => !view.stale && ownerOnThisHost(view) !== "gone" && isSessionAddress(`session:${view.record.id}`),
		);
	const live = (): LiveSessionView[] => allLive().filter((view) => `session:${view.record.id}` !== me);

	const treeOf = (children?: ReadonlySet<SessionAddress>, views?: readonly LiveSessionView[]): CreationTree => {
		let cachedAll: readonly LiveSessionView[] | null = null;
		const resolveAll = (): readonly LiveSessionView[] => {
			cachedAll ??= allLive();
			return cachedAll;
		};
		let beats: Map<SessionAddress, SessionAddress> | null = null;
		const heartbeatCreator = (address: SessionAddress): SessionAddress | null => {
			beats ??= new Map(
				(views ?? resolveAll()).flatMap((view): Array<[SessionAddress, SessionAddress]> => {
					const by = view.record.createdBy;
					return by !== undefined && isSessionAddress(by) ? [[sessionAddress(view.record.id), by]] : [];
				}),
			);
			return beats.get(address) ?? null;
		};
		let peerCwds: Map<SessionAddress, string> | null = null;
		const peerCwdOf = (address: SessionAddress): string | undefined => {
			peerCwds ??= new Map((views ?? resolveAll()).map((view) => [sessionAddress(view.record.id), view.record.cwd]));
			return peerCwds.get(address);
		};
		let cachedMine: string | null | undefined;
		const myWorkspace = (): string | null => {
			if (cachedMine !== undefined) return cachedMine;
			const selfCwd = cwd ?? (views ?? resolveAll()).find((view) => view.record.id === sessionId)?.record.cwd;
			cachedMine = workspaceKeyOf(selfCwd);
			return cachedMine;
		};
		return {
			self: me,
			creator: state.creator,
			creatorOf(address) {
				if (address === me) return state.creator;
				if (state.children.has(address) || children?.has(address) === true) return me;
				const by = heartbeatCreator(address);
				return by === me ? null : by;
			},
			sameWorkspace(address) {
				if (address === me) return false;
				const mine = myWorkspace();
				if (mine === null) return false;
				const peer = workspaceKeyOf(peerCwdOf(address));
				return peer !== null && peer === mine;
			},
		};
	};

	const sendRefusal = (tree: CreationTree, to: SessionAddress, op: ReachOp): string | null =>
		reachRefusal(me, to, kinOf(tree, to), op, tree.creatorOf(to), state.creator);
	return { allLive, live, treeOf, sendRefusal };
}

/**
 * Stage a launch before starting a child PanCode locally (or through a custom staging callback).
 */
export async function prepareSessionLaunch(
	creatorSessionId: string,
	first?: LaunchFirst,
	stage?: (record: LaunchRecord, mailRoot: string) => Promise<void>,
	presetToken?: string,
): Promise<SessionLaunch> {
	const createdBy = sessionAddress(creatorSessionId);
	const host = hosts.get(creatorSessionId);
	if (host === undefined) throw new Error(`agent mail is not running for session ${creatorSessionId} in this process`);
	if (presetToken !== undefined && !LAUNCH_TOKEN.test(presetToken)) {
		throw new Error("launch token must be 32 lowercase hex characters");
	}
	const token = presetToken ?? newLaunchToken();
	const staged = first === undefined ? undefined : { ...first, id: randomUUID(), createdAt: new Date().toISOString() };
	const routes = host.teamRoutes();
	const record: LaunchRecord = {
		v: 1,
		token,
		createdBy,
		createdAt: new Date().toISOString(),
		...(staged === undefined ? {} : { first: staged }),
		...(routes === undefined ? {} : { routes }),
	};
	if (staged !== undefined && !parseEnvelope({ ...staged, v: 1, from: createdBy, to: createdBy }).ok) {
		throw new Error("the launch's first mail is not a valid envelope");
	}
	await host.noteLaunch({ kind: "launch", token, ...(staged === undefined ? {} : { first: staged }) });
	const root = hostMailRoots.get(host) ?? mailboxRoot();
	try {
		if (stage === undefined) stageLaunch(record, root);
		else await stage(record, root);
	} catch (error) {
		await host.noteLaunch({ kind: "launch.cancel", token });
		throw error;
	}
	return { token, env: { PANCODE_MAIL_LAUNCH: token } };
}

/**
 * `prepareSessionLaunch` for a child that starts on a user-registered fleet host.
 * Validates `endpoint` against `registeredEndpoint(endpoint.id)`, retains `first` (with original UUID) and the
 * host pin in the creator's ledger, and stages metadata only remotely.
 */
export async function prepareHostSessionLaunch(
	creatorSessionId: string,
	endpoint: RelayEndpoint,
	first?: LaunchFirst,
	presetToken?: string,
): Promise<SessionLaunch> {
	const createdBy = sessionAddress(creatorSessionId);
	const host = hosts.get(creatorSessionId);
	if (host === undefined) throw new Error(`agent mail is not running for session ${creatorSessionId} in this process`);
	if (presetToken !== undefined && !LAUNCH_TOKEN.test(presetToken)) {
		throw new Error("launch token must be 32 lowercase hex characters");
	}
	const checked = normalizeRelayEndpoint(endpoint);
	if (checked === null) {
		throw new Error(`fleet host "${endpoint.id}" cannot carry agent mail: its endpoint is malformed`);
	}
	const reg = registeredEndpoint(checked.id);
	if (!reg.ok) throw new Error(reg.reason);
	if (!endpointsMatch(checked, reg.value.endpoint)) {
		throw new Error(`fleet host "${checked.id}" endpoint does not match user settings (fleet.hosts)`);
	}
	const token = presetToken ?? newLaunchToken();
	const staged = first === undefined ? undefined : { ...first, id: randomUUID(), createdAt: new Date().toISOString() };
	if (staged !== undefined && !parseEnvelope({ ...staged, v: 1, from: createdBy, to: createdBy }).ok) {
		throw new Error("the launch's first mail is not a valid envelope");
	}
	const routes = host.teamRoutes();
	const metadataOnly: LaunchRecord = {
		v: 1,
		token,
		createdBy,
		createdAt: new Date().toISOString(),
		...(routes === undefined ? {} : { routes }),
	};
	await host.noteLaunch({
		kind: "launch",
		token,
		...(staged === undefined ? {} : { first: staged }),
		via: reg.value.pin,
	});
	await stageHostLaunch(creatorSessionId, checked, metadataOnly, hostMailRoots.get(host) ?? mailboxRoot());
	return { token, env: { PANCODE_MAIL_LAUNCH: token } };
}

/** The child that claimed a launch `prepareSessionLaunch` staged, once the creator's host records it. */
export async function launchedChild(
	creatorSessionId: string,
	token: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<SessionAddress | null> {
	return (await hosts.get(creatorSessionId)?.childOf(token, timeoutMs, signal)) ?? null;
}

/** Pure admission check for one incoming envelope against this session's ledger state and creation tree. */
function admitRefusal(
	envelope: Envelope,
	me: SessionAddress,
	state: MailState,
	tree: CreationTree,
	isRelayed: boolean,
): string | null {
	let refusal: string | null = null;
	if (envelope.to !== me) refusal = `addressed to ${envelope.to}, not ${me}`;
	else if (envelope.from === me) refusal = "a session does not take mail from itself";
	else if (envelope.operator === true) {
		refusal = isRelayed
			? "a relay carries agent mail only, never operator mail"
			: envelope.kind === "message"
				? null
				: "operator mail is only a message envelope";
	} else {
		refusal = reachRefusal(
			envelope.from,
			me,
			invertKin(kinOf(tree, envelope.from)),
			reachOp(envelope.kind, envelope.body, envelope.from),
			tree.creatorOf(me),
			tree.creatorOf(envelope.from),
		);
	}
	if (refusal === null && envelope.kind === "task.assign") {
		const reportTo = envelope.body.reportTo as SessionAddress;
		if (state.held.has(taskKey(envelope.from, envelope.body.taskId))) {
			refusal = `task ${envelope.body.taskId} from ${envelope.from} is already held here; assign a new task id`;
		} else if (reportTo === me) {
			refusal = "task.assign reportTo cannot name the assignee itself";
		} else if (reportTo !== envelope.from) {
			refusal = `task.assign reportTo ${reportTo} must name the assigner ${envelope.from}; receipts go only to the assigner (one hop only)`;
		}
	} else if (refusal === null && envelope.kind === "task.status") {
		const { assigner, taskId, state: reported } = envelope.body;
		if (assigner === me) {
			const mine = state.assigned.get(taskId);
			if (mine === undefined) refusal = `${me} did not assign task ${taskId}`;
			else if (mine.to !== envelope.from) refusal = `task ${taskId} was assigned to ${mine.to}, not ${envelope.from}`;
			else if (mine.state === "refused" || TASK_TERMINAL_STATES.has(mine.state)) {
				refusal = `task ${taskId} is already ${mine.state}`;
			}
		} else if (assigner === envelope.from) {
			if (!TASK_TERMINAL_STATES.has(reported)) refusal = "only terminal task states settle a dependency";
		} else {
			refusal = `task ${taskId} receipts go only to the assigner ${assigner}, not ${me}`;
		}
	} else if (refusal === null && envelope.kind === "withdraw") {
		const { mailId } = envelope.body;
		const target = state.received.get(mailId);
		if (target === undefined || target.from !== envelope.from) {
			refusal = `${me} accepted no mail ${mailId} from ${envelope.from}; there is nothing to withdraw`;
		} else if (target.kind !== "message" && target.kind !== "reply") {
			refusal = `mail ${mailId} is a ${RENDER_KIND[target.kind]}; only a message or a reply can be withdrawn`;
		} else if (target.operator === true) {
			refusal = `mail ${mailId} is the operator's message; an agent does not withdraw it`;
		}
	}
	return refusal;
}

interface AdmitDecision {
	envelope: Envelope | null;
	refusal: string | null;
	added: boolean;
	needsFlush: boolean;
	outcome?: WithdrawOutcome;
}

function admissionReceipt(id: string, { refusal, outcome }: Pick<AdmitDecision, "refusal" | "outcome">): MailReceipt {
	return {
		v: 1,
		id,
		status: refusal === null ? "accepted" : "refused",
		...(refusal === null ? {} : { reason: refusal }),
		...(outcome === undefined ? {} : { outcome }),
		at: new Date().toISOString(),
	};
}

/**
 * Admit one claimed mailbox envelope (local or relayed).
 * Replays duplicate UUIDs faithfully without re-running `after`; enforces two-sided routed reachability and pin matching.
 */
async function admitClaimedEnvelope(
	claim: ClaimedMail,
	ctx: {
		me: SessionAddress;
		sessionId: string;
		mailRoot: string;
		explicitCwd: string | undefined;
		state: MailState;
		peerLeases: Map<SessionAddress, VerifiedPeerLease>;
		treeOf(): CreationTree;
		record(rec: MailRecord): Promise<void>;
		withdraw?: (mailId: string) => WithdrawOutcome;
		takeRoutes(received: TeamRouteTable): string | null;
	},
): Promise<AdmitDecision> {
	const { me, sessionId, mailRoot, explicitCwd, state, peerLeases } = ctx;
	const parsed = parseEnvelope(claim.value);
	if (!parsed.ok) {
		return {
			envelope: null,
			refusal: `malformed envelope: ${parsed.reason}`.slice(0, 400),
			added: false,
			needsFlush: false,
		};
	}
	const envelope = parsed.value;
	if (envelope.id !== claim.id) {
		return {
			envelope: null,
			refusal: "envelope id does not match mailbox filename",
			added: false,
			needsFlush: false,
		};
	}

	const meta = state.inDecisions.get(envelope.id);
	if (meta !== undefined) {
		if (meta.from !== envelope.from || meta.kind !== envelope.kind) {
			return {
				envelope,
				refusal: "envelope id collides with a prior mail from a different sender or kind",
				added: false,
				needsFlush: false,
			};
		}
		const sameBinding =
			meta.via === undefined
				? claim.relayed === undefined
				: claim.relayed !== undefined &&
					meta.via.hostId === claim.relayed.hostId &&
					meta.via.endpointHash === claim.relayed.endpointHash;
		if (!sameBinding) {
			return {
				envelope,
				refusal: "envelope id collides with a prior mail from a different transport binding",
				added: false,
				needsFlush: false,
			};
		}
		return {
			envelope,
			refusal: meta.refusal,
			added: false,
			needsFlush: false,
			...(meta.outcome !== undefined ? { outcome: meta.outcome } : {}),
		};
	}

	let refusal: string | null = null;
	let via: HostPin | undefined;
	const relayed = claim.relayed;

	if (relayed !== undefined) {
		via = { hostId: relayed.hostId, endpointHash: relayed.endpointHash };
		if (envelope.operator === true) {
			refusal = "a relay carries agent mail only, never operator mail";
		} else {
			const route = mailRoute(addressedSession(envelope.from), sessionId, mailRoot, relayed.side);
			if (
				route === null ||
				route.side !== relayed.side ||
				route.kind !== relayed.kind ||
				route.hostId !== relayed.hostId ||
				route.endpointHash !== relayed.endpointHash
			) {
				refusal = `no active authenticated mail route between ${envelope.from} and ${me}`;
			} else if (route.side === "lead") {
				const reg = registeredEndpoint(route.hostId);
				if (!reg.ok) refusal = reg.reason;
				else if (reg.value.pin.endpointHash !== route.endpointHash) {
					refusal = `fleet host "${route.hostId}" registration changed; refusing relayed mail`;
				}
			}
			if (refusal === null && route !== null) {
				const routedTree = createRoutedCreationTree({
					me,
					other: envelope.from,
					state,
					route,
					myCwd: resolveSessionCwd(sessionId, explicitCwd),
					peerLease: peerLeases.get(envelope.from),
				});
				refusal = admitRefusal(envelope, me, state, routedTree, true);
			}
		}
	} else {
		// Reject a local sender attempting to spoof a session id already bound remotely in our ledger.
		if (state.childVia.has(envelope.from) || (state.creator === envelope.from && state.creatorVia !== null)) {
			refusal = `session ${envelope.from} is bound to a remote host; refusing local mailbox spoofing`;
		} else {
			refusal = admitRefusal(envelope, me, state, ctx.treeOf(), false);
		}
	}

	let outcome: WithdrawOutcome | undefined;
	if (refusal === null && envelope.kind === "withdraw") {
		const { mailId } = envelope.body;
		outcome = state.withdrawn.has(mailId) ? "withdrawn" : (ctx.withdraw?.(mailId) ?? "delivered");
	}
	if (refusal === null && envelope.kind === "routes") refusal = ctx.takeRoutes(envelope.body)?.slice(0, 400) ?? null;
	await ctx.record({
		kind: "in",
		env: envelope,
		admit: refusal === null ? "accepted" : "refused",
		...(refusal === null ? {} : { reason: refusal }),
		...(outcome === undefined ? {} : { outcome }),
		...(via !== undefined ? { via } : {}),
		...(relayed !== undefined ? { routed: true as const } : {}),
	});
	return {
		envelope,
		refusal,
		added: refusal === null,
		needsFlush: true,
		...(outcome !== undefined ? { outcome } : {}),
	};
}

/** Take this process's staged launch, flush `creator` + `token` (+ `via` if remote), then publish `.child`. */
async function claimOwnLaunchNow(ctx: {
	me: SessionAddress;
	sessionId: string;
	mailRoot: string;
	fresh: boolean;
	state: MailState;
	record(rec: MailRecord): Promise<void>;
	flushLedger(): Promise<void>;
	admit(claim: ClaimedMail): Promise<void>;
}): Promise<void> {
	const token = process.env.PANCODE_MAIL_LAUNCH;
	if (token === undefined) return;
	// One claim per process: a later session here, and every process this one starts, is not that child.
	delete process.env.PANCODE_MAIL_LAUNCH;
	if (!ctx.fresh || ctx.state.creator !== null) return;
	const launch = takeLaunch(token, ctx.sessionId, ctx.mailRoot);
	if (launch === null || launch.createdBy === ctx.me) return;
	const creatorId = addressedSession(launch.createdBy);
	const remote = routedLaunches(creatorId, ctx.mailRoot).includes(token);
	const via: HostPin | undefined = remote
		? { hostId: RETURN_ROUTE_HOST_ID, endpointHash: returnRouteHash(launch.createdBy, ctx.me, "launch", token) }
		: undefined;
	await ctx.record({ kind: "creator", by: launch.createdBy, token, ...(via !== undefined ? { via } : {}) });
	// Flush `creator` + `token` (+ `via`) BEFORE publishing `.child` so the remote lead's immediate `open` succeeds.
	await ctx.flushLedger();
	publishLaunchClaim(token, ctx.sessionId, creatorId, ctx.mailRoot);
	// Local launches deliver `first` directly from `.launch/<token>.json`; remote launches send `first` over the proven pair.
	if (!remote && launch.first !== undefined) {
		await ctx.admit({
			id: launch.first.id,
			value: { ...launch.first, v: 1, from: launch.createdBy, to: ctx.me },
			recovered: false,
		});
	}
}

/**
 * A mail waits in memory from its admission until a turn takes it, so one still waiting when the session ended is
 * delivered again. As late mail it does not stop a command, whoever sent it. Tasks have their own recovery.
 */
function unreadMail(state: MailState, me: SessionAddress, readMail: MailHostOptions["readMail"]): ReadableMail[] {
	if (readMail === undefined || state.received.size === 0) return [];
	const read = readMail();
	return [...state.received.values()].filter((envelope) => {
		if (envelope.kind === "task.assign" || read.has(envelope.id) || state.withdrawn.has(envelope.id)) return false;
		if (envelope.kind !== "task.status") return true;
		return envelope.body.assigner === me && !SILENT_RECEIPTS.has(envelope.body.state);
	});
}

function readClaimedLaunches(
	launches: ReadonlyMap<string, PendingLaunch>,
	sessionId: string,
	mailRoot: string,
): Array<{ token: string; child: SessionAddress; first: NonNullable<LaunchRecord["first"]> | null; via?: HostPin }> {
	const claimed: Array<{
		token: string;
		child: SessionAddress;
		first: NonNullable<LaunchRecord["first"]> | null;
		via?: HostPin;
	}> = [];
	for (const [token, pending] of launches) {
		const child = launchedSession(token, mailRoot);
		if (child === null || child === sessionId) continue;
		claimed.push({
			token,
			child: sessionAddress(child),
			first: pending.first,
			...(pending.via !== undefined ? { via: pending.via } : {}),
		});
	}
	return claimed;
}

function sweepMailboxesOnce(mailRoot: string): void {
	if (swept) return;
	swept = true;
	try {
		sweepMailboxes(mailRoot);
	} catch {
		// Housekeeping only: a leftover mailbox refuses senders on its own.
	}
}

function resumeRelaysAtBoot(sessionId: string, mailRoot: string): void {
	try {
		resumeMailRelays(sessionId, mailRoot);
	} catch {
		// Local mail does not wait for a relay; routed outbox entries remain durable on disk.
	}
}

interface RemoteFirstManagerDeps {
	me: SessionAddress;
	sessionId: string;
	mailRoot: string;
	state: MailState;
	launchWaiters: Map<string, Set<(child: SessionAddress | null) => void>>;
	isClosed(): boolean;
	record(rec: MailRecord): Promise<void>;
	flushWriter(): Promise<void>;
	refuseFirst(id: string, reason: string): Promise<void>;
	forwardSettledDeps(to: SessionAddress, dependsOn: readonly string[], via?: HostPin): void;
	getPost(): MailOpsPost | null;
}

function createRemoteFirstManager(deps: RemoteFirstManagerDeps) {
	const {
		me,
		sessionId,
		mailRoot,
		state,
		launchWaiters,
		isClosed,
		record,
		flushWriter,
		refuseFirst,
		forwardSettledDeps,
		getPost,
	} = deps;
	const dispatchingFirstIds = new Set<string>();

	const dispatchPendingRemoteFirst = async (
		entry: {
			token: string;
			child: SessionAddress;
			first: NonNullable<LaunchRecord["first"]>;
			via: HostPin;
		},
		reopen = false,
	): Promise<void> => {
		const postRef = getPost();
		if (isClosed() || postRef === null) return;
		const id = entry.first.id;
		if (dispatchingFirstIds.has(id) || state.outMeta.has(id) || state.outDecisions.has(id)) return;
		dispatchingFirstIds.add(id);
		try {
			const target = resolveProvenanceTarget(entry.child, entry.via);
			if (target.kind === "refused") return await refuseFirst(id, target.reason);
			if (reopen) {
				try {
					await openRemotePair(sessionId, entry.via.hostId, entry.child, "launch", entry.token, mailRoot);
				} catch {
					// Relay reconnect retries via `onRouteReopened` or next boot.
					return;
				}
				if (isClosed() || !state.pendingRemoteFirsts.has(id)) return;
			}
			const draft: EnvelopeDraft = {
				...entry.first,
				to: entry.child,
			} as EnvelopeDraft;
			const result = await postRef(target, draft, {
				preserveEnvelope: { id: entry.first.id, createdAt: entry.first.createdAt },
			});
			if (result.status === "refused" && result.id === null) await refuseFirst(id, result.reason);
		} finally {
			dispatchingFirstIds.delete(id);
		}
	};

	const recoverPendingRemoteFirsts = async (): Promise<void> => {
		await Promise.all(
			Array.from(state.pendingRemoteFirsts.values(), (pending) => dispatchPendingRemoteFirst(pending, true)),
		);
	};

	const resolveLaunches = async (): Promise<void> => {
		let triggerRemoteRecovery = false;
		for (const [token, pending] of [...state.launches]) {
			const child = launchedSession(token, mailRoot);
			if (child === null || child === sessionId) continue;
			const to = sessionAddress(child);
			if (pending.via !== undefined) {
				if (state.creator === to || hasLocalLiveSession(child)) continue;
				await record({ kind: "child", child: to, token, via: pending.via });
				await flushWriter();
				forgetLaunch(token, mailRoot);
				for (const resolve of [...(launchWaiters.get(token) ?? [])]) resolve(to);
				triggerRemoteRecovery = true;
				continue;
			}
			await record({ kind: "child", child: to, token });
			try {
				const sent = pending.first === null ? null : parseEnvelope({ ...pending.first, v: 1, from: me, to });
				if (sent?.ok === true) {
					await record({ kind: "out", env: sent.value });
					if (sent.value.kind === "task.assign") forwardSettledDeps(to, sent.value.body.dependsOn);
				}
				forgetLaunch(token, mailRoot);
			} finally {
				for (const resolve of [...(launchWaiters.get(token) ?? [])]) resolve(to);
			}
		}
		if (triggerRemoteRecovery) void recoverPendingRemoteFirsts().catch(() => undefined);
	};

	return { dispatchPendingRemoteFirst, recoverPendingRemoteFirsts, resolveLaunches };
}

interface HeldTaskManagerDeps {
	state: MailState;
	timers: Map<string, NodeJS.Timeout>;
	isClosed(): boolean;
	serial<T>(work: () => Promise<T> | T): Promise<T>;
	record(rec: MailRecord): Promise<void>;
	flushWriter(): Promise<void>;
	deliver(envelope: ReadableMail, task?: string, relayedKind?: "launch" | "peer"): void;
	postReceipt: MailOpsResult["postReceipt"];
	interruptTask?: (task: string, notice: string) => Promise<string>;
	turnAuthoredCheckLine?: () => string | null;
}

function taskSettlement(key: string, end: TurnEnd | null, failure: string | null, heldNote?: string) {
	if (!end?.mailTasks?.includes(key)) {
		return { outcome: "failed" as const, note: failure ?? "missing settled task evidence" };
	}
	const { facts, status, verdict } = end.assessment;
	const review = end.review?.status;
	const done =
		failure === null &&
		end.terminal.kind === "completed" &&
		status === "settled" &&
		(verdict === "done" || (verdict === "unknown" && end.claim.kind === "none")) &&
		(end.claim.kind === "none" || end.claim.state === "done") &&
		!factsRaiseDoubt(facts) &&
		(review === undefined || review === "passed");
	const notes = [`turn_end=${end.id}`, ...facts.map((fact) => COMPLETION_FACT_NOTES[fact])];
	if (failure) notes.push(failure);
	if (review) notes.push(`checks were self-written; review ${review}`);
	if (done && heldNote) notes.push(heldNote);
	return { outcome: done ? ("done" as const) : ("failed" as const), note: notes.join("\n") };
}

function createHeldTaskManager(deps: HeldTaskManagerDeps) {
	const { state, timers, isClosed, serial, record, flushWriter, deliver, interruptTask } = deps;
	const dependents = new Map<string, Set<HeldTask>>();
	const gates = new Set<HeldTask>();
	const dependencySettled = (key: string): void => {
		for (const task of dependents.get(key) ?? []) gates.add(task);
		dependents.delete(key);
	};

	const move = async (
		task: HeldTask,
		next: MailTaskState,
		note?: string,
	): Promise<{ sent: Promise<MailSendResult> } | null> => {
		if (TASK_TERMINAL_STATES.has(task.state)) return null;
		const line = next === "done" ? deps.turnAuthoredCheckLine?.() : null;
		const waiting = task.state === "waiting";
		let trimmed = note?.slice(0, 2000);
		if (line && !trimmed?.split("\n").includes(line))
			trimmed = trimmed ? `${trimmed.slice(0, 1999 - line.length)}\n${line}` : line;
		await record({
			kind: "task",
			assigner: task.assigner,
			taskId: task.taskId,
			state: next,
			...(trimmed === undefined || trimmed.length === 0 ? {} : { note: trimmed }),
		});
		const key = taskKey(task.assigner, task.taskId);
		if (waiting) {
			for (const dep of task.def.dependsOn) {
				const dependency = taskKey(task.assigner, dep);
				const group = dependents.get(dependency);
				group?.delete(task);
				if (group?.size === 0) dependents.delete(dependency);
			}
		}
		if (TASK_TERMINAL_STATES.has(next)) {
			clearTimeout(timers.get(key));
			timers.delete(key);
			dependencySettled(key);
		}
		if (
			!(TASK_RECEIPT_STATES as readonly string[]).includes(next) ||
			!task.def.notifyOn.includes(next as TaskReceiptState) ||
			task.def.reportTo !== task.assigner
		) {
			return null;
		}
		const reportTo = task.assigner;
		const via =
			state.inDecisions.get(task.envelope)?.via ??
			(task.routed === true && state.creator === reportTo ? (state.creatorVia ?? undefined) : undefined);
		const target = resolveProvenanceTarget(reportTo, via);
		const draft: EnvelopeDraft = {
			to: reportTo,
			kind: "task.status",
			body: {
				assigner: task.assigner,
				taskId: task.taskId,
				state: next as TaskReceiptState,
				...(trimmed === undefined || trimmed.length === 0 ? {} : { note: trimmed }),
			},
		};
		return deps.postReceipt(target, draft);
	};

	const armDeadline = (task: HeldTask): void => {
		const key = taskKey(task.assigner, task.taskId);
		if (task.deadline === undefined || TASK_TERMINAL_STATES.has(task.state) || timers.has(key)) return;
		const wait = Math.max(0, Math.min(task.deadline - Date.now(), TIMER_MAX_MS));
		const timer = setTimeout(() => {
			timers.delete(key);
			void serial(async () => {
				const current = state.held.get(key);
				if (current === undefined || isClosed() || TASK_TERMINAL_STATES.has(current.state)) return;
				if (current.deadline !== undefined && current.deadline > Date.now()) return armDeadline(current);
				const deadline = new Date(current.deadline ?? Date.now()).toISOString();
				let stopped: string | null = null;
				if (
					(current.state === "ready" || current.state === "claimed" || current.state === "blocked") &&
					interruptTask !== undefined
				) {
					const notice = `[PanCode mail host] Task ${current.taskId} from ${current.assigner} reached its deadline (${deadline}). PanCode stopped the turn working on it and sent its assigner a timeout receipt; do not resume the task.`;
					try {
						stopped = await interruptTask(key, notice);
					} catch (error) {
						stopped = `the assignee could not stop its work: ${error instanceof Error ? error.message : String(error)}`;
					}
				}
				await move(current, "timeout", `deadline ${deadline} passed${stopped === null ? "" : `; ${stopped}`}`);
				await openGates();
			});
		}, wait);
		timer.unref();
		timers.set(key, timer);
	};

	const track = (task: HeldTask): void => {
		armDeadline(task);
		if (task.state !== "waiting") return;
		gates.add(task);
		for (const dep of task.def.dependsOn) {
			const key = taskKey(task.assigner, dep);
			const group = dependents.get(key) ?? new Set<HeldTask>();
			group.add(task);
			dependents.set(key, group);
		}
	};

	const handoff = async (task: HeldTask): Promise<void> => {
		const envelope = state.received.get(task.envelope);
		if (envelope === undefined) return;
		if (task.routed === true) {
			if (task.handedOff) {
				await move(task, "failed", "the assignee process ended after this routed task was handed off; not re-injected");
				return;
			}
			// Flush before model delivery so a crash never injects a routed task twice.
			await record({ kind: "handoff", assigner: task.assigner, taskId: task.taskId });
			await flushWriter();
		}
		deliver(envelope, taskKey(task.assigner, task.taskId));
	};

	const recover = async (refused: (id: string) => boolean): Promise<void> => {
		for (const task of state.held.values()) {
			if (TASK_TERMINAL_STATES.has(task.state)) continue;
			// A crash between ledger admission and the receipt can leave the same task in claimed/.
			if (refused(task.envelope)) {
				await move(task, "failed", "mailbox recovery expired before admission was confirmed");
				continue;
			}
			if (task.state === "claimed") {
				await move(task, "failed", "the assignee process ended before the task finished");
				continue;
			}
			track(task);
			if (task.state !== "ready") continue;
			if (task.deadline !== undefined && task.deadline <= Date.now())
				await move(task, "timeout", `deadline ${new Date(task.deadline).toISOString()} passed`);
			else await handoff(task);
		}
	};

	const openGates = async (): Promise<void> => {
		// A failed prerequisite can enqueue its own dependents, including ones seen earlier in this batch.
		for (const task of gates) {
			gates.delete(task);
			if (task.state !== "waiting") continue;
			if (task.deadline !== undefined && task.deadline <= Date.now()) {
				await move(task, "timeout", `deadline ${new Date(task.deadline).toISOString()} passed`);
				continue;
			}
			let blockedBy: string | null = null;
			let pending = false;
			for (const dep of task.def.dependsOn) {
				const key = taskKey(task.assigner, dep);
				const outcome = state.held.get(key)?.state ?? state.settledElsewhere.get(key);
				if (outcome === "done") continue;
				if (outcome === "failed" || outcome === "timeout") blockedBy = `dependency ${dep} ${outcome}`;
				pending = true;
			}
			if (blockedBy !== null) {
				await move(task, "failed", `${blockedBy}; the task never started`);
				continue;
			}
			if (pending) continue;
			await move(task, "ready");
			await handoff(task);
		}
	};

	return { move, track, recover, dependencySettled, openGates };
}

function registerMailHostRelayHooks(deps: {
	me: SessionAddress;
	sessionId: string;
	explicitCwd: string | undefined;
	state: MailState;
	peerLeases: Map<SessionAddress, VerifiedPeerLease>;
	launchWaiters: Map<string, Set<(child: SessionAddress | null) => void>>;
	isClosed(): boolean;
	serial<T>(work: () => Promise<T> | T): Promise<T>;
	record(rec: MailRecord): Promise<void>;
	flushWriter(): Promise<void>;
	dispatchPendingRemoteFirst(entry: {
		token: string;
		child: SessionAddress;
		first: NonNullable<LaunchRecord["first"]>;
		via: HostPin;
	}): Promise<void>;
}): void {
	const {
		me,
		sessionId,
		explicitCwd,
		state,
		peerLeases,
		launchWaiters,
		isClosed,
		serial,
		record,
		flushWriter,
		dispatchPendingRemoteFirst,
	} = deps;
	registerLeadRelayHooks(sessionId, {
		getWorkspaceKey: () => crossHostWorkspaceKeyOf(resolveSessionCwd(sessionId, explicitCwd)),
		getLaunchToken: (peer) => {
			if (state.children.has(peer) && state.childVia.has(peer)) return state.children.get(peer) ?? null;
			if (state.creator === peer && state.creatorToken !== null && state.creatorVia !== null) {
				return state.creatorToken;
			}
			return null;
		},
		getChildTokens: (hostId) => {
			const result = new Map<SessionAddress, string>();
			for (const [child, token] of state.children) {
				const pin = state.childVia.get(child);
				if (pin === undefined) continue;
				if (hostId === undefined || pin.hostId === hostId) result.set(child, token);
			}
			return result;
		},
		onPeerVerified: (peer, _pin, workspaceKey) => {
			peerLeases.set(peer, { workspaceKey, expiresAt: Date.now() + PEER_LEASE_MS });
		},
		onLaunchClaimed: ({ token, child, pin }) =>
			serial(async () => {
				if (isClosed() || child === me) return false;
				if (state.creator === child || hasLocalLiveSession(addressedSession(child))) return false;
				const existingToken = state.children.get(child);
				if (existingToken !== undefined) {
					const existingPin = state.childVia.get(child);
					return existingToken === token && existingPin !== undefined && sameHostPin(existingPin, pin);
				}
				const pending = state.launches.get(token);
				if (pending === undefined || pending.via === undefined || !sameHostPin(pending.via, pin)) return false;
				const reg = registeredEndpoint(pin.hostId);
				if (!reg.ok || !sameHostPin(reg.value.pin, pin)) return false;
				await record({ kind: "child", child, token, via: pin });
				await flushWriter();
				for (const resolve of [...(launchWaiters.get(token) ?? [])]) resolve(child);
				return true;
			}),
		onLaunchOpened: async ({ token, child }) => {
			for (const pending of [...state.pendingRemoteFirsts.values()]) {
				if (pending.child === child && pending.token === token) {
					await dispatchPendingRemoteFirst(pending);
				}
			}
		},
		onRouteReopened: (peer) => {
			for (const pending of [...state.pendingRemoteFirsts.values()]) {
				if (pending.child === peer) void dispatchPendingRemoteFirst(pending).catch(() => undefined);
			}
		},
	});
}

/** Open the mail host for a session this process owns. The ledger's mail lines rebuild its graph and tasks. */
export async function openMailHost(options: MailHostOptions): Promise<MailHost> {
	const existing = hosts.get(options.sessionId);
	if (existing !== undefined) return existing;
	const pending = openingHosts.get(options.sessionId);
	if (pending !== undefined) return pending;
	const run = (closingHosts.get(options.sessionId)?.catch(() => undefined) ?? Promise.resolve())
		.then(() => runInOwnTurn(() => openMailHostNow(options)))
		.finally(() => {
			if (openingHosts.get(options.sessionId) === run) openingHosts.delete(options.sessionId);
		});
	openingHosts.set(options.sessionId, run);
	return run;
}

async function openMailHostNow(options: MailHostOptions): Promise<MailHost> {
	const existing = hosts.get(options.sessionId);
	if (existing !== undefined) return existing;
	const me = sessionAddress(options.sessionId);
	const ledgerId = normalizeLedgerId(options.sessionId);
	const mailRoot = options.root?.mailbox ?? mailboxRoot();
	const writer = () =>
		heldLedger(ledgerId, options.root?.ledger) ?? hostLedger(ledgerId, options.root?.ledger, options.cwd);
	const initialMail =
		heldLedger(ledgerId, options.root?.ledger)?.mail ?? readAgentLedgerFiles(ledgerId, options.root?.ledger).mail;
	const state: MailState = foldMail(initialMail);
	const peerLeases = new Map<SessionAddress, VerifiedPeerLease>();
	const timers = new Map<string, NodeJS.Timeout>();
	const launchWaiters = new Map<string, Set<(child: SessionAddress | null) => void>>();
	const takeRoutes = (received: TeamRouteTable): string | null =>
		received.rev < (state.team.received?.rev ?? 0)
			? null
			: (options.takeTeamRoutes?.({ ...state.team, received }) ?? null);
	// A resumed session's ledger still holds its tables.
	if (state.team.own !== undefined || state.team.received !== undefined) options.takeTeamRoutes?.({ ...state.team });
	const cancelLaunchWaiters = (): void => {
		for (const waiters of [...launchWaiters.values()]) for (const resolve of [...waiters]) resolve(null);
	};

	let mailbox: OpenMailbox | null = null;
	let activeToolWriter: ActiveToolSidecarWriter | null = null;
	let currentActiveTool: ActiveToolSnapshot | null = null;
	let bufferedActiveTool: ActiveToolSnapshot | null | undefined;
	let closing = false;
	let closed = false;
	let tail: Promise<unknown> = Promise.resolve();

	const serial = <T>(work: () => Promise<T> | T): Promise<T> => {
		const run = tail.then(work, work);
		tail = run.catch(() => undefined);
		return run;
	};
	const record = async (rec: MailRecord): Promise<void> => {
		const ledger = await writer();
		const line = ledger.recordMail(rec);
		applyMailLine(state, line);
	};
	const flushWriter = async (): Promise<void> => {
		const held = heldLedger(ledgerId, options.root?.ledger);
		if (held !== undefined) await held.flush();
	};
	const { allLive, live, treeOf, sendRefusal } = createMailTree(me, options.sessionId, state, options.cwd);
	const nameOf = (address: SessionAddress): string | undefined => {
		const view = liveSessionView(addressedSession(address));
		return view !== null && !view.stale && ownerOnThisHost(view) !== "gone" ? view.record.name : undefined;
	};
	const deliver = (envelope: ReadableMail, task?: string, relayedKind?: "launch" | "peer"): void =>
		options.deliver(deliveryOf(envelope, nameOf(envelope.from), me, state.creator, task, relayedKind));

	const hostIdFor = (envelopeId: string, to: SessionAddress): string | undefined => {
		const via =
			state.outMeta.get(envelopeId)?.via ??
			state.childVia.get(to) ??
			(state.creator === to ? (state.creatorVia ?? undefined) : undefined);
		return via !== undefined && via.hostId !== RETURN_ROUTE_HOST_ID ? via.hostId : undefined;
	};

	let postRef: MailOpsPost | null = null;
	const forwardSettled = async (
		taskId: string,
		settledBy: SessionAddress,
		outcome: TaskReceiptState,
		includeSameHolder = false,
	): Promise<void> => {
		if (!TASK_TERMINAL_STATES.has(outcome) || postRef === null) return;
		const holders = new Map<SessionAddress, HostPin | undefined>();
		for (const task of state.assigned.values()) {
			if (!includeSameHolder && task.to === settledBy) continue;
			if (!task.def.dependsOn.includes(taskId) || task.state === "refused" || TASK_TERMINAL_STATES.has(task.state)) {
				continue;
			}
			holders.set(task.to, task.via ?? state.childVia.get(task.to));
		}
		for (const [holder, holderVia] of holders) {
			const target = resolveProvenanceTarget(holder, holderVia);
			const sent = postRef(target, { to: holder, kind: "task.status", body: { assigner: me, taskId, state: outcome } });
			void sent.catch(() => undefined);
		}
	};

	const forwardSettledDeps = (to: SessionAddress, dependsOn: readonly string[], via?: HostPin): void => {
		if (postRef === null) return;
		const target = resolveProvenanceTarget(to, via ?? state.childVia.get(to));
		for (const dep of dependsOn) {
			const prev = state.assigned.get(dep);
			if (prev === undefined || prev.to === to || !TASK_TERMINAL_STATES.has(prev.state)) continue;
			const sent = postRef(target, {
				to,
				kind: "task.status",
				body: { assigner: me, taskId: dep, state: prev.state as TaskReceiptState },
			});
			void sent.catch(() => undefined);
		}
	};

	/** Called in the serial queue for immediate failures, foreground answers, late receipts and staged launches. */
	const recordDecision = async (
		envelopeId: string,
		reason: string | null,
		emitLateNotice: boolean,
		hostIdHint?: string,
	): Promise<void> => {
		if (closed || state.outDecisions.has(envelopeId)) return;
		const pending = state.pendingRemoteFirsts.get(envelopeId);
		await record(
			reason === null
				? { kind: "accepted", id: envelopeId }
				: { kind: "refused", id: envelopeId, reason: reason.slice(0, 400) },
		);
		await flushWriter();
		if (reason === null) return;
		const meta = state.outMeta.get(envelopeId);
		const taskId = meta?.taskId ?? (pending?.first.kind === "task.assign" ? pending.first.body.taskId : undefined);
		const task = taskId === undefined ? undefined : state.assigned.get(taskId);
		if (task?.envelope === envelopeId && task.state === "refused")
			await forwardSettled(task.taskId, task.to, "failed", true);

		// The agents list shows a refused route table; it starts no turn here.
		const to = meta?.to ?? pending?.child;
		if (!emitLateNotice || closing || !to || (meta?.kind ?? pending?.first.kind) === "routes") return;
		const hostId =
			hostIdHint !== undefined && hostIdHint !== RETURN_ROUTE_HOST_ID ? hostIdHint : hostIdFor(envelopeId, to);
		options.deliver(
			renderLateRefusalNotice({
				envelopeId,
				to,
				reason,
				...(hostId !== undefined ? { hostId } : {}),
				...(taskId !== undefined ? { taskId } : {}),
			}),
		);
	};
	const lateRefusal = (id: string, reason: string, hostId?: string) =>
		serial(() => recordDecision(id, reason, true, hostId));

	const receipts = createReceiptWatcher({
		sessionId: options.sessionId,
		mailRoot,
		pendingLocalReceipts: state.pendingLocalReceipts,
		retryLocalReceipt: (id) => ops.retryLocalReceipt(id),
		pollMs: Math.min(LATE_RECEIPT_POLL_MS, Math.max(50, options.wake?.pollMs ?? LATE_RECEIPT_POLL_MS)),
		isClosed: () => closed || closing,
		onAccepted: (id) => serial(() => recordDecision(id, null, false)),
		onLateRefusal: lateRefusal,
		hostIdFor,
	});

	const { dispatchPendingRemoteFirst, recoverPendingRemoteFirsts, resolveLaunches } = createRemoteFirstManager({
		me,
		sessionId: options.sessionId,
		mailRoot,
		state,
		launchWaiters,
		isClosed: () => closed || closing,
		record,
		flushWriter,
		refuseFirst: lateRefusal,
		forwardSettledDeps,
		getPost: () => postRef,
	});

	const { move, track, recover, dependencySettled, openGates } = createHeldTaskManager({
		state,
		timers,
		isClosed: () => closed,
		serial,
		record,
		flushWriter,
		deliver,
		postReceipt: (target, draft) => ops.postReceipt(target, draft),
		...(options.interruptTask !== undefined ? { interruptTask: options.interruptTask } : {}),
		...(options.turnAuthoredCheckLine !== undefined ? { turnAuthoredCheckLine: options.turnAuthoredCheckLine } : {}),
	});

	const after = async (envelope: Envelope, relayedKind?: "launch" | "peer"): Promise<void> => {
		switch (envelope.kind) {
			case "message":
			case "reply":
				deliver(envelope, undefined, relayedKind);
				return;
			case "task.assign": {
				const task = state.held.get(taskKey(envelope.from, envelope.body.taskId));
				if (task !== undefined) track(task);
				return;
			}
			case "task.status": {
				const { assigner, taskId, state: reported } = envelope.body;
				if (assigner === me) {
					if (!SILENT_RECEIPTS.has(reported)) deliver(envelope, undefined, relayedKind);
					await forwardSettled(taskId, envelope.from, reported);
				} else if (assigner === envelope.from && TASK_TERMINAL_STATES.has(reported)) {
					dependencySettled(taskKey(envelope.from, taskId));
				}
				return;
			}
			case "withdraw":
			case "routes":
				return;
		}
	};

	const drainControlRequests = (): void => {
		if (closed || mailbox === null || !mailbox.isCurrentOwner()) return;
		const requests = takeControlRequests(options.sessionId, mailbox.ownerToken, mailRoot);
		for (const req of requests) {
			const reply = serveControlRequest(req, {
				me,
				sessionId: options.sessionId,
				mailRoot,
				state,
				explicitCwd: options.cwd,
				peerLeases,
			});
			writeControlReply(options.sessionId, reply, mailRoot);
		}
	};

	const admit = async (claim: ClaimedMail, inbox?: OpenMailbox): Promise<void> => {
		const decision = await admitClaimedEnvelope(claim, {
			me,
			sessionId: options.sessionId,
			mailRoot,
			explicitCwd: options.cwd,
			state,
			peerLeases,
			treeOf,
			record,
			takeRoutes,
			...(options.withdraw !== undefined ? { withdraw: options.withdraw } : {}),
		});
		if (decision.needsFlush) await flushWriter();
		const answered = inbox?.answer(admissionReceipt(claim.id, decision));
		if (decision.added && decision.envelope !== null) await after(decision.envelope, claim.relayed?.kind);
		// Keep the claim until the answer is durable. Replay reuses the decision without another delivery.
		if (answered) inbox?.release(claim.id);
	};

	const wakeNow = async (): Promise<void> => {
		if (closed || mailbox === null) return;
		drainControlRequests();
		await resolveLaunches();
		const claims = mailbox.take();
		for (const claim of claims) await admit(claim, mailbox);
		await openGates();
		ops.sendTeamRoutes();
		if (claims.length) drainControlRequests();
	};
	const wake = (): void => {
		void serial(wakeNow).catch(() => undefined);
	};

	const ops = createMailOps({
		takeTeamRoutes: (team) => options.takeTeamRoutes?.(team) ?? null,
		me,
		sessionId: options.sessionId,
		mailRoot,
		explicitCwd: options.cwd,
		state,
		peerLeases,
		isClosed: () => closed || closing,
		allLive,
		live,
		treeOf,
		sendRefusal,
		peekClaimedLaunches: () => readClaimedLaunches(state.launches, options.sessionId, mailRoot),
		serial,
		record,
		flushWriter,
		resolveLaunches,
		move,
		holdDone(task, note) {
			if (!options.holdTaskDone?.(taskKey(task.assigner, task.taskId))) return false;
			task.pendingDone = note?.slice(0, 2000) ?? "";
			return true;
		},
		openGates,
		forwardSettledDeps,
		recordDecision,
		watchReceipt: receipts.watch,
	});
	postRef = ops.post;

	registerMailHostRelayHooks({
		me,
		sessionId: options.sessionId,
		explicitCwd: options.cwd,
		state,
		peerLeases,
		launchWaiters,
		isClosed: () => closed || closing,
		serial,
		record,
		flushWriter,
		dispatchPendingRemoteFirst,
	});

	const host: MailHost = {
		sessionId: options.sessionId,
		...ops.publicOps,
		creator: () => state.creator,
		operatorSend: ops.operatorSend,
		listRemote: ops.listRemote,
		watchRemote: ops.watchRemote,
		registeredHosts: ops.registeredHosts,
		teamRoutes: () => state.team.own,
		setTeamRoute: ops.setTeamRoute,
		taskOpen(task) {
			const held = state.held.get(task);
			return held !== undefined && (held.state === "ready" || held.state === "claimed");
		},
		noteLaunch(line) {
			return serial(async () => {
				if (line.kind === "launch.cancel") {
					const pending = state.launches.get(line.token);
					if (!pending || pending.via || !launchUnpublished(line.token, mailRoot)) return;
				} else {
					if (state.launches.has(line.token) || [...state.children.values()].includes(line.token))
						throw new Error("launch token is already used by this session");
					if (line.first?.kind === "task.assign" && assignedTaskIdInUse(state, line.first.body.taskId))
						throw new Error(`task id ${line.first.body.taskId} is already used by this session; pick another`);
				}
				await record(line);
				await flushWriter();
				if (line.kind === "launch.cancel") for (const done of launchWaiters.get(line.token) ?? []) done(null);
			});
		},
		claimed(task) {
			void serial(async () => {
				const held = state.held.get(task);
				if (held?.state === "ready") await move(held, "claimed");
				else if (held?.state === "claimed") delete held.pendingDone;
			}).catch(() => undefined);
		},
		inbox: () => options.takeWaiting?.() ?? [],
		settled(task, end, failure) {
			void serial(async () => {
				const held = state.held.get(task);
				if (
					held?.state !== "claimed" &&
					held?.state !== "ready" &&
					!(held?.state === "blocked" && held.pendingDone !== undefined)
				)
					return;
				const { outcome, note } = taskSettlement(task, end, failure, held.pendingDone);
				await move(held, outcome, note);
				await openGates();
			}).catch(() => undefined);
		},
		childOf(token, timeoutMs, signal) {
			for (const [child, claimed] of state.children) if (claimed === token) return Promise.resolve(child);
			if (closed || closing || signal?.aborted === true || !state.launches.has(token)) return Promise.resolve(null);
			const waitMs = Number.isFinite(timeoutMs) ? Math.max(0, Math.min(Math.floor(timeoutMs), TIMER_MAX_MS)) : 0;
			return new Promise((resolve) => {
				const waiters = launchWaiters.get(token) ?? new Set();
				launchWaiters.set(token, waiters);
				let settled = false;
				const done = (child: SessionAddress | null): void => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					waiters.delete(done);
					if (waiters.size === 0) launchWaiters.delete(token);
					resolve(child);
				};
				const onAbort = (): void => done(null);
				const timer = setTimeout(() => done(null), waitMs);
				timer.unref();
				waiters.add(done);
				signal?.addEventListener("abort", onAbort, { once: true });
				wake();
			});
		},
		activeTool() {
			if (closed || closing || currentActiveTool === null) return null;
			return { ...currentActiveTool };
		},
		setActiveTool(snapshot) {
			if (closed || closing) return;
			if (snapshot === null) {
				currentActiveTool = null;
			} else {
				const parsed = parseActiveToolSnapshot(snapshot);
				if (parsed === null) return;
				currentActiveTool = parsed;
			}
			if (activeToolWriter === null) {
				bufferedActiveTool = currentActiveTool;
				return;
			}
			activeToolWriter.publish(currentActiveTool);
		},
		async close() {
			if (closed || closing) return;
			closing = true;
			currentActiveTool = null;
			bufferedActiveTool = undefined;
			activeToolWriter?.close();
			hosts.delete(options.sessionId);
			setSessionLiveCreator(options.sessionId, null);
			cancelLaunchWaiters();
			receipts.cancel();
			closeMailRelays(options.sessionId);
			const done = serial(async () => {
				closed = true;
				for (const timer of timers.values()) clearTimeout(timer);
				timers.clear();
				receipts.cancel();
				cancelLaunchWaiters();
				for (const task of state.held.values()) {
					if (!TASK_TERMINAL_STATES.has(task.state))
						await move(task, "failed", "the assignee session closed before the task finished");
				}
				const held = heldLedger(ledgerId, options.root?.ledger);
				if (held !== undefined) await held.flush();
				ops.publishShutdownReceipts();
				activeToolWriter?.close();
				mailbox?.close(true, (id) => {
					const prior = state.inDecisions.get(id);
					return prior && admissionReceipt(id, prior);
				});
				if (held !== undefined) await releaseHostLedger(ledgerId, options.root?.ledger);
			})
				.catch(() => undefined)
				.finally(() => {
					if (closingHosts.get(options.sessionId) === done) closingHosts.delete(options.sessionId);
				});
			closingHosts.set(options.sessionId, done);
			await done;
		},
	};

	hosts.set(options.sessionId, host);
	hostMailRoots.set(host, mailRoot);
	sweepMailboxesOnce(mailRoot);
	const init = serial(async () => {
		const refused = (id: string) => readReceipt(options.sessionId, id, mailRoot)?.status === "refused";
		await recover(refused);
		for (const envelope of unreadMail(state, me, options.readMail)) {
			if (!refused(envelope.id)) deliver(envelope, undefined, "peer");
		}
		await claimOwnLaunchNow({
			me,
			sessionId: options.sessionId,
			mailRoot,
			fresh: options.fresh === true,
			state,
			record,
			flushLedger: flushWriter,
			admit,
		});
		if (state.creator !== null) setSessionLiveCreator(options.sessionId, state.creator);
		await openGates();
		await flushWriter();
	});
	mailbox = openMailbox(options.sessionId, wake, options.wake ?? {}, mailRoot);
	activeToolWriter = createActiveToolSidecarWriter(options.sessionId, mailRoot);
	if (!closed && !closing && bufferedActiveTool !== undefined) {
		activeToolWriter.publish(bufferedActiveTool);
		bufferedActiveTool = undefined;
	}
	await init;
	resumeRelaysAtBoot(options.sessionId, mailRoot);
	if (state.pendingRemoteFirsts.size > 0) void recoverPendingRemoteFirsts().catch(() => undefined);
	try {
		await receipts.reconcileAtBoot(state);
	} catch {
		// Retried at next boot or via pending watchers.
	}
	return host;
}
