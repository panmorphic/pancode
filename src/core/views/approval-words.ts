// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The approval card's words, one source for the terminal card, the ACP decision facts and the GUI card. Pure and
 * browser-safe: the GUI client imports this module directly, so it imports nothing.
 */

/** One operator card for the outside read roots of one dispatch. */
export const DISPATCH_READ_ROOTS_RULE_ID = "dispatch-external-read";

/** The rail id the session test-runner consent ask carries, so the card, the audit row and the approval note name it. */
export const SESSION_CODE_CONSENT_RULE_ID = "session-code-consent";

/**
 * The rail an MCP skill's first activation asks on. Only the operator answers
 * it: an approval is a standing grant recorded in mcp-trust.json.
 */
export const MCP_SKILL_APPROVAL_RULE_ID = "mcp-skill-approval";

/**
 * The rail a contained command's connection to an origin outside its egress
 * grants asks on. Only the operator answers it; approval lasts the session.
 */
export const SHELL_EGRESS_RULE_ID = "shell-egress";

/**
 * The rail the terminal tool asks on: acting on a PanTerm tab or pane this session did not open, typing into a
 * PanCode session, or opening past its cap. Only the operator answers it: the other tabs and sessions are theirs.
 */
export const TERMINAL_SURFACE_RULE_ID = "terminal-surface";

/**
 * Rule of a call that names a path on another computer at default. The operator is asked on every such call, by name or
 * through a link; the safety judge and the main agent never answer it, and no answer is kept.
 */
export const OTHER_COMPUTER_RULE_ID = "other-computer-confirm";

/** A name without its middle: how it ends tells a file or a computer apart as much as how it starts. */
function cutMiddle(name: string, max: number): string {
	const chars = Array.from(name);
	const head = Math.floor(max / 4);
	return chars.length <= max ? name : [...chars.slice(0, head), "…", ...chars.slice(head + 1 - max)].join("");
}

/**
 * Why that rule asks, short enough for two rows of a narrow card. `link` is the path the call names when a link on its
 * way leads there; the card shows it whole as the call's target. `computer` is null when it cannot be said which one.
 */
export function otherComputerText(computer: string | null, link: string | null): string {
	const where = link === null ? "this path is on" : `${cutMiddle(link, 28)} leads to`;
	return `${where} another computer, ${computer === null ? "and PanCode cannot tell which one" : cutMiddle(computer, 48)}`;
}

/** What a terminal ask does, where a card or parked row names the effect of the call. */
export const TERMINAL_SURFACE_EFFECT_TEXT = "acts on your terminal tabs";

/** The browser tool's asks: first-use install, a host beyond loopback, and attaching to a browser it did not start. */
export const BROWSER_PROVISION_RULE_ID = "browser-provision";
export const BROWSER_OUTWARD_HOST_RULE_ID = "browser-outward-host";
export const BROWSER_ATTACH_RULE_ID = "browser-attach-endpoint";

/** How long an approval keeps answering for later calls: not at all, until the session ends, or from now on. */
type ApprovalLifetime = "once" | "session" | "kept";

/** One answer an approval request offers, in the words every surface draws. */
export interface ApprovalAnswer {
	/** The ACP option id it is sent as. */
	id: "allow-once" | "reject-once" | "reject-and-stop" | "allow-session-scope";
	label: string;
	consequence: string;
	/** Set on an approval. A denial grants nothing. */
	lifetime?: ApprovalLifetime;
}

/** The host facts the answers depend on. */
export interface ApprovalAnswerFacts {
	origin?: { kind: "main" } | { kind: "worker"; endsWithTurn?: boolean };
	axis?: { kind: string; ruleId?: string };
	artifact?: string;
	/** How many workers a dispatch plan starts; 0 when it lands a finished branch instead. */
	workers?: number;
	/** How many origins a shell-egress preset bundle ask grants together. */
	egressOriginCount?: number;
	/** The approved call still runs inside an OS sandbox, which the approval does not widen. */
	sandboxed?: true;
	/** What the session option of a sandbox escape does, when the request offers one. */
	sessionScope?: string;
}

type LastingGrant = Required<Omit<ApprovalAnswer, "id">> & { deny: string };

const DENIES = "Denies only this call.";

/** What allowing a request on a rail grants, where that outlives the call; null where it is this call only. */
function railGrant(ruleId: string | undefined, egressOriginCount = 1): LastingGrant | null {
	const forSession = { label: "Approve for this session", lifetime: "session" } as const;
	const browserDeny = `${DENIES} Nothing is installed, attached or granted.`;
	switch (ruleId) {
		case SHELL_EGRESS_RULE_ID: {
			const target = egressOriginCount > 1 ? `these ${egressOriginCount} origins` : "this origin";
			return {
				...forSession,
				consequence: `Lets this session's sandboxed commands reach ${target} until the session ends or restarts.`,
				deny: `Refuses ${target} until the session ends or restarts, without asking again.`,
			};
		}
		case SESSION_CODE_CONSENT_RULE_ID:
			return {
				label: "Approve test runners for this session",
				consequence: "Runs this test runner and, for the rest of this session, later test runners without asking.",
				lifetime: "session",
				deny: `${DENIES} The next test runner asks again.`,
			};
		case MCP_SKILL_APPROVAL_RULE_ID:
			return {
				label: "Approve this skill version",
				consequence: "Records this skill version as approved and loads it. PanCode does not ask about this version again.",
				lifetime: "kept",
				deny: `${DENIES} The skill stays listed and unloaded.`,
			};
		case BROWSER_PROVISION_RULE_ID:
			return {
				label: "Approve install",
				consequence:
					"Installs the browser component under PanCode's data directory, where it stays. A host or browser this request also names is granted for the rest of this session.",
				lifetime: "kept",
				deny: browserDeny,
			};
		case BROWSER_ATTACH_RULE_ID:
			return {
				...forSession,
				consequence:
					"Attaches to this browser for the rest of this session; PanCode can read and drive every page it has open.",
				deny: browserDeny,
			};
		case BROWSER_OUTWARD_HOST_RULE_ID:
			return {
				...forSession,
				consequence: "Lets the browser's pages reach these hosts for the rest of this session.",
				deny: browserDeny,
			};
		default:
			return null;
	}
}

/** What one call does beyond running, where its request carries an artifact that says so. */
function artifactEffect({ artifact, workers }: ApprovalAnswerFacts): { does: string; denied: string } | null {
	const denied = "PanCode continues without it.";
	if (artifact === "settings-change") return { does: "saves this change to your settings", denied: "Nothing is saved." };
	if (artifact === "fleet-run") return { does: "starts the playbook", denied };
	if (artifact !== "dispatch-plan") return null;
	return {
		does: actionClassWords("dispatch", workers),
		denied: workers === 0 ? "The branch stays unmerged." : denied,
	};
}

/** Labels that name the tier, for a client that shows an option's name and nothing else of the classification. */
const ONCE_LABELS: Readonly<Record<string, string>> = {
	system: "Approve system change once",
	outward: "Approve this outward call once",
	worker: "Approve this worker call once",
};

/**
 * What each answer to an approval request grants, and for how long. This is the only place that decides it: the
 * terminal card, the ACP option names and the GUI card draw this list. A worker's approval is never remembered, only
 * its denial (F8), so its rail changes nothing.
 */
export function approvalAnswers(facts: ApprovalAnswerFacts, tier = ""): ApprovalAnswer[] {
	const worker = facts.origin?.kind === "worker" ? facts.origin : null;
	const grant = worker === null ? railGrant(facts.axis?.ruleId, facts.egressOriginCount) : null;
	const effect = artifactEffect(facts);
	const runs = `Runs this one call${facts.sandboxed === true ? " in the sandbox, so writes outside it still fail" : ""}${effect === null ? "" : `, which ${effect.does}`}.`;
	return [
		{
			id: "allow-once",
			label: grant?.label ?? ONCE_LABELS[tier] ?? "Approve once",
			consequence:
				grant?.consequence ?? (worker === null ? runs : `${runs} An identical call in this worker run asks again.`),
			lifetime: grant?.lifetime ?? "once",
		},
		{
			id: "reject-once",
			label: "Deny",
			consequence:
				grant?.deny ??
				(worker === null
					? `${DENIES} ${effect?.denied ?? "PanCode continues without it."}`
					: "Denies this call. An identical call in this worker run is refused without asking."),
		},
		{
			id: "reject-and-stop",
			label: "Deny and stop",
			consequence:
				worker === null
					? "Denies every request waiting in this turn and ends the turn."
					: worker.endsWithTurn === true
						? "Denies this worker request and ends the main-agent turn, which also stops this worker because the turn is waiting on it. Other worker requests still wait for you."
						: "Denies this worker request and ends any active main-agent turn. This worker keeps running without the call, and other worker requests still wait for you.",
		},
		...(facts.sessionScope === undefined
			? []
			: [
					{
						id: "allow-session-scope" as const,
						label: "Approve for this session",
						consequence: facts.sessionScope,
						lifetime: "session" as const,
					},
				]),
	];
}

/**
 * The one-press approval when what it grants outlives the call. The press is the same one that allows a single call,
 * so every surface reviews this consequence before it commits. A session option beside it names its own scope.
 */
export function lastingApproval(answers: ReadonlyArray<ApprovalAnswer>): ApprovalAnswer | undefined {
	return answers.find((answer) => answer.id === "allow-once" && answer.lifetime !== "once");
}

/** What a shell-egress ask does, where a card names the effect of a call; its synthetic `web_read` reads no file. */
export const SHELL_EGRESS_EFFECT_TEXT = "connects to the network";

/** The rail as the card, the parked row and the grant row name it. */
export const SESSION_CODE_CONSENT_TEXT = "session test-runner consent";

/** A safety-net rail as the parked row, the grant row, the notice and the GUI card name it. */
export function safetyNetRailText(ruleId: string): string {
	if (ruleId === SESSION_CODE_CONSENT_RULE_ID) return SESSION_CODE_CONSENT_TEXT;
	return `safety net: ${ruleId.replaceAll("-", " ")}`;
}

/** What an action class means, in words for an operator; the class itself stays in /views and the audit rows. */
const ACTION_CLASS_WORDS: Readonly<Record<string, string>> = {
	read: "reads files",
	write: "writes files",
	execute: "runs a command",
	dispatch: "starts a worker",
	system_modify: "changes the system",
	git_destructive: "discards git work",
	destructive: "deletes data",
	unknown: "has no known effect",
};

/** `workers` is how many runs one approval starts: several read `starts 2 workers`, none lands a compete winner. */
export function actionClassWords(actionClass: string, workers = 1): string {
	if (actionClass === "dispatch" && workers === 0) return "lands the winning branch";
	if (actionClass === "dispatch" && workers > 1) return `starts ${workers} workers`;
	return ACTION_CLASS_WORDS[actionClass] ?? actionClass.replaceAll("_", " ");
}

/** Each refusal once with the task numbers it covers, in the order the tasks were asked: `tasks 2, 3 rejected: <reason>`. */
export function rejectedTaskLines(
	rejected: ReadonlyArray<{ readonly position: number; readonly message: string }>,
	verb = " rejected",
): string[] {
	const positions = new Map<string, number[]>();
	for (const task of [...rejected].sort((a, b) => a.position - b.position))
		positions.set(task.message, [...(positions.get(task.message) ?? []), task.position]);
	return [...positions].map(
		([message, tasks]) => `${tasks.length === 1 ? "task" : "tasks"} ${tasks.join(", ")}${verb}: ${message}`,
	);
}

/** The same lines for a person, without the reason's code or the advice after it, which are the agent's. */
export function refusedTaskLines(rejected: Parameters<typeof rejectedTaskLines>[0]): string[] {
	const reasons = rejected.map(({ position, message }) => ({
		position,
		message: message.replace(/^[a-z]+(?:_[a-z]+)+: /u, "").replace(/(?:; |\. )[\s\S]*$/u, ""),
	}));
	return rejectedTaskLines(reasons, " refused");
}

/** A dispatch plan as its headline reads it: the shape, who runs, and the one task they share, if any. */
interface DispatchPlanHeadlineFacts {
	topology: string;
	/** `refusedTaskLines` of the tasks the call named and the plan leaves out. */
	refused?: ReadonlyArray<string>;
	/** `label` is the council label or role the plan gives a worker, when it has one. */
	members: ReadonlyArray<{ label: string | null; agent: string }>;
	sharedTask: string | null;
	winnerConfirmation?: {
		branch: string;
		candidate: number;
		destination: string | null;
		mergeMode: string | null;
		subject: string | null;
	};
}

const JUDGE_LABEL = /^judge(?:#\d+)?$/u;

export function dispatchPlanAct(plan: DispatchPlanHeadlineFacts | null): string {
	if (plan?.winnerConfirmation !== undefined) return "to land a winning branch";
	const n = plan?.members.length ?? 1;
	const j = plan?.topology === "compete" ? plan.members.filter((m) => m.label && JUDGE_LABEL.test(m.label)).length : 0;
	if (j > 0) {
		const c = n - j || n;
		return `to start ${c} candidate${c === 1 ? "" : "s"} and ${j === 1 ? "a judge" : `${j} judges`}`;
	}
	return n > 1 ? `to start ${n} workers` : "to start a worker";
}

/** What `/poll` opens every ballot's task with; a poll runs as a council, so this is what tells the two apart. */
export const POLL_TASK_LEAD = "Opinion poll: ";
/** The first words of what a poll's task tells the participant, after the question. */
export const POLL_DIRECTIVE_OPENING = "You are one of its participants.";
/** The first line of every vote member's ballot directive, after the task the council was given. */
export const COUNCIL_VOTE_DIRECTIVE_OPENING =
	"This council round is a vote. Do the work the task asks for, then cast one ballot on it.";

/** What a person calls a council run, from the task its members got or from the group id that starts with this word. */
export function councilWord(taskOrGroup: string): "poll" | "council" {
	return taskOrGroup.startsWith(POLL_TASK_LEAD) || taskOrGroup.startsWith("poll-") ? "poll" : "council";
}

/** What a council or a poll was asked, without what PanCode tells its members after it. */
export function councilQuestion(task: string): string {
	const poll = task.startsWith(POLL_TASK_LEAD);
	const asked = poll ? task.slice(POLL_TASK_LEAD.length) : task;
	const told = poll ? POLL_DIRECTIVE_OPENING : COUNCIL_VOTE_DIRECTIVE_OPENING;
	const at = asked.indexOf(told);
	if (at > 0) return asked.slice(0, at).trimEnd();
	// A preview can end inside those words. On one line, where a sentence may start like them, one word is no proof.
	for (let shown = told.length - 1; shown > 0; shown -= 1) {
		const before = asked.slice(0, -shown - 1);
		if (asked.endsWith(`${told.slice(0, shown)}…`) && (before.endsWith("\n") || (shown > 5 && before.endsWith(" "))))
			return before.trimEnd();
	}
	return asked;
}

/**
 * One sentence for what a dispatch plan does, where a card names the call: the terminal card's target, and the ACP
 * ask's title the GUI shows as its heading, target and announcement. A shared task is named in it, because the card
 * pins this sentence beside the answer keys and a council card must say what the council would be asked.
 */
export function dispatchPlanHeadline(plan: DispatchPlanHeadlineFacts): string {
	return [dispatchPlanShape(plan), ...(plan.refused ?? [])].join("; ");
}

function dispatchPlanShape(plan: DispatchPlanHeadlineFacts): string {
	if (plan.winnerConfirmation !== undefined) {
		const c = plan.winnerConfirmation;
		return `Land ${c.branch} onto ${c.destination ?? "current branch"} (${c.mergeMode ?? "merge"})${c.subject ? `: ${c.subject}` : ""}`;
	}
	const count = plan.members.length;
	const workers = `${count} ${count === 1 ? "worker" : "workers"}`;
	const labels = plan.members.map((member) => member.label ?? member.agent).join(", ");
	const word = councilWord(plan.sharedTask ?? "") === "poll" ? "Poll" : "Council";
	const task = plan.sharedTask === null ? null : councilQuestion(plan.sharedTask);
	switch (plan.topology) {
		case "council":
			return `${word} of ${count} (${labels}) answers${task !== null ? `: ${task}` : " the same task"}`;
		case "compete": {
			const judges = plan.members.filter((m) => m.label !== null && JUDGE_LABEL.test(m.label));
			const on = task !== null ? `: ${task}` : " the same task";
			if (judges.length === 0) return `${workers} compete on${on}; you pick the result to keep`;
			const c = count - judges.length || count;
			const by = judges.map((j) => j.label ?? j.agent).join(", ");
			return `${c} candidate${c === 1 ? " competes" : "s compete"} on${on}; ${by} picks, you confirm`;
		}
		case "sequential":
			return `${workers} run one after another, stopping at the first failed one`;
		case "pipeline":
			return `${workers} run as a pipeline, each taking the last one's result`;
		case "review":
			return "A worker runs and a reviewer checks its result";
		case "detached":
			return `${workers} start in the background`;
		default:
			return `${workers} run in parallel`;
	}
}

/** The effect row of a command PanCode cannot read, on the terminal and the GUI card alike. */
export const UNREAD_COMMAND_EFFECT =
	"PanCode cannot tell what this command changes. Read the command before you allow it.";

/** Each decision tier's label, as the card's identity and the ACP `tierLabel` carry it. */
export const DECISION_TIER_LABELS = {
	conversation: "Conversational answer",
	workspace: "Workspace authority",
	outward: "Outward consequence",
	"safety-net": "Safety-net confirmation",
	system: "System change",
	worker: "Worker escalation",
} as const;

/** What a worker's ask means for its run, on every worker card. */
export const WORKER_ASK_CONSEQUENCE =
	"A dispatched worker is parked until you answer or its window runs out. This run remembers a denial of exactly this call, and never an approval; other runs are unaffected.";

/** The session test-runner consent's tier label: approving it covers later runs, so it is not a plain safety net. */
export const SESSION_CODE_CONSENT_TIER_LABEL = "Test runner consent";

export function decisionTierLabel(tier: string): string {
	return (DECISION_TIER_LABELS as Readonly<Record<string, string>>)[tier] ?? tier;
}

const REVERSIBILITY_WORDS: Readonly<Record<string, string>> = {
	reversible: "reversible",
	limited: "not guaranteed",
	unknown: "unknown, treat as permanent",
};

/** Whether a call can be undone, in the words of the card's undo row. */
export function reversibilityWords(reversibility: string): string {
	return REVERSIBILITY_WORDS[reversibility] ?? reversibility;
}

/**
 * Who may discharge a worker's ask, lower case to follow a row label. `authority` is the grant the ask carries; none
 * means worker approvals are set to Ask me. `fromJudge` marks an ask the safety judge passed on because git hooks
 * changed.
 */
export function workerAuthorityWords(
	authority: "main" | "operator" | undefined,
	forwardedByMain: boolean,
	fromJudge: boolean,
): string {
	if (authority === undefined) {
		return "yours alone. Worker approvals are set to Ask me, so the main agent cannot answer this for you.";
	}
	if (authority === "operator")
		return "operator only. This rail is not the main agent's to grant; your answer decides it.";
	if (fromJudge) return "yours alone. Git hooks changed, so the safety judge does not decide this call.";
	return forwardedByMain
		? "the main agent approved this worker request and, below yolo, asks you to decide."
		: "the main agent may decide this ordinary worker request.";
}

/**
 * What an unanswered ask does when its window ends. The terminal denies a main call and the turn continues
 * (`safety.unattendedAfterMs`); the GUI's own budget stops the turn (`PERMISSION_TIMERS` in its ACP server); a
 * worker ask applies the worker's fallback on either surface.
 */
type UnansweredOutcome = "deny-continue" | "stop-turn" | "worker-deny" | "worker-fail";

const UNANSWERED_WORDS: Readonly<Record<UnansweredOutcome, string>> = {
	"deny-continue": "denies this call and PanCode continues without it",
	"stop-turn": "stops this turn; the call does not run",
	"worker-deny": "denies this call; the worker carries on without it",
	"worker-fail": "denies this call and fails the worker run",
};

/** The countdown sentence every approval card prints; `left` is the time remaining in the surface's own clock. */
export function unansweredWords(left: string, outcome: UnansweredOutcome): string {
	return `No answer in ${left} ${UNANSWERED_WORDS[outcome]}.`;
}
