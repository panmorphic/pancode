// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, notStrictEqual, rejects, strictEqual, throws } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { sha256Hex } from "../../src/core/hash.js";
import { mainAgent } from "../../src/core/telemetry/context.js";
import { newCallId } from "../../src/core/telemetry/ids.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { readApplyIntent, returnStagedWork, verifyReturnedCommit } from "../../src/domains/dispatch/delivery-return.js";
import { runHostVerification } from "../../src/domains/dispatch/host-verification.js";
import { readRunLanding, recordRunLanding } from "../../src/domains/dispatch/run-directory-records.js";
import { attemptChain, keptTaskRun } from "../../src/domains/dispatch/run-result-facts.js";
import { openRunRegistry, readLedgerSnapshot } from "../../src/domains/dispatch/state.js";
import { readTaskOutcome } from "../../src/domains/dispatch/task-outcome.js";
import type { RunLineage, RunResultDraft } from "../../src/domains/dispatch/types.js";
import { executeTaskLand, planTaskLand } from "../../src/domains/dispatch/worktree/task-land.js";
import {
	applyTaskWorktree,
	cleanupAccountedTaskWorktree,
	createTaskWorktree,
	settleTaskWorktree,
} from "../../src/domains/dispatch/worktree/task-worktree.js";
import { pruneMergedTaskWorktrees } from "../../src/domains/dispatch/worktree/task-worktree-claims.js";
import {
	attestTaskWorktreeCwd,
	checkTaskWorktreeHead,
} from "../../src/domains/dispatch/worktree/task-worktree-ownership.js";
import type { TaskWorktreePreview } from "../../src/domains/dispatch/worktree/task-worktree-preview.js";
import { fastForwardReturnedWork } from "../../src/domains/dispatch/worktree/worktree-merge.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";
import { writeSettledRun } from "../harness/settled-run.js";

let env: IsolatedPancodeEnv;
beforeEach(async () => {
	env = await isolatePancodeEnv("landing-receipt-");
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterEach(() => env.restore());

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repository(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-landing-")));
	execFileSync("git", ["init", "-q", "-b", "main", root]);
	git(root, "config", "user.name", "t");
	git(root, "config", "user.email", "t@t");
	writeFileSync(join(root, "a.txt"), "one\n");
	git(root, "add", "a.txt");
	git(root, "commit", "-qm", "init");
	return root;
}

test("a landing's receipt names the full source, before and after commits and says when nothing changed (#105)", async () => {
	const root = repository();
	const base = git(root, "rev-parse", "HEAD");
	const idle = await createTaskWorktree(root, "run-idle");
	const nothing = await applyTaskWorktree({ worktree: idle, apply: "merge", authoredPaths: null });
	strictEqual(nothing.applied, true);
	deepStrictEqual(nothing.landing, {
		version: 1,
		source: base,
		before: base,
		after: base,
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: false,
	});

	const merged = await createTaskWorktree(root, "run-merged");
	writeFileSync(join(merged.path, "a.txt"), "two\n");
	const applied = await applyTaskWorktree({ worktree: merged, apply: "merge", authoredPaths: null });
	deepStrictEqual(applied.landing, {
		version: 1,
		source: applied.commit,
		before: base,
		after: git(root, "rev-parse", "HEAD"),
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: true,
	});

	// The other merge path: a kept branch landed after its run sealed, over a destination that moved on.
	const kept = await createTaskWorktree(root, "run-kept");
	writeFileSync(join(kept.path, "b.txt"), "b\n");
	await applyTaskWorktree({ worktree: kept, apply: "preserve", authoredPaths: null });
	settleTaskWorktree(kept);
	const source = git(kept.path, "rev-parse", "HEAD");
	writeFileSync(join(root, "c.txt"), "c\n");
	git(root, "add", "c.txt");
	git(root, "commit", "-qm", "moved on");
	const before = git(root, "rev-parse", "HEAD");
	const land = async () => executeTaskLand(planTaskLand({ root, ref: "run-kept", mode: "merge" }), { keep: true });
	const { landing } = await land();
	deepStrictEqual(landing, {
		version: 1,
		source,
		before,
		after: git(root, "rev-parse", "HEAD"),
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: true,
	});
	recordRunLanding("run-kept", landing);
	const again = (await land()).landing;
	strictEqual(again?.changed, false);
	recordRunLanding("run-kept", again);
	deepStrictEqual(readRunLanding(pancodeStateDir(), "run-kept"), landing);
});

test("a kept landing refuses a switched task or destination even at the planned commit", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-switched");
	writeFileSync(join(worktree.path, "a.txt"), "worker\n");
	settleTaskWorktree(worktree);
	const plan = () => planTaskLand({ root, ref: worktree.runId, mode: "merge" });
	const uncommitted = plan();
	git(worktree.path, "switch", "-q", "--detach");
	await rejects(executeTaskLand(uncommitted), /detached HEAD/u);
	strictEqual(git(worktree.path, "rev-parse", "HEAD"), worktree.base);
	strictEqual(readFileSync(join(worktree.path, "a.txt"), "utf8"), "worker\n");

	git(worktree.path, "switch", "-q", worktree.branch);
	git(worktree.path, "commit", "-qam", "task");
	const committed = plan();
	git(root, "switch", "-qc", "elsewhere");
	await rejects(executeTaskLand(committed), /main moved/u);
	strictEqual(git(root, "rev-parse", "HEAD"), worktree.base);
	strictEqual(git(root, "rev-parse", worktree.branch), committed.tip);
});

test("landing onto an orphan branch preserves the task and advises switching back", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-orphan");
	writeFileSync(join(worktree.path, "a.txt"), "worker\n");
	const kept = await applyTaskWorktree({ worktree, apply: "preserve", authoredPaths: null });
	settleTaskWorktree(worktree);
	git(root, "switch", "--orphan", "unrelated");
	git(root, "commit", "--allow-empty", "-qm", "other history");
	const head = git(root, "rev-parse", "HEAD");
	const plan = planTaskLand({ root, ref: worktree.runId, mode: "merge" });
	strictEqual(plan.alreadyLanded, false);
	strictEqual(plan.fastForward, false);
	await rejects(executeTaskLand(plan), /checkout is now on unrelated.*Switch back to main/u);
	strictEqual(git(root, "rev-parse", "HEAD"), head);
	strictEqual(git(root, "rev-parse", worktree.branch), kept.commit);
});

test("a kept landing refuses to autostash an operator edit and report a conflicted restore as landed", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-autostash");
	writeFileSync(join(worktree.path, "a.txt"), "worker\n");
	git(worktree.path, "commit", "-qam", "task");
	settleTaskWorktree(worktree);
	git(root, "config", "merge.autoStash", "true");
	writeFileSync(join(root, "a.txt"), "operator\n");
	const plan = planTaskLand({ root, ref: worktree.runId, mode: "merge" });
	await rejects(executeTaskLand(plan), /refused to fast-forward/u);
	strictEqual(git(root, "rev-parse", "HEAD"), worktree.base);
	strictEqual(readFileSync(join(root, "a.txt"), "utf8"), "operator\n");
	strictEqual(git(worktree.path, "rev-parse", "HEAD"), plan.tip);
});

test("a rooted landing carries more than 1 MiB of tracked names through staging and the receipt", {
	skip: process.platform !== "linux",
}, async () => {
	const root = repository();
	// Long shared prefixes exercise the listing bound without creating a monorepo's worth of files.
	const prefix = join("scope", ...Array<string>(10).fill("x".repeat(210)));
	const names = Array.from({ length: 512 }, (_, i) => join(prefix, `${i}.txt`));
	mkdirSync(join(root, prefix), { recursive: true });
	for (const name of names) writeFileSync(join(root, name), "old\n");
	git(root, "add", "scope");
	git(root, "commit", "-qm", "tracked files");
	const worktree = await createTaskWorktree(root, "run-large");
	for (const name of names) writeFileSync(join(worktree.path, name), "new\n");
	writeFileSync(join(worktree.path, "a.txt"), "outside\n");
	const receipt = await applyTaskWorktree({
		worktree,
		apply: "merge",
		authoredPaths: [],
		mergeRoots: [join(worktree.path, "scope")],
		protectedPaths: [join(root, "a.txt")],
	});
	strictEqual(receipt.applied, true, receipt.detail ?? receipt.reason);
	strictEqual(receipt.changedPaths?.length, names.length);
	strictEqual(readFileSync(join(root, prefix, "511.txt"), "utf8"), "new\n");
	strictEqual(readFileSync(join(root, "a.txt"), "utf8"), "one\n");
});

test("settling a new-file write root does not require a tracked match or stage a sibling edit", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-new-only");
	const output = join(worktree.path, "output.txt");
	writeFileSync(output, "new\n");
	writeFileSync(join(worktree.path, "a.txt"), "outside\n");
	const receipt = await applyTaskWorktree({
		worktree,
		apply: "merge",
		authoredPaths: [output],
		mergeRoots: [output],
	});
	strictEqual(receipt.applied, true, receipt.detail ?? receipt.reason);
	deepStrictEqual(receipt.changedPaths, ["output.txt"]);
	deepStrictEqual(receipt.outsideRoots?.paths, ["a.txt"]);
	strictEqual(readFileSync(join(root, "a.txt"), "utf8"), "one\n");
	strictEqual(readFileSync(join(root, "output.txt"), "utf8"), "new\n");
});

test("mixed roots stage tracked edits and deletions even when a declared path is absent", async () => {
	const root = repository();
	writeFileSync(join(root, "old.txt"), "old\n");
	git(root, "add", "old.txt");
	git(root, "commit", "-qm", "old file");
	const worktree = await createTaskWorktree(root, "run-mixed-roots");
	writeFileSync(join(worktree.path, "a.txt"), "changed\n");
	unlinkSync(join(worktree.path, "old.txt"));
	const receipt = await applyTaskWorktree({
		worktree,
		apply: "merge",
		authoredPaths: [],
		mergeRoots: ["a.txt", "old.txt", "missing.txt"].map((file) => join(worktree.path, file)),
	});
	strictEqual(receipt.applied, true, receipt.detail ?? receipt.reason);
	deepStrictEqual(receipt.changedPaths, ["a.txt", "old.txt"]);
	deepStrictEqual(receipt.deletedPaths, ["old.txt"]);
});

test("a nonempty write permit outside the worktree never widens to the whole checkout", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-outside");
	writeFileSync(join(worktree.path, "a.txt"), "worker\n");
	git(worktree.path, "add", "a.txt");
	const receipt = await applyTaskWorktree({
		worktree,
		apply: "merge",
		authoredPaths: null,
		mergeRoots: [join(root, "other")],
	});
	strictEqual(receipt.applied, false);
	strictEqual(git(root, "rev-parse", "HEAD"), worktree.base);
	strictEqual(git(worktree.path, "diff", "--cached", "--name-only"), "a.txt");
});

test("ignored work arriving after the host commit survives both immediate cleanup and restart pruning", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-ignored");
	writeFileSync(join(worktree.path, ".gitignore"), "result.dat\n");
	let accounted: TaskWorktreePreview | undefined;
	const receipt = await applyTaskWorktree({
		worktree,
		apply: "merge",
		authoredPaths: null,
		onAccounted(value) {
			accounted = value;
		},
	});
	strictEqual(receipt.applied, true);
	const result = join(worktree.path, "result.dat");
	writeFileSync(result, "late work\n");
	deepStrictEqual(cleanupAccountedTaskWorktree(worktree, accounted)?.paths, ["result.dat"]);
	deepStrictEqual(await pruneMergedTaskWorktrees(root), []);
	strictEqual(readFileSync(result, "utf8"), "late work\n");
});

test("a returned branch cannot hide an out-of-root write by reverting it before handback", async () => {
	const worktree = await createTaskWorktree(repository(), "run-returned");
	writeFileSync(join(worktree.path, "a.txt"), "outside\n");
	git(worktree.path, "commit", "-qam", "outside");
	writeFileSync(join(worktree.path, "a.txt"), "one\n");
	git(worktree.path, "commit", "-qam", "revert");
	await rejects(
		verifyReturnedCommit({
			worktree,
			ref: `refs/heads/${worktree.branch}`,
			tip: git(worktree.path, "rev-parse", "HEAD"),
			writeRoots: [join(worktree.path, "allowed")],
			protectedPaths: [],
		}),
		/outside write permit: a.txt/u,
	);
});

async function filesOnlyDelivery() {
	const worktree = await createTaskWorktree(repository(), "run-outputs");
	const deliveryId = "a".repeat(32);
	const declaredOutputs = ["reports/first.txt", "reports/second.txt"];
	const filePayloads = new Map(declaredOutputs.map((path) => [path, Buffer.from(path)]));
	const { base: baseCommit, branch, path: worktreePath, runId } = worktree;
	return {
		stateDir: pancodeStateDir(),
		runId,
		deliveryId,
		rootDigest: "b".repeat(64),
		worktree,
		policy: { baseCommit, branch, worktreePath, writeRoots: ["reports/"], protectedPaths: [], declaredOutputs },
		manifest: {
			version: 1,
			deliveryId,
			baseCommit,
			branch,
			tip: null,
			bundle: null,
			entries: [...filePayloads].map(([path, bytes]) => ({
				path,
				bytes: bytes.length,
				sha256: sha256Hex(bytes),
				kind: "output" as const,
				mode: 0o644,
				source: "files" as const,
			})),
			unaccountedWork: false,
			unreturned: [],
			complete: true,
		},
		bundleBytes: null,
		filePayloads,
		writeRoots: [join(worktreePath, "reports")],
		protectedPaths: [],
	} as const;
}

test("a local writer arriving at publication wins and the SSH return is held", async () => {
	const input = await filesOnlyDelivery();
	const target = join(input.worktree.path, "reports/first.txt");
	const returned = await returnStagedWork({
		...input,
		fault(point) {
			if (point === "apply.file.rename") writeFileSync(target, "new local work", { flag: "wx" });
		},
	});
	strictEqual(returned.work.state, "held");
	strictEqual(readApplyIntent(input.stateDir, input.runId)?.phase, "held");
	strictEqual(readFileSync(target, "utf8"), "new local work");
	deepStrictEqual(readdirSync(join(input.worktree.path, "reports")), ["first.txt"]);
});

for (const interruptedAt of ["apply.file.write", "apply.file.rename", "apply.file.linked"]) {
	test(`SSH return resumes after process exit at ${interruptedAt} without deleting unrelated files`, async () => {
		const input = await filesOnlyDelivery();
		const child = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"-e",
				`
			import { readFileSync, writeSync } from "node:fs";
			import { returnStagedWork } from "${new URL("../../src/domains/dispatch/delivery-return.ts", import.meta.url).href}";
			const input = JSON.parse(readFileSync(0, "utf8"));
			input.filePayloads = new Map(input.policy.declaredOutputs.map(path => [path, Buffer.from(path)]));
			let partial = false;
			await returnStagedWork({
				...input,
				fault(point) {
					if (point !== "${interruptedAt}") return;
					if (point === "apply.file.write") partial = true;
					else process.exit(86);
				},
				io: {
					writeSync(fd, bytes, offset, length) {
						if (!partial) return writeSync(fd, bytes, offset, length);
						writeSync(fd, bytes, offset, 3);
						process.exit(86);
					},
				},
			});
		`,
			],
			{ input: JSON.stringify(input), encoding: "utf8", timeout: 30_000 },
		);
		strictEqual(child.status, 86, child.stderr);
		const reports = join(input.worktree.path, "reports");
		if (interruptedAt === "apply.file.write") {
			const [temp] = readdirSync(reports);
			strictEqual(readFileSync(join(reports, temp ?? ""), "utf8"), "rep");
		}
		if (interruptedAt === "apply.file.linked") {
			const unrelated = join(reports, `.pancode-return-${"0".repeat(32)}.tmp`);
			writeFileSync(unrelated, "operator", { flag: "wx" });
			await rejects(returnStagedWork(input), /dirty; preserved "reports\/\.pancode-return-0{32}\.tmp"/u);
			strictEqual(readFileSync(unrelated, "utf8"), "operator");
			unlinkSync(unrelated);
		}
		strictEqual((await returnStagedWork(input)).work.state, "applied");
		deepStrictEqual(readdirSync(reports).sort(), ["first.txt", "second.txt"]);
		for (const [path, bytes] of input.filePayloads) deepStrictEqual(readFileSync(join(input.worktree.path, path)), bytes);
	});
}

test("files-only delivery resumes between nested outputs and never publishes a completed file twice", async () => {
	const input = await filesOnlyDelivery();
	const writes: unknown[] = [];
	const attempt = () =>
		returnStagedWork({
			...input,
			fault(point, context) {
				if (point === "apply.file") writes.push(context?.relPath);
				if (point === "apply.file.dirsync" && writes.length === 1) throw new Error("interrupted");
			},
		});
	await rejects(attempt(), /interrupted/u);
	strictEqual(readApplyIntent(input.stateDir, input.runId)?.phase, "planned");
	strictEqual((await attempt()).work.state, "applied");
	strictEqual((await attempt()).reconciled.alreadyApplied, true);
	deepStrictEqual(writes, input.policy.declaredOutputs);
	for (const [path, bytes] of input.filePayloads) deepStrictEqual(readFileSync(join(input.worktree.path, path)), bytes);
});

test("recovery preserves edits after delivery instead of treating local content as a new pre-image", async () => {
	const input = await filesOnlyDelivery();
	await returnStagedWork(input);
	const edited = join(input.worktree.path, "reports/first.txt");
	writeFileSync(edited, "operator\n");
	strictEqual((await returnStagedWork(input)).work.state, "held");
	strictEqual(readFileSync(edited, "utf8"), "operator\n");
});

test("chained worker Git attests the wire identity while the home still enforces its pinned predecessor", async () => {
	const root = repository();
	const base = git(root, "rev-parse", "HEAD");
	git(root, "commit", "--allow-empty", "-qm", "predecessor");
	const tree = await createTaskWorktree(root, "run-chain", git(root, "rev-parse", "HEAD"), "preserve", undefined, base);
	const { startCommit: _home, sourceBranch: _branch, ...wire } = tree;
	strictEqual(attestTaskWorktreeCwd(wire, tree.path).ok, true);
	strictEqual(attestTaskWorktreeCwd({ ...wire, ownerToken: "wrong" }, tree.path).ok, false);
	strictEqual(checkTaskWorktreeHead(tree).ok, true);
	throws(() => checkTaskWorktreeHead({ ...tree, startCommit: base }), /starting commit/u);
});

test("a refused SSH fast-forward preserves tracked and untracked work arriving after its snapshot", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-late");
	writeFileSync(join(root, "a.txt"), "incoming\n");
	mkdirSync(join(root, "new"));
	writeFileSync(join(root, "new/report"), "incoming\n");
	git(root, "add", "a.txt", "new/report");
	git(root, "commit", "-qm", "returned work");
	const target = git(root, "rev-parse", "HEAD");
	await rejects(
		fastForwardReturnedWork(worktree, target, async (cwd, args) => {
			writeFileSync(join(cwd, "a.txt"), "late worker edit\n");
			mkdirSync(join(cwd, "new"));
			writeFileSync(join(cwd, "new/report"), "incoming\n");
			writeFileSync(join(cwd, "new/other"), "late sibling\n");
			return git(cwd, ...args);
		}),
		/preserved.*a\.txt.*new\/report/u,
	);
	strictEqual(git(worktree.path, "rev-parse", "HEAD"), worktree.base);
	strictEqual(readFileSync(join(worktree.path, "a.txt"), "utf8"), "late worker edit\n");
	strictEqual(readFileSync(join(worktree.path, "new/report"), "utf8"), "incoming\n");
	strictEqual(readFileSync(join(worktree.path, "new/other"), "utf8"), "late sibling\n");
});

test("a checkout write failure rolls back exact incoming files but keeps other edits in the same directory", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-partial");
	writeFileSync(join(root, "a.txt"), "incoming\n");
	mkdirSync(join(root, "new"));
	writeFileSync(join(root, "new/first"), "one\n");
	writeFileSync(join(root, "new/second"), "two\n");
	git(root, "add", "a.txt", "new");
	git(root, "commit", "-qm", "returned work");
	const target = git(root, "rev-parse", "HEAD");
	await rejects(
		fastForwardReturnedWork(worktree, target, async (cwd) => {
			writeFileSync(join(cwd, "a.txt"), "incoming\n");
			mkdirSync(join(cwd, "new"));
			writeFileSync(join(cwd, "new/first"), "one\n");
			writeFileSync(join(cwd, "new/second"), "late edit\n");
			writeFileSync(join(cwd, "new/other"), "not part of the merge\n");
			throw new Error("SSH work return (ff-only-merge): error: unable to create file new/second: Permission denied");
		}),
		/preserved.*new\/second/u,
	);
	strictEqual(readFileSync(join(worktree.path, "a.txt"), "utf8"), "one\n");
	strictEqual(git(worktree.path, "status", "--porcelain", "-uall"), "?? new/other\n?? new/second");
	strictEqual(readFileSync(join(worktree.path, "new/second"), "utf8"), "late edit\n");
	strictEqual(readFileSync(join(worktree.path, "new/other"), "utf8"), "not part of the merge\n");
});

const PROMPT = "PROMPT-TEXT rename the widget";

/** A ledger row for `id`, following `after` when it is a retry, and its sealed result. */
async function settle(
	id: string,
	after: string | null,
	result: Partial<RunResultDraft>,
	lineage: Partial<RunLineage> = {},
): Promise<void> {
	const { agentId, executionRole, connectionId, wireModelId, runtimeId, runtimeKind, cwd } = fixtureEnvelope(id);
	const row = { id, agentId, executionRole, connectionId, wireModelId, runtimeId, runtimeKind, cwd };
	const ledger = openRunRegistry();
	ledger.create({ ...row, task: PROMPT, sessionId: null });
	ledger.update(id, {
		lineage: { parentRunId: after, rootRunId: after ?? id, attempt: after === null ? 0 : 1, depth: 0, ...lineage },
	});
	await ledger.persist();
	await writeSettledRun(pancodeStateDir(), {
		...fixtureReceiptDraft(fixtureEnvelope(id)),
		task: PROMPT,
		output: { state: "final", text: "ANSWER-TEXT done", bytes: 16, truncated: false },
		...result,
	});
}

test("a failed attempt and the one that landed are one outcome, and only a check of the landed tree speaks for it (#105)", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-first");
	const verify = async (runId: string, check: string) => {
		const verification = await runHostVerification({
			runId,
			workerSuccessful: true,
			request: {
				resolvedVerification: [{ check, argv: ["true"], cwd: worktree.path, timeoutMs: 30_000, kind: "command" }],
				taskWorktree: worktree,
			},
		});
		if (verification === undefined) throw new Error("the check did not run");
		return verification;
	};
	writeFileSync(join(worktree.path, "a.txt"), "two\n");
	await settle("run-first", null, {
		outcome: "failed",
		exitCode: 1,
		hostVerification: await verify("run-first", "early"),
	});
	// The retry edits on in the same worktree, adding a file, so the early pass judged another tree.
	writeFileSync(join(worktree.path, "new.txt"), "new\n");
	const hostVerification = await verify("run-second", "final");
	const landed = await applyTaskWorktree({ worktree, apply: "merge", authoredPaths: null });
	await settle("run-second", "run-first", { worktree: landed, hostVerification });

	const outcome = await readTaskOutcome(pancodeStateDir(), "run-first");
	deepStrictEqual(await readTaskOutcome(pancodeStateDir(), "run-second"), outcome, "any attempt names the same task");
	strictEqual(outcome.taskId, "run-first");
	strictEqual(outcome.attemptCoverage, "complete");
	deepStrictEqual(
		outcome.attempts.map(({ runId, outcome: ended, compactions }) => [runId, ended, compactions]),
		[
			["run-first", "failed", "unknown"],
			["run-second", "succeeded", "unknown"],
		],
	);
	deepStrictEqual(
		[outcome.delivery, outcome.completion, outcome.review],
		["final", "succeeded", "unknown"],
		"an unreviewed run that finished is not a reviewed one",
	);
	deepStrictEqual(outcome.landing, {
		state: "landed",
		evidence: "sealed",
		receipt: landed.landing,
		checked: "passed",
	});
	deepStrictEqual(
		outcome.checks.map(({ check, result, landedTree }) => [check, result, landedTree]),
		[
			["early", "passed", false],
			["final", "passed", true],
		],
	);
	notStrictEqual(outcome.checks[0]?.tested.tree, "unknown");
	doesNotMatch(JSON.stringify(outcome), new RegExp(`PROMPT-TEXT|ANSWER-TEXT|${root}`, "u"));
});

const hostChecks = (check: string, exitCode: number): Pick<RunResultDraft, "hostVerification"> => ({
	hostVerification: {
		status: exitCode === 0 ? "verified" : "rejected",
		checks: [{ check, argv: ["t"], cwd: "/w", exitCode, durationMs: 1, memo: false, outputTail: "" }],
	},
});

test("the newest retry answers for a task, and a fleet's steps are no retries of the fleet or its plan step (#105)", async () => {
	const step = { rootRunId: "fleet-1", depth: 1 };
	await settle("builder", "fleet-1", {}, { ...step, attempt: 0 });
	await settle("repair-1", "fleet-1", { ...hostChecks("test", 1), outcome: "failed", exitCode: 1 }, step);
	await settle("repair-2", "fleet-1", hostChecks("test", 0), { ...step, attempt: 2 });
	await settle("child", "builder", {}, { ...step, depth: 2 });
	await settle("resumed", "fleet-0", {}, step);
	await settle("repair-2-retry-a", "repair-2", {}, { ...step, attempt: 3 });
	await settle("repair-2-retry-b", "repair-2", hostChecks("newest", 0), { ...step, attempt: 3 });
	const { runs } = readLedgerSnapshot(null, pancodeStateDir());
	const chain = (id: string) => attemptChain(runs, id).ids;
	for (const id of ["fleet-1", "builder", "repair-1", "child", "resumed"]) deepStrictEqual(chain(id), [id]);
	deepStrictEqual(chain("repair-2"), ["repair-2", "repair-2-retry-b"]);
	// The fleet's own id names its worktree, whose last checks are the newest step's.
	strictEqual(keptTaskRun(runs, "fleet-1").runResult?.hostVerification?.checks[0]?.check, "newest");
});

test("a check is published by its declared id, never the command line of a script's follow-up (#105)", async () => {
	await settle("run-lint", null, hostChecks("lint: node scripts/private/acme.mjs --token=abc", 0));
	const { checks } = await readTaskOutcome(pancodeStateDir(), "run-lint");
	deepStrictEqual(
		checks.map(({ check, result }) => [check, result]),
		[["lint", "passed"]],
	);
});

test("work a landing found already on the destination reads unknown, and unchanged is only for no work at all (#105)", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-hand");
	writeFileSync(join(worktree.path, "a.txt"), "two\n");
	await settle("run-hand", null, {
		worktree: await applyTaskWorktree({ worktree, apply: "preserve", authoredPaths: null }),
	});
	settleTaskWorktree(worktree);
	git(root, "merge", "-q", "--no-ff", "-m", "by hand", "pancode/task/run-hand");
	const { landing } = await executeTaskLand(planTaskLand({ root, ref: "run-hand", mode: "merge" }), {});
	strictEqual(landing?.changed, false);
	recordRunLanding("run-hand", landing);
	const unknown = { state: "unknown", evidence: "unknown", receipt: null, checked: "unknown" };
	deepStrictEqual((await readTaskOutcome(pancodeStateDir(), "run-hand")).landing, unknown);

	const idle = await createTaskWorktree(root, "run-idle");
	await settle("run-idle", null, {
		worktree: await applyTaskWorktree({ worktree: idle, apply: "merge", authoredPaths: null }),
	});
	strictEqual((await readTaskOutcome(pancodeStateDir(), "run-idle")).landing.state, "unchanged");
});

test("a check's tree is named without storing an untracked file in the repository or hashing a huge one (#105)", async () => {
	const root = repository();
	const worktree = await createTaskWorktree(root, "run-env");
	const tested = async (check: string) => {
		const verification = await runHostVerification({
			runId: "run-env",
			workerSuccessful: true,
			request: {
				resolvedVerification: [{ check, argv: ["true"], cwd: worktree.path, timeoutMs: 30_000, kind: "command" }],
				taskWorktree: worktree,
			},
		});
		return verification?.checks[0]?.tree;
	};
	const objects = () => git(root, "count-objects", "-v");
	const before = objects();
	writeFileSync(join(worktree.path, "creds.env"), "SECRET=hunter2\n");
	notStrictEqual((await tested("small"))?.content, undefined);
	strictEqual(objects(), before);
	truncateSync(join(worktree.path, "creds.env"), 16 * 1024 * 1024 + 1);
	const huge = await tested("huge");
	deepStrictEqual([huge?.untracked, huge?.content], [1, undefined]);
});

test("an advisory reply earns no change, and an older run's landing and checks read unknown (#105)", async () => {
	const nothing = { cwd: "/workspace", changedPaths: [], attribution: "observed-delta" as const };
	await settle("run-advice", null, { executionRole: "explorer", checkoutChanges: nothing });
	const advice = await readTaskOutcome(pancodeStateDir(), "run-advice");
	deepStrictEqual([advice.delivery, advice.completion], ["final", "succeeded"]);
	deepStrictEqual(advice.landing, { state: "none", evidence: "unknown", receipt: null, checked: "unknown" });

	// Settled before receipts and tested trees existed, and no longer in the ledger.
	const id = "run-older";
	await writeSettledRun(pancodeStateDir(), {
		...fixtureReceiptDraft(fixtureEnvelope(id)),
		worktree: {
			path: "/w",
			branch: "pancode/task/run-older",
			base: "b",
			diffHash: null,
			changedPaths: ["a.txt"],
			apply: "merge",
			applied: true,
			detail: "merged abc1234 onto main",
		},
	});
	const older = await readTaskOutcome(pancodeStateDir(), id);
	strictEqual(older.attemptCoverage, "unknown");
	deepStrictEqual(older.landing, { state: "unknown", evidence: "unknown", receipt: null, checked: "unknown" });
});

test("a main-agent run counts the compactions its session committed while it ran, and a worker's are unknown (#105)", async () => {
	const ctx = { sessionId: "session-1", agent: mainAgent("session-1") };
	const writer = await openCallJournal({
		directory: telemetrySessionDirectory(pancodeStateDir(), "session-1"),
		context: ctx,
		writer: { pancodeVersion: "test", piVersion: "test" },
	});
	const [wall, mono] = [Date.now(), performance.now()];
	const settled = (outcome: "committed" | "failed", afterMs: number) =>
		writer.enqueue({
			kind: "compaction.settled",
			data: { callIds: [newCallId()], outcome, checkpointTurnId: outcome === "committed" ? "turn-1" : null },
			ctx,
			wallMs: wall + afterMs,
			mono: mono + afterMs,
		});
	settled("committed", 1_000);
	settled("failed", 2_000);
	settled("committed", 60_000);
	await writer.close();
	const during = { startedAt: new Date(wall).toISOString(), endedAt: new Date(wall + 5_000).toISOString() };
	await settle("run-main", null, { agentId: "main-agent", ...during });
	await settle("run-worker", null, during);
	const compactions = async (id: string) =>
		(await readTaskOutcome(pancodeStateDir(), id)).attempts.map((attempt) => attempt.compactions);
	deepStrictEqual([await compactions("run-main"), await compactions("run-worker")], [[1], ["unknown"]]);
});
