// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Load every command spec module and collect its top-level spec and its declared leaves.
 * Root `--help --all` and `help --json` both read this tree so neither loads any command implementation.
 */
import type { CommandSpec, CommandSpecLoaders, CommandSpecModule, ManifestFlag, ManifestPositional } from "./help.js";

interface SpecTreeTop {
	readonly name: string;
	readonly spec: CommandSpec;
	readonly positionals?: ReadonlyArray<ManifestPositional>;
	readonly flags?: ReadonlyArray<ManifestFlag>;
}

interface SpecTree {
	readonly tops: ReadonlyArray<SpecTreeTop>;
	readonly nested: ReadonlyMap<string, CommandSpec>;
}

/** Load every command spec in declaration order and collect top-level specs and nested leaves. */
export async function specTree(specs: CommandSpecLoaders): Promise<SpecTree> {
	const tops: SpecTreeTop[] = [];
	const nested = new Map<string, CommandSpec>();
	for (const [name, load] of specs) {
		const module: CommandSpecModule = await load();
		tops.push({
			name,
			spec: module.spec,
			...(module.positionals !== undefined ? { positionals: module.positionals } : {}),
			...(module.flags !== undefined ? { flags: module.flags } : {}),
		});
		if (module.leaves !== undefined) {
			for (const leaf of module.leaves) nested.set(leaf.path.join(" "), leaf);
		}
	}
	return { tops, nested };
}
