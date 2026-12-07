import { isJsonObject, type SessionId } from "@freehandts/core";
import type { SnapshotCheckpoint } from "@freehandts/host";
import type { FreehandSession } from "@freehandts/sdk";
import { HumanTerminals, type PtyImporter } from "./human-pty.js";
import { desktopSessionId, projectPath } from "./paths.js";
import {
	workbenchChannels as channels,
	type ReviewPutBackResult,
	type ReviewTurn,
	type ReviewUndoOptions,
	type ReviewUndoResult,
	type TerminalEvent,
	type TerminalSize,
	type TurnReview,
} from "./workbench-protocol.js";

type SelectedSession = {
	readonly workdir: string;
	readonly open: () => FreehandSession;
	readonly busy: boolean;
	readonly snapshotFailure: string | null;
	readonly undoTurn: (commit: string, options?: ReviewUndoOptions) => Promise<ReviewUndoResult>;
	readonly putBack: () => Promise<ReviewPutBackResult>;
};

export function registerWorkbench({ handle, resolveSession, send, importPty }: {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly resolveSession: (id: SessionId) => SelectedSession;
	readonly send: (channel: string, event: TerminalEvent) => void;
	readonly importPty?: PtyImporter;
}): { dispose(): void; hasRunningTerminal(id: SessionId): boolean; hasRunningTerminalInDir(dir: string): boolean } {
	const terminals = new HumanTerminals((event) => send(channels.terminalEvent, event), importPty);
	const resolveWorkdir = (id: SessionId) => projectPath(resolveSession(id).workdir);
	handle(channels.terminalCapability, () => terminals.availability());
	handle(channels.terminals, (value) => {
		const id = desktopSessionId(request(value)["sessionId"]);
		return terminals.list(id, resolveWorkdir(id));
	});
	handle(channels.attach, (value) => {
		const input = request(value);
		if (typeof input["start"] !== "boolean") throw new Error("Invalid terminal request.");
		const sessionId = desktopSessionId(input["sessionId"]);
		const id = optionalTerminalId(input);
		const create = optionalBoolean(input, "create");
		const title = optionalTitle(input);
		return terminals.attach({
			sessionId,
			resolveWorkdir: () => resolveWorkdir(sessionId),
			size: size(input),
			start: input["start"],
			...(id !== undefined ? { id } : {}),
			...(create !== undefined ? { create } : {}),
			...(title !== undefined ? { title } : {}),
		});
	});
	handle(channels.close, (value) => {
		const input = request(value);
		const id = desktopSessionId(input["sessionId"]);
		terminals.close(id, resolveWorkdir(id), terminalId(input));
	});
	handle(channels.input, (value) => {
		const input = request(value);
		const id = desktopSessionId(input["sessionId"]);
		const data = input["data"];
		if (typeof data !== "string" || data.length > 1_000_000) throw new Error("Invalid terminal input.");
		terminals.input(id, resolveWorkdir(id), terminalId(input), data);
	});
	handle(channels.resize, (value) => {
		const input = request(value);
		const id = desktopSessionId(input["sessionId"]);
		terminals.resize(id, resolveWorkdir(id), terminalId(input), size(input));
	});
	handle(channels.turns, (value) => {
		const target = resolveSession(desktopSessionId(request(value)["sessionId"]));
		const snapshots = target.open().snapshots;
		const turns = snapshots.entries().map((entry) => reviewTurn(entry, !target.busy)).reverse();
		return { turns, disabledReason: target.snapshotFailure ?? snapshots.disabledReason };
	});
	handle(channels.diff, async (value): Promise<TurnReview> => {
		const { sessionId, commit } = turnRequest(value);
		const target = resolveSession(sessionId);
		const session = target.open();
		const entries = session.snapshots.entries();
		const entry = entries.find((item) => item.commit === commit);
		if (!entry) throw new Error("This turn has no saved checkpoint.");
		const turn = reviewTurn(entry, !target.busy);
		if (turn.state !== "ready") return { kind: "unavailable", turn };
		const diff = await session.diffScope({ kind: "turn", commit });
		if (!diff) throw new Error("The selected turn’s snapshots are unavailable.");
		const overlapReason = session.snapshots.overlapReason([entry]);
		return { kind: "ready", turn, diff, overlapReason };
	});
	handle(channels.undoPreview, async (value) => {
		const { sessionId, commit } = turnRequest(value);
		const target = resolveSession(sessionId);
		if (target.busy) throw new Error("Wait for the current operation to finish before undoing a turn.");
		return await target.open().undoPreview({ requireEnd: true, expectedTurn: commit });
	});
	handle(channels.undo, async (value): Promise<ReviewUndoResult> => {
		const input = request(value);
		const { sessionId, commit } = turnRequest(input);
		const force = optionalBoolean(input, "force");
		const tokenRaw = input["expectedPreviewToken"];
		if (tokenRaw !== undefined && (typeof tokenRaw !== "string" || !/^[0-9a-f]{1,128}$/.test(tokenRaw))) {
			throw new Error("Invalid preview token.");
		}
		const target = resolveSession(sessionId);
		if (target.busy) throw new Error("Wait for the current operation to finish before undoing a turn.");
		return await target.undoTurn(commit, {
			...(force !== undefined ? { force } : {}),
			...(tokenRaw !== undefined ? { expectedPreviewToken: tokenRaw } : {}),
		});
	});
	handle(channels.putBack, async (value): Promise<ReviewPutBackResult> => {
		const sessionId = desktopSessionId(request(value)["sessionId"]);
		const target = resolveSession(sessionId);
		if (target.busy) throw new Error("Wait for the current operation to finish before restoring files.");
		return await target.putBack();
	});
	return {
		dispose: () => terminals.dispose(),
		hasRunningTerminal: (id: SessionId) => {
			try {
				return terminals.list(id, resolveWorkdir(id)).some((item) => item.exitCode === null);
			} catch {
				return false;
			}
		},
		hasRunningTerminalInDir: (dir: string) => terminals.hasRunningInDir(dir),
	};
}

function request(value: unknown) {
	if (!isJsonObject(value)) throw new Error("Invalid workbench request.");
	return value;
}

function terminalId(input: ReturnType<typeof request>): string {
	const id = input["id"];
	if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid terminal ID.");
	return id;
}

function optionalTerminalId(input: ReturnType<typeof request>): string | undefined {
	if (input["id"] === undefined) return undefined;
	return terminalId(input);
}

function optionalBoolean(input: ReturnType<typeof request>, key: string): boolean | undefined {
	const value = input[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error("Invalid terminal request.");
	return value;
}

function optionalTitle(input: ReturnType<typeof request>): string | undefined {
	const value = input["title"];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error("Invalid terminal title.");
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 60) throw new Error("Invalid terminal title.");
	return trimmed;
}

function size(input: ReturnType<typeof request>): TerminalSize {
	const cols = input["cols"];
	const rows = input["rows"];
	if (typeof cols !== "number" || !Number.isInteger(cols) || cols < 2 || cols > 1000 ||
			typeof rows !== "number" || !Number.isInteger(rows) || rows < 1 || rows > 1000) {
		throw new Error("Invalid terminal dimensions.");
	}
	return { cols, rows };
}

function turnRequest(value: unknown): { sessionId: SessionId; commit: string } {
	const input = request(value);
	const commit = input["commit"];
	if (typeof commit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error("Invalid turn checkpoint.");
	return { sessionId: desktopSessionId(input["sessionId"]), commit };
}

function reviewTurn(entry: SnapshotCheckpoint, idle: boolean): ReviewTurn {
	const state = !entry.end ? "incomplete" : entry.hadBash === true ? "ready" : entry.hadBash === false ? "no-bash" : "unknown";
	return { commit: entry.commit, label: entry.label, state, canUndo: idle && state === "ready" };
}
