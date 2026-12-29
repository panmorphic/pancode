// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { DomainModule } from "../../core/domain-loader.js";
import { createSkillsBundle } from "./extension.js";
import type { ResourceLoaderOptions } from "./loader.js";
import type { ListMarketplaceSkills } from "./skills/marketplace.js";

export function createSkillsDomainModule(
	getMarketplaceSkills: ListMarketplaceSkills,
	options: ResourceLoaderOptions = {},
): DomainModule<"skills"> {
	return {
		name: "skills",
		createExtension: (context) => createSkillsBundle(context, getMarketplaceSkills, options),
	};
}
