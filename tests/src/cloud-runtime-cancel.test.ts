import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cloudConnection } from "@freehandts/core/cloud-presets";

test(
	"standalone runtime cancels a pending ADC exchange without a crash or a model request",
	{
		skip: process.platform === "win32" && "SIGINT delivery requires a POSIX process",
		timeout: 25_000,
	},
	async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "fht-standalone-adc-"));
		const session = join(dir, "session");
		mkdirSync(session);
		t.after(() => rmSync(dir, { force: true, recursive: true }));
		const bundle = join(dir, "freehandts-runtime.mjs");
		copyFileSync(new URL("../../dist/freehandts-runtime.mjs", import.meta.url), bundle);
		const server = createServer();
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => {
			server.closeAllConnections();
			server.close();
		});
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const subject = join(dir, "subject");
		const adc = join(dir, "credentials.json");
		writeFileSync(subject, "local-fixture");
		writeFileSync(
			adc,
			JSON.stringify({
				type: "external_account",
				audience: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/test/providers/test",
				subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
				token_url: `http://127.0.0.1:${address.port}/token`,
				credential_source: { file: subject },
			}),
		);
		writeFileSync(
			join(session, "config.json"),
			JSON.stringify({
				...cloudConnection("vertex", { project: "team-dev" }).config,
				workdir: dir,
			}),
		);
		writeFileSync(join(session, "task.md"), "Cancel before the request is authorized.");
		const child = spawn(process.execPath, [bundle], {
			cwd: dir,
			stdio: ["ignore", "ignore", "pipe"],
			env: {
				PATH: process.env["PATH"],
				HOME: dir,
				FREEHANDTS_HOME: dir,
				FREEHANDTS_SESSION: session,
				GOOGLE_APPLICATION_CREDENTIALS: adc,
				NO_PROXY: "*",
				FREEHANDTS_NO_SYSTEM_PROXY: "1",
			},
		});
		t.after(() => child.kill("SIGKILL"));
		let stderr = "";
		child.stderr.on("data", (data: Buffer) => {
			stderr += data.toString();
		});
		let requests = 0;
		const socketClosed = new Promise<void>((resolve) =>
			server.on("request", (req, res) => {
				requests++;
				assert.equal(req.url, "/token");
				req.resume();
				res.once("close", resolve);
				child.kill("SIGINT");
			}),
		);
		const [code] = await once(child, "exit");
		assert.equal(code, 130, stderr);
		assert.equal(requests, 1);
		await socketClosed;
	},
);
