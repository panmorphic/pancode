// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The hub lifecycle: one reviewed plan per operation, applied per package above
 * the atomic package writers. Planning stages sources and writes nothing; apply
 * rechecks reviewed facts inside each writer's lock, keeps every committed write
 * when a later step fails, releases every staged source, and reports disk/state
 * verification, actual component admission and host refresh as separate facts.
 */
import { randomBytes } from "node:crypto";
import { accessSync, existsSync, constants as fsConstants } from "node:fs";
import path from "node:path";
import { startedUnderPancodeAgent } from "../../core/agent-environment.js";
import type { EgressPresetName } from "../../core/sandbox/types.js";
import {
	buildStepCardLines,
	type HubApprovalLine,
	type HubCardLine,
	type HubCardNetworkInput,
	type HubCardServerInput,
	hubAllowCommand,
	requestedHubLines,
} from "../../core/views/hub-card.js";
import {
	approveOperatorProjectInstall,
	captureProjectInstallBaseline,
	type ProjectInstallBaseline,
} from "../../core/workspace-trust.js";
import {
	ENVELOPE_SEAT_BELT,
	type ExtensionBinaryFailure,
	type ExtensionCapabilityEnvelope,
	envelopeLines,
	reviewExtensionEnvelope,
	syncExtensionBinaries,
} from "../extensions/index.js";
import type { HubImportApplyResult, HubImportPlan } from "../interop/import.js";
import {
	inspectPluginMcpTrust,
	loadPluginMcpFile,
	type McpServerDeclaration,
	mcpCredentialRoutes,
	trustPluginMcpServers,
} from "../mcp/index.js";
import {
	bundledPluginCatalog,
	disablePlugin,
	enablePlugin,
	extensionProgramDigest,
	type HubCatalogEntry,
	type HubComponentKind,
	type HubEntryKind,
	type HubRequirementRef,
	type HubTier,
	packageNamespace as hubNamespace,
	type InstalledPlugin,
	installStateKey,
	isHubComponentKind,
	isHubKind,
	listInstalledPackages,
	listInstalledPlugins,
	loadManifestFromRoot,
	newlyBrokenDependents,
	observePluginCopy as observeHubCopy,
	type PluginDependentBreak,
	type PluginDiagnostic,
	type PluginExpectedCopy,
	type PluginMutationResult,
	type PluginScope,
	PluginWriterRefusal,
	packageBaseDir,
	pluginContentDigest,
	pluginServerFilesDigest,
	readPluginInstallRecord,
	readPluginManifest,
	recordPackageLineApprovals,
	removePlugin,
	withPluginScopeLock,
} from "../plugins/index.js";
import {
	classifyHubRequirements,
	commitHubInstallPlan,
	discoverHub,
	formatInactiveRequirementRefusal,
	type HubInstallPlan,
	hubEntryPublisher,
	hubEntryRef,
	planHubInstall,
	planHubUpdate,
	releaseHubPlan,
	resolveHubEntry,
	resolveInstalledHubEntry,
} from "./hub.js";
import {
	applyHubEgress,
	capturePreRemovalEgressAdded,
	formatEgressPresetList,
	grantPluginEgressPresets,
	type HubEgressOutcome,
	type HubEgressPlan,
	type HubEgressPresetEntry,
	planHubEgress,
	readUserMainEgressPresets,
	reviewStepEgressPresets,
} from "./hub-egress.js";
import { type HubCopyState, hubCopyState, installedCopiesNamed, readHubInventory } from "./hub-inventory.js";
import { type HubPair, readHubPairs } from "./hub-pairing.js";
import { validateHubEntry } from "./hub-validation.js";

export const HUB_OPERATIONS = ["install", "update", "enable", "disable", "remove"] as const;
export type HubOperation = (typeof HUB_OPERATIONS)[number];

export interface HubItemIdentity {
	ref: HubRequirementRef;
	kind: HubEntryKind;
	name: string;
	scope: PluginScope;
}

export interface HubActionRequest {
	operation: HubOperation;
	/** "kind:name", a bare name when unambiguous, or (install) a local path / GitHub tree. */
	ref: string;
	scope?: PluginScope;
	/** Existing replace-with-recovery semantics only; never a dependency bypass. */
	force?: boolean;
	catalog?: string;
	/** Refuse local-path shadowing and installed-only fallbacks; resolve from the hub indexes only. */
	catalogOnly?: boolean;
	cwd?: string;
}

export type HubExpectedCopy = PluginExpectedCopy;

export interface HubPlanStep {
	operation: HubOperation;
	identity: HubItemIdentity;
	destination: string;
	/** The installed version and the one this step writes, where either is known. */
	versions?: { from?: string; to?: string };
	source?: {
		sourceUrl: string;
		sha256: string;
		staged: boolean;
		/** Who answers for the package, and the tier and licence its index row states. */
		publisher?: string;
		tier?: HubTier;
		license?: string;
		/** The exact commit a remote source was fetched at. */
		commit?: string;
	};
	content?: {
		valid: boolean;
		resources: Array<{ kind: HubComponentKind; name: string; valid: boolean }>;
		diagnostics: string[];
	};
	expected: HubExpectedCopy[];
	dependencies: {
		requires: HubRequirementRef[];
		missing: HubRequirementRef[];
		inactive: HubRequirementRef[];
	};
	dependents: { newlyBroken: PluginDependentBreak[]; preexisting: PluginDependentBreak[] };
	/** Install only: the plugins of this plan whose `requires` brought this step in. */
	requiredBy?: HubRequirementRef[];
	effectiveAfter?: { scope: PluginScope; loadable: boolean; state: HubCopyState };
	fallbackNote: string;
	recovery: string;
	refusal?: string;
}

/**
 * What a reviewed step adds beyond the copy it changes. Held beside the steps
 * rather than inside them so existing consumers of a step keep their shape.
 */
export interface HubStepReview {
	ref: HubRequirementRef;
	scope: PluginScope;
	/** Extension install or update only: what the staged copy may do, read from its manifest alone. */
	envelope?: ExtensionCapabilityEnvelope;
	envelopeDigest?: string;
	/** Update only: what reaches further than the installed copy; empty means no more than it. */
	growth?: string[];
	/** The other half of a plugin and extension pair, so the review can say what installing one leaves out. */
	pairs: HubPair[];
	/** Built-in egress presets this plugin declares, with the exact origins each grants. */
	egressPresets?: HubEgressPresetEntry[];
	/** Unified card lines for this step (text, program, servers, network, model, credentials). */
	card: HubCardLine[];
	/** Update only: server ids whose declaration and files did not change and stay trusted. */
	carryOverServers?: string[];
	/** Update only: approval lines whose content did not change and carry over automatically. */
	carryOverLines?: HubApprovalLine[];
}

export interface HubActionPlan {
	version: 1;
	id: string;
	createdAt: string;
	cwd: string;
	request: HubActionRequest;
	steps: HubPlanStep[];
	/** One entry per step that has an envelope, egress presets or a pair to report; absent on a plan built before this field. */
	reviews?: HubStepReview[];
	/** Planned user-settings egress preset change for this plan; absent when no step declares or owns egress presets. */
	egress?: HubEgressPlan;
	applicable: boolean;
	diagnostics: string[];
}

export type HubStepStatus = "committed" | "failed" | "unattempted";

export interface HubStepVerification {
	/** Whether the admission read ran before or after the host refreshed its snapshot. */
	evidence: "pre-refresh" | "post-refresh";
	tree: "present" | "absent" | "changed";
	record: "recorded" | "absent" | "unreadable";
	copy?: HubCopyState;
	resources: Array<{ kind: HubComponentKind; name: string; available: boolean; reason?: string }>;
	effective: { scope: PluginScope; loadable: boolean } | null;
}

export interface HubStepOutcome {
	status: HubStepStatus;
	operation: HubOperation;
	identity: HubItemIdentity;
	/** The folder the committed step wrote or removed, so the outcome can say where. */
	destination?: string;
	/** The step came from an import of another agent's files, not from a catalog install. */
	imported?: true;
	verification?: HubStepVerification;
	recovery?: { packageBackup?: string; stateBackup?: string };
	diagnostics: string[];
	error?: {
		code: "stale_plan" | "locked" | "refused" | "writer" | "verification";
		message: string;
		changed?: PluginWriterRefusal["changed"];
		next: string;
	};
}

/**
 * What happened to the running extensions after a change that reached them.
 * Extension runtimes and their hooks restart through a reload that waits for an
 * idle session, so a refresh can only say that it began or that it is queued.
 */
export type HubExtensionRefresh = "reloading" | "queued" | "unavailable";

export type HubRefreshResult =
	| { status: "refreshed"; generation: number; changed: boolean; extensions?: HubExtensionRefresh }
	| { status: "failed"; error: string }
	| { status: "not-applicable"; reason: string };

/** What the committed steps touched, so a host reloads only what the change reaches. */
export interface HubRefreshTouch {
	extensions: boolean;
}

/** Provided by the active host. Must never re-run a lifecycle write. */
export type HubRefreshHost = (cwd: string, touched?: HubRefreshTouch) => HubRefreshResult;

/** Whether a committed step changed an installed extension. */
export function hubRefreshTouch(outcomes: ReadonlyArray<HubStepOutcome>): HubRefreshTouch {
	return {
		extensions: outcomes.some((item) => item.status === "committed" && item.identity.kind === "extension"),
	};
}

export interface HubOffEntry {
	ref: HubRequirementRef;
	scope: PluginScope;
	lines: HubApprovalLine[];
}

export interface HubApplyResult {
	planId: string;
	dryRun: boolean;
	outcomes: HubStepOutcome[];
	committed: number;
	failed: number;
	unattempted: number;
	refresh: HubRefreshResult;
	/** Result of the user-settings egress preset change, when the plan carried one. */
	egress?: HubEgressOutcome;
	/** Capability lines that stayed off on committed copies; turn on with `pancode hub allow`. */
	off?: HubOffEntry[];
	/** Diagnostic notes from applying MCP server trust or worker-network grants. */
	notes?: string[];
}

// ---------------------------------------------------------------------------
// Staging registry: plans stay JSON-safe; staged sources are tracked by plan id.
// ---------------------------------------------------------------------------

const staged = new Map<string, Map<string, HubInstallPlan>>();

function stepKey(identity: HubItemIdentity): string {
	return `${identity.scope}:${identity.ref}`;
}

function retain(planId: string, identity: HubItemIdentity, plan: HubInstallPlan): void {
	const byStep = staged.get(planId) ?? new Map<string, HubInstallPlan>();
	byStep.set(stepKey(identity), plan);
	staged.set(planId, byStep);
}

/** Cancel: release every staged source and write nothing. Idempotent. */
export function releaseHubAction(plan: Pick<HubActionPlan, "id">): void {
	const byStep = staged.get(plan.id);
	staged.delete(plan.id);
	for (const item of byStep?.values() ?? []) releaseHubPlan(item);
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

function peerOf(scope: PluginScope): PluginScope {
	return scope === "user" ? "project" : "user";
}

function identityOf(kind: HubEntryKind, name: string, scope: PluginScope): HubItemIdentity {
	return { ref: `${kind}:${name}`, kind, name, scope };
}

function copyOf(entries: ReadonlyArray<InstalledPlugin>, identity: HubItemIdentity): InstalledPlugin | undefined {
	return entries.find(
		(item) => item.id === identity.name && (item.kind ?? "plugin") === identity.kind && item.scope === identity.scope,
	);
}

/**
 * Whether a copy competes for the identity's name. A plugin and the extension
 * that serves it share a name and never compete, so
 * the peer, winner and survivor of a step are always read within one namespace.
 */
function competes(item: Pick<InstalledPlugin, "id" | "kind">, identity: HubItemIdentity): boolean {
	return item.id === identity.name && hubNamespace(item.kind) === hubNamespace(identity.kind);
}

function observe(
	cwd: string,
	scope: PluginScope,
	id: string,
	diagnostics: string[],
	kind: HubEntryKind,
): HubExpectedCopy | undefined {
	try {
		return observeHubCopy(scope, id, cwd, kind);
	} catch (error) {
		diagnostics.push(`state for ${scope}:${id} unreadable: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

/**
 * Facts to recheck for one step: the mutated copy, its peer-scope copy when the
 * peer plugin directory exists, and every dependent consulted. Copies written by
 * earlier steps of the same batch are excluded so a plan cannot stale itself.
 */
function expectedFor(
	cwd: string,
	identity: HubItemIdentity,
	consulted: ReadonlyArray<{ scope: PluginScope; id: string }>,
	earlier: ReadonlyArray<HubItemIdentity>,
	diagnostics: string[],
): HubExpectedCopy[] {
	const wanted = new Map<string, { scope: PluginScope; id: string }>();
	wanted.set(`${identity.scope}:${identity.name}`, { scope: identity.scope, id: identity.name });
	if (existsSync(packageBaseDir(identity.kind, peerOf(identity.scope), cwd)))
		wanted.set(`${peerOf(identity.scope)}:${identity.name}`, { scope: peerOf(identity.scope), id: identity.name });
	for (const item of consulted) wanted.set(`${item.scope}:${item.id}`, item);
	for (const item of earlier) wanted.delete(`${item.scope}:${item.name}`);
	const out: HubExpectedCopy[] = [];
	for (const item of wanted.values()) {
		const fact = observe(cwd, item.scope, item.id, diagnostics, identity.kind);
		if (fact) out.push(fact);
	}
	return out;
}

function stateAfterInstall(entries: ReadonlyArray<InstalledPlugin>, identity: HubItemIdentity) {
	const existing = copyOf(entries, identity);
	const peer = entries.find(
		(item) => competes(item, identity) && item.scope === peerOf(identity.scope) && item.valid && item.compatible,
	);
	if (identity.scope === "user" && peer) {
		return {
			effectiveAfter: { scope: "project" as const, loadable: peer.loadable, state: hubCopyState(peer) },
			fallbackNote: `the project copy stays effective; the new user copy is shadowed until the project copy is removed`,
		};
	}
	if (existing && !existing.enabled) {
		return {
			effectiveAfter: { scope: identity.scope, loadable: false, state: "disabled" as const },
			fallbackNote:
				peer && identity.scope === "project"
					? "this copy stays disabled and continues to shadow the existing user copy"
					: "this copy stays disabled",
		};
	}
	return {
		effectiveAfter: { scope: identity.scope, loadable: true, state: "loadable" as const },
		fallbackNote:
			peer && identity.scope === "project"
				? "the new project copy shadows the existing user copy"
				: "this copy becomes the effective copy",
	};
}

function contentOf(root: string): NonNullable<HubPlanStep["content"]> {
	const result = validateHubEntry(root);
	return {
		valid: result.valid,
		resources: result.validation.resources
			.filter((item): item is typeof item & { kind: HubComponentKind } => isHubComponentKind(item.kind))
			.map((item) => ({ kind: item.kind, name: item.name, valid: item.valid })),
		diagnostics: [...result.diagnostics.map((d) => d.message), ...result.validation.diagnostics.map((d) => d.message)],
	};
}

function installStep(
	planId: string,
	cwd: string,
	scope: PluginScope,
	staged: HubInstallPlan,
	operation: "install" | "update",
	entries: ReadonlyArray<InstalledPlugin>,
	earlier: ReadonlyArray<HubItemIdentity>,
	dependencies: HubPlanStep["dependencies"],
	diagnostics: string[],
): HubPlanStep {
	const identity = identityOf(staged.entry.kind, staged.entry.name, scope);
	retain(planId, identity, staged);
	const existing = copyOf(entries, identity);
	const expected = expectedFor(cwd, identity, [], earlier, diagnostics);
	staged.expect = { copies: expected };
	const recorded = expected.some((copy) => copy.scope === scope && copy.id === identity.name && copy.recorded);
	const refusal =
		existing && recorded && operation === "install" && !staged.force
			? `${identity.ref} is already installed in ${scope} scope; update it instead, or reinstall it with \`pancode hub install ${identity.ref} --force\``
			: undefined;
	return {
		operation,
		identity,
		destination: staged.path,
		...(existing?.version || staged.entry.version
			? {
					versions: {
						...(existing?.version ? { from: existing.version } : {}),
						...(staged.entry.version ? { to: staged.entry.version } : {}),
					},
				}
			: {}),
		source: {
			sourceUrl: staged.entry.sourceUrl,
			sha256: staged.sha256,
			staged: staged.sourceRoot !== undefined,
			...hubTrustFacts(staged.entry),
			...(staged.commit ? { commit: staged.commit } : {}),
		},
		content: contentOf(staged.sourceRoot as string),
		expected,
		dependencies,
		dependents: { newlyBroken: [], preexisting: [] },
		...stateAfterInstall(entries, identity),
		recovery: existing
			? "files in the current tree that differ from its record are kept beside it as a backup copy"
			: "nothing to recover; the destination is empty",
		...(refusal ? { refusal } : {}),
	};
}

function hubTrustFacts(entry: HubCatalogEntry): { publisher: string; tier?: HubTier; license?: string } {
	return {
		publisher: hubEntryPublisher(entry),
		...(entry.tier ? { tier: entry.tier } : {}),
		...(entry.license ? { license: entry.license } : {}),
	};
}

function requirementRefs(
	status: ReturnType<typeof classifyHubRequirements>,
	planned: ReadonlySet<HubRequirementRef> = new Set(),
): HubPlanStep["dependencies"] {
	return {
		requires: status.ordered.map(hubEntryRef),
		missing: status.unsatisfied.map(hubEntryRef).filter((ref) => !planned.has(ref)),
		inactive: (status.inactive ?? []).map(hubEntryRef),
	};
}

export function planHubAction(request: HubActionRequest): HubActionPlan {
	const cwd = path.resolve(request.cwd ?? process.cwd());
	const id = randomBytes(8).toString("hex");
	const diagnostics: string[] = [];
	const steps: HubPlanStep[] = [];
	const discoveryOptions = { cwd, ...(request.catalog ? { catalog: request.catalog } : {}) };
	const entries = listInstalledPackages(cwd, { all: true });
	try {
		if (request.operation === "install") {
			const scope = request.scope ?? "user";
			const entry = resolveHubEntry(request.ref, {
				...discoveryOptions,
				...(request.catalogOnly ? { catalogOnly: true } : {}),
			});
			const catalog = discoverHub(discoveryOptions).entries;
			let status: ReturnType<typeof classifyHubRequirements> = { ordered: [], satisfied: [], unsatisfied: [] };
			let refusal: string | undefined;
			try {
				// Judged in the target scope only: a project carries its requirements, and a user copy never leans on a project's.
				status = classifyHubRequirements(entry, catalog, { cwd, scope });
			} catch (error) {
				// A requirement absent from every index, or a cycle: refuse, do not throw.
				refusal = error instanceof Error ? error.message : String(error);
			}
			if (!refusal && status.inactive?.length) refusal = formatInactiveRequirementRefusal(status, scope);
			// Every missing requirement is planned as an earlier step, so only a refused plan reports one missing.
			const planned = new Set(refusal ? [] : status.unsatisfied.map(hubEntryRef));
			const dependencies = requirementRefs(status, planned);
			const identity = identityOf(entry.kind, entry.name, scope);
			if (refusal) {
				// Refused before staging: nothing is fetched for a plan that cannot apply.
				steps.push({
					operation: "install",
					identity,
					destination: path.join(packageBaseDir(entry.kind, scope, cwd), entry.name),
					source: { sourceUrl: entry.sourceUrl, sha256: entry.sha256 ?? "", staged: false, ...hubTrustFacts(entry) },
					expected: [],
					dependencies,
					dependents: { newlyBroken: [], preexisting: [] },
					fallbackNote: "no change",
					recovery: "nothing changes",
					refusal,
				});
			} else {
				const earlier: HubItemIdentity[] = [];
				const members = [...status.unsatisfied, entry];
				for (const dependency of status.unsatisfied) {
					const ref = hubEntryRef(dependency);
					const requiredBy = members.filter((member) => member.requires?.includes(ref)).map(hubEntryRef);
					let dependencyPlan: HubInstallPlan;
					try {
						dependencyPlan = planHubInstall(dependency, { cwd, scope });
					} catch (error) {
						throw new Error(
							`${ref}, required by ${requiredBy.join(", ")}: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
					dependencyPlan.requiredBy = requiredBy;
					const step = installStep(
						id,
						cwd,
						scope,
						dependencyPlan,
						"install",
						entries,
						earlier,
						requirementRefs(classifyHubRequirements(dependency, catalog, { cwd, scope }), planned),
						diagnostics,
					);
					steps.push({ ...step, requiredBy });
					earlier.push(step.identity);
				}
				steps.push(
					installStep(
						id,
						cwd,
						scope,
						planHubInstall(entry, { cwd, scope, force: request.force ?? false }),
						"install",
						entries,
						earlier,
						dependencies,
						diagnostics,
					),
				);
			}
		} else if (request.operation === "update") {
			const identity = resolveInstalledHubEntry(request.ref, {
				cwd,
				...(request.scope ? { scope: request.scope } : {}),
			});
			let stagedPlan: HubInstallPlan | undefined;
			let refusal: string | undefined;
			try {
				stagedPlan = planHubUpdate(request.ref, {
					cwd,
					scope: identity.scope,
					force: request.force ?? false,
					...(request.catalog ? { catalog: request.catalog } : {}),
				});
			} catch (error) {
				refusal = error instanceof Error ? error.message : String(error);
			}
			const requires = identity.requires ?? [];
			const dependencies = {
				requires,
				missing: requires.filter(
					(ref) => !entries.some((item) => item.loadable && `${item.kind ?? "plugin"}:${item.id}` === ref),
				),
				inactive: [],
			};
			if (stagedPlan)
				steps.push(installStep(id, cwd, identity.scope, stagedPlan, "update", entries, [], dependencies, diagnostics));
			else {
				const target = identityOf(identity.kind, identity.name, identity.scope);
				steps.push({
					operation: "update",
					identity: target,
					destination: path.join(packageBaseDir(identity.kind, identity.scope, cwd), identity.name),
					expected: [],
					dependencies,
					dependents: { newlyBroken: [], preexisting: [] },
					fallbackNote: "no change",
					recovery: "nothing changes",
					refusal: refusal ?? "update source unavailable",
				});
			}
		} else {
			const resolved = resolveInstalledHubEntry(request.ref, {
				cwd,
				...(request.scope ? { scope: request.scope } : {}),
			});
			const identity = identityOf(resolved.kind, resolved.name, resolved.scope);
			const copy = copyOf(entries, identity);
			if (!copy) throw new Error(`not installed: ${identity.ref} (${identity.scope})`);
			let refusal: string | undefined;
			let dependents: HubPlanStep["dependents"] = { newlyBroken: [], preexisting: [] };
			let effectiveAfter: HubPlanStep["effectiveAfter"];
			let fallbackNote: string;
			const requires = copy.manifest?.pancode.requires ?? [];
			const missing = requires.filter(
				(ref) => !entries.some((item) => item.loadable && `${item.kind ?? "plugin"}:${item.id}` === ref),
			);
			if (request.operation === "enable") {
				if (!copy.valid || !copy.compatible) {
					refusal = `${identity.ref} cannot be enabled: ${copy.diagnostics.map((d) => d.message).join("; ")}`;
					if (hubCopyState(copy) === "damaged")
						refusal += `. Inspect local changes first; to replace from the recorded source and preserve changed files in a recovery backup, run pancode hub update ${identity.ref} --${copy.scope} --force`;
				} else if (missing.length)
					refusal = `hub_requirement_missing: ${missing.join(", ")}; install or enable those first`;
				const winner = entries.find((item) => competes(item, identity) && item.effective);
				effectiveAfter = winner
					? {
							scope: winner.scope,
							loadable: winner === copy ? copy.valid && copy.compatible : winner.loadable,
							state: winner === copy ? "loadable" : hubCopyState(winner),
						}
					: undefined;
				fallbackNote =
					winner && winner !== copy
						? `the ${winner.scope} copy stays effective; this ${identity.scope} copy remains shadowed`
						: "this copy becomes loadable";
			} else {
				const projection = newlyBrokenDependents(entries, {
					scope: identity.scope,
					id: identity.name,
					operation: request.operation,
					kind: identity.kind,
				});
				dependents = { newlyBroken: projection.newlyBroken, preexisting: projection.preexisting };
				if (projection.newlyBroken.length)
					refusal = `${request.operation} would break ${projection.newlyBroken
						.map((item) => `${item.scope}:${item.ref} (missing ${item.missing.join(", ")})`)
						.join("; ")}; disable or remove those dependents first`;
				const survivor = projection.effectiveAfter;
				effectiveAfter = survivor
					? { scope: survivor.scope, loadable: survivor.loadable, state: hubCopyState(survivor) }
					: undefined;
				if (request.operation === "disable")
					fallbackNote =
						survivor && survivor.scope === identity.scope
							? survivor.overriddenBy || entries.some((item) => competes(item, identity) && item.scope !== identity.scope)
								? `the disabled ${identity.scope} copy still shadows the ${peerOf(identity.scope)} copy; removal would reveal it`
								: "no other copy exists; nothing falls back"
							: "another copy is already effective";
				else
					fallbackNote = survivor
						? `the ${survivor.scope} copy becomes effective (${survivor.loadable ? "loadable" : hubCopyState(survivor)})`
						: "no other copy exists; it will be absent";
			}
			const consulted = entries
				.filter((item) => item.loadable && (item.manifest?.pancode.requires?.length ?? 0) > 0)
				.map((item) => ({ scope: item.scope, id: item.id }));
			steps.push({
				operation: request.operation,
				identity,
				destination: copy.rootPath,
				...(request.operation === "enable" ? { content: contentOf(copy.rootPath) } : {}),
				expected: expectedFor(cwd, identity, consulted, [], diagnostics),
				dependencies: { requires, missing, inactive: [] },
				dependents,
				...(effectiveAfter ? { effectiveAfter } : {}),
				fallbackNote,
				recovery:
					request.operation === "remove"
						? "files that differ from the recorded content are kept beside the destination as a removed backup"
						: "only the enabled flag in state.json changes; no files move",
				...(refusal ? { refusal } : {}),
			});
		}
	} catch (error) {
		releaseHubAction({ id });
		throw error;
	}
	const reviews = reviewSteps(id, cwd, steps, entries, request.catalog, diagnostics);
	const egress = planHubEgress({ cwd, steps, reviews, installed: entries, diagnostics });
	if (egress?.action === "remove") {
		const revokeStep = steps.find(
			(step) => !step.refusal && (step.operation === "disable" || step.operation === "remove"),
		);
		if (revokeStep) {
			const existing = reviews.find(
				(item) => item.ref === revokeStep.identity.ref && item.scope === revokeStep.identity.scope,
			);
			const line: HubCardLine = {
				kind: "network",
				title: "Network",
				summary: `remove egress presets: ${egress.presets.map((entry) => entry.preset).join(", ")}`,
				details: [
					`Remove from user safety.egress.main.presets: ${formatEgressPresetList(egress.presets)}`,
					...egress.kept.map((entry) => `Keep ${entry.preset} (${entry.origins.join(", ")}): ${entry.reason}`),
				],
				decision: "ask",
				note: "default keeps these presets; say yes to remove them",
			};
			if (existing) existing.card = [...existing.card, line];
			else reviews.push({ ref: revokeStep.identity.ref, scope: revokeStep.identity.scope, pairs: [], card: [line] });
		}
	}
	return {
		version: 1,
		id,
		createdAt: new Date().toISOString(),
		cwd,
		request,
		steps,
		reviews,
		...(egress ? { egress } : {}),
		applicable: steps.every((step) => !step.refusal),
		diagnostics,
	};
}

const WORKER_NETWORK_COMMANDS = new Set(["uvx", "npx", "bunx", "pnpx", "pipx"]);

let cachedCorePins: ReadonlyMap<string, string> | undefined;
function bundledCorePin(name: string): string | undefined {
	if (cachedCorePins === undefined) {
		try {
			cachedCorePins = new Map(
				bundledPluginCatalog([])
					.filter((row) => row.kind === "plugin" && row.tier === "core" && row.sha256 !== undefined)
					.map((row) => [row.name, row.sha256 as string]),
			);
		} catch {
			cachedCorePins = new Map(); // Bundled index absent (e.g., stripped test layout).
		}
	}
	return cachedCorePins.get(name);
}

function serverDisplayTarget(server: McpServerDeclaration, root: string): string {
	if (server.url !== undefined) return server.url;
	return [server.command, ...server.args].map((part) => part.replaceAll(root, `\${PLUGIN_ROOT}`)).join(" ");
}

function serverWantsWorkerNet(server: McpServerDeclaration, diagnostics: ReadonlyArray<{ message: string }>): boolean {
	if (server.url !== undefined) return true;
	if (WORKER_NETWORK_COMMANDS.has(path.basename(server.command))) return true;
	return diagnostics.some((entry) => entry.message.startsWith(`mcpServers.${server.id}.network is ignored`));
}

interface BuiltPackageCard {
	card: HubCardLine[];
	envelope?: ExtensionCapabilityEnvelope;
	envelopeDigest?: string;
	growth?: string[];
	egressPresets?: HubEgressPresetEntry[];
	carryOverServers?: string[];
	carryOverLines?: HubApprovalLine[];
}

/**
 * Inspect one package root (staged or installed) and build its unified card
 * lines, update growth, and unchanged carry-over sets without running any code.
 */
function buildPackageCard(input: {
	root: string;
	kind: HubEntryKind;
	name: string;
	scope: PluginScope;
	cwd: string;
	contentDigest: string;
	isCoreCatalog: boolean;
	resources?: ReadonlyArray<{ kind: string; name: string; valid?: boolean }>;
	installed?: InstalledPlugin;
	mode: "install" | "update" | "installed";
	egressPresets?: HubEgressPresetEntry[];
	diagnostics?: string[];
}): BuiltPackageCard {
	const { root, kind, name, scope, cwd, installed, mode } = input;
	const saved = mode !== "install" && installed?.valid && !installed.trustBlocked ? installed.record : undefined;
	const carryOverLines: HubApprovalLine[] = [];
	const carryOverServers: string[] = [];

	if (kind === "extension") {
		const manifest = loadManifestFromRoot(root).manifest;
		if (!manifest) throw new Error(`${kind}:${name} capability envelope unreadable; review a fresh plan`);
		const prevManifest =
			mode === "update" && installed && saved ? loadManifestFromRoot(installed.rootPath).manifest : undefined;
		const envReview = reviewExtensionEnvelope(manifest, prevManifest);
		const program = manifest.runtimeV2 || manifest.capabilities || existsSync(path.join(root, "hooks.yaml"));
		const sameProgram =
			!!program &&
			!!saved &&
			(saved.contentDigest === input.contentDigest ||
				(!!prevManifest &&
					!!installed &&
					extensionProgramDigest(root, manifest, input.contentDigest) ===
						extensionProgramDigest(installed.rootPath, prevManifest, saved.contentDigest)));
		const programApproved =
			sameProgram &&
			saved?.allow?.program === saved?.contentDigest &&
			(!envReview || saved?.envelopeDigest === envReview.digest);
		if (programApproved) carryOverLines.push("program");
		const programGrowth = [...(envReview?.growth ?? [])];
		if (mode === "update" && program && !sameProgram && !programGrowth.length)
			programGrowth.push("program files or declarations changed");

		const wantsNet = manifest?.runtimeV2?.permissions.net === true;
		const netGrowth: string[] = [];
		if (mode === "update" && wantsNet && !prevManifest?.runtimeV2?.permissions.net)
			netGrowth.push("program network added");
		const netApproved = wantsNet && saved?.allow?.network === true && netGrowth.length === 0;
		if (netApproved) carryOverLines.push("network");

		const services = manifest?.runtimeV2?.services;
		const prevServices = prevManifest?.runtimeV2?.services;
		const wantsModel = services?.model !== undefined || services?.embedding === true;
		const modelGrowth: string[] = [];
		if (mode === "update" && wantsModel) {
			if (services?.embedding && !prevServices?.embedding) modelGrowth.push("embeddings added");
			if (services?.model && !prevServices?.model) modelGrowth.push("model completions added");
			else if (services?.model && prevServices?.model) {
				if (services.model.sessionTokens > prevServices.model.sessionTokens)
					modelGrowth.push(
						`larger model budget (${services.model.sessionTokens} vs ${prevServices.model.sessionTokens} tokens/session)`,
					);
				if (services.model.maxOutputTokens > prevServices.model.maxOutputTokens)
					modelGrowth.push(
						`longer replies (${services.model.maxOutputTokens} vs ${prevServices.model.maxOutputTokens} tokens)`,
					);
			}
		}
		const sameModel =
			mode !== "update" ||
			(services?.embedding === prevServices?.embedding &&
				services?.model?.sessionTokens === prevServices?.model?.sessionTokens &&
				services?.model?.maxOutputTokens === prevServices?.model?.maxOutputTokens);
		const modelApproved = wantsModel && saved?.allow?.model === true && sameModel;
		if (modelApproved) carryOverLines.push("model");

		const assigned = saved?.services?.model
			? `${saved.services.model.connection}/${saved.services.model.model}`
			: undefined;
		const card = buildStepCardLines({
			...(input.resources ? { resources: input.resources } : {}),
			...(program
				? {
						program: {
							lines: envReview ? envelopeLines(envReview.envelope, name, true) : ["Extension capabilities or hooks"],
							seatBelt: ENVELOPE_SEAT_BELT,
							...(envReview ? { digest: envReview.digest } : {}),
							unchanged: programApproved,
							...(programGrowth.length > 0 ? { growth: programGrowth } : {}),
						},
					}
				: {}),
			...(wantsNet
				? {
						network: {
							programNet: true,
							unchanged: netApproved,
							...(netGrowth.length > 0 ? { growth: netGrowth } : {}),
						},
					}
				: {}),
			...(wantsModel
				? {
						model: {
							...(services?.embedding ? { embedding: true } : {}),
							...(services?.model
								? {
										completions: {
											sessionTokens: services.model.sessionTokens,
											maxOutputTokens: services.model.maxOutputTokens,
											...(assigned ? { assigned } : {}),
										},
									}
								: {}),
							unchanged: modelApproved,
							...(modelGrowth.length > 0 ? { growth: modelGrowth } : {}),
						},
					}
				: {}),
		});
		if (mode === "update" && saved) {
			for (const line of card) {
				if (line.decision !== "ask") continue;
				if (
					(line.kind === "program" && sameProgram) ||
					(line.kind === "network" && !netGrowth.length) ||
					(line.kind === "model" && sameModel)
				) {
					line.decision = "off";
					line.note = "unchanged, stays off";
				}
			}
		}
		return {
			card,
			...(envReview
				? {
						envelope: envReview.envelope,
						envelopeDigest: envReview.digest,
						...(envReview.growth ? { growth: envReview.growth } : {}),
					}
				: {}),
			...(carryOverLines.length > 0 ? { carryOverLines } : {}),
		};
	}

	// Plugin or skill package.
	const manifest = readPluginManifest(root).manifest;
	const hasMcp = existsSync(path.join(root, "mcp.json"));
	const loaded = hasMcp
		? loadPluginMcpFile({
				id: name,
				scope,
				rootPath: root,
				contentDigest: "",
				installedAt: "",
				workspaceRoot: cwd,
				core: input.isCoreCatalog,
			})
		: { servers: [], diagnostics: [] };

	const trustMap =
		mode !== "install" && loaded.servers.length > 0
			? new Map(inspectPluginMcpTrust({ cwd, pluginId: name, scope }).map((item) => [item.id, item]))
			: new Map<string, ReturnType<typeof inspectPluginMcpTrust>[number]>();

	let prevServers = new Map<string, McpServerDeclaration>();
	let filesSame = false;
	if (mode === "update" && installed && existsSync(path.join(installed.rootPath, "mcp.json"))) {
		const prevLoaded = loadPluginMcpFile({
			id: name,
			scope,
			rootPath: installed.rootPath,
			contentDigest: "",
			installedAt: "",
			workspaceRoot: cwd,
			core: false,
		});
		prevServers = new Map(prevLoaded.servers.map((server) => [server.id, server]));
		if (manifest && installed.manifest && saved) {
			const referenced = loaded.servers
				.flatMap((server) =>
					server.url === undefined ? [server.command, server.cwd, ...server.args, ...Object.values(server.env)] : [],
				)
				.join("\n");
			try {
				filesSame =
					pluginServerFilesDigest(
						installed.rootPath,
						saved.contentDigest,
						Object.values(installed.manifest.pancode.resources).filter(Boolean),
						referenced,
					) ===
					pluginServerFilesDigest(
						root,
						input.contentDigest,
						Object.values(manifest.pancode.resources).filter(Boolean),
						referenced,
					);
			} catch {
				filesSame = false;
			}
		}
	}

	const serverInputs: HubCardServerInput[] = [];
	const workerServers: Array<{ id: string; detail: string; unchanged: boolean; changed: boolean }> = [];
	const credRoutes: string[] = [];
	const prevCredRoutes = new Set<string>();
	for (const prev of prevServers.values())
		if (prev.url !== undefined && Object.keys(prev.headers).length > 0)
			for (const route of mcpCredentialRoutes(prev.url, prev.headers)) prevCredRoutes.add(`${prev.id}: ${route}`);

	for (const server of loaded.servers) {
		const isBundledNode = server.plugin?.core === true;
		const trustInfo = trustMap.get(server.id);
		let unchanged = false;
		let change: string | undefined;
		if (!isBundledNode) {
			if (mode === "installed") {
				unchanged = Boolean(trustInfo?.trusted || trustInfo?.recordPresent);
			} else if (mode === "update") {
				const prev = prevServers.get(server.id);
				const sameDecl = prev !== undefined && prev.digest === server.digest;
				if (sameDecl && filesSame && trustInfo?.recordPresent) {
					unchanged = true;
					carryOverServers.push(server.id);
				} else if (prev === undefined) {
					change = "new server";
				} else if (!sameDecl) {
					change = "declaration changed";
				} else if (!filesSame) {
					change = "server files changed";
				}
			}
		}
		serverInputs.push({
			id: server.id,
			target: serverDisplayTarget(server, root),
			...(isBundledNode ? { bundledNode: true } : {}),
			...(unchanged ? { unchanged: true } : {}),
			...(change ? { change } : {}),
		});
		if (serverWantsWorkerNet(server, loaded.diagnostics)) {
			const netUnchanged =
				mode === "installed"
					? trustInfo?.network === true
					: mode === "update" && trustInfo?.network === true && (isBundledNode || unchanged);
			workerServers.push({
				id: server.id,
				detail: server.url ?? `${server.command} (sandboxed worker network)`,
				unchanged: netUnchanged,
				changed: mode === "update" && !netUnchanged && (change !== undefined || !prevServers.has(server.id)),
			});
		}
		if (server.url !== undefined && Object.keys(server.headers).length > 0) {
			for (const route of mcpCredentialRoutes(server.url, server.headers)) credRoutes.push(`${server.id}: ${route}`);
		}
	}

	const egressPresets = input.egressPresets;
	const currentPresets = egressPresets?.length && scope === "user" ? readUserMainEgressPresets() : null;
	const prevPresets = new Set(installed?.manifest?.pancode.egressPresets ?? []);
	const netGrowth: string[] = [];
	if (mode === "update") {
		for (const entry of egressPresets ?? [])
			if (!prevPresets.has(entry.preset)) netGrowth.push(`new egress preset: ${entry.preset}`);
		for (const server of workerServers) if (server.changed) netGrowth.push(`worker server network: ${server.id}`);
	}
	const missingUserPresets =
		scope === "user" && egressPresets?.length
			? egressPresets.filter((entry) => !(currentPresets?.has(entry.preset) === true))
			: [];
	const allWorkerNetUnchanged = workerServers.every((server) => server.unchanged);
	const networkUnchanged = missingUserPresets.length === 0 && allWorkerNetUnchanged && netGrowth.length === 0;
	if ((egressPresets?.length || workerServers.length) && networkUnchanged) carryOverLines.push("network");

	const credGrowth = mode === "update" ? credRoutes.filter((route) => !prevCredRoutes.has(route)) : [];
	const credServersTrusted = loaded.servers
		.filter((server) => server.url !== undefined && Object.keys(server.headers).length > 0)
		.every((server) => trustMap.get(server.id)?.credentials === true);
	const credUnchanged =
		credRoutes.length > 0 &&
		credGrowth.length === 0 &&
		(mode === "installed" ? credServersTrusted : credServersTrusted && filesSame);
	if (credUnchanged) carryOverLines.push("credentials");

	const networkInput: HubCardNetworkInput | undefined =
		egressPresets?.length || workerServers.length
			? {
					...(egressPresets?.length
						? {
								egressPresets: egressPresets.map((entry) => ({
									preset: entry.preset,
									origins: entry.origins,
									granted: currentPresets?.has(entry.preset) === true,
								})),
								egressProjectIgnored: scope === "project",
							}
						: {}),
					...(workerServers.length > 0 ? { workerServers: workerServers.map(({ id, detail }) => ({ id, detail })) } : {}),
					unchanged: networkUnchanged,
					...(netGrowth.length > 0 ? { growth: netGrowth } : {}),
				}
			: undefined;

	const card = buildStepCardLines({
		...(input.resources ? { resources: input.resources } : {}),
		...(serverInputs.length > 0 ? { servers: serverInputs } : {}),
		...(networkInput ? { network: networkInput } : {}),
		...(credRoutes.length > 0
			? {
					credentials: {
						routes: credRoutes,
						unchanged: credUnchanged,
						...(credGrowth.length > 0 ? { growth: credGrowth } : {}),
					},
				}
			: {}),
	});
	return {
		card,
		...(egressPresets ? { egressPresets } : {}),
		...(carryOverServers.length > 0 ? { carryOverServers } : {}),
		...(carryOverLines.length > 0 ? { carryOverLines } : {}),
	};
}

/**
 * The unified review card for each step (text, own program, MCP servers, network,
 * model, credentials) plus its plugin/extension pairing, read from staged/installed
 * manifests without executing package code.
 */
function reviewSteps(
	planId: string,
	cwd: string,
	steps: ReadonlyArray<HubPlanStep>,
	installed: ReadonlyArray<InstalledPlugin>,
	catalog: string | undefined,
	diagnostics: string[],
): HubStepReview[] {
	let pairs: ReturnType<typeof readHubPairs> | undefined;
	if (steps.some((step) => step.identity.kind === "plugin" || step.identity.kind === "extension")) {
		try {
			pairs = readHubPairs({ cwd, ...(catalog ? { catalog } : {}) });
		} catch (error) {
			diagnostics.push(
				`plugin and extension pairing unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const reviews: HubStepReview[] = [];
	for (const step of steps) {
		const { identity } = step;
		const stagedPlan = staged.get(planId)?.get(stepKey(identity));
		const sourceRoot = stagedPlan?.sourceRoot;
		const existing = copyOf(installed, identity);
		const egressPresets = reviewStepEgressPresets(step, sourceRoot, installed);
		const own = pairs?.get(identity.ref) ?? [];
		const writes = !step.refusal && (step.operation === "install" || step.operation === "update");
		const inspectRoot = writes ? sourceRoot : step.operation === "enable" ? existing?.rootPath : undefined;
		let built: BuiltPackageCard = { card: [] };
		if (inspectRoot && existsSync(inspectRoot)) {
			const isCoreCatalog =
				writes && stagedPlan
					? stagedPlan.entry.kind === "plugin" &&
						stagedPlan.entry.tier === "core" &&
						(stagedPlan.entry.origin === "catalog" || stagedPlan.entry.origin === "index") &&
						bundledCorePin(identity.name) === stagedPlan.sha256
					: Boolean(
							existing &&
								existing.kind === "plugin" &&
								existing.trust === "trusted" &&
								existing.record?.origin.kind === "catalog" &&
								bundledCorePin(identity.name) === existing.record.contentDigest,
						);
			built = buildPackageCard({
				root: inspectRoot,
				kind: identity.kind,
				name: identity.name,
				scope: identity.scope,
				cwd,
				contentDigest: stagedPlan?.sha256 ?? existing?.record?.contentDigest ?? "",
				isCoreCatalog,
				...(step.content?.resources ? { resources: step.content.resources } : {}),
				...(existing ? { installed: existing } : {}),
				mode: step.operation === "update" ? "update" : step.operation === "enable" ? "installed" : "install",
				...(egressPresets ? { egressPresets } : {}),
				diagnostics,
			});
		}
		if (built.card.length === 0 && !built.envelope && !egressPresets && own.length === 0) continue;
		reviews.push({
			ref: identity.ref,
			scope: identity.scope,
			...(built.envelope ? { envelope: built.envelope, envelopeDigest: built.envelopeDigest } : {}),
			...(built.growth ? { growth: built.growth } : {}),
			...(egressPresets ? { egressPresets } : {}),
			...(built.carryOverServers ? { carryOverServers: built.carryOverServers } : {}),
			...(built.carryOverLines ? { carryOverLines: built.carryOverLines } : {}),
			card: built.card,
			pairs: own,
		});
	}
	return reviews;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/** Read back one copy: tree, record, inventory state, actual component admission and the surviving effective copy. */
function verifyHubStep(
	identity: HubItemIdentity,
	cwd: string,
	evidence: HubStepVerification["evidence"] = "pre-refresh",
): HubStepVerification {
	const entries = listInstalledPackages(cwd, { all: true });
	const copy = copyOf(entries, identity);
	const root = path.join(packageBaseDir(identity.kind, identity.scope, cwd), identity.name);
	let record: HubStepVerification["record"] = "absent";
	let recordedDigest: string | undefined;
	try {
		const saved = readPluginInstallRecord(identity.name, { cwd, scope: identity.scope, kind: identity.kind });
		record = saved ? "recorded" : "absent";
		recordedDigest = saved?.contentDigest;
	} catch {
		record = "unreadable";
	}
	let tree: HubStepVerification["tree"] = "absent";
	if (existsSync(root)) {
		try {
			tree = recordedDigest && pluginContentDigest(root) !== recordedDigest ? "changed" : "present";
		} catch {
			tree = "changed";
		}
	}
	const kinds = new Set<HubComponentKind>();
	for (const kind of Object.keys(copy?.resources ?? {}))
		if (kind === "skills" || kind === "agents" || kind === "prompts" || kind === "playbooks")
			kinds.add(kind.slice(0, -1) as HubComponentKind);
	const resources: HubStepVerification["resources"] = [];
	if (copy && kinds.size) {
		const inventory = readHubInventory({
			cwd,
			include: { packages: false, copies: false },
			kinds: [...kinds],
			sources: ["package"],
		});
		for (const resource of inventory.resources)
			if (resource.owner?.ref === identity.ref && resource.owner.scope === identity.scope)
				resources.push({
					kind: resource.kind,
					name: resource.name,
					available: resource.availability === "available",
					...(resource.reason ? { reason: resource.reason } : {}),
				});
	}
	const effective = entries.find((item) => competes(item, identity) && item.effective);
	return {
		evidence,
		tree,
		record,
		...(copy ? { copy: hubCopyState(copy) } : {}),
		resources,
		effective: effective ? { scope: effective.scope, loadable: effective.loadable } : null,
	};
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function nextFor(code: NonNullable<HubStepOutcome["error"]>["code"]): string {
	switch (code) {
		case "stale_plan":
			return "review a fresh plan";
		case "locked":
			return "retry the same plan when the other operation finishes";
		case "refused":
			return "resolve the refusal and review a fresh plan";
		case "verification":
			return "inspect the copy and its recovery paths";
		default:
			return "inspect the diagnostics and recovery paths, then review a fresh plan";
	}
}

function failed(
	step: HubPlanStep,
	code: NonNullable<HubStepOutcome["error"]>["code"],
	message: string,
	extra: Pick<Partial<HubStepOutcome>, "diagnostics" | "recovery"> = {},
): HubStepOutcome {
	return {
		status: "failed",
		operation: step.operation,
		identity: step.identity,
		diagnostics: [],
		...extra,
		error: { code, message, next: nextFor(code) },
	};
}

function writerError(diagnostics: PluginDiagnostic[]): PluginDiagnostic | undefined {
	return diagnostics.find((item) => item.type === "error");
}

function runWriter(
	plan: HubActionPlan,
	step: HubPlanStep,
	allowed: ReadonlySet<HubApprovalLine>,
): PluginMutationResult {
	const { identity } = step;
	const scoped = { cwd: plan.cwd, scope: identity.scope, kind: identity.kind, expect: { copies: step.expected } };
	if (step.operation === "install" || step.operation === "update") {
		const stagedPlan = staged.get(plan.id)?.get(stepKey(identity));
		if (!stagedPlan) throw new Error(`plan ${plan.id} has no staged source for ${identity.ref}; it was released`);
		const review = plan.reviews?.find((item) => item.ref === identity.ref && item.scope === identity.scope);
		const effective = new Set<HubApprovalLine>([...(review?.carryOverLines ?? []), ...allowed]);
		if (identity.kind === "extension") {
			// Apply only the envelope the operator reviewed; a review that could not be read leaves none to match.
			stagedPlan.expectedEnvelopeDigest = review?.envelopeDigest ?? null;
		}
		stagedPlan.approvals = {
			program: effective.has("program"),
			network: effective.has("network"),
			model: effective.has("model"),
		};
		stagedPlan.expect = scoped.expect;
		return commitHubInstallPlan(stagedPlan);
	}
	if (step.operation === "enable") return enablePlugin(identity.name, scoped);
	if (step.operation === "disable") return disablePlugin(identity.name, scoped);
	return removePlugin(identity.name, scoped);
}

function isWritableDirectory(dir: string): boolean {
	try {
		accessSync(dir, fsConstants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function applyStep(
	plan: HubActionPlan,
	step: HubPlanStep,
	baseline: ProjectInstallBaseline | null,
	allowed: ReadonlySet<HubApprovalLine>,
): HubStepOutcome {
	const peer = peerOf(step.identity.scope);
	// A peer scope lock prevents concurrent edits to the peer dir; skip it when the peer dir is absent or read-only
	// (e.g. a sandboxed project-scope install where the user config dir is mounted read-only).
	const holdPeer =
		step.expected.some((fact) => fact.scope === peer) && isWritableDirectory(packageBaseDir("plugin", peer, plan.cwd));
	let result: PluginMutationResult;
	try {
		result = holdPeer
			? withPluginScopeLock(peer, plan.cwd, () => runWriter(plan, step, allowed))
			: runWriter(plan, step, allowed);
	} catch (error: unknown) {
		if (error instanceof PluginWriterRefusal) {
			const outcome = failed(step, error.code === "dependents" ? "refused" : error.code, error.message);
			if (error.changed && outcome.error) outcome.error.changed = error.changed;
			return outcome;
		}
		return failed(step, "writer", error instanceof Error ? error.message : String(error));
	}
	const problem = writerError(result.diagnostics);
	if (problem) {
		const code = problem.code === "dependents" ? "refused" : (problem.code ?? "writer");
		const outcome = failed(step, code, problem.message, {
			diagnostics: result.diagnostics.map((d) => d.message),
			...(result.recovery ? { recovery: result.recovery } : {}),
		});
		if (problem.changed && outcome.error) outcome.error.changed = problem.changed;
		return outcome;
	}
	// The operator's own project install is approved before anything reads it
	// back, so the outcome, `config trust` and `hub inventory` see one verdict.
	const stepBaseline = step.operation === "install" && step.identity.scope === "project" ? baseline : null;
	const approved =
		stepBaseline !== null &&
		result.contentDigest !== undefined &&
		approveOperatorProjectInstall(plan.cwd, stepBaseline, [
			{
				id: installStateKey(step.identity.name, step.identity.kind),
				contentDigest: result.contentDigest,
				...(result.allow ? { allow: result.allow } : {}),
			},
		]);
	// A plugin writer reports the copy's listing diagnostics, read before the
	// approval; an approved copy reports them as they read now.
	const diagnostics =
		approved && step.identity.kind !== "extension"
			? (copyOf(listInstalledPlugins(plan.cwd, { all: true, id: step.identity.name }), step.identity)?.diagnostics ??
				result.diagnostics)
			: result.diagnostics;
	// The writer committed durably. Verification can only annotate that fact;
	// a read-back failure never turns the commit into a failed step.
	const outcome: HubStepOutcome = {
		status: "committed",
		operation: step.operation,
		identity: step.identity,
		...(step.destination ? { destination: step.destination } : {}),
		...(result.recovery ? { recovery: result.recovery } : {}),
		diagnostics: diagnostics.map((d) => d.message),
	};
	annotateVerification(outcome, plan.cwd, "pre-refresh", step.operation === "remove");
	return outcome;
}

function annotateVerification(
	outcome: HubStepOutcome,
	cwd: string,
	evidence: HubStepVerification["evidence"],
	wantsAbsent: boolean,
): void {
	let verification: HubStepVerification;
	try {
		verification = verifyHubStep(outcome.identity, cwd, evidence);
	} catch (error) {
		outcome.error = {
			code: "verification",
			message: `${evidence} read-back failed: ${error instanceof Error ? error.message : String(error)}`,
			next: nextFor("verification"),
		};
		return;
	}
	outcome.verification = verification;
	const diskOk = wantsAbsent
		? verification.tree === "absent" && verification.record === "absent"
		: verification.tree === "present" && verification.record === "recorded";
	if (diskOk) delete outcome.error;
	else
		outcome.error = {
			code: "verification",
			message: `writer reported success but the ${outcome.identity.scope} copy reads back tree=${verification.tree} record=${verification.record}`,
			next: nextFor("verification"),
		};
}

function unattempted(step: HubPlanStep): HubStepOutcome {
	return { status: "unattempted", operation: step.operation, identity: step.identity, diagnostics: [] };
}

/** Inspect an already-installed copy's unified card lines and which approval lines are currently off. */
export function inspectInstalledHubCard(
	copy: InstalledPlugin,
	cwd: string,
): { card: HubCardLine[]; off: HubApprovalLine[] } {
	if (!copy.valid || !copy.compatible || !existsSync(copy.rootPath)) return { card: [], off: [] };
	const kind = copy.kind ?? "plugin";
	const egressPresets = copy.manifest?.pancode.egressPresets?.length
		? reviewStepEgressPresets(
				{
					operation: "enable",
					identity: identityOf(kind, copy.id, copy.scope),
					destination: copy.rootPath,
					expected: [],
					dependencies: { requires: [], missing: [], inactive: [] },
					dependents: { newlyBroken: [], preexisting: [] },
					fallbackNote: "",
					recovery: "",
				},
				undefined,
				[copy],
			)
		: undefined;
	const isCoreCatalog =
		kind === "plugin" &&
		copy.trust === "trusted" &&
		copy.record?.origin.kind === "catalog" &&
		bundledCorePin(copy.id) === copy.record.contentDigest;
	const built = buildPackageCard({
		root: copy.rootPath,
		kind,
		name: copy.id,
		scope: copy.scope,
		cwd,
		contentDigest: copy.record?.contentDigest ?? "",
		isCoreCatalog,
		installed: copy,
		mode: "installed",
		...(egressPresets ? { egressPresets } : {}),
	});
	return { card: built.card, off: requestedHubLines(built.card) };
}

/** Which approval lines are currently off for one installed copy (by ref + scope). */
export function installedCopyOffLines(ref: HubRequirementRef, scope: PluginScope, cwd: string): HubApprovalLine[] {
	const copies = listInstalledPackages(cwd, { scope, all: true });
	const copy = installedCopiesNamed(copies, ref).find((item) => item.scope === scope);
	return copy ? inspectInstalledHubCard(copy, cwd).off : [];
}

/** Apply plugin MCP server trust records after a committed install/update/enable step. */
function applyCommittedMcpApprovals(
	plan: HubActionPlan,
	committed: ReadonlyArray<HubStepOutcome>,
	approvals: ReadonlyMap<string, ReadonlySet<HubApprovalLine>>,
): string[] {
	const notes: string[] = [];
	const entries = listInstalledPackages(plan.cwd, { all: true });
	for (const outcome of committed) {
		if (outcome.identity.kind === "extension" || outcome.operation === "disable" || outcome.operation === "remove")
			continue;
		const copy = copyOf(entries, outcome.identity);
		if (!copy?.loadable) continue;
		const review = plan.reviews?.find(
			(item) => item.ref === outcome.identity.ref && item.scope === outcome.identity.scope,
		);
		const hasServers = review?.card.some((line) => line.kind === "servers") === true;
		if (!hasServers) continue;
		const allowed = approvals.get(stepKey(outcome.identity)) ?? new Set<HubApprovalLine>();
		const effective = new Set<HubApprovalLine>([...(review?.carryOverLines ?? []), ...allowed]);
		if (allowed.has("servers")) {
			const res = trustPluginMcpServers({
				cwd: plan.cwd,
				pluginId: outcome.identity.name,
				scope: outcome.identity.scope,
				network: effective.has("network"),
				credentials: effective.has("credentials"),
			});
			if (!res.ok) notes.push(`${outcome.identity.ref}: MCP trust failed: ${res.message}`);
		} else if (review?.carryOverServers?.length) {
			const res = trustPluginMcpServers({
				cwd: plan.cwd,
				pluginId: outcome.identity.name,
				scope: outcome.identity.scope,
				serverIds: review.carryOverServers,
				existingOnly: true,
				...(allowed.has("network") ? { network: true } : {}),
				...(allowed.has("credentials") ? { credentials: true } : {}),
			});
			if (!res.ok) notes.push(`${outcome.identity.ref}: MCP trust carry-over failed: ${res.message}`);
		} else if (allowed.has("network") || allowed.has("credentials")) {
			const res = trustPluginMcpServers({
				cwd: plan.cwd,
				pluginId: outcome.identity.name,
				scope: outcome.identity.scope,
				existingOnly: true,
				...(allowed.has("network") ? { network: true } : {}),
				...(allowed.has("credentials") ? { credentials: true } : {}),
			});
			if (!res.ok) notes.push(`${outcome.identity.ref}: MCP trust update failed: ${res.message}`);
			else if (res.skipped.length > 0)
				notes.push(
					`${outcome.identity.ref}: allow servers first (${hubAllowCommand(outcome.identity.ref, ["servers"], outcome.identity.scope)})`,
				);
		}
	}
	return notes;
}

export function applyHubAction(
	plan: HubActionPlan,
	options: {
		dryRun?: boolean;
		refresh?: HubRefreshHost;
		allow?: readonly HubApprovalLine[];
		selections?: readonly HubOffEntry[];
	} = {},
): HubApplyResult {
	if (startedUnderPancodeAgent() && (options.allow?.length || options.selections?.some((entry) => entry.lines.length))) {
		releaseHubAction(plan);
		throw new Error(
			"package approvals are operator-only and cannot run from a PanCode agent shell, even in a relocated home",
		);
	}
	const approvals = new Map<string, Set<HubApprovalLine>>();
	for (const review of plan.reviews ?? []) {
		const selected = options.selections?.find((entry) => entry.ref === review.ref && entry.scope === review.scope);
		const lines = selected?.lines ?? options.allow ?? [];
		approvals.set(
			`${review.scope}:${review.ref}`,
			new Set(requestedHubLines(review.card).filter((line) => lines.includes(line))),
		);
	}
	const outcomes: HubStepOutcome[] = [];
	let preRemovalAdded = new Map<HubRequirementRef, EgressPresetName[]>();
	try {
		if (options.dryRun) {
			for (const step of plan.steps) outcomes.push(unattempted(step));
			return summarize(plan, true, outcomes, { status: "not-applicable", reason: "dry run; nothing committed" });
		}
		if (!plan.applicable) {
			for (const step of plan.steps)
				outcomes.push(step.refusal ? failed(step, "refused", step.refusal) : { ...unattempted(step) });
			return summarize(plan, false, outcomes, { status: "not-applicable", reason: "plan refused; nothing committed" });
		}
		preRemovalAdded = capturePreRemovalEgressAdded(plan);
		// Captured before any step runs: an operator install may approve only a
		// surface that had no state or was trusted (workspace trust).
		const baseline = plan.steps.some((step) => step.operation === "install" && step.identity.scope === "project")
			? captureProjectInstallBaseline(plan.cwd)
			: null;
		let aborted = false;
		for (const step of plan.steps) {
			if (aborted) {
				outcomes.push(unattempted(step));
				continue;
			}
			const outcome = applyStep(plan, step, baseline, approvals.get(stepKey(step.identity)) ?? new Set());
			outcomes.push(outcome);
			// A durable commit with a verification problem still stops the batch;
			// later steps must not build on a copy whose state cannot be proven.
			if (outcome.status !== "committed" || outcome.error) aborted = true;
		}
	} finally {
		releaseHubAction(plan);
	}
	const committed = outcomes.filter((item) => item.status === "committed");
	const egress = applyHubEgress(
		plan,
		outcomes,
		preRemovalAdded,
		(identity) => approvals.get(stepKey(identity))?.has("network") === true,
	);
	const notes = applyCommittedMcpApprovals(plan, committed, approvals);
	const refresh = committed.length
		? retryHubRefresh(plan.cwd, options.refresh, hubRefreshTouch(outcomes))
		: ({ status: "not-applicable", reason: "nothing committed" } as const);
	if (refresh.status === "refreshed")
		for (const outcome of committed)
			annotateVerification(outcome, plan.cwd, "post-refresh", outcome.operation === "remove");
	const off: HubOffEntry[] = [];
	const postEntries = committed.length > 0 ? listInstalledPackages(plan.cwd, { all: true }) : [];
	for (const outcome of committed) {
		if (outcome.operation === "remove" || outcome.operation === "disable") continue;
		const copy = copyOf(postEntries, outcome.identity);
		if (!copy) continue;
		const lines = inspectInstalledHubCard(copy, plan.cwd).off;
		if (lines.length > 0) off.push({ ref: outcome.identity.ref, scope: outcome.identity.scope, lines });
	}
	return summarize(plan, false, outcomes, refresh, egress, off, notes);
}

export interface HubAllowResult {
	ok: boolean;
	ref: HubRequirementRef;
	scope: PluginScope;
	allowed: HubApprovalLine[];
	off: HubApprovalLine[];
	notes: string[];
	refresh: HubRefreshResult;
}

/**
 * Turn on refused capability lines for an already-installed package copy.
 * Operator-only: refuses inside a PanCode agent shell, refuses drifted trees,
 * and never bypasses workspace trust or the foreign-import gate.
 */
export function allowHubLines(request: {
	ref: string;
	lines: ReadonlyArray<HubApprovalLine>;
	scope?: PluginScope;
	cwd?: string;
	refresh?: HubRefreshHost;
}): HubAllowResult {
	if (startedUnderPancodeAgent())
		throw new Error(
			"hub allow: package approvals are operator-only and cannot run from a PanCode agent shell, even in a relocated home; ask the operator to run it from their own terminal or /hub",
		);
	const cwd = path.resolve(request.cwd ?? process.cwd());
	const all = listInstalledPackages(cwd, { all: true, ...(request.scope ? { scope: request.scope } : {}) });
	const copy = installedCopiesNamed(all, request.ref)[0];
	if (!copy) throw new Error(`not installed: ${request.ref}`);
	const kind = copy.kind ?? "plugin";
	const ref: HubRequirementRef = `${kind}:${copy.id}`;
	if (!copy.valid || !copy.compatible)
		throw new Error(`${ref} (${copy.scope}) cannot be allowed: ${copy.diagnostics.map((d) => d.message).join("; ")}`);
	if (copy.trustBlocked)
		throw new Error(
			`${ref} (project) is not trusted for this workspace; approve it with /trust or \`pancode config trust plugins\` first`,
		);
	const requested = new Set<HubApprovalLine>(request.lines);
	const before = inspectInstalledHubCard(copy, cwd);
	const hasKind = (line: HubApprovalLine) => before.card.some((entry) => entry.kind === line);
	const allowed: HubApprovalLine[] = [];
	const notes: string[] = [];

	if (kind === "extension") {
		const grantProgram = requested.has("program") && hasKind("program");
		const grantNetwork = requested.has("network") && hasKind("network");
		const grantModel = requested.has("model") && hasKind("model");
		if (grantProgram || grantNetwork || grantModel) {
			const baseline = copy.scope === "project" ? captureProjectInstallBaseline(cwd) : null;
			const updated = recordPackageLineApprovals(
				copy,
				{
					...(grantProgram ? { program: true } : {}),
					...(grantNetwork ? { network: true } : {}),
					...(grantModel ? { model: true } : {}),
				},
				cwd,
			);
			if (baseline !== null)
				approveOperatorProjectInstall(cwd, baseline, [
					{
						id: installStateKey(copy.id, "extension"),
						contentDigest: updated.contentDigest,
						...(updated.allow ? { allow: updated.allow } : {}),
					},
				]);
			if (grantProgram) allowed.push("program");
			if (grantNetwork) allowed.push("network");
			if (grantModel) {
				allowed.push("model");
				if (copy.extension?.runtimeV2?.services?.model && !copy.record?.services?.model)
					notes.push(`assign a model with pancode extensions services ${copy.id} --model <connection>/<model>`);
			}
		}
	} else {
		const grantCredentials = requested.has("credentials") && hasKind("credentials");
		const grantServers = requested.has("servers") && hasKind("servers");
		const grantNetwork = requested.has("network") && hasKind("network");
		const hasEgress = (copy.manifest?.pancode.egressPresets?.length ?? 0) > 0;
		const hasServers = hasKind("servers");
		if (grantNetwork && hasEgress) {
			if (copy.scope === "project") {
				notes.push("project-scope plugins never modify user safety.egress.main.presets");
			} else {
				const egress = grantPluginEgressPresets(
					[{ name: copy.id, presets: copy.manifest?.pancode.egressPresets ?? [] }],
					cwd,
				);
				notes.push(egress.message);
				if (egress.status === "granted" || egress.status === "unchanged") allowed.push("network");
			}
		}
		if (hasServers && (grantServers || grantNetwork || grantCredentials)) {
			if (!copy.enabled) {
				notes.push(`enable ${ref} first before trusting its MCP servers`);
			} else {
				const res = trustPluginMcpServers({
					cwd,
					pluginId: copy.id,
					scope: copy.scope,
					...(grantServers ? {} : { existingOnly: true }),
					...(grantNetwork ? { network: true } : {}),
					...(grantCredentials ? { credentials: true } : {}),
				});
				if (!res.ok) throw new Error(res.message);
				if (grantCredentials && res.trusted.length) allowed.push("credentials");
				if (grantServers) {
					if (res.trusted.length > 0) allowed.push("servers");
					else if (copy.trust === "foreign")
						notes.push(`foreign package ${copy.id} declares no MCP servers until integrations.hub.trustProjectImports is on`);
				}
				if (grantNetwork && !allowed.includes("network") && res.trusted.length > 0) allowed.push("network");
				if (res.skipped.length > 0 && !grantServers)
					notes.push(
						`servers ${res.skipped.join(", ")} are not trusted yet; run ${hubAllowCommand(ref, ["servers"], copy.scope)}`,
					);
			}
		}
	}

	const afterCopy = listInstalledPackages(cwd, { scope: copy.scope, all: true }).find(
		(item) => item.id === copy.id && (item.kind ?? "plugin") === kind,
	);
	const off = afterCopy ? inspectInstalledHubCard(afterCopy, cwd).off : [];
	const refresh =
		allowed.length > 0
			? retryHubRefresh(cwd, request.refresh, { extensions: kind === "extension" })
			: ({ status: "not-applicable", reason: "nothing changed" } as const);
	return { ok: true, ref, scope: copy.scope, allowed, off, notes, refresh };
}

/**
 * Pinned programs follow the extension copies an apply committed: downloaded
 * after the reviewed install, pruned on an update, deleted with the last copy.
 * The writers hold scope locks and run synchronously, so this runs after them.
 */
export async function syncHubExtensionBinaries(
	apply: HubApplyResult,
	cwd: string,
	onProgress?: (message: string) => void,
): Promise<ExtensionBinaryFailure[]> {
	const ids = new Set(
		apply.outcomes
			.filter((outcome) => outcome.status === "committed" && outcome.identity.kind === "extension")
			.map((outcome) => outcome.identity.name),
	);
	const failures: ExtensionBinaryFailure[] = [];
	for (const id of ids) failures.push(...(await syncExtensionBinaries(id, cwd, onProgress ? { onProgress } : {})));
	return failures;
}

function summarize(
	plan: HubActionPlan,
	dryRun: boolean,
	outcomes: HubStepOutcome[],
	refresh: HubRefreshResult,
	egress?: HubEgressOutcome,
	off?: HubOffEntry[],
	notes?: string[],
): HubApplyResult {
	return {
		planId: plan.id,
		dryRun,
		outcomes,
		committed: outcomes.filter((item) => item.status === "committed").length,
		failed: outcomes.filter((item) => item.status === "failed").length,
		unattempted: outcomes.filter((item) => item.status === "unattempted").length,
		refresh,
		...(egress ? { egress } : {}),
		...(off?.length ? { off } : {}),
		...(notes?.length ? { notes } : {}),
	};
}

/** Refresh only. Never reinstalls or removes; safe after a partial batch or a failed refresh. */
export function retryHubRefresh(
	cwd: string,
	refresh?: HubRefreshHost,
	touched: HubRefreshTouch = { extensions: false },
): HubRefreshResult {
	if (!refresh)
		return {
			status: "not-applicable",
			reason: touched.extensions
				? "no active session in this process; run /reload in the running TUI to load the extension and its hooks"
				: "no active session in this process; use /reload hub in the running TUI",
		};
	try {
		return refresh(cwd, touched);
	} catch (error) {
		return { status: "failed", error: error instanceof Error ? error.message : String(error) };
	}
}

/** The typed kind of an import: the applied install record when published, else the reviewed manifest bytes. */
function importedKind(plan: HubImportPlan, result: HubImportApplyResult, name: string): HubEntryKind {
	if (result.published) {
		try {
			const saved = readPluginInstallRecord(name, { cwd: plan.cwd, scope: plan.scope });
			if (saved?.kind) return saved.kind;
		} catch {
			// Fall through to the reviewed bytes.
		}
	}
	try {
		const manifest = plan.files?.["plugin.json"];
		const parsed = manifest ? (JSON.parse(manifest) as { extensions?: Record<string, { kind?: unknown }> }) : undefined;
		const kind = parsed?.extensions?.["dev.pancode"]?.kind;
		if (isHubKind(kind)) return kind;
	} catch {
		// Unreadable review bytes: portable default.
	}
	return "plugin";
}

/** Read-only projection of an explicit import into the shared outcome shape. Trust stays foreign; nothing re-runs. */
export function hubImportOutcome(plan: HubImportPlan, result: HubImportApplyResult): HubStepOutcome {
	const name = result.installed ?? plan.id ?? path.basename(plan.source.root);
	const identity = identityOf(importedKind(plan, result, name), name, plan.scope);
	if (!result.published)
		return {
			status: "failed",
			operation: "install",
			identity,
			diagnostics: result.diagnostics,
			error: {
				code: "refused",
				message: result.diagnostics.join("; ") || "import not published",
				next: nextFor("refused"),
			},
		};
	const outcome: HubStepOutcome = {
		status: "committed",
		operation: "install",
		identity,
		imported: true,
		...(plan.destination ? { destination: plan.destination } : {}),
		diagnostics: [
			...result.diagnostics,
			result.admission.gateEnabled === true
				? `imported content keeps its outside origin, and ${result.admission.gate} is on`
				: result.admission.gateEnabled === false
					? `imported content keeps its outside origin, and ${result.admission.gate} is off, so it does not load yet`
					: `imported content keeps its outside origin; it loads only while ${result.admission.gate} is on`,
		],
	};
	annotateVerification(outcome, plan.cwd, "pre-refresh", false);
	return outcome;
}
