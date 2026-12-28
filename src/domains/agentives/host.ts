// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A collective's life on the host writer (`writer-registry.ts`): dispatch opens a collective, admits each attempt as a
 * seat, records how the attempt ended and the broker outcomes for it, and closes the collective. Every fact here is
 * decided by a host authority (dispatch admission, the attempt lifecycle, the scheduler, the grant broker) and appended
 * with `record`; the only proposals are the ones `AgentLedger.propose` admits.
 */
import { canonicalJson } from "../../core/canonical-json.js";
import { sha256Hex } from "../../core/hash.js";
import { withoutRepositoryEnv } from "../../core/internal-git.js";
import { gitExecFileAsync, gitSpawn } from "../../core/internal-git-run.js";
import { dropHostTerminalEnv, TOOL_SESSION_SPAWN } from "../../core/tool-env-controls.js";
import type { BodyOf, LedgerTaskDef } from "../../lib/worker-wire/agentives.js";
import { LEDGER_ENTRY_MAX_BYTES, LEDGER_VERDICT_MAX_SCORES } from "../../lib/worker-wire/agentives.js";
import type { LedgerReader } from "./audience.js";
import { renderCollectiveBoard } from "./contests.js";
import { createSubmissionDiffDigester, type SubmissionRecord } from "./derivation.js";
import type { CollectiveView, GrantView } from "./fold.js";
import { foldLedger, grantOpen } from "./fold.js";
import type { AgentLedger, LedgerIngress } from "./ledger.js";
import { AgentLedgerError } from "./store.js";
import type { WorkerLedgerPage } from "./view.js";
import { workerPage } from "./view.js";
import { heldLedger, hostLedger, readCollective, readLedgerSource, releaseHostLedger } from "./writer-registry.js";

const GRAPH_EDIT_MAX_TASKS = 64;
/** Headroom for the outer LedgerEntry + `graph.revise` envelope around `add` items. */
const GRAPH_EDIT_ADD_MAX_BYTES = LEDGER_ENTRY_MAX_BYTES - 512;

interface PeerTask {
	title: string;
	/** The task's brief text; the ledger keeps its digest, the run record keeps the text. */
	brief: string;
	writes?: ReadonlyArray<string>;
	/** Indexes of tasks in the same open that this one takes its input from. */
	dependsOn?: ReadonlyArray<number>;
}

export interface PeerCollective {
	ledger: string;
	collective: string;
	/** One task id per requested task, in order. */
	tasks: string[];
}

interface OpenPeerCollectiveInput {
	ledger: string;
	/** Who opened it, for the record: a tool call, a plan, a detached batch. */
	origin: string;
	tasks: ReadonlyArray<PeerTask>;
	/** How many seats may write at once; every seat by default. */
	writers?: number;
	plan?: string;
	isolation?: "enforced" | "unenforced";
	root?: BodyOf<"collective.open">["root"];
	resumes?: BodyOf<"collective.open">["resumes"];
	envelope?: Pick<BodyOf<"collective.open">["limits"], "deadlineAt" | "tokens" | "runs">;
}

export function oneLine(value: string, max: number): string {
	const text = value.replace(/\s+/gu, " ").trim();
	const clipped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
	return clipped.length > 0 ? clipped : "untitled";
}

type CollectivePolicy = Pick<BodyOf<"collective.open">, "form" | "audience" | "carry" | "failure" | "settle"> & {
	/** How many members run at once. */
	workers: number;
};

/** Validate before opening the collective: a later graph edit cannot roll back an earlier one. */
function resolveTaskGraph(tasks: ReadonlyArray<PeerTask>): { dependsOn: number[][]; topoOrder: number[] } {
	const count = tasks.length;
	const dependsOn = Array.from(tasks, (task, index) => {
		if (task === undefined) throw new AgentLedgerError("refused", `missing task ${index}`);
		return [...new Set(task.dependsOn)];
	});
	const dependents: number[][] = Array.from({ length: count }, () => []);
	const inDegree = dependsOn.map((deps) => deps.length);
	const topoOrder: number[] = [];
	for (const [index, deps] of dependsOn.entries()) {
		if (deps.length === 0) topoOrder.push(index);
		for (const at of deps) {
			if (!Number.isInteger(at) || at < 0 || at >= count) {
				throw new AgentLedgerError("refused", `task ${index} depends on missing task ${String(at)}`);
			}
			(dependents[at] as number[]).push(index);
		}
	}
	for (let head = 0; head < topoOrder.length; head += 1) {
		const upstream = topoOrder[head] as number;
		for (const next of dependents[upstream] ?? []) {
			const remaining = (inDegree[next] ?? 0) - 1;
			inDegree[next] = remaining;
			if (remaining === 0) topoOrder.push(next);
		}
	}
	if (topoOrder.length !== count) throw new AgentLedgerError("refused", "collective tasks form a dependency cycle");
	return { dependsOn, topoOrder };
}

interface IndexedGraphAdd {
	index: number;
	entry: { task: string; def: LedgerTaskDef };
	bytes: number;
}

function chunkGraphAdd(items: ReadonlyArray<IndexedGraphAdd>): IndexedGraphAdd[][] {
	const chunks: IndexedGraphAdd[][] = [];
	let chunk: IndexedGraphAdd[] = [];
	let bytes = 0;
	for (const item of items) {
		if (chunk.length > 0 && (chunk.length >= GRAPH_EDIT_MAX_TASKS || bytes + item.bytes > GRAPH_EDIT_ADD_MAX_BYTES)) {
			chunks.push(chunk);
			chunk = [];
			bytes = 0;
		}
		bytes += item.bytes + 1;
		chunk.push(item);
	}
	if (chunk.length > 0) chunks.push(chunk);
	return chunks;
}

function chunksHaveForwardCrossEdge(
	chunks: ReadonlyArray<ReadonlyArray<IndexedGraphAdd>>,
	dependsOn: ReadonlyArray<ReadonlyArray<number>>,
): boolean {
	// In declaration order, each edit can refer to its own tasks and the entire prefix before it.
	let end = 0;
	for (const chunk of chunks) {
		end += chunk.length;
		if (chunk.some(({ index }) => dependsOn[index]?.some((dep) => dep >= end))) return true;
	}
	return false;
}

/**
 * Open one peers collective: everyone reads everything, a failed member does not stop the rest, and the collective
 * settles when every task has.
 */
export function openPeerCollective(input: OpenPeerCollectiveInput): Promise<PeerCollective> {
	const workers = Math.max(1, input.tasks.length);
	return openCollective({
		...input,
		policy: { form: "peers", audience: "all", carry: "none", failure: "continue", settle: { kind: "all" }, workers },
	});
}

/**
 * Open one collective and its initial graph. The host records every form this way; only a peers collective's members
 * read the board, so a serialized or competing form's facts stay with the host and the operator (spec 13 F1).
 */
export async function openCollective(
	input: OpenPeerCollectiveInput & { policy: CollectivePolicy },
): Promise<PeerCollective> {
	const { dependsOn, topoOrder } = resolveTaskGraph(input.tasks);
	const ledger = await hostLedger(input.ledger);
	try {
		const collective = ledger.nextCollectiveId();
		const { workers: requested, ...policy } = input.policy;
		const workers = Math.max(1, requested);
		ledger.record({
			collective,
			body: {
				kind: "collective.open",
				...policy,
				limits: {
					workers,
					writers: Math.min(workers, Math.max(0, input.writers ?? workers)),
					...(input.envelope ?? {}),
				},
				origin: oneLine(input.origin, 200),
				...(input.plan === undefined ? {} : { plan: input.plan }),
				isolation: input.isolation ?? "unenforced",
				...(input.root === undefined ? {} : { root: input.root }),
				...(input.resumes === undefined ? {} : { resumes: input.resumes }),
			},
		});
		const ids = ledger.nextTaskIds(input.tasks.length);
		const items: IndexedGraphAdd[] = input.tasks.map((task, index) => {
			const def: LedgerTaskDef = {
				title: oneLine(task.title, 200),
				dependsOn: (dependsOn[index] ?? []).map((at) => ids[at] as string),
				writes: (task.writes ?? []).slice(0, 8).map((path) => oneLine(path, 200)),
				brief: sha256Hex(task.brief),
			};
			const entry = { task: ids[index] as string, def };
			return { index, entry, bytes: Buffer.byteLength(canonicalJson(entry)) };
		});
		const declaredChunks = chunkGraphAdd(items);
		const chunks = chunksHaveForwardCrossEdge(declaredChunks, dependsOn)
			? chunkGraphAdd(topoOrder.map((index) => items[index] as IndexedGraphAdd))
			: declaredChunks;
		for (const chunk of chunks) {
			ledger.record({
				collective,
				body: {
					kind: "graph.revise",
					add: chunk.map((item) => item.entry),
					revise: [],
					cancel: [],
					rewire: [],
				},
			});
		}
		// Flush before any worker spawns so a kill at any moment leaves a durable collective header and graph.
		await ledger.flush();
		return { ledger: input.ledger, collective, tasks: ids };
	} catch (error) {
		await releaseHostLedger(input.ledger).catch(() => {
			// Best-effort writer release after openCollective fails; the original error is rethrown.
		});
		throw error;
	}
}

/** A collective member's place on the ledger, as dispatch threads it onto a request. */
export interface LedgerSeatRef {
	id: string;
	collective: string;
	task: string;
	/** Pre-assigned member seat (e.g. a contest slot seat `m1`); when omitted, the next free seat is allocated. */
	member?: string;
	/** 1-based slot index for a contested task (`competitors` / `slot` audience). */
	slot?: number;
}

/** Give an attempt its seat before it spawns. The member id goes into the worker's spec. */
export function assignSeat(ledger: AgentLedger, ref: LedgerSeatRef): { member: string; attempt: string } {
	const view = ledger.collective(ref.collective);
	// A seat survives its task's retries (spec 1): a retry takes a seat of the task none of whose attempts is still live.
	const free = view?.members.find(
		(seat) => !seat.live && view.attempts.some((attempt) => attempt.member === seat.id && attempt.task === ref.task),
	);
	const member = ref.member ?? free?.id ?? ledger.nextSeat(ref.collective);
	const attempt = `a${(view?.attempts.length ?? 0) + 1}`;
	ledger.record({
		collective: ref.collective,
		task: ref.task,
		body: { kind: "task.assign", member, attempt, ...(ref.slot === undefined ? {} : { slot: ref.slot }) },
	});
	return { member, attempt };
}

export type SeatJoin = Omit<BodyOf<"member.join">, "kind">;

/** Record the seat's run once it has one; from here the member may propose. Returns the ingress its posts arrive by. */
export function joinSeat(ledger: AgentLedger, collective: string, join: SeatJoin): LedgerIngress {
	ledger.record({ collective, body: { kind: "member.join", ...join } });
	return {
		principal: "member",
		collective,
		member: join.member,
		attempt: join.attempt,
		run: join.run,
		host: join.host,
	};
}

export type AttemptEnd = Omit<BodyOf<"attempt.end">, "kind">;

/** How the attempt ended. Its posts stop being admitted from here. */
export function endSeat(ledger: AgentLedger, collective: string, end: AttemptEnd): void {
	const view = ledger.collective(collective);
	if (view === undefined || view.close !== undefined) return;
	if (view.attempts.some((attempt) => attempt.id === end.attempt && attempt.end !== undefined)) return;
	ledger.record({ collective, body: { kind: "attempt.end", ...end } });
}

/** Where a run's grants go: the seat its run registry row names (spec 7.1, locator). */
interface LedgerSeat {
	ledger: string;
	collective: string;
	member: string;
}

export type GrantFact = Omit<BodyOf<"grant">, "kind" | "member">;

/**
 * Record a broker outcome for a seat on the writer this process already holds (D4). The broker stays the authority;
 * this is its public record, so a ledger this process does not hold, a closed collective, a repeat of the state the
 * ledger already shows, or a request the ledger already shows settled is left as it is. Returns whether it appended.
 */
export function recordGrant(seat: LedgerSeat, fact: GrantFact): boolean {
	const ledger = heldLedger(seat.ledger);
	if (ledger === undefined || ledger.state !== "open") return false;
	const view = ledger.collective(seat.collective);
	if (view === undefined || view.close !== undefined) return false;
	const known = view.grants.find((grant) => grant.request === fact.request);
	if (known !== undefined && (known.state === fact.state || !grantOpen(known))) return false;
	ledger.record({
		collective: seat.collective,
		body: {
			kind: "grant",
			member: seat.member,
			request: fact.request,
			tool: oneLine(fact.tool, 128),
			actionClass: oneLine(fact.actionClass, 64),
			state: fact.state,
		},
	});
	return true;
}

/** One collective's grants as its ledger records them, from this process's writer or the files. */
export function collectiveGrants(ledgerId: string, collective: string): GrantView[] {
	return readCollective(ledgerId, collective)?.grants ?? [];
}

export type SubmissionFact = Omit<SubmissionRecord, "id" | "seq" | "member">;
type SubmissionGitFacts = Pick<SubmissionRecord, "tree" | "patch" | "hunks">;

async function runSubmissionGitRevParse(cwd: string, rev: string): Promise<string> {
	return (
		await gitExecFileAsync(["-C", cwd, "rev-parse", "--verify", rev], {
			encoding: "utf8",
			timeout: 30_000,
			...TOOL_SESSION_SPAWN,
			env: dropHostTerminalEnv(withoutRepositoryEnv()),
		})
	).stdout.trim();
}

async function streamSubmissionDiffDigest(
	gitCwd: string,
	base: string,
	commit: string,
): Promise<{ patch: string; hunks: string[] }> {
	const child = gitSpawn(
		[
			"-C",
			gitCwd,
			"diff",
			"-U0",
			"--full-index",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--src-prefix=a/",
			"--dst-prefix=b/",
			`${base}..${commit}`,
		],
		{
			stdio: ["ignore", "pipe", "pipe"],
			...TOOL_SESSION_SPAWN,
			env: dropHostTerminalEnv(withoutRepositoryEnv()),
		},
	);
	const { stdout, stderr: stderrStream } = child;
	if (stdout === null || stderrStream === null) throw new Error("git diff stdio unavailable");
	const digester = createSubmissionDiffDigester();
	let tail = "";
	let stderr = "";
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, 30_000);
	stdout.setEncoding("latin1");
	stderrStream.setEncoding("utf8");
	stdout.on("data", (chunk: string) => {
		let start = 0;
		for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", start)) {
			digester.pushLine(tail + chunk.slice(start, nl));
			tail = "";
			start = nl + 1;
		}
		tail += chunk.slice(start);
	});
	stderrStream.on("data", (chunk: string) => {
		if (stderr.length < 4096) stderr += chunk;
	});
	try {
		await new Promise<void>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (code, signal) => {
				if (timedOut) reject(new Error("git diff timed out after 30000ms"));
				else if (code === 0) resolve();
				else reject(new Error(`git diff failed (${signal ?? code}): ${stderr.trim()}`));
			});
		});
	} finally {
		clearTimeout(timer);
	}
	if (tail.length > 0) digester.pushLine(tail);
	return digester.finish();
}

/**
 * Compute tree, verbatim patch id and bounded hunk digests for `base..commit`.
 * Returns `null` when `commit` and `base` share the same tree (an empty artifact).
 */
export async function submissionGitFacts(
	gitCwd: string,
	base: string,
	commit: string,
): Promise<SubmissionGitFacts | null> {
	const [tree, baseTree] = await Promise.all([
		runSubmissionGitRevParse(gitCwd, `${commit}^{tree}`),
		runSubmissionGitRevParse(gitCwd, `${base}^{tree}`),
	]);
	if (tree === baseTree) return null;
	return { tree, ...(await streamSubmissionDiffDigest(gitCwd, base, commit)) };
}

/** Summarize declared host verification checks as submission check `{ id, status }`. */
export function submissionCheckSummary(
	hv: { status: string; checks: ReadonlyArray<{ check: string }> } | undefined,
): SubmissionFact["check"] {
	if (hv === undefined || hv.checks.length === 0) return undefined;
	const ids = hv.checks.map((c) => c.check).join(",");
	const status =
		hv.status === "verified" ? "passed" : hv.status === "skipped" || hv.status === "unavailable" ? "skipped" : "failed";
	return { id: ids.slice(0, 128), status };
}

/** Record a host-stamped worktree submission for one member on an open collective. */
export function recordSubmission(
	seat: Omit<LedgerSeat, "ledger"> & { ledger: string | AgentLedger },
	fact: SubmissionFact,
): string | null {
	const ledger = typeof seat.ledger === "string" ? heldLedger(seat.ledger) : seat.ledger;
	if (ledger === undefined || ledger.state !== "open") return null;
	const view = ledger.collective(seat.collective);
	if (view === undefined || view.close !== undefined) return null;
	return ledger.record({
		collective: seat.collective,
		body: { kind: "submission", member: seat.member, ...fact },
	}).id;
}

export function recordVerdict(
	ref: { ledger: string; collective: string; task?: string },
	fact: Omit<BodyOf<"verdict">, "kind">,
): string | null {
	const ledger = heldLedger(ref.ledger);
	if (ledger?.state !== "open" || ledger.collective(ref.collective)?.close !== undefined) return null;
	return ledger.record({
		collective: ref.collective,
		...(ref.task ? { task: ref.task } : {}),
		body: { kind: "verdict", ...fact },
	}).id;
}

export function recordDecision(
	ref: { ledger: string; collective: string },
	verdictId: string,
	act: BodyOf<"decision">["act"],
): string | null {
	const ledger = heldLedger(ref.ledger);
	if (ledger?.state !== "open" || ledger.collective(ref.collective)?.close !== undefined) return null;
	return ledger.record({ collective: ref.collective, refs: [verdictId], body: { kind: "decision", act } }).id;
}

const HEX_64_DIGEST = /^[0-9a-f]{64}$/;
const digest64 = (v: string | undefined, fb: string) => {
	const s = v?.startsWith("sha256:") ? v.slice(7) : v;
	return s && HEX_64_DIGEST.test(s) ? s : sha256Hex(fb);
};

/** Open per-slot peer collectives under one `competitors` root when `teamSize > 1`. */
export async function openSlotTeamCollectives(input: {
	ledger: string;
	origin: string;
	root: string;
	candidates: number;
	teamSize: number;
	title: string;
	writes?: ReadonlyArray<string>;
	plan?: string;
	isolation: "enforced" | "unenforced";
	envelope?: Pick<BodyOf<"collective.open">["limits"], "deadlineAt" | "tokens" | "runs">;
}): Promise<Map<number, PeerCollective>> {
	const teams = new Map<number, PeerCollective>();
	if (input.teamSize <= 1) return teams;
	const n = Math.max(1, input.candidates);
	const lim = input.envelope;
	const env = lim && {
		...(lim.deadlineAt !== undefined ? { deadlineAt: lim.deadlineAt } : {}),
		...(lim.tokens !== undefined ? { tokens: Math.floor(lim.tokens / n) } : {}),
		...(lim.runs !== undefined ? { runs: Math.floor(lim.runs / n) } : {}),
	};
	for (let slot = 1; slot <= input.candidates; slot += 1) {
		const tasks = Array.from({ length: input.teamSize }, (_, m) => ({
			title: `${input.title} (slot ${slot} member ${m + 1})`,
			brief: input.title,
			...(input.writes ? { writes: input.writes } : {}),
		}));
		teams.set(
			slot,
			await openPeerCollective({
				ledger: input.ledger,
				origin: `${input.origin}:slot-${slot}`,
				root: input.root,
				...(input.plan ? { plan: input.plan } : {}),
				isolation: input.isolation,
				...(env ? { envelope: env } : {}),
				tasks,
			}),
		);
	}
	return teams;
}

/** Render a competitors collective along with any per-slot team collectives linked by its root. */
export function renderCompetitorsBoard(
	ref: { ledger: string; collective: string } | null,
	isolation: "enforced" | "unenforced",
): string | null {
	const view = ref ? readCollective(ref.ledger, ref.collective) : undefined;
	if (!view || !ref) return null;
	const r = view.policy.root;
	const teams = r
		? foldLedger(readLedgerSource(ref.ledger).entries).collectives.filter(
				(c) => c.id !== view.id && c.policy.form === "peers" && c.policy.root === r,
			)
		: [];
	return renderCollectiveBoard(view, isolation, teams);
}

/** Record a compete verdict on an open collective, normalizing digest and bounded score fields. */
export function recordCompeteVerdict(
	ref: { ledger: string; collective: string } | null,
	input: {
		outcome: "winner" | "no-winner" | "exhausted";
		decisionId: string;
		packet: string;
		winner?: { index: number; member?: number };
		scores?: ReadonlyArray<{
			slot: number;
			member?: number;
			check: string;
			metric: string;
			value: number;
			receipt: string;
		}>;
	},
): string | null {
	if (!ref) return null;
	const scores = input.scores?.length
		? input.scores.slice(0, LEDGER_VERDICT_MAX_SCORES).map((e) => ({
				member: `m${e.slot}`,
				...(e.member !== undefined ? { teamMember: e.member } : {}),
				check: oneLine(e.check, 256),
				metric: oneLine(e.metric, 200),
				value: e.value,
				receipt: digest64(e.receipt, `${e.slot}:${e.member ?? 0}:${e.check}:${e.metric}:${e.value}`),
			}))
		: undefined;
	return recordVerdict(ref, {
		outcome: input.outcome,
		cycle: 1,
		decision: oneLine(input.decisionId, 200),
		packet: digest64(input.packet, input.decisionId),
		...(input.outcome === "winner" && input.winner ? { winner: `m${input.winner.index}` } : {}),
		...(input.outcome === "winner" && input.winner?.member !== undefined ? { winnerMember: input.winner.member } : {}),
		...(scores ? { scores } : {}),
	});
}

/** Record an already-settled candidate attempt when the worker ran without a direct seat on this collective. */
export function recordSettledCandidateSeat(
	ref: { ledger: string; collective: string },
	task: string | undefined,
	slot: number,
	run: {
		runId: string;
		agentId: string;
		host?: { id: string };
		connectionId?: string;
		wireModelId?: string;
		outcome: BodyOf<"attempt.end">["outcome"];
		evidence?: string | null | undefined;
	},
): void {
	const ledger = heldLedger(ref.ledger);
	const view = ledger?.collective(ref.collective);
	const targetTask = task ?? view?.tasks[0]?.id;
	const member = `m${slot}`;
	if (
		!ledger ||
		!view ||
		view.close ||
		!targetTask ||
		view.attempts.some((a) => a.member === member && a.run === run.runId)
	)
		return;
	const { attempt } = assignSeat(ledger, { id: ref.ledger, collective: ref.collective, task: targetTask, member, slot });
	joinSeat(ledger, ref.collective, {
		member,
		attempt,
		run: run.runId,
		agent: oneLine(run.agentId || "candidate", 200),
		role: "candidate",
		host: oneLine(run.host?.id ?? "local", 128),
		route: { connection: oneLine(run.connectionId ?? "default", 200), model: oneLine(run.wireModelId ?? "default", 200) },
		capabilities: { hostFacts: true, readBoard: false, propose: false, peerData: false, directive: false, abort: true },
	});
	endSeat(ledger, ref.collective, {
		member,
		attempt,
		run: run.runId,
		outcome: run.outcome,
		...(run.evidence ? { evidence: oneLine(run.evidence, 400) } : {}),
	});
}

/** Record tasks the collective will not run, e.g. the steps after a halted pipeline's failure. */
export function skipTasks(
	ledgerId: string,
	collective: string,
	tasks: ReadonlyArray<string>,
	reason: BodyOf<"task.skip">["reason"],
): void {
	const ledger = heldLedger(ledgerId);
	const view = ledger?.collective(collective);
	if (ledger === undefined || view === undefined || view.close !== undefined) return;
	for (const task of tasks) {
		const state = view.tasks.find((candidate) => candidate.id === task)?.state;
		if (state === "pending" || state === "ready")
			ledger.record({ collective, task, body: { kind: "task.skip", reason } });
	}
}

function closeOutcome(view: CollectiveView, canceled: boolean): BodyOf<"collective.close">["outcome"] {
	if (canceled) return "canceled";
	if (view.policy.origin.startsWith("review:"))
		return view.verdicts.at(-1)?.outcome === "passed" ? "succeeded" : "failed";
	if (view.policy.form === "competitors") {
		if (view.verdicts.length > 0) return view.verdicts.at(-1)?.outcome === "winner" ? "succeeded" : "failed";
		return view.attempts.some((attempt) => attempt.end?.outcome === "succeeded") ? "succeeded" : "failed";
	}
	const ends = view.attempts.flatMap((attempt) => (attempt.end === undefined ? [] : [attempt.end.outcome]));
	const won = view.tasks.filter((task) =>
		view.attempts.some((attempt) => attempt.task === task.id && attempt.end?.outcome === "succeeded"),
	).length;
	if (won === view.tasks.length && ends.length > 0) return "succeeded";
	return won === 0 ? "failed" : "partial";
}

/** The completion manifest: each task in order, its attempts and how each ended. */
function completionManifest(view: CollectiveView): string {
	return sha256Hex(
		canonicalJson({
			collective: view.id,
			tasks: view.tasks.map((task) => ({
				task: task.id,
				rev: task.rev,
				state: task.state,
				attempts: view.attempts
					.filter((attempt) => attempt.task === task.id)
					.map((attempt) => ({
						attempt: attempt.id,
						member: attempt.member,
						run: attempt.run ?? null,
						outcome: attempt.end?.outcome ?? null,
						settlement: attempt.end?.settlement ?? null,
						...(attempt.end?.command === undefined ? {} : { command: attempt.end.command }),
					})),
			})),
		}),
	);
}

/** An outcome the closer decides, overriding the one the attempts imply, with why. */
type CloseVerdict = Pick<BodyOf<"collective.close">, "outcome"> & { reason: string };

/**
 * Close a collective once its work settled, ending any attempt that never reported as abandoned. Closing an already
 * closed collective is a no-op. The writer is released when it holds no open collective.
 */
export async function closeCollective(
	ledgerId: string,
	collective: string,
	canceled = false,
	verdict?: CloseVerdict,
	envelope?: BodyOf<"collective.close">["envelope"],
): Promise<void> {
	const ledger = await hostLedger(ledgerId);
	try {
		const view = ledger.collective(collective);
		if (view === undefined || view.close !== undefined || ledger.state !== "open") return;
		// The call that would have admitted a member's graph.propose has ended, so main's silence is its refusal.
		for (const proposal of view.board.proposals) {
			if (proposal.status !== "pending") continue;
			const lapsed = ledger.propose(
				{ principal: "main" },
				{
					collective,
					refs: [proposal.id],
					body: { kind: "review", passed: false, evidence: "collective closed before main decided" },
				},
			);
			if (!lapsed.ok) throw new Error(`proposal ${proposal.id} could not lapse: ${lapsed.reason}`);
		}
		// Nothing decides or runs a request once its collective closes, so the ledger may not leave one open. A broker
		// that outlived its run already recorded the end; this covers a host that died first.
		for (const grant of view.grants) {
			if (!grantOpen(grant)) continue;
			const { entry: _, ...open } = grant;
			ledger.record({
				collective,
				body: { kind: "grant", ...open, state: grant.state === "pending" ? "revoked" : "failed" },
			});
		}
		for (const attempt of view.attempts) {
			if (attempt.end !== undefined) continue;
			ledger.record({
				collective,
				body: {
					kind: "attempt.end",
					member: attempt.member,
					attempt: attempt.id,
					...(attempt.run === undefined ? { noRun: "cancelled-before-spawn" as const } : { run: attempt.run }),
					outcome: "abandoned",
				},
			});
		}
		const settled = ledger.collective(collective) ?? view;
		ledger.record({
			collective,
			body: {
				kind: "collective.close",
				outcome: verdict?.outcome ?? closeOutcome(settled, canceled),
				manifest: completionManifest(settled),
				...(verdict === undefined ? {} : { reason: verdict.reason }),
				...(envelope === undefined ? {} : { envelope }),
			},
		});
	} finally {
		await ledger.flush();
		await releaseHostLedger(ledgerId);
	}
}

/** A member's pages for the worker wire, read from this process's writer at call time. */
export function memberPageSource(
	ledger: AgentLedger,
	reader: Extract<LedgerReader, { role: "member" }>,
): (after: number) => WorkerLedgerPage {
	return (after) => workerPage(ledger.source, reader, after);
}
