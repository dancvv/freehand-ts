import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const notices = fileURLToPath(new URL("./licenses/", import.meta.url));
const revision = "9db86ce5b5b454dfc96c435f9f0723012980c37f";
const upstream = "https://chromium.googlesource.com/chromium/third_party/ffmpeg.git";

export async function stageRuntimeNotices({ app, cache, platform, electronVersion }) {
	if (electronVersion !== "45.6.0") {
		throw new Error("Review the pinned Electron dependency sources and platform notices for " + electronVersion);
	}

	const destination = join(app, "licenses");
	await cp(join(notices, "ffmpeg"), join(destination, "ffmpeg"), { recursive: true });
	await copyFile(join(notices, "node-addon-api.LICENSE"), join(destination, "node-addon-api.LICENSE"));
	if (platform === "win32" || platform === "darwin") {
		await cp(join(notices, platform), join(destination, platform), { recursive: true });
	}

	// Keep Git objects so the same commit can be exported offline on every platform.
	// A private fetch directory also lets simultaneous targets populate a shared cache.
	const repository = join(cache, revision + ".git");
	if (!existsSync(repository)) {
		await mkdir(cache, { recursive: true });
		const temporary = await mkdtemp(join(cache, "ffmpeg-"));
		try {
			git("init", "--bare", temporary);
			git("-C", temporary, "fetch", "--no-tags", "--depth=1", upstream, revision + ":refs/heads/source");
			try {
				await rename(temporary, repository);
			} catch (error) {
				if (!existsSync(repository)) throw error;
			}
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
	}
	const archive = join(destination, "ffmpeg", "chromium-ffmpeg.tar.gz");
	git("-C", repository, "-c", "core.autocrlf=false", "archive", "--format=tar.gz", "--prefix=ffmpeg/", "--output", archive, revision);
}

function git(...args) {
	execFileSync("git", args, { stdio: "inherit" });
}
