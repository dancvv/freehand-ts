import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HtmlPreviewServer } from "../dist/html-preview-server.js";

function rawGet(port, path, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port, path, method: "GET", headers },
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			},
		);
		req.on("error", reject);
		req.end();
	});
}

test("HtmlPreviewServer serves relative assets under grant and enforces sandbox, host, dotfile, traversal, symlink, and type limits", async () => {
	const root = await mkdtemp(join(tmpdir(), "freehand-html-preview-"));
	const previewDir = join(root, "site");
	const assetsDir = join(previewDir, "assets");
	const secretPath = join(root, "secret.txt");
	const server = new HtmlPreviewServer();
	try {
		await mkdir(assetsDir, { recursive: true });
		await writeFile(join(previewDir, "index.html"), "<!doctype html><link rel='stylesheet' href='assets/style.css'><script src='assets/app.js'></script>");
		await writeFile(join(assetsDir, "style.css"), "body { color: #224466; }");
		await writeFile(join(assetsDir, "app.js"), "console.log('ok');");
		await writeFile(join(previewDir, ".env"), "SECRET=1");
		await writeFile(join(previewDir, "notes.txt"), "not an allowed web asset");
		await writeFile(secretPath, "OUTSIDE_SECRET");
		if (process.platform !== "win32") {
			await symlink(secretPath, join(previewDir, "escape.js"));
		}

		const urlStr = await server.mintUrl(join(previewDir, "index.html"));
		const url = new URL(urlStr);
		const port = Number(url.port);
		const grant = url.pathname.split("/")[1];
		assert.ok(port > 0);
		assert.ok(grant && grant.length >= 20);

		const htmlRes = await rawGet(port, `/${grant}/index.html`);
		assert.equal(htmlRes.status, 200);
		assert.match(String(htmlRes.headers["content-type"]), /^text\/html/);
		assert.match(String(htmlRes.headers["content-security-policy"]), /^sandbox allow-scripts; default-src 'none';/);
		assert.equal(htmlRes.headers["cache-control"], "no-store");
		assert.equal(htmlRes.headers["x-content-type-options"], "nosniff");

		const cssRes = await rawGet(port, `/${grant}/assets/style.css`);
		assert.equal(cssRes.status, 200);
		assert.equal(cssRes.body, "body { color: #224466; }");

		const jsRes = await rawGet(port, `/${grant}/assets/app.js`);
		assert.equal(jsRes.status, 200);
		assert.match(String(jsRes.headers["content-type"]), /^text\/javascript/);

		// Wrong Host header rejected (DNS rebinding guard)
		const badHost = await rawGet(port, `/${grant}/index.html`, { Host: "evil.example:80" });
		assert.equal(badHost.status, 403);

		// Hidden dotfiles rejected
		const dotfile = await rawGet(port, `/${grant}/.env`);
		assert.equal(dotfile.status, 404);

		// Traversal rejected
		const traversal = await rawGet(port, `/${grant}/%2e%2e/secret.txt`);
		assert.equal(traversal.status, 404);

		// Unknown extension rejected
		const disallowedExt = await rawGet(port, `/${grant}/notes.txt`);
		assert.equal(disallowedExt.status, 404);

		// Unknown grant rejected
		const badGrant = await rawGet(port, "/invalid-grant-token/index.html");
		assert.equal(badGrant.status, 404);

		// Escaping symlink rejected
		if (process.platform !== "win32") {
			const symlinkRes = await rawGet(port, `/${grant}/escape.js`);
			assert.equal(symlinkRes.status, 404);
		}
	} finally {
		server.close();
		await rm(root, { recursive: true, force: true });
	}
});
