import { previewWorkspaceFile } from "@freehandts/host";
import { projectFilePath } from "./project-file-path.js";
import type { ProjectPreview } from "./protocol.js";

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
	const cwd = projectForSession(request.sessionId);
	return previewWorkspaceFile(cwd, relative);
}
