// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import {
	createShareArchive,
	importShareArchive,
	planShareImport,
	type ShareArchiveManifestFile,
	type ShareDiagnostic,
	type ShareExportOptions,
	type ShareImportPlan,
	writeShareArchive,
} from "../domains/share/index.js";
import { printError, printOk } from "./argv.js";
import { type CommandFlags, readCommand } from "./lib/flags.js";
import { helpRequested, leafSpec } from "./lib/help.js";
import { writeCliFailure } from "./lib/json-out.js";
import { leaves as archiveLeaves } from "./specs/archive.js";

const EXPORT = leafSpec(archiveLeaves, "archive export");
const IMPORT = leafSpec(archiveLeaves, "archive import");
const INSPECT = leafSpec(archiveLeaves, "archive inspect");

const HELP = `pancode archive <command>

Export and import portable PanCode project/resource archives.

Commands:
  pancode ${EXPORT.usage}
  pancode ${IMPORT.usage}
  pancode ${INSPECT.usage}

A flag the chosen command does not use is refused rather than ignored.
`;

function hasBlockingDiagnostics(diagnostics: ReadonlyArray<ShareDiagnostic>): boolean {
	return diagnostics.some((diag) => diag.type === "error" || diag.type === "conflict");
}

function printDiagnostics(diagnostics: ReadonlyArray<ShareDiagnostic>): void {
	for (const diag of diagnostics) {
		const detail = diag.path ? `${diag.message}: ${diag.path}` : diag.message;
		if (diag.type === "error" || diag.type === "conflict") printError(detail);
		else process.stderr.write(`warning: ${detail}\n`);
	}
}

function printRecovery(plan: ShareImportPlan): void {
	if (!plan.recovery) return;
	process.stderr.write(
		plan.recovery.failed
			? "recovery: import stopped after a write failure\n"
			: "recovery: import completed with preserved backups\n",
	);
	process.stderr.write("written files:\n");
	if (plan.recovery.written.length === 0) process.stderr.write("  none\n");
	else {
		for (const written of plan.recovery.written) process.stderr.write(`  ${written}\n`);
	}
	process.stderr.write("backups:\n");
	if (plan.recovery.backups.length === 0) process.stderr.write("  none\n");
	else {
		for (const backup of plan.recovery.backups) process.stderr.write(`  ${backup}\n`);
	}
	if (plan.recovery.failed) process.stderr.write(`failed file:\n  ${plan.recovery.failed}\n`);
}

function exportOptions(flags: CommandFlags<typeof EXPORT>): ShareExportOptions {
	const scope = flags.project ? "project" : flags.user ? "user" : flags.both ? "both" : undefined;
	return {
		...(scope !== undefined ? { scope } : {}),
		...(flags.all || flags.context ? { includeContext: true } : {}),
		...(flags.all || flags.prompts ? { includePrompts: true } : {}),
		...(flags.all || flags.skills ? { includeSkills: true } : {}),
		...(flags.all || flags.agents ? { includeAgents: true } : {}),
		...(flags.all || flags.playbooks ? { includePlaybooks: true } : {}),
		...(flags.all || flags.settings ? { includeSettings: true } : {}),
		...(flags.all || flags.extensions ? { includeExtensions: true } : {}),
	};
}

function printPlan(plan: ShareImportPlan, dryRun: boolean): void {
	printDiagnostics(plan.diagnostics);
	printRecovery(plan);
	const verb = dryRun ? "would" : "will";
	const counts = new Map<string, number>();
	for (const action of plan.actions) counts.set(action.action, (counts.get(action.action) ?? 0) + 1);
	process.stdout.write(
		`import ${dryRun ? "dry-run" : "plan"}: ${verb} write ${counts.get("write") ?? 0}, overwrite ${counts.get("overwrite") ?? 0}, skip ${counts.get("skip") ?? 0}, settings ${counts.get("settings") ?? 0}\n`,
	);
	for (const action of plan.actions.slice(0, 12)) {
		process.stdout.write(`  ${action.action.padEnd(9)} ${action.type.padEnd(15)} ${action.path}\n`);
	}
	if (plan.actions.length > 12) process.stdout.write(`  ... ${plan.actions.length - 12} more action(s)\n`);
}

function printExportPlan(files: ReadonlyArray<ShareArchiveManifestFile>, outPath: string): void {
	process.stdout.write(`export dry-run: would write ${files.length} item(s) to ${outPath}\n`);
	for (const file of files.slice(0, 12)) {
		process.stdout.write(`  ${file.type.padEnd(15)} ${file.scope.padEnd(7)} ${file.archivePath}\n`);
	}
	if (files.length > 12) process.stdout.write(`  ... ${files.length - 12} more item(s)\n`);
}

function runExport(argv: ReadonlyArray<string>): number {
	const command = readCommand(EXPORT, argv, HELP);
	if (typeof command === "number") return command;
	const { flags } = command;
	const outPath = resolve(flags.out);
	if (flags["dry-run"]) {
		const { manifest } = createShareArchive(exportOptions(flags));
		if (flags.json) process.stdout.write(`${JSON.stringify({ dryRun: true, out: outPath, manifest }, null, 2)}\n`);
		else printExportPlan(manifest.files, outPath);
		return 0;
	}
	try {
		const archive = writeShareArchive(outPath, exportOptions(flags));
		if (flags.json) process.stdout.write(`${JSON.stringify({ archive }, null, 2)}\n`);
		else printOk(`exported ${archive.files.length} item(s) to ${outPath}`);
		return 0;
	} catch (err) {
		printError(err instanceof Error ? err.message : String(err));
		return 1;
	}
}

function runImport(argv: ReadonlyArray<string>): number {
	const command = readCommand(IMPORT, argv, HELP);
	if (typeof command === "number") return command;
	const { "dry-run": dryRun = false, force = false, project, user, json } = command.flags;
	const archivePath = resolve(command.positional[0]);
	const options = {
		dryRun,
		force,
		...(project ? { scope: "project" as const } : user ? { scope: "user" as const } : {}),
	};
	const plan = dryRun ? planShareImport(archivePath, options) : importShareArchive(archivePath, options);
	if (json) process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
	else printPlan(plan, dryRun);
	return hasBlockingDiagnostics(plan.diagnostics) ? 1 : 0;
}

function runInspect(argv: ReadonlyArray<string>): number {
	const command = readCommand(INSPECT, argv, HELP);
	if (typeof command === "number") return command;
	const { archive, diagnostics } = planShareImport(resolve(command.positional[0]), { dryRun: true, force: true });
	if (command.flags.json) process.stdout.write(`${JSON.stringify({ archive, diagnostics }, null, 2)}\n`);
	else {
		printDiagnostics(diagnostics);
		if (archive) {
			process.stdout.write(
				`archive: ${archive.manifest.format} pancode=${archive.manifest.pancodeVersion} files=${archive.files.length} created=${archive.manifest.createdAt}\n`,
			);
		}
	}
	return diagnostics.some((diag) => diag.type === "error") ? 1 : 0;
}

export function runArchiveCommand(argv: ReadonlyArray<string>): number {
	const [verb, ...rest] = argv;
	if (verb === "export") return runExport(rest);
	if (verb === "import") return runImport(rest);
	if (verb === "inspect") return runInspect(rest);
	if (verb === undefined || helpRequested(argv)) {
		process.stdout.write(HELP);
		return 0;
	}
	writeCliFailure({
		path: ["archive"],
		slug: "unknown_command",
		message: `unknown share command: ${verb}`,
		json: argv.includes("--json"),
	});
	return 2;
}
