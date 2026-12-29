// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { clockLocal } from "../../core/format-time.js";
import { type JobRecord, jobPollFailure } from "../../core/job-types.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { loopLabel } from "../../session-control/loop-command.js";

const priority = { failing: 0, running: 1, waiting: 2, paused: 3 };

function loopState(job: JobRecord): keyof typeof priority {
	if (job.persistenceError !== null || (job.state === "active" && job.failedPolls)) return "failing";
	if (job.active || job.delivery?.state === "running") return "running";
	return job.state === "paused" ? "paused" : "waiting";
}

export function compareLoopPriority(left: JobRecord, right: JobRecord): number {
	return (
		priority[loopState(left)] - priority[loopState(right)] ||
		(left.nextDueAt ?? Number.POSITIVE_INFINITY) - (right.nextDueAt ?? Number.POSITIVE_INFINITY) ||
		left.id.localeCompare(right.id)
	);
}

function detail(job: JobRecord, state: keyof typeof priority): string {
	if (job.persistenceError !== null) return "not saved";
	if (state === "failing") {
		const code = jobPollFailure(job)?.exitCode;
		return code ? `exit ${code}` : "poll failed";
	}
	return state === "paused" || job.nextDueAt === null ? "" : `next ${clockLocal(job.nextDueAt).slice(0, 5)}`;
}

/** Project once per change, from the same priority-ordered snapshot as the opened footer. */
export function loopWords(jobs: readonly JobRecord[]) {
	const job = jobs[0];
	if (!job) return null;
	const state = loopState(job);
	const { settled, spec } = job;
	const count = spec.count;
	return {
		state,
		name: sanitizeCallTargetText(redactSecretString(loopLabel(job, Infinity).slice(1, -1))),
		count: count === null ? `${settled} ${settled === 1 ? "run" : "runs"}` : `${settled}/${count}`,
		share: count === null ? null : settled / count,
		more: jobs.length > 1 ? `  +${jobs.length - 1}` : "",
		detail: detail(job, state),
	};
}
export type LoopWords = NonNullable<ReturnType<typeof loopWords>>;
