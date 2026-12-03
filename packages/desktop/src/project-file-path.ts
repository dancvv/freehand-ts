export function projectFilePath(value: unknown): string | null {
	if (typeof value !== "string" || !value || value.length > 1024 || /[\\:?#\u0000-\u001f\u007f]/u.test(value)) {
		return null;
	}
	const relative = value.replace(/^(?:\.\/)+/u, "");
	const components = relative.split("/");
	return components.every((part) => part && !part.startsWith(".") && part.trim() === part && !part.endsWith("."))
		? relative : null;
}

export function markdownProjectFile(href: string): string | null {
	try {
		return projectFilePath(decodeURIComponent(href));
	} catch {
		return null;
	}
}
