// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The numbers a setting takes: one check and one wording for the settings file, the terminal and the desktop app. */

export interface NumberRange {
	/** Whole numbers only. */
	readonly whole?: boolean;
	readonly min?: number;
	readonly max?: number;
	/** Ends the value may come near and never reach. */
	readonly above?: number;
	readonly below?: number;
}

export function numberInRange({ whole, min, max, above, below }: NumberRange, value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		(!whole || Number.isInteger(value)) &&
		!(min !== undefined && value < min) &&
		!(max !== undefined && value > max) &&
		!(above !== undefined && value <= above) &&
		!(below !== undefined && value >= below)
	);
}

const figure = (value: number): string => value.toLocaleString("en-US", { maximumFractionDigits: 6 });

/** "a whole number of at least 4,096", "a whole number from 1 to 16", "a number above 0 and below 1". */
export function numberRangeWords({ whole, min, max, above, below }: NumberRange): string {
	const kind = whole ? "a whole number" : "a number";
	if (min !== undefined && max !== undefined) return `${kind} from ${figure(min)} to ${figure(max)}`;
	const ends = [
		min !== undefined ? `of at least ${figure(min)}` : "",
		above !== undefined ? `above ${figure(above)}` : "",
		max !== undefined ? `of at most ${figure(max)}` : "",
		below !== undefined ? `below ${figure(below)}` : "",
	].filter(Boolean);
	return ends.length > 0 ? `${kind} ${ends.join(" and ")}` : kind;
}
