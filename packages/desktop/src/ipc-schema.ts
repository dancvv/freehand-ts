import type { IpcRenderer, IpcRendererEvent } from "electron";

export function subscribeChannel<T>(
	ipc: Pick<IpcRenderer, "on" | "off">,
	channel: string,
	listener: (payload: T) => void,
): () => void {
	const receive = (_event: IpcRendererEvent, payload: T) => listener(payload);
	ipc.on(channel, receive);
	return () => ipc.off(channel, receive);
}

export function requireNonEmptyString(value: unknown, label: string, maxLength = 4096): string {
	if (typeof value !== "string") throw new Error(`${label} must be text.`);
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > maxLength || /[\0\r\n]/.test(trimmed)) {
		throw new Error(`Invalid ${label}.`);
	}
	return trimmed;
}

export function validateCloneUrl(rawUrl: unknown): string {
	const url = requireNonEmptyString(rawUrl, "repository URL", 2048);
	if (url.startsWith("-")) throw new Error("Repository URL cannot start with '-'.");
	if (!/^(?:https?:\/\/|ssh:\/\/|git@[a-zA-Z0-9._-]+:)/.test(url)) {
		throw new Error("Enter an https://, http://, ssh://, or git@ repository URL.");
	}
	return url;
}
