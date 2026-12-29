// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * Brings a user's installed packages to the PanCode version that was just activated:
 *
 *   node upgrade-packages.cjs <cli entry> <config dir> [--json]
 *
 * `pancode upgrade --post-install` runs it, and native-install.cjs does after a background update. Every change goes
 * through `pancode hub` of the new version. In a terminal its card asks; elsewhere text is accepted, a permission stays
 * off, and the command that grants it is printed. Nothing here fails an upgrade: what could not be done is one line with
 * the command to run later, and the exit code is always 0.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const [entry, configDir, ...flags] = process.argv.slice(2);
const json = flags.includes("--json");
const ask = !json && !process.env.CI && process.stdin.isTTY === true && process.stdout.isTTY === true;
// A bundle install makes no network call, and a package can come from GitHub.
const offline = Boolean(process.env.PANCODE_BUNDLE?.trim());
// Nothing is shown while a query waits, so a GitHub that never answers must not look like an upgrade that hangs.
const COMMAND_MS = 45_000;
const deadline = Date.now() + 90_000;
const report = [];
let servers;

const say = (note, command) => report.push(command === undefined ? { note } : { note, command });
const spell = (args) =>
	["pancode", ...args]
		.map((arg) => (/^[\w./:@=,+-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
		.join(" ");

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function pancode(args, stdio, timeout) {
	const env = { ...process.env };
	// A process started from another install carries that install's package root.
	delete env.PANCODE_PACKAGE_ROOT;
	return spawnSync(process.execPath, [entry, ...args], {
		cwd: configDir,
		env,
		encoding: "utf8",
		stdio,
		timeout,
		windowsHide: true,
		maxBuffer: 64 * 1024 * 1024,
	});
}

/** The JSON answer of one command, or `{ error }` with the reason in one line. */
function query(args) {
	// Time spent answering a card is not the upgrade's.
	const left = ask ? COMMAND_MS : Math.min(COMMAND_MS, deadline - Date.now());
	if (left <= 0) return { error: "the upgrade ran out of time" };
	const result = pancode([...args, "--json"], ["ignore", "pipe", "pipe"], left);
	if (result.error) return { error: result.error.code === "ETIMEDOUT" ? "it took too long" : result.error.message };
	try {
		const answer = JSON.parse(result.stdout);
		if (result.status === 0) return answer;
		const failed = answer.apply?.outcomes?.find((outcome) => outcome.error)?.error.message;
		const refused = answer.plan?.steps?.find((step) => step.refusal)?.refusal;
		return { error: String(answer.error ?? failed ?? refused ?? `exit ${result.status}`).split("\n")[0] };
	} catch {
		return { error: result.stderr.trim().split("\n").at(-1) || `exit ${result.status}` };
	}
}

/**
 * Runs one hub change: with its card in a terminal, else for text only. Returns whether it was made. `asked` limits the
 * permissions named afterwards to those this change asks for.
 */
function change(args, did, card = ask, asked = undefined) {
	const command = spell(args);
	if (card) {
		if (pancode(args, "inherit").status === 0) return true;
		say(`${args[2]} was not ${did}. Try again with:`, command);
		return false;
	}
	const answer = query(args);
	if (answer.error !== undefined) {
		say(`${args[2]} was not ${did}: ${answer.error}. Try again with:`, command);
		return false;
	}
	say(`${args[2]} was ${did}.`);
	for (const { ref, scope, lines } of answer.apply?.off ?? []) {
		const open = lines.filter((line) => asked?.has(line) ?? true);
		if (open.length > 0)
			say(
				`${ref} still needs your permission for ${open.join(", ")}. Give it with:`,
				spell(["hub", "allow", ref, open.join(","), `--${scope}`]),
			);
	}
	return true;
}

/** 0.9.18 and older listed extensions in a file of their own, which stays as it is for a rollback. */
function carryExtensions(copies) {
	const before = readJson(path.join(configDir, "extensions", "state.json"));
	for (const [id, saved] of Object.entries(before?.installed ?? {})) {
		const ref = `extension:${id}`;
		// Removed since, or already installed again.
		if (copies.find((copy) => copy.ref === ref)?.origin.kind !== "unknown") continue;
		const install = ["hub", "install", ref, "--user"];
		if (saved?.origin?.kind !== "catalog") {
			install[2] = String(saved?.source ?? "<folder>");
			say(`${ref} did not come from the hub and has to be installed again:`, spell(install));
			continue;
		}
		const disabled = before.disabled?.includes(id) === true;
		if (offline) {
			say(`${ref} has to be installed again:`, spell(install));
			continue;
		}
		// Not disabled again: 0.9.18 reads no plugin at all once the shared list names a disabled extension.
		if (disabled) {
			change([...install, "--yes"], "installed again and is off, as it was", false);
			continue;
		}
		const assigned = saved.services?.model;
		if (change(install, "installed again") && assigned)
			say(
				`${ref} used ${assigned.connection}/${assigned.model}. Assign the model again with:`,
				spell([
					...["extensions", "services", id, "--user", "--model", `${assigned.connection}/${assigned.model}`],
					...(assigned.sessionTokens ? ["--session-tokens", String(assigned.sessionTokens)] : []),
				]),
			);
	}
}

/** Whether an update nobody can be asked about would switch off a program or server that is allowed now. */
function losesPermission({ kind, name, loadable }, asked) {
	if (asked.size === 0) return false;
	if (kind === "extension") return loadable;
	servers ??= query(["mcp", "list"]).servers ?? null;
	if (servers === null) return true;
	// A server is trusted project by project, so any record counts.
	const trusted = readJson(path.join(configDir, "mcp-trust.json"))?.records ?? [];
	return servers.some(({ id, plugin }) => plugin?.id === name && trusted.some((record) => record.id === id));
}

function updatePackages(copies) {
	for (const copy of copies) {
		const { ref, update } = copy;
		if (!update || update.reason === "behind-bundled") continue;
		const args = ["hub", "update", ref, "--user"];
		if (offline) {
			say(`${ref} has a newer version:`, spell(args));
			continue;
		}
		const { plan, error } = query([...args, "--dry-run"]);
		// A dry run answers a refused update with exit 0 and the reason in its step.
		const step = plan?.steps?.at(-1);
		const refusal = error ?? step?.refusal;
		if (refusal !== undefined) {
			say(`${ref} was not updated: ${refusal}. Try again with:`, spell(args));
			continue;
		}
		// This version's own index can name a release that the published one, which decides, does not offer yet.
		const offered = step?.versions?.to;
		if (offered === undefined || offered.localeCompare(update.version, "en", { numeric: true }) < 0) continue;
		const lines = (plan.reviews ?? []).flatMap(({ card }) => card);
		const asked = new Set(lines.filter((line) => line.decision === "ask").map((line) => line.kind));
		if (!ask && losesPermission(copy, asked)) {
			say(`${ref} was left as it is, because its new version needs your permission again:`, spell(args));
			continue;
		}
		change(args, "updated", ask, asked);
	}
}

try {
	const states = ["extensions", "plugins"].map((dir) => path.join(configDir, dir, "state.json"));
	if (states.some((file) => fs.existsSync(file))) {
		const { copies, error } = query(["hub", "list", "--user", "--all"]);
		if (error !== undefined) say(`Installed packages were not checked: ${error}. See them with:`, "pancode hub list");
		else {
			carryExtensions(copies);
			updatePackages(copies);
		}
	}
} catch (error) {
	say(`Installed packages were not checked: ${error.message}. See them with:`, "pancode hub list");
}
if (json) process.stdout.write(`${JSON.stringify(report)}\n`);
else
	for (const { note, command } of report)
		process.stdout.write(`[install] ${note}${command ? `\n    ${command}` : ""}\n`);
