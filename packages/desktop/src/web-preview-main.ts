import { shell, type Session, type WebContents, type WebFrameMain } from "electron";
import { isJsonObject } from "@freehandts/core";
import { webPreviewChannels as channels, type WebPreviewConfig } from "./web-preview-protocol.js";
import {
	allowPreviewSubframeNavigation,
	allowPreviewSubframeRequest,
	parseBlockedPortsEnv,
	parseLocalPreviewUrl,
} from "./web-preview-url.js";

const NETWORK_FILTER_URLS = [
	"http://*/*",
	"https://*/*",
	"ws://*/*",
	"wss://*/*",
	"ftp://*/*",
];

interface SessionGuardState {
	readonly guardedWebContentsIds: Set<number>;
	readonly blockedPortsProviders: Set<() => readonly number[]>;
	installed: boolean;
}

const guardsBySession = new WeakMap<Session, SessionGuardState>();

function stripFreehandCookies(rawCookie: string): string {
	return rawCookie
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part.length > 0 && !/^freehand_token/iu.test(part))
		.join("; ");
}

function isPreviewSubframeDetails(details: {
	readonly resourceType: string;
	readonly frame?: WebFrameMain | null;
	readonly webContents?: WebContents;
}): boolean {
	if (details.resourceType === "subFrame") return true;
	if (!details.frame) return true;
	if (details.webContents && details.frame !== details.webContents.mainFrame) return true;
	return false;
}

function mergedBlockedPorts(state: SessionGuardState): readonly number[] {
	const merged = new Set<number>();
	for (const provider of state.blockedPortsProviders) {
		for (const port of provider()) merged.add(port);
	}
	return [...merged];
}

function ensureSessionGuard(targetSession: Session, blockedPortsProvider: () => readonly number[]): SessionGuardState {
	let state = guardsBySession.get(targetSession);
	if (!state) {
		state = {
			guardedWebContentsIds: new Set<number>(),
			blockedPortsProviders: new Set<() => readonly number[]>(),
			installed: false,
		};
		guardsBySession.set(targetSession, state);
	}
	state.blockedPortsProviders.add(blockedPortsProvider);

	if (!state.installed) {
		state.installed = true;
		const guardState = state;
		targetSession.webRequest.onBeforeRequest({ urls: NETWORK_FILTER_URLS }, (details, callback) => {
			if (details.webContentsId === undefined || !guardState.guardedWebContentsIds.has(details.webContentsId)) {
				callback({});
				return;
			}
			if (!isPreviewSubframeDetails(details)) {
				callback({});
				return;
			}
			const allowed = allowPreviewSubframeRequest(details.url, {
				blockedPorts: mergedBlockedPorts(guardState),
				resourceType: details.resourceType,
			});
			callback(allowed ? {} : { cancel: true });
		});

		targetSession.webRequest.onBeforeSendHeaders({ urls: NETWORK_FILTER_URLS }, (details, callback) => {
			if (details.webContentsId === undefined || !guardState.guardedWebContentsIds.has(details.webContentsId)) {
				callback({ requestHeaders: details.requestHeaders });
				return;
			}
			if (!isPreviewSubframeDetails(details)) {
				callback({ requestHeaders: details.requestHeaders });
				return;
			}
			const headers: Record<string, string> = { ...details.requestHeaders };
			for (const key of Object.keys(headers)) {
				const lower = key.toLowerCase();
				if (lower === "cookie") {
					const cleaned = stripFreehandCookies(headers[key] ?? "");
					if (cleaned) headers[key] = cleaned;
					else delete headers[key];
				} else if (lower === "x-freehand-token") {
					delete headers[key];
				}
			}
			callback({ requestHeaders: headers });
		});
	}
	return state;
}

export interface WebPreviewController {
	blockedPorts(): readonly number[];
	attachWebContents(webContents: WebContents): void;
}

export function registerWebPreview(options: {
	readonly handle: <T>(channel: string, action: (value: unknown) => T | Promise<T>) => void;
	readonly blockedPorts?: readonly number[];
	readonly openExternal?: (url: string) => Promise<void>;
}): WebPreviewController {
	const ports = (): readonly number[] => {
		const merged = new Set<number>([
			...(options.blockedPorts ?? []),
			...parseBlockedPortsEnv(process.env),
		]);
		return [...merged];
	};

	const attachWebContents = (webContents: WebContents): void => {
		const state = ensureSessionGuard(webContents.session, ports);
		const wcId = webContents.id;
		state.guardedWebContentsIds.add(wcId);
		webContents.once("destroyed", () => {
			state.guardedWebContentsIds.delete(wcId);
		});
		webContents.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
			if (isMainFrame) {
				event.preventDefault();
				return;
			}
			if (!allowPreviewSubframeNavigation(url, ports())) {
				event.preventDefault();
			}
		});
	};

	options.handle(channels.config, (): WebPreviewConfig => ({
		blockedPorts: ports(),
	}));

	options.handle(channels.openExternal, async (value) => {
		const rawUrl = isJsonObject(value) ? value["url"] : value;
		const parsed = parseLocalPreviewUrl(rawUrl, { blockedPorts: ports(), allowIpv6Literal: true });
		if (!parsed.ok) throw new Error(parsed.error);
		const opener = options.openExternal ?? ((target: string) => shell.openExternal(target));
		await opener(parsed.url);
	});

	return { blockedPorts: ports, attachWebContents };
}
