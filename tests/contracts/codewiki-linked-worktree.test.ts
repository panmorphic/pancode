// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { codemapPath, serializeCodewiki, writeCodewiki } from "../../src/domains/context/codewiki/artifact.js";
import { executeCodewikiBuildOutcome } from "../../src/domains/context/codewiki/build-operation.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

test("a linked worktree's first map starts from the main checkout's and equals a full build", async (t) => {
	const isolated = await isolatePancodeEnv("pancode-codewiki-linked-");
	t.after(isolated.restore);
	const [main, linked] = [join(isolated.dir, "main"), join(isolated.dir, "linked")];
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
	mkdirSync(join(main, "src"), { recursive: true });
	writeFileSync(join(main, ".gitignore"), "/src/util.js\n");
	writeFileSync(join(main, "src/app.ts"), 'import { port } from "./util.js";\nexport const app = port;\n');
	writeFileSync(join(main, "src/util.ts"), "export const port = 1;\n");
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "one");
	git("worktree", "add", "-q", linked);
	// Only the main checkout has this build output, and it shadows src/util.ts there.
	writeFileSync(join(main, "src/util.js"), "export const port = 1;\n");
	const build = async (kind: "build" | "ensure", cwd: string) => {
		const outcome = await executeCodewikiBuildOutcome(
			kind === "build"
				? { kind, cwd, language: "typescript" }
				: { kind, cwd, language: "typescript", current: null, previous: null },
		);
		assert.ok(outcome.codewiki);
		return outcome.codewiki;
	};
	const mainMap = await build("build", main);
	// A mark no build of the linked tree makes, which shows where an unchanged file's record came from.
	writeCodewiki(main, {
		...mainMap,
		files: mainMap.files.map((file) => (file.path === "src/util.ts" ? { ...file, summary: "seed" } : file)),
	});
	const written = readFileSync(codemapPath(main), "utf8");

	const seeded = await build("ensure", linked);
	assert.equal(seeded.files.find((file) => file.path === "src/util.ts")?.summary, "seed");
	const full = await build("build", linked);
	assert.notDeepEqual(full.edges, mainMap.edges);
	const unmarked = { ...seeded, files: seeded.files.map(({ summary: _summary, ...file }) => file) };
	assert.equal(serializeCodewiki(unmarked), serializeCodewiki(full));
	assert.equal(readFileSync(codemapPath(main), "utf8"), written);
});
