// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { getAtPath } from "../../core/session-routing.js";
import type { SettingsAreaId as SettingsSectionId } from "../../core/settings-areas.js";
import { settingsPlacementForPath } from "../../core/settings-areas.js";
/** Row primitives the item builder composes: setting rows, entry rows, group headers and connection calls to action. */
import type { SettingControl } from "../../core/settings-controls.js";
import {
	applyControlValue,
	controlInstructions,
	formatControlValue,
	hasRedactedControlCredentials,
	refusedValueText,
	settingInactiveNote,
} from "../../core/settings-controls.js";
import type { SettingsLeafPath } from "../../core/settings-schema.js";
import { settingsLeaf } from "../../core/settings-schema.js";
import { settingValueMeaning } from "../../core/views/setting-value-words.js";
import { settingsRuntimeFacts } from "../../domains/providers/settings-facts.js";
import { Input } from "../../engine/tui.js";
import { GLYPH, pancodeTheme } from "../theme/index.js";
import {
	type EntryRowId,
	type GroupHeaderId,
	type SettingSubmenuBuilder,
	type SettingsCenterItem,
	scopeForPath,
} from "./settings-center-model.js";
import { DRAFT_EDITOR_KEYS, joinNotes, keepDraftOnEscape, keptSettingDrafts } from "./settings-editors.js";
import { formatSettingsValue } from "./settings-presentation.js";
import { type ChoiceItem, SubmenuWrapper } from "./settings-submenus.js";
import { chooseOrCustomize } from "./settings-value-picker.js";

type EntryRowOptions = Pick<SettingsCenterItem, "label" | "description" | "affordance" | "presentationKind"> &
	Partial<Pick<SettingsCenterItem, "help" | "readOnly" | "submenu" | "valueSegments">>;

/** A row that is not one setting: a connection, a host, an endpoint, an action or a fact. */
export function entryRow(id: EntryRowId, currentValue: string, options: EntryRowOptions): SettingsCenterItem {
	return {
		id,
		currentValue,
		section: settingsPlacementForPath(id).area,
		configPath: id,
		scope: scopeForPath(id),
		readOnly: false,
		valueSegments: [{ text: currentValue, tone: "neutral" }],
		...options,
	};
}

/**
 * A heading row that names the block of settings under it. The id carries the
 * section it belongs to, so one builder serves every section that groups its
 * rows rather than a near-duplicate per section.
 */
export function groupHeader(
	id: GroupHeaderId,
	section: SettingsSectionId,
	label: string,
	description: string,
): SettingsCenterItem {
	return {
		id,
		label,
		currentValue: "",
		description,
		section,
		configPath: id,
		affordance: "group heading",
		scope: "live",
		readOnly: true,
		presentationKind: "group-header",
		valueSegments: [],
	};
}

export function connectionAddCta(): SettingsCenterItem {
	return entryRow("connections.add-cta", "Open connection wizard", {
		label: "Add a connection",
		description: "Add a connection without leaving the TUI. Review and save its runtime, credentials, URL and model.",
		affordance: "Enter: open connection wizard",
		presentationKind: "action",
	});
}

export function connectionUrlCta(): SettingsCenterItem {
	return entryRow("connections.url-cta", "Enter an endpoint URL", {
		label: "Connect by URL",
		description:
			"Connect a model server or API by its URL: PanCode reads its model list, asks for a key only when the endpoint needs one, and uses the model you choose for chat.",
		affordance: "Enter: connect by URL",
		presentationKind: "action",
	});
}

function controlValueSubmenu(control: SettingControl, live: () => Readonly<PancodeSettings>): SettingSubmenuBuilder {
	return (current, done) => {
		const theme = pancodeTheme();
		const shipped = editText(control, getAtPath(DEFAULT_SETTINGS, control.path));
		const presets = control.presets ? [...control.presets] : [];
		if (!presets.includes(shipped)) presets.push(shipped);
		const baseSet = new Set(presets);
		const isCustomCurrent = !baseSet.has(current);
		const values = isCustomCurrent ? [...baseSet, current] : [...baseSet];
		const choices: ChoiceItem[] = values.map((value) => {
			const description = settingValueMeaning(control.path, value, control.valueHelp, control);
			const meta = value === shipped ? "Default" : value === current && isCustomCurrent ? "Your value" : undefined;
			return {
				value,
				label: formatSettingsValue(control.path, value || (control.kind === "list" ? "(none)" : "(automatic)")),
				...(description ? { description } : {}),
				...(meta ? { meta } : {}),
				...(value === current ? { mark: theme.fg("selectedOption", GLYPH.ok) } : {}),
			};
		});
		return chooseOrCustomize(control.label, control.description, choices, current, done, (finish, replace) => {
			const input = new Input();
			input.focused = true;
			const restored = keepDraftOnEscape(`control:${control.path}`, input, current, finish);
			if (replace) input.setValue("");
			const wrapper = new SubmenuWrapper(
				control.label,
				input,
				DRAFT_EDITOR_KEYS("review"),
				joinNotes(replace ? undefined : restored, controlInstructions(control, "settings")),
			);
			input.onSubmit = (value) => {
				try {
					applyControlValue(structuredClone(live()), control.path, value, settingsRuntimeFacts());
					keptSettingDrafts.delete(`control:${control.path}`);
					finish(value);
				} catch (error) {
					wrapper.setProblem(refusedValueText(error, control.label));
				}
			};
			return wrapper;
		});
	};
}

/** What the setting's editor opens with: nothing for no value or one that carries credentials. */
function editText({ kind, path }: SettingControl, value: unknown): string {
	if (value == null || hasRedactedControlCredentials(path, value)) return "";
	return kind === "list" ? (value as string[]).join(", ") : formatControlValue(value, path);
}

/** Lists whose row names their entries; every other collection is counted. */
const NAMED_LISTS: ReadonlySet<string> = new Set(["chat.modelPicker.cycleSet", "integrations.providerPackages"]);

function rowValue(path: string, value: unknown): string {
	return NAMED_LISTS.has(path) && Array.isArray(value) ? value.join(", ") || "(none)" : formatControlValue(value, path);
}

/** One setting's row, generated from its control. */
export function settingRow(
	control: SettingControl,
	settings: Readonly<PancodeSettings>,
	live: () => Readonly<PancodeSettings>,
): SettingsCenterItem {
	const { path } = control;
	const value = getAtPath(settings, path);
	const values =
		control.choices ?? (control.kind === "boolean" ? (settingsLeaf(path)?.shown ?? ["true", "false"]) : null);
	const notes = [
		settingInactiveNote(path, settings, settingsRuntimeFacts()),
		path === "safety.autonomy" ? yoloAcceptanceNote(settings) : null,
	];
	return {
		id: path as SettingsLeafPath,
		label: control.label,
		description: [control.description, ...notes].filter(Boolean).join(" "),
		...(control.help ? { help: control.help } : {}),
		...(control.valueHelp ? { valueHelp: control.valueHelp } : {}),
		section: settingsPlacementForPath(path).area,
		configPath: path,
		currentValue: rowValue(path, value),
		editValue: editText(control, value),
		affordance: "Enter to choose",
		scope: scopeForPath(path),
		defaultValue: rowValue(path, getAtPath(DEFAULT_SETTINGS, path)),
		readOnly: false,
		presentationKind: "setting",
		valueSegments: [],
		...(values ? { values: [...values] } : { submenu: controlValueSubmenu(control, live) }),
	};
}

/** The acceptance records have no row; the autonomy row says what they hold. */
function yoloAcceptanceNote({ safety }: Readonly<PancodeSettings>): string {
	return `YOLO is ${safety.yoloAccepted ? "accepted" : "not yet accepted"}; unconfined YOLO is ${safety.yoloUnconfinedAccepted ? "accepted" : "not accepted"}.`;
}

export function maintenanceRows(): SettingsCenterItem[] {
	return [
		{
			id: "maintenance.diagnostics" as const,
			label: "Check setup",
			currentValue: "runs /doctor",
			description: "Close settings and run the doctor: version, directories, connections and settings problems.",
		},
		{
			id: "maintenance.editor" as const,
			label: "Edit settings file",
			currentValue: "opens $EDITOR",
			description:
				"Open your settings file or this project's in your editor. Every setting is there, including ones with no row here. The draft is checked before it is saved.",
		},
	].map((row) => ({
		...row,
		configPath: row.id,
		valueSegments: [],
		section: "advanced",
		affordance: "Enter to run",
		scope: "live",
		readOnly: false,
		presentationKind: "status",
	}));
}
