import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseSessionId, type SessionId } from "@freehandts/core";

export function desktopSessionId(value: unknown): SessionId {
	if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
		throw new Error("Invalid session ID.");
	}
	return parseSessionId(value);
}

export function projectPath(value: string): string {
	try {
		const path = realpathSync(value);
		if (lstatSync(path).isDirectory()) return path;
	} catch {
		// Present the same recovery for missing and inaccessible folders.
	}
	throw new Error("The project folder is unavailable. Choose a folder that you can access.");
}

export function sessionPath(root: string, id: SessionId): string {
	const directory = join(root, id);
	requireKind(directory, "directory");
	for (const name of [".state", "log", "log/outputs"]) requireKind(join(directory, name), "directory", true);
	for (const name of ["session.json", "config.json"]) requireKind(join(directory, name), "file");
	for (const name of [
		"prompt.md", "messages.json", "transcript.json", ".state/meta.json", ".state/transcript.last_good.json", ".state/session.lock",
		"log/journal.jsonl", "log/harness.log",
	]) {
		requireKind(join(directory, name), "file", true);
	}
	return directory;
}

function requireKind(path: string, kind: "directory" | "file", optional = false): void {
	try {
		const entry = lstatSync(path);
		if (kind === "directory" ? entry.isDirectory() : entry.isFile()) return;
	} catch (error) {
		if (optional && error instanceof Error && "code" in error && error.code === "ENOENT") return;
	}
	throw new Error("This session is missing or contains an unsafe file path.");
}
