import { existsSync, lstatSync } from "node:fs";
import { isJsonObject } from "@freehandts/core";
import { atomicWrite } from "./composer-store.js";
import {
	buildDraftExportBundle,
	buildWorkspaceDataSnapshot,
	cleanupWorkspace,
	promoteWorkspace,
	repairCorruptConfig,
	resolveWorkspacePath,
	type WorkspaceDataContext,
} from "./workspace-data-core.js";
import {
	workspaceDataChannels as channels,
	type CleanupWorkspaceResult,
	type ConfigRepairTarget,
	type DraftExportResult,
	type PromoteWorkspaceResult,
	type RepairConfigResult,
	type WorkspaceDataSnapshot,
} from "./workspace-data-protocol.js";

export interface WorkspaceDataHost {
	readonly pickDirectory: (defaultPath?: string) => Promise<string | null>;
	readonly saveFile: (options: {
		readonly title: string;
		readonly defaultPath: string;
		readonly filters?: ReadonlyArray<{ readonly name: string; readonly extensions: string[] }>;
	}) => Promise<string | null>;
	readonly openPath: (path: string) => Promise<string>;
	readonly context: () => WorkspaceDataContext;
}

function expectObject(value: unknown): Record<string, unknown> {
	if (!isJsonObject(value)) throw new Error("Invalid workspace data request.");
	return value;
}

function expectRepairTarget(value: unknown): ConfigRepairTarget {
	if (value === "settings" || value === "desktopState") return value;
	throw new Error("Unknown configuration target.");
}

export function registerWorkspaceData({
	handle,
	host,
}: {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly host: WorkspaceDataHost;
}): void {
	handle<WorkspaceDataSnapshot>(channels.snapshot, () => buildWorkspaceDataSnapshot(host.context()));

	handle<string | null>(channels.pickDestination, async (value) => {
		const defaultPath = typeof value === "string" && value.trim() ? value.trim() : undefined;
		return await host.pickDirectory(defaultPath);
	});

	handle<PromoteWorkspaceResult>(channels.promote, (value) => {
		const input = expectObject(value);
		const mode = input["mode"];
		if (mode !== "copy" && mode !== "move") throw new Error("Choose either copy or move.");
		const workspaceId = typeof input["workspaceId"] === "string" ? input["workspaceId"] : "";
		const destination = typeof input["destination"] === "string" ? input["destination"] : "";
		return promoteWorkspace(host.context(), {
			workspaceId,
			destination,
			mode,
			confirm: input["confirm"] === true,
		});
	});

	handle<CleanupWorkspaceResult>(channels.cleanup, (value) => {
		const input = expectObject(value);
		const workspaceId = typeof input["workspaceId"] === "string" ? input["workspaceId"] : "";
		const confirm = typeof input["confirm"] === "string" ? input["confirm"] : "";
		return cleanupWorkspace(host.context(), { workspaceId, confirm });
	});

	handle<string>(channels.openFolder, async (value) => {
		const workspaceId = typeof value === "string" ? value : "";
		const dir = resolveWorkspacePath(host.context().homeDir, workspaceId);
		const errorMessage = await host.openPath(dir);
		if (errorMessage) {
			throw new Error(`Could not open workspace folder in file manager: ${errorMessage}`);
		}
		return dir;
	});

	handle<DraftExportResult>(channels.exportDrafts, async () => {
		const bundle = buildDraftExportBundle(host.context());
		const stamp = new Date().toISOString().slice(0, 10);
		const filePath = await host.saveFile({
			title: "Export saved drafts",
			defaultPath: `freehandts-drafts-${stamp}.json`,
			filters: [{ name: "JSON", extensions: ["json"] }],
		});
		if (!filePath) return { kind: "canceled" };
		if (existsSync(filePath)) {
			const st = lstatSync(filePath);
			if (st.isSymbolicLink() || st.isDirectory()) {
				throw new Error("Cannot export drafts over a directory or symlink.");
			}
		}
		atomicWrite(filePath, `${JSON.stringify(bundle, null, 2)}\n`);
		return {
			kind: "saved",
			path: filePath,
			draftsCount: bundle.drafts.length,
			unreadableCount: bundle.unreadableDrafts.length,
		};
	});

	handle<RepairConfigResult>(channels.repairConfig, (value) => {
		const input = expectObject(value);
		return repairCorruptConfig(host.context(), {
			target: expectRepairTarget(input["target"]),
			confirm: input["confirm"] === true,
		});
	});
}
