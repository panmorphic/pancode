// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createCallFactProducer } from "./call-fact-producer.js";

export function createToolCallFacts(
	cwd: string | (() => string) = () => process.cwd(),
	scratchRoots: readonly string[] = [],
) {
	return createCallFactProducer({ cwd, scratchRoots });
}
