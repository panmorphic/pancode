// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import type { Interview } from "@pancode/sdk/extension";
import { requestedHubLines } from "../../src/core/views/hub-card.js";
import { applyHubAction, planHubAction } from "../../src/domains/hub/index.js";
import { listInstalledPackages } from "../../src/domains/plugins/index.js";
import { runParkedInterview } from "../../src/tools/extension-interview.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function cardExtension(cwd: string): string {
	const root = join(cwd, "source");
	mkdirSync(root);
	writeFileSync(
		join(root, "pancode-extension.json"),
		JSON.stringify({
			id: "card-probe",
			name: "Card probe",
			version: "1.0.0",
			description: "Exercise approval lines",
			runtime: {
				api: 2,
				entrypoint: "extension.mjs",
				permissions: { net: true },
				services: { model: { sessionTokens: 2000, maxOutputTokens: 100 } },
				hooks: [{ on: "before_tool", tools: ["read"], timeoutMs: 1000, onTimeout: "pass", onError: "pass" }],
			},
		}),
	);
	writeFileSync(join(root, "extension.mjs"), "export default () => {};\n");
	return root;
}

it("approves an installed program later, keeps independent grants and reopens only changed lines", async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const cwd = env.dir;
	const source = cardExtension(cwd);
	const ref = "extension:card-probe";
	const copy = () => listInstalledPackages(cwd, { all: true }).find((item) => item.id === "card-probe")?.extension;
	const install = planHubAction({ operation: "install", ref: source, cwd });
	deepStrictEqual(requestedHubLines(install.reviews?.[0]?.card ?? []), ["program", "network", "model"]);
	const result = applyHubAction(install, { allow: ["model"] });
	equal(result.committed, 1, JSON.stringify(result.outcomes));
	deepStrictEqual(result.off?.[0]?.lines, ["program", "network"]);
	equal(copy()?.loadable, false);
	deepStrictEqual(
		applyHubAction(planHubAction({ operation: "allow", cwd, ref }), { allow: ["program"] }).off?.[0]?.lines,
		["network"],
	);
	ok(copy()?.loadable);
	equal(copy()?.modelDenied, undefined);
	ok(copy()?.networkDenied);

	writeFileSync(join(source, "README.md"), "Only text changed.");
	const text = planHubAction({ operation: "update", ref, cwd });
	ok(text.applicable, JSON.stringify(text.steps));
	deepStrictEqual(requestedHubLines(text.reviews?.[0]?.card ?? []), []);
	equal(applyHubAction(text).committed, 1);
	ok(copy()?.loadable);
	ok(copy()?.networkDenied);

	mkdirSync(join(source, "docs"));
	writeFileSync(join(source, "docs", "guide.md"), "Program input\n");
	const docs = planHubAction({ operation: "update", ref, cwd });
	deepStrictEqual(requestedHubLines(docs.reviews?.[0]?.card ?? []), ["program"]);
	equal(applyHubAction(docs, { allow: ["program"] }).committed, 1);
	ok(copy()?.loadable);

	writeFileSync(join(source, "README.js"), "export const value = 1;");
	const code = planHubAction({ operation: "update", ref, cwd });
	deepStrictEqual(requestedHubLines(code.reviews?.[0]?.card ?? []), ["program"]);
	equal(applyHubAction(code).committed, 1);
	equal(copy()?.loadable, false);
	const installed = copy();
	ok(installed);
	writeFileSync(join(installed.rootPath, "extension.mjs"), "changed after install");
	match(
		applyHubAction(planHubAction({ operation: "allow", cwd, ref }), { allow: ["program"] }).outcomes[0]?.error?.message ??
			"",
		/drift/,
	);
});

it("binds project trust to the selected lines, including grants made after install", async (t) => {
	const env = await isolatePancodeEnv();
	t.after(() => env.restore());
	const cwd = env.dir;
	const source = cardExtension(cwd);
	const ref = "extension:card-probe";
	const copy = () => listInstalledPackages(cwd, { all: true }).find((item) => item.id === "card-probe");
	const result = applyHubAction(planHubAction({ operation: "install", ref: source, scope: "project", cwd }));
	equal(result.committed, 1, JSON.stringify(result.outcomes));
	equal(copy()?.loadable, false);
	applyHubAction(planHubAction({ operation: "allow", cwd, ref }), { allow: ["program"] });
	ok(copy()?.loadable);
	applyHubAction(planHubAction({ operation: "allow", cwd, ref }), { allow: ["network"] });
	ok(copy()?.loadable);
	const file = join(cwd, ".pancode", "plugins", "state.json");
	const state = JSON.parse(readFileSync(file, "utf8"));
	state.installed[ref].allow.model = true;
	writeFileSync(file, JSON.stringify(state));
	ok(copy()?.trustBlocked);
	equal(copy()?.loadable, false);
});

it("records the checkpoints a parked extension interview reached", async () => {
	const interview: Interview = {
		id: "gate",
		title: "Gates",
		step: {
			key: "gate.one",
			questions: [
				{
					id: "choice",
					label: "Approve the plan?",
					kind: "single",
					checkpoint: "plan-introduction",
					options: [{ value: "approve", label: "Approve" }],
				},
			],
		},
	};
	const parked = await runParkedInterview(
		{ ask: async () => ({ answers: [{ question: "Approve the plan?", answer: "Approve", options: ["Approve"] }] }) },
		interview,
		{ extensionId: "desk", title: "Desk" },
		async () => ({ done: true, text: "sealed" }),
	);
	deepStrictEqual(parked.checkpoints, ["plan-introduction"]);
});
