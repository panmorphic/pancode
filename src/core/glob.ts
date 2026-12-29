// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

// Glob matching primitives shared by the fallback walkers, code_nav, and project rules.
// The pattern dialect (*, **, ?, [abc]) is unchanged.

function escapeRegexChar(ch: string): string {
	return /[\\^$+?.()|{}]/.test(ch) ? `\\${ch}` : ch;
}

function escapeClassChar(ch: string): string {
	return /[\\\]^-]/.test(ch) ? `\\${ch}` : ch;
}

export function normalizeGlobInput(input: string): string {
	return input.replace(/\\/g, "/");
}

export function compileGlobRegex(pattern: string): RegExp {
	const normalized = normalizeGlobInput(pattern);
	if (normalized.length === 0) {
		throw new Error("glob: pattern must not be empty");
	}

	let regex = "^";
	for (let i = 0; i < normalized.length; ) {
		const ch = normalized[i];
		if (ch === undefined) break;

		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*\\/)?";
					i += 3;
					continue;
				}
				regex += ".*";
				i += 2;
				continue;
			}
			regex += "[^/]*";
			i += 1;
			continue;
		}

		if (ch === "?") {
			regex += "[^/]";
			i += 1;
			continue;
		}

		if (ch === "[") {
			const end = normalized.indexOf("]", i + 1);
			if (end === -1) {
				throw new Error(`glob: invalid pattern (unclosed character class): ${pattern}`);
			}
			let content = normalized.slice(i + 1, end);
			// `[!x]` and `[^x]` negate, as in fd and gitignore; a lone `!` or `^` is that character.
			const negated = content.length > 1 && (content[0] === "!" || content[0] === "^");
			if (negated) content = content.slice(1);
			if (content.length === 0) {
				throw new Error(`glob: invalid pattern (empty character class): ${pattern}`);
			}
			const chars = Array.from(content);
			// A `-` between two characters is a range; at either end it is literal.
			const body = chars
				.map((c, index) => (c === "-" && index > 0 && index < chars.length - 1 ? "-" : escapeClassChar(c)))
				.join("");
			// A negated class still matches within one path segment, like `?`.
			regex += negated ? `[^/${body}]` : `[${body}]`;
			i = end + 1;
			continue;
		}

		regex += escapeRegexChar(ch);
		i += 1;
	}

	regex += "$";
	try {
		return new RegExp(regex);
	} catch {
		// Only a class range can fail to compile here, such as the reversed `[z-a]`.
		throw new Error(`glob: invalid pattern (bad character class range): ${pattern}`);
	}
}
