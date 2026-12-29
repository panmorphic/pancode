// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { checkQueryOnly } from "../validation-check-match.js";

/** Tolerate the weak-model shape of `args` sent as a JSON string. */
export function prepareVerifyArguments(args: Record<string, unknown>): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const next: Record<string, unknown> = { ...args };
	if (typeof next.args === "string") {
		try {
			const parsed = JSON.parse(next.args) as unknown;
			if (Array.isArray(parsed)) next.args = parsed;
		} catch {
			// Leave the malformed string; runScriptCheck ignores non-arrays.
		}
	}
	return next;
}

/**
 * A call that names no check only lists the declared checks. It runs nothing, so it is never validation evidence; the
 * resolver and every reader of verify outcomes decide a listing through this one predicate.
 */
export function isVerifyListing(args: unknown): boolean {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
	const check = (args as Record<string, unknown>).check;
	return typeof check !== "string" || check.trim().length === 0;
}

/** Forwarded runner queries can execute a tool, but like a catalog listing they supply no validation. */
export function isVerifyQuery(args: unknown): boolean {
	if (isVerifyListing(args)) return true;
	if (!args || typeof args !== "object" || !("args" in args)) return false;
	const extra = prepareVerifyArguments(args as Record<string, unknown>).args;
	return (
		Array.isArray(extra) &&
		checkQueryOnly(
			"",
			extra.filter((word): word is string => typeof word === "string"),
		)
	);
}
