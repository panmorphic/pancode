#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * pnpm run check:packed-install -- --tarball <panmorphic-pancode-*.tgz> --prefix <dir>
 *
 * PanCode publishes one npm package, `@panmorphic/pancode`. This proves its tarball (`npm pack`) is all an npm
 * user needs: it installs alone into an empty prefix with no `@pancode/*` package beside it, and from inside that
 * prefix `pancode --version` names the packed version, `pancode store --help` runs, `pancode agents` lists every
 * built-in agent of this checkout, the bundled terminal carries PanCode's pi-tui patch, and every `sdk/<subpath>`
 * export imports. Then the installed CLI scaffolds an extension outside the prefix and `pancode extensions test` runs
 * its tests against `pancode/sdk/testing`; when this checkout has TypeScript, the scaffold also type-checks against
 * the installed declarations. Third-party runtime dependencies come from the configured registry or mirror.
 * Which files the tarball must hold is `scripts/release/check-release.mjs`'s question.
 *
 * `--prefix` must be absent or empty. The installed CLI runs with a scratch PanCode home.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const shell = process.platform === "win32";
const root = fileURLToPath(new URL("../..", import.meta.url));

/** The name PanCode is published under on npm. */
const PACKAGE_NAME = "@panmorphic/pancode";

/** The one installed `dist/` file that defines the class `name`, as a file URL. */
function chunkDefining(name, dist) {
	const found = readdirSync(dist, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
		.map((entry) => join(entry.parentPath, entry.name))
		.filter((file) => new RegExp(`(?<![\\w$])${name}\\s*=\\s*class\\b`, "u").test(readFileSync(file, "utf8")));
	if (found.length !== 1) throw new Error(`${found.length} files under dist/ define ${name}; expected one`);
	return pathToFileURL(found[0]).href;
}

/**
 * npm gives a user stock pi-tui, which lacks the editor and search calls PanCode patches in, so the bundle must carry
 * the patched one. Its source runs in a child `node -e` with the scratch home, so it uses nothing from this file.
 */
async function probeKeyboard(patchedUrl, instrumentedUrl, keysUrl) {
	const { default: assert } = await import("node:assert/strict");
	const { existsSync } = await import("node:fs");
	const { createRequire } = await import("node:module");
	const { dirname, join } = await import("node:path");
	const { pathToFileURL } = await import("node:url");
	const { Editor, Input, ScrollView, Text, VStack } = await import(patchedUrl);
	const { InstrumentedTuiAltScreen } = await import(instrumentedUrl);
	const keys = await import(keysUrl);
	const stockPath = createRequire(patchedUrl).resolve("@earendil-works/pi-tui");
	const stock = await import(pathToFileURL(stockPath).href);
	assert.equal(stock.TuiAltScreen.prototype.setApplicationInputPolicy, undefined);
	for (const platform of ["darwin", "linux", "win32"])
		for (const arch of ["arm64", "x64"]) {
			const file = `${platform}-platform${platform === "linux" ? "-x11" : ""}.node`;
			const prebuilds = join(dirname(stockPath), "..", "native", platform, "prebuilds");
			assert.ok(existsSync(join(prebuilds, `${platform}-${arch}`, file)), `${file} ${arch}`);
		}
	let type;
	const noop = () => {};
	const terminal = new Proxy(
		{ columns: 80, rows: 24, kittyProtocolActive: false, start: (onInput) => (type = onInput) },
		{ get: (target, key) => target[key] ?? noop },
	);
	const observer = { beginFrame: () => 1, endFrame: noop, beginPhase: () => 1, endPhase: noop };
	const tui = new InstrumentedTuiAltScreen(terminal, observer);
	const input = new Input();
	const screen = new VStack();
	screen.addChild(new ScrollView(new Text("alpha\nalpha", 0, 0), { primary: true }), { grow: 1 });
	screen.addChild(input);
	tui.addChild(screen);
	tui.setFocus(input);
	const bindings = { "tui.altScreen.search": "ctrl+r", "tui.input.submit": "ctrl+u" };
	keys.setKeybindings(new keys.KeybindingsManager(keys.TUI_KEYBINDINGS, bindings));
	let submitted = 0;
	let seen = 0;
	let ownsSearchKey = true;
	input.onSubmit = () => submitted++;
	tui.setApplicationInputPolicy((data) => {
		seen++;
		if (ownsSearchKey && keys.matchesKey(data, "ctrl+r")) return { consume: true };
		if (!keys.matchesKey(data, "ctrl+u")) return undefined;
		input.applyEdit("deleteToLineStart");
		return { consume: true };
	});
	tui.start();
	tui.renderNow();
	try {
		type("\x12");
		assert.equal(tui.isSearchFocused, false);
		ownsSearchKey = false;
		type("\x12");
		assert.equal(tui.isSearchFocused, true);
		tui.undoSearchQuery();
		tui.closeSearch();
		for (const char of "draft") type(char);
		type("\x15");
		assert.equal(input.getValue(), "");
		assert.equal(submitted, 0);
		// A key release never reaches the policy.
		const before = seen;
		type("\x1b[108;3:3u");
		assert.equal(seen, before);
		assert.equal(typeof Editor.prototype.applyEdit, "function");
	} finally {
		tui.stop();
	}
}

function run(command, args, options) {
	const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell, ...options });
	if (result.error) throw new Error(`could not start ${command}: ${result.error.message}`);
	if (result.status !== 0)
		throw new Error(`${[command, ...args].join(" ")} failed (exit ${result.status}):\n${result.stdout}${result.stderr}`);
	return result.stdout;
}

/** The checkout's own `tsc`, or null when TypeScript is not installed here. */
function checkoutTsc() {
	try {
		const manifest = createRequire(join(root, "package.json")).resolve("typescript/package.json");
		const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
		const target = typeof bin === "string" ? bin : (bin?.tsc ?? Object.values(bin ?? {})[0]);
		return target ? join(dirname(manifest), target) : null;
	} catch {
		// No TypeScript in this checkout: the scaffold is tested but not type-checked.
		return null;
	}
}

/** Installs `tarball` into the empty `prefix`, runs every check above and returns the report lines. */
async function checkPackedInstall({ tarball, prefix }) {
	if (existsSync(prefix) && readdirSync(prefix).length > 0) throw new Error(`--prefix ${prefix} is not empty`);
	mkdirSync(prefix, { recursive: true });
	const cache = join(tmpdir(), "pancode-npm-cache");
	mkdirSync(cache, { recursive: true });
	const home = mkdtempSync(join(tmpdir(), "pancode-packed-home-"));
	const authoring = mkdtempSync(join(tmpdir(), "pancode-packed-extension-"));
	try {
		run(
			"npm",
			[
				"install",
				"--prefix",
				prefix,
				"--no-save",
				"--cache",
				cache,
				"--prefer-offline",
				"--no-audit",
				"--no-fund",
				tarball,
			],
			{
				cwd: prefix,
			},
		);
		const scoped = join(prefix, "node_modules", "@pancode");
		if (existsSync(scoped)) throw new Error(`${scoped} exists; the tarball must install with no @pancode/*`);
		const installed = join(prefix, "node_modules", PACKAGE_NAME);
		const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
		// No check may reach the network through the hub index.
		mkdirSync(join(home, "config"));
		writeFileSync(join(home, "config", "settings.yaml"), 'version: 2\nintegrations:\n  hub:\n    index: ""\n');
		const env = {
			...process.env,
			PANCODE_HOME: home,
			PANCODE_DATA_DIR: join(home, "data"),
			PANCODE_CONFIG_DIR: join(home, "config"),
			PANCODE_STATE_DIR: join(home, "state"),
			PANCODE_CACHE_DIR: join(home, "cache"),
			PANCODE_INTEROP_HOME: "none",
			PANCODE_REQUIRE_HOME_PREFIX: "1",
			PANCODE_PACKAGE_ROOT: "",
			XDG_CACHE_HOME: join(home, "xdg-cache"),
		};
		const bin = (command) => join(prefix, "node_modules", ".bin", shell ? `${command}.cmd` : command);
		const reported = run(bin("pancode"), ["--version"], { cwd: prefix, env }).split("\n")[0].trim();
		if (!reported.includes(manifest.version))
			throw new Error(`pancode --version printed ${reported}; expected ${manifest.version}`);
		const lines = [`pancode --version: ${reported}`];
		run(bin("pancode"), ["store", "--help"], { cwd: prefix, env });
		lines.push("pancode store --help ok");
		const agents = JSON.parse(run(bin("pancode"), ["agents", "--all", "--json"], { cwd: prefix, env }));
		const listed = agents.map((agent) => agent.id).sort();
		const recipes = readdirSync(join(root, "src/domains/agents/builtins")).map((file) => file.replace(/\.md$/u, ""));
		if (listed.join() !== recipes.sort().join())
			throw new Error(`pancode agents lists ${listed.join(", ")}; expected ${recipes.join(", ")}`);
		if (!agents.some((agent) => agent.skills.length > 0)) throw new Error("no built-in agent has a bound skill");
		lines.push(`pancode agents: all ${listed.length} built-in agents`);
		const chunks = ["TuiAltScreen", "InstrumentedTuiAltScreen", "KeybindingsManager"].map((name) =>
			chunkDefining(name, join(installed, "dist")),
		);
		const probe = `await (${probeKeyboard})(...process.argv.slice(1));`;
		run(process.execPath, ["--input-type=module", "-e", probe, ...chunks], { cwd: prefix, env, shell: false });
		lines.push("the bundled terminal carries the pi-tui patch");
		const specifiers = Object.keys(manifest.exports ?? {})
			.filter((key) => key.startsWith("./sdk/"))
			.map((key) => `${manifest.name}/${key.slice(2)}`);
		if (specifiers.length === 0) throw new Error("package.json exports no sdk/<subpath>");
		const script = `Promise.all(${JSON.stringify(specifiers)}.map((s) => import(s))).catch((e) => { console.error(e); process.exit(1); })`;
		run(process.execPath, ["--input-type=module", "-e", script], { cwd: prefix, shell: false });
		lines.push(`import ok: ${specifiers.join(", ")}`);
		const extension = join(authoring, "packed-probe");
		run(bin("pancode"), ["extensions", "init", "packed-probe", "--out", extension], { cwd: authoring, env });
		const tsc = checkoutTsc();
		if (tsc !== null) {
			run(process.execPath, [tsc, "-p", extension], { cwd: extension, shell: false });
			lines.push("scaffolded extension type-checks against pancode/sdk");
		} else lines.push("scaffolded extension not type-checked: no TypeScript in this checkout");
		run(bin("pancode"), ["extensions", "test", extension], { cwd: authoring, env });
		lines.push("scaffolded extension tests pass against pancode/sdk/testing");
		return { lines };
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(authoring, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const { values } = parseArgs({
			args: process.argv.slice(2).filter((argument) => argument !== "--"),
			options: { tarball: { type: "string" }, prefix: { type: "string" } },
		});
		if (!values.tarball || !values.prefix) throw new Error("usage: --tarball <panmorphic-pancode-*.tgz> --prefix <dir>");
		const { lines } = await checkPackedInstall({ tarball: resolve(values.tarball), prefix: resolve(values.prefix) });
		for (const line of lines) console.log(`check-packed-install: ${line}`);
		console.log("check-packed-install: ok");
	} catch (error) {
		console.error(`check-packed-install: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
