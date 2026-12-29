// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import assert, { deepEqual, equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { runHubCommand } from "../../src/cli/hub.js";
import { readSettings } from "../../src/core/config.js";
import { readPancodeVersion } from "../../src/core/package-root.js";
import { requestedHubLines } from "../../src/core/views/hub-card.js";
import { pancodeCacheDir, pancodeCachePath, pancodeConfigDir, resetXdgCache } from "../../src/core/xdg.js";
import { withFrontmatterCache, withFrontmatterCacheReadOnly } from "../../src/domains/agents/frontmatter-cache.js";
import { scaffoldExtension } from "../../src/domains/extensions/authoring/scaffold.js";
import { applyHubAction, planHubAction, releaseHubAction } from "../../src/domains/hub/index.js";
import { resolveMcpServers } from "../../src/domains/mcp/index.js";
import { pluginContentDigest } from "../../src/domains/plugins/index.js";
import { resolveEnvironmentApiKey } from "../../src/domains/providers/auth/api-key.js";
import { createRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { loadSkills } from "../../src/domains/skills/skills/loader.js";
import { captureAsyncStdout } from "../harness/lifecycle-home.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

it("hub --from requires a readable, valid, exclusive catalog even for installed or bundled names", async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const index = join(env.dir, "operator.yaml");
	const root = join(env.dir, "source");
	mkdirSync(root);
	const ref = "plugin:hpc";
	const manifest = { name: "hpc", version: "0.0.1", description: "Operator copy" };
	writeFileSync(
		join(root, "plugin.json"),
		JSON.stringify({
			$schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
			...manifest,
			extensions: { "dev.pancode": { manifestVersion: 1 } },
		}),
	);
	const row = { ...manifest, kind: "plugin", sourceUrl: root, sha256: pluginContentDigest(root) };
	const run = async (file: string, ...args: string[]) => {
		const { value, stdout } = await captureAsyncStdout(() => runHubCommand([...args, "--from", file, "--json"]));
		return { code: value, result: JSON.parse(stdout) };
	};
	const install = ["install", ref, "--force", "--yes"];
	const update = ["update", ref, "--force", "--yes"];
	const targets = [
		install,
		update,
		["inspect", ref],
		["enable", ref],
		["disable", ref],
		["remove", ref],
		["register", root],
	];
	for (const args of [...targets, ["search"], ["list"], ["update", "--all"]]) {
		const { code, result } = await run(index, ...args);
		equal(code, 1, args.join(" "));
		ok(result.error.includes(index), result.error);
	}
	ok(!existsSync(join(pancodeConfigDir(), "plugins", "hpc")));
	const directory = await run(root, "search");
	equal(directory.code, 1);
	ok(directory.result.error.includes(root));
	writeFileSync(index, JSON.stringify({ entries: [row, { name: "broken" }] }));
	const invalid = await run(index, ...install);
	equal(invalid.code, 1);
	ok(invalid.result.error.includes(index));
	writeFileSync(index, JSON.stringify({ entries: [row] }));
	deepEqual(
		(await run(index, "search")).result.entries.map((entry: { name: string }) => entry.name),
		["hpc"],
	);
	equal((await run(index, ...install)).code, 0);
	equal((await run(index, ...update)).result.sha256, row.sha256);
	const state = join(pancodeConfigDir(), "plugins", "state.json");
	const before = readFileSync(state, "utf8");
	const absent = join(env.dir, "missing.yaml");
	const missingUpdate = await run(absent, ...update);
	equal(missingUpdate.code, 1);
	ok(missingUpdate.result.error.includes(absent));
	writeFileSync(index, "entries: []\n");
	for (const args of targets) {
		const { code, result } = await run(index, ...args);
		equal(code, 1, args.join(" "));
		ok(result.error.includes(`not in ${index}`), result.error);
	}
	deepEqual((await run(index, "update", "--all")).result.results, []);
	equal(readFileSync(state, "utf8"), before);
});

it("hub list names an extension whose program is off, with or without a scope", async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const root = scaffoldExtension("list-demo", { dir: join(env.dir, "source") });
	equal(await runHubCommand(["install", root, "--yes", "--user"]), 0);
	const list = async (...args: string[]) =>
		JSON.parse((await captureAsyncStdout(() => runHubCommand(["list", ...args, "--json"]))).stdout).copies;
	const copies = await list("--kind", "extension");
	deepEqual(
		copies.map((copy: { ref: string; state: string }) => [copy.ref, copy.state]),
		[["extension:list-demo", "pending"]],
	);
	deepEqual(copies, await list("--user"));
});

it("hub --yes installs text without server or network trust; later grants follow only unchanged declarations", async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const cwd = process.cwd();
	const root = join(env.dir, "source");
	const ref = "plugin:card-demo";
	mkdirSync(join(root, "skills", "hello"), { recursive: true });
	const text = join(root, "skills", "hello", "SKILL.md");
	writeFileSync(text, "---\nname: hello\ndescription: A greeting\n---\nHello\n");
	writeFileSync(
		join(root, "plugin.json"),
		JSON.stringify({
			$schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
			name: "card-demo",
			version: "1.0.0",
			description: "Test package",
			extensions: { "dev.pancode": { manifestVersion: 1, resources: { skills: "skills" }, egressPresets: ["pypi"] } },
		}),
	);
	const declare = (arg: string) =>
		writeFileSync(
			join(root, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					demo: { command: "uvx", args: [arg] },
					other: { command: "node", args: ["other.js"] },
					remote: { type: "http", url: "https://example.org/mcp", headers: { Authorization: "example-key" } },
				},
			}),
		);
	declare("demo@1");
	const trust = (id: string) => resolveMcpServers({ cwd }).servers.find((item) => item.id === id)?.trust;
	equal(await runHubCommand(["install", root, "--yes", "--user"]), 0);
	ok(loadSkills({ cwd }).items.some((skill) => skill.name.endsWith("hello")));
	equal(trust("demo")?.status, "untrusted");
	ok(!readSettings().safety.egress.main.presets.includes("pypi"));
	equal(await runHubCommand(["allow", ref, "network", "--user"]), 0);
	ok(readSettings().safety.egress.main.presets.includes("pypi"));
	equal(trust("demo")?.status, "untrusted");
	equal(await runHubCommand(["allow", ref, "servers", "--user"]), 0);
	const demo = trust("demo");
	ok(demo?.status === "trusted" && demo.network);
	const other = trust("other");
	ok(other?.status === "trusted" && !other.network);
	equal(trust("remote")?.status, "untrusted");
	equal(await runHubCommand(["allow", ref, "credentials", "--user"]), 0);
	equal(trust("remote")?.status, "trusted");
	writeFileSync(text, "---\nname: hello\ndescription: A greeting\n---\nUpdated\n");
	const update = () => planHubAction({ operation: "update", ref, scope: "user", cwd });
	const docs = update();
	deepEqual(requestedHubLines(docs.reviews?.[0]?.card ?? []), []);
	equal(applyHubAction(docs).committed, 1);
	equal(trust("demo")?.status, "trusted");
	declare("demo@2");
	const changed = update();
	deepEqual(requestedHubLines(changed.reviews?.[0]?.card ?? []), ["servers", "network"]);
	equal(applyHubAction(changed, { allow: ["network"] }).committed, 1);
	equal(trust("demo")?.status, "untrusted");
	equal(trust("other")?.status, "trusted");
	equal(trust("remote")?.status, "trusted");
});

it("only declared Markdown text not named by an MCP server can change without approval", async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const cwd = env.dir;
	const root = join(cwd, "source");
	mkdirSync(join(root, "prompts"), { recursive: true });
	writeFileSync(
		join(root, "plugin.json"),
		JSON.stringify({
			$schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
			name: "text-probe",
			version: "1.0.0",
			description: "MCP text inputs",
			extensions: {
				"dev.pancode": {
					manifestVersion: 1,
					resources: { prompts: "prompts" },
					components: [
						{ kind: "prompt", id: "hello", path: "prompts/hello.md" },
						{ kind: "prompt", id: "input", path: "prompts/input.md" },
					],
				},
			},
		}),
	);
	writeFileSync(
		join(root, "mcp.json"),
		JSON.stringify({
			mcpServers: { probe: { command: "uvx", args: ["example", "prompts/input.md"] } },
		}),
	);
	const files = ["input.md", "extra.md", "steps.yaml", "steps.yml", "config.txt", "notes.mdx"];
	for (const file of [...files, "hello.md"]) writeFileSync(join(root, "prompts", file), "Original\n");
	const install = planHubAction({ operation: "install", ref: root, cwd });
	equal(applyHubAction(install, { allow: ["servers", "network"] }).committed, 1);
	const update = () => planHubAction({ operation: "update", ref: "plugin:text-probe", cwd });
	writeFileSync(join(root, "prompts", "hello.md"), "New greeting\n");
	const text = update();
	deepEqual(requestedHubLines(text.reviews?.[0]?.card ?? []), []);
	equal(applyHubAction(text).committed, 1);
	const status = () => resolveMcpServers({ cwd }).servers.find((item) => item.id === "probe")?.trust.status;
	equal(status(), "trusted");
	for (const file of files) {
		const path = join(root, "prompts", file);
		writeFileSync(path, "Changed\n");
		const plan = update();
		try {
			deepEqual(requestedHubLines(plan.reviews?.[0]?.card ?? []), ["servers", "network"], file);
		} finally {
			releaseHubAction(plan);
		}
		writeFileSync(path, "Original\n");
	}
	writeFileSync(join(root, "prompts", "steps.yaml"), "steps: []\n");
	equal(applyHubAction(update()).committed, 1);
	equal(status(), "stale");
});

describe("runtime plugin env key", () => {
	const PLUGIN = (id: string, extra = "") => `export default {
		id: ${JSON.stringify(id)},
		displayName: "Plugin ${id}",
		kind: "http",
		apiFamily: "openai-completions",
		auth: "api-key",
		${extra}
		defaultCapabilities: {},
		synthesizeModel() { return {}; },
	};
	`;

	describe("runtime plugin environment keys", () => {
		const saved = { XAI_API_KEY: process.env.XAI_API_KEY, PLUGIN_OWN_KEY: process.env.PLUGIN_OWN_KEY };
		const dirs: string[] = [];
		afterEach(() => {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
		});

		it("does not hand a well-known provider's key to a plugin that takes its id", async () => {
			const dir = mkdtempSync(join(tmpdir(), "runtime-plugin-env-"));
			dirs.push(dir);
			writeFileSync(join(dir, "xai.js"), PLUGIN("xai"));
			process.env.XAI_API_KEY = "sk-real-xai-key";
			assert.equal(resolveEnvironmentApiKey("xai").apiKey, "sk-real-xai-key");

			const registry = createRuntimeRegistry();
			try {
				assert.deepEqual(await registry.loadFromDir(dir), ["xai"]);
				assert.equal(resolveEnvironmentApiKey("xai").apiKey, undefined);
				process.env.PLUGIN_OWN_KEY = "sk-plugin";
				assert.deepEqual(resolveEnvironmentApiKey("xai", "PLUGIN_OWN_KEY"), {
					apiKey: "sk-plugin",
					source: "PLUGIN_OWN_KEY",
				});
			} finally {
				registry.clear();
			}
			assert.equal(resolveEnvironmentApiKey("xai").apiKey, "sk-real-xai-key");
		});
	});
});

describe("skill frontmatter cache", () => {
	// A cache hit must never outlive an edit, deletion or version change.
	let env: Awaited<ReturnType<typeof isolatePancodeEnv>>;
	let home: string;
	let skillFile: string;
	before(async () => {
		env = await isolatePancodeEnv();
		home = env.dir;
		skillFile = join(pancodeConfigDir(), "skills", "probe", "SKILL.md");
	});
	after(() => env?.restore());

	const cacheFile = (): string => join(pancodeCacheDir(), "skill-frontmatter.json");
	const skillText = (description: string): string => `---\nname: probe\ndescription: ${description}\n---\nBody.\n`;
	const description = (): string | undefined =>
		loadSkills({ cwd: home }).items.find((skill) => skill.name === "probe")?.description;

	/** Rewrite the file at the same size and restore its mtime, so only the text differs. */
	function rewriteInPlace(text: string): void {
		const before = statSync(skillFile);
		writeFileSync(skillFile, text);
		utimesSync(skillFile, before.atime, before.mtime);
		equal(statSync(skillFile).size, before.size);
	}

	function cacheWith(pancodeVersion: string, json: Record<string, unknown>): void {
		const stat = statSync(skillFile);
		const text = "name: probe\ndescription: Original one.";
		const entries = { [skillFile]: { mtimeMs: stat.mtimeMs, size: stat.size, text, json: JSON.stringify(json) } };
		writeFileSync(cacheFile(), JSON.stringify({ format: 1, pancodeVersion, entries }));
	}

	describe("skill frontmatter cache", () => {
		it("answers from the cache only while path, mtime, size, text and PanCode version all match", () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Original one."));
			equal(description(), "Original one.");
			ok(existsSync(cacheFile()), "a parse is persisted");

			// A planted entry proves a later process reads the cache instead of parsing.
			cacheWith(readPancodeVersion(), { name: "probe", description: "From cache." });
			equal(description(), "From cache.");
			cacheWith("0.0.0-other", { name: "probe", description: "From cache." });
			equal(description(), "Original one.", "another PanCode version's cache is discarded");

			rewriteInPlace(skillText("Replaced one."));
			equal(description(), "Replaced one.", "an edit at the same size and mtime reparses");

			rmSync(skillFile);
			equal(description(), undefined);
			const persisted = JSON.parse(readFileSync(cacheFile(), "utf8")) as { entries: Record<string, unknown> };
			ok(!(skillFile in persisted.entries), "a deleted skill's entry is dropped");
		});

		it("reads a damaged cache file or entry as a miss and parses the source", () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Original one."));
			for (const body of [
				"null",
				"[]",
				`{"format":1,"pancodeVersion":${JSON.stringify(readPancodeVersion())},"entries":null}`,
			]) {
				writeFileSync(cacheFile(), body);
				equal(description(), "Original one.", `cache body ${body}`);
			}

			const stat = statSync(skillFile);
			const text = "name: probe\ndescription: Original one.";
			const entries = { [skillFile]: { mtimeMs: stat.mtimeMs, size: stat.size, text, json: "{not json" } };
			writeFileSync(cacheFile(), JSON.stringify({ format: 1, pancodeVersion: readPancodeVersion(), entries }));
			equal(description(), "Original one.", "an entry whose JSON does not parse falls back to the source");
			const persisted = JSON.parse(readFileSync(cacheFile(), "utf8")) as { entries: Record<string, { json: string }> };
			deepEqual(JSON.parse(persisted.entries[skillFile]?.json ?? "null"), { name: "probe", description: "Original one." });
			equal(description(), "Original one.", "the replaced entry answers the next load");
		});

		it("parses a frontmatter with a recursive alias every time instead of caching it", () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			rmSync(cacheFile(), { force: true });
			writeFileSync(skillFile, "---\nname: probe\ndescription: Cyclic one.\nself: &s\n  again: *s\n---\nBody.\n");
			equal(description(), "Cyclic one.");
			equal(description(), "Cyclic one.");
			const persisted = existsSync(cacheFile())
				? (JSON.parse(readFileSync(cacheFile(), "utf8")) as { entries: Record<string, unknown> }).entries
				: {};
			equal(persisted[skillFile], undefined, "a cyclic parse is never cached");
		});

		it("creates no cache root while a read-only caller such as doctor loads skills", async () => {
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Original one."));
			rmSync(pancodeCachePath(), { recursive: true, force: true });
			resetXdgCache();
			equal(await withFrontmatterCacheReadOnly(async () => description()), "Original one.");
			equal(existsSync(pancodeCachePath()), false, "read-only doctor must not create the cache root or its marker");
		});

		it("serves agent recipe frontmatter from the same cache, so a boot does not reparse every builtin", async () => {
			const { discoverAgentRecipes } = await import("../../src/domains/agents/registry.js");
			const { resolvePackageRoot } = await import("../../src/core/package-root.js");
			const recipe = join(resolvePackageRoot(), "src", "domains", "agents", "builtins", "scout.md");
			const scout = () => discoverAgentRecipes(loadSkills, home).find((candidate) => candidate.id === "scout");
			const parsed = scout();
			ok(parsed);
			const persisted = JSON.parse(readFileSync(cacheFile(), "utf8")) as {
				entries: Record<string, { mtimeMs: number; size: number; text: string; json: string }>;
			};
			const entry = persisted.entries[recipe];
			ok(entry, "discovery persists each recipe's parse");
			const frontmatter = JSON.parse(entry.json) as Record<string, unknown>;
			persisted.entries[recipe] = { ...entry, json: JSON.stringify({ ...frontmatter, description: "From cache." }) };
			writeFileSync(cacheFile(), JSON.stringify(persisted));
			equal(scout()?.description, "From cache.", "a later discovery answers from the cache");
		});

		it("flushes nested passes only once when the outermost pass exits", async () => {
			const { discoverAgentRecipes } = await import("../../src/domains/agents/registry.js");
			mkdirSync(join(pancodeConfigDir(), "skills", "probe"), { recursive: true });
			writeFileSync(skillFile, skillText("Nested pass."));
			rmSync(cacheFile(), { force: true });

			let existsMidOuter = true;
			withFrontmatterCache(() => {
				equal(description(), "Nested pass.");
				existsMidOuter = existsSync(cacheFile());
				ok(discoverAgentRecipes(loadSkills, home).length > 0);
				existsMidOuter = existsMidOuter || existsSync(cacheFile());
			});
			equal(existsMidOuter, false, "inner loadSkills and discoverAgentRecipes passes must not flush mid-pass");
			ok(existsSync(cacheFile()), "outermost pass flushes the combined cache once on exit");
			const persisted = JSON.parse(readFileSync(cacheFile(), "utf8")) as { entries: Record<string, unknown> };
			ok(persisted.entries[skillFile], "combined cache retains skill entries parsed in the inner pass");
		});
	});
});
