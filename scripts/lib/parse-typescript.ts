// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { type ImportClause, type SourceFile, SyntaxKind } from "typescript/ast";
import { API } from "typescript/sync";

let api: API | undefined;

/**
 * The syntax tree of `text`, read as the language `file`'s extension names. TypeScript's native parser runs in one
 * child process per thread, started here on first use, which ends with the thread that started it.
 */
export function parseTypeScript(file: string, text: string): SourceFile {
	api ??= new API();
	const parsed = api.createSourceFile(file, text);
	// The tree is already here in full; this only lets the child forget its own copy.
	parsed.dispose();
	return parsed.sourceFile;
}

/** Whether an import is `import type`. A missing clause is a side-effect import, which is not. */
export function isTypeOnlyClause(clause: ImportClause | undefined): boolean {
	return clause?.phaseModifier === SyntaxKind.TypeKeyword;
}
