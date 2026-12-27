// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** What /rewind reads of a session beside its own snapshots, for the terminal and for an ACP client alike. */

import type { JobRecord } from "../core/job-types.js";
import { readFleetRootRecord } from "../domains/dispatch/fleet-root-record.js";
import { sessionAncestorIds } from "../domains/dispatch/ownership.js";
import { listFleetRuns, readLedgerSnapshot } from "../domains/dispatch/state.js";
import { forkParentSessionId } from "../domains/session/fork-journal.js";
import {
	createWorkspaceSnapshots,
	type WorkspaceSnapshots,
	type WriteSpan,
} from "../domains/workspace-snapshots/index.js";

export interface RewindSession {
	readonly stateDir: string;
	readonly sessionId: string;
	readonly parentSessionId: string | null | undefined;
	/** Any directory inside the work tree. */
	readonly cwd: string;
	readonly jobs: ReadonlyArray<JobRecord>;
}

export const rewindSnapshots = (session: RewindSession): WorkspaceSnapshots => createWorkspaceSnapshots(session);

const ancestorsOf = ({ stateDir, sessionId, parentSessionId }: RewindSession): string[] =>
	sessionAncestorIds(sessionId, parentSessionId, (id) => forkParentSessionId(stateDir, id));

/** A fork starts with no snapshots of its own; the nearest session it came from that has some can still rewind to them. */
export const rewindOriginal = (session: RewindSession): string | undefined =>
	ancestorsOf(session).find((sessionId) => rewindSnapshots({ ...session, sessionId }).list().length > 0);

/** When the runs, playbooks and loop commands of the session, or of one it was forked from, may have written files. */
export function ranBesideTheTurns(session: RewindSession): WriteSpan[] {
	const own = new Set<string | null | undefined>([session.sessionId, ...ancestorsOf(session)]);
	type Time = string | number | null | undefined;
	const span = (from: Time, to: Time): WriteSpan => ({
		from: new Date(from ?? 0).getTime(),
		to: to == null ? Number.POSITIVE_INFINITY : new Date(to).getTime(),
	});
	const runs = readLedgerSnapshot(null, session.stateDir).runs.filter((run) => own.has(run.sessionId));
	const playbooks = listFleetRuns().flatMap(({ id }) => readFleetRootRecord(id) ?? []);
	const loops = session.jobs.filter((job) => own.has(job.owner.sessionId) && job.spec.runner.kind === "command");
	return [
		...runs.map((run) => span(run.startedAt, run.endedAt)),
		...playbooks.filter((root) => own.has(root.session)).map((root) => span(root.startedAt, root.sealedAt)),
		...loops.flatMap(({ createdAt, settled, history, active }) => [
			// A loop keeps its last runs only; before those it may have written at any time.
			...(settled > history.length ? [span(createdAt, history[0]?.startedAt)] : []),
			...[...history, ...(active ? [active] : [])].map((once) => span(once.startedAt ?? once.scheduledAt, once.endedAt)),
		]),
	];
}
