import type { Reply } from "./protocol.js";

export const userShellChannels = {
	run: "freehand:user-shell-run",
	stop: "freehand:user-shell-stop",
	event: "freehand:user-shell-event",
};

export interface UserShellRunRequest {
	readonly sessionId: string;
	readonly command: string;
	readonly share: boolean;
}

export interface UserShellStartResult {
	readonly runId: string;
	readonly command: string;
	readonly share: boolean;
}

export type UserShellEvent =
	| {
			readonly kind: "started";
			readonly sessionId: string;
			readonly runId: string;
			readonly command: string;
			readonly share: boolean;
	  }
	| {
			readonly kind: "output";
			readonly sessionId: string;
			readonly runId: string;
			readonly tail: string;
	  }
	| {
			readonly kind: "finished";
			readonly sessionId: string;
			readonly runId: string;
			readonly command: string;
			readonly output: string;
			readonly exitCode: number;
			readonly shared: boolean;
			readonly stopped: boolean;
			readonly error: string | null;
	  };

export interface UserShellBridge {
	runUserShell(request: UserShellRunRequest): Promise<Reply<UserShellStartResult>>;
	stopUserShell(sessionId: string): Promise<Reply<void>>;
	onUserShellEvent(listener: (event: UserShellEvent) => void): () => void;
}

export function parseUserShellInput(text: string): { readonly command: string; readonly share: boolean } | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith("!")) return null;
	const share = !trimmed.startsWith("!!");
	const command = trimmed.slice(share ? 1 : 2).trim();
	if (!command) return null;
	return { command, share };
}
