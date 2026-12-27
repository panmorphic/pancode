// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["arena"],
	summary: "give 2 to 4 models one task, vote blind on what each built and keep the best on a branch",
	hidden: false,
	positionals: [{ name: "task", optional: true, variadic: true }],
	flags: {
		coder: { kind: "value", value: "connection/model", repeatable: true },
		rounds: { kind: "count" },
		pick: { kind: "value", choices: ["vote", "judge", "check", "none"] },
		without: { kind: "value", value: "unit" },
		check: { kind: "value", value: "id" },
		metric: { kind: "value", value: "key", needs: "--check" },
		direction: { kind: "value", choices: ["min", "max"], needs: "--check" },
		gate: { kind: "value", value: "id", repeatable: true },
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
		path: ["arena", "vote"],
		summary: "pick a round's winner before you know who built what",
		hidden: false,
		positionals: [{ name: "id" }, { choices: ["A", "B", "C", "D", "tie", "none"] }],
		flags: { round: { kind: "count" }, json: { kind: "boolean" } },
	}),
	defineCommandSpec({
		path: ["arena", "standings"],
		summary: "rank the coders by the rounds they won in this repository",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["arena", "list"],
		summary: "list this repository's arenas",
		hidden: false,
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["arena", "show"],
		summary: "show an arena's rounds, what was kept and where the result is",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: { json: { kind: "boolean" } },
		effects: ["read"],
	}),
	defineCommandSpec({
		path: ["arena", "resume"],
		summary: "go on with an arena that stopped early",
		hidden: false,
		positionals: [{ name: "id" }],
		flags: {
			"max-time": { kind: "duration", bareUnit: "m" },
			"max-cost-usd": { kind: "value", value: "usd", type: "number" },
			json: { kind: "boolean" },
		},
		effects: ["model", "write-local"],
		longRunning: true,
	}),
] as const;

export const notes = `Every coder starts from your last commit and works in its own copy; your checkout is never touched.
You see the changes as A, B, C and D, and who built which only after your vote. The winner is a branch you can merge.

  --coder         a model that takes part; give it 2 to 4 times
  --pick          who picks the winner: you (vote, the default), a judge model, or a check that prints a number;
                  none only compares how often each coder passed its --gate, and what a run took
  --without       find out whether a rule or a skill helps: each of 8 rounds runs one coder with it and one without it.
                  Name a section (PANCODE.md#tests), a rule file without paths (.pancode/rules/style.md) or skill:<name>,
                  and a --gate; --coder is given once, or left out for the coder agent's own model
  --check, --metric, --direction
                  with --pick check: the check to run, the key of its number, and which way is better
  --gate          a check every change must pass to win; checks are declared in .pancode/verifiers.yaml
  --max-time, --max-cost-usd
                  stop the arena at a time (exit 124) or an amount spent (exit 4); resume goes on

example:
  pancode arena "Speed up the CSV parser" --coder openai/gpt-5.5 --coder anthropic/claude-opus-5-6 --gate tests
  pancode arena "Add a --json flag to the export command" --without PANCODE.md#tests --gate tests --max-cost-usd 10
`;
