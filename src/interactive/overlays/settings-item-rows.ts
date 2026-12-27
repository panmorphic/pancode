// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { getAtPath } from "../../core/session-routing.js";
import type { SettingsAreaId as SettingsSectionId } from "../../core/settings-areas.js";
import { settingsPlacementForRow } from "../../core/settings-areas.js";
/** Row primitives the item builder composes: setting items, group headers, connection calls to action, and the common controls. */
import type { SettingControl } from "../../core/settings-controls.js";
import {
	applyControlValue,
	controlInstructions,
	formatControlValue,
	refusedValueText,
	settingsPathForRow,
} from "../../core/settings-controls.js";
import type { SettingsCopyRowId } from "../../core/settings-copy.js";
import { SETTINGS_COPY } from "../../core/settings-copy.js";
import type { SettingsLeafPath } from "../../core/settings-schema.js";
import { settingsChangeKind, settingsLeaf } from "../../core/settings-schema.js";
import { settingValueMeaning } from "../../core/views/setting-value-words.js";
import { settingsRuntimeFacts } from "../../domains/providers/settings-facts.js";
import { Input } from "../../engine/tui.js";
import { GLYPH, pancodeTheme } from "../theme/index.js";
import {
	cycleAffordance,
	defaultValueFor,
	type EditableSettingId,
	type EntrySettingId,
	type GroupHeaderId,
	type SettingSubmenuBuilder,
	type SettingsCenterItem,
	type SettingsPresentationKind,
	type SettingsValueSegment,
	scopeForId,
	sectionForSetting,
} from "./settings-center-model.js";
import { DRAFT_EDITOR_KEYS, joinNotes, keepDraftOnEscape, keptSettingDrafts } from "./settings-editors.js";
import { formatSettingsValue } from "./settings-presentation.js";
import { type ChoiceItem, SubmenuWrapper } from "./settings-submenus.js";
import { chooseOrCustomize } from "./settings-value-picker.js";

interface SettingItemOptions {
	values?: readonly string[];
	submenu?: SettingSubmenuBuilder;
	affordance?: string;
	readOnly?: boolean;
	presentationKind?: SettingsPresentationKind;
	valueSegments?: readonly SettingsValueSegment[];
	label?: string;
	description?: string;
	help?: string;
	editValue?: string;
}

function hasSettingMetadata(id: EditableSettingId): id is SettingsLeafPath | SettingsCopyRowId {
	return Object.hasOwn(SETTINGS_COPY, id);
}

function leafValues(id: EditableSettingId): readonly string[] | undefined {
	const leaf = settingsLeaf(id);
	if (!leaf) return undefined;
	if (leaf.check.type === "enum") return leaf.shown ?? leaf.check.choices;
	if (leaf.check.type === "bool") return leaf.shown ?? ["true", "false"];
	return undefined;
}

export function settingItem(
	id: SettingsLeafPath | SettingsCopyRowId,
	currentValue: string,
	options: SettingItemOptions,
): SettingsCenterItem;
export function settingItem(
	id: EntrySettingId,
	currentValue: string,
	options: SettingItemOptions & Pick<SettingsCenterItem, "label" | "description">,
): SettingsCenterItem;
export function settingItem(
	id: EditableSettingId,
	currentValue: string,
	options: SettingItemOptions,
): SettingsCenterItem {
	const copy = hasSettingMetadata(id) ? SETTINGS_COPY[id] : undefined;
	const values =
		options.values ??
		(options.affordance === undefined && options.submenu === undefined && !options.readOnly ? leafValues(id) : undefined);
	const item: SettingsCenterItem = {
		id,
		label: options.label ?? copy?.row?.label ?? copy?.label ?? id,
		currentValue,
		description: options.description ?? copy?.row?.description ?? copy?.description ?? "",
		section: sectionForSetting(id),
		configPath: settingsPathForRow(id),
		affordance:
			options.affordance === "opens picker"
				? "Enter to choose"
				: (options.affordance ?? (values ? cycleAffordance() : "Enter to edit")),
		scope: scopeForId(id),
		readOnly: options.readOnly ?? false,
		presentationKind: options.presentationKind ?? (options.readOnly ? "read-only-fact" : "setting"),
		valueSegments: options.valueSegments ?? [{ text: currentValue, tone: "neutral" }],
	};
	const help = options.help ?? copy?.help;
	if (help) item.help = help;
	if (options.editValue !== undefined) item.editValue = options.editValue;
	const valueHelp = copy?.values;
	if (valueHelp) item.valueHelp = valueHelp;
	const def = defaultValueFor(id);
	if (def !== undefined) item.defaultValue = def;
	if (values) item.values = [...values];
	if (options.submenu) item.submenu = options.submenu;
	return item;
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
	return {
		id: "connections.add-cta",
		label: "Add a connection",
		currentValue: "Open connection wizard",
		description: "Add a connection without leaving the TUI. Review and save its runtime, credentials, URL and model.",
		section: "models",
		configPath: "connections.add-cta",
		affordance: "Enter: open connection wizard",
		scope: "live",
		readOnly: false,
		presentationKind: "action",
		valueSegments: [{ text: "Open connection wizard", tone: "neutral" }],
	};
}

export function connectionUrlCta(): SettingsCenterItem {
	return {
		id: "connections.url-cta",
		label: "Connect by URL",
		currentValue: "Enter an endpoint URL",
		description:
			"Connect a model server or API by its URL: PanCode reads its model list, asks for a key only when the endpoint needs one, and uses the model you choose for chat.",
		section: "models",
		configPath: "connections.url-cta",
		affordance: "Enter: connect by URL",
		scope: "live",
		readOnly: false,
		presentationKind: "action",
		valueSegments: [{ text: "Enter an endpoint URL", tone: "neutral" }],
	};
}

function controlValueSubmenu(control: SettingControl, live: () => Readonly<PancodeSettings>): SettingSubmenuBuilder {
	return (current, done) => {
		const theme = pancodeTheme();
		const raw = getAtPath(DEFAULT_SETTINGS, control.path);
		const shipped = raw == null ? "" : Array.isArray(raw) ? raw.join(", ") : formatControlValue(raw, control.path);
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

export function commonControlItem(control: SettingControl, live: () => Readonly<PancodeSettings>): SettingsCenterItem {
	const id = `setting.${control.path}` as const;
	return {
		id,
		label: control.label,
		description: control.description,
		...(control.help ? { help: control.help } : {}),
		...(control.valueHelp ? { valueHelp: control.valueHelp } : {}),
		section: settingsPlacementForRow(id, control.path).area,
		configPath: control.path,
		currentValue: "",
		affordance: control.readOnly ? "Managed by its confirmation flow" : "Enter to choose",
		scope: settingsChangeKind(control.path) === "restartRequired" ? "restart" : "live",
		defaultValue: formatControlValue(getAtPath(DEFAULT_SETTINGS, control.path), control.path),
		readOnly: control.readOnly,
		presentationKind: "setting",
		valueSegments: [],
		...(control.choices || control.kind === "boolean"
			? { values: [...(control.choices ?? ["true", "false"])] }
			: { submenu: controlValueSubmenu(control, live) }),
	};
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
