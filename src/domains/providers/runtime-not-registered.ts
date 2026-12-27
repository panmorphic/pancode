// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** Problem text for a connection whose runtime id resolves to nothing. */
export function runtimeNotRegistered(runtimeId: string): string {
	return `runtime '${runtimeId}' is not registered`;
}
