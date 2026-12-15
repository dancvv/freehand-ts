import type { IpcRenderer, IpcRendererEvent } from "electron";
import { createComposerFilesBridge } from "./composer-files-preload.js";
import {
	classifyAttachment,
	fileSizeLabel,
	IMAGE_FILE_MAX_BYTES,
	IMAGE_INPUT_MAX_BYTES,
	TEXT_FILE_MAX_BYTES,
} from "./composer-files-format.js";
import { optimizeImageInBrowser, sha256HexBrowser } from "./image-optimize-browser.js";
import type { PickedComposerFile } from "./composer-files-protocol.js";
import { createGitWorkbenchBridge } from "./git-workbench-preload.js";
import { createHistoryActionsBridge } from "./history-actions-preload.js";
import { subscribeChannel } from "./ipc-schema.js";
import { channels, type DesktopBridge, type DesktopUpdate, type ExternalUpdate, type Reply, type SseResyncEvent } from "./protocol.js";
import { decodeRpcValue, encodeRpcValue } from "./rpc-wire.js";
import { createSessionLibraryBridge } from "./session-library-preload.js";
import type { SessionExportFormat, SessionExportResult } from "./session-library-protocol.js";
import { createUserShellBridge } from "./user-shell-preload.js";
import { createWebPreviewBridge } from "./web-preview-preload.js";
import { claimBrowserWebWindowId, type WebWindowIdClaim } from "./web-window-id.js";
import { createWindowBridge } from "./window-preload.js";
import { createWorkbenchBridge } from "./workbench-preload.js";
import { createWorkspaceDataBridge } from "./workspace-data-preload.js";
import type { DraftExportResult } from "./workspace-data-protocol.js";

type Listener = (event: IpcRendererEvent, payload: unknown) => void;

const WEB_AUTH_TOKEN_KEY = "freehand_web_auth_token";
const AUTH_REQUIRED_MESSAGE =
	"Authentication required. Open the tokenized URL printed by `fht web` to sign in to this local workspace.";

function bootstrapWebAuthToken(): string {
	let fromHash = "";
	try {
		const rawHash = window.location.hash;
		if (rawHash.startsWith("#") && rawHash.length > 1) {
			const params = new URLSearchParams(rawHash.slice(1));
			if (params.has("token")) {
				fromHash = (params.get("token") ?? "").trim();
				params.delete("token");
				const rest = params.toString();
				const cleanUrl = `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ""}`;
				window.history.replaceState(null, "", cleanUrl);
				if (fromHash) {
					try {
						window.sessionStorage.setItem(WEB_AUTH_TOKEN_KEY, fromHash);
					} catch {
						/* storage restricted: keep token in memory only */
					}
					return fromHash;
				}
			}
		}
	} catch {
		/* ignore malformed location hash */
	}
	try {
		return (window.sessionStorage.getItem(WEB_AUTH_TOKEN_KEY) ?? "").trim();
	} catch {
		return fromHash;
	}
}

type TicketRequestBody =
	| { readonly scope: "events"; readonly windowId: string }
	| {
			readonly scope: "artifact-download" | "artifact-image" | "artifact-pdf";
			readonly sessionId: string;
			readonly path: string;
			readonly windowId: string;
			readonly held?: string;
	  };

type TicketReply =
	| { readonly ok: true; readonly ticket: string; readonly expiresInMs: number }
	| { readonly ok: false; readonly status: number; readonly error: string };

class HttpIpcRenderer {
	private readonly listeners = new Map<string, Set<Listener>>();
	private readonly masterToken: string;
	private eventSource: EventSource | null = null;
	private readonly windowIdPromise: Promise<string>;
	private resolvedWindowId: string | null = null;
	private disposed = false;
	private connecting = false;
	private lastEventId: string | null = null;
	private hadError = false;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectDelayMs = 500;

	public constructor(windowIdPromise: Promise<string>, masterToken: string) {
		this.masterToken = masterToken;
		this.windowIdPromise = windowIdPromise.then((id) => {
			this.resolvedWindowId = id;
			return id;
		});
		if (this.masterToken) {
			void this.connectEvents(false);
		}
	}

	public getAuthHeader(): string | null {
		return this.masterToken ? `Bearer ${this.masterToken}` : null;
	}

	public getWindowId(): Promise<string> {
		return this.windowIdPromise;
	}

	public async requestTicket(body: TicketRequestBody): Promise<TicketReply> {
		if (!this.masterToken) {
			return { ok: false, status: 401, error: AUTH_REQUIRED_MESSAGE };
		}
		try {
			const response = await fetch("/api/ticket", {
				method: "POST",
				credentials: "omit",
				headers: {
					Authorization: `Bearer ${this.masterToken}`,
					"Content-Type": "application/json",
					"X-Freehand-Window-Id": body.windowId,
				},
				body: JSON.stringify(body),
			});
			const parsed = (await response.json().catch(() => null)) as
				| { ok?: boolean; ticket?: string; expiresInMs?: number; error?: string }
				| null;
			if (response.ok && parsed?.ok && typeof parsed.ticket === "string" && parsed.ticket) {
				return {
					ok: true,
					ticket: parsed.ticket,
					expiresInMs: typeof parsed.expiresInMs === "number" ? parsed.expiresInMs : 60_000,
				};
			}
			return {
				ok: false,
				status: response.status,
				error: parsed?.error || (response.status === 401 ? AUTH_REQUIRED_MESSAGE : `Ticket request failed (${response.status}).`),
			};
		} catch (error) {
			return {
				ok: false,
				status: 0,
				error: error instanceof Error ? error.message : "Could not reach local FreeHandTS web server.",
			};
		}
	}

	public disconnectEvents(): void {
		this.disposed = true;
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.eventSource) {
			this.eventSource.close();
			this.eventSource = null;
		}
	}

	public reconnectEvents(): void {
		this.disposed = false;
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		void this.connectEvents(true);
	}

	private dispatch(channel: string, decoded: unknown): void {
		const set = this.listeners.get(channel);
		if (!set || set.size === 0) return;
		const fakeEvent = {} as IpcRendererEvent;
		for (const listener of [...set]) {
			listener(fakeEvent, decoded);
		}
	}

	private scheduleReconnect(): void {
		if (this.disposed || this.reconnectTimer !== null) return;
		const delay = this.reconnectDelayMs;
		this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 5_000);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			void this.connectEvents(true);
		}, delay);
	}

	private async resyncFromView(resetRevision: boolean): Promise<void> {
		if (this.disposed) return;
		const reply = await this.invoke(channels.view);
		if (this.disposed || !reply.ok) return;
		this.dispatch(channels.sseResync, { view: reply.data, resetRevision });
	}

	private async connectEvents(isReconnect: boolean): Promise<void> {
		if (!this.masterToken || this.eventSource || this.disposed || this.connecting) return;
		this.connecting = true;
		let windowId: string;
		let ticketReply: TicketReply;
		try {
			windowId = await this.windowIdPromise;
			if (this.eventSource || this.disposed) return;
			ticketReply = await this.requestTicket({ scope: "events", windowId });
		} finally {
			this.connecting = false;
		}
		if (this.eventSource || this.disposed) return;
		if (!ticketReply.ok) {
			this.hadError = true;
			if (ticketReply.status !== 401) {
				this.scheduleReconnect();
			}
			return;
		}
		const params = new URLSearchParams({ windowId, ticket: ticketReply.ticket });
		if (isReconnect) {
			if (this.lastEventId) params.set("lastEventId", this.lastEventId);
			else params.set("resync", "1");
		}
		const es = new EventSource(`/api/events?${params.toString()}`);
		es.addEventListener("connected", (event) => {
			const id = (event as MessageEvent).lastEventId;
			if (id) this.lastEventId = id;
		});
		es.onopen = () => {
			if (this.eventSource !== es) return;
			this.reconnectDelayMs = 500;
			const recovering = this.hadError;
			this.hadError = false;
			if (recovering && this.lastEventId === null) {
				void this.resyncFromView(true);
			}
		};
		es.onmessage = (event) => {
			if (event.lastEventId) this.lastEventId = event.lastEventId;
			try {
				const parsed = JSON.parse(event.data) as { channel?: string; payload?: unknown };
				if (!parsed || typeof parsed.channel !== "string") return;
				this.dispatch(parsed.channel, decodeRpcValue(parsed.payload));
			} catch {
				/* ignore malformed event frames */
			}
		};
		es.onerror = () => {
			if (this.disposed || this.eventSource !== es) return;
			this.hadError = true;
			// Always close and mint a fresh single-use SSE ticket on reconnect instead of reusing a consumed ticket.
			es.close();
			this.eventSource = null;
			this.scheduleReconnect();
		};
		this.eventSource = es;
	}

	public async invoke(channel: string, value?: unknown): Promise<Reply<unknown>> {
		if (!this.masterToken) {
			return { ok: false, error: AUTH_REQUIRED_MESSAGE };
		}
		try {
			const windowId = this.resolvedWindowId ?? (await this.windowIdPromise);
			const response = await fetch(`/api/rpc/${encodeURIComponent(channel)}`, {
				method: "POST",
				credentials: "omit",
				headers: {
					Authorization: `Bearer ${this.masterToken}`,
					"Content-Type": "application/json",
					"X-Freehand-Window-Id": windowId,
				},
				body: JSON.stringify(value === undefined ? {} : { value: encodeRpcValue(value) }),
			});
			const copiedHeader = response.headers.get("X-Freehand-Copied");
			if (copiedHeader) {
				try {
					await navigator.clipboard?.writeText(decodeURIComponent(copiedHeader));
				} catch {
					/* clipboard permission denied or unavailable */
				}
			}
			if (response.status === 401) {
				return { ok: false, error: AUTH_REQUIRED_MESSAGE };
			}
			const raw = (await response.json()) as Reply<unknown>;
			if (raw && typeof raw === "object" && "ok" in raw) {
				if (raw.ok) {
					return { ok: true, data: decodeRpcValue(raw.data) };
				}
				return raw;
			}
			return { ok: false, error: `Unexpected server response (${response.status}).` };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : "Could not reach local FreeHandTS web server." };
		}
	}

	public on(channel: string, listener: Listener): this {
		let set = this.listeners.get(channel);
		if (!set) {
			set = new Set();
			this.listeners.set(channel, set);
		}
		set.add(listener);
		return this;
	}

	public off(channel: string, listener: Listener): this {
		this.listeners.get(channel)?.delete(listener);
		return this;
	}
}

async function pickBrowserFiles(
	sessionId: string,
	addImage: DesktopBridge["addImage"],
	imageMaxBytes?: number,
): Promise<Reply<readonly PickedComposerFile[] | null>> {
	const files = await new Promise<FileList | null>((resolveFiles) => {
		const input = document.createElement("input");
		input.type = "file";
		input.multiple = true;
		input.style.display = "none";
		let settled = false;
		const finish = (list: FileList | null) => {
			if (settled) return;
			settled = true;
			input.remove();
			resolveFiles(list);
		};
		input.addEventListener("change", () => finish(input.files), { once: true });
		input.addEventListener("cancel", () => finish(null), { once: true });
		document.body.append(input);
		input.click();
	});
	if (!files || files.length === 0) return { ok: true, data: null };
	const budget =
		typeof imageMaxBytes === "number" && Number.isFinite(imageMaxBytes) && imageMaxBytes >= 1
			? Math.floor(imageMaxBytes)
			: IMAGE_FILE_MAX_BYTES;
	const items: PickedComposerFile[] = [];
	for (const file of Array.from(files)) {
		const kind = classifyAttachment({ name: file.name, type: file.type });
		if (kind === "image") {
			if (file.size > IMAGE_INPUT_MAX_BYTES) {
				items.push({ kind: "error", name: file.name, error: `Too large · limit ${fileSizeLabel(IMAGE_INPUT_MAX_BYTES)}` });
				continue;
			}
			let rawBytes: Uint8Array;
			let bytes: Uint8Array;
			try {
				rawBytes = new Uint8Array(await file.arrayBuffer());
				bytes = await optimizeImageInBrowser(file, rawBytes, budget);
			} catch (error) {
				items.push({ kind: "error", name: file.name, error: error instanceof Error ? error.message : "Could not read this image." });
				continue;
			}
			const uploadedHash = await sha256HexBrowser(bytes);
			const stored = await addImage({ sessionId, name: file.name, bytes });
			if (!stored.ok) {
				items.push({ kind: "error", name: file.name, error: stored.error });
				continue;
			}
			let preview = "";
			if (uploadedHash === stored.data.hash) {
				const previewBlob = bytes === rawBytes ? file : new Blob([new Uint8Array(bytes)], { type: "image/jpeg" });
				preview = await new Promise<string>((resolveUrl) => {
					const reader = new FileReader();
					reader.onload = () => resolveUrl(typeof reader.result === "string" ? reader.result : "");
					reader.onerror = () => resolveUrl("");
					reader.readAsDataURL(previewBlob);
				});
			}
			items.push({ kind: "image", name: file.name, size: bytes.byteLength, path: file.name, image: stored.data, preview });
			continue;
		}
		if (kind === "text") {
			if (file.size > TEXT_FILE_MAX_BYTES) {
				items.push({ kind: "error", name: file.name, error: "Text file is too large." });
				continue;
			}
			const buf = new Uint8Array(await file.arrayBuffer());
			if (buf.includes(0)) {
				items.push({ kind: "error", name: file.name, error: "Not a text file." });
				continue;
			}
			const text = new TextDecoder("utf-8").decode(buf);
			items.push({ kind: "text", name: file.name, size: file.size, path: file.name, text });
			continue;
		}
		items.push({
			kind: "error",
			name: file.name,
			error: "In browser mode, attach images or text files, or reference workspace files with @.",
		});
	}
	return { ok: true, data: items };
}

function sanitizeDownloadFilename(name: string, fallback: string): string {
	const cleaned = name.replace(/[/\\\r\n\0]/g, "_").trim();
	return cleaned || fallback;
}

function readDownloadFilename(response: Response, fallback: string): string {
	const headerName = response.headers.get("X-Freehand-Export-Filename");
	if (headerName) {
		try {
			return sanitizeDownloadFilename(decodeURIComponent(headerName), fallback);
		} catch {
			/* fall through */
		}
	}
	const disposition = response.headers.get("Content-Disposition") ?? "";
	const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
	if (utf8Match?.[1]) {
		try {
			return sanitizeDownloadFilename(decodeURIComponent(utf8Match[1].trim()), fallback);
		} catch {
			/* fall through */
		}
	}
	const asciiMatch = /filename="([^"]+)"/i.exec(disposition);
	if (asciiMatch?.[1]) {
		return sanitizeDownloadFilename(asciiMatch[1], fallback);
	}
	return fallback;
}

function triggerBrowserBlobDownload(blob: Blob, filename: string): void {
	const blobUrl = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = blobUrl;
	link.download = filename;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => {
		try {
			URL.revokeObjectURL(blobUrl);
		} catch {}
	}, 10_000);
}

async function downloadBrowserSessionExport(
	windowId: string,
	authHeader: string | null,
	sessionId: string,
	format: SessionExportFormat,
): Promise<Reply<SessionExportResult>> {
	if (!authHeader) return { ok: false, error: AUTH_REQUIRED_MESSAGE };
	try {
		const params = new URLSearchParams({ sessionId, format, windowId });
		const response = await fetch(`/api/session-export?${params.toString()}`, {
			method: "GET",
			credentials: "omit",
			headers: {
				Authorization: authHeader,
				"X-Freehand-Window-Id": windowId,
			},
		});
		if (!response.ok) {
			const errText = (await response.text()).trim();
			return { ok: false, error: errText || `Export failed (${response.status}).` };
		}
		const fallbackName = `session.${format}`;
		const filename = readDownloadFilename(response, fallbackName);
		const blob = await response.blob();
		const headerBytes = Number(response.headers.get("X-Freehand-Export-Bytes"));
		const bytes = Number.isFinite(headerBytes) && headerBytes >= 0 ? headerBytes : blob.size;
		const resolvedSessionId = response.headers.get("X-Freehand-Export-Session-Id") || sessionId;
		triggerBrowserBlobDownload(blob, filename);
		return {
			ok: true,
			data: {
				kind: "saved",
				path: filename,
				format,
				sessionId: resolvedSessionId,
				bytes,
			},
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : "Could not export session.",
		};
	}
}

async function downloadBrowserDraftsExport(
	windowId: string,
	authHeader: string | null,
): Promise<Reply<DraftExportResult>> {
	if (!authHeader) return { ok: false, error: AUTH_REQUIRED_MESSAGE };
	try {
		const params = new URLSearchParams({ windowId });
		const response = await fetch(`/api/drafts-export?${params.toString()}`, {
			method: "GET",
			credentials: "omit",
			headers: {
				Authorization: authHeader,
				"X-Freehand-Window-Id": windowId,
			},
		});
		if (!response.ok) {
			const errText = (await response.text()).trim();
			return { ok: false, error: errText || `Draft export failed (${response.status}).` };
		}
		const filename = readDownloadFilename(response, "freehandts-drafts.json");
		const blob = await response.blob();
		const rawDraftsCount = Number(response.headers.get("X-Freehand-Drafts-Count"));
		const rawUnreadableCount = Number(response.headers.get("X-Freehand-Unreadable-Count"));
		const draftsCount = Number.isFinite(rawDraftsCount) && rawDraftsCount >= 0 ? rawDraftsCount : 0;
		const unreadableCount = Number.isFinite(rawUnreadableCount) && rawUnreadableCount >= 0 ? rawUnreadableCount : 0;
		triggerBrowserBlobDownload(blob, filename);
		return {
			ok: true,
			data: {
				kind: "saved",
				path: filename,
				draftsCount,
				unreadableCount,
			},
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : "Could not export saved drafts.",
		};
	}
}

const BROWSER_RELEASES_BASE_PATH = "/dancvv/freehand-ts/releases";
const BROWSER_NPM_PACKAGE_URL = "https://www.npmjs.com/package/freehandts";
const BROWSER_RELEASE_TAG_RE =
	/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const BROWSER_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isAllowedBrowserReleaseUrl(raw: unknown): raw is string {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return false;
	if (BROWSER_CONTROL_CHAR_RE.test(raw) || /\s/.test(raw) || raw.includes("\\") || raw.includes("?") || raw.includes("#")) {
		return false;
	}
	if (raw === BROWSER_NPM_PACKAGE_URL) return true;
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:" || parsed.origin !== "https://github.com") return false;
	if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return false;
	const afterScheme = raw.slice("https://".length);
	const slashIdx = afterScheme.indexOf("/");
	const authority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
	if (authority.includes("@")) return false;
	const rawPath = slashIdx >= 0 ? afterScheme.slice(slashIdx) : "";
	if (rawPath.includes("..") || rawPath.includes("//") || rawPath.split("/").includes(".")) return false;
	if (rawPath !== parsed.pathname) return false;
	if (parsed.pathname === BROWSER_RELEASES_BASE_PATH) return true;
	if (parsed.pathname.startsWith(`${BROWSER_RELEASES_BASE_PATH}/tag/`)) {
		const tag = parsed.pathname.slice(`${BROWSER_RELEASES_BASE_PATH}/tag/`.length);
		return !tag.includes("/") && BROWSER_RELEASE_TAG_RE.test(tag);
	}
	if (parsed.pathname.startsWith(`${BROWSER_RELEASES_BASE_PATH}/download/`)) {
		const parts = parsed.pathname.slice(`${BROWSER_RELEASES_BASE_PATH}/download/`.length).split("/");
		if (parts.length !== 2) return false;
		const tag = parts[0]!;
		const encodedName = parts[1]!;
		if (!BROWSER_RELEASE_TAG_RE.test(tag) || encodedName.length === 0 || encodedName.includes("..")) return false;
		try {
			const decoded = decodeURIComponent(encodedName);
			return (
				decoded.length > 0 &&
				decoded !== "." &&
				decoded !== ".." &&
				!decoded.includes("..") &&
				!decoded.includes("/") &&
				!decoded.includes("\\") &&
				!BROWSER_CONTROL_CHAR_RE.test(decoded)
			);
		} catch {
			return false;
		}
	}
	return false;
}

async function navigateInTab<T>(url: string, approval: Reply<T>): Promise<Reply<T>> {
	if (!approval.ok) return approval;
	try {
		await window.saveBeforeExternalNavigation?.();
		const link = document.createElement("a");
		link.href = url;
		link.target = "_self";
		link.rel = "noreferrer";
		link.click();
		return approval;
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function installWebBridge(): void {
	if (typeof window === "undefined" || "freehand" in window) return;
	document.documentElement.dataset.freehandClient = "web";
	const masterToken = bootstrapWebAuthToken();
	let activeClaim: WebWindowIdClaim | null = null;
	let unloaded = false;
	const windowIdPromise = claimBrowserWebWindowId().then((claim) => {
		activeClaim = claim;
		if (unloaded) claim.release();
		return claim.windowId;
	});
	const httpIpc = new HttpIpcRenderer(windowIdPromise, masterToken);
	globalThis.addEventListener("pagehide", () => {
		unloaded = true;
		activeClaim?.release();
		httpIpc.disconnectEvents();
	});
	globalThis.addEventListener("pageshow", (event: PageTransitionEvent) => {
		if (!event.persisted) return;
		unloaded = false;
		void activeClaim?.reacquire();
		httpIpc.reconnectEvents();
	});
	const ipc = httpIpc as unknown as Pick<IpcRenderer, "invoke" | "on" | "off">;

	const baseWindow = createWindowBridge(ipc);
	const baseComposerFiles = createComposerFilesBridge(ipc, { getPathForFile: () => "" });
	const baseWebPreview = createWebPreviewBridge(ipc);
	const baseGit = createGitWorkbenchBridge(ipc);

	const addImage: DesktopBridge["addImage"] = (request) =>
		ipc.invoke(channels.addImage, request) as ReturnType<DesktopBridge["addImage"]>;

	const bridge: DesktopBridge = {
		...createWorkbenchBridge(ipc),
		...baseWindow,
		...baseGit,
		...createSessionLibraryBridge(ipc),
		...createHistoryActionsBridge(ipc),
		...baseComposerFiles,
		...createUserShellBridge(ipc),
		...baseWebPreview,
		...createWorkspaceDataBridge(ipc),
		sessionLibraryExport: async (sessionId, format) => {
			const activeWindowId = await httpIpc.getWindowId();
			return downloadBrowserSessionExport(activeWindowId, httpIpc.getAuthHeader(), sessionId, format);
		},
		workspaceDataExportDrafts: async () => {
			const activeWindowId = await httpIpc.getWindowId();
			return downloadBrowserDraftsExport(activeWindowId, httpIpc.getAuthHeader());
		},
		composerPickFiles: (sessionId, options) => pickBrowserFiles(sessionId, addImage, options?.imageMaxBytes),
		gitOpenExternalUrl: async (url) => {
			const res = await baseGit.gitOpenExternalUrl(url);
			return navigateInTab(url, res);
		},
		webPreviewOpenExternal: async (url) => {
			const res = await baseWebPreview.webPreviewOpenExternal(url);
			return navigateInTab(url, res);
		},
		externalOwner: (id) => ipc.invoke(channels.externalOwner, id),
		watchExternal: (target) => ipc.invoke(channels.watchExternal, target),
		onExternalUpdate: (listener) => subscribeChannel<ExternalUpdate>(ipc, channels.externalUpdate, listener),
		view: () => ipc.invoke(channels.view),
		pickProject: async () => {
			const dialogEl = document.getElementById("add-project-dialog");
			if (dialogEl instanceof HTMLDialogElement && !dialogEl.open) {
				dialogEl.showModal();
				const pathInput = document.getElementById("add-project-path");
				if (pathInput instanceof HTMLInputElement) pathInput.focus();
			}
			return { ok: true, data: null };
		},
		addProjectPath: (path) => ipc.invoke(channels.addProjectPath, path),
		cloneProject: (options) => ipc.invoke(channels.cloneProject, options),
		selectProject: (path) => ipc.invoke(channels.selectProject, path),
		removeProject: (path) => ipc.invoke(channels.removeProject, path),
		projectTrust: async () => {
			const trust = window.confirm(
				"Allow FreeHandTS to use this folder's instructions (AGENTS.md and project skills)?\n\nOK = Trust instructions\nCancel = Open without instructions",
			);
			return ipc.invoke(channels.projectTrust, { trust });
		},
		clearProject: () => ipc.invoke(channels.clearProject),
		newSession: () => ipc.invoke(channels.newSession),
		newSessionForTarget: (target) => ipc.invoke(channels.newSessionForTarget, target),
		openSession: (id) => ipc.invoke(channels.openSession, id),
		closeTab: (id) => ipc.invoke(channels.closeTab, id),
		reorderTabs: (ids) => ipc.invoke(channels.reorderTabs, ids),
		previewSession: (id) => ipc.invoke(channels.previewSession, id),
		recoverDraft: (id) => ipc.invoke(channels.recoverDraft, id),
		saveDraft: (request) => ipc.invoke(channels.saveDraft, request),
		addImage,
		sessionImage: (sessionId, ref) => ipc.invoke(channels.sessionImage, { sessionId, ref }),
		submit: (text) => ipc.invoke(channels.submit, text),
		steer: (options) => ipc.invoke(channels.steer, options),
		promoteFollowUp: (options) => ipc.invoke(channels.promoteFollowUp, options),
		updateFollowUp: (options) => ipc.invoke(channels.updateFollowUp, options),
		resumeFollowUps: (options) => ipc.invoke(channels.resumeFollowUps, options),
		restoreDraft: (options) => ipc.invoke(channels.restoreDraft, options),
		retryReply: (options) => ipc.invoke(channels.retryReply, options),
		stop: (sessionId) => ipc.invoke(channels.stop, sessionId),
		copyResume: () => ipc.invoke(channels.copyResume),
		copyCode: async (text) => {
			try {
				await navigator.clipboard?.writeText(text);
			} catch {
				/* fallback to server response */
			}
			return ipc.invoke(channels.copyCode, text);
		},
		projectPreview: (sessionId, path) => ipc.invoke(channels.projectPreview, { sessionId, path }),
		artifactImage: (sessionId, path) => ipc.invoke(channels.artifactImage, { sessionId, path }),
		renewArtifactImage: async (sessionId, url) => {
			const windowId = await httpIpc.getWindowId();
			const previous = new URL(url, location.origin);
			const path = previous.searchParams.get("path");
			if (previous.origin !== location.origin || previous.pathname !== "/api/artifact-image" || !path ||
				previous.searchParams.get("sessionId") !== sessionId || previous.searchParams.get("windowId") !== windowId) {
				throw new Error("Image does not belong to this session and window.");
			}
			const reply = await httpIpc.requestTicket({ scope: "artifact-image", sessionId, path, windowId });
			if (!reply.ok) throw new Error(reply.error);
			previous.searchParams.set("ticket", reply.ticket);
			return previous.pathname + previous.search;
		},
		artifactPreview: (sessionId, path) => ipc.invoke(channels.artifactPreview, { sessionId, path }),
		artifactAction: async (sessionId, path, action) => {
			if (action === "save-as") {
				const activeWindowId = await httpIpc.getWindowId();
				const ticketReply = await httpIpc.requestTicket({
					scope: "artifact-download",
					sessionId,
					path,
					windowId: activeWindowId,
				});
				if (!ticketReply.ok) {
					return { ok: false, error: ticketReply.error };
				}
				const params = new URLSearchParams({
					sessionId,
					path,
					windowId: activeWindowId,
					ticket: ticketReply.ticket,
				});
				const link = document.createElement("a");
				link.href = `/api/artifact-download?${params.toString()}`;
				link.download = "";
				document.body.append(link);
				link.click();
				link.remove();
				return { ok: true, data: { kind: "done", detail: "Download started" } };
			}
			return ipc.invoke(channels.artifactAction, { sessionId, path, action });
		},
		workspaceList: (target, directory) => ipc.invoke(channels.workspaceList, { target, directory }),
		workspaceSearch: (target, query) => ipc.invoke(channels.workspaceSearch, { target, query }),
		workspacePreview: (target, path) => ipc.invoke(channels.workspacePreview, { target, path }),
		workspaceInstructions: (target) => ipc.invoke(channels.workspaceInstructions, { target }),
		workspaceReadRule: (target) => ipc.invoke(channels.workspaceReadRule, { target }),
		workspaceSaveRule: (target, expected, text) => ipc.invoke(channels.workspaceSaveRule, { target, expected, text }),
		openInEditor: (request) => ipc.invoke(channels.openInEditor, request),
		planLimits: (options) => ipc.invoke(channels.planLimits, options),
		modelContext: (sessionId) => ipc.invoke(channels.modelContext, sessionId),
		toolOutput: (sessionId, file) => ipc.invoke(channels.toolOutput, { sessionId, file }),
		settings: () => ipc.invoke(channels.settings),
		saveSettings: (change) => ipc.invoke(channels.saveSettings, change),
		probeConnection: (request) => ipc.invoke(channels.probeConnection, request),
		copilotAuth: (request) => ipc.invoke(channels.copilotAuth, request),
		suggest: (request) => ipc.invoke(channels.suggest, request),
		checkUpdates: () => ipc.invoke(channels.checkUpdates) as ReturnType<DesktopBridge["checkUpdates"]>,
		openReleaseUrl: async (url) => {
			if (!isAllowedBrowserReleaseUrl(url)) {
				return { ok: false, error: "Only official FreeHandTS release URLs can be opened." };
			}
			const res = (await ipc.invoke(channels.openReleaseUrl, url)) as Reply<void>;
			return navigateInTab(url, res);
		},
		onUpdate: (listener) => subscribeChannel<DesktopUpdate>(ipc, channels.update, listener),
		onSseResync: (listener) => subscribeChannel<SseResyncEvent>(ipc, channels.sseResync, listener),
	};

	Object.defineProperty(window, "freehand", {
		value: bridge,
		configurable: false,
		enumerable: true,
		writable: false,
	});
}

installWebBridge();
