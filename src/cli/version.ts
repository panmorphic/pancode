// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readBuildProvenance, readPancodeVersionLabel, runningBuildId } from "../core/build-info.js";
import { readPancodeVersion } from "../core/package-root.js";
import { readCommand } from "./lib/flags.js";
import { jsonDocument, writeJson } from "./lib/json-out.js";
import { spec as versionSpec } from "./specs/version.js";

const HELP = `pancode ${versionSpec.usage}

Print the PanCode version; pancode --version and -v are the same. --build prints
the id of this build, or unknown for a source run. --sandbox prints, as one JSON
line, the OS sandbox a worker on this host would start: available, backend,
reason, and network (null when it can also isolate the network, else why not).
--json prints the rest as one JSON document: version (the document schema, 1),
pancodeVersion, label, commit, dirty and build.
`;

/**
 * `--build` prints the id of the running build, or `unknown`, so fleet
 * preflight can tell two builds of one `-dev` version apart. A build older
 * than the flag rejects it, which preflight reads as an unknown build.
 * The plain form is read by older preflights and stays byte-for-byte.
 * `--sandbox` prints this host's worker sandbox probe as one JSON line, so
 * fleet preflight can seal a remote worker's envelope from the host's own
 * answer. A build older than the flag rejects it, which reads as no sandbox.
 */
export async function runVersionCommand(args: ReadonlyArray<string> = []): Promise<number> {
	const command = readCommand(versionSpec, args, HELP);
	if (typeof command === "number") return command;
	const { flags } = command;
	if (flags.build) {
		process.stdout.write(`${runningBuildId ?? "unknown"}\n`);
		return 0;
	}
	if (flags.sandbox) {
		const { hostSandboxReport } = await import("../core/sandbox/status.js");
		const { readSettings } = await import("../core/config.js");
		const { DEFAULT_SETTINGS } = await import("../core/defaults.js");
		let safety = DEFAULT_SETTINGS.safety;
		try {
			safety = readSettings().safety;
		} catch {
			// An unreadable settings file is doctor's to report; the host facts do not depend on it.
		}
		// One line: fleet preflight reads only the first.
		process.stdout.write(`${JSON.stringify(hostSandboxReport(safety))}\n`);
		return 0;
	}
	if (flags.json) {
		const build = readBuildProvenance();
		writeJson(
			process.stdout,
			jsonDocument({
				pancodeVersion: readPancodeVersion(),
				label: readPancodeVersionLabel(),
				commit: build?.commit ?? null,
				dirty: build?.dirty ?? null,
				build: runningBuildId ?? null,
			}),
		);
		return 0;
	}
	// The version stays alone on the first line: fleet preflight reads only that one.
	process.stdout.write(`PanCode ${readPancodeVersionLabel()}\n`);
	return 0;
}
