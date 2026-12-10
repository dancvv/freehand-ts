import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadArtifact } from "@electron/get";
import { stageRuntimeNotices } from "./stage-licenses.mjs";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";

const desktop = dirname(fileURLToPath(import.meta.url));
const repo = resolve(desktop, "../..");
const require = createRequire(import.meta.url);
// Git Bash also ships a GNU tar.exe, which treats a Windows drive letter as a remote archive.
const tar = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
const output = resolve(process.env.FREEHANDTS_DESKTOP_OUTPUT_DIR ?? join(repo, "dist", "desktop"));
const slug = "freehandts";
const shortCommand = "fht";
const appId = "org.freehandts.desktop";
const targets = new Map([["win32-x64", "zip"], ["darwin-arm64", "dmg"], ["darwin-x64", "dmg"], ["linux-x64", "deb"]]);
const [platform = process.platform, arch = process.arch, ...extra] = process.argv.slice(2);
const target = `${platform}-${arch}`;
const extension = targets.get(target);
if (!extension || extra.length) throw new Error(`Choose one of ${[...targets.keys()].join(", ")} using <platform> <arch>.`);
if (platform === "darwin" && process.platform !== "darwin") throw new Error("Creating a DMG requires macOS.");
if (platform === "linux" && process.platform === "win32") throw new Error("Build the .deb on Linux or macOS.");

const manifest = await readJson(join(desktop, "package.json"));
const { productName, version } = manifest;
const name = `${slug}-${version}-${target}.${extension}`;
await mkdir(output, { recursive: true });
const work = await mkdtemp(join(output, ".package-"));

try {
	const runtime = join(work, "runtime");
	await mkdir(runtime);
	const archive = await electronArchive();
	if (process.platform === "darwin") run("ditto", ["-x", "-k", archive, runtime]);
	else if (process.platform === "win32") run(tar, ["-xf", archive, "-C", runtime]);
	else run("unzip", ["-q", archive, "-d", runtime]);

	const bundle = join(runtime, "Electron.app");
	const resources = platform === "darwin" ? join(bundle, "Contents", "Resources") : join(runtime, "resources");
	await stageApp(resources);
	const artifact = join(work, name);
	if (platform === "win32") await zipWindows(runtime, artifact);
	else if (platform === "darwin") await makeDmg(runtime, bundle, artifact);
	else await makeDeb(runtime, artifact);

	const sum = `${await sha256(artifact)}  ${name}\n`;
	await writeFile(join(work, `${name}.sha256`), sum);
	await rename(artifact, join(output, name));
	await rename(join(work, `${name}.sha256`), join(output, `${name}.sha256`));
	process.stdout.write(`${join(output, name)}\n${sum}`);
} finally {
	await rm(work, { recursive: true, force: true });
}

async function electronArchive() {
	const electron = dirname(require.resolve("electron"));
	const { version: electronVersion } = await readJson(join(electron, "package.json"));
	const checksums = await readJson(join(electron, "checksums.json"));
	const filename = `electron-v${electronVersion}-${target}.zip`;
	const override = process.env.FREEHANDTS_ELECTRON_ARCHIVE;
	const archive = override ? resolve(override) : await downloadArtifact({
		version: electronVersion, artifactName: "electron", platform, arch, checksums,
		cacheRoot: process.env.electron_config_cache, tempDirectory: work,
	});
	if (await sha256(archive) !== checksums[filename]) throw new Error(`Electron archive SHA256 mismatch for ${filename}.`);
	return archive;
}

async function stageApp(resources) {
	await rm(join(resources, "default_app.asar"), { force: true });
	const app = join(resources, "app");
	await mkdir(app, { recursive: true });
	const { name, main, type, dependencies, license } = manifest;
	await writeFile(join(app, "package.json"), JSON.stringify({ name, productName, version, main, type, dependencies, license }, null, 2));
	await copyDist(desktop, app);
	await copyFile(join(repo, "LICENSE"), join(app, "LICENSE"));
	await copyFile(join(repo, "THIRD_PARTY_NOTICES.md"), join(app, "THIRD_PARTY_NOTICES.md"));
	const { version: electronVersion } = await readJson(require.resolve("electron/package.json"));
	await stageRuntimeNotices({ app, cache: join(repo, "dist", "legal-cache"), platform, electronVersion });
	const staged = new Set();
	async function copyDependencies(dependencies) {
		for (const name of Object.keys(dependencies ?? {})) {
			if (staged.has(name)) continue;
			if (name === "@lydell/node-pty") {
				await stagePty(join(app, "node_modules", "@lydell"), dependencies[name]);
				staged.add(name);
				continue;
			}
			if (!/^@freehandts\/[a-z-]+$/.test(name)) throw new Error(`Desktop packaging needs a runtime copy rule for ${name}.`);
			const source = join(repo, "packages", basename(name));
			const dependency = await readJson(join(source, "package.json"));
			if (dependency.name !== name) throw new Error(`Workspace package name mismatch for ${name}.`);
			const destination = join(app, "node_modules", name);
			await mkdir(destination, { recursive: true });
			await copyFile(join(source, "package.json"), join(destination, "package.json"));
			await copyFile(join(source, "LICENSE"), join(destination, "LICENSE"));
			if (name === "@freehandts/core") {
				await copyFile(join(source, "THIRD_PARTY_NOTICES.md"), join(destination, "THIRD_PARTY_NOTICES.md"));
			}
			await copyDist(source, destination);
			staged.add(name);
			await copyDependencies(dependency.dependencies);
			for (const optionalName of Object.keys(dependency.optionalDependencies ?? {})) {
				if (optionalName === "google-auth-library" && !staged.has(optionalName)) {
					await stageExternalDependencyClosure(optionalName, join(app, "node_modules"), staged);
				}
			}
		}
	}
	await copyDependencies(dependencies);
}

async function stageExternalDependencyClosure(rootName, nodeModulesDir, staged) {
	const lock = await readJson(join(repo, "package-lock.json"));
	const queue = [rootName];
	while (queue.length > 0) {
		const pkgName = queue.shift();
		if (staged.has(pkgName)) continue;
		const lockKey = `node_modules/${pkgName}`;
		const pin = lock.packages?.[lockKey];
		if (!pin?.version) {
			throw new Error(`Missing lockfile entry for runtime dependency ${pkgName}.`);
		}
		const source = join(repo, "node_modules", pkgName);
		const pkgManifest = await readJson(join(source, "package.json"));
		if (pkgManifest.name !== pkgName || pkgManifest.version !== pin.version) {
			throw new Error(`Version mismatch staging ${pkgName}: expected ${pin.version}, found ${pkgManifest.version}.`);
		}
		const destination = join(nodeModulesDir, pkgName);
		await mkdir(dirname(destination), { recursive: true });
		await cp(source, destination, {
			recursive: true,
			filter: (entryPath) => basename(entryPath) !== "node_modules",
		});
		staged.add(pkgName);
		for (const depName of Object.keys(pkgManifest.dependencies ?? {})) {
			if (!staged.has(depName)) queue.push(depName);
		}
	}
}

async function stagePty(destination, version) {
	const wrapper = dirname(require.resolve("@lydell/node-pty"));
	const variant = `node-pty-${target}`;
	const name = `@lydell/${variant}`;
	const wrapperManifest = await readJson(join(wrapper, "package.json"));
	if (wrapperManifest.version !== version || wrapperManifest.optionalDependencies[name] !== version) {
		throw new Error(`Desktop PTY version mismatch for ${target}.`);
	}
	await mkdir(destination, { recursive: true });
	await cp(wrapper, join(destination, "node-pty"), { recursive: true, filter: (path) => basename(path) !== "node_modules" });
	const staged = join(destination, variant);
	if (target === `${process.platform}-${process.arch}`) {
		const source = dirname(dirname(require.resolve(name)));
		await cp(source, staged, { recursive: true, filter: (path) => !path.endsWith(".pdb") });
	} else {
		const lock = await readJson(join(repo, "package-lock.json"));
		const pin = lock.packages[`node_modules/${name}`];
		if (!pin || pin.version !== version || !pin.integrity?.startsWith("sha512-")) throw new Error(`No locked PTY binary for ${target}.`);
		const response = await fetch(pin.resolved);
		if (!response.ok) throw new Error(`Could not fetch ${name} (${response.status}).`);
		const bytes = Buffer.from(await response.arrayBuffer());
		if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== pin.integrity) {
			throw new Error(`Desktop PTY archive integrity mismatch for ${target}.`);
		}
		const tarball = join(work, `${variant}.tgz`);
		await writeFile(tarball, bytes);
		await mkdir(staged);
		run(tar, ["-xf", tarball, "-C", staged, "--strip-components", "1", "--exclude", "*.pdb"]);
	}
	const binaryManifest = await readJson(join(staged, "package.json"));
	if (binaryManifest.name !== name || binaryManifest.version !== version || !binaryManifest.os.includes(platform) || !binaryManifest.cpu.includes(arch)) {
		throw new Error(`Wrong PTY package staged for ${target}.`);
	}
	const prebuild = join(staged, "prebuilds", target);
	const assets = platform === "win32"
		? ["conpty.node", "conpty_console_list.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"]
		: platform === "darwin" ? ["pty.node", "spawn-helper"] : ["pty.node"];
	for (const path of [join(staged, "LICENSE"), join(destination, "node-pty", "LICENSE"), ...assets.map((asset) => join(prebuild, asset))]) {
		if (!(await stat(path)).size) throw new Error(`Desktop PTY asset is empty: ${path}.`);
	}
	if (platform === "darwin") await chmod(join(prebuild, "spawn-helper"), 0o755);
}

async function copyDist(source, destination) {
	await cp(join(source, "dist"), join(destination, "dist"), {
		recursive: true,
		filter: (path) => !path.endsWith(".map") && !path.endsWith(".d.ts"),
	});
}

async function zipWindows(runtime, artifact) {
	const original = join(runtime, "electron.exe");
	const exe = NtExecutable.from(await readFile(original), { ignoreCert: true });
	const resources = NtExecutableResource.from(exe);
	const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
	if (!groups.length) throw new Error("Electron has no application icon group.");
	const ico = Data.IconFile.from(await readFile(join(desktop, "assets", "app-icon.ico")));
	for (const group of groups) {
		Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, ico.icons.map(({ data }) => data));
	}
	const executableName = `${productName}.exe`;
	for (const info of Resource.VersionInfo.fromEntries(resources.entries)) {
		for (const locale of info.getAllLanguagesForStringValues()) {
			info.setProductVersion(version, locale.lang);
			info.setStringValues(locale, {
				ProductName: productName, FileDescription: productName, CompanyName: "FreeHandTS contributors",
				OriginalFilename: executableName, InternalName: executableName,
			});
		}
		info.outputToResourceEntries(resources.entries);
	}
	resources.outputResource(exe);
	// The resource editor adjusts section sizes but leaves this PE aggregate at its original value.
	const initializedData = 0x40; // IMAGE_SCN_CNT_INITIALIZED_DATA
	exe.newHeader.optionalHeader.sizeOfInitializedData = exe.getAllSections()
		.filter(({ info }) => (info.characteristics & initializedData) !== 0)
		.reduce((size, { info }) => size + info.sizeOfRawData, 0);
	await writeFile(join(runtime, executableName), Buffer.from(exe.generate()));
	await rm(original);
	const launcher = [
		"@echo off", "setlocal DisableDelayedExpansion", 'set "ELECTRON_RUN_AS_NODE=1"', 'set "ELECTRON_NO_ATTACH_CONSOLE="',
		`"%~dp0${productName}.exe" "%~dp0resources\\app\\node_modules\\@freehandts\\cli\\dist\\bin.js" %*`,
		"exit /b %errorlevel%", "",
	].join("\r\n");
	for (const command of [slug, shortCommand]) await writeFile(join(runtime, command + ".cmd"), launcher);
	await rename(runtime, join(work, productName));
	if (process.platform === "win32") run(tar, ["-a", "-cf", artifact, productName], work);
	else run("zip", ["-q", "-r", artifact, productName], work);
}

async function makeDmg(runtime, bundle, artifact) {
	const contents = join(bundle, "Contents");
	const plist = join(contents, "Info.plist");
	for (const [key, value] of Object.entries({
		CFBundleDisplayName: productName,
		CFBundleName: productName,
		CFBundleIdentifier: appId,
		CFBundleExecutable: productName,
		CFBundleIconFile: "freehandts.icns",
		CFBundleShortVersionString: version,
		CFBundleVersion: version,
	})) run("plutil", ["-replace", key, "-string", value, plist]);
	run("plutil", ["-remove", "ElectronAsarIntegrity", plist]);
	await copyFile(join(desktop, "assets", "app-icon.icns"), join(contents, "Resources", "freehandts.icns"));
	await rename(join(contents, "MacOS", "Electron"), join(contents, "MacOS", productName));
	// Keep Contents/MacOS/FreeHandTS (Mach-O GUI binary) distinct from the CLI launcher on case-insensitive APFS.
	await writeTerminalLauncher(join(contents, "MacOS"), productName, "../Resources", shortCommand);
	await mkdir(join(contents, "Resources", "bin"), { recursive: true });
	await symlink("../../MacOS/" + shortCommand, join(contents, "Resources", "bin", slug));
	await symlink("../../MacOS/" + shortCommand, join(contents, "Resources", "bin", shortCommand));
	for (const license of ["LICENSE", "LICENSES.chromium.html"]) {
		await copyFile(join(runtime, license), join(contents, "Resources", license));
	}
	const volume = join(work, "volume");
	await mkdir(volume);
	await rename(bundle, join(volume, `${productName}.app`));
	await symlink("/Applications", join(volume, "Applications"));
	run("hdiutil", ["create", "-quiet", "-format", "UDZO", "-fs", "HFS+", "-volname", productName, "-srcfolder", volume, artifact]);
}

async function makeDeb(runtime, artifact) {
	const root = join(work, "deb");
	const debian = join(root, "DEBIAN");
	const installed = join(root, "opt", slug);
	const bin = join(root, "usr", "bin");
	const applications = join(root, "usr", "share", "applications");
	const documentation = join(root, "usr", "share", "doc", slug);
	await mkdir(documentation, { recursive: true });
	const projectLicense = await readFile(join(repo, "LICENSE"), "utf8");
	const thirdPartyNotices = await readFile(join(repo, "THIRD_PARTY_NOTICES.md"), "utf8");
	await writeFile(join(documentation, "copyright"), [
		"FreeHandTS — https://github.com/dancvv/freehand-ts",
		"Upstream — https://github.com/microsoft/FreeHand",
		projectLicense, thirdPartyNotices,
		"Installed component licenses: /opt/freehandts/LICENSE, /opt/freehandts/LICENSES.chromium.html and /opt/freehandts/resources/app/licenses/",
		"",
	].join("\n\n"));
	const icons = join(root, "usr", "share", "icons", "hicolor", "512x512", "apps");
	await mkdir(icons, { recursive: true });
	await copyFile(join(desktop, "assets", "app-icon.png"), join(icons, `${slug}.png`));
	for (const path of [dirname(installed), debian, bin, applications]) await mkdir(path, { recursive: true });
	await rename(runtime, installed);
	const gui = slug + "-desktop";
	await rename(join(installed, "electron"), join(installed, gui));
	await writeTerminalLauncher(installed, gui, "resources");
	await chmod(join(installed, "chrome-sandbox"), 0o4755);
	await symlink(`/opt/${slug}/${slug}`, join(bin, slug));
	await symlink(slug, join(bin, shortCommand));
	await symlink(slug, join(bin, `${slug}-cli`));
	await symlink(`/opt/${slug}/${gui}`, join(bin, gui));
	await writeFile(join(applications, `${slug}.desktop`), [
		"[Desktop Entry]", `Name=${productName}`, `Exec=/usr/bin/${gui}`, `Icon=${slug}`, "Type=Application", "Terminal=false", "Categories=Development;", "",
	].join("\n"));
	await writeFile(join(debian, "control"), [
		`Package: ${slug}`, `Version: ${version}`, "Architecture: amd64", "Section: devel", "Priority: optional",
		"Maintainer: FreeHandTS contributors",
		"Depends: libasound2t64 | libasound2, libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libatk1.0-0t64 | libatk1.0-0, libc6, libcairo2, libcups2t64 | libcups2, libdbus-1-3, libdrm2, libexpat1, libgbm1, libglib2.0-0t64 | libglib2.0-0, libgtk-3-0t64 | libgtk-3-0, libnspr4, libnss3, libpango-1.0-0, libudev1, libx11-6, libxcb1, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2",
		"Recommends: bubblewrap", "Description: FreeHandTS agent desktop client", "",
	].join("\n"));
	if (process.platform === "linux") {
		run("dpkg-deb", ["--root-owner-group", "-Zgzip", "--build", root, artifact]);
		return;
	}
	await writeFile(join(work, "debian-binary"), "2.0\n");
	for (const [archive, path, entries] of [["control.tar.gz", debian, ["."]], ["data.tar.gz", root, ["opt", "usr"]]]) {
		run("tar", [
			"--format=ustar", "--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root",
			"-czf", join(work, archive), "-C", path, ...entries,
		]);
	}
	// Debian expects short ar member names without a linker index.
	run("ar", ["-qcST", artifact, "debian-binary", "control.tar.gz", "data.tar.gz"], work);
}

async function writeTerminalLauncher(directory, executable, resources, launcherName = slug) {
	if (executable.toLowerCase() === launcherName.toLowerCase()) {
		throw new Error(`CLI launcher ${launcherName} collides with GUI binary ${executable} on case-insensitive filesystems.`);
	}
	await writeFile(join(directory, launcherName), [
		"#!/bin/sh",
		'launcher=$0',
		'while [ -L "$launcher" ]; do',
		'  target=$(readlink "$launcher") || exit 1',
		'  case $target in',
		'    /*) launcher=$target ;;',
		'    *) launcher=$(dirname -- "$launcher")/$target ;;',
		'  esac',
		'done',
		'here=$(CDPATH= cd -- "$(dirname -- "$launcher")" && pwd) || exit 1',
		`ELECTRON_RUN_AS_NODE=1 exec "$here/${executable}" "$here/${resources}/app/node_modules/@freehandts/cli/dist/bin.js" "$@"`, "",
	].join("\n"), { mode: 0o755 });
}

function readJson(path) {
	return readFile(path, "utf8").then(JSON.parse);
}

async function sha256(path) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

function run(command, args, cwd = repo) {
	const result = spawnSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${command} exited with ${result.signal ?? result.status}.`);
}
