// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { AcpDelegationRunHandle } from "../../acp/adapter.js";
import type { RunToolBudgetEnvelope } from "../../core/run-budget-envelope.js";
import type { resolveAcpContinuation } from "./acp-continuation.js";
import type { resolveAcpDelegationLifecycle } from "./acp-delegation-lifecycle.js";
import type { DriverRunningAttempt } from "./attempt-state.js";

/** Temporary bridge type while settleAcpRun unifies into attempt-settle.ts / attempt-seal.ts. */
export type RunningDelegation = DriverRunningAttempt & {
	acp: AcpDelegationRunHandle;
	lifecycle: ReturnType<typeof resolveAcpDelegationLifecycle>;
	continuation: ReturnType<typeof resolveAcpContinuation> | null;
	budgetEnvelope: RunToolBudgetEnvelope;
	connectionId: string;
	runtimeId: string;
	wireModelId: string;
};
