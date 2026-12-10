import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { NeedLoginError } from "./auth.js";
import { isJsonObject } from "./types.js";

const WORKER_KIND = "freehandts-google-adc";
const ACQUIRE_TIMEOUT_MS = 20_000;
const ADC_HELP =
	"Google Application Default Credentials are unavailable. Run gcloud auth application-default login or configure a workload identity.";
const LIBRARY_HELP =
	"Vertex authentication requires google-auth-library. Reinstall FreeHandTS with optional dependencies: npm install -g freehandts --include=optional.";

interface AccessToken {
	token: string;
	expiresAt: number;
}

async function runGoogleWorker(projectId: string): Promise<void> {
	const port = parentPort!;
	const controller = new AbortController();
	port.once("message", () => controller.abort());
	try {
		const { GoogleAuth } = await import("google-auth-library").catch(() => {
			throw new NeedLoginError(LIBRARY_HELP);
		});
		const auth = new GoogleAuth({
			projectId,
			scopes: ["https://www.googleapis.com/auth/cloud-platform"],
			clientOptions: { transporterOptions: { signal: controller.signal, timeout: ACQUIRE_TIMEOUT_MS } },
		});
		const client = await auth.getClient();
		controller.signal.throwIfAborted();
		const { token } = await client.getAccessToken();
		if (!token) throw new Error();
		port.postMessage({ token, expiresAt: client.credentials.expiry_date ?? 0 });
	} catch (error) {
		// Vendor errors can contain request bodies and credentials.
		port.postMessage({ error: error instanceof NeedLoginError ? LIBRARY_HELP : ADC_HELP });
	} finally {
		port.close();
	}
}

if (!isMainThread && workerData?.kind === WORKER_KIND && typeof workerData.projectId === "string" && parentPort) {
	void runGoogleWorker(workerData.projectId);
}

function exchange(projectId: string, signal: AbortSignal): Promise<AccessToken> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL(import.meta.url), {
			workerData: { kind: WORKER_KIND, projectId },
			execArgv: [],
			stdout: true,
			stderr: true,
		});
		worker.stdout.resume();
		worker.stderr.resume();
		const stop = () => {
			worker.postMessage("abort");
			// Some ADC implementations call the GCE metadata module without propagating AbortSignal.
			const force = setTimeout(() => {
				void worker.terminate();
			}, 25);
			force.unref();
			reject(signal.reason);
		};
		signal.addEventListener("abort", stop, { once: true });
		worker.once("message", (message: unknown) => {
			if (isJsonObject(message) && typeof message["token"] === "string" && typeof message["expiresAt"] === "number") {
				resolve({ token: message["token"], expiresAt: message["expiresAt"] });
			} else {
				reject(
					new NeedLoginError(
						isJsonObject(message) && message["error"] === LIBRARY_HELP ? LIBRARY_HELP : ADC_HELP,
					),
				);
			}
			void worker.terminate();
		});
		worker.once("error", () => reject(new NeedLoginError(ADC_HELP)));
		worker.once("exit", () => {
			signal.removeEventListener("abort", stop);
			reject(new NeedLoginError(ADC_HELP));
		});
	});
}

interface PendingExchange {
	controller: AbortController;
	result: Promise<AccessToken>;
	waiters: number;
}

const pending = new Map<string, PendingExchange>();
const tokens = new Map<string, AccessToken>();

export function googleCredentialFile(): string {
	const appData = process.env["APPDATA"];
	const configDir =
		process.env["CLOUDSDK_CONFIG"] ||
		(process.platform === "win32" && appData ? join(appData, "gcloud") : join(homedir(), ".config", "gcloud"));
	return (
		process.env["GOOGLE_APPLICATION_CREDENTIALS"] ||
		process.env["google_application_credentials"] ||
		join(configDir, "application_default_credentials.json")
	);
}

function credentialSourceKey(base: string): string {
	const file = googleCredentialFile();
	const stat = statSync(file, { throwIfNoEntry: false });
	return JSON.stringify([
		base,
		file,
		stat?.ino,
		stat?.mtimeMs,
		stat?.ctimeMs,
		process.env["GOOGLE_CLOUD_QUOTA_PROJECT"],
		process.env["GCE_METADATA_HOST"],
	]);
}

export async function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	signal.throwIfAborted();
	let stop!: () => void;
	const cancelled = new Promise<never>((_, reject) => {
		stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
	});
	try {
		return await Promise.race([work, cancelled]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

export async function googleToken(base: string, refresh: boolean, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const key = credentialSourceKey(base);
	const cached = tokens.get(key);
	if (!refresh && cached && cached.expiresAt > Date.now() + 300_000) return cached.token;
	tokens.delete(key);
	let flight = pending.get(key);
	if (!flight) {
		const controller = new AbortController();
		const limited = AbortSignal.any([controller.signal, AbortSignal.timeout(ACQUIRE_TIMEOUT_MS)]);
		const projectId = new URL(base).pathname.split("/")[3]!;
		const result = exchange(projectId, limited)
			.then((value) => {
				if (!limited.aborted && value.expiresAt > Date.now() + 300_000) {
					if (tokens.size >= 32) tokens.delete(tokens.keys().next().value!);
					tokens.set(key, value);
				}
				return value;
			})
			.finally(() => {
				if (pending.get(key)?.controller === controller) pending.delete(key);
			});
		flight = { controller, result, waiters: 0 };
		pending.set(key, flight);
	}
	flight.waiters += 1;
	try {
		return (await abortable(flight.result, signal)).token;
	} finally {
		if (--flight.waiters === 0 && pending.get(key) === flight) {
			pending.delete(key);
			flight.controller.abort();
		}
	}
}
