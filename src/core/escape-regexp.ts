// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
// Stage 0 safe leaf: imports nothing.

/** Escape regular expression metacharacters so `value` matches literally in `new RegExp(...)`. */
export function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
