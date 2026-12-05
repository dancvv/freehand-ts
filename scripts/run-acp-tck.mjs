import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--cli-bin")) {
	console.error("Usage: node scripts/run-acp-tck.mjs [--cli-bin PATH]");
	process.exit(2);
}
const cli = args[1] ? resolve(args[1]) : fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const command = /\.[cm]?js$/.test(cli) ? [process.execPath, cli] : [cli];
const root = mkdtempSync(join(tmpdir(), "fht-acp-tck-"));
const home = join(root, "freehandts");
const cwd = join(root, "agent-cwd");
const reportPath = join(root, "report.json");
const marker = "SLOW_CANCEL_PROMPT";
let callSequence = 0;
const server = createServer(async (req, res) => {
	try {
		if (req.method === "GET") {
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.1" }] }));
			return;
		}
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const input = body.input ?? [];
		const userIndex = input.findLastIndex((item) => item.role === "user");
		const user = JSON.stringify(input[userIndex]?.content ?? "");
		const text = user.split("</context>").at(-1);
		const tool = /\b(bash|tool)\b/i.test(text) && !input.slice(userIndex + 1).some((item) => item.type === "function_call_output");
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
		if (text.includes(marker)) {
			send({ type: "response.output_text.delta", delta: "Starting slow response." });
			const timer = setInterval(() => send({ type: "response.output_text.delta", delta: "." }), 200);
			res.once("close", () => clearInterval(timer));
			return;
		}
		const output = tool
			? [{ type: "function_call", call_id: `call_fixture_${++callSequence}`, name: "bash", arguments: JSON.stringify({ command: "printf 'first\\n'; sleep 0.2; printf 'second\\n'" }) }]
			: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello from the ACP fixture." }] }];
		if (!tool) {
			send({ type: "response.output_text.delta", delta: "Hello from " });
			send({ type: "response.output_text.delta", delta: "the ACP fixture." });
		}
		for (const item of output) send({ type: "response.output_item.done", item });
		send({ type: "response.completed", response: {
			id: "resp_fixture", model: body.model, status: "completed", output,
			usage: { input_tokens: 100, output_tokens: 12, total_tokens: 112 },
		} });
		res.end();
	} catch (error) {
		console.error(error);
		res.destroy();
	}
});

try {
	mkdirSync(home);
	mkdirSync(cwd);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	writeFileSync(join(home, "config.json"), JSON.stringify({
		provider: "openai-responses", auth: "none", api_base: `http://127.0.0.1:${server.address().port}/v1`,
		model: "gpt-6.1-sol", reasoning_effort: "medium", sandbox: "host", context_window: 128000,
	}));
	writeFileSync(join(home, "models.json"), JSON.stringify({ models: { "gpt-6.1-sol": { context_window: 128000 }, "gpt-6.1": { context_window: 128000 } } }));
	const uvx = existsSync("/opt/homebrew/bin/uvx") ? "/opt/homebrew/bin/uvx" : "uvx";
	const child = spawn(uvx, [
		"--from", "git+https://github.com/agentclientprotocol/acp-tck@v0.5.0", "acp-tck",
		"--protocol-version", "1", "--agent-cwd", cwd, "--agent-env", `FREEHANDTS_HOME=${home}`,
		"--agent-env", `HOME=${root}`, "--cancel-prompt", marker, "--report-json", reportPath,
		"--", ...command, "acp",
	], { stdio: "inherit" });
	const [code] = await once(child, "exit");
	const report = JSON.parse(readFileSync(reportPath, "utf8"));
	const { conformant, tier_counts: counts } = report.verdict;
	console.log(`Verdict: ${conformant ? "CONFORMANT" : "NON-CONFORMANT"}`);
	for (const [tier, count] of Object.entries(counts)) console.log(`${tier}: ${JSON.stringify(count)}`);
	for (const requirement of report.requirements) {
		if (requirement.status === "FAIL" || requirement.id.startsWith("ACP-CANCEL-")) {
			console.log(`${requirement.id}: ${requirement.status}`);
			if (requirement.status === "FAIL") for (const test of requirement.tests.filter((test) => test.status === "FAIL")) console.log(test.message);
		}
	}
	process.exitCode = code === 0 && conformant && !counts.MANDATORY?.FAIL && !counts.CAPABILITY?.FAIL ? 0 : 1;
} finally {
	server.closeAllConnections();
	await new Promise((done) => server.close(done));
	rmSync(root, { recursive: true, force: true });
}
