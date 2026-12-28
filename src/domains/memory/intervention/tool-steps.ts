// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ToolNames } from "../../../core/tool-names.js";
import { gatewayChainReceipts } from "../../../core/tool-surface.js";
import { isRecord } from "../../../core/type-guards.js";
import { redactForMemoryRoute } from "../../../lib/secrets/memory-route.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../../middleware/types.js";
import { callFactPassed } from "../command-evidence.js";
import { recordObservedRead, repositoryRelativePath } from "../lesson-evidence.js";
import { shortText } from "../util.js";
import { noteReadEvidence } from "./deliveries.js";
import {
	noteCheckOrChange,
	noteFailedForFix,
	noteVerifyRun,
	recordShownRead,
	rememberSucceededCommand,
} from "./evidence.js";
import {
	surfaceDurableLessons,
	surfaceForSubject,
	surfaceForVerificationGap,
	surfaceRecipeForFailure,
} from "./lessons.js";
import { annotateRepeatedFailure, rememberFailure } from "./rules.js";
import {
	contextAtRisk,
	type InterventionScope,
	interventionSettings,
	NO_EFFECTS,
	setBounded,
	type TrajectoryStep,
	workspaceRoot,
} from "./scope.js";
import {
	chainChildText,
	documentationChange,
	pendingKey,
	prepareToolStep,
	resultDigest,
	verificationGap,
} from "./tool-step.js";

const READ_EXCERPT_CHARS = 240;

export function observeBeforeTool(scope: InterventionScope, input: MiddlewareHookInput): void {
	const prepared = prepareToolStep(input);
	if (prepared === null) return;
	setBounded(
		scope.pending,
		pendingKey(input, prepared.operationFingerprint),
		prepared,
		interventionSettings(scope).windowSteps,
	);
}

export function observeAfterTool(
	scope: InterventionScope,
	input: MiddlewareHookInput,
): ReadonlyArray<MiddlewareEffect> {
	const fallback = prepareToolStep(input);
	if (fallback === null) return NO_EFFECTS;
	const key = pendingKey(input, fallback.operationFingerprint);
	const prepared = scope.pending.get(key) ?? fallback;
	scope.pending.delete(key);
	const fact = input.fact;
	const ran = fact !== undefined && fact.delivery === "ran";
	const passed = callFactPassed(fact);
	const failed =
		ran &&
		(fact.outcome === "failed" ||
			fact.outcome === "timed_out" ||
			fact.outcome === "stopped" ||
			fact.outcome === "capped");
	const mutated = ran && fact.changes.kind !== "none";
	const outcome = failed ? "error" : "ok";
	scope.toolStep += 1;
	scope.toolsSinceMemoryStep += 1;
	const live = interventionSettings(scope);
	// The model tiers of bank maintenance and correction run only when their surface says `model`; the rules tier below
	// (failure entries, repeated-failure annotation and reminder) runs either way. Bank maintenance waits until context
	// can be lost: restoration after a fold and a reminder citing a fact the model lost are its only consumers.
	if (
		live.surfaces.bank === "model" &&
		scope.toolsSinceMemoryStep >= live.everyNTools &&
		// Already asked for: the projection behind the risk would be counted again for the same answer.
		!scope.pendingTriggers.has("interval") &&
		contextAtRisk(scope)
	)
		scope.pendingTriggers.add("interval");
	if (failed) {
		for (const watch of scope.deliveries) {
			if (watch.fingerprints.has(prepared.operationFingerprint)) watch.recurrences += 1;
		}
		scope.consecutiveErrors += 1;
		if (live.surfaces.correct === "model" && scope.consecutiveErrors >= 2 && !scope.operatorAskedRepeat)
			scope.pendingTriggers.add("tool_error_streak");
	} else if (passed) {
		scope.consecutiveErrors = 0;
	}
	const digest = resultDigest(input, outcome);
	const step: TrajectoryStep = {
		...prepared,
		step: scope.toolStep,
		outcome,
		resultDigest: digest.text,
		resultDigestProvenance: digest.provenance,
	};
	// Only a settled Fact for the shell tool vouches that the command ran and passed.
	const command =
		prepared.toolName === ToolNames.Bash && typeof input.toolArgs?.command === "string" ? input.toolArgs.command : null;
	if (command !== null && passed) rememberSucceededCommand(scope, command, input.toolArgs?.cwd);
	if (prepared.toolName === ToolNames.Verify) noteVerifyRun(scope, fact, input.toolResultDetails);
	noteCheckOrChange(scope, fact);
	const root = workspaceRoot(scope);
	const readPath =
		prepared.toolName === ToolNames.Read && passed && typeof input.toolArgs?.path === "string"
			? repositoryRelativePath(input.toolArgs.path, [root])
			: null;
	// A successful read keeps a bounded excerpt of what it returned: the only text that read can later vouch for when
	// a source-cited lesson in the bank is reviewed.
	const readExcerpt = readPath === null ? "" : shortText(redactForMemoryRoute(digest.text), READ_EXCERPT_CHARS);
	if (readPath !== null) {
		recordObservedRead(scope.observedReads, readPath, readExcerpt);
		noteReadEvidence(scope, readPath, readExcerpt, root);
		recordShownRead(scope, readPath, input.toolResultDetails);
	}
	observeChainSteps(scope, prepared.toolName, input);
	scope.trajectory.push(step);
	if (scope.trajectory.length > live.windowSteps) scope.trajectory.splice(0, scope.trajectory.length - live.windowSteps);
	if (mutated) {
		scope.lastWorkspaceChangeStep = scope.toolStep;
	}
	if (passed) {
		// Only an explicit passing Fact for this exact operation closes its failure
		// episode and retires its procedural bank entry so post-compaction
		// restoration does not re-inject a resolved failure (276).
		const resolved = scope.failures.get(step.operationFingerprint);
		if (resolved !== undefined) scope.deps.bank.deleteEntry(resolved.entryId);
		scope.failures.delete(step.operationFingerprint);
		scope.annotatedThisTurn.delete(step.operationFingerprint);
		if (scope.lastInjectedOperationFingerprint === step.operationFingerprint)
			scope.lastInjectedOperationFingerprint = null;
	}
	if (passed) {
		if (prepared.toolName === ToolNames.Verify && verificationGap(input.toolResultDetails)) {
			const answered = surfaceForVerificationGap(scope);
			if (answered.length > 0) return answered;
		}
		const touched = surfaceForSubject(scope, prepared.toolName, input.toolArgs);
		if (touched.length > 0) return touched;
		return mutated && !documentationChange(input.toolArgs) ? surfaceDurableLessons(scope, input.toolArgs) : NO_EFFECTS;
	}
	if (!failed) return NO_EFFECTS;
	rememberFailure(scope, step);
	if (command !== null) noteFailedForFix(scope, command, input.toolArgs?.cwd);
	const recipe = command === null ? NO_EFFECTS : surfaceRecipeForFailure(scope, command);
	return recipe.length > 0 ? recipe : annotateRepeatedFailure(scope, step);
}

/**
 * A gateway chain ran real steps under one outer call. Its settled children add
 * their own evidence from each child's Fact: a shell child's exact command when
 * it ran and passed, a verify child's check, a read child's excerpt as shown.
 */
function observeChainSteps(scope: InterventionScope, toolName: string, input: MiddlewareHookInput): void {
	const children = gatewayChainReceipts(toolName, { details: input.toolResultDetails }, input.fact);
	for (const child of children) {
		const details = isRecord(child.result.details) ? child.result.details : {};
		const childPassed = callFactPassed(child.fact);
		if (child.capability === ToolNames.Bash && typeof child.args.command === "string") {
			if (childPassed) rememberSucceededCommand(scope, child.args.command, child.args.cwd);
			continue;
		}
		if (child.capability === ToolNames.Verify) noteVerifyRun(scope, child.fact, details);
		const path =
			childPassed && child.capability === ToolNames.Read && typeof child.args.path === "string"
				? repositoryRelativePath(child.args.path, [workspaceRoot(scope)])
				: null;
		if (path === null) continue;
		const excerpt = shortText(redactForMemoryRoute(chainChildText(child.result)), READ_EXCERPT_CHARS);
		recordObservedRead(scope.observedReads, path, excerpt);
		noteReadEvidence(scope, path, excerpt, workspaceRoot(scope));
	}
}
