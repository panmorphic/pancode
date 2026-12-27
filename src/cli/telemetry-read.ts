// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { validateSettingsFile } from "../core/config.js";
import { cwdHash } from "../core/cwd-hash.js";
import type {
	CacheReportV1,
	CallFilter,
	CallsReportV1,
	CostReportV1,
	ExplanationV1,
	RunTelemetryV1,
	SessionTelemetryV1,
	TimelineV1,
	WhyStoppedV1,
} from "../core/telemetry/dto.js";
import type { Quantity } from "../core/telemetry/dto-quantities.js";
import { parseFactRef } from "../core/telemetry/dto-refs.js";
import type { EconomyProjection, EconomyQuantities } from "../core/telemetry/economy.js";
import { AgentRole, Disposition } from "../core/telemetry/enums.js";
import { telemetryImportedStateDir, telemetrySessionDirectory } from "../core/telemetry/paths.js";
import {
	COST_NOT_MEASURED,
	renderCount,
	renderUpperBound,
	unreportedCacheReadWords,
} from "../core/telemetry/render.js";
import { creditCost, economyTotalKnown, usageUnmeasured } from "../core/views/usage-words.js";
import { pancodeStateDir } from "../core/xdg.js";
import { BLIND_RUNS_NOTE, blindRuns } from "../domains/agentives/index.js";
import { fleetRootStepRunIds } from "../domains/dispatch/fleet-root-seal.js";
import { openRunRegistry } from "../domains/dispatch/state.js";
import { explain } from "../domains/telemetry/read-model.js";
import { cacheReport } from "../domains/telemetry/read-model-cache.js";
import {
	costReport,
	fleetRootCostReport,
	groupCostEconomy,
	repoCostReport,
	runCostReport,
} from "../domains/telemetry/read-model-cost.js";
import { callsReport, runCallsReport, sessionTelemetry } from "../domains/telemetry/read-model-reports.js";
import { runTelemetry } from "../domains/telemetry/read-model-runs.js";
import type { RepoSource, SessionSource } from "../domains/telemetry/read-model-sources.js";
import { timeline } from "../domains/telemetry/read-model-timeline.js";
import { whyStopped } from "../domains/telemetry/read-model-why-stopped.js";
import type { SealVerdict } from "../domains/telemetry/seal.js";
import { describeSealMismatch, readTelemetryScopeFilesSync, verifyTelemetryScope } from "../domains/telemetry/seal.js";
import {
	loadRunCallsTelemetrySource,
	loadRunScopeFiles,
	loadRunTelemetrySource,
	loadSessionTelemetrySource,
} from "../domains/telemetry/telemetry-source.js";
import { explainRepoRef, isRepoRef, usageWindow, withoutRuns } from "../domains/telemetry/usage-window.js";
import { formatColumns, printError } from "./argv.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as telemetryLeaves } from "./specs/telemetry.js";
import { isoArg, resolveSessionSelector, resolveTelemetryTarget } from "./telemetry-target.js";

/**
 * `pancode telemetry inspect|calls|cost|cache|timeline|why-stopped|explain` (#434 §11.3). Each command reads the
 * journals through the read model and prints its DTO: `--json` emits it verbatim, the text form prints its display
 * strings. Nothing here computes a total.
 */

export type ReadVerb = "inspect" | "calls" | "cost" | "cache" | "timeline" | "why-stopped" | "explain";
const READ_VERBS: readonly ReadVerb[] = ["inspect", "calls", "cost", "cache", "timeline", "why-stopped", "explain"];

export const READ_HELP = `${READ_VERBS.map((verb) => `pancode ${leafSpec(telemetryLeaves, `telemetry ${verb}`).usage}`).join("\n")}

<session> is a session id or a session directory, given as an argument or as
--session <session>, the form telemetry tokens takes. Session spend covers the
calls the session's journal owns on every branch, plus the worker runs it referenced;
a fork child folds its own calls, and inspect adds the lineage total. --json
emits the read-model DTO the TUI, ACP and GUI serve. explain also takes a
usage report's repo:<window> reference, refolded over that window ending now.
cost --days folds the window usage report reads: the sessions and runs of one
repository (--repo) or of every repository, over the last <n> days. cost --by
defaults to role, and to model with --run. calls --run <run-id> without a
session lists that run's own calls. Given a fleet root (fleet-<hex>), inspect
and cost --run roll up the root's scope and every step run it settled.
--imported <install-id> on any of these reads the scopes telemetry import placed
from that installation instead of your own; the two are never folded together.
`;

/** The flags of all read commands together; each one's spec says which it takes. */
interface ReadFlags {
	json?: boolean;
	session?: string;
	run?: string;
	role?: string;
	disposition?: string;
	turn?: string;
	from?: string;
	to?: string;
	limit?: number;
	by?: "role" | "model" | "turn";
	repo?: string;
	days?: number;
	imported?: string;
}

function list<T extends string>(
	value: string | undefined,
	allowed: readonly T[],
	flag: string,
): T[] | string | undefined {
	if (value === undefined) return undefined;
	const items = value.split(",").filter((item) => item.length > 0);
	const bad = items.find((item) => !allowed.includes(item as T));
	return bad === undefined ? (items as T[]) : `--${flag} does not accept ${bad}`;
}

function loadSession(stateDir: string, target: string): SessionSource | null {
	const resolved = resolveTelemetryTarget(stateDir, target);
	if (resolved.kind === "archive" || (resolved.kind === "directory" && !resolved.exists)) return null;
	return loadSessionTelemetrySource(stateDir, resolved.id, resolved.kind === "directory" ? resolved.path : undefined);
}

/** The session scope's seal verdict, so a seal that fails reads as failed rather than as a healthy journal. */
function sessionSeal(stateDir: string, target: string, sessionId: string): SealVerdict | null {
	const resolved = resolveTelemetryTarget(stateDir, target);
	const directory = resolved.kind === "directory" ? resolved.path : telemetrySessionDirectory(stateDir, sessionId);
	try {
		return verifyTelemetryScope(readTelemetryScopeFilesSync(directory));
	} catch {
		return null;
	}
}

function sealLine(seal: SealVerdict | null): string {
	return `seal      ${
		seal === null
			? "not read"
			: seal.status === "verified"
				? `verified at ${seal.sealedAt}`
				: seal.status === "unsealed"
					? `unsealed (${seal.reason})`
					: `failed: ${describeSealMismatch(seal.mismatch)}`
	}`;
}

const show = (quantity: Quantity) => quantity.display;
/** A re-prefill or its bill, worded as the upper bound the journal records (CTX-16). */
const bound = (quantity: Quantity) => renderUpperBound(quantity.fact, quantity.display);

/** A close only the ledger recorded has no reason, so none is printed (#434 §6.1). */
function lifetimeState(lifetime: SessionTelemetryV1["lifetime"]): string {
	if (lifetime.closed)
		return `closed${lifetime.closed.reason ? ` ${lifetime.closed.reason}` : ""} at ${lifetime.closed.at}`;
	switch (lifetime.state) {
		case "open":
			return "open";
		case "ended-abnormally":
			return "ended without a close";
		case "unverifiable":
			return "open or ended on another host";
		default:
			return "no owner to check";
	}
}

function printSession(dto: SessionTelemetryV1, seal: SealVerdict | null = null): string {
	const journal = dto.journal;
	const lines = [
		`session ${dto.sessionId}${dto.modes.length > 0 ? ` (${dto.modes.join(" → ")} mode)` : ""}`,
		`journal   ${journal.present ? `${journal.records} records` : "none"} · ${journal.skipped} skipped · ${journal.damaged} damaged · ${journal.gapRecords} gaps (${journal.droppedRecords} dropped)`,
		sealLine(seal),
		`lifetime  ${dto.lifetime.firstRecordAt ?? "no records"} → ${dto.lifetime.lastRecordAt ?? "no records"} · ${lifetimeState(dto.lifetime)}`,
	];
	if (dto.lineage.parent)
		lines.push(
			`forked    from ${dto.lineage.parent.sessionId} at ${dto.lineage.parent.turnId}${
				dto.lineage.totals ? ` · lineage ${show(dto.lineage.totals.tokens)} tokens, ${show(dto.lineage.totals.usd)}` : ""
			}${dto.lineage.unreadableAncestors > 0 ? ` · ${dto.lineage.unreadableAncestors} unreadable ancestor(s)` : ""}`,
		);
	const counts = dto.own.counts;
	const tokens = dto.own.tokens;
	const priced = Object.entries(dto.own.cost.pricedBy)
		.filter(([, count]) => count > 0)
		.map(([by, count]) => `${by} ${count}`)
		.join(", ");
	lines.push(
		`calls     ${show(counts.calls)} calls · ${show(counts.attempts)} attempts · settled ${show(counts.dispositions.settled)} · sent unsettled ${show(counts.dispositions.sentUnsettled)} · no usage ${show(counts.dispositions.settledNoUsage)} · never sent ${show(counts.dispositions.neverSent)} · incomplete ${show(counts.dispositions.incomplete)}`,
		`tokens    input ${show(tokens.input)} · output ${show(tokens.output)} · cache read ${show(tokens.cacheRead)} · cache write ${show(tokens.cacheWrite)} · reasoning ${show(tokens.reasoning)} · prompt ${show(tokens.prompt)} · total ${show(tokens.total)}`,
		`cost      ${show(dto.own.cost.usd)}${priced ? ` (priced by ${priced})` : ""}`,
		`runs      ${dto.runs.count}${dto.runs.unresolved > 0 ? ` (${dto.runs.unresolved} unreadable)` : ""} · ${show(dto.runs.apiCalls)} calls · ${show(dto.runs.tokens)} tokens · ${show(dto.runs.usd)}`,
		`charged   ${show(dto.totals.tokens)} tokens · ${show(dto.totals.usd)}`,
		`main loop PanCode ${show(dto.overhead.harness)} · network ${show(dto.overhead.network)} · model ${show(dto.overhead.model)} · tools ${show(dto.overhead.tool)}`,
		`          bookkeeping-only rounds ${show(dto.overhead.bookkeepingRounds)} re-read ${show(dto.overhead.roundTripTax)} of ${show(dto.overhead.prompt)} prompt tokens`,
	);
	if (dto.transport)
		lines.push(
			`transport ${dto.transport.kind} · continuation ${dto.transport.continuation.display} · pinned to SSE ${dto.transport.sessionPinnedToSse.display}${
				dto.transport.pinReason ? ` (${dto.transport.pinReason})` : ""
			} · WebSocket failures ${show(dto.transport.websocketFailures)} · SSE fallbacks ${show(dto.transport.sseFallbacks)}`,
		);
	if (dto.byRole.length > 0) {
		lines.push("", "by agent role");
		lines.push(
			formatColumns([
				["role", "calls", "tokens", "cost"],
				...dto.byRole.map((row) => [row.role, show(row.calls), show(row.tokens), show(row.usd)]),
			]).trimEnd(),
		);
	}
	return `${lines.join("\n")}\n`;
}

/** A fleet root's roll-up beside its own scope's DTO: the step runs and their spend (`fleetRootCostReport`). */
type FleetRootRollup = { runIds: string[]; calls: Quantity; tokens: Quantity; usd: Quantity };

function printRun(dto: RunTelemetryV1, fleetRoot: FleetRootRollup | null = null): string {
	const row = dto.row;
	const lines = [
		`run ${row.runId}${row.sessionId ? ` (session ${row.sessionId})` : ""} · source ${row.source}`,
		`span      ${row.firstAt ?? "no records"} → ${row.lastAt ?? "no records"}`,
		`journal   ${dto.journal.present ? `${dto.journal.records} records` : "none"} · ${dto.journal.skipped} skipped · ${dto.journal.damaged} damaged · ${dto.journal.gapRecords} gaps`,
		`calls     ${show(row.apiCalls)} API calls · ${show(dto.counts.attempts)} attempts · never sent ${show(dto.counts.dispositions.neverSent)}`,
		`tokens    input ${show(dto.tokens.input)} · output ${show(dto.tokens.output)} · cache read ${show(dto.tokens.cacheRead)} · cache write ${show(dto.tokens.cacheWrite)} · total ${show(dto.tokens.total)}`,
		`cost      ${show(row.usd)}`,
		...(fleetRoot !== null
			? [
					`fleet     root of ${fleetRoot.runIds.length} step run${fleetRoot.runIds.length === 1 ? "" : "s"}${fleetRoot.runIds.length > 0 ? ` (${fleetRoot.runIds.join(", ")})` : ""} · ${show(fleetRoot.calls)} calls · ${show(fleetRoot.tokens)} tokens · ${show(fleetRoot.usd)}`,
				]
			: []),
		dto.settled
			? `settled   ${dto.settled.terminalReason} at ${dto.settled.at} · exit ${dto.settled.processExitCode ?? "unknown"} · repair rounds ${show(dto.settled.repairRounds)}${dto.settled.boundKind ? ` · bound ${dto.settled.boundKind}` : ""}`
			: fleetRoot !== null
				? "settled   a fleet root settles no run of its own; its step runs do"
				: "settled   not yet, or not recorded",
		...(dto.settled
			? [
					`outcome   ${dto.settled.outcome}${dto.settled.outcomeCode ? ` (${dto.settled.outcomeCode})` : ""} · ${dto.settled.agentId} on ${dto.settled.route.connectionId}/${dto.settled.route.wireModelId}`,
				]
			: []),
		sealLine(dto.seal),
	];
	return `${lines.join("\n")}\n`;
}

/** A seat-billed call's premium requests and AI credits; `n/a` for a call that journaled no seat billing. */
function billingCell(billing: CallsReportV1["calls"][number]["billing"]): string {
	if (billing === null) return "n/a";
	const { premiumRequests, nanoAiu } = billing;
	if (premiumRequests.fact.kind === "unknown" && nanoAiu.fact.kind === "unknown") return "unknown";
	return `${premiumRequests.display} premium, ${nanoAiu.display} nAIU`;
}

function printCalls(dto: CallsReportV1): string {
	const rows = dto.calls.map((call) => [
		call.startedAt,
		call.agent.role,
		call.disposition,
		`${call.connection.connectionId}/${call.connection.requestedModel}`,
		call.usage ? show(call.usage.total) : "none",
		show(call.usd),
		show(call.timing.ttft),
		billingCell(call.billing),
		call.stop?.failure ?? "",
	]);
	const header = ["started", "role", "disposition", "connection/model", "tokens", "cost", "ttft", "billing", "failure"];
	const shown =
		dto.matched > dto.calls.length ? `\n${dto.calls.length} of ${dto.matched} matching attempts shown\n` : "";
	return rows.length === 0 ? "no matching attempts\n" : `${formatColumns([header, ...rows])}${shown}`;
}

/** The economy fields some call measured or estimated, in line order; a field nothing measured is left out. */
function knownEconomyFields(total: EconomyQuantities, cash?: EconomyProjection["cash"]): string[] {
	const { display } = total;
	return [
		...(economyTotalKnown(total.marginalCharge) ? [display.extra] : []),
		...(economyTotalKnown(total.apiEquivalent) ? [display.apiEquivalent] : []),
		...(economyTotalKnown(total.seatCredits) ? [`seat ${display.seatCredits}`] : []),
		...(economyTotalKnown(total.energyKwh) ? [`energy ${display.energy}`] : []),
		...(cash !== undefined && cash.currencies.length > 0 ? [`cash ${cash.display}`] : []),
	];
}

/**
 * A cost report's economy as text: the headline extra user cost beside the API equivalent, seat credits, energy and
 * period cash, then each funding pool, each declared fee once per period and the reference rows the comparison used.
 * A field no call measured is not printed. Every figure is the projection's own display; nothing here adds or converts.
 */
export function economyLines(economy: EconomyProjection): string[] {
	const fields = knownEconomyFields(economy.total, economy.cash);
	return [
		`economy: ${fields.length > 0 ? fields.join(" · ") : COST_NOT_MEASURED}`,
		// One pool's figures are the total's, already on the line above.
		...(economy.groups.pool.length > 1
			? economy.groups.pool.map((pool) => {
					const known = [
						...(economyTotalKnown(pool.marginalCharge) ? [pool.display.extra] : []),
						...(economyTotalKnown(pool.apiEquivalent) ? [pool.display.apiEquivalent] : []),
					];
					return `  pool ${pool.key}: ${known.length > 0 ? known.join(" · ") : COST_NOT_MEASURED}`;
				})
			: []),
		...economy.fees.map((fee) => `  fee ${fee.poolId} ${fee.period.kind} from ${fee.period.start}: ${fee.display}`),
		...economy.references.map(
			(row) => `  reference ${row.referenceRowId} as of ${row.asOf} (${row.basis}, ${row.contributions} calls)`,
		),
	];
}

function unmeasuredUsd(usd: Quantity): boolean {
	return usd.display === COST_NOT_MEASURED && usageUnmeasured(usd);
}

function costDisplay(usd: Quantity, economy: Pick<EconomyQuantities, "seatCredits" | "display"> | undefined): string {
	return unmeasuredUsd(usd) ? (creditCost(economy) ?? usd.display) : usd.display;
}

function emitCost(
	dto: CostReportV1,
	target: Parameters<typeof groupCostEconomy>[0],
	json: boolean,
	options?: Parameters<typeof groupCostEconomy>[3],
): number {
	const groupEconomy = json
		? undefined
		: groupCostEconomy(
				target,
				dto.groupBy,
				dto.groups.filter((group) => unmeasuredUsd(group.usd)).map((group) => group.key),
				options,
			);
	return emit(dto, json, (shown) => printCost(shown, groupEconomy));
}

function printCost(dto: CostReportV1, groupEconomy?: ReadonlyMap<string, EconomyQuantities>): string {
	const scope =
		"sessionId" in dto.scope
			? `session ${dto.scope.sessionId}`
			: "runId" in dto.scope
				? `run ${dto.scope.runId}`
				: "fleetRootId" in dto.scope
					? `fleet root ${dto.scope.fleetRootId} (${dto.scope.runIds.length} run scopes)`
					: `${dto.scope.repo === "all" ? "every repository" : `repo ${dto.scope.repo}`} over ${dto.scope.days} d`;
	return `${scope} · ${show(dto.total.calls)} calls · ${show(dto.total.tokens)} tokens · ${costDisplay(dto.total.usd, dto.economy.total)}\n\n${formatColumns(
		[
			[dto.groupBy, "calls", "tokens", "cost"],
			...dto.groups.map((group) => [
				group.key,
				show(group.calls),
				show(group.tokens),
				costDisplay(group.usd, groupEconomy?.get(group.key)),
			]),
		],
	)}\n${economyLines(dto.economy).join("\n")}\n`;
}

function printCache(dto: CacheReportV1): string {
	const v = dto.verdicts;
	const unreported = unreportedCacheReadWords(dto.cacheRead.fact);
	const lines = [
		...(dto.share
			? [`cached share ${dto.share.display} (session), last turn ${dto.lastTurnShare?.display ?? "unknown"}`]
			: []),
		`verdicts  hot ${v.hot} · partial ${v.partial} · cold ${v.cold} · small ${v.small} · unknown ${v.unknown}`,
		...(unreported === null ? [] : [`reads     ${unreported}`]),
		`tokens    cache read ${show(dto.cacheRead)} · cache write ${show(dto.cacheWrite)} · uncached prefill ${show(dto.uncachedPrefill)} · re-prefilled ${bound(dto.rePrefilled)}`,
		`bill      ${bound(dto.breakUsd)}`,
		...(dto.engineFloor ?? []).map(
			(floor) =>
				`engine floor  ${floor.route} resumes at ${renderCount(floor.granularity)}-token blocks: ${floor.calls} calls hot (engine-floor), engine floor re-prefill ${renderUpperBound(floor.rePrefilled, renderCount(floor.rePrefilled))}`,
		),
	];
	if (dto.breaks.length > 0)
		lines.push(
			"",
			formatColumns([
				["at", "verdict", "share", "causes", "first divergent section", "re-prefilled", "bill"],
				...dto.breaks.map((row) => [
					row.at,
					row.verdict,
					row.share?.display ?? "unknown",
					row.expectedColdReasons.join(",") || "unattributed",
					row.firstDivergentSection.display,
					bound(row.rePrefilled),
					bound(row.breakUsd),
				]),
			]).trimEnd(),
		);
	if (dto.byCause.length > 0)
		lines.push(
			"",
			formatColumns([
				["cause", "breaks", "re-prefilled", "bill"],
				...dto.byCause.map((row) => [row.cause, String(row.breaks), bound(row.rePrefilled), bound(row.breakUsd)]),
			]).trimEnd(),
		);
	return `${lines.join("\n")}\n`;
}

const MESSAGE_SLOT_WORDS = {
	"finish-turn": "at the end of a turn",
	"prepare-next-turn": "after the next turn was prepared",
	prompt: "with a new prompt",
} as const;
const MESSAGE_WAIT_WORDS = {
	"operator-stop": "an operator stop",
	interrupt: "an interrupt",
	"prompt-not-started": "a prompt that never started",
	"session-move": "a session move",
	"run-cancelled": "a canceled run",
} as const;
const MESSAGE_REMOVAL_WORDS = {
	removed: "removed by the operator",
	"sent-now": "taken off the queue to send now",
	"to-editor": "moved back to the composer",
	restored: "restored to the composer",
	cancelled: "dropped unsent",
	resubmitted: "taken off the queue to send as a fresh prompt",
	taken: "taken off the queue and read mid-turn",
	withdrawn: "withdrawn before delivery",
	"not-started": "dropped because its prompt never started",
} as const;

function messageStepWords(entry: Extract<TimelineV1["entries"][number], { kind: "message" }>): string {
	const since = entry.sinceSubmit.display;
	const lane = entry.lane === "follow-up" ? "a follow-up" : entry.lane === "steer" ? "a steer" : "a prompt";
	const byMachine = entry.by === "machine" ? " from a peer" : "";
	switch (entry.step) {
		case "submitted":
		case "queued":
			return `${entry.step === "queued" ? "queued" : "submitted"} as ${lane}${byMachine} · ${entry.chars?.display ?? "?"} chars`;
		case "lane-changed":
			return `changed to ${lane} by ${entry.changedBy ?? "unknown"} · ${since} after submit`;
		case "held":
			return `held by ${entry.why ? MESSAGE_WAIT_WORDS[entry.why] : "unknown"} · ${since} after submit`;
		case "released":
			return `released by a new prompt · ${since} after submit`;
		case "handed-over":
			return entry.lane === "prompt"
				? `handed to the engine as a prompt · ${since} after submit`
				: `handed over as ${lane} ${entry.slot ? MESSAGE_SLOT_WORDS[entry.slot] : ""} · ${since} after submit`;
		case "returned":
			return `returned to the queue by ${entry.why ? MESSAGE_WAIT_WORDS[entry.why] : "unknown"} · ${since} after submit`;
		case "carried":
			return `carried by ${entry.callId} attempt ${entry.attempt} (${entry.callDisposition}${entry.callFailure ? `, ${entry.callFailure}` : ""}) · ${since} after submit`;
		default:
			return `${entry.reason ? MESSAGE_REMOVAL_WORDS[entry.reason] : "removed"} · ${since} after submit`;
	}
}

function printTimeline(dto: TimelineV1): string {
	const lines = dto.entries.map((entry) => {
		switch (entry.kind) {
			case "call":
				return `${entry.at}  call     ${entry.agent.role} ${entry.disposition}${entry.failure ? ` (${entry.failure})` : ""} · ${show(entry.tokens)} tokens · ${show(entry.usd)} · cache ${entry.cacheVerdict}`;
			case "turn":
				return `${entry.at}  turn     ${entry.stopReason}${entry.cause ? ` on ${entry.cause}` : ""}${entry.stage ? ` at ${entry.stage}` : ""} · ${entry.callIds.length} call(s), ${entry.retries} retries${entry.duration ? ` · ${entry.duration.display}` : ""}`;
			case "run":
				return `${entry.at}  run      ${entry.runId} ${entry.event}${entry.terminalReason ? ` (${entry.terminalReason})` : ""}`;
			case "compaction":
				return `${entry.at}  compact  ${entry.outcome} · ${entry.callIds.length} call(s)${entry.duration ? ` · ${entry.duration.display}` : ""}`;
			case "session":
				return `${entry.at}  session  ${entry.event}${entry.detail ? ` ${entry.detail}` : ""}`;
			case "gap":
				return `${entry.at}  gap      ${entry.sink} ${entry.reason} × ${entry.count}`;
			case "config": {
				const paths = entry.paths
					? [...entry.paths.hotReload, ...entry.paths.nextTurn, ...entry.paths.restartRequired]
					: [];
				return `${entry.at}  config   ${entry.event}${entry.source ? ` by ${entry.source}` : ""}${paths.length > 0 ? ` · ${paths.join(", ")}` : ""}`;
			}
			case "budget":
				return `${entry.at}  budget   ${entry.event} ${entry.level} · spend ${entry.spend.display}${entry.projected ? ` + ${entry.projected.display} pending` : ""} of ${entry.ceiling.display}${entry.waited ? ` · waited ${entry.waited.display}` : ""}${entry.outcome ? ` · ${entry.outcome}` : ""}${entry.raisedTo ? ` to ${entry.raisedTo.display}` : ""}${entry.raisedBy ? ` by ${entry.raisedBy}` : ""}`;
			case "tool":
				return `${entry.at}  tool     ${entry.tool} ${entry.outcome}${entry.blocked ? ` (${entry.blocked})` : ""} · ${entry.duration.display}${entry.parked ? ` · parked ${entry.parked.display}` : ""}${entry.resultBytes ? ` · ${entry.resultBytes.display} bytes` : ""}`;
			case "middleware":
				return `${entry.at}  rule     ${entry.ruleId} at ${entry.hook} · ${entry.effects.join(", ")}${entry.severity ? ` · ${entry.severity}` : ""}${entry.evidence ? ` · ${entry.evidence}` : ""}`;
			case "auth":
				return `${entry.at}  auth     ${entry.provider} ${entry.trigger} · ${entry.outcome}${entry.attempted ? "" : " without a refresh call"} · ${entry.duration.display}`;
			case "prompt":
				return `${entry.at}  prompt   layout v${entry.layoutVersion} · ${entry.sections} sections · ${entry.tokens.display} tokens`;
			case "context":
				return `${entry.at}  context  ${entry.source} · window ${entry.window.effective} (${entry.window.source})${entry.estimated ? ` · estimated ${entry.estimated.display}` : ""}${entry.reconciled ? ` · provider ${entry.reconciled.display}` : ""}`;
			case "system-one":
				return `${entry.at}  s1       ${entry.point} ${entry.outcome} · ${entry.latency.display} of ${entry.deadline.display}${entry.routes.some((route) => route.breaker) ? ` · breaker ${entry.routes.flatMap((route) => (route.breaker ? [`${route.engine} ${route.breaker}`] : [])).join(", ")}` : ""}`;
			case "message":
				return `${entry.at}  message  ${entry.messageId} ${messageStepWords(entry)}`;
			case "worker-channel":
				return `${entry.at}  channel  ${entry.runId} ${entry.lane} ${entry.failure}${entry.frameType ? ` on ${entry.frameType}` : ""}${entry.errno ? ` (${entry.errno})` : ""}${entry.afterExit ? " after exit" : ""}`;
			default:
				return `${entry.at}  quota    ${entry.provider} ${entry.source}${entry.limitReached ? " · limit reached" : ""} · ${entry.windows.map((window) => `${window.key} ${window.usedPct.display}`).join(", ")}`;
		}
	});
	return lines.length === 0 ? "no entries\n" : `${lines.join("\n")}\n`;
}

function printWhyStopped(dto: WhyStoppedV1): string {
	return `session ${dto.sessionId}: ${dto.state}\n${dto.findings.map((line) => `  ${line}`).join("\n")}\n`;
}

const UPPER_BOUND_METRICS: ReadonlySet<string> = new Set(["rePrefilled", "breakUsd"]);

function printExplanation(dto: ExplanationV1): string {
	const ids = (label: string, values: readonly string[]) =>
		values.length === 0
			? []
			: [`${label} (${values.length}): ${values.slice(0, 8).join(" ")}${values.length > 8 ? " …" : ""}`];
	return `${[
		`${dto.ref} = ${UPPER_BOUND_METRICS.has(parseFactRef(dto.ref)?.metric ?? "") ? bound(dto.value) : dto.value.display}`,
		`rule: ${dto.rule}`,
		`fold version ${dto.foldVersion}`,
		...ids("calls", dto.from.callIds),
		...ids("runs", dto.from.runIds),
		...(dto.from.omitted > 0 ? [`${dto.from.omitted} more contributing attempts not listed`] : []),
	].join("\n")}\n`;
}

function emit<T>(dto: T, json: boolean, text: (dto: T) => string): number {
	process.stdout.write(json ? `${JSON.stringify(dto, null, 2)}\n` : text(dto));
	return 0;
}

export async function runTelemetryReadCommand(command: ReadVerb, argv: ReadonlyArray<string>): Promise<number> {
	const read = readCommand(leafSpec(telemetryLeaves, `telemetry ${command}`), argv, READ_HELP);
	if (typeof read === "number") return read;
	const flags: ReadFlags = read.flags;
	const { json = false, run: runId, imported, by, days } = flags;
	// Imported scopes read as their own state directory, so nothing here mixes them into the operator's (#434).
	const stateDir = imported === undefined ? pancodeStateDir() : telemetryImportedStateDir(pancodeStateDir(), imported);
	const selector = flags.session ?? read.positional[0];
	// A session selector is an id, a unique prefix or a name (C13); an imported install's scopes take exact ids only.
	const selected =
		selector === undefined || command === "explain" || imported !== undefined
			? undefined
			: resolveSessionSelector(stateDir, selector);
	if (selected !== undefined && "miss" in selected) {
		printError(selected.miss);
		return 1;
	}
	const target = selected?.id ?? selector;
	// A window report lists the operator's declared pools' fees once per period; one run or session carries none, and
	// an imported install's scopes were never funded by them.
	const pools = imported === undefined ? { pools: validateSettingsFile().settings.funding } : {};
	const blind = imported === undefined ? blindRuns(() => openRunRegistry().list()) : new Set<string>();
	const told = <T extends SessionSource | RepoSource>(source: T): T => {
		if (blind.size > 0) process.stderr.write(`pancode telemetry: ${BLIND_RUNS_NOTE}\n`);
		return withoutRuns(source, blind);
	};
	const refuseBlind = (id: string): number => {
		printError(`run ${id}: ${BLIND_RUNS_NOTE}`);
		return 1;
	};
	if (runId !== undefined && blind.has(runId)) return refuseBlind(runId);
	try {
		if (command === "explain") {
			const ref = target === undefined ? null : parseFactRef(target);
			if (!ref) return read.usageError(`not a telemetry reference: ${target}`);
			const explained =
				ref.scope === "run"
					? explain(target as string, { runId: ref.owner, run: loadRunCallsTelemetrySource(stateDir, ref.owner) })
					: isRepoRef(ref)
						? await explainRepoRef(stateDir, target as string, ref.owner)
						: (() => {
								const session = loadSessionTelemetrySource(stateDir, ref.owner);
								return session ? explain(target as string, { session }) : null;
							})();
			if (!explained) {
				printError(`nothing in the journals resolves ${target}`);
				return 1;
			}
			const coder = [ref.owner, ...(explained.from.runIds ?? [])].find((id) => blind.has(id));
			if (coder !== undefined) return refuseBlind(coder);
			return emit(explained, json, printExplanation);
		}
		if (
			target === undefined &&
			runId !== undefined &&
			(command === "inspect" || command === "cost" || command === "calls")
		) {
			const run =
				command === "inspect" ? loadRunTelemetrySource(stateDir, runId) : loadRunCallsTelemetrySource(stateDir, runId);
			if (!run.present) {
				printError(`no run journal for ${runId}`);
				return 1;
			}
			// A fleet root settles no run itself; its spend is its step runs' (an imported install has no root records).
			const steps = imported === undefined && command !== "calls" ? fleetRootStepRunIds(runId, stateDir) : null;
			const rollupRuns = () =>
				new Map([
					[runId, command === "cost" ? run : loadRunCallsTelemetrySource(stateDir, runId)],
					...(steps ?? []).map((id) => [id, loadRunCallsTelemetrySource(stateDir, id)] as const),
				]);
			if (command === "inspect") {
				const dto = runTelemetry(runId, run, {}, loadRunScopeFiles(stateDir, runId));
				if (steps === null) return emit(dto, json, printRun);
				const { total } = fleetRootCostReport(runId, rollupRuns(), "model");
				const fleetRoot = { runIds: steps, calls: total.calls, tokens: total.tokens, usd: total.usd };
				return emit({ ...dto, fleetRoot }, json, (shown) => printRun(shown, fleetRoot));
			}
			if (command === "cost") {
				const runs = steps === null ? null : rollupRuns();
				const dto =
					runs === null ? runCostReport(runId, run, by ?? "model") : fleetRootCostReport(runId, runs, by ?? "model");
				return emitCost(
					dto,
					runs === null
						? { kind: "run", runId, source: run }
						: { kind: "repo", source: { owner: runId, sessions: [], runs } },
					json,
				);
			}
			const filter = callFilter(flags, target);
			if (typeof filter === "string") return read.usageError(filter);
			return emit(runCallsReport(runId, run, filter), json, printCalls);
		}
		if (days !== undefined) {
			// The window usage report folds, attributed the same way, so the two print the same spend (#434 §11.1).
			const repoPath = flags.repo === undefined ? undefined : resolve(flags.repo);
			const now = Date.now();
			const window = { from: now - days * 24 * 60 * 60 * 1000, to: now };
			const repo = told((await usageWindow(stateDir, repoPath === undefined ? null : cwdHash(repoPath), days, now)).repo);
			const dto = repoCostReport(repo, { repo: repoPath ?? "all", days }, by ?? "role", { ...pools, window });
			return emitCost(dto, { kind: "repo", source: repo }, json, { ...pools, window });
		}
		if (target === undefined) return read.usageError("name a <session> or a --run");
		if (flags.from !== undefined && flags.to === undefined && command === "timeline")
			return read.usageError("--from requires --to");
		const filter = callFilter(flags, target);
		if (typeof filter === "string") return read.usageError(filter);
		const recorded = loadSession(stateDir, target);
		if (!recorded) {
			printError(`no session ${target} in ${stateDir}`);
			return 1;
		}
		const session = told(recorded);
		switch (command) {
			case "inspect":
				return emit(sessionTelemetry(session), json, (dto) =>
					printSession(dto, sessionSeal(stateDir, target, session.sessionId)),
				);
			case "calls":
				return emit(callsReport(session, filter), json, printCalls);
			case "cost": {
				return emitCost(costReport(session, by ?? "role"), { kind: "session", source: session }, json);
			}
			case "cache":
				return emit(cacheReport(session), json, printCache);
			case "timeline": {
				const { from, to } = filter;
				return emit(timeline(session, from && to ? { from, to } : null), json, printTimeline);
			}
			case "why-stopped":
				return emit(whyStopped(session), json, printWhyStopped);
		}
	} catch (error) {
		printError(`cannot read telemetry: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

/** The attempts `calls` lists; with a session, `--run` narrows it to that run's. */
function callFilter(flags: ReadFlags, session: string | undefined): CallFilter | string {
	const roles = list(flags.role, AgentRole.enum, "role");
	const dispositions = list(flags.disposition, [...Disposition.enum, "incomplete"] as const, "disposition");
	if (typeof roles === "string") return roles;
	if (typeof dispositions === "string") return dispositions;
	const from = isoArg(flags.from, "from");
	const to = isoArg(flags.to, "to");
	if (from instanceof Error) return from.message;
	if (to instanceof Error) return to.message;
	const turns = flags.turn?.split(",").filter((turn) => turn.length > 0);
	return {
		...(roles ? { roles } : {}),
		...(dispositions ? { dispositions } : {}),
		...(turns ? { turnIds: turns } : {}),
		...(flags.run !== undefined && session !== undefined ? { runId: flags.run } : {}),
		...(from ? { from } : {}),
		...(to ? { to } : {}),
		...(flags.limit !== undefined ? { limit: flags.limit } : {}),
	};
}
