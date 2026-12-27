// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { PancodeSettings, updateSettings } from "../core/config.js";
import { semanticEmbedTarget } from "../core/config.js";
import type { SemanticModality } from "../core/defaults.js";
import { EXIT_CODES } from "../core/exit-codes.js";
import { detachRouteLayers } from "../core/route-layers.js";
import { formatRouteTarget } from "../core/routes.js";
import { SEMANTIC_MODALITIES } from "../core/settings-schema.js";
import { SEMANTIC_SOURCE_KINDS, type SemanticSourceKind } from "../domains/semantic/types.js";
import { readCommand } from "./lib/flags.js";
import { helpRequested, leafSpec } from "./lib/help.js";
import { writeCliFailure } from "./lib/json-out.js";
import { leaves as semanticLeaves } from "./specs/semantic.js";

const SEMANTIC_HELP = `pancode ${leafSpec(semanticLeaves, "semantic configure").usage}
pancode ${leafSpec(semanticLeaves, "semantic inbox add").usage}
pancode ${leafSpec(semanticLeaves, "semantic inbox list").usage}
pancode ${leafSpec(semanticLeaves, "semantic inbox remove").usage}
pancode ${leafSpec(semanticLeaves, "semantic inbox preview").usage}
pancode ${leafSpec(semanticLeaves, "semantic refresh").usage}
pancode ${leafSpec(semanticLeaves, "semantic reembed").usage}
pancode ${leafSpec(semanticLeaves, "semantic search").usage}
pancode ${leafSpec(semanticLeaves, "semantic status").usage}
pancode ${leafSpec(semanticLeaves, "semantic qualify").usage}

Opt-in semantic indexing beta. Configure pins an explicit connection, model and asset
identity. Prefer sha256:<hash> for the GGUF/checkpoint and multimodal projector.
Inbox add previews bounded workload and registers a root; refresh explicitly
extracts and indexes registered sources. No command enables scans on startup.
Reembed is an explicit offline job; changing profiles never migrates live data.
Search returns attributed candidates; inspect original sources before making claims.

Search filters:
  --kind <kind>       code, wiki, memory, evidence, inbox or recording; repeatable
  --project <id>      authorized project identity
  --run <id>          parent run identity
  --since <ISO date>  earliest source date (inclusive)
  --until <ISO date>  latest source date (inclusive)
  --media-type <MIME> media type

All commands accept --json for compact JSON output and --help, -h for this help.
Search defaults to five results. Inbox scope defaults to project.
Ctrl-C cancels active work; interrupted indexing retains its last complete generation.
`;

type SemanticCliRequest =
	| {
			command: "configure";
			connection: string;
			model: string;
			assetIdentity: string;
			projectorIdentity?: string;
			profile?: string;
			modalities?: SemanticModality[];
			qualify: boolean;
			background?: boolean;
	  }
	| { command: "inbox-add"; root: string; id: string; scope: "project" | "user" }
	| { command: "inbox-list" }
	| { command: "inbox-remove"; id: string }
	| { command: "inbox-preview"; root: string }
	| { command: "refresh"; rebuild: boolean }
	| { command: "reembed"; profile: string; from?: string }
	| {
			command: "search";
			query: string;
			limit: number;
			kinds?: string[];
			project?: string;
			run?: string;
			since?: string;
			until?: string;
			mediaType?: string;
	  }
	| { command: "status" }
	| { command: "qualify" };

interface SemanticCliContext {
	cwd: string;
	settings: PancodeSettings;
	updateSettings: typeof updateSettings;
	signal: AbortSignal;
}
type SemanticCliExecutor = (request: SemanticCliRequest, context: SemanticCliContext) => Promise<unknown>;
/** One end of the search range as the index compares it: canonical UTC, a date-only `until` with its whole day. */
function dateBound(date: string, end: "since" | "until"): string | null {
	const day = date.slice(0, 10);
	if (
		!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(date) ||
		!Number.isFinite(Date.parse(date)) ||
		new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day
	)
		return null;
	return end === "until" && !date.includes("T") ? `${date}T23:59:59.999Z` : new Date(date).toISOString();
}

function parseSemanticArgs(argv: readonly string[]): { request: SemanticCliRequest; json: boolean } | number {
	const [verb = "status", ...rest] = argv[0]?.startsWith("-") ? ["status", ...argv] : argv;
	const cwd = process.cwd();
	const read = <const P extends string>(path: P, args = rest) =>
		readCommand(leafSpec(semanticLeaves, path), args, SEMANTIC_HELP);
	switch (verb) {
		case "configure": {
			const command = read("semantic configure");
			if (typeof command === "number") return command;
			const { flags } = command;
			const { connection, model, profile, qualify = false, background, modality } = flags;
			const projectorIdentity = flags["projector-identity"];
			return {
				json: flags.json === true,
				request: {
					command: verb,
					connection,
					model,
					assetIdentity: flags["asset-identity"],
					qualify,
					...(background ? { background } : {}),
					...(modality !== undefined ? { modalities: modality } : {}),
					...(projectorIdentity !== undefined ? { projectorIdentity } : {}),
					...(profile !== undefined ? { profile } : {}),
				},
			};
		}
		case "inbox": {
			const [action = "list", ...args] = rest[0]?.startsWith("-") ? ["list", ...rest] : rest;
			if (action === "add") {
				const command = read("semantic inbox add", args);
				if (typeof command === "number") return command;
				const { id, scope = "project", json = false } = command.flags;
				return { json, request: { command: "inbox-add", root: resolve(cwd, command.positional[0]), id, scope } };
			}
			if (action === "remove" || action === "preview") {
				const command = read(`semantic inbox ${action}`, args);
				if (typeof command === "number") return command;
				const [target] = command.positional;
				return {
					json: command.flags.json === true,
					request:
						action === "remove"
							? { command: "inbox-remove", id: target }
							: { command: "inbox-preview", root: resolve(cwd, target) },
				};
			}
			if (action !== "list") return unknownCommand(["semantic", "inbox"], action, args);
			const command = read("semantic inbox list", args);
			return typeof command === "number"
				? command
				: { json: command.flags.json === true, request: { command: "inbox-list" } };
		}
		case "refresh": {
			const command = read("semantic refresh");
			if (typeof command === "number") return command;
			const { rebuild = false, json = false } = command.flags;
			return { json, request: { command: verb, rebuild } };
		}
		case "reembed": {
			const command = read("semantic reembed");
			if (typeof command === "number") return command;
			const { profile, from, json = false } = command.flags;
			return { json, request: { command: verb, profile, ...(from !== undefined ? { from } : {}) } };
		}
		case "search": {
			const command = read("semantic search");
			if (typeof command === "number") return command;
			const { limit = 5, kind, project, run, json = false } = command.flags;
			const mediaType = command.flags["media-type"];
			const dates: { since?: string; until?: string } = {};
			for (const end of ["since", "until"] as const) {
				const given = command.flags[end];
				if (given === undefined) continue;
				const bound = dateBound(given, end);
				if (bound === null) return command.usageError(`--${end} requires a valid ISO date`);
				dates[end] = bound;
			}
			if (dates.since && dates.until && Date.parse(dates.since) > Date.parse(dates.until))
				return command.usageError("--since must not be after --until");
			return {
				json,
				request: {
					command: verb,
					query: command.positional[0],
					limit,
					...dates,
					...(kind !== undefined ? { kinds: kind } : {}),
					...(project !== undefined ? { project } : {}),
					...(run !== undefined ? { run } : {}),
					...(mediaType !== undefined ? { mediaType } : {}),
				},
			};
		}
		case "status":
		case "qualify": {
			const command = read(`semantic ${verb}`);
			return typeof command === "number" ? command : { json: command.flags.json === true, request: { command: verb } };
		}
		default:
			return unknownCommand(["semantic"], verb, rest);
	}
}

function unknownCommand(path: readonly string[], verb: string, args: readonly string[]): number {
	const message = `unknown ${path.join(" ")} command: ${verb}`;
	writeCliFailure({ path, slug: "unknown_command", message, json: args.includes("--json") });
	return EXIT_CODES.notStarted;
}

async function defaultContext(): Promise<Omit<SemanticCliContext, "signal">> {
	const [{ readStrictLayeredSettings }, { updateSettings }] = await Promise.all([
		import("../core/settings-layers.js"),
		import("../core/config.js"),
	]);
	const cwd = process.cwd();
	return { cwd, settings: readStrictLayeredSettings(cwd).settings, updateSettings };
}

type SemanticConfiguration = PancodeSettings["context"]["semantic"];
type AppOptions = { projectRoot: string; settings: PancodeSettings };
interface SemanticCliBridge {
	openSemanticApp(options: AppOptions): Promise<{ profile: { id: string }; profileIdentity: string }>;
	previewSemanticInbox(options: AppOptions, id: string): Promise<unknown>;
	refreshSemantic(options: AppOptions, signal?: AbortSignal): Promise<unknown>;
	reembedSemantic(options: AppOptions, signal?: AbortSignal): Promise<unknown>;
	reembedSemanticFrom?(options: AppOptions, oldProfileIdentity: string, signal?: AbortSignal): Promise<unknown>;
	searchSemantic(
		options: AppOptions,
		query: string,
		filters: {
			limit: number;
			kinds?: readonly SemanticSourceKind[];
			runId?: string;
			after?: string;
			before?: string;
			mediaType?: string;
		},
		signal?: AbortSignal,
	): Promise<unknown>;
	statusSemantic(options: AppOptions): Promise<unknown>;
	qualifySemantic(options: AppOptions): Promise<{ canaryFingerprint: string | null }>;
}

async function executeSemanticRequest(
	request: SemanticCliRequest,
	context: SemanticCliContext,
	bridge: SemanticCliBridge,
): Promise<unknown> {
	const projectRoot = realpathSync(context.cwd);
	const options = { projectRoot, settings: context.settings };
	const config = context.settings.context.semantic;
	context.signal.throwIfAborted();
	if (request.command === "configure") {
		const connection = context.settings.connections.find((entry) => entry.id === request.connection);
		if (!connection || !["llamacpp-embed", "litellm"].includes(connection.runtime))
			throw new Error("--connection must name a configured llama.cpp embedding or LiteLLM connection");
		if (request.profile && request.profile !== "embeddinggemma-2-q8-768")
			throw new Error("Only profile embeddinggemma-2-q8-768 is supported by this bridge");
		const modalities = [...new Set<SemanticModality>(request.modalities ?? ["text"])];
		if (!modalities.includes("text") || modalities.some((value) => !SEMANTIC_MODALITIES.includes(value)))
			throw new Error("--modality requires text and only qualified text/image/audio/mixed values");
		const currentEmbed = semanticEmbedTarget(context.settings);
		const embedTarget = formatRouteTarget({
			connection: request.connection,
			model: request.model,
			thinkingLevel: null,
		});
		const next: SemanticConfiguration = {
			enabled: true,
			assetIdentity: request.assetIdentity,
			projectorIdentity: request.projectorIdentity ?? null,
			// The canary is part of the profile identity: an unchanged recipe keeps its namespace and
			// qualification, while --qualify measures afresh.
			canaryFingerprint:
				!request.qualify &&
				currentEmbed?.connection === request.connection &&
				currentEmbed?.model === request.model &&
				config.assetIdentity === request.assetIdentity &&
				config.projectorIdentity === (request.projectorIdentity ?? null)
					? config.canaryFingerprint
					: null,
			modalities,
			background: request.background === true,
			inboxes: config.inboxes,
		};
		const proposed = structuredClone(context.settings);
		proposed.context.semantic = next;
		proposed.routes.embed = embedTarget;
		detachRouteLayers(proposed);
		if (request.qualify) {
			const qualified = await bridge.qualifySemantic({ projectRoot, settings: proposed });
			context.signal.throwIfAborted();
			next.canaryFingerprint = qualified.canaryFingerprint;
		}
		const saved = context.updateSettings((draft) => {
			draft.context.semantic = { ...next, inboxes: draft.context.semantic.inboxes };
			draft.routes.embed = embedTarget;
			detachRouteLayers(draft);
		});
		return { configuration: saved.context.semantic, route: embedTarget, qualified: request.qualify };
	}
	if (request.command === "status" && !config.enabled)
		return { enabled: false, configured: false, inboxes: config.inboxes };
	if (!config.enabled) throw new Error("Semantic indexing is disabled. Run pancode semantic configure first.");
	if (request.command === "inbox-list")
		return { inboxes: config.inboxes.filter((inbox) => inbox.scope === "global" || inbox.project === projectRoot) };
	if (request.command === "inbox-remove") {
		if (
			!config.inboxes.some(
				(inbox) => inbox.id === request.id && (inbox.scope === "global" || inbox.project === projectRoot),
			)
		)
			throw new Error("Inbox is not registered for this project");
		context.updateSettings((draft) => {
			const current = draft.context.semantic;
			const kept = current.inboxes.filter(
				(inbox) => !(inbox.id === request.id && (inbox.scope === "global" || inbox.project === projectRoot)),
			);
			// The check above reads the layered view, but only the user file is editable here.
			if (kept.length === current.inboxes.length)
				throw new Error(
					`Inbox ${request.id} is not in the user settings file; remove it from the project settings layer that defines it`,
				);
			current.inboxes = kept;
		});
		return { removed: request.id, refreshRequired: true };
	}
	if (request.command === "inbox-preview" || request.command === "inbox-add") {
		const root = realpathSync(request.root);
		if (!statSync(root).isDirectory()) throw new Error("Inbox root must be a directory");
		const id = request.command === "inbox-add" ? request.id : "pancode-cli-preview";
		if (request.command === "inbox-add" && config.inboxes.some((inbox) => inbox.id === id))
			throw new Error("Inbox id is already registered; remove it explicitly before replacing it");
		const registration: SemanticConfiguration["inboxes"][number] = {
			id,
			root,
			scope: request.command === "inbox-add" && request.scope === "user" ? "global" : "project",
			project: request.command === "inbox-add" && request.scope === "user" ? null : projectRoot,
		};
		const proposed = structuredClone(context.settings);
		proposed.context.semantic = { ...config, inboxes: [registration] };
		const preview = await bridge.previewSemanticInbox({ projectRoot, settings: proposed }, id);
		context.signal.throwIfAborted();
		if (request.command === "inbox-preview") return { preview };
		context.updateSettings((draft) => {
			const current = draft.context.semantic;
			if (current.inboxes.some((inbox) => inbox.id === id)) throw new Error("Inbox id was registered concurrently");
			current.inboxes.push(registration);
		});
		return { registration, preview, indexed: false };
	}
	if (request.command === "qualify") {
		const currentEmbed = semanticEmbedTarget(context.settings);
		const pinnedRecipe = JSON.stringify([
			currentEmbed?.connection ?? null,
			currentEmbed?.model ?? null,
			config.assetIdentity,
			config.projectorIdentity,
		]);
		const qualified = await bridge.qualifySemantic(options);
		context.signal.throwIfAborted();
		const saved = context.updateSettings((draft) => {
			const current = draft.context.semantic;
			const nextEmbed = semanticEmbedTarget(draft);
			if (
				JSON.stringify([
					nextEmbed?.connection ?? null,
					nextEmbed?.model ?? null,
					current.assetIdentity,
					current.projectorIdentity,
				]) !== pinnedRecipe
			)
				throw new Error("Semantic configuration changed during qualification; qualify the new recipe explicitly");
			current.canaryFingerprint = qualified.canaryFingerprint;
		});
		return { qualified: true, canaryFingerprint: saved.context.semantic.canaryFingerprint };
	}
	if (request.command === "refresh") {
		const refreshed = await bridge.refreshSemantic(options, context.signal);
		return request.rebuild && !semanticOperationIncomplete(refreshed)
			? { refresh: refreshed, reembed: await bridge.reembedSemantic(options, context.signal) }
			: refreshed;
	}
	if (request.command === "reembed") {
		const app = await bridge.openSemanticApp(options);
		if (request.profile !== app.profile.id && request.profile !== app.profileIdentity)
			throw new Error(
				"--profile must match the explicitly configured profile id or exact identity; configure a new recipe before offline reembedding",
			);
		if (request.from) {
			if (!/^[a-f0-9]{64}$/.test(request.from)) throw new Error("--from requires the old SHA-256 profile identity");
			if (!bridge.reembedSemanticFrom) throw new Error("Offline profile transfer is unavailable in this build");
			return bridge.reembedSemanticFrom(options, request.from, context.signal);
		}
		return bridge.reembedSemantic(options, context.signal);
	}
	if (request.command === "search") {
		if (request.project && request.project !== projectRoot)
			throw new Error("--project must match the current canonical project identity");
		const kinds = request.kinds as SemanticSourceKind[] | undefined;
		if (kinds?.some((kind) => !SEMANTIC_SOURCE_KINDS.includes(kind)))
			throw new Error("Unknown --kind; expected code, wiki, memory, evidence, inbox or recording");
		return bridge.searchSemantic(
			options,
			request.query,
			{
				limit: request.limit,
				...(kinds ? { kinds } : {}),
				...(request.run ? { runId: request.run } : {}),
				...(request.since ? { after: request.since } : {}),
				...(request.until ? { before: request.until } : {}),
				...(request.mediaType ? { mediaType: request.mediaType } : {}),
			},
			context.signal,
		);
	}
	return bridge.statusSemantic(options);
}

async function defaultExecutor(): Promise<SemanticCliExecutor> {
	// The composition bridge is loaded only for an explicit operation, keeping startup and help scan-free.
	const bridge = await import("../domains/semantic/index.js");
	return (request, context) => executeSemanticRequest(request, context, bridge);
}

function semanticOperationIncomplete(result: unknown): boolean {
	if (result === null || typeof result !== "object") return false;
	const value = result as Record<string, unknown>;
	return (
		value.complete === false || ["result", "refresh", "reembed"].some((key) => semanticOperationIncomplete(value[key]))
	);
}

export async function runSemanticCommand(argv: readonly string[]): Promise<number> {
	if (helpRequested(argv)) {
		process.stdout.write(SEMANTIC_HELP);
		return EXIT_CODES.success;
	}
	const parsed = parseSemanticArgs(argv);
	if (typeof parsed === "number") return parsed;
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	try {
		const context = await defaultContext();
		const execute = await defaultExecutor();
		controller.signal.throwIfAborted();
		// A resolved execute already committed its effect, such as a saved configure, so only a
		// rejection reports cancellation.
		const result = await execute(parsed.request, { ...context, signal: controller.signal });
		process.stdout.write(`${JSON.stringify(result ?? null, null, parsed.json ? undefined : 2)}\n`);
		if (semanticOperationIncomplete(result)) {
			process.stderr.write(
				"error: Semantic indexing incomplete; inspect failed, pending and unsupported source states in the result.\n",
			);
			return 1;
		}
		return 0;
	} catch (error) {
		process.stderr.write(
			`error: ${controller.signal.aborted ? "Semantic operation canceled" : error instanceof Error ? error.message : String(error)}\n`,
		);
		return controller.signal.aborted ? 130 : 1;
	} finally {
		process.removeListener("SIGINT", cancel);
		process.removeListener("SIGTERM", cancel);
	}
}
