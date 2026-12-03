import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { markdownProjectFile } from "../dist/project-file-path.js";
import { readProjectPreview } from "../dist/project-file-preview.js";

test("project previews are limited to bounded text and declared raster files in the selected project", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "freehand-preview-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const project = join(dir, "project");
	await mkdir(project);
	const outside = join(dir, "outside.txt");
	const pdf = join(project, "ignored.pdf");
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVu8AAAAASUVORK5CYII=", "base64");
	await Promise.all([
		writeFile(outside, "outside"),
		writeFile(join(project, "notes report.txt"), "Cedar measurements\n"),
		writeFile(join(project, "large.txt"), Buffer.alloc(128 * 1024 + 1)),
		writeFile(join(project, "broken.png"), "<svg onload='nope'/>"),
		writeFile(join(project, "unsafe.html"), "<script>nope</script>"),
		writeFile(join(project, "image.png"), png),
		writeFile(join(project, "bytes.txt"), Buffer.from([0xc2, 0xc2])),
		writeFile(pdf, "not a preview type"),
	]);
	const preview = (path) => readProjectPreview({ sessionId: "current", path }, (id) => {
		assert.equal(id, "current");
		return project;
	});
	assert.deepEqual(await preview("./notes report.txt"), { kind: "text", text: "Cedar measurements\n" });
	assert.deepEqual(await preview("image.png"), { kind: "image", dataUrl: "data:image/png;base64," + png.toString("base64") });
	assert.equal(markdownProjectFile("./notes%20report.txt"), "notes report.txt");
	for (const target of [
		"../outside.txt", "foo/../../outside.txt", "/outside.txt", "C:/outside.txt",
		"\\outside.txt", "data:image/png;base64,AA", "https://example.invalid/x.png",
		"javascript:0", ".git/config", ".ssh/key.txt", "x.txt#tail",
	]) {
		assert.equal(markdownProjectFile(target), null);
		await assert.rejects(preview(target), /inside the current project/);
	}
	assert.equal(markdownProjectFile("%2e%2e%2foutside.txt"), null);
	assert.equal(markdownProjectFile("%"), null);
	await assert.rejects(preview("large.txt"), /too large/);
	await assert.rejects(preview("broken.png"), /does not match/);
	await assert.rejects(preview("unsafe.html"), /no in-app preview/);
	await assert.rejects(preview("ignored.pdf"), /no in-app preview/);
	await assert.rejects(preview("bytes.txt"), /does not contain UTF-8/);
	await link(outside, join(project, "hard.txt"));
	await assert.rejects(preview("hard.txt"), /inside the current project/);
	if (process.platform !== "win32") {
		await symlink(outside, join(project, "link.txt"));
		await symlink(dir, join(project, "parent"));
		await assert.rejects(preview("link.txt"), /inside the current project/);
		await assert.rejects(preview("parent/outside.txt"), /inside the current project/);
	}
});
