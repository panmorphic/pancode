// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { sha256Hex } from "../../../core/hash.js";
import { shellJoin } from "../../../core/shell-quote.js";
import { checkQueryOnly } from "../validation-check-match.js";

/** Weak models send an empty argument list as null or "", or an array as a JSON string. */
export function prepareVerifyArguments(args: Record<string, unknown>): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const next: Record<string, unknown> = { ...args };
	if (next.args === null || next.args === "") next.args = [];
	else if (typeof next.args === "string") {
		try {
			const parsed = JSON.parse(next.args) as unknown;
			if (Array.isArray(parsed)) next.args = parsed;
		} catch {
			// Leave the malformed string; runScriptCheck ignores non-arrays.
		}
	}
	return next;
}

/** Only an absent or empty argument list names the whole check. Never print malformed input as a command. */
export function verifyArgumentScope(
	args: Record<string, unknown> | undefined,
): { name: string; argv: string[] | null } | null {
	if (args?.args === undefined || typeof args.check !== "string") return null;
	const extra = prepareVerifyArguments(args).args;
	const id = args.check.trim();
	if (Array.isArray(extra) && extra.every((word): word is string => typeof word === "string")) {
		return extra.length ? { name: shellJoin(["verify", id, ...extra]), argv: extra } : null;
	}
	return { name: `verify ${id} [unreadable args ${sha256Hex(JSON.stringify(extra))}]`, argv: null };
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
