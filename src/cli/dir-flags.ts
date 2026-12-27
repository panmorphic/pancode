// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resetXdgCache } from "../core/xdg.js";

const CLI_DIR_ENV = {
	"config-dir": "PANCODE_CONFIG_DIR",
	"data-dir": "PANCODE_DATA_DIR",
	"state-dir": "PANCODE_STATE_DIR",
	"cache-dir": "PANCODE_CACHE_DIR",
} as const;

/** Pin resolved parent PanCode directories into `process.env`. */
export function applyCliDirs(dirs: { readonly [flag in keyof typeof CLI_DIR_ENV]?: string }): void {
	let changed = false;
	for (const flag of Object.keys(CLI_DIR_ENV) as Array<keyof typeof CLI_DIR_ENV>) {
		const value = dirs[flag];
		if (value === undefined) continue;
		process.env[CLI_DIR_ENV[flag]] = value;
		changed = true;
	}
	if (changed) resetXdgCache();
}
