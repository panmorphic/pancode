// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Panmorphic
/**
 * Callers that ask the same question while it is being answered share the one answer; whoever asks after that asks
 * again. The workers of a batch ask git about one checkout at the same moment, and starting a process from a session of
 * several hundred MB holds its main thread for 15 ms or more each time.
 */
export function shareWhilePending<T>(ask: (key: string) => Promise<T>): (key: string) => Promise<T> {
	const pending = new Map<string, Promise<T>>();
	return (key) => {
		let answer = pending.get(key);
		if (answer === undefined) {
			answer = ask(key).finally(() => pending.delete(key));
			pending.set(key, answer);
		}
		return answer;
	};
}
