// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { readLayeredSettings } from "../core/settings-layers.js";
import { scaffoldExtension } from "../domains/extensions/authoring/scaffold.js";
import { testExtensionPackage } from "../domains/extensions/authoring/test-runner.js";
import { validateExtensionPackage } from "../domains/extensions/authoring/validate.js";
import { printError } from "./argv.js";
import { readCommand } from "./lib/flags.js";
import { leafSpec } from "./lib/help.js";
import { leaves as extensionLeaves } from "./specs/extensions.js";

const HELP = `pancode ${leafSpec(extensionLeaves, "extensions init").usage}
pancode ${leafSpec(extensionLeaves, "extensions validate").usage}
pancode ${leafSpec(extensionLeaves, "extensions test").usage}
`;

export async function runExtensionsAuthoring(
	command: "init" | "validate" | "test",
	argv: ReadonlyArray<string>,
): Promise<number> {
	const read = readCommand(leafSpec(extensionLeaves, `extensions ${command}`), argv, HELP);
	if (typeof read === "number") return read;
	const [target] = read.positional;
	const { template, out, json }: { template?: string; out?: string; json?: boolean } = read.flags;
	try {
		if (command === "init") {
			const path = scaffoldExtension(target, {
				...(template === undefined ? {} : { template }),
				...(out === undefined ? {} : { dir: out }),
			});
			process.stdout.write(
				`Created ${target} (${template ?? "status"}) at ${path}\nNext: pancode extensions validate ${path}\nThen: pancode extensions test ${path}\n`,
			);
			return 0;
		}
		if (command === "test") return await testExtensionPackage(resolve(target));
		const report = await validateExtensionPackage(target, {
			unixSockets: readLayeredSettings(process.cwd()).settings.safety.sandboxUnixSockets,
		});
		if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		else {
			process.stdout.write(`${report.valid ? "Valid" : "Invalid"}: ${report.path}\n`);
			for (const diagnostic of report.diagnostics)
				process.stdout.write(
					`${diagnostic.type}: ${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ""}\n`,
				);
			if (report.envelope)
				process.stdout.write(
					`Capability envelope (operator consent):\n${JSON.stringify(report.envelope, null, 2)}\nSHA-256: ${report.envelopeDigest}\n`,
				);
			process.stdout.write(
				`Registration check: ${report.registration.status}${report.registration.reason ? ` (${report.registration.reason})` : ""}\n${report.registration.notice}\n`,
			);
		}
		return report.valid ? 0 : 1;
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 1;
	}
}
