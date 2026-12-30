// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { randomBytes } from "node:crypto";
import { opendir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { validateSettingsFile } from "../../core/config.js";
import { relative } from "../../core/format-time.js";
import { makeDirectory } from "../../core/make-directory.js";
import { recentProjectEntries } from "../../core/recent-projects.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { shellQuote } from "../../core/shell-quote.js";
import { bindPantermWorkspaceHost, offerPantermLists, openPantermTab } from "../../lib/panterm/control.js";
import type { PantermListQuery, PantermListRow, PantermListSource } from "../../lib/panterm/control-types.js";
import { pantermTabLaunch } from "../../lib/panterm/thread-tabs.js";
import { readHostStateEvents } from "./fleet-hosts.js";
import { FLEET_PREFLIGHT_MAX_AGE_MS, fleetConnectionHash, readFleetPreflightRecords } from "./fleet-preflight.js";
import type { HostTab } from "./host-tab.js";
import { planHostTab, probeHostTab } from "./host-tab.js";
import { fileLists } from "./panterm-files.js";
import { windowSearch } from "./search.js";
import { buildSshArgs } from "./transport.js";

interface Place {
	host: string;
	path: string;
	active: string;
	activeHost: string;
}

interface Destination {
	host: string;
	cwd: string;
	create?: boolean;
}

const clean = (text: string) => !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text) && Buffer.byteLength(text) <= 4096;
const row = (id: string, icon: string, title: string, note = "", right = "", state = ""): PantermListRow => ({
	id,
	icon,
	title,
	note,
	right,
	state,
	inside: ["home", "folder", "recent", "computer"].includes(icon),
});

function recent(path: string, opened: string, home: string, remote = false): PantermListRow {
	const parent = remote ? posix.dirname(path) : dirname(path);
	const note =
		parent === home || parent.startsWith(home + (remote ? "/" : sep)) ? `~${parent.slice(home.length)}` : parent;
	return row(
		path,
		"recent",
		(remote ? posix.basename(path) : basename(path)) || path,
		note,
		relative(opened, Date.now(), { compact: true, fallback: "" }),
	);
}

async function localFolders(path: string): Promise<PantermListRow[]> {
	let expanded = /^~[\\/]/u.test(path) ? join(homedir(), path.slice(2)) : path;
	if (process.platform === "linux" && process.env.WSL_DISTRO_NAME && /^[a-z]:[\\/]/iu.test(path))
		expanded = `/mnt/${path.charAt(0).toLowerCase()}/${path.slice(3).replaceAll("\\", "/")}`;
	if (!isAbsolute(expanded)) return [];
	const full = resolve(expanded);
	const parent = /[\\/]$/u.test(path) ? full : dirname(full);
	const fragment = parent === full ? "" : basename(full).toLowerCase();
	const rows: PantermListRow[] = [];
	const directory = await opendir(parent).catch(() => null);
	if (directory) {
		for await (const entry of directory) {
			const child = join(parent, entry.name);
			if (!clean(child)) continue;
			if (entry.isDirectory() || (entry.isSymbolicLink() && (await stat(child).catch(() => null))?.isDirectory()))
				rows.push(row(child, "folder", entry.name));
			if (rows.length >= 510) {
				// A folder larger than one frame must still be searchable beyond the first page.
				const matches = rows.filter((item) => item.title.toLowerCase().includes(fragment));
				if (matches.length >= 510) break;
				rows.splice(0, rows.length, ...matches);
			}
		}
	}
	rows.sort((a, b) => a.title.localeCompare(b.title));
	if (clean(full) && !(await stat(full).catch(() => null))) rows.push(row(full, "create", `Create ${path}`));
	return rows;
}

async function remoteCommand(tab: HostTab, command: string): Promise<string> {
	const result = await runCommandVector("ssh", buildSshArgs(tab.endpoint, command), {
		timeoutMs: 6000,
		maxOutputBytes: 1024 * 1024,
		killGraceMs: 200,
		baseEnv: process.env,
	});
	if (result.exitCode !== 0 || result.timedOut) throw new Error(`Could not reach ${tab.endpoint.id}`);
	return result.stdout;
}

async function remoteFolders(host: string, path: string): Promise<PantermListRow[]> {
	if (path && !path.startsWith("/") && !path.startsWith("~/")) return [];
	const plan = planHostTab(host, { name: "browse" });
	if (!plan.ok) throw new Error(plan.error);
	const folder = path.endsWith("/") ? path : posix.dirname(path || "~/");
	const parent =
		folder === "~" || folder.startsWith("~/") ? `"$HOME"/${shellQuote(folder.slice(2))}` : shellQuote(folder);
	// Keep names as NUL-delimited data. Only ask for the ledger when entering the computer.
	const command = [
		`printf '%s\\0' "$HOME"`,
		`(cd ${path ? parent : '"$HOME"'} && find . -mindepth 1 -maxdepth 1 -type d -print0)`,
		`printf '\\0'`,
		path ? ":" : `${plan.tab.program} session list --all --json || :`,
	].join("; ");
	const [home, ...fields] = (await remoteCommand(plan.tab, command)).split("\0");
	if (!home?.startsWith("/") || !clean(home)) throw new Error("Missing remote home folder");
	const json = fields.pop();
	const base = path.startsWith("~/") ? posix.join(home, path.slice(2)) : path || home;
	const dir = !path || path.endsWith("/") ? base : posix.dirname(base);
	const rows = new Map<string, PantermListRow>();
	if (!path) {
		rows.set(home, row(home, "home", "Home", "~"));
		if (json) {
			try {
				const sessions = JSON.parse(json).sessions;
				for (const { cwd, lastActivityAt } of sessions) {
					if (typeof cwd === "string" && cwd.startsWith("/") && clean(cwd) && !rows.has(cwd))
						rows.set(cwd, recent(cwd, lastActivityAt, home, true));
					if (rows.size >= 64) break;
				}
			} catch {
				// Older or busy hosts may only have a folder listing.
			}
		}
	}
	for (const name of fields.sort()) {
		if (!name.startsWith("./") || name.slice(2).includes("/")) continue;
		const child = posix.join(dir, name.slice(2));
		if (clean(child) && !rows.has(child)) rows.set(child, row(child, "folder", name.slice(2)));
		if (rows.size >= 510) break;
	}
	if (path && dir !== base && !rows.has(base) && clean(base)) rows.set(base, row(base, "create", `Create ${path}`));
	return [...rows.values()];
}

async function openDestination({ host, cwd, create }: Destination): Promise<void> {
	if (!host) {
		if (create) await makeDirectory(cwd);
		const opened = await openPantermTab(pantermTabLaunch([], { cwd, title: "" }));
		if (!opened.ok) throw new Error(opened.error);
		return;
	}
	const planned = planHostTab(host, { name: `tab-${randomBytes(8).toString("hex")}`, ...(cwd ? { cwd } : {}) });
	if (!planned.ok) throw new Error(planned.error);
	const { tab } = planned;
	const probe = await probeHostTab(tab.endpoint, tab.name);
	if (!probe.ok) throw new Error(probe.error);
	if (create) await remoteCommand(tab, `mkdir -p -- ${shellQuote(cwd)}`);
	const [execPath, ...args] = tab.argv;
	if (!execPath) throw new Error("Missing host tab command");
	const opened = await openPantermTab(
		pantermTabLaunch(
			args,
			{ cwd: "", title: host },
			{
				env: process.env,
				platform: process.platform,
				execPath,
			},
		),
	);
	if (!opened.ok) throw new Error(opened.error);
	const bound = await bindPantermWorkspaceHost(opened.paneId, { host, cwd, session: `pc-${tab.name}` });
	if (!bound.ok) throw new Error(bound.error);
}

export function startTabLists(
	signal: AbortSignal,
	warn: (text: string) => void,
	threads: PantermListSource,
): Promise<void> {
	const files = fileLists(openDestination, warn);
	const search = windowSearch(threads, files, warn);
	const searches = new Set<string>();
	const checks = new Map<string, { at: number; ready: Promise<boolean> }>();
	const actions = new Map<string, Map<string, Destination>>();
	let recents: ReturnType<typeof recentProjectEntries> | undefined;
	let readAt = -Infinity;

	async function root(place: Place, publish: (rows: PantermListRow[]) => void): Promise<void> {
		const hosts = validateSettingsFile().settings.fleet.hosts.slice(0, 64);
		const records = hosts.length ? readFleetPreflightRecords() : [];
		const states = hosts.length ? [...readHostStateEvents()].reverse() : [];
		const computers: PantermListRow[] = [];
		let projects: PantermListRow[] = [];
		const hint = row(":setup", "hint", "pancode fleet hosts add <id> --host <host>");
		const island = row(":island", "island", "New island");
		const thread = row(":thread", "thread", "New thread");
		const update = () => publish([...projects, ...computers, hint, thread, island]);
		const probes: Array<() => Promise<void>> = [];
		for (const host of hosts) {
			const plan = planHostTab(host.id, { name: "check" }, hosts);
			const key = fleetConnectionHash(host);
			const known = records
				.filter((record) => record.hostId === host.id && record.connectionHash === key)
				.sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
			const computer = (ready: boolean | undefined) =>
				ready === undefined
					? row(host.id, "computer", host.id, "", "checking…")
					: row(host.id, "computer", host.id, "", ready ? "ready" : "not reached", ready ? "ready" : "offline");
			const state = states.find((entry) => entry.data.hostId === host.id && (!known || entry.t > known.checkedAt));
			const reached = state ? state.data.state === "online" : known?.checks.reachable;
			const index = computers.push(computer(plan.ok ? reached : false)) - 1;
			const at = state?.t ?? known?.checkedAt;
			if (!plan.ok || (at && Date.now() - Date.parse(at) < FLEET_PREFLIGHT_MAX_AGE_MS)) continue;
			probes.push(async () => {
				let check = checks.get(key);
				if (!check || performance.now() - check.at > 60000) {
					const ready = probeHostTab(plan.tab.endpoint, plan.tab.name, (program, args, options) =>
						runCommandVector(program, args, { ...options, timeoutMs: 2000 }),
					).then((result) => result.ok);
					check = { at: performance.now(), ready };
					checks.set(key, check);
					if (checks.size > 128) checks.delete(checks.keys().next().value ?? "");
				}
				computers[index] = computer(await check.ready);
				update();
			});
		}
		update();
		const probe = async () => {
			while (!signal.aborted && probes.length) await probes.shift()?.();
		};
		for (let i = 0; i < 4; i++) void probe();
		if (!recents || performance.now() - readAt > 15000) {
			readAt = performance.now();
			recents = recentProjectEntries({ limit: 440 });
		}
		projects = (await recents)
			.filter(({ path }) => clean(path) && path !== homedir() && (place.activeHost || path !== place.active))
			.map(({ path, openedAt }) => recent(path, openedAt, homedir()));
		update();
	}

	async function query(question: PantermListQuery): Promise<void> {
		if (question.kind !== "new-tab") return;
		const place: Place = JSON.parse(question.place);
		const { host, path } = place;
		const targets = new Map<string, Destination>();
		actions.set(question.seq, targets);
		if (actions.size > 32) actions.delete(actions.keys().next().value ?? "");
		if (place.activeHost) targets.set(":active", { host: place.activeHost, cwd: place.active });
		const publish = (rows: PantermListRow[]) => {
			if (signal.aborted || !actions.has(question.seq)) return;
			for (const item of rows) {
				if (item.icon === "hint" || item.icon === "island" || item.icon === "thread") continue;
				targets.set(
					item.id,
					item.icon === "computer" ? { host: item.id, cwd: "" } : { host, cwd: item.id, create: item.icon === "create" },
				);
			}
			void question.replace(rows);
		};
		if (!host && !path) return root(place, publish);
		if (host) {
			await new Promise((done) => setTimeout(done, 120));
			if (signal.aborted || !actions.has(question.seq)) return;
			publish(await remoteFolders(host, path));
		} else publish(await localFolders(path));
	}
	return offerPantermLists(
		{
			query(question) {
				if (question.kind === "search") {
					searches.add(question.seq);
					return search.query(question);
				}
				if (question.kind === "threads") return threads.query(question);
				if (question.kind === "files") return files.query(question);
				void query(question).catch(() => question.replace([row("error", "hint", "Could not read this location")]));
			},
			cancel(seq) {
				if (searches.delete(seq)) return search.cancel(seq);
				threads.cancel(seq);
				files.cancel(seq);
				actions.delete(seq);
			},
			action(seq, id) {
				if (searches.has(seq)) return search.action(seq, id);
				if (files.action(seq, id)) return;
				if (!actions.has(seq)) return threads.action(seq, id);
				const target = actions.get(seq)?.get(id);
				actions.delete(seq);
				if (target)
					void openDestination(target).catch((error) => warn(error instanceof Error ? error.message : String(error)));
			},
		},
		signal,
	);
}
