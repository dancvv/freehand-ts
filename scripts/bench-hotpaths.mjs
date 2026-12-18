import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, devNull, loadavg, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify, stripVTControlCharacters } from "node:util";
import {
	allSessions,
	firstUserText,
	readTranscriptItems,
	resolveSystemGitBinary,
	sessionsForCwd,
	Snapshots,
} from "@freehandts/host";
import { stripTerminalReplies } from "../packages/cli/dist/terminal.js";
import { cellWidth, charWidth, fitCells } from "../packages/cli/dist/tui-style.js";
import { readGitStatus } from "../packages/desktop/dist/git-workbench-core.js";

// Git hooks can export GIT_DIR and GIT_INDEX_FILE pointing back at the caller's checkout.
for (const key of Object.keys(process.env)) {
	if (/^GIT_/i.test(key)) delete process.env[key];
}
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = devNull;

const execFileAsync = promisify(execFile);

function stats(samplesMs) {
	const sorted = [...samplesMs].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
	return {
		runs: sorted.length,
		medianMs: Number(median.toFixed(3)),
		minMs: Number(sorted[0].toFixed(3)),
		maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
	};
}

// Reference baseline implementations (Side A) for same-process interleaved A/B comparison under identical load
function baselineFirstUserText(sessionDir) {
	for (const it of readTranscriptItems(sessionDir)) {
		if (it["role"] !== "user") continue;
		const content = it["content"];
		let text = "";
		if (typeof content === "string") text = content;
		else if (Array.isArray(content)) {
			text = content.map((c) => (c && typeof c === "object" && typeof c.text === "string" ? c.text : "")).join("");
		}
		const trimmed = text.trim();
		return trimmed ? trimmed.split(/\r?\n/, 1)[0].slice(0, 80) : "";
	}
	return "";
}

function baselineSessionsForCwd(projectCwd, homeDir) {
	const sessionsDir = join(homeDir, "sessions");
	if (!existsSync(sessionsDir) || !statSync(sessionsDir).isDirectory()) return [];
	const resolvedCwd = resolve(projectCwd);
	const out = [];
	for (const name of readdirSync(sessionsDir)) {
		const dir = join(sessionsDir, name);
		if (!statSync(dir).isDirectory()) continue;
		const sessFile = join(dir, "session.json");
		if (!existsSync(sessFile)) continue;
		const data = JSON.parse(readFileSync(sessFile, "utf8"));
		const metaFile = join(dir, ".state", "meta.json");
		let meta = {};
		let updated = statSync(sessFile).mtimeMs / 1000;
		if (existsSync(metaFile)) {
			meta = JSON.parse(readFileSync(metaFile, "utf8"));
			updated = statSync(metaFile).mtimeMs / 1000;
		}
		let asked = 0;
		let hasMessages = false;
		const msgFile = join(dir, "messages.json");
		if (existsSync(msgFile)) {
			const records = JSON.parse(readFileSync(msgFile, "utf8"));
			if (Array.isArray(records) && records.length > 0) {
				asked = records.at(-1).time ?? 0;
				hasMessages = true;
			}
		}
		asked = asked || updated;
		const turns = typeof meta.turn === "number" ? meta.turn : 0;
		const title = typeof data.title === "string" && data.title ? data.title : baselineFirstUserText(dir);
		if ((turns > 0 || hasMessages) && resolve(data.cwd ?? dir) === resolvedCwd && Boolean(data.interactive)) {
			out.push({ id: data.id ?? basename(dir), turns, asked, title });
		}
	}
	return out.sort((a, b) => b.asked - a.asked);
}

function baselineSyncCheckpoint(gitBin, gitDir, workdir, indexPath, label) {
	const safeArgs = ["-c", "core.fsmonitor=false", "-c", "core.ignorecase=true"];
	const idArgs = ["-c", "user.name=FreeHandTS", "-c", "user.email=snapshots@freehandts.local", "-c", "commit.gpgsign=false"];
	execFileSync(gitBin, [...safeArgs, "rev-parse", "--show-prefix", "--git-path", "info/exclude"], {
		cwd: workdir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	execFileSync(gitBin, [...safeArgs, `--git-dir=${gitDir}`, `--work-tree=${workdir}`, "ls-files", "--cached", "--others", "--exclude-standard", "-t", "-z"], {
		cwd: workdir,
		encoding: "utf8",
	});
	execFileSync(gitBin, [...safeArgs, `--git-dir=${gitDir}`, `--work-tree=${workdir}`, "add", "-A"], {
		cwd: workdir,
		encoding: "utf8",
	});
	execFileSync(gitBin, [...safeArgs, `--git-dir=${gitDir}`, `--work-tree=${workdir}`, ...idArgs, "commit", "-q", "--allow-empty", "--no-verify", "-m", `before: ${label}`], {
		cwd: workdir,
		encoding: "utf8",
	});
	const commit = execFileSync(gitBin, [...safeArgs, `--git-dir=${gitDir}`, `--work-tree=${workdir}`, "rev-parse", "HEAD"], {
		cwd: workdir,
		encoding: "utf8",
	}).trim();
	execFileSync(gitBin, [...safeArgs, `--git-dir=${gitDir}`, `--work-tree=${workdir}`, "ls-tree", "-r", "--name-only", "-z", commit], {
		cwd: workdir,
		encoding: "utf8",
	});
	const list = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : [];
	list.push({ commit, label, time: Date.now() / 1000, workdir });
	writeFileSync(indexPath, `${JSON.stringify(list, null, 1)}\n`, "utf8");
	return commit;
}

async function baselineUnbatchedGitStatus(gitBin, repoDir) {
	const roArgs = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false"];
	const run = async (args, env) =>
		(await execFileAsync(gitBin, [...roArgs, ...args], { cwd: repoDir, encoding: "utf8", ...(env ? { env } : {}) })).stdout;
	const tryRun = async (args) => {
		try {
			return (await run(args)).trim();
		} catch {
			return "";
		}
	};
	// Wave 1: separate resolveGitRoot
	const root = (await run(["rev-parse", "--path-format=absolute", "--show-toplevel"])).trim();
	// Wave 2: 3 separate metadata queries + frozen gitdir snapshot
	const [gitDirRaw, commonDirRaw] = await Promise.all([
		run(["rev-parse", "--path-format=absolute", "--git-dir"]),
		run(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
		run(["config", "-z", "--includes", "--list"]),
	]);
	const gitDir = gitDirRaw.trim();
	const commonDir = commonDirRaw.trim();
	const roOuter = mkdtempSync(join(tmpdir(), "fht-bench-ro-"));
	try {
		const snapDir = join(roOuter, "gitdir");
		mkdirSync(snapDir, { mode: 0o700 });
		writeFileSync(join(roOuter, "empty.gitconfig"), "", { mode: 0o600 });
		writeFileSync(join(snapDir, "HEAD"), readFileSync(join(gitDir, "HEAD")), { mode: 0o600 });
		if (existsSync(join(gitDir, "index"))) {
			writeFileSync(join(snapDir, "index"), readFileSync(join(gitDir, "index")), { mode: 0o600 });
		}
		writeFileSync(join(snapDir, "config"), '[core]\n\tbare = "false"\n', { mode: 0o600 });
		// Wave 3: all 9 unbatched queries including gh --version
		const [porcelain, headRef, branchesOut, , remotesOut, , , hasHead] = await Promise.all([
			run(["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"]),
			tryRun(["symbolic-ref", "--quiet", "HEAD"]),
			tryRun(["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads"]),
			tryRun(["worktree", "list", "--porcelain", "-z"]),
			tryRun(["remote"]),
			tryRun(["stash", "list", "--format=%gd%x09%gs"]),
			tryRun(["rev-parse", "--abbrev-ref", "@{upstream}"]),
			tryRun(["rev-parse", "--verify", "--quiet", "HEAD"]),
			execFileAsync("gh", ["--version"], { encoding: "utf8", timeout: 3000 }).then(() => true, () => false),
		]);
		const remotes = remotesOut.split(/\r?\n/).filter(Boolean);
		// Wave 4: per-remote fetch get-url + temp-repo push get-url + rev-list + symbolic-ref + log
		await Promise.all([
			...remotes.flatMap((r) => [
				tryRun(["remote", "get-url", "--", r]),
				(async () => {
					const urlOuter = mkdtempSync(join(tmpdir(), "fht-bench-url-"));
					try {
						const uDir = join(urlOuter, "gitdir");
						mkdirSync(join(uDir, "objects"), { recursive: true, mode: 0o700 });
						mkdirSync(join(uDir, "refs"), { recursive: true, mode: 0o700 });
						writeFileSync(join(uDir, "HEAD"), "ref: refs/heads/main\n", { mode: 0o600 });
						writeFileSync(join(uDir, "config"), `[core]\n\tbare = "true"\n[remote "${r}"]\n\turl = "https://example.com/r.git"\n`, { mode: 0o600 });
						await execFileAsync(gitBin, [...roArgs, "remote", "get-url", "--push", "--all", "--", r], {
							cwd: root,
							env: { ...process.env, GIT_DIR: uDir, GIT_CONFIG_NOSYSTEM: "1" },
							encoding: "utf8",
						});
					} finally {
						rmSync(urlOuter, { recursive: true, force: true });
					}
				})(),
			]),
			hasHead ? tryRun(["rev-list", "--count", "HEAD"]) : Promise.resolve("0"),
			remotes[0] ? tryRun(["symbolic-ref", "--quiet", `refs/remotes/${remotes[0]}/HEAD`]) : Promise.resolve(""),
			hasHead ? tryRun(["log", "-30", "--format=%h%x09%an%x09%ar%x09%s"]) : Promise.resolve(""),
		]);
		void commonDir;
		return {
			root,
			branch: headRef.replace(/^refs\/heads\//, ""),
			hasFiles: porcelain.length > 0,
			branchCount: branchesOut.split(/\r?\n/).filter(Boolean).length,
		};
	} finally {
		rmSync(roOuter, { recursive: true, force: true });
	}
}

function baselineCellWidth(text) {
	const plain = stripVTControlCharacters(text);
	let total = 0;
	for (const ch of plain) total += charWidth(ch);
	return total;
}

function baselineFitCells(text, maxWidth) {
	if (maxWidth <= 0) return "";
	if (baselineCellWidth(text) <= maxWidth) return text;
	if (maxWidth === 1) return "…";
	const plain = stripVTControlCharacters(text);
	let out = "";
	let used = 0;
	for (const ch of plain) {
		const w = charWidth(ch);
		if (used + w > maxWidth - 1) break;
		out += ch;
		used += w;
	}
	return `${out.replace(/\u200d+$/u, "")}…`;
}

const BASELINE_REPLY_RE = /\x1b\](?:10|11|12|4);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[?>][0-9;]*c|\x1b\[[0-9]+;[0-9]+R/g;
const BASELINE_INCOMPLETE_RE = /(?:\x1b|\x1b\]|\x1b\](?:1|10|11|12|4)|\x1b\](?:10|11|12|4);[^\x07\x1b]*\x1b?|\x1b\[|\x1b\[[?>][0-9;]*|\x1b\[[0-9]+(?:;[0-9]*)?)$/;
function baselineStripTerminalReplies(chunk, carry) {
	const combined = carry.buf + chunk;
	carry.buf = "";
	const cleaned = combined.replace(BASELINE_REPLY_RE, "");
	const tail = BASELINE_INCOMPLETE_RE.exec(cleaned);
	if (tail && tail[0].length < 4096) {
		carry.buf = tail[0];
		return cleaned.slice(0, tail.index);
	}
	return cleaned;
}

const interleaved = process.argv.includes("--interleaved");
const root = mkdtempSync(join(tmpdir(), "fht-bench-"));
try {
	console.log(
		JSON.stringify({
			mode: interleaved ? "interleaved-ab" : "direct",
			host: {
				platform: process.platform,
				arch: process.arch,
				node: process.version,
				cores: cpus().length,
				loadavg: loadavg().map((n) => Number(n.toFixed(2))),
			},
		}),
	);

	// 1. Session Store Fixture (200 sessions x ~240 KB transcript = ~48 MB store)
	const benchHome = join(root, "home");
	const sessionsRoot = join(benchHome, "sessions");
	const projectCwd = join(root, "project");
	mkdirSync(sessionsRoot, { recursive: true });
	mkdirSync(projectCwd, { recursive: true });
	const bigToolOutput = "output line from build & test verification\n".repeat(1200);
	const SESSION_COUNT = 200;
	for (let i = 0; i < SESSION_COUNT; i += 1) {
		const sid = `20261218_${String(i).padStart(6, "0")}_bench`;
		const sdir = join(sessionsRoot, sid);
		mkdirSync(join(sdir, ".state"), { recursive: true });
		writeFileSync(
			join(sdir, "session.json"),
			JSON.stringify({
				id: sid,
				cwd: i % 2 === 0 ? projectCwd : join(root, "other"),
				project: projectCwd,
				created: "2026-12-18T00:00:00.000Z",
				interactive: true,
				surface: "tui",
			}),
		);
		writeFileSync(
			join(sdir, ".state", "meta.json"),
			JSON.stringify({ turn: 4, status: "idle", input_tokens: 5000, output_tokens: 800, cost_usd: 0.05, cost_known: true }),
		);
		writeFileSync(
			join(sdir, "messages.json"),
			JSON.stringify([
				{ items: 0, text: `Investigate performance hotspot #${i} in session listing`, time: 1700000000 + i },
				{ items: 4, text: "Run verification suite", time: 1700000100 + i },
			]),
		);
		writeFileSync(
			join(sdir, "transcript.json"),
			JSON.stringify({
				items: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: `Investigate performance hotspot #${i} in session listing` }] },
					{ type: "function_call", call_id: "c1", name: "bash", arguments: '{"command":"npm test"}' },
					{ type: "function_call_output", call_id: "c1", output: bigToolOutput },
					{ type: "message", role: "assistant", content: [{ type: "output_text", text: bigToolOutput }] },
					{ type: "message", role: "user", content: [{ type: "input_text", text: "Run verification suite" }] },
					{ type: "message", role: "assistant", content: [{ type: "output_text", text: "All checks green." }] },
				],
			}),
		);
	}

	const gitBin = resolveSystemGitBinary();
	const snapWork = join(root, "snap-work");
	const snapSessB = join(root, "snap-sess-b");
	const snapSessA = join(root, "snap-sess-a");
	const snapGitA = join(root, "snap-git-a");
	mkdirSync(snapWork, { recursive: true });
	mkdirSync(snapSessB, { recursive: true });
	mkdirSync(snapSessA, { recursive: true });
	mkdirSync(snapGitA, { recursive: true });
	execFileSync(gitBin, ["init", "-q", "-b", "main"], { cwd: snapWork });
	execFileSync(gitBin, ["config", "user.name", "Bench"], { cwd: snapWork });
	execFileSync(gitBin, ["config", "user.email", "bench@example.invalid"], { cwd: snapWork });
	for (let f = 0; f < 120; f += 1) {
		writeFileSync(join(snapWork, `mod_${f}.ts`), `export const v${f} = ${f};\n`.repeat(20));
	}
	execFileSync(gitBin, ["add", "."], { cwd: snapWork });
	execFileSync(gitBin, ["commit", "-q", "-m", "seed"], { cwd: snapWork });

	const snaps = new Snapshots({ sessionDir: snapSessB, workdir: snapWork, homeDir: benchHome });
	const seedCommit = await snaps.checkpoint("warmup");
	assert.ok(seedCommit);
	if (interleaved) {
		execFileSync(gitBin, [`--git-dir=${snapGitA}`, `--work-tree=${snapWork}`, "init", "-q"], { cwd: snapWork });
		baselineSyncCheckpoint(gitBin, snapGitA, snapWork, join(snapSessA, "snapshots.json"), "warmup");
	}

	const bareRemote = join(root, "remote.git");
	mkdirSync(bareRemote, { recursive: true });
	execFileSync(gitBin, ["init", "-q", "--bare"], { cwd: bareRemote });
	execFileSync(gitBin, ["remote", "add", "origin", bareRemote], { cwd: snapWork });
	writeFileSync(join(snapWork, "untracked.ts"), "export const dirty = true;\n");

	const sampleLines = Array.from({ length: 2000 }, (_, i) =>
		i % 5 === 0
			? `\x1b[38;2;140;186;240mconst item_${i} = "中文宽字符渲染基准测试";\x1b[0m`
			: `  export function helperFunction_${i}(alpha: number, beta: string): boolean { return alpha > ${i}; }`,
	);
	const sampleChunks = Array.from({ length: 4000 }, (_, i) =>
		i % 50 === 0 ? "\x1b]11;rgb:1d1d/2020/2222\x07typed" : `chunk_${i}_plain_ascii_keystrokes `,
	);

	if (!interleaved) {
		let sessionErrors = 0;
		const tCold0 = performance.now();
		const coldSessions = allSessions(benchHome);
		const coldMs = Number((performance.now() - tCold0).toFixed(3));
		if (coldSessions.length !== SESSION_COUNT || !coldSessions[0]?.title.startsWith("Investigate performance hotspot #")) {
			sessionErrors += 1;
		}
		const warmSamples = [];
		for (let r = 0; r < 7; r += 1) {
			const activeDir = join(sessionsRoot, `20261218_${String(r).padStart(6, "0")}_bench`);
			writeFileSync(
				join(activeDir, ".state", "meta.json"),
				JSON.stringify({ turn: 5 + r, status: "idle", input_tokens: 6000, output_tokens: 900, cost_usd: 0.06, cost_known: true }),
			);
			const t0 = performance.now();
			const listed = sessionsForCwd(projectCwd, { homeDir: benchHome });
			warmSamples.push(performance.now() - t0);
			if (listed.length !== SESSION_COUNT / 2) sessionErrors += 1;
		}

		const checkpointSyncBlockSamples = [];
		const checkpointTotalSamples = [];
		let snapErrors = 0;
		for (let r = 0; r < 7; r += 1) {
			writeFileSync(join(snapWork, `mod_${r}.ts`), `export const v${r} = ${r + 1000};\n`.repeat(20));
			const t0 = performance.now();
			const handle = snaps.checkpointAsync(`turn-${r}`);
			const syncBlockMs = performance.now() - t0;
			const sha = await handle.commitPromise;
			const totalMs = performance.now() - t0;
			checkpointSyncBlockSamples.push(syncBlockMs);
			checkpointTotalSamples.push(totalMs);
			if (!sha || sha.length < 40) snapErrors += 1;
		}

		const warmGit = await readGitStatus(snapWork);
		assert.equal(warmGit.repo, true);
		const gitStatusSamples = [];
		let gitErrors = 0;
		for (let r = 0; r < 7; r += 1) {
			const t0 = performance.now();
			const st = await readGitStatus(snapWork);
			gitStatusSamples.push(performance.now() - t0);
			if (!st.repo || st.branch !== "main" || st.files.length === 0) gitErrors += 1;
		}

		const tuiSamples = [];
		let tuiChecksum = 0;
		for (let r = 0; r < 7; r += 1) {
			const t0 = performance.now();
			let acc = 0;
			for (let rep = 0; rep < 5; rep += 1) {
				for (const line of sampleLines) {
					acc += cellWidth(line) + fitCells(line, 72).length;
				}
			}
			const carry = { buf: "" };
			for (let rep = 0; rep < 5; rep += 1) {
				for (const ch of sampleChunks) {
					acc += stripTerminalReplies(ch, carry).length;
				}
			}
			tuiSamples.push(performance.now() - t0);
			tuiChecksum = acc;
		}
		assert.equal(tuiChecksum, 2223865);
		assert.equal(sessionErrors + snapErrors + gitErrors, 0);

		console.log(
			JSON.stringify(
				{
					sessionStoreColdMs: coldMs,
					sessionStoreWarm: stats(warmSamples),
					checkpointSyncBlock: stats(checkpointSyncBlockSamples),
					checkpointTotal: stats(checkpointTotalSamples),
					readGitStatus: stats(gitStatusSamples),
					tuiRenderAndInputLoop: stats(tuiSamples),
					tuiChecksum,
					errors: 0,
				},
				null,
				2,
			),
		);
	} else {
		// Interleaved A/B (7 alternating pairs per metric under identical host load)
		let errors = 0;

		// Cold first-read comparison: Side B bounded 32 KB prefix scan vs Side A full transcript JSON.parse across all 200 sessions
		const coldTitleA = [];
		const coldTitleB = [];
		for (let r = 0; r < 7; r += 1) {
			const runA = () => {
				const t0 = performance.now();
				const titles = [];
				for (let i = 0; i < SESSION_COUNT; i += 1) {
					titles.push(baselineFirstUserText(join(sessionsRoot, `20261218_${String(i).padStart(6, "0")}_bench`)));
				}
				coldTitleA.push(performance.now() - t0);
				return titles;
			};
			const runB = () => {
				const t0 = performance.now();
				const titles = [];
				for (let i = 0; i < SESSION_COUNT; i += 1) {
					titles.push(firstUserText(join(sessionsRoot, `20261218_${String(i).padStart(6, "0")}_bench`)));
				}
				coldTitleB.push(performance.now() - t0);
				return titles;
			};
			const [ta, tb] = r % 2 === 0 ? [runA(), runB()] : (() => { const b = runB(); return [runA(), b]; })();
			if (ta.length !== SESSION_COUNT || ta.some((v, idx) => v !== tb[idx])) errors += 1;
		}

		// Warm/incremental session listing (200 sessions, 1 active session touched per pair)
		allSessions(benchHome); // warm initial cache once as in steady-state session browser
		const sessWarmA = [];
		const sessWarmB = [];
		for (let r = 0; r < 7; r += 1) {
			const activeDir = join(sessionsRoot, `20261218_${String(r * 2).padStart(6, "0")}_bench`);
			writeFileSync(
				join(activeDir, ".state", "meta.json"),
				JSON.stringify({ turn: 10 + r, status: "idle", input_tokens: 6000, output_tokens: 900, cost_usd: 0.06, cost_known: true }),
			);
			const doA = () => {
				const t0 = performance.now();
				const res = baselineSessionsForCwd(projectCwd, benchHome);
				sessWarmA.push(performance.now() - t0);
				return res;
			};
			const doB = () => {
				const t0 = performance.now();
				const res = sessionsForCwd(projectCwd, { homeDir: benchHome });
				sessWarmB.push(performance.now() - t0);
				return res;
			};
			const [ra, rb] = r % 2 === 0 ? [doA(), doB()] : (() => { const b = doB(); return [doA(), b]; })();
			if (ra.length !== 100 || rb.length !== 100 || ra[0]?.id !== rb[0]?.id || ra[99]?.turns !== rb[99]?.turns) {
				errors += 1;
			}
		}

		// Turn-start checkpoint main-thread block & total completion
		const snapBlockA = [];
		const snapBlockB = [];
		const snapTotalB = [];
		for (let r = 0; r < 7; r += 1) {
			writeFileSync(join(snapWork, `mod_${r}.ts`), `export const v${r} = ${r + 5000};\n`.repeat(20));
			const doA = () => {
				const t0 = performance.now();
				const sha = baselineSyncCheckpoint(gitBin, snapGitA, snapWork, join(snapSessA, "snapshots.json"), `ab-${r}`);
				snapBlockA.push(performance.now() - t0);
				if (!sha || sha.length < 40) errors += 1;
			};
			const doB = async () => {
				const t0 = performance.now();
				const handle = snaps.checkpointAsync(`ab-${r}`);
				snapBlockB.push(performance.now() - t0);
				const sha = await handle.commitPromise;
				snapTotalB.push(performance.now() - t0);
				if (!sha || sha.length < 40) errors += 1;
			};
			if (r % 2 === 0) {
				doA();
				await doB();
			} else {
				await doB();
				doA();
			}
		}

		// Git Workbench readGitStatus (warmup 1 call so gh cache reflects steady state)
		await readGitStatus(snapWork);
		const gitA = [];
		const gitB = [];
		for (let r = 0; r < 7; r += 1) {
			const doA = async () => {
				const t0 = performance.now();
				const res = await baselineUnbatchedGitStatus(gitBin, snapWork);
				gitA.push(performance.now() - t0);
				return res;
			};
			const doB = async () => {
				const t0 = performance.now();
				const res = await readGitStatus(snapWork);
				gitB.push(performance.now() - t0);
				return res;
			};
			let ra;
			let rb;
			if (r % 2 === 0) {
				ra = await doA();
				rb = await doB();
			} else {
				rb = await doB();
				ra = await doA();
			}
			if (!rb.repo || ra.branch !== rb.branch || !ra.hasFiles || rb.files.length === 0) {
				errors += 1;
			}
		}

		// TUI cellWidth/fitCells + stripTerminalReplies
		const tuiA = [];
		const tuiB = [];
		for (let r = 0; r < 7; r += 1) {
			const doA = () => {
				const t0 = performance.now();
				let acc = 0;
				for (let rep = 0; rep < 5; rep += 1) {
					for (const line of sampleLines) acc += baselineCellWidth(line) + baselineFitCells(line, 72).length;
				}
				const carry = { buf: "" };
				for (let rep = 0; rep < 5; rep += 1) {
					for (const ch of sampleChunks) acc += baselineStripTerminalReplies(ch, carry).length;
				}
				tuiA.push(performance.now() - t0);
				return acc;
			};
			const doB = () => {
				const t0 = performance.now();
				let acc = 0;
				for (let rep = 0; rep < 5; rep += 1) {
					for (const line of sampleLines) acc += cellWidth(line) + fitCells(line, 72).length;
				}
				const carry = { buf: "" };
				for (let rep = 0; rep < 5; rep += 1) {
					for (const ch of sampleChunks) acc += stripTerminalReplies(ch, carry).length;
				}
				tuiB.push(performance.now() - t0);
				return acc;
			};
			const [ca, cb] = r % 2 === 0 ? [doA(), doB()] : (() => { const b = doB(); return [doA(), b]; })();
			if (ca !== 2223865 || cb !== 2223865) errors += 1;
		}
		assert.equal(errors, 0);

		const speedup = (a, b) => Number((a.medianMs / Math.max(0.001, b.medianMs)).toFixed(2));
		const resColdA = stats(coldTitleA);
		const resColdB = stats(coldTitleB);
		const resWarmA = stats(sessWarmA);
		const resWarmB = stats(sessWarmB);
		const resSnapA = stats(snapBlockA);
		const resSnapBlockB = stats(snapBlockB);
		const resSnapTotalB = stats(snapTotalB);
		const resGitA = stats(gitA);
		const resGitB = stats(gitB);
		const resTuiA = stats(tuiA);
		const resTuiB = stats(tuiB);

		console.log(
			JSON.stringify(
				{
					firstUserText200Cold: { baseline: resColdA, optimized: resColdB, speedupX: speedup(resColdA, resColdB) },
					sessionsForCwd200Incremental: { baseline: resWarmA, optimized: resWarmB, speedupX: speedup(resWarmA, resWarmB) },
					checkpointTurnStartSyncBlock: {
						baseline: resSnapA,
						optimizedSyncBlock: resSnapBlockB,
						optimizedBackgroundTotal: resSnapTotalB,
						syncUnblockSpeedupX: speedup(resSnapA, resSnapBlockB),
						wallTotalSpeedupX: speedup(resSnapA, resSnapTotalB),
					},
					readGitStatus: { baseline: resGitA, optimized: resGitB, speedupX: speedup(resGitA, resGitB) },
					tuiRenderAndInputLoop: { baseline: resTuiA, optimized: resTuiB, speedupX: speedup(resTuiA, resTuiB), checksum: 2223865 },
					errors,
				},
				null,
				2,
			),
		);
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}
