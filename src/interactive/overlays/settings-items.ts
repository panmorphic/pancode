// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
/** buildSettingItems: every row the settings center lists. */
import { SETTING_CONTROLS } from "../../core/settings-controls.js";
import { fleetHostSettingsSubmenu } from "./fleet-host-settings.js";
import type { BuildSettingItemsOptions, SettingsCenterItem } from "./settings-center-model.js";
import { connectionRows, fleetEndpointRows, fleetHostRows } from "./settings-connection-rows.js";
import {
	delegationAgentsAffordance,
	scopedModelsSubmenu,
	selectListSubmenu,
	textInputSubmenu,
} from "./settings-editors.js";
import { connectionAddCta, connectionUrlCta, entryRow, maintenanceRows, settingRow } from "./settings-item-rows.js";

export function buildSettingItems(
	settings: Readonly<PancodeSettings>,
	options?: BuildSettingItemsOptions,
): SettingsCenterItem[] {
	const live = options?.getSettings ?? ((): Readonly<PancodeSettings> => settings);
	const changed = options?.onFleetSettingsChanged;
	const hostUi = changed && {
		text: textInputSubmenu,
		pick: selectListSubmenu,
		refresh: () => options.requestRefresh?.(),
		changed,
	};
	/** What a setting's row says or opens where its control alone would not do. */
	const own: Readonly<Record<string, Partial<SettingsCenterItem>>> = {
		"chat.modelPicker.cycleSet": {
			submenu: scopedModelsSubmenu(settings.chat.modelPicker.cycleSet ?? [], options?.providers),
			affordance: "opens provider-backed checklist",
		},
		"integrations.externalAgents.entries": {
			label: "Available agents",
			description: "Other coding agents you can call through /run.",
			...delegationAgentsAffordance(
				settings.integrations.externalAgents.entries,
				options?.getInteropProposals?.() ?? [],
				options?.settingOrigin,
			),
		},
	};
	return [
		...maintenanceRows(),
		entryRow("safetyNet", "always on", {
			label: "Safety net",
			description: "Always-on rails; tuned in .pancode/safety.yaml.",
			affordance: "tuned in .pancode/safety.yaml",
			readOnly: true,
			presentationKind: "read-only-fact",
		}),
		...fleetHostRows(options?.getFleetHosts?.() ?? [], hostUi),
		...(hostUi
			? HOST_ACTIONS.map(({ action, label, ...row }) =>
					entryRow(`fleet.hosts.${action}`, label, {
						...row,
						label,
						presentationKind: "action",
						submenu: fleetHostSettingsSubmenu(action, hostUi),
					}),
				)
			: []),
		...fleetEndpointRows(options?.providers),
		entryRow("connections", "", {
			label: "Configured connections",
			description: "Live inference connection inventory and routing roles.",
			affordance: "column heading",
			readOnly: true,
			presentationKind: "group-header",
			valueSegments: [],
		}),
		...connectionRows(settings, options),
		connectionAddCta(),
		connectionUrlCta(),
		...SETTING_CONTROLS.filter((control) => control.menu === true).map((control) => ({
			...settingRow(control, settings, live),
			...own[control.path],
		})),
	];
}

const HOST_ACTIONS = [
	{
		action: "add",
		label: "Add SSH host",
		description: "Add a remote worker host with guided SSH setup and project verification.",
		affordance: "opens guided setup",
	},
	{
		action: "discover",
		label: "Find my machines",
		description: "Find your own computers from Tailscale and SSH config before adding remote worker hosts.",
		affordance: "opens machine list",
	},
	{
		action: "phone",
		label: "Use PanCode from a phone",
		description: "Turn on the background app's Tailscale address and show a one-time sign-in QR code.",
		affordance: "opens phone setup",
	},
] as const;
