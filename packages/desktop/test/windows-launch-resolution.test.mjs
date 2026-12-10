import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildExternalEditorArgs,
	clearPlanLimitsCache,
	findExternalEditorExecutable,
	openInExternalEditor,
	readChatgptPlanLimits,
	resolveCodexLaunch,
	resolveInstalledNpmPackageJsBin,
} from "@freehandts/host";

test("Windows Codex fixture: never selects .cmd; resolves native codex.exe or installed npm JS entrypoint via Node/Electron-as-Node", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fh-win-codex-fixture-")));
	t.after(async () => {
		clearPlanLimitsCache();
		await rm(root, { recursive: true, force: true });
	});

	const strayBin = join(root, "stray-bin");
	const appData = join(root, "AppData", "Roaming");
	const npmDir = join(appData, "npm");
	const codexPkgDir = join(npmDir, "node_modules", "@openai", "codex");
	const codexBinDir = join(codexPkgDir, "bin");
	const localAppData = join(root, "AppData", "Local");
	const programFiles = join(root, "ProgramFiles");
	const nodeDir = join(programFiles, "nodejs");
	const userProfile = join(root, "UserProfile");

	await Promise.all([
		mkdir(strayBin, { recursive: true }),
		mkdir(codexBinDir, { recursive: true }),
		mkdir(localAppData, { recursive: true }),
		mkdir(nodeDir, { recursive: true }),
		mkdir(userProfile, { recursive: true }),
	]);

	// 1. Stray codex.cmd on PATH without codex.exe or npm package must NEVER be returned
	await writeFile(join(strayBin, "codex.cmd"), "@echo off\r\n");
	const emptyEnv = {
		PATH: strayBin,
		APPDATA: join(root, "empty-appdata"),
		LOCALAPPDATA: join(root, "empty-localappdata"),
		ProgramFiles: join(root, "empty-pf"),
		USERPROFILE: userProfile,
	};
	assert.equal(resolveCodexLaunch(emptyEnv, { platform: "win32", execPath: join(root, "missing-node.exe") }), null);
	clearPlanLimitsCache();
	const missingRes = await readChatgptPlanLimits({
		fresh: true,
		platform: "win32",
		env: emptyEnv,
		execPath: join(root, "missing-node.exe"),
	});
	assert.equal(missingRes.state, "missing");

	// 2. Installed npm package in %APPDATA%\npm with codex.cmd + node_modules/@openai/codex/bin/codex.js
	await writeFile(join(npmDir, "codex.cmd"), "@echo off\r\nnode \"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n");
	await writeFile(
		join(codexPkgDir, "package.json"),
		JSON.stringify({ name: "@openai/codex", version: "0.1.0", bin: { codex: "bin/codex.js" } }),
	);
	const codexJsPath = join(codexBinDir, "codex.js");
	await writeFile(
		codexJsPath,
		`import readline from "node:readline";
if (process.argv[2] !== "app-server") process.exit(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method === "initialize") {
		process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
	} else if (msg.method === "account/read") {
		process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { email: "win-user@example.com", planType: "plus" } } }) + "\\n");
	} else if (msg.method === "account/rateLimits/read") {
		process.stdout.write(JSON.stringify({
			id: msg.id,
			result: {
				rateLimitsByLimitId: {
					codex: {
						planType: "plus",
						primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1796487151 },
						secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1797000000 },
					},
				},
			},
		}) + "\\n");
	}
});
`,
	);
	const fakeNodeExe = join(nodeDir, "node.exe");
	await writeFile(fakeNodeExe, "MZ");

	const npmEnv = {
		PATH: strayBin,
		APPDATA: appData,
		LOCALAPPDATA: localAppData,
		ProgramFiles: programFiles,
		USERPROFILE: userProfile,
	};
	const resolvedViaNodeExe = resolveCodexLaunch(npmEnv, { platform: "win32", execPath: fakeNodeExe });
	assert.ok(resolvedViaNodeExe);
	assert.equal(resolvedViaNodeExe.executable, fakeNodeExe);
	assert.deepEqual(resolvedViaNodeExe.prefixArgs, [await realpath(codexJsPath)]);
	assert.equal(resolvedViaNodeExe.executable.toLowerCase().endsWith(".cmd"), false);

	// 3. Packaged Electron fallback without standalone node.exe uses ELECTRON_RUN_AS_NODE=1
	const fakeElectronExe = join(root, "FreeHandTS.exe");
	await writeFile(fakeElectronExe, "MZ");
	const resolvedViaElectron = resolveCodexLaunch(
		{ ...npmEnv, ProgramFiles: join(root, "no-pf") },
		{ platform: "win32", execPath: fakeElectronExe, isElectron: true },
	);
	assert.ok(resolvedViaElectron);
	assert.equal(resolvedViaElectron.executable, fakeElectronExe);
	assert.deepEqual(resolvedViaElectron.prefixArgs, [await realpath(codexJsPath)]);
	assert.deepEqual(resolvedViaElectron.envOverrides, { ELECTRON_RUN_AS_NODE: "1" });

	// 4. End-to-end execution of Windows npm JS launch plan using current host Node runtime (shell:false, no .cmd)
	clearPlanLimitsCache();
	const e2eRes = await readChatgptPlanLimits({
		fresh: true,
		platform: "win32",
		env: { ...npmEnv, ProgramFiles: join(root, "no-pf") },
		execPath: process.execPath,
		isElectron: false,
	});
	assert.equal(e2eRes.state, "ok");
	assert.equal(e2eRes.account, "win-user@example.com");
	assert.equal(e2eRes.plan, "plus");
	assert.equal(e2eRes.windows.length, 2);
	assert.equal(e2eRes.windows[0].minutes, 300);
	assert.equal(e2eRes.windows[1].minutes, 10080);

	// 5. Native codex.exe beside codex.cmd wins directly over npm JS and .cmd
	const nativeCodexExe = join(strayBin, "codex.exe");
	await writeFile(nativeCodexExe, "MZ");
	const resolvedNative = resolveCodexLaunch(npmEnv, { platform: "win32", execPath: fakeNodeExe });
	assert.ok(resolvedNative);
	assert.equal(resolvedNative.executable, nativeCodexExe);
	assert.deepEqual(resolvedNative.prefixArgs, []);

	// 6. Malicious npm package bin entries (traversal, .cmd, symlink escape) are rejected
	const evilNpmDir = join(root, "evil-npm");
	const evilPkg = join(evilNpmDir, "node_modules", "@openai", "codex");
	await mkdir(join(evilPkg, "bin"), { recursive: true });
	await writeFile(join(root, "outside.js"), "console.log('nope');\n");
	await writeFile(join(evilPkg, "package.json"), JSON.stringify({ bin: { codex: "../../../../outside.js" } }));
	assert.equal(
		resolveInstalledNpmPackageJsBin({ npmDir: evilNpmDir, packageName: "@openai/codex", binName: "codex", platform: "win32" }),
		null,
	);
	await writeFile(join(evilPkg, "bin", "codex.cmd"), "@echo off\r\n");
	await writeFile(join(evilPkg, "package.json"), JSON.stringify({ bin: { codex: "bin/codex.cmd" } }));
	assert.equal(
		resolveInstalledNpmPackageJsBin({ npmDir: evilNpmDir, packageName: "@openai/codex", binName: "codex", platform: "win32" }),
		null,
	);
	await symlink(join(root, "outside.js"), join(evilPkg, "bin", "escape.js"));
	await writeFile(join(evilPkg, "package.json"), JSON.stringify({ bin: { codex: "bin/escape.js" } }));
	assert.equal(
		resolveInstalledNpmPackageJsBin({ npmDir: evilNpmDir, packageName: "@openai/codex", binName: "codex", platform: "win32" }),
		null,
	);
});

test("Windows external editor fixture: resolves default install paths and shim-adjacent native .exe, never .cmd, with direct argv", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fh-win-editor-fixture-")));
	t.after(() => rm(root, { recursive: true, force: true }));

	const workspace = join(root, "workspace");
	const localAppData = join(root, "AppData", "Local");
	const programFiles = join(root, "ProgramFiles");
	const strayPathDir = join(root, "stray-path");
	const userProfile = join(root, "UserProfile");
	await Promise.all([
		mkdir(join(workspace, "src"), { recursive: true }),
		mkdir(localAppData, { recursive: true }),
		mkdir(programFiles, { recursive: true }),
		mkdir(strayPathDir, { recursive: true }),
		mkdir(userProfile, { recursive: true }),
	]);

	// File with shell metacharacters, spaces, quotes, and %VAR% syntax
	const trickyRel = 'src/hello "world" & %TEMP% (1).ts';
	const trickyFile = join(workspace, trickyRel);
	await writeFile(trickyFile, "export const a = 1;\n");

	// 1. Stray .cmd files on PATH with no native .exe must NEVER be selected
	for (const cmd of ["code.cmd", "cursor.cmd", "windsurf.cmd", "zed.cmd"]) {
		await writeFile(join(strayPathDir, cmd), "@echo off\r\n");
	}
	const baseEnv = {
		PATH: strayPathDir,
		LOCALAPPDATA: localAppData,
		ProgramFiles: programFiles,
		USERPROFILE: userProfile,
	};
	for (const editor of ["code", "cursor", "windsurf", "zed"]) {
		assert.equal(findExternalEditorExecutable(editor, baseEnv, "win32"), null);
	}

	// 2. Standard Windows default install paths for all 4 editors
	const codeExe = join(localAppData, "Programs", "Microsoft VS Code", "Code.exe");
	const cursorExe = join(localAppData, "Programs", "cursor", "Cursor.exe");
	const windsurfExe = join(programFiles, "Windsurf", "Windsurf.exe");
	const zedCliExe = join(localAppData, "Programs", "Zed", "cli.exe");
	const zedGuiExe = join(localAppData, "Programs", "Zed", "Zed.exe");
	await Promise.all([
		mkdir(join(localAppData, "Programs", "Microsoft VS Code", "bin"), { recursive: true }),
		mkdir(join(localAppData, "Programs", "cursor", "resources", "app", "bin"), { recursive: true }),
		mkdir(join(programFiles, "Windsurf"), { recursive: true }),
		mkdir(join(localAppData, "Programs", "Zed"), { recursive: true }),
	]);
	await Promise.all([
		writeFile(codeExe, "MZ"),
		writeFile(cursorExe, "MZ"),
		writeFile(windsurfExe, "MZ"),
		writeFile(zedGuiExe, "MZ"),
	]);

	assert.equal(findExternalEditorExecutable("code", baseEnv, "win32"), codeExe);
	assert.equal(findExternalEditorExecutable("cursor", baseEnv, "win32"), cursorExe);
	assert.equal(findExternalEditorExecutable("windsurf", baseEnv, "win32"), windsurfExe);
	assert.equal(findExternalEditorExecutable("zed", baseEnv, "win32"), zedGuiExe);

	// When Zed cli.exe exists beside Zed.exe, cli.exe is preferred
	await writeFile(zedCliExe, "MZ");
	assert.equal(findExternalEditorExecutable("zed", baseEnv, "win32"), zedCliExe);

	// 3. PATH containing `bin\code.cmd` and `resources\app\bin\cursor.cmd` resolves to parent native .exe (never .cmd)
	const customCodeDir = join(root, "CustomVSCode");
	const customCodeBin = join(customCodeDir, "bin");
	const customCodeExe = join(customCodeDir, "Code.exe");
	const customCursorDir = join(root, "CustomCursor");
	const customCursorBin = join(customCursorDir, "resources", "app", "bin");
	const customCursorExe = join(customCursorDir, "Cursor.exe");
	await Promise.all([
		mkdir(customCodeBin, { recursive: true }),
		mkdir(customCursorBin, { recursive: true }),
	]);
	await Promise.all([
		writeFile(join(customCodeBin, "code.cmd"), "@echo off\r\n"),
		writeFile(customCodeExe, "MZ"),
		writeFile(join(customCursorBin, "cursor.cmd"), "@echo off\r\n"),
		writeFile(customCursorExe, "MZ"),
	]);
	const shimPathEnv = {
		PATH: `${customCodeBin};${customCursorBin}`,
		LOCALAPPDATA: join(root, "empty-local"),
		ProgramFiles: join(root, "empty-pf"),
		USERPROFILE: userProfile,
	};
	assert.equal(findExternalEditorExecutable("code", shimPathEnv, "win32"), customCodeExe);
	assert.equal(findExternalEditorExecutable("cursor", shimPathEnv, "win32"), customCursorExe);

	// 4. openInExternalEditor passes filename + line as separate argv entries (never shell strings, never .cmd)
	const launches = [];
	const canonicalTricky = await realpath(trickyFile);
	const canonicalWorkspace = await realpath(workspace);
	for (const editor of ["code", "cursor", "windsurf", "zed"]) {
		await openInExternalEditor({
			editor,
			workspaceRoot: workspace,
			requestedPath: trickyRel,
			line: 17,
			env: baseEnv,
			platform: "win32",
			launcher: (executable, args, cwd) => {
				launches.push({ editor, executable, args, cwd });
			},
		});
	}
	assert.equal(launches.length, 4);
	for (const launch of launches) {
		assert.equal(launch.executable.toLowerCase().endsWith(".exe"), true, `Expected .exe for ${launch.editor}`);
		assert.equal(launch.executable.toLowerCase().endsWith(".cmd"), false);
		assert.equal(launch.cwd, canonicalWorkspace);
	}
	assert.deepEqual(launches[0].args, ["--reuse-window", "--goto", `${canonicalTricky}:17`]);
	assert.deepEqual(launches[1].args, ["--reuse-window", "--goto", `${canonicalTricky}:17`]);
	assert.deepEqual(launches[2].args, ["--reuse-window", "--goto", `${canonicalTricky}:17`]);
	assert.deepEqual(launches[3].args, [`${canonicalTricky}:17`]);

	// Windows drive-letter path argv formatting check
	assert.deepEqual(buildExternalEditorArgs("code", "C:\\Users\\Alice\\My Project\\app.ts", { isFile: true, line: 9 }), [
		"--reuse-window",
		"--goto",
		"C:\\Users\\Alice\\My Project\\app.ts:9",
	]);
	assert.deepEqual(buildExternalEditorArgs("zed", "C:\\Users\\Alice\\My Project\\app.ts", { isFile: true, line: 9 }), [
		"C:\\Users\\Alice\\My Project\\app.ts:9",
	]);
});

test("Windows Zed fixture: ignores generic OtherProgram/cli.exe on PATH and accepts cli.exe only in confirmed Zed installs", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fh-win-zed-cli-fixture-")));
	t.after(() => rm(root, { recursive: true, force: true }));

	const otherProgramDir = join(root, "OtherProgram");
	const otherProgramBin = join(otherProgramDir, "bin");
	const sharedToolsBin = join(root, "Tools", "bin");
	const customZedPathBin = join(root, "PortableTools");
	const customZedInstall = join(root, "CustomRoot", "Zed");
	const customZedShimBin = join(customZedInstall, "bin");
	const localAppData = join(root, "AppData", "Local");
	const programFiles = join(root, "ProgramFiles");
	const userProfile = join(root, "UserProfile");

	await Promise.all([
		mkdir(otherProgramBin, { recursive: true }),
		mkdir(sharedToolsBin, { recursive: true }),
		mkdir(customZedPathBin, { recursive: true }),
		mkdir(customZedShimBin, { recursive: true }),
		mkdir(join(localAppData, "Programs", "Zed"), { recursive: true }),
		mkdir(join(programFiles, "Zed"), { recursive: true }),
		mkdir(userProfile, { recursive: true }),
	]);

	// 1. Generic OtherProgram/cli.exe on PATH MUST NOT be mistaken for Zed
	const otherCliExe = join(otherProgramDir, "cli.exe");
	await writeFile(otherCliExe, "MZ");
	const otherOnlyEnv = {
		PATH: otherProgramDir,
		LOCALAPPDATA: join(root, "empty-local"),
		ProgramFiles: join(root, "empty-pf"),
		USERPROFILE: userProfile,
	};
	assert.equal(findExternalEditorExecutable("zed", otherOnlyEnv, "win32"), null);

	// 2. OtherProgram/bin/zed.cmd with parent OtherProgram/cli.exe (no Zed.exe) MUST NOT resolve cli.exe
	await writeFile(join(otherProgramBin, "zed.cmd"), "@echo off\r\n");
	assert.equal(
		findExternalEditorExecutable("zed", { ...otherOnlyEnv, PATH: otherProgramBin }, "win32"),
		null,
	);

	// 3. Shared PATH bin directory containing BOTH zed.exe and unrelated cli.exe MUST return zed.exe (never cli.exe)
	const sharedZedExe = join(sharedToolsBin, "zed.exe");
	await writeFile(sharedZedExe, "MZ");
	await writeFile(join(sharedToolsBin, "cli.exe"), "MZ");
	assert.equal(
		findExternalEditorExecutable("zed", { ...otherOnlyEnv, PATH: `${otherProgramDir};${sharedToolsBin}` }, "win32"),
		sharedZedExe,
	);

	// 4. OtherProgram/cli.exe BEFORE legitimate default Zed install skips OtherProgram/cli.exe and picks Zed install
	const defaultZedCli = join(localAppData, "Programs", "Zed", "cli.exe");
	const defaultZedGui = join(localAppData, "Programs", "Zed", "Zed.exe");
	await writeFile(defaultZedGui, "MZ");
	await writeFile(defaultZedCli, "MZ");
	assert.equal(
		findExternalEditorExecutable(
			"zed",
			{
				PATH: otherProgramDir,
				LOCALAPPDATA: localAppData,
				ProgramFiles: join(root, "empty-pf"),
				USERPROFILE: userProfile,
			},
			"win32",
		),
		defaultZedCli,
	);

	// 5. OtherProgram/cli.exe BEFORE ProgramFiles\Zed\cli.exe falls through to ProgramFiles\Zed\cli.exe
	const pfZedCli = join(programFiles, "Zed", "cli.exe");
	await writeFile(pfZedCli, "MZ");
	assert.equal(
		findExternalEditorExecutable(
			"zed",
			{
				PATH: otherProgramDir,
				LOCALAPPDATA: join(root, "empty-local"),
				ProgramFiles: programFiles,
				USERPROFILE: userProfile,
			},
			"win32",
		),
		pfZedCli,
	);

	// 6. OtherProgram/cli.exe BEFORE PATH entry with Zed-specific zed.exe resolves zed.exe
	const portableZedExe = join(customZedPathBin, "zed.exe");
	await writeFile(portableZedExe, "MZ");
	assert.equal(
		findExternalEditorExecutable(
			"zed",
			{ ...otherOnlyEnv, PATH: `${otherProgramDir};${customZedPathBin}` },
			"win32",
		),
		portableZedExe,
	);

	// 7. Confirmed Zed installation directory on PATH (...\Zed containing Zed.exe + cli.exe) and its bin\zed.cmd shim resolve cli.exe
	const customZedGui = join(customZedInstall, "Zed.exe");
	const customZedCli = join(customZedInstall, "cli.exe");
	await writeFile(customZedGui, "MZ");
	await writeFile(customZedCli, "MZ");
	await writeFile(join(customZedShimBin, "zed.cmd"), "@echo off\r\n");
	assert.equal(
		findExternalEditorExecutable(
			"zed",
			{ ...otherOnlyEnv, PATH: `${otherProgramDir};${customZedInstall}` },
			"win32",
		),
		customZedCli,
	);
	assert.equal(
		findExternalEditorExecutable(
			"zed",
			{ ...otherOnlyEnv, PATH: `${otherProgramDir};${customZedShimBin}` },
			"win32",
		),
		customZedCli,
	);
});

test("macOS and Linux regressions: PATH resolution skips directories/non-executables and spawns direct argv safely", async (t) => {
	if (process.platform === "win32") return;
	const root = await realpath(await mkdtemp(join(tmpdir(), "fh-posix-launch-reg-")));
	t.after(() => rm(root, { recursive: true, force: true }));

	const badBin = join(root, "bad-bin");
	const goodBin = join(root, "good-bin");
	const workspace = join(root, "workspace");
	await Promise.all([
		mkdir(join(badBin, "codex"), { recursive: true }), // directory named "codex" must be skipped
		mkdir(join(badBin, "code"), { recursive: true }),  // directory named "code" must be skipped
		mkdir(goodBin, { recursive: true }),
		mkdir(workspace, { recursive: true }),
	]);
	// Non-executable file on PATH must be skipped
	await writeFile(join(badBin, "cursor"), "#!/bin/sh\nexit 0\n");
	await chmod(join(badBin, "cursor"), 0o644);

	// Valid executable files in goodBin
	const codexBin = join(goodBin, "codex");
	const codeBin = join(goodBin, "code");
	const cursorBin = join(goodBin, "cursor");
	const windsurfBin = join(goodBin, "windsurf");
	const zedBin = join(goodBin, "zed");
	for (const bin of [codexBin, codeBin, cursorBin, windsurfBin, zedBin]) {
		await writeFile(bin, "#!/bin/sh\nexit 0\n");
		await chmod(bin, 0o755);
	}

	const posixEnv = { PATH: `${badBin}:${goodBin}` };
	for (const plat of ["darwin", "linux"]) {
		const codex = resolveCodexLaunch(posixEnv, { platform: plat, execPath: join(root, "none") });
		assert.deepEqual(codex, { executable: codexBin, prefixArgs: [] });
		assert.equal(findExternalEditorExecutable("code", posixEnv, plat), codeBin);
		assert.equal(findExternalEditorExecutable("cursor", posixEnv, plat), cursorBin);
		assert.equal(findExternalEditorExecutable("windsurf", posixEnv, plat), windsurfBin);
		assert.equal(findExternalEditorExecutable("zed", posixEnv, plat), zedBin);
	}

	// Real host spawn verification with shell metacharacters in filename
	const targetFile = join(workspace, `space 'quote' $(uname).ts`);
	await writeFile(targetFile, "export const ok = true;\n");
	const argvCapture = join(root, "captured-argv.json");
	await writeFile(
		codeBin,
		`#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(argvCapture)}, JSON.stringify(process.argv.slice(2)));
`,
	);
	await chmod(codeBin, 0o755);
	await openInExternalEditor({
		editor: "code",
		workspaceRoot: workspace,
		requestedPath: `space 'quote' $(uname).ts`,
		line: 5,
		env: posixEnv,
	});
	// Wait briefly for detached child to write captured argv
	const deadline = Date.now() + 5_000;
	let captured = null;
	while (Date.now() < deadline) {
		try {
			const { readFile } = await import("node:fs/promises");
			captured = JSON.parse(await readFile(argvCapture, "utf8"));
			break;
		} catch {
			await new Promise((r) => setTimeout(r, 30));
		}
	}
	assert.deepEqual(captured, ["--reuse-window", "--goto", `${await realpath(targetFile)}:5`]);
});
