import { isJsonObject, type SessionId } from "@freehand/core";
import type { SnapshotCheckpoint } from "@freehand/host";
import type { FreehandSession } from "@freehand/sdk";
import { HumanTerminals } from "./human-pty.js";
import { desktopSessionId, projectPath } from "./paths.js";
import { workbenchChannels as channels, type ReviewTurn, type TerminalEvent, type TerminalSize, type TurnReview } from "./workbench-protocol.js";

type SelectedSession = {
	readonly workdir: string;
	readonly open: () => FreehandSession;
	readonly busy: boolean;
	readonly snapshotFailure: string | null;
	readonly undoTurn: (commit: string) => Promise<void>;
};

export function registerWorkbench({ handle, resolveSession, send }: {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly resolveSession: (id: SessionId) => SelectedSession;
	readonly send: (channel: string, event: TerminalEvent) => void;
}): { dispose(): void } {
	const terminals = new HumanTerminals((event) => send(channels.terminalEvent, event));
	const resolveWorkdir = (id: SessionId) => projectPath(resolveSession(id).workdir);
	handle(channels.attach, (value) => {
		const input = request(value);
		if (typeof input["start"] !== "boolean") throw new Error("Invalid terminal request.");
		const id = desktopSessionId(input["sessionId"]);
		return terminals.attach({ sessionId: id, resolveWorkdir: () => resolveWorkdir(id), size: size(input), start: input["start"] });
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
		return { kind: "ready", turn, diff };
	});
	handle(channels.undo, async (value) => {
		const { sessionId, commit } = turnRequest(value);
		const target = resolveSession(sessionId);
		if (target.busy) throw new Error("Wait for the current operation to finish before undoing a turn.");
		await target.undoTurn(commit);
	});
	return { dispose: () => terminals.dispose() };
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
