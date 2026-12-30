// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
import { closeSync, lstatSync, openSync, readdirSync, readSync, type Stats } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import { cwdHash } from "../../core/cwd-hash.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { pancodeCachePath, pancodeStatePath } from "../../core/xdg.js";
import { readSessionMetaFile, sessionHeaderIssue } from "../../engine/session.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
import { createRedactionTally, redactSecretsText } from "../../lib/secrets/redact.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import type { SessionMeta } from "./contract.js";
import type { ConversationHit, ConversationLine, FindRequest } from "./find.js";
import { type ListingCache, openListingCache } from "./listing-cache.js";
import { operatorTypedText, stripInjectedPreamble } from "./listing-scan.js";
import { payloadText } from "./message-projection.js";

const root = join(pancodeStatePath(), "sessions");
const controller = new AbortController();
const { signal } = controller;
const caches = new Map<string, ListingCache>();
const { request, stopped }: { request: FindRequest; stopped: Int32Array } = workerData;
const cancelled = () => Atomics.load(stopped, 0) !== 0;

interface Ledger {
	id: string;
	bucket: string;
	path: string;
	stat: Stats;
}

function directories(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((d) => d.isDirectory() && !/[\p{Cc}\\]/u.test(d.name))
			.map((d) => d.name);
	} catch {
		return [];
	}
}

function ledgers(buckets: string[], here = false): Ledger[] {
	const files: Ledger[] = [];
	for (const bucket of buckets) {
		for (const id of directories(join(root, bucket))) {
			if (cancelled()) return [];
			if ("read" in request && id !== request.read) continue;
			if ("session" in request && (id === request.session) !== here) continue;
			const path = join(bucket, id, "current.jsonl");
			try {
				const stat = lstatSync(join(root, path));
				if (stat.isFile() && stat.size) files.push({ id, bucket, path, stat });
			} catch {
				// The session may have disappeared since enumeration.
			}
		}
	}
	return files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
}

function* pages() {
	const current = cwdHash(request.cwd);
	const buckets = directories(root);
	const local = buckets.filter((b) => b === current);
	const others = buckets.filter((b) => b !== current);
	if ("session" in request && request.session) {
		const here = ledgers(local, true);
		yield here.length ? here : ledgers(others, true);
	}
	for (const group of [local, others]) {
		const files = ledgers(group);
		for (let i = 0; i < files.length; ) {
			const limit = i === 0 ? 2 : i === 2 ? 32 : 192;
			yield files.slice(i, i + limit);
			i += limit;
		}
	}
}

function clean(text: string): string {
	const plain = stripVTControlCharacters(text)
		.replace(/\r\n?/gu, "\n")
		.replace(/[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}]/gu, " ");
	return redactSecretsText(redactSecretString(plain), createRedactionTally());
}

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();

function metadata(file: Ledger): SessionMeta | null {
	const path = join(root, file.bucket, file.id, "meta.json");
	if (!lstatSync(path).isFile()) return null;
	const read = readSessionMetaFile(path, file.id);
	if (!read.ok || read.meta.id !== file.id || read.meta.cwdHash !== file.bucket) return null;
	const meta = read.meta as SessionMeta;
	if (meta.lookback?.origin === "agent-launched" || /[\p{Cc}\p{Cf}]/u.test(meta.cwd)) return null;
	// rg adds a newline to an incomplete final record. Check the actual append boundary.
	const fd = openSync(join(root, file.path), "r");
	try {
		const tail = Buffer.alloc(3);
		readSync(fd, tail, 0, 3, file.stat.size - 3);
		if (!/\}\r?\n$/u.test(tail.toString())) return null;
	} finally {
		closeSync(fd);
	}
	return meta;
}

function titleOf(file: Ledger, meta: SessionMeta, fallback: string): string {
	let cache = caches.get(file.bucket);
	if (!cache) {
		cache = openListingCache(file.bucket, pancodeCachePath());
		caches.set(file.bucket, cache);
	}
	const facts = cache.get(file.id, file.stat);
	const name = facts?.name ?? meta.name;
	return oneLine(clean((typeof name === "string" && name) || facts?.preview || fallback)).slice(0, 100);
}

function project(file: Ledger, records: string[], needle: string): ConversationLine[] {
	const [header, ...messages] = records;
	if (!header || !messages.length) return [];
	const first = JSON.parse(header);
	if (first.id !== file.id || sessionHeaderIssue([first], file.path, file.id)) return [];
	const lines: ConversationLine[] = [];
	for (const record of messages) {
		if (cancelled()) return [];
		let row: Record<string, unknown>;
		try {
			row = JSON.parse(record);
		} catch {
			// The writer ends a line a crash cut short and goes on. Resume skips that line, and so does this.
			continue;
		}
		const { kind, turnId, role, payload } = row;
		if (kind !== "message" || (role !== "user" && role !== "assistant") || typeof turnId !== "string") return [];
		const text = role === "user" ? operatorTypedText(payload, "lines") : payloadText(payload);
		if (!text || (needle && !oneLine(text).toLowerCase().includes(needle))) continue;
		const visible = clean(stripInjectedPreamble(text));
		if (!visible.trim()) continue;
		if (!needle) lines.push({ turn: turnId, role, text: visible });
		else {
			const sentence = oneLine(visible);
			if (sentence.toLowerCase().includes(needle)) lines.push({ turn: turnId, role, text: sentence });
		}
	}
	return lines;
}

function snippet(text: string, needle: string) {
	const at = text.toLowerCase().indexOf(needle);
	const start = Math.max(0, Math.min(at - Math.floor((160 - needle.length) / 2), text.length - 160));
	return text.slice(start, start + 160).replace(/\p{Cs}/gu, "");
}

function scanLines(file: Ledger, envelope: RegExp, literal: RegExp): string[] {
	const fd = openSync(join(root, file.path), "r");
	try {
		const buffer = Buffer.allocUnsafe(128 * 1024);
		const decoder = new TextDecoder();
		const records: string[] = [];
		let pending = "";
		while (!cancelled()) {
			const count = readSync(fd, buffer);
			if (!count) break;
			const lines = (pending + decoder.decode(buffer.subarray(0, count), { stream: true })).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) {
				if (cancelled()) return [];
				if (envelope.test(line) && (!line.startsWith('{"kind"') || literal.test(line))) records.push(line);
			}
		}
		return pending ? [] : records;
	} finally {
		closeSync(fd);
	}
}

async function scan(rg: string, files: Ledger[], pattern: string) {
	const records = new Map<string, string[]>();
	let pending = "";
	const decoder = new TextDecoder();
	const result = await runCommandVector(
		rg,
		["--no-config", "-j8", "-H", "-0", "--no-heading", "--no-line-number", "-f", "-", "--", ...files.map((f) => f.path)],
		{
			cwd: root,
			workspaceRoot: root,
			input: pattern,
			signal,
			killGraceMs: 50,
			output: {
				onStdout(chunk) {
					const rows = (pending + decoder.decode(chunk, { stream: true })).split("\n");
					pending = rows.pop() ?? "";
					for (const row of rows) {
						const end = row.indexOf("\0");
						const path = row.slice(0, end);
						const lines = records.get(path) ?? [];
						lines.push(row.slice(end + 1));
						records.set(path, lines);
					}
				},
			},
		},
	);
	if (result.exitCode === null && !signal.aborted) throw new Error("Could not search conversations");
	return records;
}

async function find() {
	const rg = findExecutableOnPath("rg");
	const needle = "text" in request ? oneLine(request.text).toLowerCase() : "";
	if ("text" in request && (!needle || needle.length > 160)) return parentPort?.postMessage([]);
	// Filter on the ledger envelope, never on a role quoted inside a tool result.
	const literal = JSON.stringify(needle)
		.slice(1, -1)
		.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
		.replaceAll(" ", String.raw`(?: |\\[nrt])+`);
	const envelope = /^\{"type":"session"|^[^{]|^\{[^"]|^\{"kind":"message",[^}]*?"role":"(user|assistant)"/u;
	const contains = new RegExp(literal, "iu");
	const pattern = envelope.source + (literal ? `.*(?i:${literal})` : "");
	let left = 30;
	let first = true;
	for (const page of pages()) {
		if (cancelled()) return;
		const here = first && "session" in request && !!request.session;
		const records = rg && !here ? await scan(rg, page, pattern) : null;
		const hits: ConversationHit[] = [];
		for (const file of page) {
			if (cancelled() || !left) break;
			try {
				const lines = project(file, records ? (records.get(file.path) ?? []) : scanLines(file, envelope, contains), needle);
				if (!lines.length) continue;
				const meta = metadata(file);
				if (!meta) continue;
				if ("read" in request) {
					if (meta.cwd === request.cwd) {
						parentPort?.postMessage(lines);
						return;
					}
					continue;
				}
				const current = file.id === request.session;
				const title = titleOf(file, meta, lines[0]?.text ?? "Conversation");
				for (const line of lines.reverse().slice(0, current ? 6 : left)) {
					hits.push({
						session: file.id,
						turn: line.turn,
						cwd: meta.cwd,
						title,
						snippet: snippet(line.text, needle),
						at: Math.trunc(file.stat.mtimeMs),
					});
					if (!current) left--;
				}
				if (!here && (first || !rg)) {
					first = false;
					parentPort?.postMessage(hits.splice(0));
				}
			} catch {
				// A damaged ledger or a concurrent removal must not hide other conversations.
			}
		}
		// An empty first batch releases name results when this conversation has no match.
		if (here || hits.length) parentPort?.postMessage(hits);
		first = false;
		if (!left || cancelled()) return;
	}
}

parentPort?.once("message", () => controller.abort());
void find().finally(() => parentPort?.close());
