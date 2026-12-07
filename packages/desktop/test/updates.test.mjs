import assert from "node:assert/strict";
import test from "node:test";
import {
	defaultUpdateChannel,
	DESKTOP_RELEASES_API_URL,
	DESKTOP_RELEASES_URL,
	installerNames,
	installerUrl,
	isAllowedReleaseUrl,
	latestRelease,
	NPM_PACKAGE_URL,
	publishedReleases,
	unsignedInstallReason,
} from "@freehandts/host";
import { createDesktopUpdates, createWebUpdates } from "../dist/updates.js";

const BASE = DESKTOP_RELEASES_URL;

function makeRelease(version = "0.2.0", changes = {}) {
	const names = [
		`freehandts-${version}-darwin-arm64.dmg`,
		`freehandts-${version}-darwin-x64.dmg`,
		`freehandts-${version}-linux-x64.deb`,
		`freehandts-${version}-win32-x64.zip`,
	];
	return {
		tag_name: `v${version}`,
		draft: false,
		prerelease: true,
		assets: names.map((name) => ({
			name,
			browser_download_url: `${BASE}/download/v${version}/${name}`,
		})),
		...changes,
	};
}

function desktopFixture(options = {}) {
	const calls = [];
	const answers = [];
	const updates = createDesktopUpdates({
		currentVersion: "0.1.4",
		channel: "preview",
		platform: "darwin",
		arch: "arm64",
		releases: async (channel) => {
			calls.push(["releases", channel]);
			return [makeRelease()];
		},
		showDialog: async (dialog) => {
			calls.push(["dialog", dialog]);
			return { response: answers.shift() ?? 1 };
		},
		openExternal: async (url) => {
			calls.push(["open", url]);
		},
		...options,
	});
	return {
		calls,
		answers,
		updates,
		count: (name) => calls.filter(([entry]) => entry === name).length,
	};
}

test("defaultUpdateChannel selects preview only for prerelease semver strings", () => {
	assert.equal(defaultUpdateChannel("0.1.4"), "stable");
	assert.equal(defaultUpdateChannel("1.0.0+build.1"), "stable");
	assert.equal(defaultUpdateChannel("0.2.0-beta.1"), "preview");
	assert.equal(defaultUpdateChannel("0.2.0-0"), "preview");
	assert.equal(defaultUpdateChannel("invalid"), "stable");
});

test("preview discovers numeric GitHub prereleases; stable excludes previews and drafts; never downgrades", () => {
	const versions = [
		makeRelease("0.10.0"),
		makeRelease("0.9.0"),
		makeRelease("2.0.0", { draft: true }),
		makeRelease("0.8.0", { prerelease: false }),
		makeRelease("3.0.0-beta.1", { prerelease: false }),
		makeRelease("0.3.0", { tag_name: "other-tag" }),
		makeRelease("4.0.0", { tag_name: "v4.0.0+build.1", prerelease: false }),
	];
	assert.equal(latestRelease(versions, "0.1.4", "preview")?.tag_name, "v3.0.0-beta.1");
	assert.equal(latestRelease(versions.slice(0, 4), "0.1.4", "preview")?.tag_name, "v0.10.0");
	assert.equal(latestRelease(versions, "0.1.4", "stable")?.tag_name, "v0.8.0");
	assert.equal(latestRelease([makeRelease("0.1.4"), makeRelease("0.1.0")], "0.1.4", "preview"), null);
	assert.throws(() => latestRelease([], "invalid", "stable"), /Invalid update settings/);
	assert.throws(() => latestRelease([], "0.1.4", "unknown"), /Invalid update settings/);
});

test("publishedReleases sends bounded unauthenticated requests with stable-only 404 handling", async () => {
	const previewFetch = async (url, init) => {
		assert.equal(url, `${DESKTOP_RELEASES_API_URL}?per_page=100`);
		assert.equal(init.method, "GET");
		assert.ok(init.signal instanceof AbortSignal);
		assert.equal(init.headers.accept, "application/vnd.github+json");
		assert.equal(init.headers["user-agent"], "FreeHandTS-desktop");
		assert.equal(init.headers.authorization, undefined);
		assert.equal(init.headers.Authorization, undefined);
		return {
			ok: true,
			status: 200,
			json: async () => [
				{
					...makeRelease(),
					assets: [
						...makeRelease().assets,
						{ name: 123, browser_download_url: "bad" },
						null,
						"malformed",
					],
				},
				{ tag_name: 42 },
				null,
			],
		};
	};
	const parsed = await publishedReleases("preview", { fetchImpl: previewFetch });
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0].tag_name, "v0.2.0");
	assert.equal(parsed[0].assets.length, 4);

	let canceled404 = false;
	assert.deepEqual(
		await publishedReleases("stable", {
			fetchImpl: async (url) => {
				assert.equal(url, `${DESKTOP_RELEASES_API_URL}/latest`);
				return {
					ok: false,
					status: 404,
					body: { cancel: async () => { canceled404 = true; } },
				};
			},
		}),
		[],
	);
	assert.equal(canceled404, true);

	for (const status of [403, 404, 429, 500]) {
		let canceled = false;
		await assert.rejects(
			publishedReleases("preview", {
				fetchImpl: async () => ({
					ok: false,
					status,
					body: { cancel: async () => { canceled = true; } },
				}),
			}),
			new RegExp(`Release discovery failed \\(HTTP ${status}\\)`),
		);
		assert.equal(canceled, true);
	}

	await assert.rejects(publishedReleases("unknown"), /Invalid update channel/);
	await assert.rejects(
		publishedReleases("preview", { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) }),
		/Invalid release response/,
	);
	await assert.rejects(
		publishedReleases("stable", { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tag_name: "v0.2.0" }) }) }),
		/Invalid release response/,
	);
	await assert.rejects(
		publishedReleases("stable", {
			fetchImpl: async () => {
				throw new Error("offline");
			},
		}),
		/offline/,
	);
});

test("installerNames and installerUrl enforce exact architecture and URL pinning", () => {
	assert.deepEqual(installerNames("0.2.0", "darwin", "arm64"), ["freehandts-0.2.0-darwin-arm64.dmg"]);
	assert.deepEqual(installerNames("0.2.0", "darwin", "x64"), ["freehandts-0.2.0-darwin-x64.dmg"]);
	assert.deepEqual(installerNames("0.2.0", "linux", "x64"), ["freehandts-0.2.0-linux-x64.deb"]);
	assert.deepEqual(installerNames("0.2.0", "win32", "x64"), ["freehandts-0.2.0-win32-x64.zip"]);
	assert.deepEqual(installerNames("0.2.0", "linux", "arm64"), []);

	const rel = makeRelease("0.2.0");
	assert.equal(installerUrl(rel, "darwin", "arm64"), `${BASE}/download/v0.2.0/freehandts-0.2.0-darwin-arm64.dmg`);
	assert.equal(installerUrl(rel, "darwin", "x64"), `${BASE}/download/v0.2.0/freehandts-0.2.0-darwin-x64.dmg`);
	assert.equal(installerUrl(rel, "linux", "x64"), `${BASE}/download/v0.2.0/freehandts-0.2.0-linux-x64.deb`);
	assert.equal(installerUrl(rel, "win32", "x64"), `${BASE}/download/v0.2.0/freehandts-0.2.0-win32-x64.zip`);
	assert.equal(installerUrl(rel, "linux", "arm64"), null);
	assert.equal(installerUrl(rel, "win32", "arm64"), null);

	const malicious = {
		...makeRelease("0.2.0"),
		assets: makeRelease("0.2.0").assets.map((asset) => ({
			...asset,
			browser_download_url: "https://example.invalid/installer.dmg",
		})),
	};
	assert.equal(installerUrl(malicious, "darwin", "arm64"), null);

	const intelOnly = {
		...makeRelease("0.2.0"),
		assets: [
			{
				name: "freehandts-0.2.0-darwin-x64.dmg",
				browser_download_url: `${BASE}/download/v0.2.0/freehandts-0.2.0-darwin-x64.dmg`,
			},
		],
	};
	assert.equal(installerUrl(intelOnly, "darwin", "arm64"), null);
});

test("isAllowedReleaseUrl strictly validates scheme, origin, credentials, query, hash, and path segments", () => {
	assert.equal(isAllowedReleaseUrl(BASE), true);
	assert.equal(isAllowedReleaseUrl(`${BASE}/tag/v0.2.0`), true);
	assert.equal(isAllowedReleaseUrl(`${BASE}/tag/v1.2.3-rc.1`), true);
	assert.equal(isAllowedReleaseUrl(`${BASE}/download/v0.2.0/freehandts-0.2.0-darwin-arm64.dmg`), true);
	assert.equal(
		isAllowedReleaseUrl("http://127.0.0.1:4321/releases/tag/v0.2.0", "http://127.0.0.1:4321/releases"),
		true,
	);
	assert.equal(
		isAllowedReleaseUrl(
			"http://localhost:4321/releases/download/v0.2.0/freehandts-0.2.0-linux-x64.deb",
			"http://localhost:4321/releases",
		),
		true,
	);

	for (const bad of [
		"",
		`${BASE}/`,
		`${BASE}/latest`,
		`${BASE}/tag/0.2.0`,
		`${BASE}/tag/v01.2.0`,
		`${BASE}/tag/v0.2.0+meta`,
		`${BASE}/tag/v0.2.0/extra`,
		`${BASE}/download/v0.2.0/`,
		`${BASE}/download/v0.2.0/a/b.dmg`,
		`${BASE}/download/v0.2.0/a%2Fb.dmg`,
		`${BASE}/download/v0.2.0/a%5Cb.dmg`,
		`${BASE}/download/v0.2.0/..`,
		`${BASE}/download/v0.2.0/.`,
		`${BASE}/download/v0.2.0/foo..bar.dmg`,
		`${BASE}/download/v0.2.0/foo%00bar.dmg`,
		`${BASE}/download/v0.2.0/%E0%A4%A`,
		`${BASE}/./tag/v0.2.0`,
		`${BASE}/tag/v0.2.0/../v0.2.0`,
		`${BASE}//tag/v0.2.0`,
		`${BASE}/tag/v0.2.0?download=1`,
		`${BASE}/tag/v0.2.0?`,
		`${BASE}/tag/v0.2.0#assets`,
		`${BASE}/tag/v0.2.0#`,
		`${BASE}/tag/v0.2.0\n`,
		"https://user:pass@github.com/dancvv/freehand-ts/releases",
		"https://:@github.com/dancvv/freehand-ts/releases",
		"http://github.com/dancvv/freehand-ts/releases",
		"https://evil.example/dancvv/freehand-ts/releases",
		"https://github.com/other/freehand-ts/releases",
	]) {
		assert.equal(isAllowedReleaseUrl(bad), false, `expected rejected URL: ${JSON.stringify(bad)}`);
	}
	assert.equal(isAllowedReleaseUrl("http://example.com/releases", "http://example.com/releases"), false);
});

test("createDesktopUpdates handles macOS, Linux, and Windows manual downloads, postpone, and missing asset fallback", async () => {
	assert.match(unsignedInstallReason("darwin"), /Developer ID/);
	assert.equal(unsignedInstallReason("linux"), "This package cannot install updates in place.");

	for (const [platform, arch, expectedFile, reasonPattern] of [
		["darwin", "arm64", "freehandts-0.2.0-darwin-arm64.dmg", /Developer ID/],
		["darwin", "x64", "freehandts-0.2.0-darwin-x64.dmg", /Developer ID/],
		["linux", "x64", "freehandts-0.2.0-linux-x64.deb", /This package cannot install updates in place/],
		["win32", "x64", "freehandts-0.2.0-win32-x64.zip", /This package cannot install updates in place/],
	]) {
		const f = desktopFixture({ platform, arch });
		f.answers.push(0);
		const result = await f.updates.checkInteractive();
		assert.equal(result.status, "opened");
		assert.equal(result.source, "github");
		assert.equal(result.latestVersion, "0.2.0");
		assert.equal(result.url, `${BASE}/download/v0.2.0/${expectedFile}`);
		assert.match(result.message, /Opened the official download/);
		assert.equal(f.calls.find(([name]) => name === "open")[1], result.url);
		const dialogArg = f.calls.find(([name]) => name === "dialog")[1];
		assert.equal(dialogArg.type, "info");
		assert.equal(dialogArg.message, "FreeHandTS 0.2.0 is available");
		assert.match(dialogArg.detail, reasonPattern);
		assert.deepEqual(dialogArg.buttons, ["Open installer download", "Later"]);
		assert.equal(dialogArg.cancelId, 1);
	}

	// Postpone does not open URL and can be retried.
	{
		const f = desktopFixture();
		f.answers.push(1, 0);
		const postponed = await f.updates.checkInteractive();
		assert.equal(postponed.status, "postponed");
		assert.equal(postponed.message, "Update postponed.");
		assert.equal(f.count("open"), 0);
		const opened = await f.updates.checkInteractive();
		assert.equal(opened.status, "opened");
		assert.equal(f.count("open"), 1);
	}

	// Missing/unsupported architecture opens the official tag page instead of another arch.
	for (const opts of [
		{ platform: "linux", arch: "arm64" },
		{
			platform: "darwin",
			arch: "arm64",
			releases: async () => [
				{
					...makeRelease("0.2.0"),
					assets: [
						{
							name: "freehandts-0.2.0-darwin-x64.dmg",
							browser_download_url: `${BASE}/download/v0.2.0/freehandts-0.2.0-darwin-x64.dmg`,
						},
					],
				},
			],
		},
	]) {
		const f = desktopFixture(opts);
		f.answers.push(0);
		const result = await f.updates.checkInteractive();
		assert.equal(result.status, "opened");
		assert.equal(result.url, `${BASE}/tag/v0.2.0`);
		assert.equal(f.calls.find(([name]) => name === "open")[1], `${BASE}/tag/v0.2.0`);
		const dialogArg = f.calls.find(([name]) => name === "dialog")[1];
		assert.deepEqual(dialogArg.buttons, ["Open release page", "Later"]);
	}
});

test("createDesktopUpdates returns non-interactive status without modals, deduplicates concurrent checks, and stays error-safe", async () => {
	// Non-interactive About dialog check does not call showDialog or openExternal.
	{
		const f = desktopFixture({ channel: "stable", releases: async () => [makeRelease("0.2.0", { prerelease: false })] });
		const res = await f.updates.checkStatus();
		assert.equal(res.status, "update-available");
		assert.equal(res.source, "github");
		assert.equal(res.channel, "stable");
		assert.equal(res.latestVersion, "0.2.0");
		assert.equal(res.actionLabel, "Open installer download");
		assert.equal(res.url, `${BASE}/download/v0.2.0/freehandts-0.2.0-darwin-arm64.dmg`);
		assert.equal(res.commandDisplay, null);
		assert.match(res.reason, /Developer ID/);
		assert.equal(f.count("dialog"), 0);
		assert.equal(f.count("open"), 0);
	}

	// Concurrent checks share one in-flight promise and never duplicate dialogs.
	{
		let resolveReleases;
		const f = desktopFixture({
			releases: () => new Promise((resolve) => { resolveReleases = resolve; }),
		});
		const a = f.updates.check({ interactive: true });
		const b = f.updates.check({ interactive: true });
		assert.equal(a, b);
		resolveReleases([makeRelease("0.2.0")]);
		const [resA, resB] = await Promise.all([a, b]);
		assert.equal(resA, resB);
		assert.equal(f.count("dialog"), 1);
	}

	// Offline failure never throws and returns error; next check recovers to up-to-date.
	{
		let offline = true;
		const f = desktopFixture({
			channel: "stable",
			releases: async () => {
				if (offline) throw new Error("network");
				return [];
			},
		});
		const errRes = await f.updates.checkInteractive();
		assert.equal(errRes.status, "error");
		assert.match(errRes.message, /Update check failed/);
		offline = false;
		const okRes = await f.updates.checkInteractive();
		assert.equal(okRes.status, "up-to-date");
		assert.equal(okRes.message, "You're up to date on the stable channel.");
	}
});

test("createWebUpdates checks npm latest, deduplicates concurrent calls, and handles errors safely", async () => {
	let resolveFetch;
	let calls = 0;
	const check = createWebUpdates({
		currentVersion: "0.1.4",
		registryUrl: "https://registry.example/",
		fetchImpl: (url, init) => {
			calls += 1;
			assert.equal(url, "https://registry.example/freehandts/latest");
			assert.equal(init.method, "GET");
			assert.ok(init.signal instanceof AbortSignal);
			return new Promise((resolve) => { resolveFetch = resolve; });
		},
	});
	const p1 = check();
	const p2 = check();
	assert.equal(p1, p2);
	resolveFetch({ ok: true, status: 200, json: async () => ({ version: "0.2.1" }) });
	const available = await p1;
	assert.equal(calls, 1);
	assert.deepEqual(available, {
		status: "update-available",
		source: "npm",
		channel: "stable",
		currentVersion: "0.1.4",
		latestVersion: "0.2.1",
		reason: "Upgrade in your terminal, then restart fht web.",
		actionLabel: "View on npm",
		url: NPM_PACKAGE_URL,
		commandDisplay: "fht update",
		message: "FreeHandTS 0.2.1 is available on npm. Run fht update to upgrade.",
	});

	for (const remote of ["0.1.4", "0.1.0"]) {
		const upToDate = await createWebUpdates({
			currentVersion: "0.1.4",
			fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ version: remote }) }),
		})();
		assert.equal(upToDate.status, "up-to-date");
		assert.equal(upToDate.source, "npm");
	}

	for (const badFetch of [
		async () => ({ ok: false, status: 503, body: { cancel: async () => {} } }),
		async () => ({ ok: true, status: 200, json: async () => ({ version: "not-semver" }) }),
		async () => { throw new Error("offline"); },
	]) {
		const errRes = await createWebUpdates({ currentVersion: "0.2.0-beta.1", fetchImpl: badFetch })();
		assert.equal(errRes.status, "error");
		assert.equal(errRes.source, "npm");
		assert.equal(errRes.channel, "preview");
	}
});
