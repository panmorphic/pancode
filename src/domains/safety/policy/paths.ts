// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { projectLookupDirs } from "../../../core/project-root.js";
import { pancodeConfigDir } from "../../../core/xdg.js";
import {
	conditionalSecretPaths,
	pancodeControlPaths,
	pancodeCredentialStorePaths,
} from "../../../lib/secrets/secret-paths.js";
import {
	BUILD_OUTPUT_PATHS,
	DEFAULT_DAMAGE_CONTROL_PATH_POLICY,
	mergePathPolicyInputs,
	OPERATOR_PATH_POLICY,
} from "../default-path-policy.js";
import type { CompiledPathPolicy, PathPolicyInput } from "../path-policy.js";
import { compilePathPolicy, linksMoved } from "../path-policy.js";
import { pancodeSkillsRootPaths } from "../policy-bash-paths.js";
import type { LoadedProjectSafetyPolicy } from "../project-policy.js";
import { workspaceTrustDirectory } from "../workspace-trust.js";

export interface EnginePathPolicies {
	readonly pathPolicy: CompiledPathPolicy;
	readonly zeroAccessPolicy: CompiledPathPolicy;
	operatorDeletePolicy(): CompiledPathPolicy;
	operatorPolicy(): CompiledPathPolicy;
	operatorZeroAccessPolicy(): CompiledPathPolicy;
	refresh(listed?: boolean): void;
}

// Bash-read scanning tests argument tokens against zero-access entries only:
// read-only paths stay readable from bash by design, secrets do not.
function zeroAccessOf(policy: CompiledPathPolicy): CompiledPathPolicy {
	return { ...policy, entries: policy.entries.filter((entry) => entry.kind === "zeroAccessPaths"), diagnostics: [] };
}

export function createEnginePathPolicies(
	projectPolicy: LoadedProjectSafetyPolicy,
	projectPolicyRoot: string,
	cwd: string = projectPolicyRoot,
): EnginePathPolicies {
	// Guard `.pancode/` operator-authority files across every project lookup directory
	// (e.g. both `repo/sub/.pancode/...` and `repo/.pancode/...`), even when no `safety.yaml` exists.
	const operatorGuardRoots = [...new Set([...projectLookupDirs(cwd), path.resolve(projectPolicyRoot)])];
	const operatorPancodeReadOnlyPaths = [
		...new Set(
			(OPERATOR_PATH_POLICY.readOnlyPaths ?? [])
				.filter((entry) => entry.startsWith(".pancode/"))
				.flatMap((entry) => operatorGuardRoots.map((dir) => path.join(dir, entry))),
		),
	];
	const compileEnginePathPolicy = (defaults: PathPolicyInput): CompiledPathPolicy => {
		const pathPolicyInput = projectPolicy.disableDefaultPathPolicy
			? projectPolicy.pathPolicy
			: mergePathPolicyInputs(defaults, projectPolicy.pathPolicy);
		// PanCode's own secret store, the desktop app's launch token, the config and build-tool files that hold a secret now and user
		// skills, by absolute path.
		// Config directory expansion has to happen here because
		// the list cannot call config helpers at module scope.
		const expandedDefaults = mergePathPolicyInputs(mergePathPolicyInputs(pathPolicyInput, OPERATOR_PATH_POLICY), {
			zeroAccessPaths: [...pancodeCredentialStorePaths(), ...pancodeControlPaths(), ...configSecrets],
			readOnlyPaths: [
				...operatorPancodeReadOnlyPaths,
				...pancodeSkillsRootPaths(),
				path.join(pancodeConfigDir(), "settings.yaml"),
				workspaceTrustDirectory(),
			],
		});
		return compilePathPolicy(expandedDefaults, projectPolicyRoot, start);
	};
	let configSecrets = conditionalSecretPaths();
	// Holds every entry the policies below are made of, so one compiled on first use knows the session's start as well.
	let start: CompiledPathPolicy | undefined;
	let pathPolicy = compileEnginePathPolicy(DEFAULT_DAMAGE_CONTROL_PATH_POLICY);
	start = pathPolicy;
	// The operator's own session deletes build outputs and never hand-edits them
	// (#419), so its deletes are judged without the default build-output
	// entries, at default and at yolo alike. A project's own entries still
	// apply. Compiled on first use: most engines never judge such a delete.
	let operatorDeletePathPolicy: CompiledPathPolicy | null = null;
	const operatorDeletePolicy = (): CompiledPathPolicy => {
		operatorDeletePathPolicy ??= compileEnginePathPolicy({
			...DEFAULT_DAMAGE_CONTROL_PATH_POLICY,
			readOnlyPaths: (DEFAULT_DAMAGE_CONTROL_PATH_POLICY.readOnlyPaths ?? []).filter(
				(entry) => !BUILD_OUTPUT_PATHS.includes(entry),
			),
		});
		return operatorDeletePathPolicy;
	};
	let zeroAccessPolicy = zeroAccessOf(pathPolicy);
	/**
	 * Every judgement starts here, because two things change under the compiled rules mid-session: a link on the way to
	 * an entry is moved, and settings.yaml, mcp.yaml or a build-tool settings file turns secret when the operator adds a
	 * header target, a server token or a repository password. A name `listed` by a call is judged after that call, once
	 * for each name, so it asks only about the links already known.
	 */
	const refresh = (listed = false): void => {
		const next = conditionalSecretPaths();
		if (next === configSecrets && !linksMoved(pathPolicy, !listed)) return;
		configSecrets = next;
		pathPolicy = compileEnginePathPolicy(DEFAULT_DAMAGE_CONTROL_PATH_POLICY);
		zeroAccessPolicy = zeroAccessOf(pathPolicy);
		operatorDeletePathPolicy = null;
		operatorPathPolicy = null;
		operatorZeroAccess = null;
	};
	/**
	 * Operator-authored path rules (#407): the entries of a trusted
	 * `.pancode/safety.yaml`, kept apart from the built-in defaults they are
	 * merged with everywhere else. The loader drops an untrusted file's entries,
	 * so what is here is what the operator approved. While it carries any, the
	 * file itself is read-only too: an edit would drop its trust, and with it
	 * every rule it holds.
	 */
	let operatorPathPolicy: CompiledPathPolicy | null = null;
	const operatorPolicy = (): CompiledPathPolicy => {
		if (operatorPathPolicy !== null) return operatorPathPolicy;
		const own = projectPolicy.pathPolicy;
		const authored =
			[own.zeroAccessPaths, own.readOnlyPaths, own.noWritePaths, own.noDeletePaths].some(
				(entries) => (entries?.length ?? 0) > 0,
			) ||
			projectPolicy.commands.length > 0 ||
			projectPolicy.informationFlow.sources.length > 0;
		operatorPathPolicy = compilePathPolicy(
			authored && projectPolicy.path !== null ? mergePathPolicyInputs(own, { readOnlyPaths: [projectPolicy.path] }) : own,
			projectPolicyRoot,
			start,
		);
		return operatorPathPolicy;
	};
	let operatorZeroAccess: CompiledPathPolicy | null = null;
	const operatorZeroAccessPolicy = (): CompiledPathPolicy => {
		operatorZeroAccess ??= zeroAccessOf(operatorPolicy());
		return operatorZeroAccess;
	};
	return {
		get pathPolicy() {
			return pathPolicy;
		},
		get zeroAccessPolicy() {
			return zeroAccessPolicy;
		},
		operatorDeletePolicy,
		operatorPolicy,
		operatorZeroAccessPolicy,
		refresh,
	};
}
