// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The `--var key=value` values of every playbook command. `fleet run`,
 * `playbook validate` and `playbook graph` read them through this one parser,
 * so a playbook that validates with a set of variables is the one that runs
 * with them. A string is what is wrong with them.
 */
export function parsePlaybookVars(pairs: readonly string[] = []): Record<string, string> | string {
	const vars: Record<string, string> = {};
	for (const pair of pairs) {
		const eq = pair.indexOf("=");
		if (eq === -1) return "--var requires key=value";
		const key = pair.slice(0, eq).trim();
		if (key.length === 0) return "--var requires a non-empty key";
		vars[key] = pair.slice(eq + 1);
	}
	return vars;
}

/** Undefined without any `--var`, so a preflight renders nothing it was not given. */
export function playbookVarsOrUndefined(vars: Readonly<Record<string, string>>): Record<string, string> | undefined {
	return Object.keys(vars).length === 0 ? undefined : { ...vars };
}
