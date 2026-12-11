import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { freehandHome } from "./pricing.js";
import { extractErrorCode, withDefaultUserAgent } from "./providers/base.js";
import { proxyFetch } from "./proxy.js";
import { isJsonObject, type JsonObject, type MutableJsonObject } from "./types.js";

export const AGENT_NAME = "FreeHandTS";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const OPENAI_RESOURCE = "https://api.openai.com/v1";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const OAUTH_SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
export const CALLBACK_PATH = "/auth/callback";
export const DEFAULT_OAUTH_PORT = 1455;
export const USAGE_URL = "https://chatgpt.com/settings/usage";
const REFRESH_MARGIN_SEC = 300;

const TERMINAL_REFRESH_ERRORS = new Set([
	"invalid_grant",
	"invalid_refresh_token",
	"token_expired",
	"refresh_token_expired",
	"refresh_token_invalidated",
	"refresh_token_reused",
]);

export class AuthError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "AuthError";
	}
}

export class NeedLoginError extends AuthError {
	public constructor(message: string) {
		super(message);
		this.name = "NeedLoginError";
	}
}

export function authBase(): string {
	return (process.env["FREEHANDTS_AUTH_BASE"] || "https://auth.openai.com").replace(/\/+$/, "");
}

function base64Url(buf: Uint8Array): string {
	return Buffer.from(buf).toString("base64url");
}

export function decodeJwtClaims(token: string): JsonObject {
	const parts = token.split(".");
	const payload = parts[1];
	if (!payload) {
		throw new AuthError("malformed ID token");
	}
	try {
		const decoded = Buffer.from(payload, "base64url").toString("utf8");
		const parsed: unknown = JSON.parse(decoded);
		if (!isJsonObject(parsed)) {
			throw new Error("not an object");
		}
		return parsed;
	} catch (err) {
		throw new AuthError(`malformed ID token (${err instanceof Error ? err.message : String(err)})`);
	}
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		if (err && typeof err === "object" && "code" in err && err.code === "EPERM") {
			return true;
		}
		return false;
	}
}

export async function withFileLock<T>(
	lockPath: string,
	fn: () => Promise<T>,
	options?: { readonly nonBlocking?: boolean; readonly timeoutMs?: number },
): Promise<T> {
	mkdirSync(join(lockPath, ".."), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + (options?.timeoutMs ?? 15_000);
	const payload = JSON.stringify({ pid: process.pid, ts: Date.now() });

	while (true) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			writeSync(fd, Buffer.from(payload, "utf8"));
			closeSync(fd);
			break;
		} catch (err) {
			const code = err && typeof err === "object" && "code" in err ? err.code : "";
			if (code !== "EEXIST") {
				throw err;
			}
			try {
				const raw = readFileSync(lockPath, "utf8");
				const parsed: unknown = JSON.parse(raw);
				const holderPid = isJsonObject(parsed) && typeof parsed["pid"] === "number" ? parsed["pid"] : 0;
				if (holderPid > 0 && !isProcessAlive(holderPid)) {
					rmSync(lockPath, { force: true });
					continue;
				}
			} catch {
				try {
					const ageMs = Date.now() - statSync(lockPath).mtimeMs;
					if (ageMs > 30_000) {
						rmSync(lockPath, { force: true });
						continue;
					}
				} catch {
					continue;
				}
			}
			if (options?.nonBlocking) {
				throw new Error(`LOCK_HELD:${lockPath}`);
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for lock ${lockPath}`);
			}
			await new Promise((r) => setTimeout(r, 25));
		}
	}

	try {
		return await fn();
	} finally {
		rmSync(lockPath, { force: true });
	}
}

export interface AccountRecord {
	subject: string;
	email?: string;
	issuer?: string;
	client_id: string;
	ext_agent_host_id: string;
	access_token?: string;
	refresh_token?: string;
	id_token?: string;
	token_type?: string;
	expires_at?: number;
	scopes?: string[];
	plan_usage?: boolean;
	saved_at?: string;
}

export interface AuthFileData {
	active: string | null;
	accounts: Record<string, AccountRecord>;
	api_keys?: Record<string, string>;
}

export class AuthStore {
	public readonly root: string;
	public readonly path: string;

	public constructor(root: string = freehandHome()) {
		this.root = root;
		this.path = join(root, "auth.json");
	}

	public load(): AuthFileData {
		try {
			const raw: unknown = JSON.parse(readFileSync(this.path, "utf8"));
			if (isJsonObject(raw)) {
				const active = typeof raw["active"] === "string" ? raw["active"] : null;
				const accounts: Record<string, AccountRecord> = {};
				if (isJsonObject(raw["accounts"])) {
					for (const [k, v] of Object.entries(raw["accounts"])) {
						if (isJsonObject(v) && typeof v["client_id"] === "string") {
							accounts[k] = v as unknown as AccountRecord;
						}
					}
				}
				const api_keys: Record<string, string> = {};
				if (isJsonObject(raw["api_keys"])) {
					for (const [k, v] of Object.entries(raw["api_keys"])) {
						if (typeof v === "string" && v.length > 0) {
							api_keys[k] = v;
						}
					}
				}
				return { active, accounts, api_keys };
			}
		} catch {
			// Fall through to empty store.
		}
		return { active: null, accounts: {}, api_keys: {} };
	}

	private writePrivate(targetPath: string, text: string): void {
		mkdirSync(this.root, { recursive: true, mode: 0o700 });
		const tmp = `${targetPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
		const fd = openSync(tmp, "w", 0o600);
		try {
			writeSync(fd, Buffer.from(text, "utf8"));
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, targetPath);
		try {
			chmodSync(targetPath, 0o600);
		} catch {
			// Windows ignores POSIX mode bits.
		}
	}

	public save(data: AuthFileData): void {
		this.writePrivate(this.path, `${JSON.stringify(data, null, 1)}\n`);
	}

	public hostId(): string {
		const hostPath = join(this.root, "host_id");
		try {
			const val = readFileSync(hostPath, "utf8").trim();
			if (val.startsWith("urn:uuid:")) {
				return val;
			}
		} catch {
			// Generate new host_id.
		}
		const fresh = `urn:uuid:${randomUUID()}`;
		this.writePrivate(hostPath, `${fresh}\n`);
		return fresh;
	}

	public activeAccount(): AccountRecord | null {
		const data = this.load();
		if (!data.active) return null;
		return data.accounts[data.active] ?? null;
	}

	public hasLogin(): boolean {
		const acct = this.activeAccount();
		return Boolean(acct && acct.refresh_token && acct.plan_usage);
	}

	public apiKeys(): Record<string, string> {
		return this.load().api_keys ?? {};
	}

	public resolveApiKey(envVarName: string | null | undefined): string | null {
		if (!envVarName) return null;
		const fromEnv = process.env[envVarName];
		if (fromEnv && fromEnv.trim()) {
			return fromEnv.trim();
		}
		const saved = this.apiKeys()[envVarName];
		return saved && saved.trim() ? saved.trim() : null;
	}

	public async setApiKey(name: string, value: string | null): Promise<boolean> {
		return await withFileLock(join(this.root, "auth.lock"), async () => {
			const data = this.load();
			const keys = { ...(data.api_keys ?? {}) };
			if (value === null) {
				if (!(name in keys)) return false;
				delete keys[name];
			} else {
				keys[name] = value;
			}
			data.api_keys = keys;
			this.save(data);
			return true;
		});
	}

	public async accessToken(forceRefresh: boolean = false): Promise<string> {
		const acct = this.activeAccount();
		if (!acct || !acct.refresh_token) {
			throw new NeedLoginError("not signed in with ChatGPT; run `freehandts login`");
		}
		const nowSec = Date.now() / 1000;
		if (!forceRefresh && acct.access_token && (acct.expires_at ?? 0) - REFRESH_MARGIN_SEC > nowSec) {
			return acct.access_token;
		}
		const seenToken = acct.access_token;
		return await withFileLock(join(this.root, "auth.lock"), async () => {
			const data = this.load();
			const latest = data.active ? (data.accounts[data.active] ?? null) : null;
			if (!latest || !latest.refresh_token) {
				throw new NeedLoginError("not signed in with ChatGPT; run `freehandts login`");
			}
			const freshNow = (latest.expires_at ?? 0) - REFRESH_MARGIN_SEC > Date.now() / 1000;
			if (freshNow && latest.access_token && (!forceRefresh || latest.access_token !== seenToken)) {
				return latest.access_token;
			}
			const body = new URLSearchParams({
				grant_type: "refresh_token",
				client_id: latest.client_id,
				refresh_token: latest.refresh_token,
				resource: OPENAI_RESOURCE,
			});
			let resp: Response;
			try {
				resp = await proxyFetch(`${authBase()}/api/accounts/oauth/token`, {
					method: "POST",
					headers: withDefaultUserAgent({
						"Content-Type": "application/x-www-form-urlencoded",
						Accept: "application/json",
					}),
					body: body.toString(),
					signal: AbortSignal.timeout(60_000),
				});
			} catch (err) {
				throw new AuthError(`token refresh failed (${err instanceof Error ? err.name : "NetworkError"})`);
			}
			const text = await resp.text();
			if (!resp.ok) {
				const code = extractErrorCode(text);
				if (code && TERMINAL_REFRESH_ERRORS.has(code)) {
					clearTokens(latest);
					this.save(data);
					throw new NeedLoginError(
						`the ChatGPT sign-in is no longer valid (${code}); run \`freehandts login\``,
					);
				}
				throw new AuthError(`token refresh failed (HTTP ${resp.status}, ${code ?? "no error code"})`);
			}
			const parsed: unknown = text.trim() ? JSON.parse(text) : {};
			if (!isJsonObject(parsed)) {
				throw new AuthError("token response was not a JSON object");
			}
			applyTokenResponse(latest, parsed);
			this.save(data);
			return latest.access_token!;
		});
	}
}

function clearTokens(acct: AccountRecord): void {
	delete acct.access_token;
	delete acct.refresh_token;
	delete acct.id_token;
	delete acct.expires_at;
}

function applyTokenResponse(acct: AccountRecord, token: JsonObject): void {
	const access = token["access_token"];
	const refresh = token["refresh_token"];
	const expiresIn = token["expires_in"];
	if (typeof access !== "string" || !access) throw new AuthError("token response is missing access_token");
	if (typeof refresh !== "string" || !refresh) throw new AuthError("token response is missing refresh_token");
	if (typeof expiresIn !== "number" && typeof expiresIn !== "string") {
		throw new AuthError("token response is missing expires_in");
	}
	const scopes =
		typeof token["scope"] === "string" && token["scope"].trim()
			? token["scope"].trim().split(/\s+/)
			: (acct.scopes ?? []);
	acct.access_token = access;
	acct.refresh_token = refresh;
	acct.token_type = typeof token["token_type"] === "string" ? token["token_type"] : "Bearer";
	acct.expires_at = Date.now() / 1000 + Number(expiresIn);
	acct.scopes = scopes;
	acct.plan_usage = scopes.includes(PLAN_SCOPE);
	acct.saved_at = new Date().toISOString();
	if (typeof token["id_token"] === "string") {
		acct.id_token = token["id_token"];
	}
}

export function verifyIdTokenClaims(idToken: string, clientId: string, nonce: string): JsonObject {
	const claims = decodeJwtClaims(idToken);
	const aud = claims["aud"];
	const audList = Array.isArray(aud) ? aud : [aud];
	if (claims["iss"] !== authBase()) {
		throw new AuthError("ID token issuer does not match");
	}
	if (!audList.includes(clientId)) {
		throw new AuthError("ID token audience does not match the issued client ID");
	}
	if (Number(claims["exp"] ?? 0) < Date.now() / 1000 - 60) {
		throw new AuthError("ID token has expired");
	}
	if (claims["nonce"] !== nonce) {
		throw new AuthError("ID token nonce does not match this sign-in");
	}
	if (typeof claims["sub"] !== "string" || !claims["sub"]) {
		throw new AuthError("ID token has no subject");
	}
	return claims;
}

export async function loginWithChatGpt(
	store: AuthStore,
	options?: {
		readonly newAccount?: boolean;
		readonly port?: number;
		readonly openBrowser?: (url: string) => void;
		readonly notify?: (msg: string) => void;
		readonly timeoutMs?: number;
	},
): Promise<{ readonly account: AccountRecord; readonly firstSignIn: boolean }> {
	const hostId = store.hostId();
	const existing = options?.newAccount ? null : store.activeAccount();
	const reauth = Boolean(existing?.client_id);
	const clientId = reauth && existing ? existing.client_id : DYNAMIC_CLIENT_ID;
	const verifier = base64Url(randomBytes(32));
	const state = base64Url(randomBytes(24));
	const nonce = base64Url(randomBytes(24));
	const challenge = base64Url(createHash("sha256").update(verifier).digest());

	const callbackResult = await new Promise<{ readonly port: number; readonly wait: () => Promise<Record<string, string>>; readonly close: () => void }>(
		(resolveServer, rejectServer) => {
			let resolveCode!: (q: Record<string, string>) => void;
			const waitPromise = new Promise<Record<string, string>>((r) => {
				resolveCode = r;
			});

			const srv = createServer((req, res) => {
				const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
				const replyHtml = (status: number, msg: string) => {
					const body = `<!doctype html><meta charset=utf-8><title>FreeHandTS</title><body style='font-family:system-ui;padding:3em'><p>${msg}</p></body>`;
					res.writeHead(status, {
						"Content-Type": "text/html; charset=utf-8",
						"Content-Length": Buffer.byteLength(body),
					});
					res.end(body);
				};
				if (parsedUrl.pathname !== CALLBACK_PATH) {
					replyHtml(404, "Not found.");
					return;
				}
				const q = Object.fromEntries(parsedUrl.searchParams.entries());
				if (q["state"] !== state) {
					replyHtml(400, "This sign-in link does not match the pending FreeHandTS sign-in.");
					return;
				}
				if (q["error"]) {
					replyHtml(400, "ChatGPT was not connected. You can close this window.");
				} else if (!q["code"]) {
					replyHtml(400, "The callback did not contain an authorization code.");
					q["error"] = "missing_code";
				} else {
					replyHtml(200, "Signed in. You can close this window and return to the terminal.");
				}
				resolveCode(q);
			});

			const desiredPort = options?.port ?? DEFAULT_OAUTH_PORT;
			srv.once("error", () => {
				srv.listen(0, "127.0.0.1", () => {
					const addr = srv.address();
					if (addr && typeof addr === "object") {
						resolveServer({ port: addr.port, wait: () => waitPromise, close: () => srv.close() });
					} else {
						rejectServer(new AuthError("Could not bind loopback callback port"));
					}
				});
			});
			srv.listen(desiredPort, "127.0.0.1", () => {
				const addr = srv.address();
				if (addr && typeof addr === "object") {
					resolveServer({ port: addr.port, wait: () => waitPromise, close: () => srv.close() });
				}
			});
		},
	);

	const redirectUri = `http://127.0.0.1:${callbackResult.port}${CALLBACK_PATH}`;
	const params: MutableJsonObject = {
		client_id: clientId,
		response_type: "code",
		redirect_uri: redirectUri,
		scope: OAUTH_SCOPE,
		resource: OPENAI_RESOURCE,
		state,
		nonce,
		code_challenge: challenge,
		code_challenge_method: "S256",
		ext_agent_host_id: hostId,
	};
	if (reauth && existing?.email) {
		params["login_hint"] = existing.email;
	} else if (!reauth) {
		params["agent_name_hint"] = AGENT_NAME;
	}
	const search = new URLSearchParams(
		Object.entries(params).map(([k, v]): [string, string] => [k, String(v ?? "")]),
	).toString();
	const authorizeUrl = `${authBase()}/api/accounts/authorize?${search}`;

	const notify = options?.notify ?? ((m: string) => process.stderr.write(`${m}\n`));
	let timer: NodeJS.Timeout | undefined;
	let result: Record<string, string>;
	try {
		notify(`Continue with ChatGPT in your browser. If it does not open, visit:\n${authorizeUrl}`);
		options?.openBrowser?.(authorizeUrl);
		result = await Promise.race([
			callbackResult.wait(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new AuthError("timed out waiting for the browser sign-in")), options?.timeoutMs ?? 600_000);
			}),
		]);
	} finally {
		clearTimeout(timer);
		callbackResult.close();
	}

	if (result["error"]) {
		throw new AuthError(`ChatGPT sign-in was not completed (${result["error"]})`);
	}
	let issued = result["client_id"];
	if (reauth) {
		if (issued && issued !== clientId) {
			throw new AuthError("the callback returned a different client ID than this registration; not saved");
		}
		issued = clientId;
	} else if (!issued || issued === DYNAMIC_CLIENT_ID) {
		throw new AuthError("registration incomplete: the callback did not contain an issued client ID");
	}

	const form = new URLSearchParams({
		grant_type: "authorization_code",
		client_id: issued,
		code: result["code"] ?? "",
		code_verifier: verifier,
		redirect_uri: redirectUri,
		resource: OPENAI_RESOURCE,
	});
	const tokenResp = await proxyFetch(`${authBase()}/api/accounts/oauth/token`, {
		method: "POST",
		headers: withDefaultUserAgent({
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		}),
		body: form.toString(),
	});
	const tokenRaw = await tokenResp.text();
	if (!tokenResp.ok) {
		const code = extractErrorCode(tokenRaw);
		throw new AuthError(
			`code exchange failed (HTTP ${tokenResp.status}, ${code ?? "no error code"}); run \`freehandts login\` again`,
		);
	}
	const tokenJson: unknown = JSON.parse(tokenRaw);
	if (!isJsonObject(tokenJson) || typeof tokenJson["id_token"] !== "string") {
		throw new AuthError("token response did not contain an ID token");
	}
	const claims = verifyIdTokenClaims(tokenJson["id_token"], issued, nonce);
	const sub = String(claims["sub"]);
	if (reauth && existing?.subject && sub !== existing.subject) {
		throw new AuthError("signed in as a different account; use `freehandts login --new-account` to add it");
	}
	const data = store.load();
	const prev = data.accounts[sub];
	const firstSignIn = !prev?.client_id;
	const acct: AccountRecord = {
		...(prev ?? {}),
		subject: sub,
		...(typeof claims["email"] === "string" ? { email: claims["email"] } : {}),
		...(typeof claims["iss"] === "string" ? { issuer: claims["iss"] } : {}),
		client_id: issued,
		ext_agent_host_id: hostId,
	};
	applyTokenResponse(acct, tokenJson);
	data.accounts[sub] = acct;
	data.active = sub;
	store.save(data);
	return { account: acct, firstSignIn };
}

export async function logoutChatGpt(store: AuthStore): Promise<{ readonly signedIn: boolean; readonly revoked: boolean }> {
	const data = store.load();
	const activeId = data.active;
	const acct = activeId ? data.accounts[activeId] : undefined;
	if (!acct || !acct.refresh_token) {
		return { signedIn: false, revoked: true };
	}
	let revoked = false;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			const configResp = await proxyFetch(`${authBase()}/.well-known/openid-configuration`, {
				headers: withDefaultUserAgent({ Accept: "application/json" }),
				signal: AbortSignal.timeout(10_000),
			});
			if (!configResp.ok) {
				if (configResp.status < 500) break;
				throw new Error(`HTTP ${configResp.status}`);
			}
			const configJson: unknown = JSON.parse(await configResp.text());
			const endpoint = isJsonObject(configJson) && typeof configJson["revocation_endpoint"] === "string"
				? configJson["revocation_endpoint"]
				: null;
			if (!endpoint) break;
			const form = new URLSearchParams({
				token: acct.refresh_token,
				token_type_hint: "refresh_token",
				client_id: acct.client_id,
			});
			const revokeResp = await proxyFetch(endpoint, {
				method: "POST",
				headers: withDefaultUserAgent({
					"Content-Type": "application/x-www-form-urlencoded",
					Accept: "application/json",
				}),
				body: form.toString(),
				signal: AbortSignal.timeout(10_000),
			});
			if (revokeResp.ok) {
				revoked = true;
				break;
			}
			if (revokeResp.status < 500) break;
		} catch {
			// Retry transient transport/timeout errors up to 3 attempts.
		}
		if (attempt < 2) {
			await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
		}
	}
	// Clear tokens locally even if remote revocation failed.
	await withFileLock(join(store.root, "auth.lock"), async () => {
		const latest = store.load();
		const target = activeId ? latest.accounts[activeId] : undefined;
		if (target) {
			clearTokens(target);
			store.save(latest);
		}
	});
	return { signedIn: true, revoked };
}
