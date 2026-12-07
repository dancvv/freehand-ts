import { isJsonObject, proxyFetch } from "@freehandts/core";
import {
	compareSemver,
	DEFAULT_NPM_REGISTRY_URL,
	defaultUpdateChannel,
	DESKTOP_RELEASES_URL,
	FREEHANDTS_PACKAGE_NAME,
	installerUrl,
	isAllowedReleaseUrl,
	latestRelease,
	NPM_PACKAGE_URL,
	parseSemver,
	publishedReleases,
	unsignedInstallReason,
	type PublishedRelease,
	type UpdateChannel,
} from "@freehandts/host";
import type { AppUpdateCheckResult } from "./protocol.js";

export type { AppUpdateCheckResult };

const DEFAULT_WEB_UPDATE_TIMEOUT_MS = 10_000;

export interface UpdateDialogOptions {
	readonly type: "info";
	readonly message: string;
	readonly detail: string;
	readonly buttons: readonly [string, string];
	readonly cancelId: 1;
}

export interface DesktopUpdatesOptions {
	readonly currentVersion: string;
	readonly channel?: UpdateChannel;
	readonly platform: NodeJS.Platform;
	readonly arch: string;
	readonly showDialog: (options: UpdateDialogOptions) => Promise<{ readonly response: number }>;
	readonly openExternal: (url: string) => Promise<void>;
	readonly releases?: (channel: UpdateChannel) => Promise<readonly PublishedRelease[]>;
	readonly releasesBase?: string;
	readonly releasesApiBase?: string;
	readonly fetchImpl?: typeof proxyFetch;
	readonly timeoutMs?: number;
}

export interface DesktopUpdates {
	check(options?: { readonly interactive?: boolean }): Promise<AppUpdateCheckResult>;
	checkInteractive(): Promise<AppUpdateCheckResult>;
	checkStatus(): Promise<AppUpdateCheckResult>;
}

export interface WebUpdatesOptions {
	readonly currentVersion: string;
	readonly fetchImpl?: typeof proxyFetch;
	readonly registryUrl?: string;
	readonly timeoutMs?: number;
}

export function createDesktopUpdates(options: DesktopUpdatesOptions): DesktopUpdates {
	const { currentVersion, platform, arch, showDialog, openExternal } = options;
	const channel = options.channel ?? defaultUpdateChannel(currentVersion);
	const releasesBase = (options.releasesBase ?? DESKTOP_RELEASES_URL).replace(/\/+$/, "");
	const fetchReleases =
		options.releases ??
		((selectedChannel: UpdateChannel) =>
			publishedReleases(selectedChannel, {
				...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
				...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
				...(options.releasesApiBase !== undefined ? { apiBase: options.releasesApiBase } : {}),
			}));

	let pendingRelease: Promise<PublishedRelease | null> | null = null;
	let pendingInteractive: Promise<AppUpdateCheckResult> | null = null;
	let pendingStatus: Promise<AppUpdateCheckResult> | null = null;

	function resolveLatestRelease(): Promise<PublishedRelease | null> {
		if (!pendingRelease) {
			pendingRelease = fetchReleases(channel)
				.then((items) => latestRelease(items, currentVersion, channel))
				.finally(() => {
					pendingRelease = null;
				});
		}
		return pendingRelease;
	}

	async function runCheck(interactive: boolean): Promise<AppUpdateCheckResult> {
		const release = await resolveLatestRelease();
		if (!release) {
			return {
				status: "up-to-date",
				source: "github",
				channel,
				currentVersion,
				message: `You're up to date on the ${channel} channel.`,
			};
		}

		const version = release.tag_name.slice(1);
		const assetUrl = installerUrl(release, platform, arch, releasesBase);
		const verifiedUrl = assetUrl ?? `${releasesBase}/tag/${release.tag_name}`;
		if (!isAllowedReleaseUrl(verifiedUrl, releasesBase)) {
			throw new Error("Refused unverified release URL");
		}
		const reason = unsignedInstallReason(platform);
		const actionLabel = assetUrl ? "Open installer download" : "Open release page";

		if (!interactive) {
			return {
				status: "update-available",
				source: "github",
				channel,
				currentVersion,
				latestVersion: version,
				reason,
				actionLabel,
				url: verifiedUrl,
				commandDisplay: null,
				message: assetUrl
					? `FreeHandTS ${version} is available. ${reason}`
					: `FreeHandTS ${version} is available. ${reason} No matching installer was found for this computer.`,
			};
		}

		const answer = await showDialog({
			type: "info",
			message: `FreeHandTS ${version} is available`,
			detail: `${reason}\n${
				assetUrl
					? "Download the installer for this computer, then install it manually."
					: "No matching installer was found. Open the release page to review supported platforms."
			}`,
			buttons: [actionLabel, "Later"],
			cancelId: 1,
		});
		if (answer.response !== 0) {
			return {
				status: "postponed",
				source: "github",
				channel,
				currentVersion,
				latestVersion: version,
				url: verifiedUrl,
				message: "Update postponed.",
			};
		}
		await openExternal(verifiedUrl);
		return {
			status: "opened",
			source: "github",
			channel,
			currentVersion,
			latestVersion: version,
			url: verifiedUrl,
			message: "Opened the official download. Finish tasks and close FreeHandTS before replacing the app.",
		};
	}

	function check(checkOptions?: { readonly interactive?: boolean }): Promise<AppUpdateCheckResult> {
		const interactive = checkOptions?.interactive ?? true;
		if (interactive) {
			if (!pendingInteractive) {
				pendingInteractive = runCheck(true)
					.catch((): AppUpdateCheckResult => ({
						status: "error",
						source: "github",
						channel,
						currentVersion,
						message: "Update check failed. Check your connection and try again; no update was installed.",
					}))
					.finally(() => {
						pendingInteractive = null;
					});
			}
			return pendingInteractive;
		}
		if (!pendingStatus) {
			pendingStatus = runCheck(false)
				.catch((): AppUpdateCheckResult => ({
					status: "error",
					source: "github",
					channel,
					currentVersion,
					message: "Update check failed. Check your connection and try again; no update was installed.",
				}))
				.finally(() => {
					pendingStatus = null;
				});
		}
		return pendingStatus;
	}

	return {
		check,
		checkInteractive: () => check({ interactive: true }),
		checkStatus: () => check({ interactive: false }),
	};
}

export function createWebUpdates(options: WebUpdatesOptions): () => Promise<AppUpdateCheckResult> {
	const { currentVersion } = options;
	const channel = defaultUpdateChannel(currentVersion);
	const fetchImpl = options.fetchImpl ?? proxyFetch;
	const timeoutMs = options.timeoutMs ?? DEFAULT_WEB_UPDATE_TIMEOUT_MS;
	const registry = (options.registryUrl ?? DEFAULT_NPM_REGISTRY_URL).replace(/\/+$/, "");

	let pending: Promise<AppUpdateCheckResult> | null = null;

	async function runCheck(): Promise<AppUpdateCheckResult> {
		const current = parseSemver(currentVersion);
		if (current === null) {
			throw new Error("Invalid current version");
		}
		const response = await fetchImpl(`${registry}/${FREEHANDTS_PACKAGE_NAME}/latest`, {
			method: "GET",
			headers: {
				accept: "application/vnd.npm.install-v1+json, application/json",
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new Error(`Registry lookup failed (HTTP ${response.status})`);
		}
		const body: unknown = await response.json();
		if (!isJsonObject(body) || typeof body["version"] !== "string") {
			throw new Error("Invalid registry response");
		}
		const latest = parseSemver(body["version"]);
		if (latest === null) {
			throw new Error("Invalid registry semver");
		}
		if (compareSemver(latest, current) > 0) {
			return {
				status: "update-available",
				source: "npm",
				channel,
				currentVersion,
				latestVersion: latest.raw,
				reason: "Upgrade in your terminal, then restart fht web.",
				actionLabel: "View on npm",
				url: NPM_PACKAGE_URL,
				commandDisplay: "fht update",
				message: `FreeHandTS ${latest.raw} is available on npm. Run fht update to upgrade.`,
			};
		}
		return {
			status: "up-to-date",
			source: "npm",
			channel,
			currentVersion,
			message: `You're up to date (FreeHandTS ${currentVersion}).`,
		};
	}

	return function checkWebUpdates(): Promise<AppUpdateCheckResult> {
		if (!pending) {
			pending = runCheck()
				.catch((): AppUpdateCheckResult => ({
					status: "error",
					source: "npm",
					channel,
					currentVersion,
					message: "Update check failed. Check your connection and try again.",
				}))
				.finally(() => {
					pending = null;
				});
		}
		return pending;
	};
}
