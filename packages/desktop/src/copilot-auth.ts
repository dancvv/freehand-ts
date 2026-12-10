import {
	CancelledError,
	COPILOT_CONNECTION,
	copilotAvailable,
	copilotInstallHint,
	copilotLogin,
	copilotLogout,
	copilotStatus,
	copilotStorageNotice,
	copilotStoragePath,
	hasCopilotEnvToken,
	isJsonObject,
	readCachedCopilotStatus,
} from "@freehandts/core";
import { saveLoginConnection } from "@freehandts/host";
import type { CopilotAuthFlow, CopilotAuthRequest, CopilotAuthState } from "./protocol.js";

const INITIAL_DEVICE_WAIT_MS = 400;

function parseCopilotAuthRequest(raw: unknown): CopilotAuthRequest {
	if (!isJsonObject(raw) || typeof raw["action"] !== "string") {
		throw new Error("Invalid Copilot authentication request.");
	}
	switch (raw["action"]) {
		case "status":
			return { action: "status" };
		case "begin-login":
			return {
				action: "begin-login",
				allowPlaintext: raw["allowPlaintext"] === true,
				...(raw["makeDefault"] === true ? { makeDefault: true } : {}),
			};
		case "poll-login":
			return { action: "poll-login" };
		case "cancel-login":
			return { action: "cancel-login" };
		case "logout":
			return { action: "logout" };
		default:
			throw new Error("Unsupported Copilot authentication action.");
	}
}

export class CopilotAuthController {
	private flow: CopilotAuthFlow = { state: "idle" };
	private activeAbort: AbortController | null = null;
	private flowSeq = 0;

	public constructor(private readonly home: string) {}

	public snapshot(overrideStatus?: { readonly authenticated: boolean; readonly login: string }): CopilotAuthState {
		const available = copilotAvailable(this.home);
		const cached = overrideStatus ?? readCachedCopilotStatus(this.home);
		const envToken = hasCopilotEnvToken();
		return {
			available,
			authenticated: Boolean(cached?.authenticated) || (available && envToken),
			login: cached?.login ?? "",
			envToken,
			storagePath: copilotStoragePath(this.home),
			storageNotice: copilotStorageNotice(this.home),
			installHint: copilotInstallHint(this.home),
			flow: this.flow,
		};
	}

	private cancelActiveFlow(): void {
		this.flowSeq += 1;
		if (this.activeAbort) {
			this.activeAbort.abort();
			this.activeAbort = null;
		}
		this.flow = { state: "idle" };
	}

	public dispose(): void {
		this.cancelActiveFlow();
	}

	public async handle(raw: unknown, onSaved?: () => void): Promise<CopilotAuthState> {
		const request = parseCopilotAuthRequest(raw);
		switch (request.action) {
			case "status": {
				if (!copilotAvailable(this.home)) {
					return this.snapshot({ authenticated: false, login: "" });
				}
				const live = await copilotStatus(this.home);
				return this.snapshot(live);
			}
			case "poll-login": {
				return this.snapshot();
			}
			case "cancel-login": {
				this.cancelActiveFlow();
				return this.snapshot();
			}
			case "logout": {
				this.cancelActiveFlow();
				if (!copilotAvailable(this.home)) {
					throw new Error(copilotInstallHint(this.home));
				}
				const after = await copilotLogout(this.home);
				return this.snapshot(after);
			}
			case "begin-login": {
				// Enforce explicit storage consent BEFORE creating copilot-sdk/ or initiating GitHub device auth.
				if (request.allowPlaintext !== true) {
					throw new Error(
						`Confirm file storage before starting GitHub Copilot sign-in. ${copilotStorageNotice(this.home)}`,
					);
				}
				if (!copilotAvailable(this.home)) {
					throw new Error(copilotInstallHint(this.home));
				}
				this.cancelActiveFlow();
				const seq = ++this.flowSeq;
				const controller = new AbortController();
				this.activeAbort = controller;
				this.flow = { state: "starting" };

				let notifyFirst!: () => void;
				const firstEvent = new Promise<void>((resolve) => {
					notifyFirst = resolve;
				});

				const run = copilotLogin(
					this.home,
					(url, code) => {
						if (this.flowSeq !== seq) return;
						this.flow = { state: "device-code", url, code };
						notifyFirst();
					},
					{ allowPlaintext: true, signal: controller.signal },
				)
					.then(async (status) => {
						if (this.flowSeq !== seq) return;
						if (!status.authenticated) {
							this.flow = { state: "error", message: "GitHub Copilot sign-in did not complete." };
							notifyFirst();
							return;
						}
						await saveLoginConnection(
							"copilot",
							"GitHub Copilot",
							COPILOT_CONNECTION,
							request.makeDefault === true,
							this.home,
						);
						if (this.flowSeq !== seq) return;
						this.activeAbort = null;
						this.flow = { state: "completed", login: status.login };
						onSaved?.();
						notifyFirst();
					})
					.catch((err: unknown) => {
						if (this.flowSeq !== seq) return;
						this.activeAbort = null;
						if (err instanceof CancelledError) {
							this.flow = { state: "idle" };
						} else {
							this.flow = {
								state: "error",
								message: err instanceof Error ? err.message : "GitHub Copilot sign-in failed.",
							};
						}
						notifyFirst();
					});
				void run;

				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						firstEvent,
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, INITIAL_DEVICE_WAIT_MS);
						}),
					]);
				} finally {
					if (timer !== undefined) clearTimeout(timer);
				}
				return this.snapshot();
			}
			default: {
				const _exhaustive: never = request;
				return _exhaustive;
			}
		}
	}
}
