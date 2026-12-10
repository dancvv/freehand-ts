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

function shortProfileHash(value: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x811c9dc5;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ (code + i), 0x01000193) >>> 0;
	}
	return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`.toUpperCase();
}

export function cloudProfileKeyName(baseKeyName: string, profileId: string): string {
	const rawSuffix = profileId
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	const suffix = rawSuffix || "PROFILE";
	const maxSuffix = Math.max(4, 100 - baseKeyName.length - 2);
	const bounded = suffix.length <= maxSuffix ? suffix : shortProfileHash(profileId).slice(0, maxSuffix);
	return `${baseKeyName}__${bounded}`;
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
