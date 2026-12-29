// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { codexAccountScope } from "../../core/codex-account.js";
import { mainRoute } from "../../core/route-layers.js";
import { resolveAuthConnection, resolveRuntimeAuthConnection } from "../providers/auth/index.js";
import type { ConnectionDescriptor, ProvidersContract, RuntimeDescriptor } from "../providers/index.js";
import { createQuotaCache, DEFAULT_QUOTA_CACHE_TTL_MS, type QuotaCache } from "../quota/cache.js";
import { credentialFingerprint, windowAppliesToModel, windowAtWarning } from "../quota/index.js";
import { observedAnthropicQuota, observedCodexQuota, STREAM_QUOTA_TTL_MS } from "../quota/observed.js";
import { buildQuotaProviders, quotaProviderIdForRuntime } from "../quota/registry.js";
import {
	type CacheEntry,
	quotaSharedStatePath,
	readSharedQuotaState,
	type SharedQuotaState,
} from "../quota/shared-state.js";
import type { QuotaProvider, UsageSnapshot } from "../quota/types.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { ROUTE_QUOTA_POLL_WAIT_MS } from "./bundle-support.js";
import type { BudgetPoolView } from "./contract.js";
import { budgetPoolView } from "./economics-view.js";
import { type FreshQuotaDenial, freshQuotaDenial } from "./quota-denial.js";
import type { LiveQuotaFact } from "./route-smart-order.js";

/**
 * The newest quota this process's own requests on the route reported in band, under the credential the route spends
 * now: a Codex stream event for the request's ChatGPT account, Anthropic headers for the OAuth profile (#423).
 */
export function streamedRouteQuotaFor(
	providers: LiveQuotaLookupOptions["providers"],
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	nowMs: number,
	requireBoundProfile: boolean,
): { snapshot: UsageSnapshot; source: BudgetPoolView["source"] } | null {
	if (runtime.id !== "openai-codex" && runtime.id !== "anthropic-max") return null;
	const status = providers.auth.statusForConnection(connection, runtime);
	if (runtime.id === "anthropic-max") {
		const profile = status.source === "stored-oauth" ? status.providerId : null;
		if (requireBoundProfile && (profile === null || profile.length === 0)) return null;
		const snapshot = observedAnthropicQuota(connection.id, nowMs, profile)?.snapshot;
		return snapshot ? { snapshot, source: "response-headers" } : null;
	}
	const stored = status.source === "stored-oauth" ? providers.auth.getStored(status.providerId) : null;
	const scope = stored?.type === "oauth" ? codexAccountScope(stored.access) : null;
	const snapshot = observedCodexQuota(connection.id, scope, nowMs)?.snapshot;
	return snapshot ? { snapshot, source: "stream-event" } : null;
}

function futureResetMs(resetsAt: string | null | undefined, nowMs: number): number | null {
	if (typeof resetsAt !== "string" || resetsAt.trim().length === 0) return null;
	const parsed = Date.parse(resetsAt);
	return Number.isFinite(parsed) && parsed > nowMs ? parsed : null;
}

interface EvaluatedQuotaObservation {
	state: "clear" | "warning" | "denied";
	usedPct?: number;
	fetchedMs: number;
	source: "poll" | "stream";
	hardDenial: boolean;
}

function evaluateQuotaSnapshot(
	snapshot: UsageSnapshot,
	nowMs: number,
	ttlMs: number,
	wireModelId: string,
	source: "poll" | "stream",
): EvaluatedQuotaObservation | null {
	if (snapshot.stale === true || snapshot.fetchedAt === null) return null;
	const fetchedMs = Date.parse(snapshot.fetchedAt);
	const ageMs = nowMs - fetchedMs;
	if (!Number.isFinite(fetchedMs) || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= ttlMs) return null;

	const denial = freshQuotaDenial(snapshot, nowMs, ttlMs, wireModelId, source);
	if (denial !== null && denial.resetsAt !== null) {
		const pct = denial.usedPct;
		return {
			state: "denied",
			...(pct !== null && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? { usedPct: pct } : {}),
			fetchedMs,
			source,
			hardDenial: source === "poll",
		};
	}
	if (source === "stream" && snapshot.access === "denied") return null;

	if (snapshot.status !== "ok") return null;

	let warningPct: number | undefined;
	let warned = false;
	for (const window of snapshot.windows) {
		if (!windowAppliesToModel(window, wireModelId)) continue;
		if (
			typeof window.usedPct !== "number" ||
			!Number.isFinite(window.usedPct) ||
			window.usedPct < 0 ||
			window.usedPct > 100
		)
			continue;
		if (futureResetMs(window.resetsAt, nowMs) === null) continue;
		if (windowAtWarning(window) || window.usedPct >= 80) {
			warned = true;
			warningPct = warningPct === undefined ? window.usedPct : Math.max(warningPct, window.usedPct);
		}
	}

	if (warned) {
		return {
			state: "warning",
			...(warningPct !== undefined ? { usedPct: warningPct } : {}),
			fetchedMs,
			source,
			hardDenial: false,
		};
	}

	return { state: "clear", fetchedMs, source, hardDenial: false };
}

export interface LiveQuotaLookupOptions {
	providers: { auth: Pick<ProvidersContract["auth"], "statusForConnection" | "getStored"> };
	nowMs: number;
	quotaProviders?: () => ReadonlyArray<QuotaProvider>;
	sharedStatePath?: string;
}

/** An adapter reads the runtime's login, never a different profile named by a connection. */
function quotaIdentity(connection: ConnectionDescriptor, runtime: RuntimeDescriptor) {
	const providerId = quotaProviderIdForRuntime(runtime.id);
	if (providerId === null) return { reason: `runtime ${runtime.id} reports no quota` };
	const authProviderId = resolveRuntimeAuthConnection(runtime).providerId;
	if (resolveAuthConnection(connection, runtime).providerId !== authProviderId)
		return { reason: "the route spends a credential the quota reader does not read" };
	return { providerId, authProviderId };
}

function sharedEntry(state: SharedQuotaState, providerId: string): CacheEntry | undefined {
	const entry = state.entries.get(providerId);
	return entry?.snapshot.providerId === providerId ? entry : undefined;
}

function matchesCredential(entry: CacheEntry, scope: string | null | undefined): boolean {
	return typeof scope === "string" && scope.length > 0 && scope === entry.scope;
}

/**
 * The last usage poll any process shared for the login a route spends now, or null when it is older than `maxAgeMs` or
 * was made with another credential. Reads the shared cache file and local credentials only: never the network, a
 * CLI, or SDK discovery.
 */
export function createSharedPollReader(
	options: LiveQuotaLookupOptions,
	maxAgeMs = DEFAULT_QUOTA_CACHE_TTL_MS,
): (connection: ConnectionDescriptor, runtime: RuntimeDescriptor) => UsageSnapshot | null {
	const { providers, nowMs } = options;
	let sharedState: SharedQuotaState | undefined;
	let adapters: ReadonlyArray<QuotaProvider> | undefined;
	const scopeCache = new Map<string, string | null>();

	const getAdapters = (): ReadonlyArray<QuotaProvider> => {
		if (adapters === undefined) {
			try {
				adapters = (options.quotaProviders ?? buildQuotaProviders)();
			} catch {
				adapters = [];
			}
		}
		return adapters;
	};

	const getSharedState = (): SharedQuotaState => {
		if (sharedState === undefined) {
			try {
				sharedState = readSharedQuotaState(options.sharedStatePath ?? quotaSharedStatePath(), nowMs);
			} catch {
				sharedState = { entries: new Map(), misses: new Map() };
			}
		}
		return sharedState;
	};

	const localScopeFor = (
		provider: QuotaProvider,
		authProviderId: string,
		connection: ConnectionDescriptor,
		runtime: RuntimeDescriptor,
	): string | null => {
		const providerId = provider.id;
		const cacheKey = `${provider.id}\0${runtime.id}\0${connection.id}\0${authProviderId}`;
		if (scopeCache.has(cacheKey)) return scopeCache.get(cacheKey) ?? null;

		let scope: string | null = null;
		try {
			if (provider.localCredentialScope !== undefined) {
				scope = provider.localCredentialScope();
			} else if (
				(runtime.id === "anthropic-max" && providerId === "anthropic-max") ||
				(runtime.id === "openai-codex" && providerId === "codex")
			) {
				const status = providers.auth.statusForConnection(connection, runtime);
				if (status.source === "stored-oauth" && status.providerId === authProviderId) {
					const stored = providers.auth.getStored(status.providerId);
					if (stored?.type === "oauth" && typeof stored.access === "string" && stored.access.length > 0) {
						scope = credentialFingerprint(providerId, stored.access);
					}
				}
			}
		} catch {
			scope = null;
		}
		const normalized = typeof scope === "string" && scope.length > 0 ? scope : null;
		scopeCache.set(cacheKey, normalized);
		return normalized;
	};

	return (connection, runtime) => {
		try {
			const identity = quotaIdentity(connection, runtime);
			if (identity.providerId === undefined) return null;
			const entry = sharedEntry(getSharedState(), identity.providerId);
			if (entry === undefined || !entry.scope) return null;
			const ageMs = nowMs - entry.storedAtMs;
			if (!(ageMs >= 0 && ageMs < maxAgeMs)) return null;
			const provider = getAdapters().find((candidate) => candidate.id === identity.providerId);
			if (provider === undefined) return null;
			const scope = localScopeFor(provider, identity.authProviderId, connection, runtime);
			return matchesCredential(entry, scope) ? entry.snapshot : null;
		} catch {
			// An unreadable credential matches no reading.
			return null;
		}
	};
}

/**
 * Per-decision read-only synchronous quota fact lookup shared by dispatch ordering, route hints, and CLI `--why`.
 * Never initiates network calls, polls, refreshes, CLI runs, or SDK discovery; strictly requires matching credential
 * scope, freshness, and a strictly future window or denial reset.
 */
export function createLiveQuotaLookup(
	options: LiveQuotaLookupOptions,
): (connection: ConnectionDescriptor, runtime: RuntimeDescriptor, wireModelId: string) => LiveQuotaFact | null {
	const { providers, nowMs } = options;
	const sharedPoll = createSharedPollReader(options);

	return (connection, runtime, wireModelId) => {
		let pollObs: EvaluatedQuotaObservation | null = null;
		try {
			const poll = sharedPoll(connection, runtime);
			if (poll !== null) pollObs = evaluateQuotaSnapshot(poll, nowMs, DEFAULT_QUOTA_CACHE_TTL_MS, wireModelId, "poll");
		} catch {
			pollObs = null;
		}

		let streamObs: EvaluatedQuotaObservation | null = null;
		try {
			const streamed = streamedRouteQuotaFor(providers, connection, runtime, nowMs, true);
			if (streamed !== null) {
				streamObs = evaluateQuotaSnapshot(streamed.snapshot, nowMs, STREAM_QUOTA_TTL_MS, wireModelId, "stream");
			}
		} catch {
			streamObs = null;
		}

		const chosen =
			pollObs === null
				? streamObs
				: streamObs === null
					? pollObs
					: pollObs.hardDenial
						? pollObs
						: streamObs.fetchedMs >= pollObs.fetchedMs
							? streamObs
							: pollObs;
		if (chosen === null) return null;
		return {
			state: chosen.state,
			...(chosen.usedPct !== undefined ? { usedPct: chosen.usedPct } : {}),
		};
	};
}

export function createQuotaPolling(rt: DispatchRuntime) {
	const { options } = rt;
	const { getEffectiveSettings, now, providers } = rt.core;

	const adapterFor = (providerId: string) =>
		(options?.quotaProviders ?? buildQuotaProviders)().find((candidate) => candidate.id === providerId);

	/** The quota adapter that reads the credential a route spends now, or why none does. */
	function routeQuotaProvider(connection: ConnectionDescriptor, runtime: RuntimeDescriptor): QuotaProvider | string {
		const identity = quotaIdentity(connection, runtime);
		if (identity.providerId === undefined) return identity.reason;
		return adapterFor(identity.providerId) ?? `no quota reader for ${identity.providerId} here`;
	}

	/** The credential a quota adapter reads now: undefined when it names none, null when it cannot be read. */
	async function quotaCredentialScope(provider: QuotaProvider): Promise<string | null | undefined> {
		return provider.credentialScope === undefined ? undefined : await provider.credentialScope().catch(() => null);
	}

	/** Admission rechecks the live credential after preparation. A preview's cached identity cannot authorize a run. */
	async function admissionQuotaDenial(
		connection: ConnectionDescriptor,
		runtime: RuntimeDescriptor,
		wireModelId: string,
	): Promise<FreshQuotaDenial | null> {
		const { providerId } = quotaIdentity(connection, runtime);
		if (providerId === undefined) return null;
		const nowMs = now();
		const entry = sharedEntry(readSharedQuotaState(quotaSharedStatePath(), nowMs), providerId);
		if (!entry?.scope) return null;
		const denial = freshQuotaDenial(entry.snapshot, nowMs, DEFAULT_QUOTA_CACHE_TTL_MS, wireModelId);
		if (denial === null) return null;
		const provider = adapterFor(providerId);
		if (provider === undefined || !matchesCredential(entry, await quotaCredentialScope(provider))) return null;
		return denial;
	}

	/**
	 * The shared poll reading of a route's pool, made with the credential that route spends now. The quota adapter reads
	 * the runtime's own login, so a connection naming another credential has no reading, and an unknown identity on either
	 * side matches nothing. Reads the shared cache file only, never the network.
	 */
	function sharedRouteQuota(
		provider: QuotaProvider,
		scope: string | null | undefined,
		nowMs: number,
	): BudgetPoolView | string {
		const shared = readSharedQuotaState(quotaSharedStatePath(), nowMs);
		const entry = sharedEntry(shared, provider.id);
		if (entry === undefined) return "no cached quota reading";
		if (!matchesCredential(entry, scope)) return "no quota reading for the route's current credential";
		const view = budgetPoolView(entry.snapshot, nowMs, DEFAULT_QUOTA_CACHE_TTL_MS, "poll");
		return view.status === "reading" ? view : view.reason;
	}

	/** The running usage poll per quota adapter and credential, and when it began: its wait bound runs from there. */
	const routeQuotaPolls = new Map<string, { startedAtMs: number; answer: Promise<UsageSnapshot | null> }>();
	let routeQuotaCache: QuotaCache | null = null;
	const routeQuotaPollKey = (provider: QuotaProvider, scope: string | null | undefined): string =>
		JSON.stringify([provider.id, scope ?? null]);

	/**
	 * The usage poll for the credential a route spends now: the one already running for that credential, else one new
	 * read through the shared quota cache, which honours its holds and publishes the reading to every process. Keyed by
	 * credential, so a caller after a login change never joins the previous account's poll.
	 */
	function routeQuotaPoll(
		provider: QuotaProvider,
		scope: string | null | undefined,
	): { startedAtMs: number; answer: Promise<UsageSnapshot | null> } {
		const key = routeQuotaPollKey(provider, scope);
		const running = routeQuotaPolls.get(key);
		if (running !== undefined) return running;
		routeQuotaCache ??= createQuotaCache({
			ttlMs: DEFAULT_QUOTA_CACHE_TTL_MS,
			now,
			sharedStatePath: quotaSharedStatePath(),
		});
		const poll = { startedAtMs: now(), answer: routeQuotaCache.resolve(provider).catch(() => null) };
		routeQuotaPolls.set(key, poll);
		void poll.answer.then(() => {
			if (routeQuotaPolls.get(key) === poll) routeQuotaPolls.delete(key);
		});
		return poll;
	}

	/**
	 * The route's poll answer, waiting only out the rest of its ROUTE_QUOTA_POLL_WAIT_MS bound counted from the poll's
	 * own start, so a poll primed at run start costs a later read nothing and no read waits a second full bound. The
	 * answer counts only while the route still spends the credential the poll read for; the poll runs on past the bound.
	 */
	async function awaitRouteQuotaPoll(
		provider: QuotaProvider,
		scope: string | null | undefined,
	): Promise<UsageSnapshot | string> {
		const poll = routeQuotaPoll(provider, scope);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"late">((resolve) => {
			timer = setTimeout(() => resolve("late"), Math.max(0, poll.startedAtMs + ROUTE_QUOTA_POLL_WAIT_MS - now()));
			timer.unref?.();
		});
		let answer: UsageSnapshot | null | "late";
		try {
			answer = await Promise.race([poll.answer, late]);
		} finally {
			clearTimeout(timer);
		}
		if (answer === "late") return `the quota poll did not answer within ${ROUTE_QUOTA_POLL_WAIT_MS / 1000}s`;
		if (answer === null) return "the quota poll failed";
		if ((await quotaCredentialScope(provider)) !== scope) return "the route's credential changed during the quota poll";
		return answer;
	}

	/** The chat route by the effective settings, or null when there is none. */
	function chatQuotaRoute(): { connection: ConnectionDescriptor; runtime: RuntimeDescriptor } | null {
		const effective = getEffectiveSettings();
		const connection = providers.getConnection(effective ? (mainRoute(effective)?.connection ?? "") : "");
		const runtime = connection === null ? null : providers.getRuntime(connection.runtime);
		return connection === null || runtime === null ? null : { connection, runtime };
	}

	/**
	 * S16: start the chat route's one bounded usage poll off the turn path when its shared reading is not fresh, so a
	 * headless run's first budget read finds the answer held or waits only out the rest of the bound. Never a model call.
	 */
	function primeRouteQuota(): void {
		const route = chatQuotaRoute();
		const provider = route === null ? "no chat route" : routeQuotaProvider(route.connection, route.runtime);
		if (typeof provider === "string") return;
		void quotaCredentialScope(provider).then((scope) => {
			const shared = sharedRouteQuota(provider, scope, now());
			if (typeof shared === "string" || !shared.fresh) routeQuotaPoll(provider, scope);
		});
	}

	/**
	 * The chat route's pool as `context(scope="budget")` shows it: a fresh shared poll reading first, else this
	 * process's own fresh in-band reading (a headless run that just heard from the provider, a denial included), and
	 * only with neither the route's usage poll (the one primed at run start, else one started here) within the rest of
	 * its bound. With none fresh, the newest held reading marked not fresh. Age and freshness come from each reading's
	 * own as-of time, never from this read.
	 */
	async function routeQuotaPool(
		connection: ConnectionDescriptor,
		runtime: RuntimeDescriptor,
	): Promise<BudgetPoolView | { status: "none"; reason: string }> {
		const provider = routeQuotaProvider(connection, runtime);
		const held: BudgetPoolView[] = [];
		let reason = typeof provider === "string" ? provider : "no quota reading";
		const hold = (view: BudgetPoolView | string): BudgetPoolView | null => {
			if (typeof view === "string") reason = view;
			else if (view.fresh) return view;
			else held.push(view);
			return null;
		};
		const scope = typeof provider === "string" ? undefined : await quotaCredentialScope(provider);
		if (typeof provider !== "string") {
			const shared = hold(sharedRouteQuota(provider, scope, now()));
			if (shared !== null) return shared;
		}
		const streamed = streamedRouteQuotaFor(providers, connection, runtime, now(), false);
		if (streamed !== null) {
			const view = budgetPoolView(streamed.snapshot, now(), STREAM_QUOTA_TTL_MS, streamed.source);
			const fresh = hold(view.status === "reading" ? view : view.reason);
			if (fresh !== null) return fresh;
		}
		if (typeof provider !== "string") {
			const answer = await awaitRouteQuotaPoll(provider, scope);
			const view = typeof answer === "string" ? answer : budgetPoolView(answer, now(), DEFAULT_QUOTA_CACHE_TTL_MS, "poll");
			const polled = hold(typeof view === "string" || view.status === "reading" ? view : view.reason);
			if (polled !== null) return polled;
		}
		held.sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt));
		return held[0] ?? { status: "none", reason };
	}

	return {
		admissionQuotaDenial,
		chatQuotaRoute,
		primeRouteQuota,
		routeQuotaPool,
	};
}
