// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type BuiltinToolName, ToolNames } from "./tool-names.js";

type ToolPlane = "observe" | "mutate" | "execute" | "orchestrate" | "retrieve" | "interact" | "artifact" | "gateway";

type ToolHost =
	| "every"
	| "network"
	| "shell"
	| "ledger"
	| "dispatch"
	| "interactive"
	| "self-repo"
	| "orchestrator"
	| "attach";

export interface BuiltinActionPolicy {
	actionClass: BuiltinToolRow["actionClass"];
	executionMode: BuiltinToolRow["executionMode"];
	readOnlyAdmitted?: true;
	mutates?: false;
}

type BuiltinActionEntry = BuiltinActionPolicy | ((args: Record<string, unknown>) => BuiltinActionPolicy);

interface BuiltinToolRow {
	plane: ToolPlane;
	actionClass: "read" | "write" | "execute" | "dispatch";
	executionMode: "sequential" | "parallel";
	placement: "direct" | "gateway";
	host: ToolHost;
	actions?: Readonly<Record<string, BuiltinActionEntry>>;
}

const READ_P: BuiltinActionPolicy = { actionClass: "read", executionMode: "parallel" };
const DISPATCH_S: BuiltinActionPolicy = { actionClass: "dispatch", executionMode: "sequential" };
const EXECUTE_S: BuiltinActionPolicy = { actionClass: "execute", executionMode: "sequential" };
const CANCEL_RUN_S: BuiltinActionPolicy = {
	actionClass: "dispatch",
	executionMode: "sequential",
	readOnlyAdmitted: true,
	mutates: false,
};

function monitorCancelPolicy(args: Record<string, unknown>): BuiltinActionPolicy {
	const raw = args.target;
	if (typeof raw !== "string") {
		if (raw !== undefined) return EXECUTE_S;
		return typeof args.batch_id === "string" && args.batch_id.trim().startsWith("sh-") ? EXECUTE_S : DISPATCH_S;
	}
	const t = raw.trim();
	if (
		!t ||
		t.startsWith("job-") ||
		t.startsWith("job:") ||
		t === "creator" ||
		t.startsWith("session:") ||
		t.startsWith("task:")
	)
		return DISPATCH_S;
	if (t.startsWith("sh-")) return EXECUTE_S;
	return CANCEL_RUN_S;
}

export const MONITOR_ACTION_POLICY: Readonly<Record<string, BuiltinActionEntry>> = {
	list: READ_P,
	status: READ_P,
	peek: READ_P,
	record: READ_P,
	answer: READ_P,
	tools: READ_P,
	wait: READ_P,
	collect: READ_P,
	guide: DISPATCH_S,
	cancel: monitorCancelPolicy,
	approve: DISPATCH_S,
	deny: DISPATCH_S,
};
export const GRAPH_ACTION_POLICY: Readonly<Record<string, BuiltinActionEntry>> = {
	revise: DISPATCH_S,
	rewire: DISPATCH_S,
	cancel: CANCEL_RUN_S,
	admit_proposal: DISPATCH_S,
	refuse_proposal: DISPATCH_S,
};

const row = (
	plane: ToolPlane,
	actionClass: BuiltinToolRow["actionClass"],
	executionMode: BuiltinToolRow["executionMode"],
	placement: BuiltinToolRow["placement"],
	host: ToolHost,
	actions?: Readonly<Record<string, BuiltinActionEntry>>,
): BuiltinToolRow => ({ plane, actionClass, executionMode, placement, host, ...(actions ? { actions } : {}) });

/**
 * Single policy table for every built-in tool: plane, base action class,
 * concurrency, default placement, and host availability. The classifier,
 * registry stamping, placement defaults, presentation fold rule, and policy
 * checks all read this table so they cannot drift apart.
 */
export const BUILTIN_TOOLS: Readonly<Record<BuiltinToolName, BuiltinToolRow>> = {
	[ToolNames.Read]: row("observe", "read", "parallel", "direct", "every"),
	[ToolNames.Evidence]: row("observe", "read", "sequential", "gateway", "every"),
	// Registered lazily behind the gateway when a session serves extension runtime tools or resumes with stored details.
	[ToolNames.Detail]: row("observe", "read", "parallel", "gateway", "orchestrator"),
	[ToolNames.Grep]: row("observe", "read", "parallel", "direct", "every"),
	[ToolNames.Find]: row("observe", "read", "parallel", "direct", "every"),
	[ToolNames.Ls]: row("observe", "read", "parallel", "direct", "every"),
	[ToolNames.Count]: row("observe", "read", "parallel", "direct", "every"),
	[ToolNames.CodeNav]: row("observe", "read", "parallel", "direct", "every"),
	[ToolNames.Context]: row("observe", "read", "parallel", "direct", "every"),
	[ToolNames.SelfCompact]: row("orchestrate", "read", "sequential", "direct", "orchestrator"),
	[ToolNames.CredentialPresent]: row("observe", "read", "parallel", "gateway", "every"),
	// Bundled documentation and recipe-catalog reads share the read class and envelope with context.
	[ToolNames.PancodeDocs]: row("observe", "read", "parallel", "gateway", "every"),
	[ToolNames.PancodeHub]: row("observe", "read", "parallel", "gateway", "every"),
	// Streams structured files and never writes; parallel like read.
	[ToolNames.Data]: row("observe", "read", "parallel", "gateway", "every"),
	// Base class is read; classify() intercepts write/remove ops by op, and sequential because writes share one store.
	[ToolNames.Store]: row("observe", "read", "sequential", "gateway", "every"),
	// Reads the session task bank and durable store without writing; only the orchestrator owns the task bank.
	[ToolNames.MemoryRecall]: row("observe", "read", "parallel", "gateway", "orchestrator"),
	// Base class is read; action-classifier.ts classifies mutating ops (set/retire) as write, and sequential avoids racing the store lock.
	[ToolNames.Scratchpad]: row("observe", "read", "sequential", "gateway", "orchestrator"),
	[ToolNames.Write]: row("mutate", "write", "sequential", "direct", "every"),
	[ToolNames.Edit]: row("mutate", "write", "sequential", "direct", "every"),
	[ToolNames.Bash]: row("execute", "execute", "sequential", "direct", "shell"),
	// Runs fixed argv on the safe-exec spine: execute plane for containment, read class for inspection; add and commit
	// project their exact argv as bash so safety rules judge them as mutations, and sequential avoids racing the index.
	[ToolNames.Git]: row("execute", "read", "sequential", "gateway", "every"),
	[ToolNames.Verify]: row("execute", "execute", "sequential", "direct", "every"),
	// Runs one interpreter over one workspace script and projects its exact argv to bash for the policy engine.
	[ToolNames.RunScript]: row("execute", "execute", "sequential", "direct", "every"),
	// Drives a sandboxed headless session; safetyCall projects every op to the driver command as bash.
	[ToolNames.Browser]: row("execute", "execute", "sequential", "gateway", "orchestrator"),
	// Runs rsync over SSH between fleet hosts; safetyCall projects the copy to that command as bash.
	[ToolNames.FleetTransfer]: row("execute", "execute", "sequential", "gateway", "orchestrator"),
	[ToolNames.Dispatch]: row("orchestrate", "dispatch", "sequential", "direct", "dispatch"),
	// Only an attended parent host supplies the job controller (#411).
	[ToolNames.Job]: row("orchestrate", "dispatch", "sequential", "gateway", "orchestrator"),
	// Per-action policy: observation actions are read/parallel; guide/cancel/approve/deny are dispatch/sequential.
	[ToolNames.Monitor]: row("orchestrate", "read", "parallel", "direct", "dispatch", MONITOR_ACTION_POLICY),
	[ToolNames.Graph]: row("orchestrate", "dispatch", "sequential", "gateway", "dispatch", GRAPH_ACTION_POLICY),
	// Mutates only PanCode-owned session-ledger and project-local .pancode runtime state, never source-workspace files,
	// so it stays read class and ungated; sequential so two board mutations in one batch never interleave.
	[ToolNames.Tasks]: row("orchestrate", "read", "sequential", "direct", "every"),
	// Reads a local mirror and posts over the one-way control lane without touching the workspace, so reviewers under a
	// read-only restriction can still post; sequential so two posts never interleave against the local post cap.
	[ToolNames.Ledger]: row("orchestrate", "read", "sequential", "direct", "ledger"),
	// Manages PanTerm tabs and panes without touching workspace files; commands or typed keys project to unsandboxed
	// bash, unowned surfaces ask the operator, and sequential avoids racing the owned-surface cap.
	[ToolNames.Terminal]: row("orchestrate", "read", "sequential", "direct", "orchestrator"),
	// Rearranges PanTerm tabs and panes behind the gateway with the same ownership asks as terminal; sequential avoids racing layout state.
	[ToolNames.Arrange]: row("orchestrate", "read", "sequential", "gateway", "orchestrator"),
	// Hands mail and tasks to owned sessions and workers like steer; sequential so two sends arrive in order.
	[ToolNames.Agents]: row("orchestrate", "dispatch", "sequential", "gateway", "orchestrator"),
	// Declares how the turn ended in the ledger; only the orchestrator declares completion here.
	[ToolNames.Finish]: row("orchestrate", "read", "sequential", "direct", "orchestrator"),
	// Appends one decision-board entry to the session ledger; sequential so two decisions never race supersede lookup.
	[ToolNames.Decide]: row("orchestrate", "read", "sequential", "direct", "every"),
	// Queries the bound decision model with text and redacted heads and changes nothing; independent and bounded.
	[ToolNames.Consult]: row("orchestrate", "read", "parallel", "gateway", "orchestrator"),
	// Writes one unverified note to PanCode's own memory store and no workspace file; sequential for store lock order.
	[ToolNames.MemoryNote]: row("orchestrate", "read", "sequential", "direct", "orchestrator"),
	// Bound only when the session configures a separate image model.
	[ToolNames.Vision]: row("observe", "read", "parallel", "gateway", "orchestrator"),
	// GET-only half of the web split: no method, headers, or body, so it is never an outward action.
	[ToolNames.WebRead]: row("retrieve", "read", "parallel", "gateway", "network"),
	[ToolNames.WebFetch]: row("retrieve", "read", "parallel", "gateway", "network"),
	[ToolNames.AskUser]: row("interact", "read", "sequential", "direct", "interactive"),
	// Sends one short spoken push alert through an open TUI attach host; never touches workspace files.
	[ToolNames.PageOperator]: row("interact", "read", "sequential", "direct", "attach"),
	[ToolNames.ConfigurePancode]: row("interact", "write", "sequential", "gateway", "interactive"),
	// Only records an operator-approved restart in PanCode's own checkout; the interactive host runs it at turn end.
	[ToolNames.RestartSession]: row("interact", "write", "sequential", "gateway", "self-repo"),
	// Drafts or offers a PanCode report without sending one; writes only PanCode's own report store.
	[ToolNames.Report]: row("interact", "read", "sequential", "gateway", "orchestrator"),
	[ToolNames.Artifact]: row("artifact", "write", "sequential", "gateway", "every"),
	// Lists, describes, and calls secondary capabilities; outer class is read while inner calls run their own admission.
	// Sequential so two calls that park for approval or run sequential capabilities never interleave.
	[ToolNames.Gateway]: row("gateway", "read", "sequential", "direct", "every"),
};

export function builtinActionPolicy(tool: string, args?: unknown): BuiltinActionPolicy | null {
	if (!Object.hasOwn(BUILTIN_TOOLS, tool)) return null;
	const entry = BUILTIN_TOOLS[tool as BuiltinToolName];
	if (entry.actions && args && typeof args === "object" && !Array.isArray(args)) {
		const rec = args as Record<string, unknown>;
		const fromAction = rec.action !== undefined;
		const raw = fromAction ? rec.action : rec.mode;
		if (raw !== undefined) {
			if (typeof raw === "string" && Object.hasOwn(entry.actions, raw)) {
				const found = entry.actions[raw] as BuiltinActionEntry;
				const resolved = typeof found === "function" ? found(rec) : found;
				return fromAction || resolved.actionClass === "read"
					? resolved
					: { actionClass: resolved.actionClass, executionMode: resolved.executionMode };
			}
			return tool === ToolNames.Monitor && monitorCancelPolicy(rec).actionClass === "execute" ? EXECUTE_S : DISPATCH_S;
		}
	}
	return { actionClass: entry.actionClass, executionMode: entry.executionMode };
}
