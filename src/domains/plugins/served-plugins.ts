// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ServedPluginReader } from "../extensions/index.js";
import { listInstalledPlugins } from "./listing.js";
import { pluginPromptNames } from "./prompt-names.js";

/** Resolves extensions' `plugin:` links against the plugins in effect, read once per listing. */
export const readServedPlugins: ServedPluginReader = (cwd) => {
	const plugins = listInstalledPlugins(cwd);
	return (pluginId) => {
		const served = plugins.find((plugin) => plugin.id === pluginId && plugin.loadable);
		return served?.manifest
			? { prompts: pluginPromptNames(served.rootPath, served.manifest), source: `plugin:${served.scope}:${served.id}` }
			: null;
	};
};
