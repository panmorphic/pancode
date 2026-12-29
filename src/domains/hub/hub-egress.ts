// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Plugin-declared egress presets across the hub lifecycle.
 *
 * A plugin manifest may request built-in egress preset names only
 * (`extensions["dev.pancode"].egressPresets`). They are reviewed on the unified
 * install card's `network` line; apply adds them to `safety.egress.main.presets`
 * in XDG user settings only after explicit operator approval and never from
 * project scope. Workers' egress is never touched. Disable and remove transfer
 * ownership to surviving declaring plugins and remove only presets this plugin added.
 */
import { readSettings, updateSettings } from "../../core/config.js";
import { egressPresetOrigins } from "../../core/sandbox/egress/policy.js";
import type { EgressPresetName } from "../../core/sandbox/types.js";
import {
	type HubRequirementRef,
	packageNamespace as hubNamespace,
	type InstalledPlugin,
	listInstalledPlugins,
	readPluginInstallRecord,
	readPluginManifest,
	recordPluginEgressPresetsAdded,
} from "../plugins/index.js";
import type { HubActionPlan, HubItemIdentity, HubPlanStep, HubStepOutcome, HubStepReview } from "./hub-actions.js";

/** One built-in egress preset with the exact host:port origins it grants. */
export interface HubEgressPresetEntry {
	preset: EgressPresetName;
	origins: string[];
}

export interface HubKeptEgressPreset extends HubEgressPresetEntry {
	reason: "already-granted" | "declared-by-plugin" | "operator-set";
	by?: HubRequirementRef[];
}

export interface HubEgressPlan {
	action: "add" | "remove" | "none" | "project-ignored";
	presets: HubEgressPresetEntry[];
	kept: HubKeptEgressPreset[];
	plugins: HubRequirementRef[];
}

export interface HubEgressOutcome {
	status: "granted" | "removed" | "declined" | "project-ignored" | "unchanged" | "failed";
	changed: HubEgressPresetEntry[];
	notApplied: HubEgressPresetEntry[];
	kept: HubKeptEgressPreset[];
	message: string;
	error?: string;
}

const presetEntry = (preset: EgressPresetName): HubEgressPresetEntry => ({
	preset,
	origins: [...egressPresetOrigins(preset)],
});

const presetEntries = (presets: ReadonlyArray<EgressPresetName>): HubEgressPresetEntry[] =>
	[...new Set(presets)].map(presetEntry);

function egressOutcome(
	status: HubEgressOutcome["status"],
	message: string,
	fields: Partial<Pick<HubEgressOutcome, "changed" | "notApplied" | "kept" | "error">> = {},
): HubEgressOutcome {
	return {
		status,
		changed: fields.changed ?? [],
		notApplied: fields.notApplied ?? [],
		kept: fields.kept ?? [],
		message,
		...(fields.error !== undefined ? { error: fields.error } : {}),
	};
}

const hubRefOf = (plugin: Pick<InstalledPlugin, "id" | "kind">): HubRequirementRef =>
	`${plugin.kind ?? "plugin"}:${plugin.id}`;

const keptByPeers = (preset: EgressPresetName, peers: ReadonlyArray<InstalledPlugin>): HubKeptEgressPreset => ({
	...presetEntry(preset),
	reason: "declared-by-plugin",
	by: peers.map(hubRefOf),
});

export function formatEgressPresetList(entries: ReadonlyArray<HubEgressPresetEntry>): string {
	return entries.map((entry) => `${entry.preset} (${entry.origins.join(", ")})`).join("; ");
}

/** Egress presets declared by one step's staged or installed manifest, with exact origins. */
export function reviewStepEgressPresets(
	step: HubPlanStep,
	sourceRoot: string | undefined,
	installed: ReadonlyArray<InstalledPlugin>,
): HubEgressPresetEntry[] | undefined {
	if (step.refusal || step.identity.kind === "extension") return undefined;
	const declared =
		step.operation === "install" || step.operation === "update"
			? sourceRoot
				? readPluginManifest(sourceRoot).manifest?.pancode.egressPresets
				: undefined
			: installed.find(
					(item) =>
						item.id === step.identity.name &&
						(item.kind ?? "plugin") === step.identity.kind &&
						item.scope === step.identity.scope,
				)?.manifest?.pancode.egressPresets;
	return declared?.length ? presetEntries(declared) : undefined;
}

export function readUserMainEgressPresets(diagnostics?: string[]): Set<EgressPresetName> | null {
	try {
		return new Set(readSettings().safety.egress.main.presets);
	} catch (error) {
		diagnostics?.push(
			`user settings could not be read for egress presets: ${error instanceof Error ? error.message : String(error)}`,
		);
		return null;
	}
}

function readAddedPresets(name: string, cwd: string): EgressPresetName[] {
	try {
		return [...(readPluginInstallRecord(name, { cwd, scope: "user" })?.egressPresetsAdded ?? [])];
	} catch {
		return []; // Unreadable record claims no owned presets.
	}
}

function otherEnabledUserPluginsByPreset(
	installed: ReadonlyArray<InstalledPlugin>,
	excluding: HubItemIdentity,
): Map<EgressPresetName, InstalledPlugin[]> {
	const map = new Map<EgressPresetName, InstalledPlugin[]>();
	for (const item of installed) {
		if (item.scope !== "user" || !item.enabled || !item.valid || !item.compatible) continue;
		if (item.id === excluding.name && hubNamespace(item.kind) === hubNamespace(excluding.kind)) continue;
		for (const preset of item.manifest?.pancode.egressPresets ?? []) map.set(preset, [...(map.get(preset) ?? []), item]);
	}
	return map;
}

function keptReasonSummary(kept: ReadonlyArray<HubKeptEgressPreset>): string {
	return kept
		.map((entry) => {
			const label = `${entry.preset} (${entry.origins.join(", ")})`;
			if (entry.reason === "declared-by-plugin" && entry.by?.length)
				return `${label} (still declared by ${entry.by.join(", ")})`;
			return `${label} (${entry.reason === "operator-set" ? "set by operator" : "already granted"})`;
		})
		.join("; ");
}

/** Plan the user-settings egress preset change for a reviewed hub plan. */
export function planHubEgress(input: {
	cwd: string;
	steps: ReadonlyArray<HubPlanStep>;
	reviews: ReadonlyArray<HubStepReview>;
	installed: ReadonlyArray<InstalledPlugin>;
	diagnostics: string[];
}): HubEgressPlan | undefined {
	const reviewFor = (step: HubPlanStep) =>
		input.reviews.find((item) => item.ref === step.identity.ref && item.scope === step.identity.scope);
	const activeSteps = input.steps.filter((step) => !step.refusal && step.identity.kind !== "extension");
	if (activeSteps.length === 0) return undefined;

	const grantSteps = activeSteps.filter((step) => {
		if ((reviewFor(step)?.egressPresets?.length ?? 0) === 0) return false;
		if (step.operation === "install" || step.operation === "enable") return true;
		if (step.operation !== "update") return false;
		// Updating a disabled copy keeps it disabled, so it must not request egress grants until enabled.
		const copy = input.installed.find(
			(item) =>
				item.id === step.identity.name &&
				hubNamespace(item.kind) === hubNamespace(step.identity.kind) &&
				item.scope === step.identity.scope,
		);
		return copy?.enabled !== false;
	});
	if (grantSteps.length > 0) {
		const plugins = grantSteps.map((step) => step.identity.ref);
		const entries = presetEntries(
			grantSteps.flatMap((step) => reviewFor(step)?.egressPresets?.map((e) => e.preset) ?? []),
		);
		if (grantSteps.every((step) => step.identity.scope === "project"))
			return { action: "project-ignored", presets: entries, kept: [], plugins };
		const userEntries = presetEntries(
			grantSteps
				.filter((step) => step.identity.scope === "user")
				.flatMap((step) => reviewFor(step)?.egressPresets?.map((e) => e.preset) ?? []),
		);
		const current = readUserMainEgressPresets(input.diagnostics);
		if (current === null) return undefined;
		const missing = userEntries.filter((entry) => !current.has(entry.preset));
		const kept: HubKeptEgressPreset[] = userEntries
			.filter((entry) => current.has(entry.preset))
			.map((entry) => ({ ...entry, reason: "already-granted" }));
		return { action: missing.length > 0 ? "add" : "none", presets: missing, kept, plugins };
	}

	const revokeStep = activeSteps.find((step) => step.operation === "disable" || step.operation === "remove");
	if (revokeStep?.identity.scope !== "user") return undefined;
	const addedByPlugin = readAddedPresets(revokeStep.identity.name, input.cwd);
	const declaredByPlugin = reviewFor(revokeStep)?.egressPresets?.map((e) => e.preset) ?? [];
	if (addedByPlugin.length === 0 && declaredByPlugin.length === 0) return undefined;

	const current = readUserMainEgressPresets(input.diagnostics);
	if (current === null) return undefined;
	const otherDeclaring = otherEnabledUserPluginsByPreset(input.installed, revokeStep.identity);
	const toRemove: HubEgressPresetEntry[] = [];
	const kept: HubKeptEgressPreset[] = [];
	const addedSet = new Set(addedByPlugin);

	for (const preset of addedByPlugin) {
		if (!current.has(preset)) continue;
		const others = otherDeclaring.get(preset);
		if (others?.length) kept.push(keptByPeers(preset, others));
		else toRemove.push(presetEntry(preset));
	}
	for (const preset of declaredByPlugin) {
		if (addedSet.has(preset) || !current.has(preset)) continue;
		const others = otherDeclaring.get(preset);
		kept.push(others?.length ? keptByPeers(preset, others) : { ...presetEntry(preset), reason: "operator-set" });
	}
	if (toRemove.length === 0 && kept.length === 0) return undefined;
	return {
		action: toRemove.length > 0 ? "remove" : "none",
		presets: toRemove,
		kept,
		plugins: [revokeStep.identity.ref],
	};
}

/** Snapshot plugin-added egress presets before `remove` deletes the install record. */
export function capturePreRemovalEgressAdded(plan: HubActionPlan): Map<HubRequirementRef, EgressPresetName[]> {
	const captured = new Map<HubRequirementRef, EgressPresetName[]>();
	for (const step of plan.steps) {
		if (
			step.refusal ||
			step.identity.scope !== "user" ||
			step.identity.kind === "extension" ||
			(step.operation !== "disable" && step.operation !== "remove")
		)
			continue;
		const added = readAddedPresets(step.identity.name, plan.cwd);
		if (added.length > 0) captured.set(step.identity.ref, added);
	}
	return captured;
}

/** Add missing user-settings egress presets for one or more user-scope plugins and record ownership. */
export function grantPluginEgressPresets(
	owners: ReadonlyArray<{ name: string; presets: ReadonlyArray<EgressPresetName> }>,
	cwd: string,
	kept: ReadonlyArray<HubKeptEgressPreset> = [],
): HubEgressOutcome {
	const requested = [...new Set(owners.flatMap((owner) => owner.presets))];
	const eligibleEntries = presetEntries(requested);
	let actuallyAdded: EgressPresetName[] = [];
	try {
		updateSettings((settings) => {
			const existing = new Set(settings.safety.egress.main.presets);
			actuallyAdded = requested.filter((preset) => !existing.has(preset));
			if (actuallyAdded.length > 0)
				settings.safety.egress.main.presets = [...settings.safety.egress.main.presets, ...actuallyAdded];
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return egressOutcome(
			"failed",
			`User settings could not be updated for ${formatEgressPresetList(eligibleEntries)}: ${detail}`,
			{ notApplied: eligibleEntries, kept: [...kept], error: detail },
		);
	}
	const addedSet = new Set(actuallyAdded);
	for (const owner of owners) {
		const owned = owner.presets.filter((preset) => addedSet.has(preset));
		if (owned.length === 0) continue;
		recordPluginEgressPresetsAdded(owner.name, "user", [...readAddedPresets(owner.name, cwd), ...owned], cwd);
	}
	const changed = presetEntries(actuallyAdded);
	if (changed.length === 0) {
		return egressOutcome(
			"unchanged",
			`Egress presets already granted in safety.egress.main.presets: ${formatEgressPresetList(eligibleEntries)}.`,
			{ kept: eligibleEntries.map((entry) => ({ ...entry, reason: "already-granted" })) },
		);
	}
	return egressOutcome("granted", `Added ${formatEgressPresetList(changed)} to safety.egress.main.presets.`, {
		changed,
		kept: [...kept],
	});
}

function applyRevokeEgress(
	plan: HubActionPlan,
	egressPlan: HubEgressPlan,
	committed: ReadonlyArray<HubStepOutcome>,
	preRemovalAdded: ReadonlyMap<HubRequirementRef, EgressPresetName[]>,
	allowed: boolean,
): HubEgressOutcome | undefined {
	const revokeOutcome = committed.find(
		(outcome) =>
			outcome.identity.scope === "user" &&
			outcome.identity.kind !== "extension" &&
			(outcome.operation === "disable" || outcome.operation === "remove"),
	);
	if (!revokeOutcome) return undefined;

	const addedByPlugin = preRemovalAdded.get(revokeOutcome.identity.ref) ?? [];
	const surviving = listInstalledPlugins(plan.cwd, { scope: "user", all: true });
	const otherDeclaring = otherEnabledUserPluginsByPreset(surviving, revokeOutcome.identity);

	// Transfer plugin-added provenance to a surviving enabled plugin that still declares
	// the preset so removing that last plugin later still knows a plugin originally added it.
	const transferred = new Set<EgressPresetName>();
	for (const preset of addedByPlugin) {
		const nextOwner = otherDeclaring.get(preset)?.[0];
		if (!nextOwner) continue;
		transferred.add(preset);
		const existing = readAddedPresets(nextOwner.id, plan.cwd);
		if (!existing.includes(preset)) recordPluginEgressPresetsAdded(nextOwner.id, "user", [...existing, preset], plan.cwd);
	}

	const current = readUserMainEgressPresets();
	const removable = addedByPlugin.filter(
		(preset) => !transferred.has(preset) && (current === null || current.has(preset)),
	);
	const removableEntries = presetEntries(removable);
	const keptByPreset = new Map<EgressPresetName, HubKeptEgressPreset>();
	for (const item of egressPlan.kept) {
		const liveOthers = otherDeclaring.get(item.preset);
		keptByPreset.set(item.preset, liveOthers?.length ? keptByPeers(item.preset, liveOthers) : item);
	}
	for (const preset of transferred) {
		if (keptByPreset.has(preset)) continue;
		const liveOthers = otherDeclaring.get(preset);
		if (liveOthers?.length) keptByPreset.set(preset, keptByPeers(preset, liveOthers));
	}
	const keptLive = [...keptByPreset.values()];
	const updateDisabledRecord = (presets: ReadonlyArray<EgressPresetName>) => {
		if (revokeOutcome.operation === "disable")
			recordPluginEgressPresetsAdded(revokeOutcome.identity.name, "user", presets, plan.cwd);
	};

	if (removableEntries.length === 0) {
		if (transferred.size > 0) updateDisabledRecord(addedByPlugin.filter((preset) => !transferred.has(preset)));
		return egressOutcome(
			"unchanged",
			keptLive.length > 0
				? `Kept safety.egress.main.presets: ${keptReasonSummary(keptLive)}.`
				: "No egress presets needed removal.",
			{ kept: keptLive },
		);
	}
	if (!allowed) {
		updateDisabledRecord(transferred.size > 0 ? addedByPlugin.filter((preset) => !transferred.has(preset)) : []);
		return egressOutcome("declined", `Kept ${formatEgressPresetList(removableEntries)} in safety.egress.main.presets.`, {
			notApplied: removableEntries,
			kept: keptLive,
		});
	}

	let actuallyRemoved: EgressPresetName[] = [];
	try {
		updateSettings((settings) => {
			const removeSet = new Set(removable);
			actuallyRemoved = settings.safety.egress.main.presets.filter((preset) => removeSet.has(preset));
			if (actuallyRemoved.length > 0)
				settings.safety.egress.main.presets = settings.safety.egress.main.presets.filter(
					(preset) => !removeSet.has(preset),
				);
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return egressOutcome(
			"failed",
			`Plugin committed, but user settings could not be updated to remove ${formatEgressPresetList(removableEntries)}: ${detail}`,
			{ notApplied: removableEntries, kept: keptLive, error: detail },
		);
	}
	updateDisabledRecord([]);
	const changed = presetEntries(actuallyRemoved);
	return egressOutcome(
		changed.length > 0 ? "removed" : "unchanged",
		changed.length > 0
			? `Removed ${formatEgressPresetList(changed)} from safety.egress.main.presets.${keptLive.length > 0 ? ` Kept: ${keptReasonSummary(keptLive)}.` : ""}`
			: "No egress presets needed removal.",
		{ changed, kept: keptLive },
	);
}

/**
 * Apply the planned user-settings egress preset change after plugin steps commit.
 * Never mutates user settings for project-scope plans or without explicit approval.
 */
export function applyHubEgress(
	plan: HubActionPlan,
	outcomes: ReadonlyArray<HubStepOutcome>,
	preRemovalAdded: ReadonlyMap<HubRequirementRef, EgressPresetName[]>,
	allowed: (identity: HubItemIdentity) => boolean,
): HubEgressOutcome | undefined {
	const egressPlan = plan.egress;
	if (!egressPlan) return undefined;
	const committed = outcomes.filter((outcome) => outcome.status === "committed" && !outcome.error);
	if (committed.length === 0) return undefined;
	if (egressPlan.action === "project-ignored")
		return egressOutcome(
			"project-ignored",
			`Project-scope plugins never modify user settings; egress presets were not granted: ${formatEgressPresetList(egressPlan.presets)}.`,
			{ notApplied: egressPlan.presets },
		);
	if (plan.request.operation === "disable" || plan.request.operation === "remove")
		return applyRevokeEgress(
			plan,
			egressPlan,
			committed,
			preRemovalAdded,
			committed.some((item) => allowed(item.identity)),
		);

	const committedUserGrant = committed.filter(
		(outcome) =>
			outcome.identity.scope === "user" &&
			outcome.identity.kind !== "extension" &&
			(outcome.operation === "install" || outcome.operation === "update" || outcome.operation === "enable"),
	);
	const owners = committedUserGrant
		.map((outcome) => ({
			name: outcome.identity.name,
			allowed: allowed(outcome.identity),
			presets:
				plan.reviews
					?.find((item) => item.ref === outcome.identity.ref && item.scope === outcome.identity.scope)
					?.egressPresets?.map((entry) => entry.preset) ?? [],
		}))
		.filter((owner) => owner.presets.length > 0);
	if (owners.length === 0) return undefined;
	if (egressPlan.action === "none")
		return egressOutcome(
			"unchanged",
			`Egress presets already granted in safety.egress.main.presets: ${formatEgressPresetList(egressPlan.kept)}.`,
			{ kept: egressPlan.kept },
		);
	const missing = new Set(egressPlan.presets.map((entry) => entry.preset));
	const eligible = owners
		.map((owner) => ({ ...owner, presets: owner.presets.filter((preset) => missing.has(preset)) }))
		.filter((owner) => owner.presets.length > 0);
	if (eligible.length === 0) return undefined;
	const approved = eligible.filter((owner) => owner.allowed);
	if (!approved.length) {
		const notApplied = presetEntries(eligible.flatMap((owner) => owner.presets));
		return egressOutcome("declined", `Egress presets stayed off: ${formatEgressPresetList(notApplied)}.`, {
			notApplied,
			kept: egressPlan.kept,
		});
	}
	return grantPluginEgressPresets(approved, plan.cwd, egressPlan.kept);
}
