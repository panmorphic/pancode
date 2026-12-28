// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The council's synthesis run: the verdict a council round reaches is filed as its own judge run in the
 * ledger, settled with a receipt and published on the bus so the Fleet Runs board and /share can read it.
 * Lifted from createDispatchBundle; the bundle passes its ledger, bus and reproducibility collector.
 */
import type { DomainContext } from "../../core/domain-loader.js";
import { sha256Hex } from "../../core/hash.js";
import { parseJsonObjectPayload } from "../../core/json-payload.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { type TelemetryContext, type WorkerTelemetryContext, workerAgent } from "../../core/telemetry/context.js";
import type { DispatchRunIdentity } from "../../core/telemetry/live-events.js";
import { noCallRunUsageFacts, spendSumsOf } from "../../core/telemetry/pricing.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { readPiMonoVersion } from "../../engine/pi-mono-names.js";
import { COUNCIL_SEAT_NOT_RUN_WORDS, type CouncilReport, isCouncilSeatNotRun } from "../agents/index.js";
import { type BriefingNotice, type BriefingPart, type BuiltBriefing, buildBriefing } from "../context/index.js";
import { telemetryRunDirectory } from "../telemetry/index.js";
import type { DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { type DispatchIntent, declaredScopeIntent, narrowDispatchIntentToReadOnly } from "./intent.js";
import { resolveDispatchPathScope } from "./path-scope.js";
import type { collectReproducibilityMetadata } from "./reproducibility.js";
import { defaultRoutingIntent } from "./routing-intent.js";
import { createRunResultQuality } from "./run-findings.js";
import { settleRunResult } from "./run-settlement.js";
import { openRunTelemetry } from "./run-telemetry.js";
import type { RunRegistry } from "./state.js";
import { newRunId } from "./state.js";
import type { DispatchRequestOrigin, RunEnvelope, RunResult } from "./types.js";

/** What sealing a council synthesis reads from the dispatch bundle; createDispatchBundle passes its own. */
interface CouncilSynthesisScope {
	context: DomainContext;
	requireLedger: () => RunRegistry;
	collectReproducibility: typeof collectReproducibilityMetadata;
	sinklessRunContext: (runId: string, sessionId: string | null | undefined) => TelemetryContext;
}

export async function sealCouncilSynthesis(
	{ collectReproducibility, context, requireLedger, sinklessRunContext }: CouncilSynthesisScope,
	input: {
		group: string;
		round: number;
		kind: "none" | "vote" | "judge";
		text: string;
		subjects: ReadonlyArray<{ runId: string; digest: string | null }>;
		template: RunResult;
		rootRequestOrigin?: DispatchRequestOrigin;
	},
): Promise<RunResult> {
	const l = requireLedger();
	const runId = newRunId();
	const task = `Council ${input.kind} synthesis`;
	// The synthesis is the council's own verdict, filed under the origin the
	// council was asked from: an internal origin would keep it out of the
	// transcript worker fold, and with it out of /share.
	const origin = input.template.requestOrigin ?? "agent";
	const asked = input.rootRequestOrigin !== undefined ? { rootRequestOrigin: input.rootRequestOrigin } : {};
	const gate = { role: "synthesis" as const, group: input.group, cycle: input.round, subjects: [...input.subjects] };
	const council = { group: input.group, label: "synthesis", round: input.round };
	const created = l.create({
		id: runId,
		agentId: "council-synthesis",
		executionRole: "judge",
		requestOrigin: origin,
		...asked,
		task,
		connectionId: input.template.connectionId,
		wireModelId: input.template.wireModelId,
		runtimeId: input.template.runtimeId,
		runtimeKind: input.template.runtimeKind,
		sessionId: input.template.sessionId,
		cwd: input.template.reproducibility?.cwd ?? process.cwd(),
	});
	const endedAt = new Date().toISOString();
	// The terminal patch commits with receiptPath, after the receipt exists (#428).
	const terminalPatch: Partial<RunEnvelope> = {
		status: "completed",
		outcome: "succeeded",
		endedAt,
		exitCode: 0,
		gate,
		council,
		...(input.template.lineage !== undefined ? { lineage: { ...input.template.lineage } } : {}),
		...(input.template.plan !== undefined ? { plan: input.template.plan } : {}),
	};
	const identity: DispatchRunIdentity = {
		runId,
		sessionId: input.template.sessionId ?? null,
		agentId: "council-synthesis",
		task,
		requestOrigin: origin,
		...asked,
		connectionId: input.template.connectionId,
		wireModelId: input.template.wireModelId,
		runtimeId: input.template.runtimeId,
		runtimeKind: input.template.runtimeKind,
		gate: { role: gate.role, cycle: gate.cycle },
		council,
	};
	try {
		// The synthesis never ran as a worker, so its run journal is opened here to settle it (#434).
		const synthesisContext: WorkerTelemetryContext =
			input.template.sessionId === null
				? { sessionId: null, runId, agent: workerAgent(runId) }
				: { sessionId: input.template.sessionId, runId, agent: workerAgent(runId) };
		const synthesisJournal = await openRunTelemetry(synthesisContext, telemetryRunDirectory(pancodeStateDir(), runId));
		let receipt: RunResult;
		try {
			receipt = await settleRunResult(
				l,
				runId,
				{
					runId,
					agentId: "council-synthesis",
					executionRole: "judge",
					requestOrigin: origin,
					task,
					connectionId: input.template.connectionId,
					wireModelId: input.template.wireModelId,
					runtimeId: input.template.runtimeId,
					runtimeKind: input.template.runtimeKind,
					startedAt: created.startedAt,
					endedAt,
					outcome: "succeeded",
					outcomeDetail: null,
					exitCode: 0,
					spend: noCallRunUsageFacts(),
					spendSums: spendSumsOf(noCallRunUsageFacts()),
					output: { state: "final", text: input.text, bytes: Buffer.byteLength(input.text, "utf8"), truncated: false },
					compiledPromptHash: null,
					staticCompositionHash: null,
					pancodeVersion: readPancodeVersion(),
					piMonoVersion: readPiMonoVersion(),
					platform: process.platform,
					nodeVersion: process.version,
					toolCalls: 0,
					toolStats: [],
					verification: { state: "unverified", basis: "no-validation-tool" },
					routingIntent: defaultRoutingIntent(),
					quality: createRunResultQuality({ runtimeEnforceable: false, enforcementPassed: null, resultContract: null }),
					reproducibility: collectReproducibility(input.template.reproducibility?.cwd ?? process.cwd(), null),
					sessionId: input.template.sessionId,
					gate,
					council,
					...(input.template.lineage !== undefined ? { lineage: { ...input.template.lineage } } : {}),
					...(input.template.plan !== undefined ? { plan: input.template.plan } : {}),
				},
				terminalPatch,
				synthesisJournal,
				{ terminal: { terminalReason: "completed" }, processExitCode: null, frameType: null, usage: undefined },
			);
		} finally {
			await synthesisJournal.close();
		}
		await l.persist();
		// The synthesis never ran as a worker, so nothing else publishes its
		// lifecycle. The Fleet Runs board and /share are built from these
		// events, and a council whose synthesis they cannot see is a council
		// whose verdict the operator cannot read or share.
		context.bus.emit("run.enqueued", { ...identity, requestOrigin: origin });
		context.bus.emit(
			"run.started",
			{ ...identity, requestOrigin: origin, pid: null, assignmentId: runId, attempt: 0 },
			// The synthesis has no run journal; its start is not misfiled into the asker's (#434).
			sinklessRunContext(runId, identity.sessionId),
		);
		context.bus.emit("run.completed", {
			...identity,
			requestOrigin: origin,
			outcome: "succeeded",
			outcomeCode: null,
			outcomeDetail: null,
			lineage: input.template.lineage ?? { parentRunId: null, rootRunId: runId, attempt: 0, depth: 0 },
			spend: receipt.spend,
			durationMs: 0,
			exitCode: 0,
			toolActivity: null,
		});
		return receipt;
	} catch (error) {
		reportDispatchDiagnostic(`finalize run ${runId}`, error);
		const detail = `finalization failure: ${error instanceof Error ? error.message : String(error)}`;
		try {
			l.update(runId, {
				status: "failed",
				outcome: "failed",
				outcomeDetail: detail,
				endedAt: new Date().toISOString(),
				exitCode: 1,
				gate,
				council,
			});
			await l.persist();
		} catch (ledgerError) {
			reportDispatchDiagnostic(`persist failed row for run ${runId}`, ledgerError);
		}
		context.bus.emit("run.failed", {
			...identity,
			outcome: "failed",
			outcomeDetail: detail,
			reason: "failed",
			lineage: input.template.lineage ?? { parentRunId: null, rootRunId: runId, attempt: 0, depth: 0 },
			exitCode: 1,
		});
		throw error;
	}
}

export const COUNCIL_BRIEFING_MAX_BYTES = 8 * 1024;
const COUNCIL_FRAMING =
	"[council] You are advising a council read-only: read and search the code, then answer the question. Do not edit files, run builds or commit; no write tool is available in this seat.";
const COUNCIL_PROSE = "Your recipe's own result shape does not apply to this run: reply in plain prose, never JSON.";
const clipNotice: BriefingNotice = (o, t) => `\n[pancode: ${o} of ${t} bytes omitted from this excerpt]\n`;

export function councilScopeIntent(base: DispatchRequest): DispatchIntent {
	if (base.intent) return narrowDispatchIntentToReadOnly(base.intent);
	const d = declaredScopeIntent({ relevantPaths: resolveDispatchPathScope(base).workingContextPaths });
	if (d.ok) return d.intent;
	const e = declaredScopeIntent({});
	if (!e.ok) throw new Error(`dispatch: council scope: ${e.message}`);
	return e.intent;
}

function councilJsonField(text: string, key: "verdict" | "text"): string | undefined {
	const p = parseJsonObjectPayload(text);
	const v = p.ok && typeof p.value[key] === "string" ? p.value[key].trim() : "";
	return v || undefined;
}

export function buildCouncilSeatBriefing(input: {
	judge: boolean;
	synthesis: "none" | "judge" | "vote";
	originalBriefing: string | undefined;
	hasPeers: boolean;
	peers: ReadonlyArray<{
		label: string;
		ev: { text: string; failed: boolean; outcome: string; detail: string | null | undefined; path: string | null } | null;
		down: string | undefined;
	}>;
}): BuiltBriefing {
	const { judge, synthesis, originalBriefing, hasPeers, peers } = input;
	const parts: BriefingPart[] = judge
		? []
		: [{ kind: "framing", lead: synthesis === "vote" ? COUNCIL_FRAMING : `${COUNCIL_FRAMING} ${COUNCIL_PROSE}` }];
	if (!judge && originalBriefing !== undefined)
		parts.push({ kind: "task", lead: hasPeers ? "[original briefing] " : "", body: originalBriefing });
	for (const { label, ev, down } of peers) {
		const lead = `[${label}] failed${judge ? "; no final answer" : " in prior round; no answer"} contributed.`;
		if (!ev) {
			const body = down ?? (judge ? "seat not run" : undefined);
			parts.push(body === undefined ? { kind: "evidence", lead } : { kind: "evidence", lead: `${lead} Reason: `, body });
		} else if (ev.failed) {
			const c = Array.from((ev.detail ?? "").replace(/\s+/gu, " ").trim());
			const cause = !c.length
				? ev.outcome
				: `${ev.outcome}: ${c.length > 300 ? `${c.slice(0, 299).join("")}…` : c.join("")}`;
			parts.push({ kind: "evidence", lead: `${lead} Reason: `, body: cause });
		} else {
			const notice: BriefingNotice = ev.path
				? (o, t) =>
						`\n[pancode: ${o} of ${t} bytes omitted from this excerpt; read output.text in ${ev.path} for the whole answer]\n`
				: clipNotice;
			parts.push({
				kind: "evidence",
				lead: `[${label}] `,
				body: judge ? (councilJsonField(ev.text, "text") ?? ev.text) : ev.text,
				notice,
			});
		}
	}
	return buildBriefing(parts, COUNCIL_BRIEFING_MAX_BYTES, clipNotice);
}

export function councilOriginPrefix(base: DispatchRequest, c: Record<string, unknown>): string {
	const tasks = Array.isArray(c.resolvedTasks)
		? c.resolvedTasks.map((t: Record<string, unknown>) => [t.role, t.position, t.agent, t.host, t.connection, t.model])
		: undefined;
	return `council:${sha256Hex(
		JSON.stringify([
			base.cwd ?? process.cwd(),
			base.agentId,
			base.task,
			base.intent,
			base.briefing,
			base.contextSeed?.provenance.contentHash,
			base.decisionRefs,
			c.rounds,
			c.synthesis,
			c.members,
			c.judge,
			c.memberDeadlineMs,
			tasks,
		]),
	)}:`;
}

export function buildCouncilReport(input: {
	labels: ReadonlyArray<string>;
	rounds: number;
	kind: "none" | "judge" | "vote";
	notRunId: string;
	verdictKey: (raw: string) => string;
	down: ReadonlyMap<string, string>;
	timedOut: ReadonlySet<string>;
	evidenceAt: (r: number, i: number) => { runId: string; text: string; failReason: string | null } | null;
	judge: { runId: string; text: string } | null;
}): CouncilReport {
	const { labels, rounds, kind, notRunId, verdictKey, down, timedOut, evidenceAt, judge } = input;
	const members: CouncilReport["members"] = [];
	for (let r = 1; r <= rounds; r += 1) {
		for (const [i, label] of labels.entries()) {
			const ev = down.has(label) ? null : evidenceAt(r, i);
			if (!ev) {
				members.push({
					label,
					runId: notRunId,
					round: r,
					answer: "",
					failed: { reason: down.get(label) ?? "seat not run" },
				});
				continue;
			}
			const raw = councilJsonField(ev.text, "verdict");
			members.push({
				label,
				runId: ev.runId,
				round: r,
				answer: councilJsonField(ev.text, "text") ?? ev.text,
				...(raw ? { verdict: verdictKey(raw) } : {}),
				...(ev.failReason ? { failed: { reason: ev.failReason } } : {}),
			});
		}
	}
	const ok = members.filter((m) => m.round === rounds && !m.failed);
	let synthesis: CouncilReport["synthesis"] = { kind };
	if (kind === "vote") {
		const tally: Record<string, number> = {};
		for (const m of ok) if (m.verdict) tally[m.verdict] = (tally[m.verdict] ?? 0) + 1;
		const top = Object.entries(tally).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
		synthesis = {
			kind: "vote",
			verdict: !top ? "no_verdict_field" : top[1] > ok.length / 2 ? top[0] : "no_majority",
			tally,
		};
	} else if (kind === "judge" && judge) {
		const raw = councilJsonField(judge.text, "verdict");
		const text = councilJsonField(judge.text, "text") ?? judge.text;
		synthesis = { kind: "judge", text, ...(raw ? { verdict: verdictKey(raw) } : {}), judgeRunId: judge.runId };
	}
	return { members, synthesis, ...(timedOut.size ? { partial: { timedOut: [...timedOut].sort() } } : {}) };
}

export function formatCouncilSections(
	report: CouncilReport,
	routes: ReadonlyMap<string, { connectionId?: string; wireModelId?: string }>,
	isolation: "enforced" | "unenforced",
	timedOut: ReadonlySet<string>,
	synthesisFailed: boolean,
): { sections: string[]; failed: boolean } {
	const finalRound = Math.max(...report.members.map((m) => m.round));
	const sections = report.members
		.filter((m) => m.round === finalRound)
		.map((m) => {
			if (isCouncilSeatNotRun(m))
				return `[${m.label}] ${COUNCIL_SEAT_NOT_RUN_WORDS}: ${(m.failed?.reason ?? "").replace(/^seat not run:?\s*/u, "")}`;
			const r = routes.get(m.runId);
			return !r && m.failed
				? `[${m.label}] ${m.failed.reason}`
				: `[${m.label}] ${r?.connectionId ?? "unknown"}/${r?.wireModelId ?? "unknown"}\n${m.answer}`;
		});
	sections.push(`[synthesis] ${report.synthesis.kind}\n${report.synthesis.text ?? report.synthesis.verdict ?? "none"}`);
	if (isolation === "unenforced") sections.push("isolation: unenforced (sandbox off or unavailable)");
	const finals = report.members.filter((m) => m.round === finalRound && !isCouncilSeatNotRun(m));
	if (timedOut.size)
		sections.unshift(
			`[partial] council returned without ${[...timedOut].join(", ")}: member deadline passed; ${finals.filter((m) => !m.failed).length} of ${finals.length} members answered`,
		);
	const answered = finals.some((m) => !m.failed);
	return { sections, failed: finals.some((m) => m.failed && !(answered && timedOut.has(m.label))) || synthesisFailed };
}
