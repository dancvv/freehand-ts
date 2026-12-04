import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const asset = (name) => readFile(new URL(`../assets/${name}`, import.meta.url));

export async function verifyInstalledIcon(platform, executable) {
	const directory = dirname(executable);
	if (platform === "darwin") {
		const contents = dirname(directory);
		const name = execFileSync("plutil", ["-extract", "CFBundleIconFile", "raw", join(contents, "Info.plist")], { encoding: "utf8" }).trim();
		assert.equal(name, "freehand-ts.icns");
		assert.ok((await readFile(join(contents, "Resources", name))).equals(await asset("app-icon.icns")));
	} else if (platform === "linux") {
		const share = join(directory, "..", "..", "usr", "share");
		assert.match(await readFile(join(share, "applications", "freehand-ts.desktop"), "utf8"), /^Icon=freehand-ts$/m);
		const installed = await readFile(join(share, "icons", "hicolor", "512x512", "apps", "freehand-ts.png"));
		assert.ok(installed.equals(await asset("app-icon.png")));
	} else if (platform === "win32") {
		const { Data, NtExecutable, NtExecutableResource, Resource } = await import("resedit");
		const exe = NtExecutable.from(await readFile(executable), { ignoreCert: true });
		const { entries } = NtExecutableResource.from(exe);
		const expected = Data.IconFile.from(await asset("app-icon.ico")).icons.map(({ data }) => data);
		const groups = Resource.IconGroupEntry.fromEntries(entries);
		assert.ok(groups.length);
		for (const group of groups) {
			const icons = group.getIconItemsFromEntries(entries);
			assert.equal(icons.length, expected.length);
			for (const [i, icon] of icons.entries()) {
				assert.ok(icon.isRaw() && expected[i].isRaw());
				assert.ok(Buffer.from(icon.bin).equals(Buffer.from(expected[i].bin)), `Executable icon ${i}`);
			}
		}
	} else {
		throw new Error(`Unsupported desktop target: ${platform}`);
	}
}
