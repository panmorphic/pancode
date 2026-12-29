// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AutonomyExposure } from "../lib/autonomy/autonomy.js";
import type { ToolInvokeOptions } from "../tools/registry/contract.js";

/**
 * Keeps the operator's screen reserved across the rounds of one harness card, so
 * a model question cannot take it between two of them. Created and released by
 * the card's owner, never derived from model arguments.
 */
export interface HarnessHold {
	/** Ends the reservation; later calls do nothing. */
	release(): void;
	/** Runs once when the reservation ends, immediately if it already has. */
	onRelease(listener: () => void): void;
}

export function createHarnessHold(): HarnessHold {
	let released = false;
	const listeners: Array<() => void> = [];
	return {
		release() {
			if (released) return;
			released = true;
			for (const listener of listeners.splice(0)) listener();
		},
		onRelease(listener) {
			if (released) listener();
			else listeners.push(listener);
		},
	};
}

type AskUserInterviewStatus = "idle" | "active" | "complete" | "cancelled";

/**
 * Where an operator answer written ahead came from: the `pancode run
 * --answers` file and the entry of it that matched (WTF-P 0.8.3 B1). The
 * answer is the operator's, recorded so a reader can tell it from one typed
 * live and from one PanCode chose when nobody answered.
 */
export interface ScriptedAnswerSource {
	file: string;
	rule: string;
}

export interface AskUserTranscriptQuestion {
	question: string;
	header?: string;
	options?: Array<{ label: string; description?: string }>;
	multi_select?: boolean;
	/** The question was the operator's own choice; nobody could answer it for them. */
	operator_only?: true;
}

export interface AskUserTranscriptAnswer {
	question: string;
	/** The whole answer on one line: the chosen labels, then the typed text. */
	answer: string;
	/**
	 * The option labels the operator chose, in list order. Absent when they only
	 * typed. Present with no {@link value} is a label-only answer.
	 */
	options?: string[];
	/**
	 * The operator's typed text, exactly as submitted. Absent when they only
	 * chose. Recording an option label without this is what lost the figures in
	 * issue #228.
	 */
	value?: string;
	/** PanCode chose this answer because nobody answered within the unattended window (#421). */
	auto?: true;
	/** The answer came from the operator's `run --answers` file. */
	scripted?: ScriptedAnswerSource;
}

export interface AskUserTranscriptDecision {
	key: string;
	value: string;
	label?: string;
	/** The chosen labels behind {@link value}, when the answer had any. Harness-derived. */
	options?: string[];
	/** The typed text behind {@link value}, when the answer had any. Harness-derived. */
	text?: string;
	source_question?: string;
	/**
	 * `agent` when PanCode chose the answer because nobody answered in time
	 * (#421), with the options it passed over and why. Harness-derived; the
	 * decision board records it as PanCode's decision, not the operator's.
	 */
	source?: "agent";
	alternatives?: string[];
	rationale?: string;
	/**
	 * The operator's own answer to an `operator_only` question: the one record
	 * of a choice only they may make. Harness-derived, never model-supplied, and
	 * never set on an answer PanCode chose for an absent operator.
	 */
	operator_choice?: true;
	/** The operator's answer came from a `run --answers` file; never set with `source: "agent"`. */
	scripted?: ScriptedAnswerSource;
}

interface AskUserTranscriptRound {
	round: number;
	requestedAt: string;
	answeredAt?: string;
	timedOutAt?: string;
	questions: AskUserTranscriptQuestion[];
	answers: AskUserTranscriptAnswer[];
	cancelled?: boolean;
}

export interface AskUserToolPolicy {
	planOnly?: boolean;
	/** A plan card was answered with anything but keeping the plan: work or a revision follows and may still need the operator. */
	asksAfterClose?: boolean;
	/** The interview the same operator prompt closed before this continuation turn began (C-25). */
	closedEarlier?: AskUserToolPolicy;
	id: string;
	status: AskUserInterviewStatus;
	startedAt: string;
	updatedAt: string;
	endedAt?: string;
	sessionId?: string;
	turnId?: string;
	transcriptPath?: string;
	/** Monotonic exposure fact for live presentation and durable replay. */
	exposure?: AutonomyExposure;
	summary?: string;
	rounds: AskUserTranscriptRound[];
	decisions: AskUserTranscriptDecision[];
	inFlight: boolean;
	cancelled: boolean;
	answerCount: number;
	callCount: number;
	maxCalls: number;
	askedQuestionKeys: Set<string>;
}

export interface AskUserOption {
	label: string;
	description?: string;
}

export interface AskUserQuestion {
	question: string;
	header?: string;
	options?: AskUserOption[];
	multi_select?: boolean;
	/**
	 * Index into `options` the list opens focused on. Set by harness callers
	 * only: the model's input is rebuilt field by field in `normalizeAskUserQuestions`,
	 * which does not carry it, so a model question always opens on its first option.
	 */
	defaultOption?: number;
	/**
	 * The options are the whole answer: no Other row, typed answer or note. Harness
	 * callers only, for a choice whose code reads the picked label and nothing else.
	 */
	fixedChoices?: boolean;
	/**
	 * A choice only the operator may make: which research question or hypothesis
	 * to pursue, or confirmation of a hazardous experiment. Asked alone; nobody
	 * answers it for an absent operator, and only the operator's own answer
	 * becomes a decision marked `operator_choice`.
	 */
	operator_only?: true;
	/**
	 * The checkpoint an extension's interview question settles, as the extension
	 * declared it. Harness callers only; a `run --answers` entry matches it by `id`.
	 */
	checkpoint?: string;
}

export interface AskUserAnswer {
	question: string;
	/** The whole answer on one line: the chosen labels, then the typed text. */
	answer: string;
	/**
	 * The option labels the operator chose, in list order. Absent when they only
	 * typed. Present with no {@link value} is a label-only answer, which is how a
	 * reader tells "they picked the option" from "they picked it and typed a
	 * figure" (issue #228).
	 */
	options?: string[];
	/** The operator's typed text, exactly as submitted. Absent when they only chose. */
	value?: string;
	/** PanCode chose this answer because nobody answered within the unattended window (#421). */
	auto?: true;
	/** The operator's answer came from a `run --answers` file: which file, and which of its entries matched. */
	scripted?: ScriptedAnswerSource;
}

export interface AskUserResult {
	/** With `cancelled`, what the operator recorded before pressing Esc: never approval, always their words. */
	answers: AskUserAnswer[];
	cancelled?: true;
	/**
	 * Set with `cancelled` when the surface could not show the round because
	 * another overlay owns the screen, so nobody was asked. A harness caller
	 * retries on it; the operator's own Esc never sets it.
	 */
	unavailable?: true;
	/**
	 * Nobody answered within `safety.unattendedAfterMs` and nobody touched
	 * the round (#421). `answers` holds only what was committed before then; the
	 * ask_user tool chooses for every question left.
	 */
	timedOut?: { afterSeconds: number };
	/**
	 * Set with `cancelled` when a headless run's answers file scripted no answer
	 * for the round, so nobody answered it and the run ends (WTF-P 0.8.3 B1).
	 */
	unscripted?: true;
	/**
	 * Set with `cancelled` when no operator answers this round: a headless run's
	 * answers file answers only `operator_only` questions (WTF-P 0.8.3 B1). The
	 * tool records no round and refuses the call, as a run without the file has
	 * no ask_user to call.
	 */
	noOperator?: true;
}

export type AskUserHandler = (
	questions: ReadonlyArray<AskUserQuestion>,
	options?: ToolInvokeOptions,
) => Promise<AskUserResult>;
