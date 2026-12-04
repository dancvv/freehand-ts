import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Data } from "resedit";

const assets = fileURLToPath(new URL(".", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "freehand-icons-"));
try {
	const iconset = join(scratch, "freehand.iconset");
	await mkdir(iconset);
	const frame = (size) => join(scratch, `${size}.png`);
	for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
		execFileSync("rsvg-convert", ["--width", String(size), "--height", String(size),
			"--output", frame(size), join(assets, "app-icon.svg")]);
	}
	await copyFile(frame(512), join(assets, "app-icon.png"));
	await copyFile(frame(64), join(assets, "app-mark.png"));
	for (const size of [16, 32, 128, 256, 512]) {
		await copyFile(frame(size), join(iconset, `icon_${size}x${size}.png`));
		await copyFile(frame(size * 2), join(iconset, `icon_${size}x${size}@2x.png`));
	}
	execFileSync("iconutil", ["-c", "icns", "-o", join(assets, "app-icon.icns"), iconset]);
	const icon = new Data.IconFile();
	for (const size of [16, 24, 32, 48, 64, 128, 256]) {
		const png = await readFile(frame(size));
		icon.icons.push({ planes: 1, data: Data.RawIconItem.from(png, size, size, 32) });
	}
	await writeFile(join(assets, "app-icon.ico"), Buffer.from(icon.generate()));
} finally {
	await rm(scratch, { recursive: true, force: true });
}
