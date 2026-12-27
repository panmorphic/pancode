// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TelemetryContext } from "../../core/telemetry/context.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import { makeTelemetryRecord } from "../../core/telemetry/envelope.js";
import type { JournalEventName } from "../../core/telemetry/events.js";
import { newProcessId } from "../../core/telemetry/ids.js";
import type { TelemetrySink } from "../../core/telemetry/producer.js";
import { registerProcessTelemetrySink } from "../../core/telemetry/producer.js";
import type { MachineRecord } from "./machine-records.js";
import { appendMachineRecords } from "./machine-records.js";

/** Eight hours of ten-second windows, about the longest stretch a report asks after; older ones drop. */
const HEALTH_WINDOWS = 2880;
/** Everything else a process emits with no session or run is read by nobody, so it is not kept. */
const KEPT: ReadonlySet<JournalEventName> = new Set([
	"quota.read",
	"host.state_changed",
	"health.sampled",
	"call.started",
	"call.settled",
]);

export type HealthWindow = TelemetryRecord<"health.sampled">;
type ProcessFact = TelemetryRecord<"quota.read"> | HealthWindow;

const healthWindows: HealthWindow[] = [];
const listeners = new Set<(fact: ProcessFact) => void>();

/** This process's health windows, oldest first (#434). */
export function processHealthWindows(): readonly HealthWindow[] {
	return healthWindows;
}

/** Hear each quota reading and health window this process records from now on. */
export function subscribeProcessFacts(listener: (fact: ProcessFact) => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export interface ProcessRecords extends TelemetrySink {
	readonly processId: string;
	/** The calls this process made with no session or run, whole since it started. */
	calls(): readonly TelemetryRecord[];
	/** Resolves once everything enqueued so far is priced or on disk. */
	flush(): Promise<void>;
	close(): Promise<void>;
}

/**
 * Owns every record whose context names neither a session nor a run (#434). Quota readings and host states are facts
 * about the machine and go to its one file; health and calls are this process's own and stay in memory.
 */
export function createProcessRecords(stateDir: string, unavailable: () => void): ProcessRecords {
	const processId = newProcessId();
	const context: TelemetryContext = { sessionId: null, processId, agent: { role: "main", id: processId } };
	const calls: TelemetryRecord[] = [];
	const unwritten: MachineRecord[] = [];
	let work: Promise<void> = Promise.resolve();
	const enqueue: TelemetrySink["enqueue"] = (pending) => {
		const record = makeTelemetryRecord(pending.kind, pending.data, pending.ctx, {
			t: new Date(pending.wallMs).toISOString(),
			mono: pending.mono,
		}) as TelemetryRecord;
		if (record.k === "quota.read" || record.k === "host.state_changed") {
			unwritten.push(record);
			work = work
				.then(async () => {
					const batch = unwritten.splice(0);
					if (batch.length > 0) await appendMachineRecords(stateDir, batch);
				})
				.catch(unavailable);
		} else if (record.k === "health.sampled") {
			healthWindows.push(record);
			if (healthWindows.length > HEALTH_WINDOWS) healthWindows.shift();
		} else {
			// Pricing is cold work the producer never waits for (#434, rule13).
			work = work
				.then(async () => {
					const economy = await import("./economy-settlement.js");
					if (record.k === "call.started") economy.noteCallStarted(record.data);
					else if (record.k === "call.settled") record.data = economy.stampCallEconomics(record.data, pending.wallMs);
					calls.push(record);
				})
				.catch(unavailable);
		}
		if (record.k === "quota.read" || record.k === "health.sampled") for (const listener of listeners) listener(record);
		return true;
	};
	const records: ProcessRecords = {
		processId,
		enqueue,
		admits: (kind) => KEPT.has(kind),
		calls: () => calls,
		flush: () => work,
		close() {
			unregister();
			return work;
		},
	};
	const unregister = registerProcessTelemetrySink(context, records);
	return records;
}
