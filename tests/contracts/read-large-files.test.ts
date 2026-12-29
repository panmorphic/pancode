// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { configureGuardrails } from "../../src/core/guardrails.js";
import { estimateAgentMessageTokens, IMAGE_CHAR_ESTIMATE } from "../../src/domains/session/context-accounting.js";
import { finalizeObservation, type Observation, reserveObservation } from "../../src/tools/observation.js";
import { READ_SCAN_CHUNK_BYTES, type ReadFileIdentity, readTool } from "../../src/tools/read.js";
import { isolatePancodeEnvForTest, makeScratchHome, type ScratchHome } from "../harness/scratch-env.js";

beforeEach((t) => isolatePancodeEnvForTest(t, "pancode-read-large-files-env-"));

interface ReadArgs {
	offset?: number;
	limit?: number;
	tail?: number;
	line_numbers?: boolean;
}

function identity(path: string): ReadFileIdentity {
	const stat = statSync(path);
	return { bytes: stat.size, mtimeMs: stat.mtimeMs };
}

async function read(path: string, args: ReadArgs = {}) {
	const result = await readTool.run({ path, ...args });
	ok(result.kind === "ok", result.kind === "error" ? result.message : "ok");
	const observation = result.details?.observation as Observation;
	ok(observation);
	const notice = result.output.indexOf("\n\n[read:");
	const body = notice < 0 ? result.output : result.output.slice(0, notice);
	const file = result.details?.file as ReadFileIdentity;
	return { body, observation, output: result.output, file, details: result.details ?? {} };
}

async function refusal(path: string, args: ReadArgs = {}) {
	const result = await readTool.run({ path, ...args });
	ok(result.kind === "error", result.kind === "ok" ? `unexpected ok result: ${result.output.slice(0, 120)}` : "error");
	return { message: result.message, file: result.details?.file as ReadFileIdentity | undefined };
}

describe("read image delivery", () => {
	const contextWindow = 1_048_576;
	const options = {
		sessionId: "read-images",
		contextWindow,
		toolResultMaxBytes: 65_536,
		supportsImages: true,
	} as const;
	const png = "site/assets/guides/panterm-tabs-panes.png";
	const retries = [png, "site/assets/city/arena.webp", "site/assets/city/climb.webp"];
	beforeEach(() => configureGuardrails({ readMaxBytes: 128 * 1024 }));
	afterEach(() => configureGuardrails(undefined));

	it("fits five parallel screenshots in the remaining turn budget without holding five full read caps", async () => {
		const turn = { ...options, turnId: "parallel" };
		const used = 671_910;
		finalizeObservation({
			tool: "read",
			unit: "lines",
			output: "x".repeat(used),
			shownCount: 1,
			totalCount: 1,
			truncated: false,
			reservation: reserveObservation(used, turn),
		});
		const paths = ["site/assets/guides/panterm-routes.png", "site/assets/guides/tui-worker-list.png", ...retries];
		const results = await Promise.all(paths.map((path) => readTool.run({ path }, turn)));
		for (const [index, result] of results.entries()) {
			ok(result.kind === "ok" && result.images?.length === 1, `not delivered: ${paths[index]}`);
		}
	});

	async function readJpeg(path: string, turnId: string) {
		const turn = { ...options, turnId };
		const result = await readTool.run({ path }, turn);
		ok(result.kind === "ok" && result.images?.length === 1, `not delivered: ${path}`);
		const [image] = result.images;
		ok(image);
		strictEqual(image.mimeType, "image/jpeg");
		const content = [{ type: "text", text: result.output }, image];
		return { turn, image, output: result.output, result: { content, details: result.details } };
	}

	it("reports encoded bytes but charges the fixed image token estimate consistently for each retry", async (t) => {
		for (const [index, path] of retries.entries()) {
			const { turn, image, output, result } = await readJpeg(path, `pricing-${index}`);
			const { shownBytes } = result.details?.observation as Observation;
			strictEqual(shownBytes, Buffer.byteLength(output) + Buffer.byteLength(image.data));
			ok(shownBytes <= options.toolResultMaxBytes);
			const message = { role: "toolResult", content: result.content };
			const persisted = { role: "tool_result", payload: { toolName: "read", result } };
			ok(Buffer.byteLength(JSON.stringify(persisted)) < statSync(path).size, `original stored: ${path}`);
			const live = estimateAgentMessageTokens(message);
			const stored = estimateAgentMessageTokens(persisted);
			const pool = reserveObservation(1, turn).usedBeforeBytes / 4;
			t.diagnostic(`${path}: ${shownBytes} B; tokens: live=${live}, stored=${stored}, pool=${pool}`);
			// Fixed 1,200-token image estimate (IMAGE_CHAR_ESTIMATE / 4) plus the short text label and message overhead.
			const fixed = IMAGE_CHAR_ESTIMATE / 4;
			const costs = [live, stored, pool];
			ok(
				costs.every((tokens) => tokens >= fixed && tokens <= fixed + 64),
				`${path}: ${costs} tokens`,
			);
			ok(Math.max(...costs) - Math.min(...costs) <= 32, `${path}: inconsistent charges ${costs}`);
		}
	});
});

describe("read windowed reader", () => {
	let scratch: ScratchHome;
	beforeEach(() => {
		scratch = makeScratchHome("pancode-read-large-");
		configureGuardrails({ readMaxBytes: 1024 });
	});
	afterEach(() => {
		configureGuardrails(undefined);
		scratch.cleanup();
	});

	it("refuses malformed UTF-8 inside the shown window with the failing byte offset and a hint", async () => {
		const path = join(scratch.dir, "latin1.txt");
		writeFileSync(path, Buffer.concat([Buffer.from("abc\n"), Buffer.from([0xff]), Buffer.from("def\n")]));
		const bad = await refusal(path);
		match(bad.message, /not valid UTF-8 text: byte 0xFF at byte offset 4 of 9B/);
		match(bad.message, /data capability/);
		match(bad.message, /run_script/);
		ok(!bad.message.includes("�"));
		deepStrictEqual(bad.file, identity(path));

		const truncated = join(scratch.dir, "cut.txt");
		writeFileSync(truncated, Buffer.concat([Buffer.from("ok\n"), Buffer.from([0xe2, 0x82])]));
		match((await refusal(truncated)).message, /byte 0xE2 at byte offset 3/);

		const surrogate = join(scratch.dir, "surrogate.txt");
		writeFileSync(surrogate, Buffer.from([0x61, 0xed, 0xa0, 0x80, 0x0a]));
		match((await refusal(surrogate)).message, /byte 0xA0 at byte offset 2/);

		// Bytes outside the shown window are never decoded, so a bad byte far
		// down the file leaves an earlier page readable and refuses the page
		// that would show it, with its absolute offset.
		const far = join(scratch.dir, "far.txt");
		const filler = "x".repeat(3000);
		writeFileSync(far, Buffer.concat([Buffer.from(`first\n${filler}\n`), Buffer.from([0xff]), Buffer.from("\n")]));
		const first = await read(far, { offset: 1, limit: 1 });
		strictEqual(first.body, "first\n");
		match((await refusal(far, { tail: 1 })).message, /byte offset 3007 of/);
		match((await refusal(far, { offset: 3 })).message, /byte offset 3007 of/);
	});

	it("refuses NUL bytes in the first chunk and in the shown window as binary", async () => {
		const path = join(scratch.dir, "binary.dat");
		writeFileSync(path, Buffer.from([0x61, 0x00, 0x62, 0x0a]));
		for (const args of [{}, { tail: 1 }, { offset: 1, limit: 1 }]) {
			const refused = await refusal(path, args);
			match(refused.message, /looks binary: NUL byte at byte offset 1 of 4B/);
			match(refused.message, /run_script/);
			deepStrictEqual(refused.file, identity(path));
		}
		const late = join(scratch.dir, "late-nul.txt");
		const prefix = "y".repeat(READ_SCAN_CHUNK_BYTES + 5000);
		writeFileSync(late, Buffer.concat([Buffer.from(`${prefix}\nclean\n`), Buffer.from([0x00]), Buffer.from("\n")]));
		const clean = await read(late, { offset: 2, limit: 1 });
		strictEqual(clean.body, "clean\n");
		match((await refusal(late, { tail: 1 })).message, new RegExp(`NUL byte at byte offset ${prefix.length + 7} of`));
	});

	it("says an image the spent observation pool refused was not delivered, and keeps the line hint for text", async () => {
		const options = { sessionId: "read-pool-refusal", turnId: "turn-1" };
		for (let round = 0; round < 64; round += 1) {
			const reservation = reserveObservation(4 * 1024 * 1024, options);
			if (reservation.exhausted) break;
			finalizeObservation({
				tool: "read",
				unit: "lines",
				output: "x".repeat(reservation.callCapBytes),
				shownCount: 1,
				totalCount: 1,
				truncated: false,
				reservation,
			});
		}
		const image = join(scratch.dir, "shot");
		writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
		const refusedImage = await readTool.run({ path: image }, options);
		ok(refusedImage.kind === "ok");
		strictEqual(refusedImage.images, undefined);
		strictEqual(refusedImage.details?.notExecuted, "observation_budget");
		match(refusedImage.output, /The image was not delivered\. Read it again by itself next turn\./u);
		doesNotMatch(refusedImage.output, /offset|limit\b|grep/u);

		// A worker's pool is its run's and never refills, so the notice must not promise a retry.
		const worker = { runId: "r1", observationRunPool: { limitBytes: 64 * 1024, resultCapBytes: 32 * 1024 } };
		for (let round = 0; round < 8; round += 1) {
			const reservation = reserveObservation(64 * 1024, worker);
			if (reservation.exhausted) break;
			finalizeObservation({
				tool: "read",
				unit: "lines",
				output: "x".repeat(reservation.callCapBytes),
				shownCount: 1,
				totalCount: 1,
				truncated: false,
				reservation,
			});
		}
		const refusedInRun = await readTool.run({ path: image }, worker);
		ok(refusedInRun.kind === "ok");
		match(refusedInRun.output, /this run's budget does not refill: report it as unread\./u);

		const text = join(scratch.dir, "notes.txt");
		writeFileSync(text, "one\ntwo\n");
		const refusedText = await readTool.run({ path: text }, options);
		ok(refusedText.kind === "ok");
		strictEqual(refusedText.details?.notExecuted, "observation_budget");
		match(refusedText.output, /Use offset\/limit in a follow-up turn or grep\/find for a narrower section\./u);
		doesNotMatch(refusedText.output, /The image was not delivered/u);
	});
});
