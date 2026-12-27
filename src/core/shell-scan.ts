// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basenameToken } from "./command-token.js";
import { type HeredocReader, heredocReader } from "./heredoc-reader.js";

// `(` and `)` open and close a subshell or group; each side starts a new command.
export const COMMAND_SEPARATORS = new Set([";", "&", "&&", "||", "|", "(", ")"]);

export const SHELL_REDIRECTIONS = new Set([">", ">>", "<", "<<", "<<<", "<&", ">&", "<>", ">|", "&>", "&>>"]);

export const SHELL_WRITE_REDIRECTIONS = new Set([">", ">>", ">&", "<>", ">|", "&>", "&>>"]);

/** Quote context of one decoded run inside a {@link ShellToken}, recorded by the lexer. */
type ShellWordSpanKind = "plain" | "double" | "literal";

export interface ShellWordSpan {
	text: string;
	kind: ShellWordSpanKind;
}

export interface ShellToken {
	value: string;
	operator: boolean;
	quoted: boolean;
	start: number;
	end: number;
	/** Decoded word runs by quote kind; absent when the entire word is plain unquoted text. */
	spans?: ShellWordSpan[];
	/** Scripts of the `$(...)`, backtick, `<(...)`, and `>(...)` substitutions this word carries. */
	substitutions?: string[];
	/**
	 * The word begins with a reference the shell expands to the home directory:
	 * an unquoted `~`, or `$HOME` and `${HOME}` outside single quotes. `value`
	 * still holds the literal text. Absent for `'~/x'`, `"~/x"` and `'$HOME/x'`.
	 */
	homeRelative?: true;
	hiddenContent?: boolean;
	ansiCQuoted?: boolean;
	/** The command ends inside this word's quote, so the shell reads the rest differently or not at all. */
	unterminated?: true;
	/** The word carries an unquoted, unescaped `{`, so bash can brace-expand it. */
	unquotedBrace?: true;
	/** Present only when a word mixes an unquoted `{` with quoted/escaped `{`, `}`, or `,` (sentinels `\ue003`/`\ue004`/`\ue005`). */
	braceSafeValue?: string;
	/** The word executes a command substitution (`$(...)` or backticks, including an unmatched backtick). */
	commandSubstitution?: true;
}

/** Shells a bare wrapper may name: the bare name only, never a path. */
export const BARE_WRAPPER_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "dash", "zsh"]);

/** More here-documents than this in one command are left in place. */
export const MAX_HEREDOCS = 64;

/** The `$(...)` and backtick substitutions an unquoted here-document body runs, each with its offset in `body`. */
function heredocSubstitutions(body: string): Array<{ start: number; text: string }> {
	const substitutions: Array<{ start: number; text: string }> = [];
	for (let index = 0; index < body.length; index += 1) {
		const char = body[index];
		if (char === "\\" && /[$`\\\n]/u.test(body[index + 1] ?? "")) {
			index += 1;
			continue;
		}
		const close =
			char === "$" && body[index + 1] === "("
				? matchingParen(body, index + 1)
				: char === "`"
					? matchingBacktick(body, index)
					: null;
		if (close === null) continue;
		substitutions.push({ start: index, text: body.slice(index, close + 1) });
		index = close;
	}
	return substitutions;
}

export function shellCommandArguments(segment: ReadonlyArray<ShellToken>): string[] {
	return shellCommandWords(segment).map((token) => token.value);
}

/** {@link shellCommandArguments} with the tokens kept, for a reader that needs more than the text. */
export function shellCommandWords(segment: ReadonlyArray<ShellToken>): ShellToken[] {
	const args: ShellToken[] = [];
	for (let index = 0; index < segment.length; index += 1) {
		const token = segment[index];
		if (token === undefined) continue;
		if (token.operator && SHELL_REDIRECTIONS.has(token.value)) {
			// A redirection target is consumed by the shell, not passed to PanCode.
			// Only an adjacent, unquoted number is its optional file descriptor.
			const previous = args.at(-1);
			if (previous && previous.end === token.start && !previous.quoted && /^\d+$/.test(previous.value)) args.pop();
			if (segment[index + 1]?.operator === false) index += 1;
			continue;
		}
		args.push(token);
	}
	return args;
}

/** The raw start of a word the shell expands to the home directory; see {@link ShellToken.homeRelative}. */
const HOME_REFERENCE_START = /^(?:~(?=\/|$)|"?\$(?:HOME|\{HOME\})(?=\/|"|$))/u;

function decodeAnsiCQuote(command: string, open: number): { value: string; end: number; hidden: boolean } {
	const bytes: number[] = [];
	let hidden = false;
	let end = open + 1;
	const escapes: Record<string, number> = {
		a: 7,
		b: 8,
		e: 27,
		E: 27,
		f: 12,
		n: 10,
		r: 13,
		t: 9,
		v: 11,
		"\\": 92,
		"'": 39,
		'"': 34,
		"?": 63,
	};
	for (; end < command.length && command[end] !== "'"; end += 1) {
		const char = command[end] ?? "";
		if (char !== "\\") {
			const point = command.codePointAt(end) ?? 0;
			bytes.push(...Buffer.from(String.fromCodePoint(point)));
			if (point > 0xffff) end += 1;
			continue;
		}
		const escapeCode = command[++end] ?? "";
		const simple = escapes[escapeCode];
		if (simple !== undefined) bytes.push(simple);
		else if (/[0-7]/u.test(escapeCode) && escapeCode.length === 1) {
			let digits = escapeCode;
			while (digits.length < 3 && /[0-7]/u.test(command[end + 1] ?? "!")) digits += command[++end];
			bytes.push(Number.parseInt(digits, 8) & 0xff);
		} else if (escapeCode === "x" || escapeCode === "u" || escapeCode === "U") {
			const limit = escapeCode === "x" ? 2 : escapeCode === "u" ? 4 : 8;
			let digits = "";
			while (digits.length < limit && /[a-fA-F0-9]/u.test(command[end + 1] ?? "!")) digits += command[++end];
			const point = Number.parseInt(digits, 16);
			if (digits.length === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) hidden = true;
			else if (escapeCode === "x") bytes.push(point);
			else bytes.push(...Buffer.from(String.fromCodePoint(point)));
		} else if (escapeCode === "c") {
			const control = command[++end];
			if (control === undefined || control === "'" || control.charCodeAt(0) > 0x7f) {
				hidden = true;
				if (control === "'") break;
			} else {
				bytes.push(control === "?" ? 127 : control.charCodeAt(0) & 31);
				if (control === "\\" && command[end + 1] === "\\") end += 1;
			}
		} else hidden = true;
	}
	if (end >= command.length || bytes.includes(0)) hidden = true;
	let value = "";
	try {
		value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
	} catch {
		// Invalid byte sequences cannot be represented faithfully by the string-based path scanners.
		hidden = true;
	}
	return { value: hidden ? command.slice(open + 1, end) : value, end, hidden };
}

/** A here-document of the command text: where its body stands and who reads it. */
export interface HeredocBody {
	/** The start of each word and operator of its `<<WORD` head, and the head's span. */
	head: ReadonlyArray<number>;
	headEnd: number;
	/** The body, from the line after its head through its terminator line and that line's newline. */
	start: number;
	end: number;
	/** The body without its terminator line. */
	text: string;
	quoted: boolean;
	closed: boolean;
	/** The `$(...)` and backtick substitutions the shell still runs in an unquoted body, each at its offset. */
	substitutions: ReadonlyArray<{ start: number; text: string }>;
	reader: HeredocReader;
	/** The files its reader copies it into, or a program's output goes to. */
	copies: ReadonlyArray<string>;
}

interface ShellScan {
	tokens: ReadonlyArray<ShellToken>;
	bodies: ReadonlyArray<HeredocBody>;
}

/** Whether a body is text for its reader, not shell commands. */
export const heredocIsData = (body: HeredocBody): boolean => body.reader === "program" || body.reader === "copied";

/**
 * Literal shell words and operators only; no expansion or script execution. Each caller gets its own array over the
 * scanned tokens. With `skipHeredocBodies`, a here-document's body is data, not commands: its `<<WORD` head and body
 * yield no tokens but the substitutions an unquoted body runs, and every other token keeps its offset in `command`
 * (S2, S3). Safety callers share a memoized reading via `readCommand` in `src/domains/safety/command-reading.ts`.
 */
export function scanShellLike(command: string, skipHeredocBodies = false): ShellToken[] {
	return [...cachedShellScan(command, skipHeredocBodies).tokens];
}

export function cachedShellScan(command: string, skipHeredocBodies: boolean): ShellScan {
	if (!skipHeredocBodies || !command.includes("<<")) return { tokens: scanShellText(command), bodies: [] };
	const bodies = heredocBodies(command);
	const data = bodies.filter(heredocIsData);
	const heads = new Set(data.flatMap((body) => body.head));
	return { tokens: scanShellText(command, data).filter((token) => !heads.has(token.start)), bodies };
}

/** Who reads the here-document at `operatorIndex`, and the files its pipeline writes. */
function readHeredoc(tokens: ReadonlyArray<ShellToken>, operatorIndex: number): Pick<HeredocBody, "reader" | "copies"> {
	const separates = (index: number): boolean =>
		tokens[index]?.operator === true && COMMAND_SEPARATORS.has(tokens[index]?.value ?? "");
	const pipes = (index: number): boolean =>
		tokens[index]?.value === "|" || (tokens[index]?.value === "&" && tokens[index - 1]?.value === "|");
	let start = operatorIndex;
	while (start > 0 && !separates(start - 1)) start -= 1;
	let end = operatorIndex;
	while (end < tokens.length && (!separates(end) || pipes(end))) end += 1;
	// A pipe at the end of the line goes on to a command after the body.
	if (pipes(end - 1)) return { reader: "unknown", copies: [] };
	const stages = splitSegments(tokens.slice(start, end));
	if (stages.flat().some((token) => token.substitutions && token.value.startsWith(">(")))
		return { reader: "shell", copies: [] };
	const reader = heredocReader(stages.map(shellCommandWords));
	const files = stages
		.flatMap((stage) => {
			const words = shellCommandWords(stage);
			const tee = words.findIndex((token) => basenameToken(token.value) === "tee");
			const operands =
				tee === -1 ? [] : words.slice(tee + 1).filter(({ value }) => !value.startsWith("-") || value === "-");
			const targets = stage.filter((token, index) => {
				const { operator, value } = stage[index - 1] ?? token;
				if (token.operator || !operator || !SHELL_WRITE_REDIRECTIONS.has(value)) return false;
				return value !== ">&" || !/^[12]$/u.test(token.value);
			});
			return [...targets, ...operands];
		})
		.filter(({ value }) => value !== "/dev/null");
	// A copy through another descriptor, into a device or into a file a substitution names lands where the text does not say.
	const unplaced = files.some(({ value, substitutions }) => substitutions || /^(?:\d*-?$|\/dev\/)/u.test(value));
	return unplaced && reader === "copied"
		? { reader: "unknown", copies: [] }
		: { reader, copies: files.map(({ value }) => value) };
}

/** An arithmetic `(( x << 2 ))` shifts; it opens no here-document. */
function insideArithmetic(tokens: ReadonlyArray<ShellToken>, operatorIndex: number): boolean {
	for (let index = operatorIndex - 1; index > 0; index -= 1) {
		const token = tokens[index] as ShellToken;
		const previous = tokens[index - 1] as ShellToken;
		if (token.value === "(" && previous.value === "(" && previous.operator && previous.end === token.start) return true;
		if (token.operator && COMMAND_SEPARATORS.has(token.value) && token.value !== "(") return false;
	}
	return false;
}

/**
 * The here-documents of a command, each with its reader. A body starts on the line after its head and ends at the line
 * that is exactly its word (tabs stripped first for `<<-`), or at the end of the command, as in bash; an unquoted
 * word's body joins its backslash-newlines before that comparison, a quoted one's never does. Several here-documents
 * on one line take their bodies in order. A head bash rejects or reads unlike this scanner ends the search: that body
 * and every later one stays commands. A function, an alias, a PATH change, code in a variable an interpreter runs
 * first or in a `data:` URL may turn any reader into a shell.
 */
export function heredocBodies(command: string): HeredocBody[] {
	const bodies: HeredocBody[] = [];
	const seen = new Set<number>();
	search: for (let pass = 0; pass < MAX_HEREDOCS && command.includes("<<"); pass += 1) {
		const tokens = scanShellText(command, bodies);
		const first = tokens.findIndex((token) => token.operator && token.value === "<<" && !seen.has(token.start));
		if (first === -1) break;
		const lineEnd = tokens.findIndex(
			(token, index) => index > first && token.operator && token.value === ";" && command[token.start] === "\n",
		);
		let cursor = lineEnd === -1 ? command.length : (tokens[lineEnd]?.start ?? 0) + 1;
		for (let index = first; index < (lineEnd === -1 ? tokens.length : lineEnd); index += 1) {
			const operator = tokens[index];
			if (operator === undefined || !operator.operator || operator.value !== "<<") continue;
			seen.add(operator.start);
			if (insideArithmetic(tokens, index)) continue;
			let word = tokens[index + 1];
			const stripTabs = word?.operator === false && word.start === operator.end && command[word.start] === "-";
			const head = [operator.start, word?.start ?? 0];
			if (stripTabs && word?.value === "-") {
				word = tokens[index + 2];
				head.push(word?.start ?? 0);
			}
			if (!word || word.operator || word.ansiCQuoted || word.hiddenContent) break search;
			const dash = stripTabs && command[word.start] === "-" ? 1 : 0;
			const delimiter = word.value.slice(dash);
			const quoted = word.quoted;
			const start = cursor;
			let bodyEnd = cursor;
			let closed = false;
			while (cursor < command.length && !closed) {
				bodyEnd = cursor;
				let line = "";
				for (;;) {
					const lineBreak = command.indexOf("\n", cursor);
					const physical = command.slice(cursor, lineBreak === -1 ? command.length : lineBreak);
					cursor = lineBreak === -1 ? command.length : lineBreak + 1;
					const continued = !quoted && lineBreak !== -1 && /(?:^|[^\\])(?:\\\\)*\\$/u.test(physical);
					line += continued ? physical.slice(0, -1) : physical;
					if (!continued) break;
				}
				closed = (stripTabs ? line.replace(/^\t+/u, "") : line) === delimiter;
				if (!closed) bodyEnd = cursor;
			}
			const text = command.slice(start, bodyEnd);
			const substitutions = quoted
				? []
				: heredocSubstitutions(text).map((found) => ({ start: start + found.start, text: found.text }));
			// An unquoted body may also assign a variable, splice lines, or hold a substitution whose end is not plain.
			const plain =
				quoted ||
				(closed &&
					delimiter === command.slice(word.start + dash, word.end) &&
					!/\\\r?\n|\$\{(?![A-Za-z_]\w*\})/u.test(text) &&
					!substitutions.some((found) => /\bcase\b|<</u.test(found.text)));
			const read = plain ? readHeredoc(tokens, index) : { reader: "unknown" as const, copies: [] };
			bodies.push({ head, headEnd: word.end, start, end: cursor, text, quoted, closed, substitutions, ...read });
		}
	}
	return /\b(?:PATH|PERL5OPT|PERL5DB|LUA_INIT\w*)=|\bdata:\w+\/|\balias\b|\bfunction\b|\(\s*\)/u.test(
		withoutBodies(command, bodies),
	)
		? bodies.map((body) => ({ ...body, reader: "unknown", copies: [] }))
		: bodies;
}

/** The command with `bodies` and their heads taken out, each substitution the shell runs in one on a line of its own. */
export function withoutBodies(command: string, bodies: ReadonlyArray<HeredocBody>, keepSubstitutions = false): string {
	let text = command;
	for (const body of [...bodies].reverse()) {
		const kept = keepSubstitutions ? body.substitutions.map((found) => `${found.text}\n`).join("") : "";
		const blank = " ".repeat(body.headEnd - (body.head[0] ?? 0));
		text = `${text.slice(0, body.head[0])}${blank}${text.slice(body.headEnd, body.start)}${kept}${text.slice(body.end)}`;
	}
	return text;
}

export function scanShellText(command: string, bodies: ReadonlyArray<HeredocBody> = []): ShellToken[] {
	const tokens: ShellToken[] = [];
	let current = "";
	let braceBuf = "";
	let quotedBraceChar = false;
	let wordStart: number | null = null;
	let quoted = false;
	let hiddenContent = false;
	let ansiCQuoted = false;
	let unquotedBrace = false;
	let commandSubstitution = false;
	let bareDollar = false;
	let quote: "'" | '"' | null = null;
	let nextBody = 0;

	let substitutions: string[] = [];
	let spans: ShellWordSpan[] = [];
	const pushSpan = (text: string, kind: ShellWordSpanKind): void => {
		if (text.length === 0) return;
		const last = spans.at(-1);
		if (last !== undefined && last.kind === kind) last.text += text;
		else spans.push({ text, kind });
	};
	const pushCurrent = (end: number): void => {
		if (wordStart === null) return;
		const token: ShellToken = { value: current, operator: false, quoted, start: wordStart, end };
		if (spans.some((span) => span.kind !== "plain")) token.spans = spans;
		if (substitutions.length > 0) token.substitutions = substitutions;
		if (HOME_REFERENCE_START.test(command.slice(wordStart, end))) token.homeRelative = true;
		if (hiddenContent) token.hiddenContent = true;
		if (ansiCQuoted) token.ansiCQuoted = true;
		if (unquotedBrace) {
			token.unquotedBrace = true;
			if (quotedBraceChar) token.braceSafeValue = braceBuf;
		}
		if (commandSubstitution) token.commandSubstitution = true;
		tokens.push(token);
		current = "";
		braceBuf = "";
		spans = [];
		quotedBraceChar = false;
		wordStart = null;
		quoted = false;
		hiddenContent = false;
		ansiCQuoted = false;
		unquotedBrace = false;
		commandSubstitution = false;
		bareDollar = false;
		substitutions = [];
	};
	const appendQuoted = (text: string, kind: ShellWordSpanKind = "literal"): void => {
		current += text;
		pushSpan(text, kind);
		if (text.includes("{") || text.includes("}") || text.includes(",")) {
			quotedBraceChar = true;
			braceBuf += text.replaceAll("{", "\ue003").replaceAll("}", "\ue004").replaceAll(",", "\ue005");
		} else braceBuf += text;
	};
	const appendBacktick = (open: number, inDouble = false): number | null => {
		const close = matchingBacktick(command, open);
		if (close === null) return null;
		wordStart ??= open;
		const slice = command.slice(open, close + 1);
		current += slice;
		braceBuf += slice;
		pushSpan(slice, inDouble ? "double" : "plain");
		// ORCH-006: escaped ticks inside a backtick script become nested delimiters; inside double quotes bash also
		// drops the backslash before `"`, `$` and `\`, so `\"` is a quote in the script.
		const script = command.slice(open + 1, close);
		substitutions.push(inDouble ? script.replace(/\\([`"$\\])/gu, "$1") : script.replace(/\\`/gu, "`"));
		return close;
	};

	for (let index = 0; index < command.length; index += 1) {
		const char = command[index];
		if (char === undefined) continue;
		while ((bodies[nextBody]?.start ?? command.length) < index) nextBody += 1;
		const body = quote === null && bodies[nextBody]?.start === index ? bodies[nextBody] : undefined;
		if (body !== undefined) {
			pushCurrent(index);
			for (const substitution of body.substitutions) {
				for (const token of scanShellText(substitution.text))
					tokens.push({ ...token, start: token.start + substitution.start, end: token.end + substitution.start });
				tokens.push({ value: ";", operator: true, quoted: false, start: substitution.start, end: substitution.start });
			}
			nextBody += 1;
			index = body.end - 1;
			continue;
		}
		if (quote !== null) {
			if (char === quote) {
				quote = null;
				continue;
			}
			if (quote === '"' && char === "\\" && index + 1 < command.length) {
				const next = command[index + 1] ?? "";
				if (next === "\n" || '$`"\\'.includes(next)) {
					index += 1;
					if (next !== "\n") appendQuoted(next);
					continue;
				}
			}
			if (quote === '"' && char === "`") {
				commandSubstitution = true;
				const close = appendBacktick(index, true);
				if (close !== null) {
					index = close;
					continue;
				}
			}
			if (quote === '"' && char === "$") {
				let after = index + 1;
				while (command[after] === "\\" && command[after + 1] === "\n") after += 2;
				if (command[after] === "$") {
					appendQuoted("$$", "double");
					index = after;
					continue;
				}
				if (command[after] === "(") {
					// ORCH-005: double quotes preserve the word but still execute $(...).
					commandSubstitution = true;
					const close = matchingParen(command, after);
					const slice = command.slice(index, close + 1);
					current += slice;
					braceBuf += slice;
					pushSpan(slice, "double");
					substitutions.push(command.slice(after + 1, close));
					index = close;
					continue;
				}
			}
			appendQuoted(char, quote === '"' ? "double" : "literal");
			continue;
		}

		if (!bareDollar && char === "$" && (command[index + 1] === "'" || command[index + 1] === '"')) {
			wordStart ??= index;
			quoted = true;
			bareDollar = false;
			if (command[index + 1] === "'") {
				const decoded = decodeAnsiCQuote(command, index + 1);
				appendQuoted(decoded.value);
				hiddenContent ||= decoded.hidden;
				ansiCQuoted = true;
				index = decoded.end;
			} else {
				hiddenContent = true;
				quote = '"';
				index += 1;
			}
			continue;
		}
		if (char === "'" || char === '"') {
			wordStart ??= index;
			quoted = true;
			bareDollar = false;
			quote = char;
			continue;
		}
		if (char === "\\" && index + 1 < command.length) {
			// Backslash-LF joins lines before tokenization, even between words or inside `$(` / `$$`.
			if (command[index + 1] === "\n") {
				index += 1;
				continue;
			}
			wordStart ??= index;
			quoted = true;
			bareDollar = false;
			appendQuoted(command[index + 1] ?? "");
			index += 1;
			continue;
		}
		if (char === "`") {
			bareDollar = false;
			commandSubstitution = true;
			const close = appendBacktick(index);
			if (close !== null) {
				index = close;
				continue;
			}
		}
		if (char === "#" && wordStart === null) {
			// A comment starts only at an unquoted word boundary. Leave its newline
			// for normal separation so a following command is still inspected.
			while (index + 1 < command.length && command[index + 1] !== "\n") index += 1;
			continue;
		}
		if (char === " " || char === "\t" || char === "\n") {
			pushCurrent(index);
			if (char === "\n") tokens.push({ value: ";", operator: true, quoted: false, start: index, end: index + 1 });
			continue;
		}
		if (char === "(") {
			// `$(`, `<(`, and `>(` open a substitution that belongs to the word it
			// sits in, so `$(echo)/../x` stays one path; its script is kept for
			// the scanners that read it as a child command.
			const previous = tokens.at(-1);
			const dollar = bareDollar;
			const processSubstitution =
				wordStart === null &&
				previous?.operator === true &&
				previous.end === index &&
				(previous.value === "<" || previous.value === ">");
			if (dollar || processSubstitution) {
				bareDollar = false;
				if (dollar) commandSubstitution = true;
				const close = matchingParen(command, index);
				if (processSubstitution) {
					tokens.pop();
					wordStart = index - 1;
					current = previous.value;
					braceBuf = previous.value;
					spans = [{ text: previous.value, kind: "plain" }];
				}
				const slice = command.slice(index, close + 1);
				current += slice;
				braceBuf += slice;
				pushSpan(slice, "plain");
				substitutions.push(command.slice(index + 1, close));
				index = close;
				continue;
			}
		}
		if (";&|><()".includes(char)) {
			pushCurrent(index);
			const three = command.slice(index, index + 3);
			const two = command.slice(index, index + 2);
			const value =
				SHELL_REDIRECTIONS.has(three) || COMMAND_SEPARATORS.has(three)
					? three
					: SHELL_REDIRECTIONS.has(two) || COMMAND_SEPARATORS.has(two)
						? two
						: char;
			tokens.push({ value, operator: true, quoted: false, start: index, end: index + value.length });
			index += value.length - 1;
			continue;
		}
		wordStart ??= index;
		if (char === "{") unquotedBrace = true;
		// A second `$` after an unquoted `$` (even across `\<LF>`) closes PID `$$`, so a following `'` or `(` is not `$'`/`$(`.
		bareDollar = char === "$" && !bareDollar;
		current += char;
		braceBuf += char;
		pushSpan(char, "plain");
	}
	const unterminated = quote !== null;
	pushCurrent(command.length);
	const last = tokens.at(-1);
	if (unterminated && last !== undefined) last.unterminated = true;
	return tokens;
}

/** ORCH-006: backticks delimit a child script outside single quotes unless escaped. */
function matchingBacktick(command: string, open: number): number | null {
	for (let index = open + 1; index < command.length; index += 1) {
		if (command[index] === "\\") index += 1;
		else if (command[index] === "`") return index;
	}
	return null;
}

/**
 * The index of the `)` that closes the `(` at `open`, skipping quoted text and
 * escapes, or the last index when the substitution is never closed.
 */
function matchingParen(command: string, open: number): number {
	let depth = 0;
	let quote: "'" | '"' | null = null;
	for (let index = open; index < command.length; index += 1) {
		const char = command[index];
		if (quote !== null) {
			if (char === "\\" && quote === '"') index += 1;
			else if (char === quote) quote = null;
			continue;
		}
		if (char === "\\") index += 1;
		else if (char === "'" || char === '"') quote = char;
		else if (char === "#" && (index === open + 1 || /[ \t\n;&|()<>]/.test(command[index - 1] ?? ""))) {
			while (index + 1 < command.length && command[index + 1] !== "\n") index += 1;
		} else if (char === "(") depth += 1;
		else if (char === ")") {
			depth -= 1;
			if (depth === 0) return index;
		}
	}
	return command.length - 1;
}

/** The simple commands of a token run: split at `;`, `&`, `&&`, `||`, `|` and parentheses, redirections kept. */
export function splitSegments(tokens: ReadonlyArray<ShellToken>): ShellToken[][] {
	const segments: ShellToken[][] = [];
	let current: ShellToken[] = [];
	for (const token of tokens) {
		if (token.operator && COMMAND_SEPARATORS.has(token.value)) {
			if (current.length > 0) segments.push(current);
			current = [];
			continue;
		}
		current.push(token);
	}
	if (current.length > 0) segments.push(current);
	return segments;
}
