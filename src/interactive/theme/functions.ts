// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ToolClass } from "../../tools/presentation.js";
import type { PancodeTheme, VerbInk } from "./tokens.js";

const VERB_INK: Record<ToolClass, VerbInk> = {
	observe: "read",
	search: "read",
	mutate: "edit",
	execute: "execute",
	delegate: "delegate",
	knowledge: "knowledge",
	network: "external",
	external: "external",
	interaction: "external",
};

export function verbText(theme: PancodeTheme, toolClass: ToolClass | undefined, label: string): string {
	return theme.verb(VERB_INK[toolClass ?? "external"], label);
}
