// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
let handingOver = false;

export function isRestartHandoff(): boolean {
	return handingOver;
}

export function markRestartHandoff(): void {
	handingOver = true;
}
