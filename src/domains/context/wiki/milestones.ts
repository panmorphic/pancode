// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic

import type { ContextActivityPhase } from "../../../core/telemetry/live-events.js";
import type { BootstrapProgressSink } from "../bootstrap-types.js";

export const WIKI_MILESTONE_ORDER = ["indexed", "planned", "written", "assembled", "published"] as const;

type WikiMilestoneName = (typeof WIKI_MILESTONE_ORDER)[number];

export interface WikiMilestone {
	name: WikiMilestoneName;
	ok: boolean;
	count: number;
	total: number;
}

const MILESTONE_PHASES: Record<WikiMilestoneName, ContextActivityPhase> = {
	indexed: "codewiki",
	planned: "generate",
	written: "generate",
	assembled: "state",
	published: "state",
};

interface WikiMilestoneInput {
	ok: boolean;
	count: number;
	total: number;
	detail?: string;
}

export interface WikiMilestoneTracker {
	record(name: WikiMilestoneName, input: WikiMilestoneInput): WikiMilestone;
	has(name: WikiMilestoneName): boolean;
	next(): WikiMilestoneName | undefined;
	snapshot(): readonly WikiMilestone[];
	prospective(name: WikiMilestoneName, input: Omit<WikiMilestoneInput, "detail">): readonly WikiMilestone[];
}

function freezeMilestone(name: WikiMilestoneName, input: Omit<WikiMilestoneInput, "detail">): WikiMilestone {
	if (
		!Number.isSafeInteger(input.count) ||
		input.count < 0 ||
		!Number.isSafeInteger(input.total) ||
		input.total < 0 ||
		input.count > input.total
	) {
		throw new Error(`invalid wiki milestone counts for ${name}: ${input.count}/${input.total}`);
	}
	return Object.freeze({
		name,
		ok: input.ok,
		count: input.count,
		total: input.total,
	});
}

/**
 * Per-invocation ordered milestone tracker for wiki generation. Enforces the
 * five milestones in exact sequence, retains immutable snapshots, and reports
 * each transition through the existing progress sink without adding a new
 * telemetry phase.
 */
export function createWikiMilestoneTracker(onProgress?: BootstrapProgressSink): WikiMilestoneTracker {
	const recorded: WikiMilestone[] = [];

	const assertExpected = (name: WikiMilestoneName): void => {
		const expected = WIKI_MILESTONE_ORDER[recorded.length];
		if (expected !== name) {
			throw new Error(`wiki milestone out of order: expected ${expected ?? "none"}, received ${name}`);
		}
	};

	return {
		record(name, input) {
			assertExpected(name);
			const entry = freezeMilestone(name, input);
			recorded.push(entry);
			onProgress?.({
				phase: MILESTONE_PHASES[name],
				status: entry.ok ? "completed" : "failed",
				message: `wiki milestone ${name}: ${entry.ok ? "pass" : "fail"}`,
				current: entry.count,
				total: entry.total,
				...(input.detail ? { detail: input.detail } : {}),
			});
			return entry;
		},
		has(name) {
			return recorded.some((entry) => entry.name === name);
		},
		next() {
			return WIKI_MILESTONE_ORDER[recorded.length];
		},
		snapshot() {
			return Object.freeze([...recorded]);
		},
		prospective(name, input) {
			assertExpected(name);
			const entry = freezeMilestone(name, input);
			return Object.freeze([...recorded, entry]);
		},
	};
}
