import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const repo = resolve(desktop, "../..");

export async function verifyInstalledNotices(app, platform, arch) {
	const creditsRoot = platform === "darwin" ? dirname(app) : dirname(dirname(app));
	const electron = await readFile(join(creditsRoot, "LICENSE"), "utf8");
	assert.match(electron, /Copyright \(c\) Electron contributors/);
	const chromium = await readFile(join(creditsRoot, "LICENSES.chromium.html"), "utf8");
	for (const marker of ["ffmpeg", "Node.js", "GNU LESSER GENERAL PUBLIC LICENSE", "Mozilla Public License"]) {
		assert.ok(chromium.includes(marker), "Missing Electron credit for " + marker);
	}

	const copies = [
		["LICENSE", join(repo, "LICENSE")],
		["THIRD_PARTY_NOTICES.md", join(repo, "THIRD_PARTY_NOTICES.md")],
		["node_modules/@freehandts/core/THIRD_PARTY_NOTICES.md", join(repo, "packages/core/THIRD_PARTY_NOTICES.md")],
		["dist/marked-LICENSE.txt", join(repo, "node_modules/marked/LICENSE")],
		["dist/temml-LICENSE.txt", join(repo, "node_modules/temml/LICENSE")],
		["dist/Temml-Local.css", join(repo, "node_modules/temml/dist/Temml-Local.css")],
		["dist/Temml.woff2", join(repo, "node_modules/temml/dist/Temml.woff2")],
		["dist/xterm-LICENSE.txt", join(repo, "node_modules/@xterm/xterm/LICENSE")],
		["dist/xterm-addon-fit-LICENSE.txt", join(repo, "node_modules/@xterm/addon-fit/LICENSE")],
		["node_modules/@lydell/node-pty/LICENSE", join(repo, "node_modules/@lydell/node-pty/LICENSE")],
		["node_modules/google-auth-library/LICENSE", join(repo, "node_modules/google-auth-library/LICENSE")],
	];
	for (const workspace of ["core", "host", "cli", "sdk"]) {
		copies.push([`node_modules/@freehandts/${workspace}/LICENSE`, join(repo, "packages", workspace, "LICENSE")]);
	}
	const supplemental = ["node-addon-api.LICENSE", "ffmpeg/README.md", "ffmpeg/electron.patch"];
	if (platform === "darwin") supplemental.push("darwin/Mantle.LICENSE", "darwin/ReactiveObjC.LICENSE");
	if (platform === "win32") supplemental.push("win32/ConPTY.LICENSE", "win32/ConPTY.NOTICE.md");
	for (const file of supplemental) copies.push([join("licenses", file), join(desktop, "licenses", file)]);
	for (const [installed, original] of copies) {
		assert.deepEqual(await readFile(join(app, installed)), await readFile(original), installed);
	}
	const native = await readFile(join(app, "node_modules/@lydell", `node-pty-${platform}-${arch}`, "LICENSE"), "utf8");
	for (const holder of ["Christopher Jeffrey", "Daniel Imms", "Microsoft Corporation"]) assert.ok(native.includes(holder), holder);

	const archive = gunzipSync(await readFile(join(app, "licenses/ffmpeg/chromium-ffmpeg.tar.gz")));
	assert.ok(archive.subarray(0, 1024).includes("comment=9db86ce5b5b454dfc96c435f9f0723012980c37f"), "Wrong FFmpeg source revision");
	for (const member of ["COPYING.LGPLv2.1", "BUILD.gn", "libavcodec/avcodec.c", "chromium/config/Chrome/"]) {
		assert.ok(archive.includes(Buffer.from("ffmpeg/" + member)), "Missing FFmpeg source " + member);
	}
}
