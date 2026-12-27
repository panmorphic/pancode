// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What a project's settings files may do, read from the `project`, `strictness`, `limitless`, `userKeys` and
 * `entryRules` facts of the schema. A repository may ask for more care than the user's own settings and never for less, and it cannot
 * describe the user's machine, money or consent (R2-safety-secrets-19).
 */

import { STORE_PROJECT_ID_USER_MESSAGE } from "./config.js";
import { getAtPath } from "./session-routing.js";
import { describe } from "./settings-issues.js";
import {
	type ProjectRule,
	SETTINGS_SCHEMA,
	type SettingsLeafNode,
	type SettingsMapNode,
	type SettingsNode,
	settingsLeaf,
	settingsProjectRule,
} from "./settings-schema.js";
import { checkSetting } from "./settings-validate.js";
import { isRecord } from "./type-guards.js";

/** How loose a value is among those its setting takes; a higher rank is looser. */
function looseness({ strictness, limitless }: SettingsLeafNode, value: unknown): number {
	if (Array.isArray(strictness)) {
		// `deny` and `fail` share a step, so a step is a value or a list of them.
		const step = strictness.findIndex((values) => values === value || (Array.isArray(values) && values.includes(value)));
		return step < 0 ? Number.POSITIVE_INFINITY : step;
	}
	const size = value === limitless ? Number.POSITIVE_INFINITY : typeof value === "number" ? value : 0;
	return strictness === "more" ? -size : size;
}

/** Whether `next` is looser than `current` for a setting whose values have an order. */
export function looserThan(path: string, current: unknown, next: unknown): boolean {
	const leaf = settingsLeaf(path);
	const rule = settingsProjectRule(path);
	if (leaf === undefined || (leaf.strictness === undefined && rule !== "stricter")) return false;
	// A value the setting does not take is no stricter than any it does.
	if (checkSetting(leaf, path, next ?? null).problem !== undefined) return true;
	if (leaf.strictness === "fewer")
		return Array.isArray(next) && next.some((entry) => !(Array.isArray(current) && current.includes(entry)));
	return looseness(leaf, next ?? null) > looseness(leaf, current ?? null);
}

/** Whether a rule covers anything under `node`; a value of the wrong type where none does is the validator's to report. */
function hasRule(node: SettingsNode): boolean {
	if (node.project !== undefined) return true;
	return "fields" in node ? Object.values(node.fields).some(hasRule) : node.userKeys !== undefined;
}

/** A list entry's id as the validator reads it. */
export const entryId = (entry: unknown): string | undefined =>
	isRecord(entry) && typeof entry.id === "string" ? entry.id.trim() : undefined;

/** The ids of the list at `path` in one settings document. */
export function entryIds(document: unknown, path: string): Set<string | undefined> {
	const list = getAtPath(document, path);
	const ids = new Set(Array.isArray(list) ? list.map(entryId) : []);
	ids.delete(undefined);
	return ids;
}

/** `notice` marks a refusal that is no fault of the file. */
type Refuse = (path: string, message: string, notice?: true) => void;

/** `blob`, one project file, without what the schema's rules refuse; each refused value is reported once. */
export function applyProjectRules(
	blob: Record<string, unknown>,
	origin: "project" | "project.local",
	user: Record<string, unknown> | undefined,
	refuse: Refuse,
): Record<string, unknown> {
	/** `at` is where the file holds the value, when an entry's field follows the rule of the setting at `path`. */
	const keepLeaf = (
		leaf: SettingsLeafNode,
		path: string,
		value: unknown,
		rule: ProjectRule | undefined,
		at = path,
	): unknown => {
		if (leaf.userKeys !== undefined && Array.isArray(value)) return keepEntries(leaf, path, value, rule);
		if (rule === undefined) return value;
		const { parsed, problem } = checkSetting(leaf, path, value);
		// Left in, it would put the default in place of the user's value. A list with one bad entry keeps the others.
		if (problem !== undefined && parsed === null) return void refuse(at, problem);
		if (rule === "any" || rule === "tracked") return value;
		if (rule === "strictest") {
			if (looseness(leaf, parsed) === 0) return value;
			return void refuse(at, `a project may only set this to ${describe((leaf.strictness as readonly unknown[])[0])}`);
		}
		const own = checkSetting(leaf, path, getAtPath(user, path) ?? leaf.default ?? null);
		if (own.problem !== undefined) return void refuse(at, "your own setting is not valid, so nothing counts as tighter");
		if (parsed === leaf.limitless) return void refuse(at, "a project may not turn a limit off");
		if (!looserThan(path, own.parsed, parsed)) return value;
		return void refuse(at, `a project may only tighten your own setting, which is ${describe(own.parsed)}`);
	};
	/** A list without the entries the user's own list holds, and each entry without what only the user sets in it. */
	const keepEntries = (leaf: SettingsLeafNode, path: string, list: unknown[], rule?: ProjectRule): unknown[] => {
		const taken = rule === "adds" ? entryIds(user, path) : new Set();
		return list.flatMap((entry, index) => {
			if (!isRecord(entry)) return [entry];
			const at = `${path}[${index}]`;
			const id = entryId(entry);
			if (taken.has(id)) {
				refuse(`${at}.id`, `'${id}' is in your own settings, and yours stays`, true);
				return [];
			}
			const own = { ...entry };
			for (const userKey of leaf.userKeys ?? []) {
				const [key, value] = typeof userKey === "string" ? [userKey] : userKey;
				if (!Object.hasOwn(own, key) || (value !== undefined && own[key] !== value)) continue;
				refuse(`${at}.${key}`, `${value ?? key} is set only in user settings`);
				delete own[key];
			}
			for (const [key, setting] of Object.entries(leaf.entryRules ?? {})) {
				const like = settingsLeaf(setting);
				if (like === undefined || !Object.hasOwn(own, key)) continue;
				if (keepLeaf(like, setting, own[key], settingsProjectRule(setting), `${at}.${key}`) === undefined) delete own[key];
			}
			return [own];
		});
	};
	const keepMap = (node: SettingsMapNode, path: string, value: unknown, inherited?: ProjectRule): unknown => {
		if (!isRecord(value)) {
			if (inherited === undefined && !hasRule(node)) return value;
			return void refuse(path, `expected a map, got ${describe(value)}`);
		}
		const kept = { ...value };
		for (const [key, child] of Object.entries(node.fields)) {
			if (!Object.hasOwn(value, key)) continue;
			const at = path ? `${path}.${key}` : key;
			const rule = child.project ?? inherited;
			let next: unknown;
			if (rule === "user") refuse(at, `${key} is set only in user settings`);
			else if (rule === "tracked" && origin !== "project") refuse(at, STORE_PROJECT_ID_USER_MESSAGE);
			else next = "fields" in child ? keepMap(child, at, value[key], rule) : keepLeaf(child, at, value[key], rule);
			if (next === undefined) delete kept[key];
			else kept[key] = next;
		}
		// A map left empty would still claim its settings for the project.
		return Object.keys(kept).length > 0 || Object.keys(value).length === 0 ? kept : undefined;
	};
	return (keepMap(SETTINGS_SCHEMA, "", blob) ?? {}) as Record<string, unknown>;
}
