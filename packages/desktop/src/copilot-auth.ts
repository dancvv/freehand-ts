import {
	CancelledError,
	COPILOT_CONNECTION,
	copilotAvailable,
	copilotExistingStatus,
	copilotHasSavedState,
	copilotInstallHint,
	copilotLogin,
	copilotLogout,
	copilotStatus,
	copilotStorageNotice,
	copilotStoragePath,
	hasCopilotEnvToken,
	isJsonObject,
	readCachedCopilotStatus,
	type CopilotStatus,
} from "@freehandts/core";
import { saveLoginConnection } from "@freehandts/host";
import type {
	CopilotAuthFlow,
	CopilotAuthRequest,
	CopilotAuthState,
	CopilotAuthStatusKind,
	CopilotSettingsSummary,
} from "./protocol.js";

const INITIAL_DEVICE_WAIT_MS = 400;

function parseCopilotAuthRequest(raw: unknown): CopilotAuthRequest {
	if (!isJsonObject(raw) || typeof raw["action"] !== "string") {
		throw new Error("Invalid Copilot authentication request.");
	}
	switch (raw["action"]) {
		case "status":
			return { action: "status" };
		case "connect":
			return {
				action: "connect",
				...(raw["makeDefault"] === true ? { makeDefault: true } : {}),
			};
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

export function buildCopilotSettingsSummary(
	home: string,
	options?: {
		readonly liveStatus?: CopilotStatus;
		readonly offlineError?: string;
	},
): CopilotSettingsSummary {
	const available = copilotAvailable(home);
	const envToken = hasCopilotEnvToken();
	const savedState = copilotHasSavedState(home);
	const storagePath = copilotStoragePath(home);
	const storageNotice = copilotStorageNotice(home);
	const installHint = copilotInstallHint(home);

	if (!available) {
		return {
			available: false,
			authenticated: false,
			verified: false,
			authState: "unavailable",
			login: "",
			envToken,
			savedState,
			storagePath,
			storageNotice,
			installHint,
		};
	}

	if (options?.offlineError !== undefined) {
		return {
			available: true,
			authenticated: false,
			verified: false,
			authState: "offline",
			login: "",
			envToken,
			savedState,
			statusError: options.offlineError,
			storagePath,
			storageNotice,
			installHint,
		};
	}

	const live = options?.liveStatus;
	const status = live ?? readCachedCopilotStatus(home);
	const verified = live !== undefined;
	const hasCredential = envToken || savedState;

	let authState: CopilotAuthStatusKind;
	let authenticated = false;
	let login = "";

	if (status?.authenticated === true && (verified || hasCredential)) {
		authenticated = true;
		authState = "authenticated";
		login = status.login;
	} else if (status !== null && status.authenticated === false && hasCredential) {
		authState = "invalid";
	} else if (status === null && hasCredential) {
		authState = "unverified";
	} else {
		authState = "unauthenticated";
	}

	return {
		available: true,
		authenticated,
		verified,
		authState,
		login,
		envToken,
		savedState,
		storagePath,
		storageNotice,
		installHint,
	};
}

export class CopilotAuthController {
	private flow: CopilotAuthFlow = { state: "idle" };
	private activeAbort: AbortController | null = null;
	private flowSeq = 0;
	private lastLiveStatus: CopilotStatus | undefined;
	private lastOfflineError: string | undefined;

	public constructor(private readonly home: string) {}

	public snapshot(): CopilotAuthState {
		const summary = buildCopilotSettingsSummary(this.home, {
			...(this.lastLiveStatus !== undefined ? { liveStatus: this.lastLiveStatus } : {}),
			...(this.lastOfflineError !== undefined ? { offlineError: this.lastOfflineError } : {}),
		});
		return {
			...summary,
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
					this.lastLiveStatus = undefined;
					this.lastOfflineError = undefined;
					return this.snapshot();
				}
				try {
					const live = await copilotStatus(this.home);
					this.lastLiveStatus = live;
					this.lastOfflineError = undefined;
				} catch (err) {
					this.lastLiveStatus = undefined;
					this.lastOfflineError =
						err instanceof Error ? err.message : "Could not verify GitHub Copilot status.";
				}
				return this.snapshot();
			}
			case "connect": {
				if (!copilotAvailable(this.home)) {
					throw new Error(copilotInstallHint(this.home));
				}
				this.cancelActiveFlow();
				const seq = ++this.flowSeq;
				const existing = await copilotExistingStatus(this.home);
				if (!existing?.authenticated) {
					this.lastLiveStatus = existing ?? { authenticated: false, login: "" };
					this.lastOfflineError = undefined;
					throw new Error(
						"GitHub Copilot is not currently authenticated. Confirm file storage and sign in with GitHub, or provide a valid environment token.",
					);
				}
				const committed = await saveLoginConnection(
					"copilot",
					"GitHub Copilot",
					COPILOT_CONNECTION,
					request.makeDefault === true,
					this.home,
					{ shouldCommit: () => this.flowSeq === seq },
				);
				if (committed && this.flowSeq === seq) {
					this.lastLiveStatus = existing;
					this.lastOfflineError = undefined;
					this.flow = { state: "completed", login: existing.login };
					onSaved?.();
				}
				return this.snapshot();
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
				this.lastLiveStatus = after;
				this.lastOfflineError = undefined;
				return this.snapshot();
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
						if (this.flowSeq !== seq || controller.signal.aborted) return;
						this.flow = { state: "device-code", url, code };
						notifyFirst();
					},
					{ allowPlaintext: true, signal: controller.signal },
				)
					.then(async (status) => {
						if (this.flowSeq !== seq || controller.signal.aborted) return;
						if (!status.authenticated) {
							this.lastLiveStatus = status;
							this.lastOfflineError = undefined;
							this.activeAbort = null;
							this.flow = { state: "error", message: "GitHub Copilot sign-in did not complete." };
							notifyFirst();
							return;
						}
						const committed = await saveLoginConnection(
							"copilot",
							"GitHub Copilot",
							COPILOT_CONNECTION,
							request.makeDefault === true,
							this.home,
							{ shouldCommit: () => this.flowSeq === seq && !controller.signal.aborted },
						);
						if (!committed || this.flowSeq !== seq || controller.signal.aborted) return;
						this.lastLiveStatus = status;
						this.lastOfflineError = undefined;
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
