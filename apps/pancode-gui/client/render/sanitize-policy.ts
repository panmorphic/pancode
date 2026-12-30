// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/** Everything in a drawing that could navigate, embed, run, or style the page around it is removed. */
export const SANITIZE_CONFIG = {
	USE_PROFILES: { svg: true, svgFilters: true },
	FORBID_TAGS: ["foreignObject", "script", "style", "a", "image", "iframe", "object", "embed", "animate", "set"],
	FORBID_ATTR: ["href", "xlink:href", "onload", "onclick", "onerror", "onmouseover"],
};
