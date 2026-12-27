// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile, stat } from "node:fs/promises";
import { EXIT_CODES } from "../core/exit-codes.js";
import { pancodeDataDir, pancodeStateDir } from "../core/xdg.js";
import { claimSealReader, claimsProjectRoot, readClaims } from "../domains/claims/index.js";
import { inspectRunFlowProvenance } from "../domains/evidence/index.js";
import {
	approveMemoryRecord,
	type ClearedMemoryRegressions,
	canonicalMemoryRepositoryIdentity,
	checkoutWithholding,
	clearScratchpadEntries,
	consolidateMemory,
	exportScratchpadEntries,
	type ForgetOutcome,
	type ForgetRequest,
	forgetMemory,
	listScratchpadEntries,
	loadMemoryStore,
	type MemoryConsolidation,
	type MemoryDecision,
	type MemoryRecord,
	type MemoryScopeSelection,
	memoryAgentIdentity,
	memoryRuntimeIdentity,
	memoryStatus,
	memoryStorePath,
	OPERATOR_SECRET_REFUSAL,
	OPERATOR_STATEMENT_MAX_CHARS,
	operatorStatementHoldsSecret,
	parseTaskMemoryHandoffSnapshot,
	proposeMemoryFromClaim,
	proposeMemoryFromEvidence,
	proposeMemoryPromotion,
	type ReviewedTaskMemoryHandoffSnapshot,
	readClearedMemoryRegressions,
	readMemoryDecisions,
	rejectMemoryRecord,
	type ScratchpadClearResult,
	type ScratchpadEntry,
	type TaskMemoryHandoffEntry,
	undoForget,
} from "../domains/memory/index.js";
import { memoryRevision } from "../domains/memory/promotion.js";
import { projectDeclaresFlowRules } from "../domains/safety/flow-policy-snapshot.js";
import { FLOW_RESTRICTION_ENTRY_TYPE } from "../domains/session/listing-scan.js";
import { openSession } from "../engine/session.js";
import { printError, printNote, printOk } from "./argv.js";
import { type CommandFlags, readCommand } from "./lib/flags.js";
import { helpRequested, leafSpec } from "./lib/help.js";
import { writeCliFailure } from "./lib/json-out.js";
import { leaves as memoryLeaves, type SCOPE_FLAGS } from "./specs/memory.js";

const HELP = `pancode ${leafSpec(memoryLeaves, "memory list").usage}
pancode ${leafSpec(memoryLeaves, "memory propose").usage}
pancode ${leafSpec(memoryLeaves, "memory promote").usage}
pancode ${leafSpec(memoryLeaves, "memory approve").usage}
pancode ${leafSpec(memoryLeaves, "memory reject").usage}
pancode ${leafSpec(memoryLeaves, "memory forget").usage}
pancode ${leafSpec(memoryLeaves, "memory undo").usage}
pancode ${leafSpec(memoryLeaves, "memory log").usage}
pancode ${leafSpec(memoryLeaves, "memory consolidate").usage}
pancode ${leafSpec(memoryLeaves, "memory scratchpad list").usage}
pancode ${leafSpec(memoryLeaves, "memory scratchpad export").usage}
pancode ${leafSpec(memoryLeaves, "memory scratchpad clear").usage}

Manage scoped, approved, evidence-linked local memory records.

Scope options:
  --scope repo --repository <canonical-absolute-path>
  --scope global --acknowledge-global
  --scope runtime --runtime <source-runtime-id>
  --scope agent --agent <source-agent-id>

Omit scope options from propose to preserve evidence-inferred scope. Promotion
always requires an explicit scope and creates unapproved records for review.

--from-claim proposes an unapproved repo record resting on one claim of the
project at the current directory (see pancode claims). If a later claim
with the same pinned conditions disagrees, the record gets a regression and
leaves the prompt until approved again.

list --approved-by keeps the approved records one approver let into the prompt:
guardian for lessons the memory gate approved automatically on execution
evidence, operator for the ones a person approved (a record approved before
approvals were stamped counts as the operator's, as the prompt reads it).
The text listing notes on stderr how many records wait for review. Both listings
note on stderr how many records the store set aside as invalid; --json also
lists them under "invalid" with their issues. Listing never moves them.

forget removes, schedules expiry for (--after 7d or bare days), or distills
(--into "<text>") one or more memory records with an audit entry in the
decisions journal. Default drops stay undoable for 30 days via memory undo;
--purge erases the record immediately with no undo.

log prints the append-only decisions journal (drops, expiries, merges,
distillations, approvals, rejections, undos).

consolidate runs the model-free hygiene pass over records for this checkout
(merging equal claims, demoting dead lessons, expiring stale undecided notes,
dropping evidence-free automatic notes). Operator decisions are never changed.
--distill also requests distillation proposals for review.

scratchpad manages the Panos-owned working scratchpad for the current confirmed
Git repository (separate from durable operator memory). list shows active
entries, export writes a safe JSON snapshot to stdout, and clear removes one
entry (--id or --key) or resets this repository's store (--yes).
`;

const SCRATCHPAD_HELP = `pancode ${leafSpec(memoryLeaves, "memory scratchpad list").usage}
pancode ${leafSpec(memoryLeaves, "memory scratchpad export").usage}
pancode ${leafSpec(memoryLeaves, "memory scratchpad clear").usage}

Manage the Panos-owned working scratchpad for the current confirmed Git repository.

list prints active scratchpad entries for this repository (--json for JSON).
export writes a safe JSON snapshot of active entries to stdout.
clear removes one entry (--id <id> or --key <key>) or resets this repository's
scratchpad store (--yes), including recovering from a corrupt store file.
`;

type MemoryApprover = "operator" | "guardian";
type ScopeFlags = CommandFlags<{ flags: typeof SCOPE_FLAGS }>;

const MAX_AFTER_DAYS = 3650;
const AFTER_UNITS_MS: Record<string, number> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 7 * 86_400_000,
};

/** Parse `--after` durations: `7d`, `24h`, `2w`, `30m`, or a positive integer number of days (`7`). */
function parseAfterDurationMs(raw: string): number | null {
	const match = /^\s*(\d+)\s*([mhdw])?\s*$/iu.exec(raw);
	if (match === null) return null;
	const amount = Number.parseInt(match[1] ?? "", 10);
	const unit = (match[2] ?? "d").toLowerCase();
	const unitMs = AFTER_UNITS_MS[unit];
	if (!Number.isSafeInteger(amount) || amount < 1 || unitMs === undefined) return null;
	const ms = amount * unitMs;
	if (!Number.isFinite(ms) || ms > MAX_AFTER_DAYS * 86_400_000) return null;
	return ms;
}

/** The flag that names each scope's owner. */
const SCOPE_OWNER = {
	repo: "repository",
	global: "acknowledge-global",
	runtime: "runtime",
	agent: "agent",
} as const satisfies Record<string, keyof ScopeFlags>;

/** What is wrong with the flags beside `--scope`: a scope takes its own and no other. */
function scopeFault(flags: ScopeFlags): string | null {
	if (flags.scope === undefined) return null;
	const owner = SCOPE_OWNER[flags.scope];
	if (flags[owner] === undefined) return `--scope ${flags.scope} requires --${owner}`;
	const stray = Object.values(SCOPE_OWNER).find((name) => name !== owner && flags[name] !== undefined);
	return stray === undefined ? null : `--scope ${flags.scope} does not go with --${stray}`;
}

export async function runMemoryCommand(args: ReadonlyArray<string>): Promise<number> {
	const [verb, ...rest] = args;
	if (verb === "scratchpad") return runMemoryScratchpadCommand(rest);
	if (helpRequested(args)) {
		process.stdout.write(HELP);
		return EXIT_CODES.success;
	}
	const read = <const P extends string>(path: P) => readCommand(leafSpec(memoryLeaves, path), rest, HELP);

	const dataDir = pancodeDataDir();
	try {
		if (verb === "list") {
			const command = read("memory list");
			if (typeof command === "number") return command;
			const { records: stored, invalid } = await loadMemoryStore(dataDir);
			const approvedBy = command.flags["approved-by"];
			const records = approvedBy === undefined ? stored : stored.filter((record) => memoryApprover(record) === approvedBy);
			const cleared = readClearedMemoryRegressions(dataDir);
			// An approved lesson whose cited command or span this checkout no longer holds is withheld from its prompts.
			const withheld = checkoutWithholding(process.cwd());
			// Records the validator set aside are absent from the listing; say so rather than look like data loss.
			if (invalid.length > 0)
				printNote(
					`${invalid.length} memory record${invalid.length === 1 ? "" : "s"} set aside as invalid: ${memoryStorePath(dataDir)}: ${invalid[0]?.issues[0] ?? "invalid record"}`,
				);
			if (command.flags.json)
				process.stdout.write(
					`${JSON.stringify({ records: records.map((record) => publicMemoryRecord(record, cleared, withheld(record))), invalid })}\n`,
				);
			else {
				const pending = stored.filter((record) => memoryStatus(record) === "proposed").length;
				if (pending > 0)
					printNote(
						`${pending} memory record${pending === 1 ? "" : "s"} pending review; pancode memory approve <id> or reject <id>`,
					);
				renderMemoryList(records, cleared, withheld);
			}
			return 0;
		}
		if (verb === "propose") {
			const command = read("memory propose");
			if (typeof command === "number") return command;
			const { flags } = command;
			const claimId = flags["from-claim"];
			if (claimId !== undefined) {
				if (flags.scope === undefined) return await proposeFromClaim(dataDir, claimId);
				return command.usageError("--from-claim takes no scope options; the record is scoped to the claim's repository");
			}
			const fault = scopeFault(flags);
			if (fault !== null) return command.usageError(fault);
			const evidenceId = flags["from-evidence"] as string;
			// The ledger row words and scopes the lesson; the run's sealed evidence carries its claims (#434).
			const { openRunRegistry } = await import("../domains/dispatch/state.js");
			const row = openRunRegistry().get(evidenceId);
			const selection = scopeSelection(flags);
			const flowRefusal = await evidenceFlowRefusal(
				evidenceId,
				selection?.scope === "repo" ? selection.repository.key : (row?.cwd ?? process.cwd()),
			);
			if (flowRefusal !== null) {
				printError(`${flowRefusal}; nothing was proposed`);
				return 1;
			}
			const result = await proposeMemoryFromEvidence(
				dataDir,
				pancodeStateDir(),
				evidenceId,
				{ task: row?.task ?? null, cwd: row?.cwd ?? null },
				selection,
			);
			renderProposal(result.record, result.created);
			return 0;
		}
		if (verb === "promote") {
			const command = read("memory promote");
			if (typeof command === "number") return command;
			const { flags } = command;
			const fault = scopeFault(flags);
			if (fault !== null) return command.usageError(fault);
			const selection = scopeSelection(flags) as MemoryScopeSelection;
			const snapshot = await readReviewedHandoff(flags["from-handoff"]);
			const flowRefusal = promotionFlowRefusal(
				snapshot.source.sessionId,
				selection.scope === "repo" ? selection.repository.key : process.cwd(),
			);
			if (flowRefusal !== null) {
				printError(`${flowRefusal}; nothing was promoted`);
				return 1;
			}
			const entries = selectHandoffEntries(snapshot, flags.entry ?? []);
			for (const entry of entries) {
				const result = await proposeMemoryPromotion(
					dataDir,
					{
						kind: "handoff-snapshot",
						sessionId: snapshot.source.sessionId,
						evidenceRefs: snapshot.source.evidenceRefs,
						runtimeIds: snapshot.source.runtimeIds,
						agentIds: snapshot.source.agentIds,
						entry: handoffTaskEntry(entry),
						redaction: {
							replacementCount: snapshot.redaction.replacementCount,
							sourceFields: snapshot.redaction.sourceFields,
						},
					},
					selection,
				);
				renderProposal(result.record, result.created);
			}
			return 0;
		}
		if (verb === "approve") {
			const command = read("memory approve");
			if (typeof command === "number") return command;
			const [memoryId] = command.positional;
			const record = await approveMemoryRecord(dataDir, memoryId);
			printOk(`approved ${record.id}`);
			return 0;
		}
		if (verb === "reject") {
			const command = read("memory reject");
			if (typeof command === "number") return command;
			const [memoryId] = command.positional;
			const record = await rejectMemoryRecord(dataDir, memoryId);
			const decisionId = readMemoryDecisions(dataDir, { recordId: record.id, op: "reject" }).at(-1)?.id;
			printOk(
				decisionId
					? `rejected ${record.id} (decision ${decisionId}; undo: pancode memory undo ${decisionId})`
					: `rejected ${record.id}`,
			);
			return 0;
		}
		if (verb === "forget") {
			const command = readForget(rest);
			if (typeof command === "number") return command;
			return await runMemoryForget(dataDir, command);
		}
		if (verb === "undo") {
			const command = read("memory undo");
			if (typeof command === "number") return command;
			const [decisionId] = command.positional;
			const outcome = await undoForget(dataDir, decisionId, { actor: "operator", sessionId: null, surface: "cli" });
			if (command.flags.json) process.stdout.write(`${JSON.stringify(outcome)}\n`);
			else renderUndoOutcome(decisionId, outcome);
			const restoredCount = (outcome.restored?.length ?? 0) + (outcome.updated?.length ?? 0);
			return restoredCount === 0 && outcome.refused.length > 0 ? 1 : 0;
		}
		if (verb === "log") {
			const command = read("memory log");
			if (typeof command === "number") return command;
			const decisions = readMemoryDecisions(dataDir);
			if (command.flags.json) process.stdout.write(`${JSON.stringify({ decisions })}\n`);
			else renderDecisionLog(decisions);
			return 0;
		}
		if (verb === "consolidate") {
			const command = read("memory consolidate");
			if (typeof command === "number") return command;
			const result = await consolidateMemory(dataDir, { cwd: process.cwd() });
			const waiting = command.flags.distill
				? (await loadMemoryStore(dataDir)).records.filter(
						(record) => !record.approved && (record.supersedes?.length ?? 0) > 0,
					).length
				: 0;
			if (command.flags.json) {
				process.stdout.write(
					`${JSON.stringify(command.flags.distill ? { ...result, distillRequested: true, waitingProposals: waiting } : result)}\n`,
				);
			} else {
				renderConsolidation(result);
				if (command.flags.distill) {
					printNote(
						waiting > 0
							? `${waiting} distillation proposal${waiting === 1 ? "" : "s"} waiting for review; run pancode memory list or open /memory`
							: "distillation proposals are generated when the background memory route runs at idle",
					);
				}
			}
			return 0;
		}
		const message =
			verb === undefined || verb.startsWith("-") ? "name a memory command" : `unknown memory command: ${verb}`;
		writeCliFailure({ path: ["memory"], slug: "unknown_command", message, json: args.includes("--json") });
		return EXIT_CODES.notStarted;
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

async function runMemoryScratchpadCommand(args: ReadonlyArray<string>): Promise<number> {
	const [verb, ...rest] = args;
	if (helpRequested(args)) {
		process.stdout.write(SCRATCHPAD_HELP);
		return EXIT_CODES.success;
	}
	const read = <const P extends string>(path: P) => readCommand(leafSpec(memoryLeaves, path), rest, SCRATCHPAD_HELP);
	try {
		if (verb === "list") {
			const command = read("memory scratchpad list");
			if (typeof command === "number") return command;
			const { repository, path, entries } = listScratchpadEntries(process.cwd());
			if (command.flags.json) process.stdout.write(`${JSON.stringify({ repository, path, entries }, null, 2)}\n`);
			else renderScratchpadList(entries);
			return EXIT_CODES.success;
		}
		if (verb === "export") {
			const command = read("memory scratchpad export");
			if (typeof command === "number") return command;
			process.stdout.write(`${JSON.stringify(exportScratchpadEntries(process.cwd()), null, 2)}\n`);
			return EXIT_CODES.success;
		}
		if (verb === "clear") {
			const command = read("memory scratchpad clear");
			if (typeof command === "number") return command;
			const { id, key, yes, json } = command.flags;
			if (id === undefined && key === undefined && !yes)
				return command.usageError("name one entry with --id or --key, or clear the whole scratchpad with --yes");
			const result = await clearScratchpadEntries(process.cwd(), {
				...(id !== undefined ? { id } : {}),
				...(key !== undefined ? { key } : {}),
				...(yes ? { confirm: true } : {}),
			});
			if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			else renderScratchpadClear({ id, key }, result);
			return EXIT_CODES.success;
		}
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return EXIT_CODES.failed;
	}
	const message =
		verb === undefined || verb.startsWith("-")
			? "name a memory scratchpad command"
			: `unknown memory scratchpad command: ${verb}`;
	writeCliFailure({
		path: ["memory", "scratchpad"],
		slug: "unknown_command",
		message,
		json: args.includes("--json"),
	});
	return EXIT_CODES.notStarted;
}

function renderScratchpadList(entries: ReadonlyArray<ScratchpadEntry>): void {
	if (entries.length === 0) {
		process.stdout.write("No active scratchpad entries for this repository.\n");
		return;
	}
	process.stdout.write(`${entries.length} active scratchpad entr${entries.length === 1 ? "y" : "ies"}\n\n`);
	for (const entry of entries) {
		process.stdout.write(`${entry.id}  key=${entry.key}\n`);
		process.stdout.write(`  updatedAt: ${entry.updatedAt}\n`);
		process.stdout.write(`  expiresAt: ${entry.expiresAt}\n`);
		process.stdout.write(`  text: ${entry.text}\n`);
	}
}

function renderScratchpadClear(
	parsed: { id: string | undefined; key: string | undefined },
	result: ScratchpadClearResult,
): void {
	if (result.wasCorrupt) {
		printOk(`cleared corrupt scratchpad store at ${result.path}`);
		return;
	}
	if (result.cleared && result.entry !== undefined) {
		printOk(`cleared scratchpad entry ${result.entry.id} (${result.entry.key})`);
		return;
	}
	if (result.cleared) {
		printOk(
			`cleared ${result.removedCount} scratchpad entr${result.removedCount === 1 ? "y" : "ies"} for ${result.repository.root}`,
		);
		return;
	}
	if (parsed.id !== undefined) {
		process.stdout.write(`No active scratchpad entry matched id ${parsed.id}.\n`);
		return;
	}
	if (parsed.key !== undefined) {
		process.stdout.write(`No active scratchpad entry matched key ${parsed.key}.\n`);
		return;
	}
	process.stdout.write(`No scratchpad store file existed for ${result.repository.root}.\n`);
}

function renderConsolidation(result: MemoryConsolidation): void {
	process.stdout.write(
		`memory consolidate: scanned ${result.scanned}, merged ${result.merged}, demoted ${result.demoted}, withheld ${result.withheld}, dropped ${result.dropped}${result.changed ? "" : "; nothing changed"}\n`,
	);
	for (const item of result.items) {
		const detail =
			item.action === "merged"
				? ` into ${item.into ?? "?"}`
				: item.action === "withheld"
					? `: ${item.reason ?? ""}; its operator approval stands`
					: item.reason === undefined
						? ""
						: `: ${item.reason}`;
		process.stdout.write(`  ${item.action} ${item.id}${detail}\n`);
	}
}

/** The scope `scopeFault` found nothing wrong with. */
function scopeSelection(flags: ScopeFlags): MemoryScopeSelection | undefined {
	if (flags.scope === undefined) return undefined;
	if (flags.scope === "repo") {
		const repositoryPath = flags.repository as string;
		const repository = canonicalMemoryRepositoryIdentity(repositoryPath);
		if (repository === null || repository.key !== repositoryPath) {
			throw new Error("--repository must be an existing canonical absolute repository path");
		}
		return { scope: "repo", repository };
	}
	if (flags.scope === "global") return { scope: "global", acknowledgeGlobal: true };
	if (flags.scope === "runtime") return { scope: "runtime", runtime: memoryRuntimeIdentity(flags.runtime as string) };
	return { scope: "agent", agent: memoryAgentIdentity(flags.agent as string) };
}

/**
 * A record has no flow label and reaches every later route, so a restricted source promotes nothing. The same answer as
 * `/memory seed`: any workspace's session is found by id, and under source rules a source that cannot be read is refused.
 */
function promotionFlowRefusal(sessionId: string, cwd: string): string | null {
	let turns: ReadonlyArray<unknown>;
	try {
		turns = openSession(sessionId).turns();
	} catch (error) {
		if (!projectDeclaresFlowRules(cwd)) return null;
		const why = error instanceof Error ? error.message : String(error);
		return `the information-flow provenance of source session ${sessionId} cannot be read (${why}), and this project declares source rules`;
	}
	const restricted = turns.some((raw) => {
		const entry = raw as { kind?: unknown; customType?: unknown } | null;
		return entry?.kind === "custom" && entry.customType === FLOW_RESTRICTION_ENTRY_TYPE;
	});
	return restricted ? `session ${sessionId} carries an information-flow restriction` : null;
}

/**
 * A lesson from evidence words the run's task and findings, and a record has no flow label. The run's settled record holds
 * what the run carried, and its dispatching session answers as a promotion's source does.
 */
/**
 * Propose a record resting on one claim (#406). The claim's own source decides the flow check, as for any proposal:
 * a host-verified claim is checked through its run, a verify claim through its session.
 */
async function proposeFromClaim(dataDir: string, prefix: string): Promise<number> {
	if (!/^[0-9a-f]{4,64}$/u.test(prefix)) {
		printError("--from-claim needs an id prefix of at least 4 hex characters");
		return 2;
	}
	const project = claimsProjectRoot(process.cwd());
	const read = readClaims(project);
	const matches = read.records.filter((claim) => claim.id.startsWith(prefix));
	const [claim] = matches;
	// An imported claim is another project's lead, inferred here (#406): it never backs a lesson in this project.
	if (
		claim === undefined &&
		read.imports.some((record) => record.claim.id.startsWith(prefix) || record.id.startsWith(prefix))
	) {
		printError(
			`claim '${prefix}' was imported from another project and is inferred here; only a claim this project's own checks recorded can back a memory. Run the check here first.`,
		);
		return 1;
	}
	if (claim === undefined || matches.length > 1) {
		printError(
			claim === undefined
				? `no claim in ${project} has an id starting '${prefix}'`
				: `'${prefix}' matches ${matches.length} claims; give more of the id`,
		);
		return 1;
	}
	// A host-verification claim its cited run's seal does not hold is a log line, not evidence (D3-4).
	const seal = claimSealReader()(claim);
	if (seal.state === "unverified") {
		printError(`claim ${claim.id.slice(0, 12)} is unverified: ${seal.reason}; nothing was proposed`);
		return 1;
	}
	const source = claim.source;
	const flowRefusal =
		source.channel === "host-verification"
			? await evidenceFlowRefusal(source.runId, project)
			: source.sessionId === null
				? null
				: promotionFlowRefusal(source.sessionId, project);
	if (flowRefusal !== null) {
		printError(`${flowRefusal}; nothing was proposed`);
		return 1;
	}
	const result = await proposeMemoryFromClaim(dataDir, {
		claimId: claim.id,
		text: claim.text,
		check: claim.keys.check,
		project,
		at: claim.at,
	});
	renderProposal(result.record, result.created);
	return 0;
}

async function evidenceFlowRefusal(runId: string, cwd: string): Promise<string | null> {
	const flow = await inspectRunFlowProvenance(pancodeStateDir(), runId);
	if (flow.restricted) return `run ${runId} carries an information-flow restriction`;
	if (!flow.known && projectDeclaresFlowRules(cwd))
		return `the information-flow provenance of run ${runId} cannot be read, and this project declares source rules`;
	return flow.sessionId === null ? null : promotionFlowRefusal(flow.sessionId, cwd);
}

async function readReviewedHandoff(path: string): Promise<ReviewedTaskMemoryHandoffSnapshot> {
	const info = await stat(path);
	if (!info.isFile()) throw new Error(`task-memory handoff is not a file: ${path}`);
	if (info.size > 1_000_000) throw new Error(`task-memory handoff exceeds 1000000 bytes: ${path}`);
	const snapshot = parseTaskMemoryHandoffSnapshot(await readFile(path, "utf8"));
	if (snapshot === null) throw new Error(`task-memory handoff is invalid: ${path}`);
	return snapshot;
}

interface SelectedHandoffEntry {
	kind: "knowledge" | "procedural";
	entry: TaskMemoryHandoffEntry;
}

function selectHandoffEntries(
	snapshot: ReviewedTaskMemoryHandoffSnapshot,
	entryIds: ReadonlyArray<string>,
): SelectedHandoffEntry[] {
	const entries: SelectedHandoffEntry[] = [
		...snapshot.knowledge.map((entry) => ({ kind: "knowledge" as const, entry })),
		...snapshot.procedural.map((entry) => ({ kind: "procedural" as const, entry })),
	];
	if (entries.length === 0) throw new Error("task-memory handoff contains no promotable entries");
	if (entryIds.length === 0) return entries;
	const requested = new Set(entryIds);
	const selected = entries.filter(({ entry }) => requested.has(entry.id));
	const missing = [...requested].filter((id) => !selected.some(({ entry }) => entry.id === id));
	if (missing.length > 0) throw new Error(`task-memory handoff entry not found: ${missing.join(", ")}`);
	return selected;
}

function handoffTaskEntry(selected: SelectedHandoffEntry): {
	id: string;
	kind: "knowledge" | "procedural";
	content: string;
	createdAt: string;
	lastTouchedAt: string;
	injectionCount: number;
} {
	const createdAt = selected.entry.createdAt;
	const lastTouchedAt = selected.entry.lastTouchedAt;
	if (createdAt === undefined || lastTouchedAt === undefined) {
		throw new Error(`task-memory handoff entry lacks timestamps: ${selected.entry.id}`);
	}
	return {
		id: selected.entry.id,
		kind: selected.kind,
		content: selected.entry.content,
		createdAt,
		lastTouchedAt,
		injectionCount: selected.entry.injectionCount,
	};
}

function renderProposal(record: MemoryRecord, created: boolean): void {
	process.stdout.write(`memory: ${record.id}\n`);
	process.stdout.write(`status: ${created ? "proposed" : memoryStatus(record)}\n`);
	process.stdout.write(`scope: ${record.scope}\n`);
	if (record.repository !== undefined) process.stdout.write(`repository: ${record.repository.key}\n`);
	if (record.runtime !== undefined) process.stdout.write(`runtime: ${record.runtime.key}\n`);
	if (record.agent !== undefined) process.stdout.write(`agent: ${record.agent.key}\n`);
	process.stdout.write(`key: ${record.key}\n`);
	process.stdout.write(`evidence: ${record.evidenceRefs.join(", ")}\n`);
	process.stdout.write(`confidence: ${record.confidence.toFixed(2)}\n`);
	process.stdout.write(`lesson: ${record.lesson}\n`);
	if (record.provenance !== undefined) {
		process.stdout.write(`source: ${record.provenance.sourceKind}\n`);
		if (record.provenance.sourceSessionId !== undefined) {
			process.stdout.write(`source-session: ${record.provenance.sourceSessionId}\n`);
		}
		if (record.provenance.sourceEntryId !== undefined) {
			process.stdout.write(`source-entry: ${record.provenance.sourceEntryId}\n`);
		}
		if (record.provenance.redaction !== undefined) {
			process.stdout.write(
				`redaction: ${record.provenance.redaction.replacementCount} replacement${record.provenance.redaction.replacementCount === 1 ? "" : "s"}; fields=${record.provenance.redaction.sourceFields.join(",") || "none"}\n`,
			);
		}
	}
	process.stdout.write(`review: pancode memory approve ${record.id}\n`);
}

/**
 * Who let an approved record into the prompt; null for one that is not approved. A record approved before approvals
 * were stamped was reviewed by a person, the reading `projectKeptLesson` gives it.
 */
function memoryApprover(record: MemoryRecord): MemoryApprover | null {
	if (!record.approved) return null;
	return record.approval?.by ?? "operator";
}

type ForgetCommand = Exclude<ReturnType<typeof readForget>, number>;
const readForget = (args: ReadonlyArray<string>) => readCommand(leafSpec(memoryLeaves, "memory forget"), args, HELP);

async function runMemoryForget(dataDir: string, command: ForgetCommand): Promise<number> {
	const { after, purge = false, reason, json } = command.flags;
	let mode: ForgetRequest["mode"] = "drop";
	let expiresAt: string | undefined;
	let into: ForgetRequest["into"] | undefined;
	let defaultReason = purge ? "operator forgot with --purge" : "operator forgot";

	if (after !== undefined) {
		const ms = parseAfterDurationMs(after);
		if (ms === null) {
			return command.usageError(`invalid --after duration "${after}"; use e.g. 7d, 24h, 2w, or a positive number of days`);
		}
		mode = "expire";
		expiresAt = new Date(Date.now() + ms).toISOString();
		defaultReason = `operator set expiry (--after ${after})`;
	} else if (command.flags.into !== undefined) {
		const lesson = command.flags.into.trim();
		if (lesson.length === 0) {
			return command.usageError("--into requires non-empty text");
		}
		if (operatorStatementHoldsSecret(lesson)) {
			printError(OPERATOR_SECRET_REFUSAL);
			return 1;
		}
		if (lesson.length > OPERATOR_STATEMENT_MAX_CHARS) {
			return command.usageError(`--into text exceeds ${OPERATOR_STATEMENT_MAX_CHARS} characters (${lesson.length})`);
		}
		mode = "consolidate";
		into = { lesson, distilledBy: "operator" };
		defaultReason = "operator distilled records";
	}

	const ids = [...new Set(command.positional)];
	const { records } = await loadMemoryStore(dataDir);
	const byId = new Map(records.map((record) => [record.id, record]));
	const expect: Record<string, string> = {};
	for (const id of ids) {
		const found = byId.get(id);
		if (found !== undefined) expect[id] = memoryRevision(found);
	}

	const outcome = await forgetMemory(dataDir, {
		ids,
		mode,
		by: { actor: "operator", sessionId: null, surface: "cli" },
		reason: reason ?? defaultReason,
		...(purge ? { purge: true } : {}),
		...(expiresAt !== undefined ? { expiresAt } : {}),
		...(into !== undefined ? { into } : {}),
		...(Object.keys(expect).length > 0 ? { expect } : {}),
	});

	if (json) {
		process.stdout.write(`${JSON.stringify(outcome)}\n`);
	} else {
		renderForgetOutcome(mode, purge, expiresAt, outcome);
	}
	const changed = outcome.dropped.length > 0 || (outcome.updated?.length ?? 0) > 0 || outcome.created !== undefined;
	return !changed && outcome.refused.length > 0 ? 1 : 0;
}

function renderForgetOutcome(
	mode: ForgetRequest["mode"],
	purge: boolean,
	expiresAt: string | undefined,
	outcome: ForgetOutcome,
): void {
	if (mode === "expire") {
		const updated = outcome.updated ?? [];
		if (updated.length > 0) {
			printOk(
				`scheduled expiry at ${expiresAt ?? "now"} for ${updated.join(", ")}${outcome.decisionId ? ` (decision ${outcome.decisionId})` : ""}`,
			);
		}
	} else if (mode === "consolidate") {
		if (outcome.created !== undefined) {
			printOk(
				`distilled ${outcome.dropped.length} record${outcome.dropped.length === 1 ? "" : "s"} into ${outcome.created.id}${outcome.decisionId ? ` (decision ${outcome.decisionId}; undo: pancode memory undo ${outcome.decisionId})` : ""}`,
			);
		}
	} else if (outcome.dropped.length > 0) {
		const suffix = purge
			? " (purged; cannot be undone)"
			: outcome.decisionId
				? ` (decision ${outcome.decisionId}; undo: pancode memory undo ${outcome.decisionId})`
				: "";
		printOk(`forgot ${outcome.dropped.join(", ")}${suffix}`);
	}
	for (const refusal of outcome.refused) {
		printError(`refused ${refusal.id}: ${refusal.why}`);
	}
}

function renderUndoOutcome(decisionId: string, outcome: ForgetOutcome): void {
	const restored = outcome.restored ?? [];
	const updated = outcome.updated ?? [];
	const total = restored.length + updated.length;
	if (total > 0) {
		const parts: string[] = [];
		if (restored.length > 0) parts.push(`restored ${restored.join(", ")}`);
		if (updated.length > 0) parts.push(`updated ${updated.join(", ")}`);
		if (outcome.dropped.length > 0) parts.push(`removed ${outcome.dropped.join(", ")}`);
		printOk(`undid ${decisionId}: ${parts.join("; ")}`);
	}
	for (const refusal of outcome.refused) {
		printError(`undo ${refusal.id}: ${refusal.why}`);
	}
}

function renderDecisionLog(decisions: ReadonlyArray<MemoryDecision>): void {
	process.stdout.write(`${decisions.length} memory decision${decisions.length === 1 ? "" : "s"}\n`);
	if (decisions.length === 0) return;
	process.stdout.write("\n");
	for (const decision of [...decisions].reverse()) {
		const ids = decision.items.map((item) => item.id).join(", ");
		const tags = [
			decision.purged ? "purged" : null,
			decision.into ? `into=${decision.into}` : null,
			decision.undoes ? `undoes=${decision.undoes}` : null,
		]
			.filter((tag) => tag !== null)
			.join(" ");
		process.stdout.write(
			`${decision.id.padEnd(21)}${decision.op.padEnd(10)}${decision.at}  ${decision.by.actor}/${decision.by.surface}${tags ? `  ${tags}` : ""}\n`,
		);
		if (ids.length > 0) process.stdout.write(`  records: ${ids}\n`);
		if (decision.reason.length > 0) process.stdout.write(`  reason: ${decision.reason}\n`);
		if (decision.clearedRegressions && decision.clearedRegressions.length > 0) {
			for (const regression of decision.clearedRegressions) {
				process.stdout.write(`  cleared regression: ${regression}\n`);
			}
		}
	}
}

/**
 * The fields a reviewer decides on, for `memory list --json`; absent optionals stay absent. Open regressions say why a
 * record is out of the prompt, and the regressions an operator re-approval cleared stay listed (#406), so a reader of
 * the JSON sees a record was once contradicted just as the text listing shows it.
 */
function publicMemoryRecord(
	record: MemoryRecord,
	cleared: ReadonlyArray<ClearedMemoryRegressions>,
	withheld: string | null,
) {
	const clearings = cleared.filter((entry) => entry.id === record.id);
	return {
		id: record.id,
		scope: record.scope,
		key: record.key,
		lesson: record.lesson,
		appliesWhen: record.appliesWhen,
		avoidWhen: record.avoidWhen,
		confidence: record.confidence,
		evidenceRefs: record.evidenceRefs,
		createdAt: record.createdAt,
		approved: record.approved,
		...(record.approved && record.approval !== undefined ? { approval: { ...record.approval } } : {}),
		...(withheld !== null ? { withheld } : {}),
		...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
		...(record.repository !== undefined ? { repository: record.repository } : {}),
		...(record.claim !== undefined ? { claim: record.claim } : {}),
		...(record.supersedes !== undefined && record.supersedes.length > 0
			? { supersedes: record.supersedes.map((item) => ({ ...item })) }
			: {}),
		...(record.provenance?.distilledFrom !== undefined && record.provenance.distilledFrom.length > 0
			? {
					distilledFrom: record.provenance.distilledFrom.map((item) => ({ ...item })),
					...(record.provenance.distilledBy !== undefined ? { distilledBy: record.provenance.distilledBy } : {}),
				}
			: {}),
		...(record.revisions !== undefined ? { revisions: record.revisions.map((item) => ({ ...item })) } : {}),
		...(record.deliveredCount !== undefined && record.deliveredCount > 0
			? { deliveredCount: record.deliveredCount }
			: {}),
		...(record.lastDeliveredAt !== undefined ? { lastDeliveredAt: record.lastDeliveredAt } : {}),
		...(record.regressions !== undefined && record.regressions.length > 0
			? { regressions: [...record.regressions] }
			: {}),
		...(clearings.length > 0
			? {
					regressionsCleared: clearings.map((entry) => ({
						at: entry.at,
						by: entry.by,
						regressions: [...entry.regressions],
					})),
				}
			: {}),
	};
}

function renderMemoryList(
	records: ReadonlyArray<MemoryRecord>,
	cleared: ReadonlyArray<ClearedMemoryRegressions>,
	withheld: (record: MemoryRecord) => string | null,
): void {
	process.stdout.write(`${records.length} memory record${records.length === 1 ? "" : "s"}\n`);
	if (records.length === 0) return;
	process.stdout.write("\n");
	for (const record of records) {
		process.stdout.write(
			[
				record.id.padEnd(21),
				(withheld(record) === null ? memoryStatus(record) : "withheld").padEnd(10),
				record.scope.padEnd(13),
				`confidence=${record.confidence.toFixed(2)}`.padEnd(16),
				`evidence=${record.evidenceRefs.join(",")}`,
			].join(""),
		);
		process.stdout.write("\n");
		process.stdout.write(`  key: ${record.key}\n`);
		process.stdout.write(`  lesson: ${record.lesson}\n`);
		if (!record.approved && record.supersedes !== undefined && record.supersedes.length > 0) {
			process.stdout.write(
				`  proposal: replaces ${record.supersedes.length} record${record.supersedes.length === 1 ? "" : "s"} (${record.supersedes.map((item) => item.id).join(", ")})\n`,
			);
		}
		if (record.expiresAt !== undefined) process.stdout.write(`  expires: ${record.expiresAt}\n`);
		if (record.approved && record.approval !== undefined)
			process.stdout.write(`  approved by ${record.approval.by} at ${record.approval.at}\n`);
		const reason = withheld(record);
		if (reason !== null) process.stdout.write(`  withheld from prompts in this checkout: ${reason}\n`);
		// A record with a regression is out of the prompt and recall; say why, since approve clears it.
		for (const regression of record.regressions ?? []) process.stdout.write(`  regression: ${regression}\n`);
		// Re-approval clears regressions from the record; the clearing is kept so the history stays visible.
		for (const entry of cleared.filter((item) => item.id === record.id))
			for (const regression of entry.regressions)
				process.stdout.write(`  cleared by operator approval ${entry.at}: ${regression}\n`);
	}
}
