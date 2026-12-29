// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import {
	INTERNAL_HELPER_RESULT_KINDS,
	parseWorkerResultContract,
	validateStructuredHelperResult,
} from "../agents/result-contract.js";
import { nodeResultContractFilesystem } from "../agents/result-contract-filesystem.js";

type HelperInput = Parameters<typeof validateStructuredHelperResult>[0];

/** Only the admitted host inputs, never the worker spec or a worker-supplied claim. */
export interface WorkerHelperContext {
	contract: HelperInput["contract"];
	networkAllowed: boolean;
	gitHelpers: boolean;
	scratchRoots: readonly string[];
}

export function helperContract(value: unknown, source: string) {
	const contract = parseWorkerResultContract(value, source);
	if (!(INTERNAL_HELPER_RESULT_KINDS as readonly string[]).includes(contract.kind)) {
		throw new Error(`${source} is not a helper contract`);
	}
	return contract;
}

export function helperCaptureOptions(
	cwd: string,
	{ contract, networkAllowed }: WorkerHelperContext,
	snapshot: () => NonNullable<HelperInput["observedRunEffects"]>,
) {
	return {
		contract,
		validateHelper: (data: unknown) =>
			validateStructuredHelperResult({
				contract,
				data,
				cwd,
				networkAllowed,
				observedRunEffects: snapshot(),
				filesystem: nodeResultContractFilesystem(),
			}).structured,
	};
}
