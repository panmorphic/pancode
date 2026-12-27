// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Plugin } from "esbuild";

/**
 * Bundles the part of pi-ai every session loads, about 100 small files with pi-schema, and leaves the part behind
 * its lazy API modules to node_modules. Those modules import the provider SDKs, which are pi-ai's dependencies and
 * not PanCode's, so only a file inside pi-ai can resolve them.
 *
 * A file is on one side or the other, never on both: whatever an external file imports stays external too, and
 * bundled code reaches it by the package's own exports, so the session resources and the model registry exist once.
 */
const PI_AI = "@earendil-works/pi-ai";
/** pi-ai's own dependencies that only bundled files import. */
const BUNDLED_DEPENDENCIES = /^@earendil-works\/pi-schema(?:\/|$)/u;
/** pi-ai exports no path to these. They keep no state another copy would have to share, so bundled code has its own. */
const COPIED = new Set(["env-api-keys.js", "auth/context.js", "auth/credential-store.js", "models-store.js"]);
/**
 * Finds the sign-in flows beside its own file. pi-ai/lazy-oauth names them in literal imports for bundles, and
 * importing it from here registers them in every process that could start a flow.
 */
const OAUTH_LOADER = "auth/oauth/load.js";
const OAUTH_FLOWS = '\nimport { registerLazyOAuthFlows } from "../../lazy-oauth.js";\nregisterLazyOAuthFlows();\n';

export function piAiBundlePlugin(): Plugin {
	return {
		name: "pancode-pi-ai-bundle",
		async setup(build) {
			const root = realpathSync(join("node_modules", PI_AI));
			const dist = join(root, "dist");
			const exported = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).exports as Record<
				string,
				{ import?: string }
			>;
			const fileOf = (path: string): string => relative(dist, path).replaceAll("\\", "/");
			/** The specifier pi-ai's exports give a file, or undefined for a private one. */
			const specifierOf = (file: string): string | undefined => {
				for (const [subpath, { import: target }] of Object.entries(exported)) {
					const [head = "", tail] = target?.slice("./dist/".length).split("*") ?? [];
					if (tail === undefined ? file !== head : !file.startsWith(head) || !file.endsWith(tail)) continue;
					const star = tail === undefined ? "" : file.slice(head.length, file.length - tail.length);
					return PI_AI + subpath.slice(1).replace("*", star);
				}
				return undefined;
			};

			const files = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".js"));
			const probe = await build.esbuild.build({
				entryPoints: files.map((file) => join(dist, file)),
				absWorkingDir: root,
				bundle: true,
				write: false,
				metafile: true,
				format: "esm",
				platform: "node",
				outdir: "probe",
				packages: "external",
				logLevel: "silent",
			});
			const imports = new Map(
				Object.entries(probe.metafile.inputs).map(([path, input]) => [fileOf(join(root, path)), input.imports]),
			);
			const external = new Set(
				files.filter((file) => {
					if (file === OAUTH_LOADER || COPIED.has(file)) return false;
					// A file that asks for its own URL loads something beside it by path.
					if (/\bimport\.meta\b/u.test(readFileSync(join(dist, file), "utf8"))) return true;
					return imports
						.get(file)
						?.some((edge) => edge.external && !edge.path.startsWith("node:") && !BUNDLED_DEPENDENCIES.test(edge.path));
				}),
			);
			for (const file of external) {
				for (const edge of imports.get(file) ?? []) if (!edge.external) external.add(fileOf(join(root, edge.path)));
			}

			build.onResolve({ filter: /^(?:\.|@earendil-works\/pi-ai(?:\/|$))/ }, async (args) => {
				if (args.pluginData === PI_AI) return undefined;
				if (args.path.startsWith(".") && !args.importer.startsWith(dist)) return undefined;
				const found = await build.resolve(args.path, {
					importer: args.importer,
					kind: args.kind,
					resolveDir: args.resolveDir,
					with: args.with,
					pluginData: PI_AI,
				});
				// esbuild hands a file's pluginData on to its imports, which must come through here as well.
				const resolved = { ...found, pluginData: undefined };
				const file = fileOf(resolved.path);
				if (resolved.errors.length > 0 || !external.has(file)) return resolved;
				const path = specifierOf(file);
				if (path !== undefined) return { path, external: true, sideEffects: resolved.sideEffects };
				if (COPIED.has(file)) return resolved;
				throw new Error(`pi-ai-bundle: ${args.importer} is bundled and needs ${file}, which pi-ai does not export`);
			});
			build.onLoad({ filter: /[\\/]pi-ai[\\/]dist[\\/].*\.js$/ }, ({ path }) => {
				const file = fileOf(path);
				if (external.has(file) && !COPIED.has(file)) throw new Error(`pi-ai-bundle: ${file} would exist twice`);
				return undefined;
			});
			build.onLoad({ filter: /[\\/]pi-ai[\\/]dist[\\/]auth[\\/]oauth[\\/]load\.js$/ }, ({ path }) => ({
				contents: readFileSync(path, "utf8") + OAUTH_FLOWS,
				resolveDir: dirname(path),
			}));
		},
	};
}
