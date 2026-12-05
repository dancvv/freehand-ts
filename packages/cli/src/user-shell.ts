import { spawn } from "node:child_process";
import { constants } from "node:os";
import { killProcessTree, resolveShellBinary } from "@freehandts/core";

/** Run the user's shell and keep a bounded head and tail, including stderr. */
export function runUserShell(
	command: string,
	cwd: string,
	maxChars: number,
	signal: AbortSignal,
	onOutput: (tail: string) => void,
	env?: NodeJS.ProcessEnv,
): Promise<{ output: string; exitCode: number }> {
	const shell = resolveShellBinary();
	const limit = maxChars > 0 ? maxChars : 40000;
	const headSize = Math.floor(limit / 2);
	const tailSize = limit - headSize;
	return new Promise((resolve, reject) => {
		const child = spawn(shell.bin, [...shell.argsPrefix, "exec 2>&1\n" + command], {
			cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			...(env ? { env } : {}),
		});
		const stop = () => killProcessTree(child.pid);
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
		let length = 0, head = "", tail = "";
		const append = (chunk: string) => {
			const chars = Array.from(chunk);
			const take = Math.min(Math.max(headSize - length, 0), chars.length);
			head += chars.slice(0, take).join("");
			if (chars.length > take) tail = Array.from(tail + chars.slice(take).join("")).slice(-tailSize).join("");
			length += chars.length;
			onOutput((tail || head).trimEnd().split(/[\r\n]/).at(-1) ?? "");
		};
		child.stdout.setEncoding("utf8").on("data", append);
		child.stderr.setEncoding("utf8").on("data", append);
		child.once("error", reject);
		child.once("close", (code, killed) => {
			signal.removeEventListener("abort", stop);
			const omitted = length > limit ? `\n…[${length - limit} chars truncated]…\n` : "";
			resolve({ output: head + omitted + tail, exitCode: code ?? (killed ? -constants.signals[killed] : 1) });
		});
	});
}
