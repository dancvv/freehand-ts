import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { runCli } from "@freehandts/cli";
import {
	buildUpgradeCommand,
	classifyVersionStatus,
	compareSemver,
	DEFAULT_REGISTRY_URL,
	DESKTOP_RELEASES_URL,
	detectInstallation,
	fetchRegistryVersion,
	normalizeRegistryUrl,
	parseSemver,
	parseUpdateArgs,
	parseUpdateTarget,
	resolveRegistryUrl,
	runUpdateCommand,
	UpdateArgError,
	type CommandRunner,
	type Installation,
	type UpdateFs,
	type UpdateReport,
	type UpgradeCommand,
} from "../../packages/cli/dist/update.js";

function captureStream(): { readonly stream: Writable; text(): string } {
	const chunks: string[] = [];
	const stream = new Writable({
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
			callback();
		},
	});
	return {
		stream,
		text: () => chunks.join(""),
	};
}

function makeMemoryFs(
	files: Readonly<Record<string, string>>,
	symlinks: Readonly<Record<string, string>> = {},
	options: { readonly caseInsensitive?: boolean; readonly throwOnRealpath?: readonly string[] } = {},
): UpdateFs {
	const key = (filePath: string) => (options.caseInsensitive ? filePath.toLowerCase() : filePath);
	const fileMap = new Map<string, string>();
	for (const [p, content] of Object.entries(files)) {
		fileMap.set(key(p), content);
	}
	const linkMap = new Map<string, string>();
	for (const [p, target] of Object.entries(symlinks)) {
		linkMap.set(key(p), target);
	}
	const brokenLinks = new Set((options.throwOnRealpath ?? []).map(key));

	return {
		existsSync: (filePath) => fileMap.has(key(filePath)),
		readFileSync: (filePath) => {
			const content = fileMap.get(key(filePath));
			if (content === undefined) {
				throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
			}
			return content;
		},
		realpathSync: (filePath) => {
			const k = key(filePath);
			if (brokenLinks.has(k)) {
				throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" });
			}
			return linkMap.get(k) ?? filePath;
		},
	};
}

const PKG_WITH_PTY = JSON.stringify({
	name: "freehandts",
	version: "0.1.4",
	optionalDependencies: { "@lydell/node-pty": "1.2.3" },
});

const PKG_WITHOUT_OPT = JSON.stringify({
	name: "freehandts",
	version: "0.1.4",
});

async function startServer(
	t: TestContext,
	handler: http.RequestListener,
): Promise<{ readonly server: Server; readonly url: string }> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	t.after(async () => {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	});
	const addr = server.address() as AddressInfo;
	return { server, url: `http://127.0.0.1:${addr.port}` };
}

function makeTempDir(t: TestContext, prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("parseSemver and compareSemver follow strict SemVer 2.0.0", () => {
	assert.deepEqual(parseSemver("0.1.4"), { major: 0, minor: 1, patch: 4, prerelease: [], raw: "0.1.4" });
	assert.deepEqual(parseSemver("1.2.3-alpha.1+build.001"), {
		major: 1,
		minor: 2,
		patch: 3,
		prerelease: ["alpha", 1],
		raw: "1.2.3-alpha.1+build.001",
	});
	assert.deepEqual(parseSemver("1.0.0-0.3.7"), { major: 1, minor: 0, patch: 0, prerelease: [0, 3, 7], raw: "1.0.0-0.3.7" });
	assert.deepEqual(parseSemver("1.0.0-01a.--"), { major: 1, minor: 0, patch: 0, prerelease: ["01a", "--"], raw: "1.0.0-01a.--" });

	for (const bad of [
		"",
		" 1.2.3",
		"1.2.3 ",
		"v1.2.3",
		"01.2.3",
		"1.02.3",
		"1.2.03",
		"1.2",
		"1.2.3.4",
		"1.2.3-",
		"1.2.3+",
		"1.2.3+a+b",
		"1.2.3-01",
		"1.2.3-00",
		"1.2.3-alpha.01",
		"1.2.3-alpha..1",
		"1.2.3-.alpha",
		"1.2.3+a..b",
		"1.2.3-alpha_1",
		"1.2.3\n",
		"999999999999999999999.0.0",
		`1.0.0-${"a".repeat(260)}`,
	]) {
		assert.equal(parseSemver(bad), null, `expected null for ${JSON.stringify(bad)}`);
	}

	const ordered = [
		"1.0.0-1",
		"1.0.0-B",
		"1.0.0-a",
		"1.0.0-alpha",
		"1.0.0-alpha.1",
		"1.0.0-alpha.beta",
		"1.0.0-beta",
		"1.0.0-beta.2",
		"1.0.0-beta.11",
		"1.0.0-rc.1",
		"1.0.0",
		"1.0.1",
		"1.1.0",
		"2.0.0",
	].map((raw) => {
		const parsed = parseSemver(raw);
		assert.ok(parsed, `expected valid semver: ${raw}`);
		return parsed;
	});

	for (let i = 0; i < ordered.length; i += 1) {
		assert.equal(compareSemver(ordered[i]!, ordered[i]!), 0);
		for (let j = i + 1; j < ordered.length; j += 1) {
			assert.equal(compareSemver(ordered[i]!, ordered[j]!), -1, `${ordered[i]!.raw} < ${ordered[j]!.raw}`);
			assert.equal(compareSemver(ordered[j]!, ordered[i]!), 1, `${ordered[j]!.raw} > ${ordered[i]!.raw}`);
		}
	}

	assert.equal(compareSemver(parseSemver("1.0.0+001")!, parseSemver("1.0.0+exp.sha.5114f85")!), 0);
});

test("parseUpdateTarget validates dist-tags and strict semver versions", () => {
	assert.deepEqual(parseUpdateTarget("latest"), { kind: "tag", tag: "latest" });
	assert.deepEqual(parseUpdateTarget("  next  "), { kind: "tag", tag: "next" });
	assert.deepEqual(parseUpdateTarget("release-2026_1.0"), { kind: "tag", tag: "release-2026_1.0" });
	assert.deepEqual(parseUpdateTarget("a".repeat(64)), { kind: "tag", tag: "a".repeat(64) });
	assert.deepEqual(parseUpdateTarget("0.2.0"), { kind: "version", version: "0.2.0" });
	assert.deepEqual(parseUpdateTarget("v0.2.0"), { kind: "version", version: "0.2.0" });
	assert.deepEqual(parseUpdateTarget("v1.0.0-rc.1"), { kind: "version", version: "1.0.0-rc.1" });

	for (const bad of [
		"",
		"   ",
		"-latest",
		"--force",
		"0.2.0 extra",
		"a\tb",
		"a\nb",
		"foo\u0000bar",
		"scope/pkg",
		"a\\b",
		"file:foo",
		"freehandts@0.2.0",
		"latest?x=1",
		"latest#frag",
		"beta..1",
		"..",
		"01.2.3",
		"v01.2.3",
		"1.2",
		"v1.2",
		"1",
		"v2",
		"1.2.3-01",
		"1.2.3+build.1",
		"v1.2.3+meta",
		"_tag",
		".tag",
		"a".repeat(65),
	]) {
		assert.throws(() => parseUpdateTarget(bad), UpdateArgError, `expected UpdateArgError for ${JSON.stringify(bad)}`);
	}
});

test("normalizeRegistryUrl and resolveRegistryUrl enforce safety and precedence", () => {
	assert.equal(normalizeRegistryUrl("https://registry.npmjs.org/"), "https://registry.npmjs.org");
	assert.equal(normalizeRegistryUrl("  https://registry.npmjs.org///  "), "https://registry.npmjs.org");
	assert.equal(normalizeRegistryUrl("http://127.0.0.1:4873/"), "http://127.0.0.1:4873");
	assert.equal(
		normalizeRegistryUrl("https://npm.corp.example/repository/npm-public/"),
		"https://npm.corp.example/repository/npm-public",
	);

	for (const bad of [
		"",
		"   ",
		"not-a-url",
		"ftp://registry.example.com",
		"file:///tmp/registry",
		"https://user:pass@registry.example.com",
		"https://user@registry.example.com",
		"https://:pass@registry.example.com",
		"https://:@registry.example.com",
		"https://registry.example.com\r\nX-Injected: 1",
		"https://registry.example.com\n",
		"https://registry.example.com\0",
		"https://registry.example.com?token=abc",
		"https://registry.example.com#section",
	]) {
		assert.throws(() => normalizeRegistryUrl(bad), UpdateArgError, `expected UpdateArgError for ${JSON.stringify(bad)}`);
	}

	assert.equal(resolveRegistryUrl(null, {}), DEFAULT_REGISTRY_URL);
	assert.equal(resolveRegistryUrl(null, { FREEHANDTS_NPM_REGISTRY: "   ", npm_config_registry: "  " }), DEFAULT_REGISTRY_URL);
	assert.equal(
		resolveRegistryUrl(null, { npm_config_registry: "https://npm.example.com/" }),
		"https://npm.example.com",
	);
	assert.equal(
		resolveRegistryUrl(null, {
			FREEHANDTS_NPM_REGISTRY: "https://fh.example.com/",
			npm_config_registry: "https://npm.example.com/",
		}),
		"https://fh.example.com",
	);
	assert.equal(
		resolveRegistryUrl("https://explicit.example.com/", {
			FREEHANDTS_NPM_REGISTRY: "https://fh.example.com/",
			npm_config_registry: "https://npm.example.com/",
		}),
		"https://explicit.example.com",
	);
	assert.throws(() => resolveRegistryUrl("", { FREEHANDTS_NPM_REGISTRY: "https://fh.example.com" }), UpdateArgError);
	assert.throws(() => resolveRegistryUrl(null, { FREEHANDTS_NPM_REGISTRY: "ftp://bad" }), UpdateArgError);
});

test("parseUpdateArgs parses flags, --registry forms, target, and rejects invalid input", () => {
	assert.deepEqual(parseUpdateArgs([]), {
		help: false,
		check: false,
		dryRun: false,
		json: false,
		force: false,
		registry: null,
		target: { kind: "tag", tag: "latest" },
	});
	assert.deepEqual(
		parseUpdateArgs(["--check", "--dry-run", "--json", "--force", "--registry", "https://reg.example/", "v0.3.0"]),
		{
			help: false,
			check: true,
			dryRun: true,
			json: true,
			force: true,
			registry: "https://reg.example",
			target: { kind: "version", version: "0.3.0" },
		},
	);
	assert.deepEqual(parseUpdateArgs(["--registry=http://127.0.0.1:4873/", "next"]), {
		help: false,
		check: false,
		dryRun: false,
		json: false,
		force: false,
		registry: "http://127.0.0.1:4873",
		target: { kind: "tag", tag: "next" },
	});
	assert.equal(parseUpdateArgs(["-h"]).help, true);
	assert.equal(parseUpdateArgs(["--help"]).help, true);
	assert.deepEqual(parseUpdateArgs(["--", "0.2.1"]).target, { kind: "version", version: "0.2.1" });

	for (const bad of [
		["--registry"],
		["--registry", "--check"],
		["--registry="],
		["--registry=ftp://bad"],
		["--unknown"],
		["0.2.0", "0.3.0"],
		["--", "-bad"],
		["01.2.3"],
	]) {
		assert.throws(() => parseUpdateArgs(bad), UpdateArgError, `expected UpdateArgError for ${JSON.stringify(bad)}`);
	}
});

test("classifyVersionStatus distinguishes up-to-date, update-available, ahead, downgrade, and unknown", () => {
	const latest = { kind: "tag", tag: "latest" } as const;
	const exactOld = { kind: "version", version: "0.1.2" } as const;
	assert.equal(classifyVersionStatus("0.1.4", "0.1.4", latest), "up-to-date");
	assert.equal(classifyVersionStatus("0.1.4+a", "0.1.4+b", latest), "up-to-date");
	assert.equal(classifyVersionStatus("0.1.4", "0.1.5", latest), "update-available");
	assert.equal(classifyVersionStatus("0.1.4-beta.1", "0.1.4", latest), "update-available");
	assert.equal(classifyVersionStatus("0.2.0", "0.1.4", latest), "ahead");
	assert.equal(classifyVersionStatus("0.1.4", "0.1.4-beta.1", { kind: "tag", tag: "beta" }), "ahead");
	assert.equal(classifyVersionStatus("0.1.4", "0.1.2", exactOld), "downgrade");
	assert.equal(classifyVersionStatus("0.1.4", "0.1.4-beta.1", { kind: "version", version: "0.1.4-beta.1" }), "downgrade");
	assert.equal(classifyVersionStatus("dev", "0.1.4", latest), "unknown");
	assert.equal(classifyVersionStatus("0.1.4", "not-semver", latest), "unknown");
});

test("detectInstallation classifies desktop, source, and ephemeral channels accurately", () => {
	assert.deepEqual(
		detectInstallation({
			entryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({}),
		}),
		{ kind: "desktop", appPath: "/Applications/FreeHandTS.app", target: "darwin-arm64" },
	);

	assert.deepEqual(
		detectInstallation({
			entryPath: "/opt/freehandts/resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "linux",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({ "/opt/freehandts/freehandts-desktop": "" }),
		}),
		{ kind: "desktop", appPath: "/opt/freehandts", target: "linux-x64" },
	);

	assert.deepEqual(
		detectInstallation({
			entryPath: "C:\\Program Files\\FreeHandTS\\resources\\app\\node_modules\\@freehandts\\cli\\dist\\bin.js",
			platform: "win32",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({ "C:\\Program Files\\FreeHandTS\\FreeHandTS.exe": "" }, {}, { caseInsensitive: true }),
		}),
		{ kind: "desktop", appPath: "C:\\Program Files\\FreeHandTS", target: "win32-x64" },
	);

	assert.deepEqual(
		detectInstallation({
			entryPath: "/srv/custom/resources/app/dist/bin.js",
			platform: "linux",
			arch: "arm64",
			env: { ELECTRON_RUN_AS_NODE: "1" },
			fs: makeMemoryFs({}),
		}),
		{ kind: "desktop", appPath: "/srv/custom", target: "other" },
	);

	assert.equal(
		detectInstallation({
			entryPath: "/tmp/random/resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "linux",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({}),
		}).kind,
		"unknown",
	);

	// Source checkout stays "source" even when invoked with ELECTRON_RUN_AS_NODE=1.
	const sourceFs = makeMemoryFs({
		"/work/freehandts/package.json": JSON.stringify({ name: "freehandts", private: true }),
		"/work/freehandts/packages/cli/package.json": JSON.stringify({ name: "@freehandts/cli" }),
	});
	assert.deepEqual(
		detectInstallation({
			entryPath: "/work/freehandts/packages/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: { ELECTRON_RUN_AS_NODE: "1" },
			fs: sourceFs,
		}),
		{ kind: "source", repoDir: "/work/freehandts" },
	);

	const workspaceSourceFs = makeMemoryFs({
		"/work/fork/package.json": JSON.stringify({ name: "custom-fork", workspaces: ["packages/*"] }),
		"/work/fork/packages/cli/package.json": JSON.stringify({ name: "@freehandts/cli" }),
	});
	assert.deepEqual(
		detectInstallation({
			entryPath: "/work/fork/packages/cli/dist/chunks/update-123.js",
			platform: "linux",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: workspaceSourceFs,
		}),
		{ kind: "source", repoDir: "/work/fork" },
	);

	// Ephemeral runners take precedence over local-package even if cache dir has package.json.
	const npxFs = makeMemoryFs({
		"/Users/alice/.npm/_npx/abcd/package.json": JSON.stringify({ dependencies: { freehandts: "0.1.4" } }),
		"/Users/alice/.npm/_npx/abcd/node_modules/freehandts/package.json": PKG_WITH_PTY,
	});
	assert.deepEqual(
		detectInstallation({
			entryPath: "/Users/alice/.npm/_npx/abcd/node_modules/freehandts/dist/bin.mjs",
			platform: "darwin",
			arch: "arm64",
			env: {},
			isElectron: false,
			fs: npxFs,
		}),
		{
			kind: "ephemeral",
			runner: "npx",
			entryPath: "/Users/alice/.npm/_npx/abcd/node_modules/freehandts/dist/bin.mjs",
		},
	);

	for (const dlxPath of [
		"/Users/alice/Library/Caches/pnpm/dlx/xyz/node_modules/freehandts/dist/bin.mjs",
		"/tmp/pnpm-dlx/xyz/node_modules/freehandts/dist/bin.mjs",
		"C:\\Users\\alice\\AppData\\Local\\pnpm-cache\\dlx\\xyz\\node_modules\\freehandts\\dist\\bin.mjs",
	]) {
		const isWin = dlxPath.startsWith("C:");
		const detected = detectInstallation({
			entryPath: dlxPath,
			platform: isWin ? "win32" : "darwin",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({}),
		});
		assert.deepEqual(detected, { kind: "ephemeral", runner: "pnpm-dlx", entryPath: dlxPath });
	}

	assert.deepEqual(
		detectInstallation({
			entryPath: "/private/var/folders/xx/T/bunx-501-freehandts@latest/node_modules/freehandts/dist/bin.mjs",
			platform: "darwin",
			arch: "arm64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({}),
		}),
		{
			kind: "ephemeral",
			runner: "bunx",
			entryPath: "/private/var/folders/xx/T/bunx-501-freehandts@latest/node_modules/freehandts/dist/bin.mjs",
		},
	);
});

test("detectInstallation classifies global managers, omitOptional, local projects, and unknown", () => {
	// Bun default and custom BUN_INSTALL.
	assert.deepEqual(
		detectInstallation({
			entryPath: "/Users/alice/.bun/install/global/node_modules/freehandts/dist/bin.mjs",
			platform: "darwin",
			arch: "arm64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({
				"/Users/alice/.bun/install/global/node_modules/freehandts/package.json": PKG_WITH_PTY,
			}),
		}),
		{
			kind: "global-package",
			manager: "bun",
			packageDir: "/Users/alice/.bun/install/global/node_modules/freehandts",
			prefix: null,
			omitOptional: true,
		},
	);

	assert.deepEqual(
		detectInstallation({
			entryPath: "/opt/bun-home/install/global/node_modules/freehandts/dist/bin.mjs",
			platform: "linux",
			arch: "x64",
			env: { BUN_INSTALL: "/opt/bun-home" },
			isElectron: false,
			fs: makeMemoryFs({
				"/opt/bun-home/install/global/node_modules/freehandts/package.json": PKG_WITH_PTY,
				"/opt/bun-home/install/global/node_modules/@lydell/node-pty/package.json": "{}",
			}),
		}),
		{
			kind: "global-package",
			manager: "bun",
			packageDir: "/opt/bun-home/install/global/node_modules/freehandts",
			prefix: null,
			omitOptional: false,
		},
	);

	// pnpm global symlink into .pnpm store with sibling @lydell/node-pty.
	const pnpmPkg = "/Users/alice/Library/pnpm/global/5/.pnpm/freehandts@0.1.4/node_modules/freehandts";
	assert.deepEqual(
		detectInstallation({
			entryPath: "/Users/alice/Library/pnpm/fht",
			platform: "darwin",
			arch: "arm64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs(
				{
					[`${pnpmPkg}/package.json`]: PKG_WITH_PTY,
					"/Users/alice/Library/pnpm/global/5/.pnpm/freehandts@0.1.4/node_modules/@lydell/node-pty/package.json": "{}",
				},
				{ "/Users/alice/Library/pnpm/fht": `${pnpmPkg}/dist/bin.mjs` },
			),
		}),
		{
			kind: "global-package",
			manager: "pnpm",
			packageDir: pnpmPkg,
			prefix: null,
			omitOptional: false,
		},
	);

	// Custom PNPM_HOME.
	assert.deepEqual(
		detectInstallation({
			entryPath: "/custom/ph/global/5/node_modules/freehandts/dist/chunks/update-abc.mjs",
			platform: "linux",
			arch: "arm64",
			env: { PNPM_HOME: "/custom/ph" },
			isElectron: false,
			fs: makeMemoryFs({ "/custom/ph/global/5/node_modules/freehandts/package.json": PKG_WITH_PTY }),
		}),
		{
			kind: "global-package",
			manager: "pnpm",
			packageDir: "/custom/ph/global/5/node_modules/freehandts",
			prefix: null,
			omitOptional: true,
		},
	);

	// Yarn global on POSIX and Windows (case-insensitive).
	assert.deepEqual(
		detectInstallation({
			entryPath: "/home/alice/.config/yarn/global/node_modules/freehandts/dist/bin.mjs",
			platform: "linux",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({ "/home/alice/.config/yarn/global/node_modules/freehandts/package.json": PKG_WITHOUT_OPT }),
		}),
		{
			kind: "global-package",
			manager: "yarn",
			packageDir: "/home/alice/.config/yarn/global/node_modules/freehandts",
			prefix: null,
			omitOptional: false,
		},
	);

	assert.deepEqual(
		detectInstallation({
			entryPath: "C:\\Users\\Alice\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\freehandts\\dist\\bin.mjs",
			platform: "win32",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs(
				{ "C:\\Users\\Alice\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\freehandts\\package.json": PKG_WITH_PTY },
				{},
				{ caseInsensitive: true },
			),
		}),
		{
			kind: "global-package",
			manager: "yarn",
			packageDir: "C:\\Users\\Alice\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\freehandts",
			prefix: null,
			omitOptional: true,
		},
	);

	// Global npm POSIX via symlink + nested PTY and unsupported platform omitOptional checks.
	const brewPkg = "/opt/homebrew/lib/node_modules/freehandts";
	assert.deepEqual(
		detectInstallation({
			entryPath: "/opt/homebrew/bin/fht",
			platform: "darwin",
			arch: "arm64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs(
				{
					[`${brewPkg}/package.json`]: PKG_WITH_PTY,
					[`${brewPkg}/node_modules/@lydell/node-pty/package.json`]: "{}",
				},
				{ "/opt/homebrew/bin/fht": `${brewPkg}/dist/chunks/update-xyz.mjs` },
			),
		}),
		{
			kind: "global-package",
			manager: "npm",
			packageDir: brewPkg,
			prefix: "/opt/homebrew",
			omitOptional: false,
		},
	);

	assert.equal(
		(
			detectInstallation({
				entryPath: `${brewPkg}/dist/bin.mjs`,
				platform: "freebsd",
				arch: "x64",
				env: {},
				isElectron: false,
				fs: makeMemoryFs({ [`${brewPkg}/package.json`]: PKG_WITH_PTY }),
			}) as Extract<Installation, { kind: "global-package" }>
		).omitOptional,
		false,
	);

	// Monorepo package named `lib` with lib/package.json must be local-package, NOT global npm.
	assert.deepEqual(
		detectInstallation({
			entryPath: "/repo/lib/node_modules/freehandts/dist/bin.mjs",
			platform: "linux",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({
				"/repo/lib/package.json": JSON.stringify({ name: "my-lib" }),
				"/repo/lib/node_modules/freehandts/package.json": PKG_WITH_PTY,
			}),
		}),
		{
			kind: "local-package",
			manager: "npm",
			packageDir: "/repo/lib/node_modules/freehandts",
			projectDir: "/repo/lib",
		},
	);

	// Global npm Windows via APPDATA and via sibling fht.cmd shim.
	assert.deepEqual(
		detectInstallation({
			entryPath: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\freehandts\\dist\\bin.mjs",
			execPath: "C:\\Program Files\\nodejs\\node.exe",
			platform: "win32",
			arch: "x64",
			env: { APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" },
			isElectron: false,
			fs: makeMemoryFs(
				{ "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\freehandts\\package.json": PKG_WITH_PTY },
				{},
				{ caseInsensitive: true },
			),
		}),
		{
			kind: "global-package",
			manager: "npm",
			packageDir: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\freehandts",
			prefix: "C:\\Users\\Alice\\AppData\\Roaming\\npm",
			omitOptional: true,
		},
	);

	assert.deepEqual(
		detectInstallation({
			entryPath: "D:\\tools\\npm-global\\node_modules\\freehandts\\dist\\bin.mjs",
			execPath: "C:\\Program Files\\nodejs\\node.exe",
			platform: "win32",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs(
				{
					"D:\\tools\\npm-global\\node_modules\\freehandts\\package.json": PKG_WITH_PTY,
					"D:\\tools\\npm-global\\fht.cmd": "@echo off",
				},
				{},
				{ caseInsensitive: true },
			),
		}),
		{
			kind: "global-package",
			manager: "npm",
			packageDir: "D:\\tools\\npm-global\\node_modules\\freehandts",
			prefix: "D:\\tools\\npm-global",
			omitOptional: true,
		},
	);

	// Local Windows project under a dir with package.json is NOT treated as global npm even if fht.cmd exists.
	assert.deepEqual(
		detectInstallation({
			entryPath: "D:\\app\\node_modules\\freehandts\\dist\\bin.mjs",
			execPath: "C:\\Program Files\\nodejs\\node.exe",
			platform: "win32",
			arch: "x64",
			env: { npm_config_prefix: "D:\\app" },
			isElectron: false,
			fs: makeMemoryFs(
				{
					"D:\\app\\package.json": JSON.stringify({ name: "app" }),
					"D:\\app\\yarn.lock": "",
					"D:\\app\\node_modules\\freehandts\\package.json": PKG_WITH_PTY,
				},
				{},
				{ caseInsensitive: true },
			),
		}),
		{
			kind: "local-package",
			manager: "yarn",
			packageDir: "D:\\app\\node_modules\\freehandts",
			projectDir: "D:\\app",
		},
	);

	// Local pnpm store layout & lockfile inference.
	for (const [lockfile, expected] of [
		["pnpm-lock.yaml", "pnpm"],
		["bun.lock", "bun"],
		["bun.lockb", "bun"],
		["yarn.lock", "yarn"],
	] as const) {
		assert.deepEqual(
			detectInstallation({
				entryPath: "/proj/node_modules/.pnpm/freehandts@0.1.4/node_modules/freehandts/dist/bin.mjs",
				platform: "linux",
				arch: "x64",
				env: {},
				isElectron: false,
				fs: makeMemoryFs({
					"/proj/package.json": JSON.stringify({ name: "proj" }),
					[`/proj/${lockfile}`]: "",
					"/proj/node_modules/.pnpm/freehandts@0.1.4/node_modules/freehandts/package.json": PKG_WITH_PTY,
				}),
			}),
			{
				kind: "local-package",
				manager: expected,
				packageDir: "/proj/node_modules/.pnpm/freehandts@0.1.4/node_modules/freehandts",
				projectDir: "/proj",
			},
		);
	}

	// Unknown and broken realpath fallback.
	assert.deepEqual(
		detectInstallation({
			entryPath: "/tmp/stray/bin.mjs",
			platform: "linux",
			arch: "x64",
			env: {},
			isElectron: false,
			fs: makeMemoryFs({}, {}, { throwOnRealpath: ["/tmp/stray/bin.mjs"] }),
		}),
		{ kind: "unknown", entryPath: "/tmp/stray/bin.mjs" },
	);
	assert.deepEqual(detectInstallation({ entryPath: "" }), { kind: "unknown", entryPath: "" });
});

test("buildUpgradeCommand generates safe per-manager commands for POSIX and Windows", () => {
	const npmPosix: Extract<Installation, { kind: "global-package" }> = {
		kind: "global-package",
		manager: "npm",
		packageDir: "/tmp/my prefix/lib/node_modules/freehandts",
		prefix: "/tmp/my prefix",
		omitOptional: true,
	};

	const withSiblingNpm = buildUpgradeCommand(npmPosix, {
		target: { kind: "version", version: "0.2.0" },
		registry: "https://reg.example",
		execPath: "/Users/alice/.nvm/node/bin/node",
		platform: "darwin",
		env: {},
		fs: makeMemoryFs({ "/Users/alice/.nvm/node/bin/npm": "" }),
	});
	assert.deepEqual(withSiblingNpm, {
		executable: "/Users/alice/.nvm/node/bin/npm",
		args: [
			"install",
			"-g",
			"--no-prefer-offline",
			"--prefer-online",
			"--prefix",
			"/tmp/my prefix",
			"--omit=optional",
			"--registry",
			"https://reg.example",
			"freehandts@0.2.0",
		],
		display:
			"/Users/alice/.nvm/node/bin/npm install -g --no-prefer-offline --prefer-online --prefix '/tmp/my prefix' --omit=optional --registry https://reg.example freehandts@0.2.0",
		useShell: false,
	});

	const withPrefixNpm = buildUpgradeCommand(npmPosix, {
		target: { kind: "tag", tag: "latest" },
		registry: null,
		execPath: "/usr/bin/node",
		platform: "linux",
		env: {},
		fs: makeMemoryFs({ "/tmp/my prefix/bin/npm": "" }),
	});
	assert.equal(withPrefixNpm.executable, "/tmp/my prefix/bin/npm");
	assert.equal(withPrefixNpm.args.includes("--registry"), false);

	const fallbackNpm = buildUpgradeCommand(
		{ ...npmPosix, prefix: "/usr/local", omitOptional: false },
		{
			target: { kind: "tag", tag: "next" },
			registry: null,
			execPath: "/usr/bin/node",
			platform: "linux",
			env: {},
			fs: makeMemoryFs({}),
		},
	);
	assert.equal(fallbackNpm.executable, "npm");
	assert.deepEqual(fallbackNpm.args, ["install", "-g", "--no-prefer-offline", "--prefer-online", "--prefix", "/usr/local", "freehandts@next"]);

	// Windows npm prefers node.exe + npm-cli.js with useShell: false and readable display.
	const npmWin: Extract<Installation, { kind: "global-package" }> = {
		kind: "global-package",
		manager: "npm",
		packageDir: "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\node_modules\\freehandts",
		prefix: "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm",
		omitOptional: true,
	};
	const winNpmCli = buildUpgradeCommand(npmWin, {
		target: { kind: "tag", tag: "latest" },
		registry: null,
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		platform: "win32",
		env: {},
		fs: makeMemoryFs(
			{ "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js": "" },
			{},
			{ caseInsensitive: true },
		),
	});
	assert.equal(winNpmCli.executable, "C:\\Program Files\\nodejs\\node.exe");
	assert.equal(winNpmCli.args[0], "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js");
	assert.equal(winNpmCli.useShell, false);
	assert.equal(
		winNpmCli.display,
		'npm install -g --no-prefer-offline --prefer-online --prefix "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm" --omit=optional freehandts@latest',
	);

	const winNpmFallback = buildUpgradeCommand(npmWin, {
		target: { kind: "tag", tag: "latest" },
		registry: null,
		execPath: "C:\\Program Files\\nodejs\\node.exe",
		platform: "win32",
		env: {},
		fs: makeMemoryFs({}),
	});
	assert.equal(winNpmFallback.executable, "npm.cmd");
	assert.equal(winNpmFallback.useShell, true);

	// pnpm, bun, yarn on POSIX and Windows.
	const pnpmPosix = buildUpgradeCommand(
		{ kind: "global-package", manager: "pnpm", packageDir: "/p", prefix: null, omitOptional: true },
		{ target: { kind: "tag", tag: "latest" }, registry: "https://r.example", execPath: "/bin/node", platform: "linux", env: {} },
	);
	assert.deepEqual(pnpmPosix.args, ["add", "-g", "--no-optional", "--registry", "https://r.example", "freehandts@latest"]);
	assert.equal(pnpmPosix.useShell, false);

	const pnpmWin = buildUpgradeCommand(
		{ kind: "global-package", manager: "pnpm", packageDir: "C:\\p", prefix: null, omitOptional: false },
		{ target: { kind: "tag", tag: "latest" }, registry: null, execPath: "C:\\node.exe", platform: "win32", env: {} },
	);
	assert.equal(pnpmWin.executable, "pnpm.cmd");
	assert.equal(pnpmWin.useShell, true);

	const bunWin = buildUpgradeCommand(
		{ kind: "global-package", manager: "bun", packageDir: "C:\\b", prefix: null, omitOptional: true },
		{ target: { kind: "version", version: "0.2.0" }, registry: null, execPath: "C:\\bun.exe", platform: "win32", env: {} },
	);
	assert.equal(bunWin.executable, "bun.exe");
	assert.deepEqual(bunWin.args, ["add", "-g", "--omit=optional", "freehandts@0.2.0"]);
	assert.equal(bunWin.useShell, false);

	const yarnWin = buildUpgradeCommand(
		{ kind: "global-package", manager: "yarn", packageDir: "C:\\y", prefix: null, omitOptional: true },
		{ target: { kind: "tag", tag: "beta" }, registry: "https://r.example", execPath: "C:\\node.exe", platform: "win32", env: {} },
	);
	assert.equal(yarnWin.executable, "yarn.cmd");
	assert.deepEqual(yarnWin.args, ["global", "add", "--ignore-optional", "--registry", "https://r.example", "freehandts@beta"]);
	assert.equal(yarnWin.useShell, true);
});

test("fetchRegistryVersion handles success, 404, 500, invalid payloads, timeout, and HTTP_PROXY", async (t) => {
	const receivedAccept: string[] = [];
	const registry = await startServer(t, (req, res) => {
		receivedAccept.push(String(req.headers["accept"] ?? ""));
		if (req.url === "/freehandts/latest") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ name: "freehandts", version: "0.2.5" }));
			return;
		}
		if (req.url === "/freehandts/bad-json") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{broken");
			return;
		}
		if (req.url === "/freehandts/bad-ver") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ version: "01.2.3" }));
			return;
		}
		if (req.url === "/freehandts/boom") {
			res.writeHead(502, "Bad Gateway");
			res.end("upstream error");
			return;
		}
		if (req.url === "/freehandts/slow") {
			setTimeout(() => {
				if (!res.writableEnded) {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ version: "0.2.5" }));
				}
			}, 300).unref();
			return;
		}
		res.writeHead(404, "Not Found");
		res.end(JSON.stringify({ error: "not found" }));
	});

	const version = await fetchRegistryVersion(`${registry.url}/`, { kind: "tag", tag: "latest" });
	assert.equal(version, "0.2.5");
	assert.match(receivedAccept[0]!, /application\/vnd\.npm\.install-v1\+json/);

	await assert.rejects(
		() => fetchRegistryVersion(registry.url, { kind: "version", version: "9.9.9" }),
		/404.*freehandts@9\.9\.9/,
	);
	await assert.rejects(
		() => fetchRegistryVersion(registry.url, { kind: "tag", tag: "boom" }),
		/502/,
	);
	await assert.rejects(
		() => fetchRegistryVersion(registry.url, { kind: "tag", tag: "bad-json" }),
		/Invalid JSON/,
	);
	await assert.rejects(
		() => fetchRegistryVersion(registry.url, { kind: "tag", tag: "bad-ver" }),
		/valid semver/,
	);
	await assert.rejects(
		() => fetchRegistryVersion(registry.url, { kind: "tag", tag: "slow" }, undefined, 40),
		/timed out/i,
	);

	// Verify runUpdateCommand honors HTTP_PROXY via proxyFetch.
	let proxiedUrl: string | null = null;
	const proxy = await startServer(t, (req, res) => {
		proxiedUrl = req.url ?? null;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ version: "0.3.0" }));
	});

	const out = captureStream();
	const err = captureStream();
	const code = await runUpdateCommand(["--check", "--json", "--registry", "http://registry.invalid"], {
		stdout: out.stream,
		stderr: err.stream,
		cliEntryPath: "/usr/local/lib/node_modules/freehandts/dist/bin.mjs",
		platform: "linux",
		arch: "x64",
		currentVersion: "0.1.4",
		isElectron: false,
		env: { HTTP_PROXY: proxy.url },
		fs: makeMemoryFs({ "/usr/local/lib/node_modules/freehandts/package.json": PKG_WITH_PTY }),
	});
	assert.equal(code, 0, err.text());
	assert.equal(proxiedUrl, "http://registry.invalid/freehandts/latest");
	const report = JSON.parse(out.text()) as UpdateReport;
	assert.equal(report.latestVersion, "0.3.0");
	assert.equal(report.status, "update-available");
});

test("runUpdateCommand covers help, invalid args, check, dry-run, skip, force, downgrade, and offline modes", async () => {
	const globalFs = makeMemoryFs({
		"/usr/local/lib/node_modules/freehandts/package.json": PKG_WITH_PTY,
		"/usr/local/bin/npm": "",
	});
	const baseIo = {
		cliEntryPath: "/usr/local/lib/node_modules/freehandts/dist/bin.mjs",
		execPath: "/usr/local/bin/node",
		platform: "linux" as const,
		arch: "x64",
		env: {},
		currentVersion: "0.1.4",
		isElectron: false,
		fs: globalFs,
	};

	const mockVersion = (version: string) => async () =>
		new Response(JSON.stringify({ version }), { status: 200, headers: { "content-type": "application/json" } });
	const mockOffline = async () => {
		throw new TypeError("fetch failed");
	};

	// --help exits 0 even with invalid env registry.
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--help"], {
			...baseIo,
			env: { FREEHANDTS_NPM_REGISTRY: "ftp://bad" },
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockOffline,
		});
		assert.equal(code, 0);
		assert.match(out.text(), /Usage:\s+fht update \[target\] \[options\]/);
		assert.equal(err.text(), "");
	}

	// Invalid arg and invalid env registry exit 2.
	for (const [args, env] of [
		[["--bogus"], {}],
		[[], { FREEHANDTS_NPM_REGISTRY: "https://user:pass@reg.example" }],
	] as const) {
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(args, { ...baseIo, env, stdout: out.stream, stderr: err.stream });
		assert.equal(code, 2);
		assert.equal(out.text(), "");
		assert.ok(err.text().length > 0);
	}

	// --check ignores --force and never installs.
	{
		let ran = false;
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--check", "--force", "--json"], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockVersion("0.2.0"),
			runCommand: async () => {
				ran = true;
				return { kind: "exit", code: 0, signal: null };
			},
		});
		assert.equal(code, 0);
		assert.equal(ran, false);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.status, "update-available");
		assert.equal(report.checkOnly, true);
		assert.equal(report.updated, false);
		assert.ok(report.commandDisplay?.includes("--omit=optional"));
	}

	// --check offline exits 1 in both plain and --json mode.
	for (const asJson of [false, true]) {
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(asJson ? ["--check", "--json"] : ["--check"], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockOffline,
		});
		assert.equal(code, 1);
		if (asJson) {
			const report = JSON.parse(out.text()) as UpdateReport;
			assert.equal(report.latestVersion, null);
			assert.equal(report.status, "unknown");
			assert.match(report.message, /fetch failed/);
		} else {
			assert.match(err.text(), /fetch failed/);
		}
	}

	// --dry-run offline exits 0 with warning and planned command.
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--dry-run"], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockOffline,
		});
		assert.equal(code, 0);
		assert.match(err.text(), /Warning: registry lookup failed/);
		assert.match(out.text(), /Would run: \/usr\/local\/bin\/npm install -g --no-prefer-offline --prefer-online --prefix \/usr\/local --omit=optional freehandts@latest/);
	}

	// Up-to-date and ahead skip without --force.
	for (const [remote, expectedStatus, pattern] of [
		["0.1.4", "up-to-date", /Already up to date/],
		["0.1.2", "ahead", /ahead.*--force/],
	] as const) {
		let ran = false;
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--json"], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockVersion(remote),
			runCommand: async () => {
				ran = true;
				return { kind: "exit", code: 0, signal: null };
			},
		});
		assert.equal(code, 0);
		assert.equal(ran, false);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.status, expectedStatus);
		assert.equal(report.updated, false);
		assert.equal(report.command, null);
		assert.match(report.message, pattern);
	}

	// Explicit older version (downgrade) executes without --force.
	{
		let spawned: UpgradeCommand | null = null;
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["0.1.2", "--json"], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockVersion("0.1.2"),
			runCommand: async (cmd) => {
				spawned = cmd;
				return { kind: "exit", code: 0, signal: null };
			},
		});
		assert.equal(code, 0);
		assert.ok(spawned);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.status, "downgrade");
		assert.equal(report.updated, true);
		assert.match(report.message, /Downgraded freehandts: 0\.1\.4 -> 0\.1\.2/);
	}

	// Offline global install fails without --force (mentions --force and --registry), succeeds with --force.
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand([], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockOffline,
		});
		assert.equal(code, 1);
		assert.match(err.text(), /--force/);
		assert.match(err.text(), /--registry/);
	}
	{
		let ranCwd: string | null = null;
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--force"], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockOffline,
			runCommand: async (cmd, opts) => {
				assert.equal(cmd.args.at(-1), "freehandts@latest");
				ranCwd = opts.cwd;
				return { kind: "exit", code: 0, signal: null };
			},
		});
		assert.equal(code, 0);
		assert.equal(ranCwd, tmpdir());
		assert.match(err.text(), /Warning: registry lookup failed/);
		assert.match(out.text(), /Installed freehandts@latest/);
	}

	// Ahead with --force executes and does not say "Updated".
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--force", "--json"], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockVersion("0.1.2"),
			runCommand: async () => ({ kind: "exit", code: 0, signal: null }),
		});
		assert.equal(code, 0);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.updated, true);
		assert.match(report.message, /Installed freehandts@latest \(0\.1\.4 -> 0\.1\.2\)/);
	}

	// Non-zero exit code and signal termination propagation.
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand([], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockVersion("0.2.0"),
			runCommand: async () => ({ kind: "exit", code: 42, signal: null }),
		});
		assert.equal(code, 42);
		assert.match(err.text(), /exited with code 42/);
	}
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand([], {
			...baseIo,
			stdout: out.stream,
			stderr: err.stream,
			fetchImpl: mockVersion("0.2.0"),
			runCommand: async () => ({ kind: "exit", code: 0, signal: "SIGTERM" }),
		});
		assert.equal(code, 1);
		assert.match(err.text(), /SIGTERM/);
	}
});

test("runUpdateCommand executes real child process in tmpdir and keeps --json stdout pure", async (t) => {
	const root = makeTempDir(t, "fh-update-spawn-");
	const binDir = join(root, "bin");
	const pkgDir = join(root, "lib", "node_modules", "freehandts");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(join(pkgDir, "dist"), { recursive: true });
	writeFileSync(join(pkgDir, "package.json"), PKG_WITH_PTY, "utf8");
	const entryPath = join(pkgDir, "dist", "bin.mjs");
	writeFileSync(entryPath, "", "utf8");

	const fakeNpm = join(binDir, "npm");
	writeFileSync(
		fakeNpm,
		[
			`#!${process.execPath}`,
			'process.stdout.write("NOISY_CHILD_STDOUT cwd=" + process.cwd() + " args=" + JSON.stringify(process.argv.slice(2)) + "\\n");',
			'process.stderr.write("CHILD_STDERR\\n");',
			"",
		].join("\n"),
		"utf8",
	);
	chmodSync(fakeNpm, 0o755);

	const out = captureStream();
	const err = captureStream();
	const code = await runUpdateCommand(["--json", "--registry", "https://custom.registry.test"], {
		stdout: out.stream,
		stderr: err.stream,
		cliEntryPath: entryPath,
		execPath: join(binDir, "node"),
		platform: "darwin",
		arch: "arm64",
		env: process.env,
		currentVersion: "0.1.4",
		isElectron: false,
		fetchImpl: async () =>
			new Response(JSON.stringify({ version: "0.2.0" }), { status: 200, headers: { "content-type": "application/json" } }),
	});

	assert.equal(code, 0, err.text());
	const lines = out.text().trim().split("\n");
	assert.equal(lines.length, 1, `expected single JSON line on stdout, got: ${out.text()}`);
	const report = JSON.parse(lines[0]!) as UpdateReport;
	assert.equal(report.updated, true);
	assert.equal(report.latestVersion, "0.2.0");
	assert.match(report.message, /Updated freehandts: 0\.1\.4 -> 0\.2\.0/);
	assert.match(err.text(), /NOISY_CHILD_STDOUT/);
	assert.match(err.text(), /"--no-prefer-offline","--prefer-online"/);
	assert.match(err.text(), /"freehandts@0\.2\.0"/);
	assert.match(err.text(), new RegExp(realpathSync(tmpdir()).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.match(err.text(), /--omit=optional/);
	assert.match(err.text(), /https:\/\/custom\.registry\.test/);
	assert.match(err.text(), /CHILD_STDERR/);

	// Missing installer executable yields ENOENT message with exit code 1.
	rmSync(fakeNpm);
	const outMissing = captureStream();
	const errMissing = captureStream();
	const missingCode = await runUpdateCommand([], {
		stdout: outMissing.stream,
		stderr: errMissing.stream,
		cliEntryPath: entryPath,
		execPath: join(binDir, "node"),
		platform: "darwin",
		arch: "arm64",
		env: { PATH: "" },
		currentVersion: "0.1.4",
		isElectron: false,
		fetchImpl: async () =>
			new Response(JSON.stringify({ version: "0.2.0" }), { status: 200, headers: { "content-type": "application/json" } }),
	});
	assert.equal(missingCode, 1);
	assert.match(errMissing.text(), /not found/i);
	assert.match(errMissing.text(), /npm install -g/);
});

test("runUpdateCommand prints safe manual guidance for non-global installs without spawning", async () => {
	const neverRun: CommandRunner = async () => {
		throw new Error("installer must not be executed for non-global installs");
	};
	const onlineFetch = async () =>
		new Response(JSON.stringify({ version: "0.3.0" }), { status: 200, headers: { "content-type": "application/json" } });
	const offlineFetch = async () => {
		throw new Error("network unreachable");
	};

	// Desktop with explicit --registry uses npm lookup without fabricating unverified installer filenames.
	for (const [platform, arch, entryPath] of [
		["darwin", "arm64", "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js"],
		["linux", "x64", "/opt/freehandts/resources/app/node_modules/@freehandts/cli/dist/bin.js"],
		["win32", "x64", "C:\\FreeHandTS\\resources\\app\\node_modules\\@freehandts\\cli\\dist\\bin.js"],
	] as const) {
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--json", "--registry", "https://registry.example"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: entryPath,
			platform,
			arch,
			env: {},
			currentVersion: "0.1.4",
			isElectron: true,
			fs: makeMemoryFs({}),
			fetchImpl: onlineFetch,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.installation.kind, "desktop");
		assert.equal(report.status, "update-available");
		assert.equal(report.latestVersion, "0.3.0");
		assert.equal(report.releaseUrl, DESKTOP_RELEASES_URL);
		assert.equal(report.downloadUrl, undefined);
		assert.equal(report.updated, false);
		assert.equal(report.message.includes("Expected asset:"), false);
		assert.equal(report.message.includes("freehandts-0.3.0-"), false);
	}

	// Source offline returns 0 with note + git pull && npm run build; --check offline returns 1.
	const sourceFs = makeMemoryFs({
		"/repo/package.json": JSON.stringify({ name: "freehandts" }),
		"/repo/packages/cli/package.json": JSON.stringify({ name: "@freehandts/cli" }),
	});
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand([], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/repo/packages/cli/dist/bin.js",
			platform: "linux",
			arch: "x64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: false,
			fs: sourceFs,
			fetchImpl: offlineFetch,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		assert.match(out.text(), /registry lookup failed: network unreachable/);
		assert.match(out.text(), /git pull && npm run build/);
	}
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--check"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/repo/packages/cli/dist/bin.js",
			platform: "linux",
			arch: "x64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: false,
			fs: sourceFs,
			fetchImpl: offlineFetch,
			runCommand: neverRun,
		});
		assert.equal(code, 1);
	}

	// Local project manager-specific instructions.
	for (const [lockfile, expectedCmd] of [
		[null, "npm install --no-prefer-offline --prefer-online freehandts@0.3.0"],
		["pnpm-lock.yaml", "pnpm add freehandts@0.3.0"],
		["bun.lock", "bun add freehandts@0.3.0"],
		["yarn.lock", "yarn add freehandts@0.3.0"],
	] as const) {
		const files: Record<string, string> = {
			"/proj/package.json": JSON.stringify({ name: "proj" }),
			"/proj/node_modules/freehandts/package.json": PKG_WITH_PTY,
		};
		if (lockfile !== null) files[`/proj/${lockfile}`] = "";
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["0.3.0", "--json"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/proj/node_modules/freehandts/dist/bin.mjs",
			platform: "linux",
			arch: "x64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: false,
			fs: makeMemoryFs(files),
			fetchImpl: onlineFetch,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.installation.kind, "local-package");
		assert.equal(report.commandDisplay, expectedCmd);
		assert.ok(report.message.includes("/proj"));
	}

	// Ephemeral runners.
	for (const [entryPath, expectedRerun] of [
		["/home/u/.npm/_npx/1/node_modules/freehandts/dist/bin.mjs", "npx -y --no-prefer-offline --prefer-online freehandts@next"],
		["/home/u/.cache/pnpm/dlx/1/node_modules/freehandts/dist/bin.mjs", "pnpm dlx freehandts@next"],
		["/tmp/bunx-1000-freehandts/node_modules/freehandts/dist/bin.mjs", "bunx freehandts@next"],
	] as const) {
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["next"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: entryPath,
			platform: "linux",
			arch: "x64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: false,
			fs: makeMemoryFs({}),
			fetchImpl: onlineFetch,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		assert.ok(out.text().includes(expectedRerun), `missing ${expectedRerun} in ${out.text()}`);
		assert.ok(out.text().includes("npm install -g --no-prefer-offline --prefer-online freehandts"));
	}

	// Unknown.
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand([], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/mystery/bin.mjs",
			platform: "linux",
			arch: "x64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: false,
			fs: makeMemoryFs({}),
			fetchImpl: offlineFetch,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		assert.ok(out.text().includes("/mystery/bin.mjs"));
		assert.ok(out.text().includes("npm install -g --no-prefer-offline --prefer-online freehandts@latest"));
	}
});

test("runCli wires update before readSettings and advertises it in --help", async (t) => {
	const root = makeTempDir(t, "fh-update-cli-");
	const brokenHome = join(root, "home");
	mkdirSync(brokenHome, { recursive: true });
	writeFileSync(join(brokenHome, "config.json"), "{not valid json", "utf8");

	// Root help includes update.
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runCli(["--help"], { stdout: out.stream, stderr: err.stream, homeDir: brokenHome, cwd: root });
		assert.equal(code, 0);
		assert.match(out.text(), /\bupdate\b/);
	}

	// `fht update --help` succeeds despite corrupted config.json.
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runCli(["update", "--help"], {
			stdout: out.stream,
			stderr: err.stream,
			homeDir: brokenHome,
			cwd: root,
		});
		assert.equal(code, 0, err.text());
		assert.match(out.text(), /fht update \[target\] \[options\]/);
	}

	// `fht update --check --json --registry <loopback>` with real symlinked global npm prefix.
	const prefix = join(root, "prefix");
	const binDir = join(prefix, "bin");
	const pkgDir = join(prefix, "lib", "node_modules", "freehandts");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(join(pkgDir, "dist"), { recursive: true });
	writeFileSync(join(pkgDir, "package.json"), PKG_WITH_PTY, "utf8");
	const realBin = join(pkgDir, "dist", "bin.mjs");
	writeFileSync(realBin, "", "utf8");
	const linkedBin = join(binDir, "fht");
	symlinkSync(realBin, linkedBin);

	const registry = await startServer(t, (req, res) => {
		if (req.url === "/freehandts/latest") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ version: "9.9.9" }));
			return;
		}
		res.writeHead(404);
		res.end();
	});

	const out = captureStream();
	const err = captureStream();
	const code = await runCli(["update", "--check", "--json", "--registry", registry.url], {
		stdout: out.stream,
		stderr: err.stream,
		homeDir: brokenHome,
		cwd: root,
		cliEntryPath: linkedBin,
	});
	assert.equal(code, 0, err.text());
	const report = JSON.parse(out.text()) as UpdateReport;
	assert.equal(report.latestVersion, "9.9.9");
	assert.equal(report.status, "update-available");
	assert.equal(report.installation.kind, "global-package");
	if (report.installation.kind === "global-package") {
		assert.equal(report.installation.manager, "npm");
		assert.equal(report.installation.prefix, prefix);
		assert.equal(report.installation.omitOptional, true);
	}
	assert.ok(report.commandDisplay?.includes(`--registry ${registry.url}`));
});

test("runUpdateCommand discovers and verifies desktop GitHub Releases without fabricating missing assets", async (t) => {
	const neverRun: CommandRunner = async () => {
		throw new Error("installer must not be executed for desktop installs");
	};
	type ReleasePayload = {
		readonly tag_name: string;
		readonly draft: boolean;
		readonly prerelease: boolean;
		readonly assets: ReadonlyArray<{ readonly name: string; readonly browser_download_url: string }>;
	};
	let latestStatus = 200;
	let latestBody: unknown = null;
	const listStatus = 200;
	let listBody: unknown = [];
	const seenRequests: Array<{ readonly url: string; readonly auth: string | undefined }> = [];

	const gh = await startServer(t, (req, res) => {
		seenRequests.push({
			url: req.url ?? "",
			auth: typeof req.headers["authorization"] === "string" ? req.headers["authorization"] : undefined,
		});
		if (req.url === "/api/releases/latest") {
			res.writeHead(latestStatus, { "content-type": "application/json" });
			res.end(JSON.stringify(latestBody));
			return;
		}
		if (req.url === "/api/releases?per_page=100") {
			res.writeHead(listStatus, { "content-type": "application/json" });
			res.end(JSON.stringify(listBody));
			return;
		}
		res.writeHead(404);
		res.end();
	});

	const releasesBase = `${gh.url}/releases`;
	const releasesApi = `${gh.url}/api/releases`;
	const makeRelease = (
		version: string,
		opts: { readonly prerelease?: boolean; readonly draft?: boolean; readonly assetNames?: readonly string[]; readonly baseOverride?: string } = {},
	): ReleasePayload => {
		const names = opts.assetNames ?? [
			`freehandts-${version}-darwin-arm64.dmg`,
			`freehandts-${version}-darwin-x64.dmg`,
			`freehandts-${version}-linux-x64.deb`,
			`freehandts-${version}-win32-x64.zip`,
		];
		const base = opts.baseOverride ?? releasesBase;
		return {
			tag_name: `v${version}`,
			draft: opts.draft ?? false,
			prerelease: opts.prerelease ?? false,
			assets: names.map((name) => ({ name, browser_download_url: `${base}/download/v${version}/${name}` })),
		};
	};

	// Verified per-platform installer download URLs on stable channel.
	latestBody = makeRelease("0.3.0");
	for (const [platform, arch, entryPath, expectedFile, reasonPattern] of [
		["darwin", "arm64", "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js", "freehandts-0.3.0-darwin-arm64.dmg", /Developer ID/],
		["darwin", "x64", "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js", "freehandts-0.3.0-darwin-x64.dmg", /Developer ID/],
		["linux", "x64", "/opt/freehandts/resources/app/node_modules/@freehandts/cli/dist/bin.js", "freehandts-0.3.0-linux-x64.deb", /cannot install updates in place/],
		["win32", "x64", "C:\\FreeHandTS\\resources\\app\\node_modules\\@freehandts\\cli\\dist\\bin.js", "freehandts-0.3.0-win32-x64.zip", /cannot install updates in place/],
		["linux", "arm64", "/opt/freehandts/resources/app/node_modules/@freehandts/cli/dist/bin.js", null, /cannot install updates in place/],
	] as const) {
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--json"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: entryPath,
			platform,
			arch,
			env: {},
			currentVersion: "0.1.4",
			isElectron: true,
			fs: makeMemoryFs({}),
			releasesApiUrl: releasesApi,
			releasesBaseUrl: releasesBase,
			runCommand: neverRun,
		});
		assert.equal(code, 0, err.text());
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.status, "update-available");
		assert.equal(report.latestVersion, "0.3.0");
		assert.equal(report.channel, "stable");
		assert.equal(report.releaseUrl, `${releasesBase}/tag/v0.3.0`);
		assert.match(report.message, reasonPattern);
		if (expectedFile !== null) {
			assert.equal(report.downloadUrl, `${releasesBase}/download/v0.3.0/${expectedFile}`);
			assert.ok(report.message.includes(report.downloadUrl));
		} else {
			assert.equal(report.downloadUrl, undefined);
			assert.ok(report.message.includes(`${releasesBase}/tag/v0.3.0`));
		}
	}
	assert.ok(seenRequests.every((r) => r.auth === undefined && r.url === "/api/releases/latest"));

	// Missing matching platform asset falls back to tag page without setting downloadUrl.
	latestBody = makeRelease("0.3.0", { assetNames: ["freehandts-0.3.0-linux-x64.deb"] });
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--json"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: true,
			fs: makeMemoryFs({}),
			releasesApiUrl: releasesApi,
			releasesBaseUrl: releasesBase,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.status, "update-available");
		assert.equal(report.releaseUrl, `${releasesBase}/tag/v0.3.0`);
		assert.equal(report.downloadUrl, undefined);
		assert.equal(report.message.includes("darwin-arm64.dmg"), false);
	}

	// Malicious browser_download_url is rejected and falls back to tag page.
	latestBody = makeRelease("0.3.0", { baseOverride: "https://evil.example/releases" });
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--json"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: true,
			fs: makeMemoryFs({}),
			releasesApiUrl: releasesApi,
			releasesBaseUrl: releasesBase,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.downloadUrl, undefined);
		assert.equal(report.releaseUrl, `${releasesBase}/tag/v0.3.0`);
		assert.equal(report.message.includes("evil.example"), false);
	}

	// Up-to-date when no newer release exists, and HTTP 404 on /latest returns up-to-date.
	for (const [status, body] of [
		[200, makeRelease("0.1.4")],
		[404, { message: "Not Found" }],
	] as const) {
		latestStatus = status;
		latestBody = body;
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["--check", "--json"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: true,
			fs: makeMemoryFs({}),
			releasesApiUrl: releasesApi,
			releasesBaseUrl: releasesBase,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.status, "up-to-date");
		assert.equal(report.latestVersion, "0.1.4");
		assert.equal(report.channel, "stable");
		assert.equal(report.releaseUrl, releasesBase);
		assert.equal(report.downloadUrl, undefined);
		assert.equal(report.message, `FreeHandTS 0.1.4 is up to date on the stable channel (${releasesBase}).`);
	}
	latestStatus = 200;

	// Preview tags and prerelease currentVersion query ?per_page=100 and discover prereleases.
	listBody = [
		makeRelease("0.4.0-beta.2", { prerelease: true }),
		makeRelease("0.5.0", { draft: true }),
		makeRelease("0.1.0", { prerelease: false }),
	];
	for (const [cliArgs, currentVersion] of [
		[["preview", "--json"], "0.1.4"],
		[["next", "--json"], "0.1.4"],
		[["--json"], "0.4.0-beta.1"],
	] as const) {
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(cliArgs, {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: {},
			currentVersion,
			isElectron: true,
			fs: makeMemoryFs({}),
			releasesApiUrl: releasesApi,
			releasesBaseUrl: releasesBase,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.channel, "preview");
		assert.equal(report.status, "update-available");
		assert.equal(report.latestVersion, "0.4.0-beta.2");
		assert.equal(report.downloadUrl, `${releasesBase}/download/v0.4.0-beta.2/freehandts-0.4.0-beta.2-darwin-arm64.dmg`);
	}

	// Explicit semver target looks up tag v<version> from published releases.
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["0.1.0", "--json"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: true,
			fs: makeMemoryFs({}),
			releasesApiUrl: releasesApi,
			releasesBaseUrl: releasesBase,
			runCommand: neverRun,
		});
		assert.equal(code, 0);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.status, "downgrade");
		assert.equal(report.latestVersion, "0.1.0");
		assert.equal(report.releaseUrl, `${releasesBase}/tag/v0.1.0`);
		assert.equal(report.downloadUrl, `${releasesBase}/download/v0.1.0/freehandts-0.1.0-darwin-arm64.dmg`);
	}
	{
		const out = captureStream();
		const err = captureStream();
		const code = await runUpdateCommand(["9.9.9", "--check", "--json"], {
			stdout: out.stream,
			stderr: err.stream,
			cliEntryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: true,
			fs: makeMemoryFs({}),
			releasesApiUrl: releasesApi,
			releasesBaseUrl: releasesBase,
			runCommand: neverRun,
		});
		assert.equal(code, 1);
		const report = JSON.parse(out.text()) as UpdateReport;
		assert.equal(report.status, "unknown");
		assert.match(report.message, /v9\.9\.9/);
	}

	// HTTP 403 / 500: --check exits 1, plain and --dry-run exit 0 with manual guidance.
	for (const errStatus of [403, 500]) {
		latestStatus = errStatus;
		latestBody = { message: "error" };
		const checkOut = captureStream();
		const checkErr = captureStream();
		const checkCode = await runUpdateCommand(["--check", "--json"], {
			stdout: checkOut.stream,
			stderr: checkErr.stream,
			cliEntryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
			platform: "darwin",
			arch: "arm64",
			env: {},
			currentVersion: "0.1.4",
			isElectron: true,
			fs: makeMemoryFs({}),
			releasesApiUrl: releasesApi,
			releasesBaseUrl: releasesBase,
			runCommand: neverRun,
		});
		assert.equal(checkCode, 1);
		const checkReport = JSON.parse(checkOut.text()) as UpdateReport;
		assert.equal(checkReport.status, "unknown");
		assert.equal(checkReport.latestVersion, null);
		assert.equal(checkReport.releaseUrl, releasesBase);
		assert.match(checkReport.message, new RegExp(`HTTP ${errStatus}`));

		for (const modeArgs of [[] as readonly string[], ["--dry-run"] as readonly string[]]) {
			const out = captureStream();
			const err = captureStream();
			const code = await runUpdateCommand(modeArgs, {
				stdout: out.stream,
				stderr: err.stream,
				cliEntryPath: "/Applications/FreeHandTS.app/Contents/Resources/app/node_modules/@freehandts/cli/dist/bin.js",
				platform: "darwin",
				arch: "arm64",
				env: {},
				currentVersion: "0.1.4",
				isElectron: true,
				fs: makeMemoryFs({}),
				releasesApiUrl: releasesApi,
				releasesBaseUrl: releasesBase,
				runCommand: neverRun,
			});
			assert.equal(code, 0);
			assert.ok(out.text().includes(releasesBase));
			assert.match(out.text(), new RegExp(`HTTP ${errStatus}`));
			if (modeArgs.includes("--dry-run")) {
				assert.match(err.text(), /Warning: release lookup failed/);
			}
		}
	}
});
