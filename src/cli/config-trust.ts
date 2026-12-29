// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { realpathSync } from "node:fs";
import { startedUnderPancodeAgent } from "../core/agent-environment.js";
import {
	captureProjectSurface,
	type ProjectPackageEntry,
	type ProjectTrustSurface,
	projectPackageEntries,
	recordProjectPackageTrust,
	recordProjectSurfaceTrust,
	revokeProjectSurfaceTrust,
} from "../core/workspace-trust.js";
import { type PackageHoldKind, projectPackageHolds } from "../domains/plugins/index.js";
import { forgetApprovedFlowPolicy } from "../domains/safety/flow-policy-snapshot.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { writeCliFailure } from "./lib/json-out.js";
import type { ErrorSlug } from "./lib/slugs.js";
import { CONFIG_HELP, leaves } from "./specs/config.js";

const TRUST_PATH = ["config", "trust"] as const;

function fail(slug: ErrorSlug, message: string, json: boolean): void {
	writeCliFailure({ path: TRUST_PATH, slug, message, json });
}

const PACKAGE_RELOAD: Partial<Record<ProjectTrustSurface, string>> = {
	plugins: "Reload the hub (/reload hub, or /reload for extensions) to apply it.",
	handbook: "Runs from another repository's session receive this handbook in full from their next dispatch.",
};

/** C1 controls, which JSON escaping leaves raw. */
function escapeC1(text: string): string {
	return text.replace(/[\u007f-\u009f]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** JSON string escaping plus C1 controls, since ids and sources are repository-controlled text. */
function printable(text: string): string {
	return escapeC1(JSON.stringify(text).slice(1, -1));
}

type ReviewedPackageEntry = ProjectPackageEntry & { holds: PackageHoldKind[] | null };

function holdsLabel(holds: ReadonlyArray<PackageHoldKind> | null): string {
	return holds === null ? "(unreadable)" : holds.length > 0 ? holds.join(", ") : "none";
}

function packageLines(surface: ProjectTrustSurface, packages: ReadonlyArray<ReviewedPackageEntry>): string {
	if (packages.length === 0) return `No project ${surface} are installed.\n`;
	const text = (value: string | null): string => (value === null ? "(none)" : printable(value));
	const lines = packages.map(
		(item) =>
			`  ${item.enabled ? "enabled " : "disabled"}  ${printable(item.id)}  kind ${text(item.kind)}  holds ${holdsLabel(item.holds)}  source ${text(item.source)}  origin ${item.origin === null ? "(none)" : escapeC1(item.origin)}  trust ${text(item.trust)}  content ${item.contentDigest?.slice(0, 12) ?? "(unpinned)"}  envelope ${item.envelopeDigest?.slice(0, 12) ?? "(none)"}${item.requiredBy.length > 0 ? `  required by ${printable(item.requiredBy.join(", "))}` : ""}`,
	);
	// A disabled record can still shadow a user copy of its id, so approval covers it too.
	return `Project ${surface} to approve. Approval covers every package listed, the disabled ones included:\n${lines.join("\n")}\n`;
}

/**
 * Review is read-only. Approval names the digest the operator reviewed, so edits cannot borrow stale consent.
 */
export function runConfigTrustCommand(args: ReadonlyArray<string>, cwd = process.cwd()): number {
	const command = readCommand(leafSpec(leaves, "config trust"), args, CONFIG_HELP);
	if (typeof command === "number") return command;
	const [surface] = command.positional;
	const { json = false, revoke = false, hash } = command.flags;
	const approve = hash !== undefined;
	const preview = !approve && !revoke;
	if (!preview && startedUnderPancodeAgent()) {
		fail(
			"admission_refused",
			"workspace trust changes are operator-only and cannot run from a PanCode agent shell; use /trust in the session or run pancode config trust from your own terminal",
			json,
		);
		return 1;
	}
	try {
		if (revoke) {
			revokeProjectSurfaceTrust(cwd, surface);
			if (surface === "safety") {
				const failure = forgetApprovedFlowPolicy(realpathSync(cwd));
				if (failure !== null) throw new Error(failure);
			}
			process.stdout.write(
				`Project ${surface} trust revoked. ${PACKAGE_RELOAD[surface] ?? "Restart to reload settings and safety; project hooks stop before their next execution."}\n`,
			);
			return 0;
		}
		const snapshot = captureProjectSurface(cwd, surface);
		if (preview) {
			const rawPackages = projectPackageEntries(snapshot);
			const packages =
				rawPackages === null
					? null
					: rawPackages.map((item) => ({ ...item, holds: projectPackageHolds(snapshot.workspaceRoot, item) }));
			// JSON escapes terminal control sequences in repository-controlled text.
			if (json || packages === null)
				process.stdout.write(`${JSON.stringify(packages === null ? snapshot : { ...snapshot, packages }, null, 2)}\n`);
			else process.stdout.write(packageLines(surface, packages));
			if (!json && snapshot.contentHash !== null && snapshot.files.some((file) => file.text !== null)) {
				process.stdout.write(
					packages !== null
						? `Review the packages above. Approve these package identities with:\npancode config trust ${surface} --hash ${snapshot.contentHash}\n`
						: surface === "plugins"
							? `Project ${surface} install state cannot be parsed, so it cannot be approved.\n`
							: `Review the captured files above. Approve exactly these bytes with:\npancode config trust ${surface} --hash ${snapshot.contentHash}\n`,
				);
			}
			return 0;
		}
		if (snapshot.contentHash === null || !snapshot.files.some((file) => file.text !== null)) {
			fail("not_found", `no readable project ${surface} files to approve`, false);
			return 1;
		}
		if (snapshot.contentHash !== hash) {
			fail("io", `project ${surface} changed since review; inspect it again before approving`, false);
			return 1;
		}
		if (surface === "plugins") recordProjectPackageTrust(snapshot);
		else recordProjectSurfaceTrust(snapshot.workspaceRoot, surface, snapshot.contentHash);
		process.stdout.write(
			`Project ${surface} approved for ${snapshot.workspaceRoot} at ${snapshot.contentHash}. ${PACKAGE_RELOAD[surface] ?? "Restart to reload settings and safety; reload extensions to register newly approved hooks."}\n`,
		);
		return 0;
	} catch (error) {
		fail("io", error instanceof Error ? error.message : String(error), json);
		return 1;
	}
}
