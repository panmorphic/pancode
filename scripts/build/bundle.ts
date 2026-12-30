// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { type BuildOptions, build, context, type Plugin } from "esbuild";
import * as ts from "typescript/ast";
import {
	FETCHED_GRAMMAR_PACKAGE,
	FETCHED_GRAMMARS,
	GRAMMAR_ASSETS,
	type GrammarAssetSource,
} from "../../src/domains/context/codewiki/grammar-assets.js";
import { parseTypeScript } from "../lib/parse-typescript.js";
import { readPantermLockVersion } from "../release/panterm.mjs";
import { artifactBytes, buildVerbose, reportBuildStage } from "./build-output.js";
import { chunkMergePlugin } from "./chunk-merge.js";
import { piAiBundlePlugin } from "./pi-ai-bundle.js";

const require = createRequire(import.meta.url);
const buildStartedAt = performance.now();
/** Minted at each build's start, so every watch rebuild records an id that matches its own chunks. */
let buildId = randomUUID();
/** When the most recent esbuild run started, served beside its id (C-31). */
let buildAt = new Date().toISOString();

/** The build id module; only its chunk changes from one build to the next. */
const BUILD_ID_MODULE = /[\\/]src[\\/]core[\\/]build-id\.ts$/;

/**
 * Gives each esbuild run, watch rebuilds included, a fresh id and serves it as
 * the content of src/core/build-id.ts. A config-level `define` is evaluated once
 * when this file loads, which made every watch rebuild share one id.
 */
export const buildIdPlugin = {
	name: "pancode-build-id",
	setup(build: {
		onStart(callback: () => void): void;
		onLoad(options: { filter: RegExp }, callback: () => { contents: string; loader: "ts" }): void;
	}): void {
		build.onStart(() => {
			buildId = randomUUID();
			buildAt = new Date().toISOString();
		});
		build.onLoad({ filter: BUILD_ID_MODULE }, () => ({
			contents: `export const runningBuildId: string | null = ${JSON.stringify(buildId)};\nexport const runningBuildAt: string | null = ${JSON.stringify(buildAt)};\n`,
			loader: "ts",
		}));
	},
};

/**
 * Serves the sha256 of `entry`, bundled alone, as the module `filter` names: a cache of what that code derives holds
 * across every build that carries the same code. This bundle takes none of the outer build's options, so the same source
 * gives the same hash in every checkout.
 *
 * `shortNames` moves the hash with any edit to a file the entry reaches, because esbuild deals them by the letters of
 * whole files. The route history fold takes them all the same: a bundle with lazy modules otherwise carries its
 * node_modules paths, which differ between checkouts.
 */
const codeHashPlugin = (filter: RegExp, constant: string, entry: string, shortNames: boolean): Plugin => ({
	name: `pancode-code-hash-${constant}`,
	setup(build) {
		build.onLoad({ filter }, async () => {
			const { outputFiles } = await build.esbuild.build({
				entryPoints: [entry],
				bundle: true,
				write: false,
				minifyWhitespace: true,
				minifySyntax: true,
				minifyIdentifiers: shortNames,
				platform: "node",
				format: "esm",
				target: "node24",
			});
			const contents = outputFiles[0]?.contents;
			if (!contents?.length) throw new Error(`${entry} bundled to nothing.`);
			const digest = createHash("sha256").update(contents).digest("hex");
			return { contents: `export const ${constant}: string | null = "${digest}";\n`, loader: "ts" };
		});
	},
});

/** The id the most recent build carries; the build record names it. */
export function currentBuildId(): string {
	return buildId;
}

/** Older builds whose file lists stay beside dist/build.json so a prune can honor them. */
const RETAINED_BUILD_LISTS = 5;

/**
 * The `.js` files present in dist/ that the new build does not list and that
 * no build a live process still runs lists either. A rebuild no longer cleans
 * dist/, so a running process keeps the hashed chunks it has not loaded yet;
 * with no live holder the result is what a clean build would leave.
 */
export function filesToPrune(
	present: readonly string[],
	current: readonly string[],
	lists: ReadonlyMap<string, readonly string[]>,
	liveIds: ReadonlySet<string>,
): string[] {
	const keep = new Set(current);
	for (const id of liveIds) for (const file of lists.get(id) ?? []) keep.add(file);
	return present.filter((file) => file.endsWith(".js") && !keep.has(file));
}

/** Build ids that live processes registered as holds (src/core/running-build.ts); dead holds are removed. */
function liveHeldBuildIds(holds: string): Set<string> {
	const ids = new Set<string>();
	for (const name of existsSync(holds) ? readdirSync(holds) : []) {
		const path = join(holds, name);
		try {
			const hold = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; build?: unknown };
			if (!Number.isInteger(hold.pid) || typeof hold.build !== "string") throw new Error("malformed hold");
			process.kill(hold.pid as number, 0);
			ids.add(hold.build);
		} catch (error) {
			// EPERM means the process lives under another user; anything else is a dead or broken hold.
			if ((error as NodeJS.ErrnoException).code === "EPERM") continue;
			rmSync(path, { force: true });
		}
	}
	return ids;
}

/**
 * Records this build's file list under dist/builds/, keeps the newest lists,
 * and deletes every chunk neither this build nor a live holder's build lists.
 */
function retainAndPrune(id: string, files: string[]): void {
	const builds = join("dist", "builds");
	mkdirSync(builds, { recursive: true });
	writeFileSync(join(builds, `${id}.json`), `${JSON.stringify({ id, files })}\n`);
	const live = liveHeldBuildIds(join(builds, "holds"));
	const lists = new Map<string, string[]>();
	const recorded = readdirSync(builds)
		.filter((name) => /^[0-9a-f-]{36}\.json$/u.test(name))
		.map((name) => ({ name, at: statSync(join(builds, name)).mtimeMs }))
		.sort((a, b) => b.at - a.at);
	for (const [index, { name }] of recorded.entries()) {
		const listId = name.slice(0, -".json".length);
		if (index >= RETAINED_BUILD_LISTS && !live.has(listId)) {
			rmSync(join(builds, name), { force: true });
			continue;
		}
		try {
			const list = JSON.parse(readFileSync(join(builds, name), "utf8")) as { files?: unknown };
			if (Array.isArray(list.files)) lists.set(listId, list.files.map(String));
		} catch {
			// An unreadable list holds no files.
		}
	}
	const present = distFiles((name) => name.endsWith(".js"));
	for (const file of filesToPrune(present, files, lists, live)) rmSync(join("dist", file), { force: true });
}

/** Files under dist/ relative to it, outside the GUI client (replaced as a unit) and the retained lists. */
function distFiles(match: (name: string) => boolean): string[] {
	return readdirSync("dist", { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && match(entry.name))
		.map((entry) => join(entry.parentPath, entry.name).slice("dist/".length).replaceAll("\\", "/"))
		.filter((file) => !file.startsWith("builds/") && !file.startsWith("gui/client."));
}

/**
 * Commit and dirty flag of the checkout being bundled, injected as constants so
 * no process runs git at runtime (src/core/build-info.ts reads them). A build
 * outside a git checkout, such as from a tarball, defines nothing and shows the
 * plain version.
 */
function buildProvenanceDefines(): Record<string, string> {
	const git = (...args: string[]): string =>
		execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	try {
		const commit = git("rev-parse", "--short=7", "HEAD");
		const dirty = git("status", "--porcelain").length > 0;
		return { __PANCODE_BUILD_COMMIT__: JSON.stringify(commit), __PANCODE_BUILD_DIRTY__: String(dirty) };
	} catch {
		// No git binary or no repository: the version label simply carries no commit.
		return {};
	}
}

/** Where each grammar package keeps its wasm files, resolved from the checkout's devDependencies. */
const GRAMMAR_SOURCE_DIRS: Record<GrammarAssetSource, string> = {
	"@vscode/tree-sitter-wasm": dirname(require.resolve("@vscode/tree-sitter-wasm")),
	"tree-sitter-wasms": join(dirname(require.resolve("tree-sitter-wasms/package.json")), "out"),
};

/** Notices that travel with the vendored wasm; each lands beside the grammars under its package name. */
const GRAMMAR_NOTICES: Record<GrammarAssetSource, string[]> = {
	"@vscode/tree-sitter-wasm": ["LICENSE", "cgmanifest.json"],
	"tree-sitter-wasms": ["LICENSE"],
};

/** Pi TUI and its markdown dependencies are bundled, so their license texts ship beside dist. */
function vendorTuiNotices(): void {
	const target = join("dist", "assets", "tui-notices");
	mkdirSync(target, { recursive: true });
	const piRequire = createRequire(require.resolve("@earendil-works/pi-tui"));
	cpSync("src/engine/notices/pi-tui-LICENSE", join(target, "pi-tui-LICENSE"));
	cpSync(join(dirname(piRequire.resolve("marked/package.json")), "LICENSE"), join(target, "marked-LICENSE"));
	cpSync(
		join(dirname(piRequire.resolve("marked-cjk-friendly/package.json")), "LICENSE"),
		join(target, "marked-cjk-friendly-LICENSE"),
	);
	cpSync(
		join(dirname(piRequire.resolve("get-east-asian-width")), "license"),
		join(target, "get-east-asian-width-LICENSE"),
	);
}

/**
 * Vendor the ten wasm files the codewiki indexer loads from the package into
 * dist/assets/grammars/ so the package needs neither grammar collection at
 * install time. The fetched grammars stay out; their pins are checked here
 * against the installed devDependency so a version bump cannot leave PanCode
 * fetching a grammar built for another runtime.
 */
function vendorGrammars(): void {
	const vscodeDir = GRAMMAR_SOURCE_DIRS["@vscode/tree-sitter-wasm"];
	const installed = (JSON.parse(readFileSync(join(dirname(vscodeDir), "package.json"), "utf8")) as { version: string })
		.version;
	if (installed !== FETCHED_GRAMMAR_PACKAGE.version) {
		throw new Error(
			`FETCHED_GRAMMAR_PACKAGE pins ${FETCHED_GRAMMAR_PACKAGE.name}@${FETCHED_GRAMMAR_PACKAGE.version} but ${installed} is installed; re-pin grammar-assets.ts`,
		);
	}
	for (const grammar of FETCHED_GRAMMARS) {
		const actual = createHash("sha256")
			.update(readFileSync(join(vscodeDir, grammar.file)))
			.digest("hex");
		if (actual !== grammar.sha256) throw new Error(`${grammar.file} sha256 ${actual} does not match its pin`);
	}
	const target = join("dist", "assets", "grammars");
	rmSync(target, { recursive: true, force: true });
	mkdirSync(target, { recursive: true });
	for (const asset of GRAMMAR_ASSETS) {
		cpSync(join(GRAMMAR_SOURCE_DIRS[asset.from], asset.file), join(target, asset.file));
	}
	for (const [source, notices] of Object.entries(GRAMMAR_NOTICES) as Array<[GrammarAssetSource, string[]]>) {
		const packageDir = dirname(require.resolve(`${source}/package.json`));
		const noticeDir = join(target, "notices", source.replace("/", "__"));
		mkdirSync(noticeDir, { recursive: true });
		for (const notice of notices) cpSync(join(packageDir, notice), join(noticeDir, notice));
	}
}

/** Bundled CommonJS dependencies call `require`; only chunks that reference `require` get one. */
const REQUIRE_BANNER =
	'import { createRequire as __pancodeCreateRequire } from "node:module"; const require = __pancodeCreateRequire(import.meta.url);';

function chunkReferencesRequire(code: string): boolean {
	// Parsing every chunk takes 3 s, and "required" alone sends most of them here.
	if (!/(?<![\w$])require(?![\w$])/u.test(code)) return false;
	const sourceFile = parseTypeScript("chunk.js", code);
	let found = false;
	const visit = (node: ts.Node): void => {
		if (found) return;
		if (ts.isIdentifier(node) && node.text === "require") {
			const parent = node.parent;
			if (parent) {
				if ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAccessChain(parent)) && parent.name === node) return;
				if (ts.isPropertyAssignment(parent) && parent.name === node) return;
				if (
					(ts.isMethodDeclaration(parent) ||
						ts.isGetAccessorDeclaration(parent) ||
						ts.isSetAccessorDeclaration(parent) ||
						ts.isPropertyDeclaration(parent)) &&
					parent.name === node
				) {
					return;
				}
				if (ts.isImportSpecifier(parent) && parent.propertyName === node) return;
				if (ts.isExportSpecifier(parent) && parent.name === node && parent.propertyName !== undefined) return;
				if (ts.isLabeledStatement(parent) && parent.label === node) return;
			}
			found = true;
			return;
		}
		node.forEachChild(visit);
	};
	visit(sourceFile);
	return found;
}

function prependRequireBanner(text: string): string {
	if (text.startsWith("#!")) {
		const end = text.indexOf("\n");
		return end === -1
			? `${text}\n${REQUIRE_BANNER}\n`
			: `${text.slice(0, end + 1)}${REQUIRE_BANNER}\n${text.slice(end + 1)}`;
	}
	return `${REQUIRE_BANNER}\n${text}`;
}

const requireBannerPlugin: Plugin = {
	name: "pancode-require-banner",
	setup(build) {
		build.onEnd((result) => {
			if (result.errors.length > 0 || !result.outputFiles) return;
			const metaByPath = new Map<string, string>();
			if (result.metafile) {
				for (const key of Object.keys(result.metafile.outputs)) metaByPath.set(resolve(key), key);
			}
			for (let i = 0; i < result.outputFiles.length; i += 1) {
				const file = result.outputFiles[i];
				if (!file?.path.endsWith(".js") || !chunkReferencesRequire(file.text)) continue;
				const text = prependRequireBanner(file.text);
				const contents = Buffer.from(text);
				result.outputFiles[i] = { path: file.path, text, contents, hash: file.hash };
				const metaKey = metaByPath.get(resolve(file.path));
				if (metaKey !== undefined && result.metafile?.outputs[metaKey]) {
					result.metafile.outputs[metaKey].bytes = contents.byteLength;
				}
			}
		});
	},
};

/** Heads every file under dist/sdk/: the extension API is Apache-2.0, like its source in packages/sdk/ (NOTICE). */
const SDK_LICENSE_HEADER = "// SPDX-License-Identifier: Apache-2.0\n// SPDX-FileCopyrightText: 2026 Panmorphic\n";

/** Puts the Apache-2.0 header on each emitted dist/sdk/ file that does not carry it yet. */
function headSdkFiles(): void {
	for (const entry of readdirSync("dist/sdk", { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		const text = readFileSync(path, "utf8");
		if (!text.startsWith(SDK_LICENSE_HEADER)) writeFileSync(path, SDK_LICENSE_HEADER + text);
	}
}

/**
 * The `pancode/sdk/<subpath>` types: TypeScript's own declarations of packages/sdk/ under dist/sdk/types/, and one file
 * per subpath that re-exports its entry. packages/sdk/ imports itself and Node alone, so a scaffolded extension
 * type-checks against the install without the loose src/ graph or PanCode's bundled devDependencies.
 */
async function emitSdkTypes(): Promise<void> {
	const types = join("dist", "sdk", "types");
	rmSync(types, { recursive: true, force: true });
	const tsc = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
	const flags = ["--declaration", "--emitDeclarationOnly", "--sourceMap", "false", "--outDir", types];
	await promisify(execFile)(process.execPath, [tsc, "-p", "packages/sdk", ...flags]).catch((error) => {
		throw new Error(`packages/sdk types: ${error.stdout || error.message}`);
	});
	for (const name of Object.keys(entries)) {
		if (!name.startsWith("sdk/")) continue;
		const subpath = name.slice("sdk/".length);
		writeFileSync(join("dist", `${name}.d.ts`), `export * from "./types/${subpath}/index.js";\n`);
	}
}

const entries = {
	"cli/index": "src/cli/index.ts",
	// The public `pancode/sdk/<subpath>` modules (package.json exports), built from packages/sdk/ alone.
	"sdk/extension": "packages/sdk/src/extension/index.ts",
	"sdk/pack": "packages/sdk/src/pack/index.ts",
	"sdk/run-result": "packages/sdk/src/run-result/index.ts",
	"sdk/testing": "packages/sdk/src/testing/index.ts",
	"sdk/tool": "packages/sdk/src/tool/index.ts",
	"sdk/mcp-server": "packages/sdk/src/mcp-server/index.ts",
	// `pancode extensions test` sends `pancode/sdk/testing` here: the SDK host with the harness's own loader.
	"extensions/test-harness": "src/domains/extensions/authoring/test-harness.ts",
	"gui/server": "apps/pancode-gui/server/main.ts",
	"gui/reads-worker": "apps/pancode-gui/server/worker/reads-main.ts",
	"gui/ops-worker": "apps/pancode-gui/server/worker/ops-main.ts",
	"worker/entry": "src/worker/entry.ts",
	"session/thread-rows": "src/domains/session/panterm-thread-rows.ts",
	"session/find": "src/domains/session/find-worker.ts",
	"boot/git-hooks-baseline-worker": "src/entry/boot/git-hooks-baseline-worker.ts",
	"codewiki/build-worker": "src/domains/context/codewiki/build-worker.ts",
	"context/handbook-compile-worker": "src/domains/context/handbook-compile-worker.ts",
	"context/sister-compile-worker": "src/domains/context/sister-compile-worker.ts",
	"data/scientific-worker": "packages/scidata/src/worker/index.ts",
	"browser/driver": "src/tools/browser/driver.ts",
	"interactive/worker-view/entry": "src/interactive/worker-view/entry.ts",
	"interactive/file-view": "src/interactive/file-view.ts",
	"dispatch/file-rows": "src/domains/dispatch/panterm-file-rows.ts",
};

const dependencies = Object.keys(
	(JSON.parse(readFileSync("package.json", "utf8")) as { dependencies: Record<string, string> }).dependencies,
);

/** The Node bundles, without the plugins: third-party-notices.mjs resolves the same graph to list what they contain. */
export const bundleOptions = {
	entryPoints: entries,
	define: {
		// The web-tree-sitter runtime (bundled from @vscode/tree-sitter-wasm) is a UMD that probes these two.
		__filename: "import.meta.filename",
		__dirname: "import.meta.dirname",
		__PANCODE_GUI_BUNDLED__: "true",
		__PANCODE_PANTERM_VERSION__: JSON.stringify(readPantermLockVersion()),
		...buildProvenanceDefines(),
	},
	bundle: true,
	format: "esm",
	target: "node24",
	platform: "node",
	mainFields: ["module", "main"],
	outdir: "dist",
	// Code splitting is what makes cli/index.ts's dynamic `await import("./x.js")`
	// per-subcommand loading pay off: each command module (and its transitive
	// heavy externals) lands in its own chunk, loaded only when that subcommand
	// runs. Without splitting, esbuild inlines everything into one chunk and the
	// external imports still execute eagerly, so `pancode --version` would pay the
	// full module-load tax.
	splitting: true,
	metafile: true,
	// Whitespace and syntax minification only. Identifiers are never mangled
	// and keepNames pins every function and class `.name`, so field stack
	// traces still name real symbols (#64, #65). PanCode reads its own installed
	// code from src/, which ships unminified, never from dist/.
	minifyWhitespace: true,
	minifySyntax: true,
	minifyIdentifiers: false,
	keepNames: true,
	// An install brings `dependencies`, so they stay imports, except Pi: pi-tui is bundled with PanCode's patch, and
	// pi-ai-bundle.ts decides pi-ai file by file. Everything else is a devDependency, bundled and tree-shaken into
	// dist/ so no install pulls it. The Claude Agent SDK and the Copilot SDK are installed on first use (#258), so
	// the lazy `await import()` in src/engine/claude/sdk-module.ts and src/engine/copilot/sdk-module.ts stays one.
	external: [
		...dependencies.filter((name) => !name.startsWith("@earendil-works/")),
		"@anthropic-ai/claude-agent-sdk",
		"@microsoft/copilot-sdk",
	],
} satisfies BuildOptions;

/** Writes what the plugins before it made of the build. An entry with a shebang is executable. */
const writePlugin: Plugin = {
	name: "pancode-write",
	setup({ onEnd }) {
		onEnd(async ({ errors, metafile, outputFiles = [] }) => {
			if (errors.length > 0) return;
			for (const { path } of outputFiles) mkdirSync(dirname(path), { recursive: true });
			await Promise.all(
				outputFiles.map(({ path, text, contents }) =>
					writeFile(path, contents, { mode: text.startsWith("#!") ? 0o755 : 0o644 }),
				),
			);
			writeFileSync("dist/metafile-esm.json", JSON.stringify(metafile));
		});
	},
};

/** Builds the GUI client beside the live one and swaps it in, so a request during the build never sees half of it. */
async function buildGuiClient(appRequire: NodeJS.Require): Promise<void> {
	const { build: buildClient } = await import(pathToFileURL(appRequire.resolve("vite")).href);
	const startedAt = performance.now();
	const client = resolve("dist/gui/client");
	const nextClient = `${client}.next`;
	const oldClient = `${client}.old`;
	await buildClient({
		configFile: "apps/pancode-gui/vite.config.ts",
		define: { __PANCODE_BUNDLE_BUILD__: JSON.stringify(buildId) },
		logLevel: buildVerbose() ? "info" : "warn",
		build: { outDir: nextClient, emptyOutDir: true },
	});
	rmSync(oldClient, { recursive: true, force: true });
	if (existsSync(client)) renameSync(client, oldClient);
	renameSync(nextClient, client);
	rmSync(oldClient, { recursive: true, force: true });
	reportBuildStage("GUI client", startedAt, artifactBytes("dist/gui/client"));
}

/** License texts of the GUI server's dependencies, and the provenance of the sanitizer its client carries. */
function vendorGuiNotices(appRequire: NodeJS.Require): void {
	const notices = join("dist", "assets", "gui-notices");
	mkdirSync(notices, { recursive: true });
	for (const name of ["hono", "@hono/node-server"]) {
		let directory = dirname(appRequire.resolve(name));
		while (!existsSync(join(directory, "LICENSE"))) {
			const parent = dirname(directory);
			if (parent === directory) throw new Error(`Missing license for ${name}`);
			directory = parent;
		}
		cpSync(join(directory, "LICENSE"), join(notices, `${name.replace("/", "__")}-LICENSE`));
	}
	const sanitizerEntry = appRequire.resolve("dompurify");
	const sanitizerPackage = JSON.parse(readFileSync(join(dirname(sanitizerEntry), "..", "package.json"), "utf8"));
	writeFileSync(
		join(notices, "dompurify.json"),
		`${JSON.stringify(
			{
				name: sanitizerPackage.name,
				version: sanitizerPackage.version,
				source: `https://registry.npmjs.org/dompurify/-/dompurify-${sanitizerPackage.version}.tgz`,
				sourceSha256: createHash("sha256").update(readFileSync(sanitizerEntry)).digest("hex"),
				license: sanitizerPackage.license,
				notices: "../../gui/client/THIRD_PARTY_LICENSES.md",
			},
			null,
			"\t",
		)}\n`,
	);
}

/** Finishes dist/ around the bundles just written: the SDK types, the GUI client, the vendored assets, the build record. */
const finishPlugin: Plugin = {
	name: "pancode-finish",
	setup({ onEnd }) {
		onEnd(async ({ errors, metafile }) => {
			if (errors.length > 0) return;
			reportBuildStage(
				"Node bundles",
				buildStartedAt,
				artifactBytes("dist", (file) => file.endsWith(".js")),
			);
			const appRequire = createRequire(resolve("apps/pancode-gui/package.json"));
			await Promise.all([emitSdkTypes(), buildGuiClient(appRequire)]);
			const assetsStartedAt = performance.now();
			headSdkFiles();
			vendorGrammars();
			vendorTuiNotices();
			vendorGuiNotices(appRequire);
			reportBuildStage("Runtime assets", assetsStartedAt, artifactBytes("dist/assets"));
			// A rebuild keeps the hashed chunks of the previous build so a running process can still load the ones it
			// has not imported yet, and leaves them out of this list. `build.ts --clean` empties dist/ first.
			const written = new Set(Object.keys(metafile?.outputs ?? {}).map((path) => path.slice("dist/".length)));
			const files = distFiles((name) => /\.(?:js|wasm|html)$/.test(name)).filter(
				(file) => !file.endsWith(".js") || file.startsWith("gui/client/") || written.has(file),
			);
			writeFileSync("dist/build.json", `${JSON.stringify({ id: buildId, files })}\n`);
			retainAndPrune(buildId, files);
		});
	},
};

/** Bundles into dist/ once, or again on every change until the process ends. */
export async function bundle(watch: boolean): Promise<void> {
	const options: BuildOptions = {
		...bundleOptions,
		write: false,
		logLevel: "warning",
		// They run in this order at the end of a build. The merge rewrites the result, so it comes first, and it adds
		// about eight seconds, so a watch rebuild skips it and keeps esbuild's chunks: same code, slower module loading.
		plugins: [
			...(watch ? [] : [chunkMergePlugin()]),
			requireBannerPlugin,
			piAiBundlePlugin(),
			buildIdPlugin,
			codeHashPlugin(/[\\/]telemetry[\\/]fold-code\.ts$/, "foldCode", "src/domains/telemetry/route-history.ts", true),
			codeHashPlugin(/[\\/]session[\\/]listing-code\.ts$/, "listingCode", "src/domains/session/listing-scan.ts", false),
			writePlugin,
			finishPlugin,
		],
	};
	if (watch) await (await context(options)).watch();
	else await build(options);
}
