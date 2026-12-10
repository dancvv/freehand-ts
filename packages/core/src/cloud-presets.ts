import type { ProviderName } from "./types.js";

export const CLOUD_PRESETS = {
	bedrock: {
		label: "Amazon Bedrock",
		api_base: "https://bedrock-runtime.{region}.amazonaws.com/anthropic",
		provider: "anthropic",
		key: "AWS_BEARER_TOKEN_BEDROCK",
		model: "global.anthropic.claude-opus-5-5",
		place: "region",
	},
	"bedrock-openai": {
		label: "Bedrock (OpenAI API)",
		api_base: "https://bedrock-runtime.{region}.amazonaws.com/openai/v1",
		provider: "openai-chat",
		key: "AWS_BEARER_TOKEN_BEDROCK",
		model: "openai.gpt-oss-120b-1:0",
		place: "region",
	},
	azure: {
		label: "Azure OpenAI",
		api_base: "https://{resource}.openai.azure.com/openai/v1",
		provider: "openai-responses",
		key: "AZURE_OPENAI_API_KEY",
		model: "gpt-6.1-sol",
		place: "resource",
	},
	"azure-claude": {
		label: "Azure Foundry Claude",
		api_base: "https://{resource}.services.ai.azure.com/anthropic",
		provider: "anthropic",
		key: "ANTHROPIC_FOUNDRY_API_KEY",
		model: "claude-opus-5-5",
		place: "resource",
	},
	vertex: {
		label: "Google Vertex AI",
		api_base: "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global/endpoints/openapi",
		provider: "openai-chat",
		key: null,
		model: "google/gemini-4-neon",
		place: "project",
	},
	"vertex-claude": {
		label: "Vertex AI Claude",
		api_base: "https://aiplatform.googleapis.com/v1/projects/{project}/locations/global",
		provider: "anthropic",
		key: null,
		model: "claude-opus-5-5",
		place: "project",
	},
} as const;

export type CloudService = keyof typeof CLOUD_PRESETS;

export function isCloudService(value: unknown): value is CloudService {
	return typeof value === "string" && Object.hasOwn(CLOUD_PRESETS, value);
}

const regionPattern = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
const projectPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const resourcePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const locationPattern = /^(?:global|[a-z]{2,}(?:-[a-z]+)+[0-9]+)$/;

export interface CloudPlaces {
	readonly region?: string;
	readonly resource?: string;
	readonly project?: string;
	readonly location?: string;
	readonly deployment?: string;
	readonly model?: string;
}

export function cloudConnection(
	service: CloudService,
	options: CloudPlaces,
	env: Readonly<Record<string, string | undefined>> = {},
) {
	const spec = CLOUD_PRESETS[service];
	const region = options.region ?? env["AWS_REGION"] ?? env["AWS_DEFAULT_REGION"] ?? "us-east-1";
	const resource = options.resource ?? "";
	const project = options.project ?? env["GOOGLE_CLOUD_PROJECT"] ?? env["CLOUDSDK_CORE_PROJECT"] ?? env["GCLOUD_PROJECT"] ?? "";
	const location = options.location ?? "global";
	let base: string;
	let qualifier: string;
	switch (spec.place) {
		case "region":
			if (region.length > 32 || !regionPattern.test(region)) {
				throw new Error("Enter an AWS region such as us-east-1.");
			}
			base = spec.api_base.replace("{region}", region);
			qualifier = region;
			break;
		case "resource":
			if (!resourcePattern.test(resource)) {
				throw new Error("Enter an Azure resource name such as my-resource.");
			}
			base = spec.api_base.replace("{resource}", resource);
			qualifier = resource;
			break;
		case "project":
			if (!projectPattern.test(project)) {
				throw new Error("Enter a Google Cloud project ID such as my-project.");
			}
			if (location.length > 32 || !locationPattern.test(location)) {
				throw new Error("Enter a Vertex location such as global or us-central1.");
			}
			base = spec.api_base.replace("{project}", project).replace("/locations/global", `/locations/${location}`);
			if (location !== "global") {
				base = base.replace("://aiplatform.", `://${location}-aiplatform.`);
			}
			qualifier = `${project}-${location}`;
			break;
	}
	const model = (options.deployment ?? options.model ?? (spec.place === "resource" ? "" : spec.model)).trim();
	if (!model || model.length > 300 || /[\x00-\x1f\x7f]/.test(model)) {
		throw new Error("Enter the model deployment name.");
	}
	if (service === "vertex-claude" && !/^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,299}$/.test(model)) {
		throw new Error("Enter a Vertex Claude model ID.");
	}
	const id = `${service}-${qualifier}`;
	const key = spec.key ? cloudKeyName(service, qualifier) : null;
	return {
		id,
		name: `${spec.label} (${qualifier})`,
		config: {
			provider: spec.provider,
			model,
			api_base: base,
			api_key_env: key,
			auth: spec.key ? ("api_key" as const) : ("google" as const),
		},
	};
}

function cloudKeyName(service: CloudService, qualifier: string): string {
	return `FHT_CLOUD_${service}_${qualifier}`.toUpperCase().replaceAll("-", "_");
}

const SHA256_K = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(x: number, n: number): number {
	return (x >>> n) | (x << (32 - n));
}

function sha256Hex(value: string): string {
	const bytes = new TextEncoder().encode(value);
	const bitLen = bytes.length * 8;
	const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
	const buf = new Uint8Array(paddedLen);
	buf.set(bytes);
	buf[bytes.length] = 0x80;
	const view = new DataView(buf.buffer);
	view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
	view.setUint32(paddedLen - 4, bitLen >>> 0, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;
	const w = new Uint32Array(64);

	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i += 1) {
			w[i] = view.getUint32(offset + i * 4, false);
		}
		for (let i = 16; i < 64; i += 1) {
			const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
			const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let i = 0; i < 64; i += 1) {
			const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
			const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}
	return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

export function cloudProfileKeyName(baseKeyName: string, profileId: string): string {
	const tag = sha256Hex(profileId).slice(0, 12).toUpperCase();
	const maxSuffix = Math.max(4, 100 - baseKeyName.length - 2);
	if (maxSuffix <= 12) {
		return `${baseKeyName}__${tag.slice(0, maxSuffix)}`;
	}
	const rawPrefix = profileId
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	const prefixBudget = Math.min(16, maxSuffix - 13);
	const prefix = rawPrefix.slice(0, prefixBudget).replace(/_+$/, "");
	return prefix ? `${baseKeyName}__${prefix}_${tag}` : `${baseKeyName}__${tag}`;
}

export function isCloudKeyForEndpoint(
	keyName: string | null | undefined,
	routeKeyName: string | null | undefined,
): boolean {
	if (!keyName || !routeKeyName) return false;
	return keyName === routeKeyName || (keyName.startsWith(`${routeKeyName}__`) && keyName.length > routeKeyName.length + 2);
}

/** Recognize a canonical cloud deployment before selecting its credentials. */
export function cloudEndpoint(base: string, provider: ProviderName) {
	let url: URL;
	try {
		url = new URL(base);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) {
		return null;
	}
	const path = url.pathname.replace(/\/+$/, "");
	let service: CloudService;
	let qualifier: string;
	let placeValue: string;
	let location: string | undefined;
	const aws = /^bedrock-runtime\.([\w-]+)\.amazonaws\.com$/.exec(url.hostname);
	const azure = /^([\w-]+)\.(openai\.azure\.com|services\.ai\.azure\.com)$/.exec(url.hostname);
	if (aws && regionPattern.test(aws[1]!)) {
		if (path !== "/anthropic" && path !== "/openai/v1") return null;
		service = path === "/anthropic" ? "bedrock" : "bedrock-openai";
		qualifier = aws[1]!;
		placeValue = aws[1]!;
	} else if (azure && resourcePattern.test(azure[1]!)) {
		service = azure[2] === "openai.azure.com" ? "azure" : "azure-claude";
		if (path !== (service === "azure" ? "/openai/v1" : "/anthropic")) return null;
		qualifier = azure[1]!;
		placeValue = azure[1]!;
	} else {
		const vertex = /^\/v1\/projects\/([\w-]+)\/locations\/([\w-]+)(\/endpoints\/openapi)?$/.exec(path);
		if (!vertex || !projectPattern.test(vertex[1]!) || !locationPattern.test(vertex[2]!)) return null;
		const host = (vertex[2] === "global" ? "" : `${vertex[2]}-`) + "aiplatform.googleapis.com";
		if (url.hostname !== host) return null;
		service = vertex[3] ? "vertex" : "vertex-claude";
		placeValue = vertex[1]!;
		location = vertex[2]!;
		qualifier = `${placeValue}-${location}`;
	}
	const spec = CLOUD_PRESETS[service];
	if (provider !== spec.provider) return null;
	return {
		service,
		spec,
		keyName: spec.key ? cloudKeyName(service, qualifier) : null,
		placeValue,
		...(location !== undefined ? { location } : {}),
	};
}

export function hasCloudModelCatalog(service: CloudService): boolean {
	return service === "azure" || service === "azure-claude";
}
