import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isJsonObject, withoutContextPrefix } from "@freehandts/core";

const MAX_RECORD_TEXT_LENGTH = 4000;
const MAX_DP_CELLS = 2_000_000;
const TIME_TIE_EPSILON = 1e-6;
export const SAFE_PICTURE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface MatchableMessageRecord {
	readonly items?: number;
	readonly commit?: string | null;
	readonly text: string;
	readonly time?: number;
	readonly pictures?: readonly string[];
}

export interface MessageRecord extends MatchableMessageRecord {
	readonly time: number;
}

export interface MatchableUserTurn {
	readonly text?: string;
	readonly rawText?: string;
	readonly ts?: number | null;
	readonly images?: number;
}

export interface AlignedUserTurn<TRecord extends MatchableMessageRecord> {
	readonly recordIndex: number | null;
	readonly record: TRecord | null;
	readonly ambiguous: boolean;
}

export interface AlignedRecordSpan {
	readonly minUserIndex: number | null;
	readonly maxUserIndex: number | null;
	readonly canSkip: boolean;
}

export interface MessageRecordAlignment<TRecord extends MatchableMessageRecord> {
	readonly users: readonly AlignedUserTurn<TRecord>[];
	readonly records: readonly AlignedRecordSpan[];
	readonly greedy: boolean;
}

export interface AlignMessageRecordsOptions<TRecord extends MatchableMessageRecord> {
	readonly matches?: (entry: MatchableUserTurn, record: TRecord) => boolean;
}

interface InternalMatchResult<TRecord extends MatchableMessageRecord> {
	readonly bestMatched: Array<TRecord | null>;
	readonly alignment: MessageRecordAlignment<TRecord>;
}

interface BandedAlignmentResult {
	readonly bestMap: Int32Array;
	readonly shortMinLong: Int32Array;
	readonly shortMaxLong: Int32Array;
	readonly longMinShort: Int32Array;
	readonly longMaxShort: Int32Array;
	readonly longCanMatch: Uint8Array;
	readonly longCanSkip: Uint8Array;
}

function hasValidTimestamp(value: number | null | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function recordMatchesUser(entry: MatchableUserTurn, record: MatchableMessageRecord): boolean {
	if (entry.images !== undefined && (record.pictures?.length ?? 0) > entry.images) return false;
	const raw = entry.rawText;
	if (raw !== undefined) {
		if (raw.slice(0, MAX_RECORD_TEXT_LENGTH) === record.text) return true;
		const body = withoutContextPrefix(raw);
		if (body !== raw) {
			if (body.slice(0, MAX_RECORD_TEXT_LENGTH) === record.text) return true;
			if (body.trimStart().slice(0, MAX_RECORD_TEXT_LENGTH) === record.text) return true;
		}
	}
	const entryText = entry.text ?? (raw !== undefined ? withoutContextPrefix(raw).trim() : "");
	const recText = record.text.trim();
	return (
		entryText === recText ||
		(recText.length > 0 && record.text.length === MAX_RECORD_TEXT_LENGTH && entryText.startsWith(recText))
	);
}

function recordTimeDelta(
	entry: MatchableUserTurn,
	record: MatchableMessageRecord,
	useTimestamps: boolean,
): number {
	if (!useTimestamps) return 0;
	return hasValidTimestamp(entry.ts) && hasValidTimestamp(record.time)
		? Math.abs(entry.ts - record.time)
		: 0;
}

function alignBanded(
	shortLen: number,
	longLen: number,
	matches: (shortIdx: number, longIdx: number) => boolean,
	delta: (shortIdx: number, longIdx: number) => number,
	preferLater: boolean,
): BandedAlignmentResult | null {
	const k = longLen - shortLen;
	if (shortLen * (k + 1) > MAX_DP_CELLS) {
		// Identical earliest and latest placements prove a unique alignment in two linear passes.
		const bestMap = new Int32Array(shortLen);
		let longIdx = 0;
		for (let i = 0; i < shortLen; i += 1) {
			while (longIdx < longLen && !matches(i, longIdx)) longIdx += 1;
			if (longIdx === longLen) return null;
			bestMap[i] = longIdx++;
		}
		const reverse = new Int32Array(longLen).fill(-1);
		const longCanMatch = new Uint8Array(longLen);
		const longCanSkip = new Uint8Array(longLen).fill(1);
		longIdx = longLen - 1;
		for (let i = shortLen - 1; i >= 0; i -= 1) {
			while (longIdx > bestMap[i]! && !matches(i, longIdx)) longIdx -= 1;
			if (longIdx !== bestMap[i]) return null;
			reverse[longIdx] = i;
			longCanMatch[longIdx] = 1;
			longCanSkip[longIdx] = 0;
			longIdx -= 1;
		}
		return {
			bestMap, shortMinLong: bestMap, shortMaxLong: bestMap,
			longMinShort: reverse, longMaxShort: reverse, longCanMatch, longCanSkip,
		};
	}
	const cols = k + 1;
	const dp = new Float64Array((shortLen + 1) * cols);
	dp.fill(Number.POSITIVE_INFINITY);
	for (let s = 0; s <= k; s += 1) dp[s] = 0;
	const take = new Uint8Array((shortLen + 1) * cols);

	for (let a = 1; a <= shortLen; a += 1) {
		for (let s = 0; s <= k; s += 1) {
			const b = a - 1 + s;
			const idx = a * cols + s;
			let best = Number.POSITIVE_INFINITY;
			let choice = 0;
			if (s > 0 && dp[idx - 1]! < best) {
				best = dp[idx - 1]!;
				choice = 1;
			}
			if (matches(a - 1, b)) {
				const prev = dp[(a - 1) * cols + s]!;
				if (prev < Number.POSITIVE_INFINITY) {
					const cand = prev + delta(a - 1, b);
					if (preferLater ? cand <= best : cand < best) {
						best = cand;
						choice = 2;
					}
				}
			}
			dp[idx] = best;
			take[idx] = choice;
		}
	}

	if (dp[shortLen * cols + k]! === Number.POSITIVE_INFINITY) return null;

	const bestMap = new Int32Array(shortLen);
	let a = shortLen;
	let s = k;
	while (a > 0) {
		if (take[a * cols + s] === 2) {
			bestMap[a - 1] = a - 1 + s;
			a -= 1;
		} else {
			s -= 1;
		}
	}

	const onOpt = new Uint8Array((shortLen + 1) * cols);
	onOpt[shortLen * cols + k] = 1;
	const shortMinLong = new Int32Array(shortLen).fill(longLen);
	const shortMaxLong = new Int32Array(shortLen).fill(-1);
	const longMinShort = new Int32Array(longLen).fill(shortLen);
	const longMaxShort = new Int32Array(longLen).fill(-1);
	const longCanMatch = new Uint8Array(longLen);
	const longCanSkip = new Uint8Array(longLen);

	for (let ai = shortLen; ai >= 1; ai -= 1) {
		for (let si = k; si >= 0; si -= 1) {
			const idx = ai * cols + si;
			if (onOpt[idx] === 0) continue;
			const cur = dp[idx]!;
			const b = ai - 1 + si;
			if (si > 0 && dp[idx - 1]! <= cur + TIME_TIE_EPSILON) {
				onOpt[idx - 1] = 1;
				longCanSkip[b] = 1;
			}
			if (matches(ai - 1, b)) {
				const prevIdx = (ai - 1) * cols + si;
				const prev = dp[prevIdx]!;
				if (prev < Number.POSITIVE_INFINITY && prev + delta(ai - 1, b) <= cur + TIME_TIE_EPSILON) {
					onOpt[prevIdx] = 1;
					const shortIdx = ai - 1;
					if (b < shortMinLong[shortIdx]!) shortMinLong[shortIdx] = b;
					if (b > shortMaxLong[shortIdx]!) shortMaxLong[shortIdx] = b;
					if (shortIdx < longMinShort[b]!) longMinShort[b] = shortIdx;
					if (shortIdx > longMaxShort[b]!) longMaxShort[b] = shortIdx;
					longCanMatch[b] = 1;
				}
			}
		}
	}
	for (let si = k; si >= 1; si -= 1) {
		if (onOpt[si] === 0) continue;
		onOpt[si - 1] = 1;
		longCanSkip[si - 1] = 1;
	}

	return {
		bestMap,
		shortMinLong,
		shortMaxLong,
		longMinShort,
		longMaxShort,
		longCanMatch,
		longCanSkip,
	};
}

function computeMessageRecordAlignment<TRecord extends MatchableMessageRecord>(
	users: readonly MatchableUserTurn[],
	records: readonly TRecord[],
	options?: AlignMessageRecordsOptions<TRecord> & { readonly needBestMatched?: boolean },
): InternalMatchResult<TRecord> {
	const n = users.length;
	const m = records.length;
	const matches = options?.matches ?? recordMatchesUser;
	const needBestMatched = options?.needBestMatched ?? true;
	if (n === 0 || m === 0) {
		return {
			bestMatched: new Array<TRecord | null>(n).fill(null),
			alignment: {
				users: Array.from({ length: n }, () => ({ recordIndex: null, record: null, ambiguous: false })),
				records: Array.from({ length: m }, () => ({ minUserIndex: null, maxUserIndex: null, canSkip: true })),
				greedy: false,
			},
		};
	}

	const useTimestamps = users.every((entry) => hasValidTimestamp(entry.ts));

	if (m <= n) {
		const banded = alignBanded(
			m,
			n,
			(j, i) => matches(users[i]!, records[j]!),
			(j, i) => recordTimeDelta(users[i]!, records[j]!, useTimestamps),
			true,
		);
		if (banded) {
			const bestMatched = new Array<TRecord | null>(n).fill(null);
			for (let j = 0; j < m; j += 1) bestMatched[banded.bestMap[j]!] = records[j]!;

			const alignedUsers: AlignedUserTurn<TRecord>[] = [];
			for (let i = 0; i < n; i += 1) {
				const canMatch = banded.longCanMatch[i] === 1;
				const canSkip = banded.longCanSkip[i] === 1;
				const ambiguous = canMatch && (canSkip || banded.longMinShort[i]! !== banded.longMaxShort[i]!);
				if (ambiguous || !canMatch) {
					alignedUsers.push({ recordIndex: null, record: null, ambiguous });
				} else {
					const recIdx = banded.longMinShort[i]!;
					alignedUsers.push({ recordIndex: recIdx, record: records[recIdx]!, ambiguous: false });
				}
			}

			const alignedRecords: AlignedRecordSpan[] = [];
			for (let j = 0; j < m; j += 1) {
				alignedRecords.push({
					minUserIndex: banded.shortMinLong[j]!,
					maxUserIndex: banded.shortMaxLong[j]!,
					canSkip: false,
				});
			}

			return {
				bestMatched,
				alignment: { users: alignedUsers, records: alignedRecords, greedy: false },
			};
		}
	} else {
		const banded = alignBanded(
			n,
			m,
			(i, j) => matches(users[i]!, records[j]!),
			(i, j) => recordTimeDelta(users[i]!, records[j]!, useTimestamps),
			false,
		);
		if (banded) {
			const bestMatched = new Array<TRecord | null>(n).fill(null);
			for (let i = 0; i < n; i += 1) bestMatched[i] = records[banded.bestMap[i]!]!;

			const alignedUsers: AlignedUserTurn<TRecord>[] = [];
			for (let i = 0; i < n; i += 1) {
				const ambiguous = banded.shortMinLong[i]! !== banded.shortMaxLong[i]!;
				if (ambiguous) {
					alignedUsers.push({ recordIndex: null, record: null, ambiguous: true });
				} else {
					const recIdx = banded.shortMinLong[i]!;
					alignedUsers.push({ recordIndex: recIdx, record: records[recIdx]!, ambiguous: false });
				}
			}

			const alignedRecords: AlignedRecordSpan[] = [];
			for (let j = 0; j < m; j += 1) {
				const canMatch = banded.longCanMatch[j] === 1;
				alignedRecords.push({
					minUserIndex: canMatch ? banded.longMinShort[j]! : null,
					maxUserIndex: canMatch ? banded.longMaxShort[j]! : null,
					canSkip: banded.longCanSkip[j] === 1,
				});
			}

			return {
				bestMatched,
				alignment: { users: alignedUsers, records: alignedRecords, greedy: false },
			};
		}
	}

	if (n * m > MAX_DP_CELLS) {
		const bestMatched = new Array<TRecord | null>(n).fill(null);
		const recMatchedUser = new Int32Array(m).fill(-1);
		if (needBestMatched) {
			let u = 0;
			for (let j = 0; j < m && u < n; j += 1) {
				const rec = records[j]!;
				const limit = m <= n ? Math.max(u, n - (m - j)) : n - 1;
				let bestIdx = -1;
				let bestDelta = Number.POSITIVE_INFINITY;
				for (let i = u; i <= limit; i += 1) {
					if (!matches(users[i]!, rec)) continue;
					const d = recordTimeDelta(users[i]!, rec, useTimestamps);
					if (d < bestDelta) {
						bestDelta = d;
						bestIdx = i;
						if (d === 0) break;
					}
				}
				if (bestIdx >= 0) {
					bestMatched[bestIdx] = rec;
					recMatchedUser[j] = bestIdx;
					u = bestIdx + 1;
				}
			}
		}
		return {
			bestMatched,
			alignment: {
				users: Array.from({ length: n }, () => ({ recordIndex: null, record: null, ambiguous: true })),
				records: Array.from({ length: m }, (_, j) => ({
					minUserIndex: recMatchedUser[j]! >= 0 ? recMatchedUser[j]! : null,
					maxUserIndex: recMatchedUser[j]! >= 0 ? recMatchedUser[j]! : null,
					canSkip: true,
				})),
				greedy: true,
			},
		};
	}

	const cols = m + 1;
	const count = new Int32Array((n + 1) * cols);
	const cost = new Float64Array((n + 1) * cols);
	const take = new Uint8Array((n + 1) * cols);
	for (let i = 1; i <= n; i += 1) {
		const entry = users[i - 1]!;
		for (let j = 1; j <= m; j += 1) {
			const rec = records[j - 1]!;
			const idx = i * cols + j;
			const up = (i - 1) * cols + j;
			const left = i * cols + (j - 1);
			let bestCount = count[up]!;
			let bestCost = cost[up]!;
			let choice = 1;
			if (count[left]! > bestCount || (count[left]! === bestCount && cost[left]! < bestCost)) {
				bestCount = count[left]!;
				bestCost = cost[left]!;
				choice = 2;
			}
			if (matches(entry, rec)) {
				const diag = (i - 1) * cols + (j - 1);
				const candCount = count[diag]! + 1;
				const candCost = cost[diag]! + recordTimeDelta(entry, rec, useTimestamps);
				if (candCount > bestCount || (candCount === bestCount && candCost <= bestCost)) {
					bestCount = candCount;
					bestCost = candCost;
					choice = 3;
				}
			}
			count[idx] = bestCount;
			cost[idx] = bestCost;
			take[idx] = choice;
		}
	}

	const bestMatched = new Array<TRecord | null>(n).fill(null);
	if (needBestMatched) {
		let ci = n;
		let cj = m;
		while (ci > 0 && cj > 0) {
			const choice = take[ci * cols + cj]!;
			if (choice === 3) {
				bestMatched[ci - 1] = records[cj - 1]!;
				ci -= 1;
				cj -= 1;
			} else if (choice === 1) {
				ci -= 1;
			} else {
				cj -= 1;
			}
		}
	}

	const onOpt = new Uint8Array((n + 1) * cols);
	onOpt[n * cols + m] = 1;
	const userMinRec = new Int32Array(n).fill(m);
	const userMaxRec = new Int32Array(n).fill(-1);
	const userCanMatch = new Uint8Array(n);
	const userCanSkip = new Uint8Array(n);
	const recMinUser = new Int32Array(m).fill(n);
	const recMaxUser = new Int32Array(m).fill(-1);
	const recCanMatch = new Uint8Array(m);
	const recCanSkip = new Uint8Array(m);

	for (let i = n; i >= 0; i -= 1) {
		for (let j = m; j >= 0; j -= 1) {
			const idx = i * cols + j;
			if (onOpt[idx] === 0) continue;
			const curCount = count[idx]!;
			const curCost = cost[idx]!;
			if (i > 0) {
				const up = (i - 1) * cols + j;
				if (count[up]! === curCount && cost[up]! <= curCost + TIME_TIE_EPSILON) {
					onOpt[up] = 1;
					userCanSkip[i - 1] = 1;
				}
			}
			if (j > 0) {
				const left = i * cols + (j - 1);
				if (count[left]! === curCount && cost[left]! <= curCost + TIME_TIE_EPSILON) {
					onOpt[left] = 1;
					recCanSkip[j - 1] = 1;
				}
			}
			if (i > 0 && j > 0) {
				const entry = users[i - 1]!;
				const rec = records[j - 1]!;
				if (matches(entry, rec)) {
					const diag = (i - 1) * cols + (j - 1);
					if (
						count[diag]! + 1 === curCount &&
						cost[diag]! + recordTimeDelta(entry, rec, useTimestamps) <= curCost + TIME_TIE_EPSILON
					) {
						onOpt[diag] = 1;
						const u = i - 1;
						const r = j - 1;
						if (r < userMinRec[u]!) userMinRec[u] = r;
						if (r > userMaxRec[u]!) userMaxRec[u] = r;
						userCanMatch[u] = 1;
						if (u < recMinUser[r]!) recMinUser[r] = u;
						if (u > recMaxUser[r]!) recMaxUser[r] = u;
						recCanMatch[r] = 1;
					}
				}
			}
		}
	}

	const alignedUsers: AlignedUserTurn<TRecord>[] = [];
	for (let i = 0; i < n; i += 1) {
		const canMatch = userCanMatch[i] === 1;
		const canSkip = userCanSkip[i] === 1;
		const ambiguous = canMatch && (canSkip || userMinRec[i]! !== userMaxRec[i]!);
		if (ambiguous || !canMatch) {
			alignedUsers.push({ recordIndex: null, record: null, ambiguous });
		} else {
			const recIdx = userMinRec[i]!;
			alignedUsers.push({ recordIndex: recIdx, record: records[recIdx]!, ambiguous: false });
		}
	}

	const alignedRecords: AlignedRecordSpan[] = [];
	for (let j = 0; j < m; j += 1) {
		const canMatch = recCanMatch[j] === 1;
		alignedRecords.push({
			minUserIndex: canMatch ? recMinUser[j]! : null,
			maxUserIndex: canMatch ? recMaxUser[j]! : null,
			canSkip: recCanSkip[j] === 1,
		});
	}

	return {
		bestMatched,
		alignment: { users: alignedUsers, records: alignedRecords, greedy: false },
	};
}

export function alignMessageRecords<TRecord extends MatchableMessageRecord>(
	users: readonly MatchableUserTurn[],
	records: readonly TRecord[],
	options?: AlignMessageRecordsOptions<TRecord>,
): MessageRecordAlignment<TRecord> {
	return computeMessageRecordAlignment(users, records, { ...options, needBestMatched: false }).alignment;
}

export function matchMessageRecords<TRecord extends MatchableMessageRecord>(
	users: readonly MatchableUserTurn[],
	records: readonly TRecord[],
): Array<TRecord | null> {
	return computeMessageRecordAlignment(users, records).bestMatched;
}

export function keptRecordPrefixLength<TRecord extends MatchableMessageRecord>(
	alignment: MessageRecordAlignment<TRecord>,
	keepTurns: number,
): number | null {
	const userCount = alignment.users.length;
	const recordCount = alignment.records.length;
	if (keepTurns <= 0 || recordCount === 0) return 0;
	if (keepTurns >= userCount) return recordCount;
	if (alignment.greedy) return null;
	for (let j = recordCount - 1; j >= 0; j -= 1) {
		const span = alignment.records[j]!;
		if (!span.canSkip && span.maxUserIndex !== null && span.maxUserIndex < keepTurns) {
			return j + 1;
		}
	}
	return 0;
}

export function listStoredImages(sessionDir: string): string[] {
	const folder = join(sessionDir, "images");
	if (!existsSync(folder)) return [];
	try {
		const st = lstatSync(folder);
		if (!st.isDirectory() || st.isSymbolicLink()) return [];
		return readdirSync(folder)
			.filter((name) => SAFE_PICTURE_NAME.test(name) && !name.includes(".."))
			.filter((name) => {
				try {
					const entryStat = lstatSync(join(folder, name));
					return entryStat.isFile() && !entryStat.isSymbolicLink();
				} catch {
					return false;
				}
			})
			.sort();
	} catch {
		return [];
	}
}

export function parseMessageRecord(value: unknown): MessageRecord | null {
	if (!isJsonObject(value)) return null;
	const text = typeof value["text"] === "string" ? value["text"] : "";
	const time = typeof value["time"] === "number" && Number.isFinite(value["time"]) ? value["time"] : 0;
	const itemsRaw = value["items"];
	const items = typeof itemsRaw === "number" && Number.isInteger(itemsRaw) && itemsRaw >= 0 ? itemsRaw : undefined;
	const commitRaw = value["commit"];
	const commit = typeof commitRaw === "string" && commitRaw.length > 0 ? commitRaw : commitRaw === null ? null : undefined;
	const picturesRaw = value["pictures"];
	const pictures = Array.isArray(picturesRaw)
		? picturesRaw.filter((item): item is string => typeof item === "string" && SAFE_PICTURE_NAME.test(item) && !item.includes(".."))
		: undefined;
	return {
		text,
		time,
		...(items !== undefined ? { items } : {}),
		...(commit !== undefined ? { commit } : {}),
		...(pictures !== undefined ? { pictures } : {}),
	};
}

export function readMessageRecords(sessionDir: string): MessageRecord[] {
	const msgPath = join(sessionDir, "messages.json");
	if (!existsSync(msgPath)) return [];
	try {
		const parsed: unknown = JSON.parse(readFileSync(msgPath, "utf8"));
		if (!Array.isArray(parsed)) return [];
		const out: MessageRecord[] = [];
		for (const entry of parsed) {
			const record = parseMessageRecord(entry);
			if (record) out.push(record);
		}
		return out;
	} catch {
		return [];
	}
}

export interface TimelinePictureUser extends MatchableUserTurn {
	readonly imageStart?: number;
}

export function resolveTimelinePictures(
	sessionDir: string,
	acceptedUsers: readonly TimelinePictureUser[],
	records: readonly MatchableMessageRecord[] = readMessageRecords(sessionDir),
): ReadonlyArray<readonly string[]> {
	const storedNames = listStoredImages(sessionDir);
	const storedSet = new Set(storedNames);
	const matched = matchMessageRecords(acceptedUsers, records);
	const claimedPictures = new Set<string>();
	let hasModernRecords = false;
	for (const rec of records) {
		if (rec.pictures !== undefined || rec.items !== undefined) hasModernRecords = true;
		for (const name of rec.pictures ?? []) claimedPictures.add(name);
	}
	return acceptedUsers.map((entry, idx) => {
		const record = matched[idx] ?? null;
		if (record !== null && (record.pictures !== undefined || record.items !== undefined)) {
			return (record.pictures ?? []).filter((name) => storedSet.has(name));
		}
		if (record === null && hasModernRecords) {
			return [];
		}
		const count = entry.images ?? 0;
		const start = entry.imageStart ?? 0;
		const out: string[] = [];
		for (let k = 0; k < count; k += 1) {
			const name = storedNames[start + k];
			if (name && !claimedPictures.has(name)) out.push(name);
		}
		return out;
	});
}
