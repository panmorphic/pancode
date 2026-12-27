// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["climb"],
	summary: "improve one measured number round by round, keeping only real gains",
	hidden: false,
	positionals: [{ name: "task", optional: true, variadic: true }],
	flags: {
		check: { kind: "value", value: "id", required: true },
		metric: { kind: "value", value: "key", required: true },
		direction: { kind: "value", choices: ["min", "max"], required: true },
		rounds: { kind: "count", required: true },
		coder: { kind: "value", value: "connection/model", repeatable: true },
		gate: { kind: "value", value: "id", repeatable: true },
		holdout: { kind: "value", value: "id" },
		trials: { kind: "count", min: 3, max: 7 },
		"min-gain": { kind: "value", value: "percent" },
		"max-time": { kind: "duration", bareUnit: "m" },
		"max-cost-usd": { kind: "value", value: "usd", type: "number" },
		json: { kind: "boolean" },
	},
	effects: ["model", "write-local"],
	exit: { codes: [0, 1, 2, 4, 124, 129, 130, 143] },
	longRunning: true,
});

export const leaves = [
	defineCommandSpec({
		path: ["climb", "list"],
		summary: "list this repository's climbs",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["climb", "show"],
		summary: "show a climb's rounds, what was kept and where the result is",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["climb", "resume"],
		summary: "go on with a climb that stopped early",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: {
			hint: { kind: "value", value: "text" },
			"max-time": { kind: "duration", bareUnit: "m" },
			"max-cost-usd": { kind: "value", value: "usd", type: "number" },
			json: { kind: "boolean" },
		},
		effects: ["model", "write-local"],
		longRunning: true,
	}),
] as const;

export const notes = `Each round starts from the best commit so far and works in its own copy; your checkout is never touched.
A change stays only when the number beats the one before it in repeated runs. The result is a branch you can merge.
From round 2 on, each coder also reads what earlier rounds changed, what that gained and whether it stayed.

  --check, --metric, --direction
                  the check to run, the key of the number it prints, and which way is better
  --coder         a model that tries each round, up to 4 at once; the default is your coder's model
  --gate          a check every change must pass to stay; checks are declared in .pancode/verifiers.yaml
  --holdout       a second check that prints the same number, measured only when the climb stops, start against result.
                  It decides nothing, and no coder is told of it. A coder can still read the list of checks and this
                  one's files in its copy, so it shows a gain that fits only one benchmark; it does not stop a coder
                  that goes looking
  --trials        runs of each version in a comparison, 3 to 7 (default 7)
  --min-gain      the smallest gain worth keeping (default 5%)
  --max-time, --max-cost-usd
                  stop the climb at a time (exit 124) or an amount spent (exit 4); resume goes on
  --hint          on resume: what you want the coders of later rounds to know. It stays for later resumes, and a new
                  hint takes its place

example:
  pancode climb "Make the parser faster" --check bench --metric ms --direction min --rounds 5 --gate tests
`;
