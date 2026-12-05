import { isJsonObject, type SessionId } from "@freehandts/core";
import { atomicWrite } from "./composer-store.js";
import { desktopSessionId } from "./paths.js";
import type { Workspace } from "./protocol.js";
import {
	buildSessionLibrarySnapshot,
	emptyTrashInLibrary,
	purgeTrashEntryInLibrary,
	renameSessionInLibrary,
	renderSessionExport,
	restoreSessionInLibrary,
	searchSessionLibrary,
	setSessionFlagInLibrary,
	trashSessionInLibrary,
	type SessionLibraryContext,
} from "./session-library-core.js";
import {
	sessionLibraryChannels as channels,
	type EmptyTrashResult,
	type SessionExportFormat,
	type SessionExportResult,
	type SessionLibraryFlag,
	type SessionLibrarySnapshot,
	type SessionSearchResponse,
} from "./session-library-protocol.js";

export interface SessionSaveFileOptions {
	readonly title: string;
	readonly defaultPath: string;
	readonly filters?: ReadonlyArray<{ readonly name: string; readonly extensions: string[] }>;
}

export interface SessionLibraryHost {
	readonly saveFile: (options: SessionSaveFileOptions) => Promise<string | null>;
	readonly context: () => SessionLibraryContext;
	readonly isRunning: (id: SessionId) => boolean;
	readonly hasRunningTerminal: (id: SessionId) => boolean;
	readonly requireEditable: () => void;
	readonly newNoProjectSession: () => Workspace;
	readonly afterSessionTrashed: (id: SessionId) => Workspace;
	readonly afterSessionRestored: (id: SessionId) => Workspace;
	readonly view: () => Workspace;
}

function expectObject(value: unknown): Record<string, unknown> {
	if (!isJsonObject(value)) throw new Error("Invalid session library request.");
	return value;
}

function expectFlag(value: unknown): SessionLibraryFlag {
	if (value === "pinned" || value === "archived") return value;
	throw new Error("A session flag must be pinned or archived.");
}

function expectExportFormat(value: unknown): SessionExportFormat {
	if (value === "html" || value === "md") return value;
	throw new Error("Export format must be html or md.");
}

export function registerSessionLibrary({
	handle,
	host,
}: {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly host: SessionLibraryHost;
}): void {
	handle<SessionLibrarySnapshot>(channels.snapshot, () => buildSessionLibrarySnapshot(host.context()));

	handle<SessionSearchResponse>(channels.search, (value) => {
		const input = expectObject(value);
		const query = typeof input["query"] === "string" ? input["query"] : "";
		if (query.length > 500) throw new Error("Search query is too long.");
		return searchSessionLibrary(host.context(), query);
	});

	handle<Workspace>(channels.newNoProject, () => host.newNoProjectSession());

	handle<Workspace>(channels.rename, (value) => {
		host.requireEditable();
		const input = expectObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const ctx = host.context();
		renameSessionInLibrary({
			homeDir: ctx.homeDir,
			sessionId: id,
			title: input["title"],
			owner: {
				localRunning: host.isRunning(id),
				hasRunningTerminal: host.hasRunningTerminal(id),
			},
		});
		return host.view();
	});

	handle<Workspace>(channels.setFlag, (value) => {
		host.requireEditable();
		const input = expectObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const flag = expectFlag(input["flag"]);
		if (typeof input["on"] !== "boolean") throw new Error("Invalid flag value.");
		const ctx = host.context();
		setSessionFlagInLibrary({
			homeDir: ctx.homeDir,
			sessionId: id,
			flag,
			on: input["on"],
			owner: {
				localRunning: host.isRunning(id),
				hasRunningTerminal: host.hasRunningTerminal(id),
			},
		});
		return host.view();
	});

	handle<Workspace>(channels.trash, async (value) => {
		host.requireEditable();
		const input = expectObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const ctx = host.context();
		await trashSessionInLibrary({
			homeDir: ctx.homeDir,
			sessionId: id,
			owner: {
				localRunning: host.isRunning(id),
				hasRunningTerminal: host.hasRunningTerminal(id),
			},
		});
		return host.afterSessionTrashed(id);
	});

	handle<Workspace>(channels.restore, (value) => {
		host.requireEditable();
		const input = expectObject(value);
		const ctx = host.context();
		const restored = restoreSessionInLibrary({
			homeDir: ctx.homeDir,
			trashId: input["trashId"],
		});
		return host.afterSessionRestored(restored.sessionId);
	});

	handle<SessionLibrarySnapshot>(channels.purgeTrash, (value) => {
		host.requireEditable();
		const input = expectObject(value);
		const ctx = host.context();
		purgeTrashEntryInLibrary({
			homeDir: ctx.homeDir,
			trashId: input["trashId"],
			confirm: input["confirm"],
		});
		return buildSessionLibrarySnapshot(host.context());
	});

	handle<EmptyTrashResult>(channels.emptyTrash, (value) => {
		host.requireEditable();
		const input = expectObject(value);
		const ctx = host.context();
		const { removedIds } = emptyTrashInLibrary({
			homeDir: ctx.homeDir,
			confirm: input["confirm"],
		});
		return {
			snapshot: buildSessionLibrarySnapshot(host.context()),
			removedIds,
		};
	});

	handle<SessionExportResult>(channels.exportSession, async (value) => {
		const input = expectObject(value);
		const id = desktopSessionId(input["sessionId"]);
		const format = expectExportFormat(input["format"]);
		const ctx = host.context();
		const rendered = renderSessionExport({
			homeDir: ctx.homeDir,
			sessionId: id,
			format,
		});
		const filters =
			format === "md"
				? [{ name: "Markdown", extensions: ["md"] }]
				: [{ name: "Web Page", extensions: ["html"] }];
		const filePath = await host.saveFile({
			title: format === "md" ? "Export session as Markdown" : "Export session as HTML",
			defaultPath: rendered.defaultFilename,
			filters,
		});
		if (!filePath) return { kind: "canceled" };
		atomicWrite(filePath, rendered.content);
		return {
			kind: "saved",
			path: filePath,
			format,
			sessionId: rendered.sessionId,
			bytes: rendered.bytes,
		};
	});
}
