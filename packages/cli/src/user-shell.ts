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
		const detachedGroup = process.platform !== "win32";
		const child = spawn(shell.bin, [...shell.argsPrefix, "exec 2>&1\n" + command], {
			cwd,
			detached: detachedGroup,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			...(env ? { env } : {}),
		});
		let settled = false;
		let childExited = false;
		let exitCode: number | null = null;
		let exitSignal: NodeJS.Signals | null = null;
		let abortRetryTimer: ReturnType<typeof setInterval> | null = null;
		let postExitDrainTimer: ReturnType<typeof setTimeout> | null = null;

		const clearTimers = () => {
			if (abortRetryTimer !== null) {
				clearInterval(abortRetryTimer);
				abortRetryTimer = null;
			}
			if (postExitDrainTimer !== null) {
				clearTimeout(postExitDrainTimer);
				postExitDrainTimer = null;
			}
		};

		const killActiveGroup = () => {
			const pid = child.pid;
			if (!pid) return;
			if (!childExited) {
				killProcessTree(pid);
			} else if (detachedGroup) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {
					// Process group already exited.
				}
			}
		};

		let length = 0, head = "", tail = "";
		const finish = (code: number | null, killed: NodeJS.Signals | null) => {
			if (settled) return;
			settled = true;
			clearTimers();
			signal.removeEventListener("abort", onAbort);
			const omitted = length > limit ? `\n…[${length - limit} chars truncated]…\n` : "";
			resolve({ output: head + omitted + tail, exitCode: code ?? (killed ? -constants.signals[killed] : 1) });
		};

		const armPostExitAbortDrain = () => {
			if (!signal.aborted || !childExited || settled || postExitDrainTimer !== null) return;
			killActiveGroup();
			postExitDrainTimer = setTimeout(() => {
				postExitDrainTimer = null;
				if (settled) return;
				killActiveGroup();
				child.stdout.destroy();
				child.stderr.destroy();
				finish(exitCode, exitSignal);
			}, 40);
			postExitDrainTimer.unref?.();
		};

		const onAbort = () => {
			killActiveGroup();
			if (abortRetryTimer === null && !settled) {
				abortRetryTimer = setInterval(() => {
					if (settled) {
						clearTimers();
						return;
					}
					killActiveGroup();
				}, 25);
				abortRetryTimer.unref?.();
			}
			armPostExitAbortDrain();
		};

		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });

		const append = (chunk: string) => {
			if (settled) return;
			const chars = Array.from(chunk);
			const take = Math.min(Math.max(headSize - length, 0), chars.length);
			head += chars.slice(0, take).join("");
			if (chars.length > take) tail = Array.from(tail + chars.slice(take).join("")).slice(-tailSize).join("");
			length += chars.length;
			onOutput((tail || head).trimEnd().split(/[\r\n]/).at(-1) ?? "");
		};
		child.stdout.setEncoding("utf8").on("data", append);
		child.stderr.setEncoding("utf8").on("data", append);
		child.once("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimers();
			signal.removeEventListener("abort", onAbort);
			reject(err);
		});
		child.once("exit", (code, killed) => {
			childExited = true;
			exitCode = code;
			exitSignal = killed;
			armPostExitAbortDrain();
		});
		child.once("close", (code, killed) => {
			if (signal.aborted) killActiveGroup();
			finish(code ?? exitCode, killed ?? exitSignal);
		});
	});
}
