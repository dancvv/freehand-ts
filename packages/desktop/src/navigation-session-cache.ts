import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { SessionId } from "@freehandts/core";
import { readSessionConfig, sessionInfo } from "@freehandts/host";
import { desktopSessionId, sessionPath } from "./paths.js";
import { resolveSessionRoot, type AuthoritativeSessionRoot } from "./project-workbench-main.js";
import type { RecentSession } from "./protocol.js";
import { readSessionFlags } from "./session-library-core.js";

export interface ScannedSession {
	readonly summary: RecentSession;
	readonly resolved: AuthoritativeSessionRoot | null;
}

interface CachedSession {
	readonly fingerprint: string;
	readonly paths: readonly string[];
	readonly targets: readonly (string | null)[];
	readonly row: ScannedSession;
}

function stamp(path: string, directory = false): string {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!stat) return "-";
	if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error("Unexpected session entry type.");
	return `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`;
}

function fingerprint(directory: string): string {
	// The three directories cover every immediate child checked by sessionPath. A rename,
	// replacement, or newly present optional path must pass the full path checks again.
	const directories = [directory, join(directory, ".state"), join(directory, "log")];
	const files = ["session.json", "config.json", "messages.json", "transcript.json", ".state/meta.json"];
	return [...directories.map(path => stamp(path, true)), ...files.map(name => stamp(join(directory, name)))].join("|");
}

function directoryTarget(path: string, targets: Map<string, string | null>): string | null {
	const known = targets.get(path);
	if (known !== undefined) return known;
	let target: string | null = null;
	if (isAbsolute(path) && !path.includes("\0")) {
		try {
			const canonical = realpathSync(path);
			target = (lstatSync(canonical).isDirectory() ? "directory:" : "file:") + canonical;
		} catch { /* The next scan checks moved or unavailable workspaces again. */ }
	}
	targets.set(path, target);
	return target;
}

export class NavigationSessionCache {
	private rows = new Map<SessionId, CachedSession>();

	public scan(root: string): ScannedSession[] {
		let names: string[];
		try {
			names = readdirSync(root);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			this.rows.clear();
			return [];
		}
		const next = new Map<SessionId, CachedSession>();
		const targets = new Map<string, string | null>();
		for (const name of names) {
			try {
				const id = desktopSessionId(name);
				const signature = fingerprint(join(root, id));
				const cached = this.rows.get(id);
				if (cached?.fingerprint === signature && cached.paths.every((path, i) => directoryTarget(path, targets) === cached.targets[i])) {
					next.set(id, cached);
					continue;
				}
				const directory = sessionPath(root, id);
				const info = sessionInfo(directory);
				if (!info) continue;
				let workdir: unknown;
				try { workdir = readSessionConfig(directory)["workdir"]; } catch { /* A malformed config has no usable workspace. */ }
				const paths = [...new Set([info.cwd, info.project, workdir].filter((p): p is string => typeof p === "string"))];
				// Capture dependencies before computing the row. A concurrent move then
				// invalidates this result on the next scan, even if it happens mid-read.
				const currentTargets = paths.map(path => directoryTarget(path, targets));
				const resolved = resolveSessionRoot(directory);
				const flags = readSessionFlags(directory);
				const row: ScannedSession = {
					resolved,
					summary: {
						id, project: resolved?.project ?? null, cwd: resolved?.cwd ?? "", title: info.title || "New session",
						updated: Math.max(info.asked, info.updated),
						...(flags.pinned ? { pinned: true } : {}),
						...(flags.archived ? { archived: true } : {}),
					},
				};
				next.set(id, { fingerprint: signature, paths, targets: currentTargets, row });
			} catch {
				// Ignore an invalid or removed entry, and retry it from disk on the next scan.
			}
		}
		this.rows = next;
		return Array.from(next.values(), cached => cached.row).sort((a, b) => b.summary.updated - a.summary.updated);
	}
}
