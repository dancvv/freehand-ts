import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CORE_VERSION, isJsonObject, USAGE_URL } from "@freehandts/core";
import {
	findWindowsNodeRuntime,
	isRegularFileAccessible,
	resolveInstalledNpmPackageJsBin,
	splitPathEnv,
	windowsEnvDirs,
	type ResolvedLaunchSpec,
} from "./windows-launch.js";

export const CODEX_LIMITS_TIMEOUT_MS = 15_000;
export const PLAN_LIMITS_CACHE_TTL_MS = 60_000;
export const CODEX_INSTALL_COMMAND = "npm install -g @openai/codex";
export const CODEX_LOGIN_COMMAND = "codex login";

const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_LINE_CHARS = 256 * 1024;
const SIGNED_OUT_KEYWORDS = ["401", "unauthorized", "not logged in", "not authenticated", "auth", "login", "sign in"];

export interface PlanLimitWindow {
	readonly id: "primary" | "secondary";
	readonly minutes: number | null;
	readonly usedPercent: number;
	readonly resetsAt: number | null;
}

export interface PlanLimitsBase {
	readonly service: "chatgpt";
	readonly serviceName: string;
	readonly source: string;
	readonly manageUrl: string;
	readonly account: string | null;
	readonly checkedAt: number;
}

export type PlanLimitsItem =
	| (PlanLimitsBase & {
			readonly state: "ok";
			readonly plan: string;
			readonly windows: readonly PlanLimitWindow[];
	  })
	| (PlanLimitsBase & {
			readonly state: "missing";
			readonly installCommand: string;
			readonly loginCommand: string;
			readonly detail: string;
	  })
	| (PlanLimitsBase & {
			readonly state: "signed_out";
			readonly loginCommand: string;
			readonly detail: string;
	  })
	| (PlanLimitsBase & {
			readonly state: "error";
			readonly loginCommand: string;
			readonly detail: string;
	  });

export interface ReadChatgptLimitsOptions {
	readonly fresh?: boolean;
	readonly cacheKey?: string;
	readonly codexCommand?: readonly string[] | null;
	readonly timeoutMs?: number;
	readonly cacheTtlMs?: number;
	readonly now?: () => number;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly execPath?: string;
	readonly isElectron?: boolean;
}

interface CacheEntry {
	readonly checkedAt: number;
	readonly generation: number;
	readonly value: PlanLimitsItem;
}

interface InFlightEntry {
	readonly fresh: boolean;
	readonly generation: number;
	readonly promise: Promise<PlanLimitsItem>;
}

const MAX_LIMITS_CACHE_ENTRIES = 64;
const limitsCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, InFlightEntry>();
const invalidatedGenerations = new Map<string, number>();
let requestGeneration = 0;
let minValidGeneration = 0;

function normalizeLimitsCacheKey(raw?: string): string {
	const trimmed = raw?.trim();
	return trimmed ? trimmed : "chatgpt";
}

function pruneBoundedMap<K, V>(map: Map<K, V>, maxEntries: number): void {
	while (map.size > maxEntries) {
		const oldestKey = map.keys().next().value;
		if (oldestKey === undefined) break;
		map.delete(oldestKey);
	}
}

export function invalidatePlanLimitsCache(cacheKey?: string): void {
	if (cacheKey === undefined) {
		clearPlanLimitsCache();
		return;
	}
	const key = normalizeLimitsCacheKey(cacheKey);
	const gen = ++requestGeneration;
	limitsCache.delete(key);
	inFlightRequests.delete(key);
	invalidatedGenerations.delete(key);
	invalidatedGenerations.set(key, gen);
	pruneBoundedMap(invalidatedGenerations, MAX_LIMITS_CACHE_ENTRIES);
}

export function clearPlanLimitsCache(): void {
	minValidGeneration = ++requestGeneration;
	limitsCache.clear();
	inFlightRequests.clear();
	invalidatedGenerations.clear();
}

export function resolveCodexLaunch(
	env: NodeJS.ProcessEnv = process.env,
	options: {
		readonly platform?: NodeJS.Platform;
		readonly execPath?: string;
		readonly isElectron?: boolean;
	} = {},
): ResolvedLaunchSpec | null {
	const platform = options.platform ?? process.platform;
	const execPath = options.execPath ?? process.execPath;

	if (platform === "win32") {
		const searchDirs: string[] = [];
		const seen = new Set<string>();
		const addDir = (dir: string | undefined): void => {
			const trimmed = dir?.trim();
			if (!trimmed) return;
			const key = trimmed.toLowerCase();
			if (seen.has(key)) return;
			seen.add(key);
			searchDirs.push(trimmed);
		};

		for (const dir of splitPathEnv(env, "win32")) addDir(dir);
		addDir(env["npm_config_prefix"]);
		const { appData, localAppData, programFiles, userProfile } = windowsEnvDirs(env);
		for (const dir of appData) addDir(join(dir, "npm"));
		for (const dir of localAppData) {
			addDir(join(dir, "npm"));
			addDir(join(dir, "Programs", "codex"));
			addDir(join(dir, "Programs", "Codex"));
		}
		addDir(join(userProfile, ".local", "bin"));
		const nodeRuntime = findWindowsNodeRuntime(env, {
			platform: "win32",
			execPath,
			...(options.isElectron !== undefined ? { isElectron: options.isElectron } : {}),
		});
		if (nodeRuntime) {
			addDir(dirname(nodeRuntime.executable));
		}
		for (const pf of programFiles) {
			addDir(join(pf, "nodejs"));
		}

		// Never spawn `.cmd` with `shell: false` on Windows: resolve either native `codex.exe`
		// or the verified installed `@openai/codex` npm package JS entrypoint via Node/Electron-as-Node.
		for (const dir of searchDirs) {
			const nativeExe = join(dir, "codex.exe");
			if (isRegularFileAccessible(nativeExe, "win32")) {
				return { executable: nativeExe, prefixArgs: [] };
			}
			const jsEntry = resolveInstalledNpmPackageJsBin({
				npmDir: dir,
				packageName: "@openai/codex",
				binName: "codex",
				platform: "win32",
			});
			if (jsEntry && nodeRuntime) {
				return {
					executable: nodeRuntime.executable,
					prefixArgs: [jsEntry],
					...(nodeRuntime.envOverrides ? { envOverrides: nodeRuntime.envOverrides } : {}),
				};
			}
		}
		return null;
	}

	const searchDirs = splitPathEnv(env, platform);
	try {
		const execDir = dirname(realpathSync(execPath));
		if (execDir && !searchDirs.includes(execDir)) searchDirs.push(execDir);
	} catch {
		/* ignore */
	}
	for (const fallback of [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]) {
		if (!searchDirs.includes(fallback)) searchDirs.push(fallback);
	}
	for (const dir of searchDirs) {
		const candidate = join(dir, "codex");
		if (isRegularFileAccessible(candidate, platform)) {
			return { executable: candidate, prefixArgs: [] };
		}
	}
	return null;
}

export function findCodexExecutable(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const resolved = resolveCodexLaunch(env, { platform });
	if (!resolved) return null;
	return resolved.prefixArgs[0] ?? resolved.executable;
}

interface JsonRpcCall {
	readonly method: string;
	readonly params?: Record<string, unknown>;
}

function isSignedOutMessage(message: string): boolean {
	const lower = message.toLowerCase();
	return SIGNED_OUT_KEYWORDS.some((word) => lower.includes(word));
}

function cleanDetail(raw: string): string {
	const firstLine = raw.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
	return firstLine.slice(0, 200);
}

function extractRpcErrorMessage(reply: Record<string, unknown>): string | null {
	if (!("error" in reply) || reply["error"] === undefined || reply["error"] === null) return null;
	const err = reply["error"];
	if (typeof err === "string") return cleanDetail(err);
	if (isJsonObject(err)) {
		const msg = typeof err["message"] === "string" ? err["message"] : "";
		const code = typeof err["code"] === "number" || typeof err["code"] === "string" ? String(err["code"]) : "";
		return cleanDetail(msg || code || "Unknown RPC error.");
	}
	return "Unknown RPC error.";
}

function normalizeResetEpochSeconds(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
	// Normalize millisecond timestamps to seconds if provided in ms.
	return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
}

export function extractCodexAccountInfo(reply: Record<string, unknown>): {
	readonly account: string | null;
	readonly plan: string;
	readonly signedOut: boolean;
	readonly detail: string;
} {
	const errMsg = extractRpcErrorMessage(reply);
	if (errMsg !== null) {
		return {
			account: null,
			plan: "",
			signedOut: isSignedOutMessage(errMsg),
			detail: errMsg,
		};
	}
	const result = isJsonObject(reply["result"]) ? reply["result"] : null;
	if (!result) {
		return { account: null, plan: "", signedOut: false, detail: "" };
	}

	const rawAccount = result["account"];
	if (rawAccount === null && result["requiresOpenaiAuth"] === true) {
		return { account: null, plan: "", signedOut: true, detail: "Codex CLI is not signed in." };
	}

	const accountObj = isJsonObject(rawAccount) ? rawAccount : null;
	const userObj = isJsonObject(result["user"]) ? result["user"] : null;
	const candidates = [
		accountObj?.["email"],
		accountObj?.["accountEmail"],
		accountObj?.["username"],
		accountObj?.["name"],
		result["email"],
		result["accountEmail"],
		userObj?.["email"],
		userObj?.["name"],
	];
	let account: string | null = null;
	for (const candidate of candidates) {
		if (typeof candidate === "string") {
			const trimmed = candidate.trim();
			if (trimmed) {
				account = trimmed.slice(0, 120);
				break;
			}
		}
	}

	const planCandidates = [accountObj?.["planType"], accountObj?.["plan"], result["planType"], result["plan"]];
	let plan = "";
	for (const candidate of planCandidates) {
		if (typeof candidate === "string" && candidate.trim()) {
			plan = candidate.trim().slice(0, 40);
			break;
		}
	}

	return { account, plan, signedOut: false, detail: "" };
}

export function extractCodexRateLimitSnapshot(result: Record<string, unknown>): {
	readonly plan: string;
	readonly windows: readonly PlanLimitWindow[];
} {
	const byId = isJsonObject(result["rateLimitsByLimitId"]) ? result["rateLimitsByLimitId"] : null;
	const scoped = byId && isJsonObject(byId["codex"]) ? byId["codex"] : null;
	const fallback = isJsonObject(result["rateLimits"]) ? result["rateLimits"] : null;
	const snapshot = scoped ?? fallback ?? {};

	const windows: PlanLimitWindow[] = [];
	for (const key of ["primary", "secondary"] as const) {
		const rawWindow = snapshot[key];
		if (!isJsonObject(rawWindow)) continue;
		const used = rawWindow["usedPercent"];
		if (typeof used !== "number" || !Number.isFinite(used)) continue;
		const rawMinutes = rawWindow["windowDurationMins"];
		const minutes =
			typeof rawMinutes === "number" && Number.isFinite(rawMinutes) && rawMinutes > 0
				? Math.round(rawMinutes)
				: null;
		const resetsAt = normalizeResetEpochSeconds(rawWindow["resetsAt"]);
		windows.push({
			id: key,
			usedPercent: Math.max(0, Math.min(100, used)),
			minutes,
			resetsAt,
		});
	}

	const plan = typeof snapshot["planType"] === "string" ? snapshot["planType"].trim().slice(0, 40) : "";
	return { plan, windows };
}

async function runAppServerJsonl(
	command: readonly string[],
	calls: readonly JsonRpcCall[],
	timeoutMs: number,
	env: NodeJS.ProcessEnv,
): Promise<readonly Record<string, unknown>[]> {
	const [exe, ...args] = command;
	if (!exe) throw new Error("Codex CLI command is empty.");

	return await new Promise<readonly Record<string, unknown>[]>((resolvePromise, rejectPromise) => {
		const child = spawn(exe, args, {
			stdio: ["pipe", "pipe", "ignore"],
			shell: false,
			windowsHide: true,
			env,
		});

		let settled = false;
		let totalBytes = 0;
		let stdoutBuf = "";
		let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

		const repliesById = new Map<number, Record<string, unknown>>();
		let waitingId: number | null = null;
		let waitingResolve: ((reply: Record<string, unknown>) => void) | null = null;
		let waitingReject: ((error: Error) => void) | null = null;

		const stopChild = (): void => {
			try {
				child.stdin?.end();
			} catch {
				/* ignore */
			}
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill("SIGTERM");
				} catch {
					/* ignore */
				}
				killEscalationTimer = setTimeout(() => {
					if (child.exitCode === null && child.signalCode === null) {
						try {
							child.kill("SIGKILL");
						} catch {
							/* ignore */
						}
					}
				}, 500);
				killEscalationTimer.unref?.();
			}
		};

		const cleanup = (): void => {
			clearTimeout(timeoutTimer);
			if (killEscalationTimer) {
				clearTimeout(killEscalationTimer);
				killEscalationTimer = null;
			}
			stopChild();
		};

		const fail = (error: Error): void => {
			if (settled) return;
			settled = true;
			const rej = waitingReject;
			waitingId = null;
			waitingResolve = null;
			waitingReject = null;
			cleanup();
			rej?.(error);
			rejectPromise(error);
		};

		const finish = (results: readonly Record<string, unknown>[]): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolvePromise(results);
		};

		const timeoutTimer = setTimeout(() => {
			fail(new Error("Codex CLI app-server timed out."));
		}, Math.max(250, timeoutMs));
		timeoutTimer.unref?.();

		const deliverLine = (line: string): void => {
			const trimmed = line.trim();
			if (!trimmed) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				return;
			}
			if (!isJsonObject(parsed)) return;
			const id = parsed["id"];
			if (typeof id !== "number" || !Number.isInteger(id)) return;
			if (waitingId === id && waitingResolve) {
				const res = waitingResolve;
				waitingId = null;
				waitingResolve = null;
				waitingReject = null;
				res(parsed);
			} else {
				repliesById.set(id, parsed);
			}
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("error", (err) => {
			fail(new Error(err instanceof Error ? err.message : "Codex CLI app-server output error."));
		});
		child.stdin?.on("error", (err) => {
			fail(new Error(err instanceof Error ? err.message : "Codex CLI app-server closed before answering."));
		});
		child.stdout.on("data", (chunk: string) => {
			if (settled) return;
			totalBytes += Buffer.byteLength(chunk, "utf8");
			if (totalBytes > MAX_STDOUT_BYTES) {
				fail(new Error("Codex CLI app-server output exceeded limit."));
				return;
			}
			stdoutBuf += chunk;
			let newlineIdx = stdoutBuf.indexOf("\n");
			while (newlineIdx >= 0) {
				const line = stdoutBuf.slice(0, newlineIdx);
				stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
				deliverLine(line);
				if (settled) return;
				newlineIdx = stdoutBuf.indexOf("\n");
			}
			if (stdoutBuf.length > MAX_LINE_CHARS) {
				fail(new Error("Codex CLI app-server line exceeded limit."));
			}
		});

		child.once("error", (err) => {
			fail(new Error(err instanceof Error ? err.message : "Failed to start Codex CLI."));
		});

		child.once("close", () => {
			if (stdoutBuf.trim() && !settled) {
				deliverLine(stdoutBuf);
				stdoutBuf = "";
			}
			if (!settled) {
				fail(new Error("Codex CLI app-server closed before answering."));
			}
		});

		const sendMessage = (payload: Record<string, unknown>): void => {
			if (settled || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
				throw new Error("Codex CLI app-server closed before answering.");
			}
			try {
				child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
					if (err) {
						fail(new Error(err instanceof Error ? err.message : "Codex CLI app-server closed before answering."));
					}
				});
			} catch (err) {
				throw new Error(err instanceof Error ? err.message : "Codex CLI app-server closed before answering.");
			}
		};

		const waitForReply = (id: number): Promise<Record<string, unknown>> => {
			const cached = repliesById.get(id);
			if (cached) {
				repliesById.delete(id);
				return Promise.resolve(cached);
			}
			return new Promise<Record<string, unknown>>((resolveWait, rejectWait) => {
				if (settled) {
					rejectWait(new Error("Codex CLI app-server closed before answering."));
					return;
				}
				waitingId = id;
				waitingResolve = resolveWait;
				waitingReject = rejectWait;
			});
		};

		void (async () => {
			try {
				sendMessage({
					id: 0,
					method: "initialize",
					params: {
						clientInfo: {
							name: "freehandts",
							title: "FreeHandTS",
							version: CORE_VERSION,
						},
					},
				});
				const initReply = await waitForReply(0);
				const initErr = extractRpcErrorMessage(initReply);
				if (initErr !== null) {
					fail(new Error(initErr));
					return;
				}
				sendMessage({ method: "initialized" });

				const results: Record<string, unknown>[] = [];
				for (let index = 0; index < calls.length; index += 1) {
					const call = calls[index]!;
					const id = index + 1;
					sendMessage({
						id,
						method: call.method,
						...(call.params !== undefined ? { params: call.params } : {}),
					});
					results.push(await waitForReply(id));
				}
				finish(results);
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		})();
	});
}

async function fetchChatgptLimitsUncached(options: ReadChatgptLimitsOptions): Promise<PlanLimitsItem> {
	const now = options.now ?? (() => Date.now());
	const env = options.env ?? process.env;
	const timeoutMs = options.timeoutMs ?? CODEX_LIMITS_TIMEOUT_MS;
	const base = {
		service: "chatgpt" as const,
		serviceName: "ChatGPT plan",
		source: "Codex CLI",
		manageUrl: USAGE_URL,
	};

	let command: readonly string[] | null;
	let spawnEnv: NodeJS.ProcessEnv = env;
	if (options.codexCommand !== undefined) {
		command = options.codexCommand;
	} else {
		const resolved = resolveCodexLaunch(env, {
			...(options.platform ? { platform: options.platform } : {}),
			...(options.execPath ? { execPath: options.execPath } : {}),
			...(options.isElectron !== undefined ? { isElectron: options.isElectron } : {}),
		});
		if (resolved) {
			command = [resolved.executable, ...resolved.prefixArgs, "app-server"];
			if (resolved.envOverrides) {
				spawnEnv = { ...env, ...resolved.envOverrides };
				if (resolved.envOverrides["ELECTRON_RUN_AS_NODE"] === "1") {
					delete spawnEnv["ELECTRON_NO_ATTACH_CONSOLE"];
				}
			}
		} else {
			command = null;
		}
	}

	if (!command || command.length === 0) {
		return {
			...base,
			account: null,
			checkedAt: now(),
			state: "missing",
			installCommand: CODEX_INSTALL_COMMAND,
			loginCommand: CODEX_LOGIN_COMMAND,
			detail: "Codex CLI is not installed on this computer.",
		};
	}

	let replies: readonly Record<string, unknown>[];
	try {
		replies = await runAppServerJsonl(
			command,
			[
				{ method: "account/read", params: { refreshToken: true } },
				{ method: "account/rateLimits/read" },
			],
			timeoutMs,
			spawnEnv,
		);
	} catch (error) {
		const msg = cleanDetail(error instanceof Error ? error.message : String(error));
		return {
			...base,
			account: null,
			checkedAt: now(),
			state: "error",
			loginCommand: CODEX_LOGIN_COMMAND,
			detail: msg || "Codex CLI could not report your limits.",
		};
	}

	const accountReply = replies[0] ?? {};
	const limitsReply = replies[1] ?? {};
	const accountInfo = extractCodexAccountInfo(accountReply);
	const limitsError = extractRpcErrorMessage(limitsReply);

	if (limitsError !== null) {
		const signedOut = accountInfo.signedOut || isSignedOutMessage(limitsError);
		return {
			...base,
			account: accountInfo.account,
			checkedAt: now(),
			state: signedOut ? "signed_out" : "error",
			loginCommand: CODEX_LOGIN_COMMAND,
			detail: limitsError || accountInfo.detail,
		};
	}

	const rawResult = isJsonObject(limitsReply["result"]) ? limitsReply["result"] : {};
	const parsed = extractCodexRateLimitSnapshot(rawResult);
	if (parsed.windows.length === 0) {
		if (accountInfo.signedOut) {
			return {
				...base,
				account: accountInfo.account,
				checkedAt: now(),
				state: "signed_out",
				loginCommand: CODEX_LOGIN_COMMAND,
				detail: accountInfo.detail || "Codex CLI is not signed in.",
			};
		}
		return {
			...base,
			account: accountInfo.account,
			checkedAt: now(),
			state: "error",
			loginCommand: CODEX_LOGIN_COMMAND,
			detail: "Codex returned no limits for this account.",
		};
	}

	return {
		...base,
		account: accountInfo.account,
		checkedAt: now(),
		state: "ok",
		plan: parsed.plan || accountInfo.plan,
		windows: parsed.windows,
	};
}

export function readChatgptPlanLimits(options: ReadChatgptLimitsOptions = {}): Promise<PlanLimitsItem> {
	const cacheKey = normalizeLimitsCacheKey(options.cacheKey);
	const fresh = options.fresh === true;
	const now = options.now ?? (() => Date.now());
	const ttlMs = Math.max(0, options.cacheTtlMs ?? PLAN_LIMITS_CACHE_TTL_MS);

	if (!fresh) {
		const cached = limitsCache.get(cacheKey);
		if (cached && now() - cached.checkedAt < ttlMs) {
			return Promise.resolve(cached.value);
		}
	}

	const existing = inFlightRequests.get(cacheKey);
	// Coalesce concurrent non-fresh callers on the same cacheKey (including attaching to an
	// already-running fresh request for the same scope). Explicit `fresh: true` starts a new
	// generation-tagged probe so an older in-flight request never masks a fresh check.
	if (existing && !fresh) {
		return existing.promise;
	}

	const generation = ++requestGeneration;
	const promise = fetchChatgptLimitsUncached(options)
		.then((value) => {
			const invalidatedGen = invalidatedGenerations.get(cacheKey) ?? 0;
			if (generation <= minValidGeneration || generation <= invalidatedGen) {
				return value;
			}
			const prev = limitsCache.get(cacheKey);
			if (!prev || generation >= prev.generation) {
				limitsCache.delete(cacheKey);
				limitsCache.set(cacheKey, {
					checkedAt: value.checkedAt,
					generation,
					value,
				});
				pruneBoundedMap(limitsCache, MAX_LIMITS_CACHE_ENTRIES);
			}
			return value;
		})
		.finally(() => {
			const current = inFlightRequests.get(cacheKey);
			if (current && current.generation === generation) {
				inFlightRequests.delete(cacheKey);
			}
		});

	inFlightRequests.set(cacheKey, { fresh, generation, promise });
	return promise;
}
