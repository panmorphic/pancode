// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The council's synthesis run: the verdict a council round reaches is filed as its own judge run in the
 * ledger, settled with a receipt and published on the bus so the Fleet Runs board and /share can read it.
 * Lifted from createDispatchBundle; the bundle passes its ledger, bus and reproducibility collector.
 */
import type { DomainContext } from "../../core/domain-loader.js";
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
	const declared = declaredScopeIntent({ relevantPaths: resolveDispatchPathScope(base).workingContextPaths });
	if (declared.ok) return declared.intent;
	const empty = declaredScopeIntent({});
	if (!empty.ok) throw new Error(`dispatch: council scope: ${empty.message}`);
	return empty.intent;
}

export function councilAnswerFields(raw: string) {
	const parsed = raw.includes("{") ? parseJsonObjectPayload(raw) : undefined;
	const value = parsed?.ok ? parsed.value : undefined;
	const verdict = typeof value?.verdict === "string" ? value.verdict.trim() : "";
	const text = typeof value?.text === "string" ? value.text.trim() : "";
	return { text: text || raw, verdict, structured: !!(text && verdict) };
}

interface CouncilSeat {
	label: string;
	round: number;
	down: string | undefined;
	answer:
		| {
				runId: string;
				raw: string;
				fields: ReturnType<typeof councilAnswerFields>;
				failure: string | null;
				detail: string | null | undefined;
				path: () => string | null;
		  }
		| undefined;
}

export function buildCouncilSeatBriefing(
	judge: boolean,
	synthesis: "none" | "judge" | "vote",
	originalBriefing: string | undefined,
	peers: readonly CouncilSeat[],
): BuiltBriefing {
	const parts: BriefingPart[] = judge
		? []
		: [{ kind: "framing", lead: synthesis === "vote" ? COUNCIL_FRAMING : `${COUNCIL_FRAMING} ${COUNCIL_PROSE}` }];
	if (!judge && originalBriefing !== undefined)
		parts.push({ kind: "task", lead: peers.length ? "[original briefing] " : "", body: originalBriefing });
	for (const { label, answer: ev, down } of peers) {
		const lead = `[${label}] failed${judge ? "; no final answer" : " in prior round; no answer"} contributed.`;
		if (!ev) {
			const body = down ?? (judge ? "seat not run" : undefined);
			parts.push(body === undefined ? { kind: "evidence", lead } : { kind: "evidence", lead: `${lead} Reason: `, body });
		} else if (ev.failure) {
			const c = Array.from((ev.detail ?? "").replace(/\s+/gu, " ").trim());
			const cause = !c.length
				? ev.failure
				: `${ev.failure}: ${c.length > 300 ? `${c.slice(0, 299).join("")}…` : c.join("")}`;
			parts.push({ kind: "evidence", lead: `${lead} Reason: `, body: cause });
		} else {
			const notice: BriefingNotice = (o, t) => {
				const path = ev.path();
				return path
					? `\n[pancode: ${o} of ${t} bytes omitted from this excerpt; read output.text in ${path} for the whole answer]\n`
					: clipNotice(o, t);
			};
			parts.push({
				kind: "evidence",
				lead: `[${label}] `,
				body: judge ? ev.fields.text : ev.raw,
				notice,
			});
		}
	}
	return buildBriefing(parts, COUNCIL_BRIEFING_MAX_BYTES, clipNotice);
}

export function buildCouncilReport(
	seats: readonly CouncilSeat[],
	kind: "none" | "judge" | "vote",
	notRunId: string,
	verdictKey: (raw: string) => string,
	timedOut: ReadonlySet<string>,
	judge: CouncilSeat["answer"],
): CouncilReport {
	const members: CouncilReport["members"] = seats.map(({ label, round, answer, down }) => {
		if (!answer) return { label, round, runId: notRunId, answer: "", failed: { reason: down ?? "seat not run" } };
		const { text, verdict } = answer.fields;
		return {
			label,
			runId: answer.runId,
			round,
			answer: text,
			...(verdict && !answer.failure ? { verdict: verdictKey(verdict) } : {}),
			...(answer.failure ? { failed: { reason: answer.failure } } : {}),
		};
	});
	let synthesis: CouncilReport["synthesis"] = { kind };
	if (kind === "vote") {
		const ok = members.filter((m) => m.round === seats.at(-1)?.round && !m.failed);
		const tally: Record<string, number> = {};
		for (const { verdict } of ok)
			if (verdict) tally[verdict] = Object.hasOwn(tally, verdict) ? (tally[verdict] ?? 0) + 1 : 1;
		const top = Object.entries(tally).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
		synthesis = {
			kind: "vote",
			verdict: !top ? "no_verdict_field" : top[1] > ok.length / 2 ? top[0] : "no_majority",
			tally,
		};
	} else if (kind === "judge") {
		if (!judge) synthesis = { kind, text: "judge did not run" };
		else if (judge.failure || !judge.fields.structured)
			synthesis = { kind, judgeRunId: judge.runId, text: `judge failed: ${judge.failure ?? "missing verdict or text"}` };
		else
			synthesis = { kind, judgeRunId: judge.runId, text: judge.fields.text, verdict: verdictKey(judge.fields.verdict) };
	}
	return { members, synthesis, ...(timedOut.size ? { partial: { timedOut: [...timedOut].sort() } } : {}) };
}

export function formatCouncilSections(
	report: CouncilReport,
	routes: ReadonlyMap<string, { connectionId?: string; wireModelId?: string }>,
	synthesisFailure: string | undefined,
	down: ReadonlyMap<string, string>,
) {
	const last = report.members.filter((m) => m.round === report.members.at(-1)?.round);
	const timedOut = new Set(report.partial?.timedOut);
	const sections = last.map((m) => {
		if (isCouncilSeatNotRun(m)) {
			const reason = (m.failed?.reason ?? "").replace(/^seat not run:?\s*/u, "");
			return `[${m.label}] ${reason ? `${COUNCIL_SEAT_NOT_RUN_WORDS}: ${reason}` : "seat not run"}`;
		}
		if (m.failed && down.has(m.label)) return `[${m.label}] missing seat: ${m.failed.reason}`;
		const r = routes.get(m.runId);
		const route = r ? ` ${r.connectionId}/${r.wireModelId}` : "";
		return `[${m.label}]${route}\n${m.failed ? `failed: ${m.failed.reason}` : m.answer}`;
	});
	const { kind, text, verdict } = report.synthesis;
	const failedJudge = kind === "judge" && !verdict;
	const synthesis = failedJudge ? text : (synthesisFailure ?? [verdict, text].filter(Boolean).join("\n"));
	sections.push(`[synthesis] ${kind}${synthesis ? `\n${synthesis}` : ""}`);
	const finals = last.filter((m) => !isCouncilSeatNotRun(m));
	const answered = finals.filter((m) => !m.failed).length;
	if (timedOut.size)
		sections.unshift(`[partial] council returned without ${[...timedOut].join(", ")}: member deadline passed`);
	const failed =
		!answered ||
		failedJudge ||
		!!synthesisFailure ||
		finals.some((m) => m.failed && !down.has(m.label) && !timedOut.has(m.label));
	const status = failed ? "failed" : answered < last.length ? "partial" : "completed";
	const summary = `${status}: ${answered} of ${last.length} members answered`;
	return { sections, failed, summary };
}
