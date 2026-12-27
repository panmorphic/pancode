// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { providerFallbackDigests } from "../core/provider-checkpoint-handle.js";
import type { FoldCursor } from "../domains/context/index.js";
import { foldWorkingSet } from "../domains/context/working-set/fold.js";
import { projectWorkingSet } from "../domains/context/working-set/project.js";
import type { SessionContract } from "../domains/session/contract.js";
import type { SessionEntry } from "../domains/session/entries.js";
import { withProviderCheckpointMeasurements } from "../domains/session/entries.js";
import type { AgentMessage } from "../engine/types.js";
import {
	activeEntriesBeforeCompactionCut,
	type RehydrateChatPanelOptions,
	type ReplayRender,
	renderReplayElements,
} from "./session-replay-messages.js";

interface ModelReplayOptions extends RehydrateChatPanelOptions {
	/**
	 * Render as of one request preparation (SPEC §1.1, §2.2): rows after `hwm` did not exist then, and `leaf` picks
	 * the path. A cursor replaces `activeLeafTurnId` and `uptoTurnId`. Without one the whole file renders, and
	 * `uptoTurnId` keeps the live `/tree` meaning, display truncation after the fold.
	 */
	cursor?: FoldCursor;
}

/** The replay options of the open session: an encrypted reasoning block replays only on the connection that made it. */
export function sessionReplayOptions(
	options: RehydrateChatPanelOptions,
	session: Pick<SessionContract, "current"> | undefined,
): ModelReplayOptions {
	const routeConnection = session?.current()?.connection;
	return { ...options, ...(routeConnection ? { routeConnection } : {}) };
}

/**
 * Truncate to the cursor's `hwm` before anything is folded, so a later record cannot reach a past render (F11). A
 * null `hwm` is an empty ledger; one the file does not hold leaves the file whole, as `uptoTurnId` always has.
 */
export function throughHwm(entries: ReadonlyArray<SessionEntry>, hwm: string | null): ReadonlyArray<SessionEntry> {
	if (hwm === null) return [];
	const end = entries.findIndex((entry) => entry.turnId === hwm);
	return end < 0 ? entries : entries.slice(0, end + 1);
}

function atCursor(
	entries: ReadonlyArray<SessionEntry>,
	options: ModelReplayOptions,
): { entries: ReadonlyArray<SessionEntry>; options: ModelReplayOptions } {
	const { cursor, activeLeafTurnId: _leaf, uptoTurnId: _upto, ...rest } = options;
	if (cursor === undefined) return { entries, options };
	return {
		entries: throughHwm(entries, cursor.hwm),
		options: { ...rest, ...(cursor.leaf !== null ? { activeLeafTurnId: cursor.leaf } : {}) },
	};
}

/**
 * Build provider-facing replay messages from the durable session ledger.
 * Projection always honors existing eviction and recall entries; the enabled
 * setting gates creation of new evictions, not replay of durable state.
 * Visible transcript and export callers intentionally keep using the raw
 * rehydration helpers so eviction remains a model projection, not data loss.
 */
export function buildModelReplayAgentMessagesFromTurns(
	entries: ReadonlyArray<SessionEntry>,
	options: ModelReplayOptions = {},
): AgentMessage[] {
	return renderModelReplay(entries, options).messages;
}

/**
 * `render(stream, cursor)` (SPEC §2.1): the replay elements in the order §2.2 fixes, with each element's
 * source row id in parallel. The alias mark comes from every branch through `hwm`, because the fold reads the
 * truncated file whole before it selects the path.
 */
export function renderModelReplay(
	stream: ReadonlyArray<SessionEntry>,
	replayOptions: ModelReplayOptions = {},
): ReplayRender {
	const { entries: truncated, options } = atCursor(stream, replayOptions);
	const activeLeafTurnId = options.activeLeafTurnId ?? options.uptoTurnId;
	let entries = withProviderCheckpointMeasurements(truncated);
	const active = activeEntriesBeforeCompactionCut(entries, options, false);
	const resolved = providerFallbackDigests(active);
	const latest = [...active].reverse().find((entry) => entry.kind === "compactionSummary");
	if (
		latest?.kind === "compactionSummary" &&
		latest.providerCheckpoint &&
		resolved.has(latest.providerCheckpoint.digest)
	)
		entries = entries.filter((entry) => entry.kind !== "compactionSummary" || !entry.providerCheckpoint);
	const projected = projectWorkingSet(entries, foldWorkingSet(entries, activeLeafTurnId), activeLeafTurnId);
	return renderReplayElements(projected, { ...options, skillContextEntries: entries });
}
