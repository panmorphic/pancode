// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/**
 * Lazy, strict Mermaid rendering.
 *
 * Mermaid and DOMPurify load as their own chunk the first time a settled,
 * in-bounds diagram scrolls near the viewport. Mermaid runs at its strictest
 * security level, and the SVG it returns is sanitized again on the way out: no
 * foreignObject, no anchors, no images, no event attributes. A diagram that
 * fails to parse or render reports the failure as text.
 *
 * A drawing carries no colour of its own: it paints with the `--mermaid-*`
 * properties that `.diagram__canvas` sets from the code tokens (markdown.css),
 * so a theme change recolours it in place.
 */

import type { Mermaid } from "mermaid";
import { MERMAID_MAX_SOURCE_BYTES, mermaidSourceProblem } from "./markdown-model.js";
import { SANITIZE_CONFIG } from "./sanitize-policy.js";

/** `width` is the drawing's own width in CSS pixels. */
export type MermaidResult = Readonly<{ ok: true; svg: string; width: number }> | Readonly<{ ok: false; error: string }>;

interface Renderer {
	mermaid: Mermaid;
	sanitize(svg: string): string;
}

let loading: Promise<Renderer> | null = null;
let counter = 0;

async function load(): Promise<Renderer> {
	const [{ default: mermaid }, { default: purify }] = await Promise.all([import("mermaid"), import("dompurify")]);
	mermaid.initialize({
		securityLevel: "stricter",
		theme: "base",
		fontFamily: '"Instrument Sans", system-ui, sans-serif',
		themeVariables: { fontSize: "13px" },
		limits: { maxSourceLength: MERMAID_MAX_SOURCE_BYTES, maxEdges: 400 },
	});
	return { mermaid, sanitize: (svg) => purify.sanitize(svg, SANITIZE_CONFIG) };
}

function describeError(error: unknown): string {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Mermaid failed.";
	const firstLines = message.split("\n").slice(0, 4).join("\n").trim();
	return (firstLines.length === 0 ? "Mermaid could not render this diagram." : firstLines).slice(0, 400);
}

/** Renders `source` to sanitized SVG markup, or explains why it could not. */
export async function renderMermaid(source: string): Promise<MermaidResult> {
	const problem = mermaidSourceProblem(source);
	if (problem !== null) return { ok: false, error: problem };
	let renderer: Renderer;
	try {
		loading ??= load();
		renderer = await loading;
	} catch (error) {
		loading = null;
		return { ok: false, error: `The diagram renderer could not load: ${describeError(error)}` };
	}
	try {
		counter += 1;
		// Labels are measured in the page's font, so it has to be there first.
		await document.fonts.ready;
		const { svg, width } = await renderer.mermaid.render(`pancode-diagram-${counter}`, source);
		return { ok: true, svg: renderer.sanitize(svg), width };
	} catch (error) {
		return { ok: false, error: describeError(error) };
	}
}
