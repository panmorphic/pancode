// SPDX-License-Identifier: LicenseRef-Panmorphic-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** One promise per group. A failed commit fences every later group on this writer. */
export function groupDeliveryWrites<T>(commit: (items: T[]) => Promise<void>): (item: T) => Promise<void> {
	let waiting: T[] = [];
	let tail: Promise<void> | undefined;
	let failed = false;
	return (item) => {
		if (failed && tail) return tail;
		if (!tail || !waiting.length) {
			// Coalesce a burst across pipe reads. During I/O the commit itself provides the window.
			tail = (tail ?? delay(8)).then(async () => {
				const batch = waiting;
				waiting = [];
				try {
					await commit(batch);
				} catch (error) {
					failed = true;
					waiting = [];
					throw error;
				}
				if (!waiting.length) tail = undefined;
			});
		}
		waiting.push(item);
		return tail;
	};
}

const flags = constants.O_RDWR | constants.O_APPEND;

async function openLog(path: string, mode: number) {
	const parent = await lstat(dirname(path));
	if (!parent.isDirectory() || (process.getuid && parent.uid !== process.getuid()))
		throw new Error(`unsafe delivery directory: ${dirname(path)}`);
	const file = await open(path, mode | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()))
			throw new Error(`unsafe delivery log: ${path}`);
		return { file, size: stat.size };
	} catch (error) {
		await file.close();
		throw error;
	}
}

/** Read in bounded chunks so rechecking a large spool never monopolizes the coordinator. */
export async function readDeliveryFile(path: string, onChunk: (chunk: Buffer) => void): Promise<void> {
	const { file, size } = await openLog(path, constants.O_RDONLY);
	try {
		let offset = 0;
		while (offset < size) {
			const buf = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
			const { bytesRead } = await file.read(buf, 0, buf.length, offset);
			if (!bytesRead) throw new Error("delivery log changed during verification");
			onChunk(buf.subarray(0, bytesRead));
			offset += bytesRead;
		}
		if ((await file.stat()).size !== size) throw new Error("delivery log changed during verification");
	} finally {
		await file.close();
	}
}

async function syncParent(path: string): Promise<void> {
	if (process.platform === "win32") return;
	const dir = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
	try {
		await dir.sync();
	} finally {
		await dir.close();
	}
}

/** The caller holds the delivery claim or remote spool lock for the entire operation. */
export async function appendDeliveryBatch(
	path: string,
	offset: number,
	records: Buffer[],
	beforeSync?: () => void,
): Promise<number> {
	const { file, size } = await openLog(path, flags | (offset === 0 ? constants.O_CREAT : 0));
	try {
		if (size !== offset) throw new Error(`delivery log changed before append: ${path}`);
		const data = Buffer.concat(records);
		let written = 0;
		while (written < data.length) {
			const { bytesWritten } = await file.write(data, written, data.length - written);
			if (!bytesWritten) throw new Error("delivery append made no progress");
			written += bytesWritten;
		}
		beforeSync?.();
		await file.sync();
		if (offset === 0) await syncParent(path);
		return offset + data.length;
	} finally {
		await file.close();
	}
}

/** A killed writer can leave complete but unsynced lines followed by one partial line. */
export async function repairDeliveryTail(path: string): Promise<void> {
	const { file, size: length } = await openLog(path, flags);
	try {
		let end = length;
		const chunk = Buffer.allocUnsafe(64 * 1024);
		while (end > 0) {
			const size = Math.min(end, chunk.length);
			end -= size;
			const { bytesRead } = await file.read(chunk, 0, size, end);
			if (bytesRead !== size) throw new Error("delivery log changed during recovery");
			const lf = chunk.subarray(0, size).lastIndexOf(0x0a);
			if (lf >= 0) {
				end += lf + 1;
				break;
			}
		}
		if (end !== length) await file.truncate(end);
		await file.sync();
		await syncParent(path);
	} finally {
		await file.close();
	}
}
