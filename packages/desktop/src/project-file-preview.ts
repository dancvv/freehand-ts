import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import { projectFilePath } from "./project-file-path.js";
import type { ProjectPreview } from "./protocol.js";

const maxTextBytes = 128 * 1024;
const maxImageBytes = 4 * 1024 * 1024;
const textExtensions = new Set([
	".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".log",
	".css", ".js", ".ts", ".jsx", ".tsx", ".py", ".rs", ".go", ".java", ".sql", ".sh",
]);
const images = new Map<string, { readonly mime: string; readonly matches: (bytes: Buffer) => boolean }>([
	[".png", { mime: "image/png", matches: (bytes) => bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) }],
	[".jpg", { mime: "image/jpeg", matches: (bytes) => bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) }],
	[".jpeg", { mime: "image/jpeg", matches: (bytes) => bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) }],
	[".gif", { mime: "image/gif", matches: (bytes) => /^(GIF87a|GIF89a)$/.test(bytes.toString("ascii", 0, 6)) }],
	[".webp", { mime: "image/webp", matches: (bytes) => bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" }],
]);

function unavailable(): Error {
	return new Error("This file is unavailable inside the current project.");
}

export async function readProjectPreview(
	request: unknown,
	projectForSession: (session: unknown) => string,
): Promise<ProjectPreview> {
	if (!request || typeof request !== "object" || !("sessionId" in request) || !("path" in request)) {
		throw unavailable();
	}
	const relative = projectFilePath(request.path);
	if (!relative) throw unavailable();
	const extension = extname(relative).toLowerCase();
	const image = images.get(extension);
	if (!image && !textExtensions.has(extension)) throw new Error("This file type has no in-app preview.");

	const root = await realpath(projectForSession(request.sessionId)).catch(() => { throw unavailable(); });
	const components = relative.split("/");
	const file = join(root, ...components);

	async function checkPath() {
		let parent = root;
		for (const part of components.slice(0, -1)) {
			parent = join(parent, part);
			if (!(await lstat(parent)).isDirectory()) throw unavailable();
		}
		const current = await lstat(file);
		const canonical = await realpath(file);
		const prefix = root.endsWith(sep) ? root : root + sep;
		if (!current.isFile() || current.nlink !== 1 || !canonical.startsWith(prefix)) throw unavailable();
		return current;
	}

	const maxBytes = image ? maxImageBytes : maxTextBytes;
	try {
		const before = await checkPath();
		const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const stats = await handle.stat();
			const current = await checkPath();
			if (!stats.isFile() || stats.nlink !== 1 || before.ino !== stats.ino || before.dev !== stats.dev ||
				current.ino !== stats.ino || current.dev !== stats.dev) throw unavailable();
			if (stats.size > maxBytes) throw new Error("This file is too large to preview.");
			const bytes = Buffer.alloc(Math.min(stats.size + 1, maxBytes + 1));
			const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
			if (bytesRead > maxBytes || bytesRead > stats.size) throw new Error("This file changed while opening the preview.");
			const content = bytes.subarray(0, bytesRead);
			if (image) {
				if (!image.matches(content)) throw new Error("The image data does not match its file type.");
				return { kind: "image", dataUrl: "data:" + image.mime + ";base64," + content.toString("base64") };
			}
			if (content.includes(0)) throw new Error("This file does not contain plain text.");
			try {
				return { kind: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(content) };
			} catch {
				throw new Error("This file does not contain UTF-8 text.");
			}
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof Error && "code" in error) throw unavailable();
		throw error;
	}
}
