import { t } from "./i18n.js";

const OTHER = "Other";

interface Manufacturer {
	readonly name: string;
	readonly namespaces: readonly string[];
	readonly family: RegExp;
	readonly aliases: readonly string[];
}

function maker(name: string, namespaces: string, family: RegExp, aliases = ""): Manufacturer {
	return { name, namespaces: namespaces.split(" "), family, aliases: aliases.split(" ").filter(Boolean) };
}

const manufacturers = [
	maker("OpenAI", "openai", /^(?:(?:chat)?gpt(?:[-_.\d]|$)|o[134](?:[-_.]|$)|codex(?:[-_.\d]|$)|tts(?:[-_.]|$)|(?:omni|text)-moderation(?:[-_.]|$)|text-embedding-(?:3|ada)(?:[-_.]|$)|whisper(?:[-_.\d]|$)|dall-e(?:[-_.\d]|$)|sora(?:[-_.\d]|$)|(?:davinci|babbage|curie|ada)-(?:001|002|codex)(?:[-_.]|$)|computer-use-preview(?:[-_.]|$))/, "open ai"),
	maker("Anthropic", "anthropic", /^claude(?:[-_.\d]|$)/),
	maker("Google", "google google-deepmind", /^(?:gemini|gemma|learnlm|imagen|veo|palm|text-bison|chat-bison|code-bison|codechat-bison)(?:[-_.\d]|$)|^(?:text-embedding-00[45]|text-multilingual-embedding-002|embedding-001)(?:[-_.]|$)/, "谷歌"),
	maker("DeepSeek", "deepseek deepseek-ai", /^deepseek(?:[-_.\d]|$)/, "深度求索"),
	maker("Alibaba", "alibaba alibaba-cloud alibabacloud qwen tongyi", /^(?:qwen|qwq|qvq|wanx|wan2)(?:[-_.\d]|$)/, "aliyun 阿里云 阿里巴巴 阿里 通义 通义千问"),
	maker("Meta", "meta meta-llama facebook", /^(?:meta-llama|llama|codellama|code-llama)(?:[-_.\d]|$)/),
	maker("xAI", "xai x-ai", /^grok(?:[-_.\d]|$)/),
	maker("Mistral", "mistral mistralai", /^(?:mistral|mixtral|codestral|pixtral|ministral|mathstral|devstral|magistral|voxtral|open-mistral|open-mixtral)(?:[-_.\d]|$)/),
	maker("Moonshot", "moonshot moonshotai moonshot-ai", /^(?:kimi|moonshot)(?:[-_.\d]|$)/, "月之暗面"),
	maker("Zhipu", "zhipu zhipuai zhipu-ai z-ai thudm", /^(?:glm|chatglm|codegeex|cogview|cogvideox|charglm|emohaa)(?:[-_.\d]|$)/, "智谱 智谱清言 智谱ai"),
	maker("ByteDance", "bytedance bytedance-seed doubao", /^(?:doubao|seed-(?:1|thinking|coder|oss))(?:[-_.\d]|$)/, "字节 字节跳动 豆包 火山"),
	maker("MiniMax", "minimax minimaxai", /^(?:minimax|abab)(?:[-_.\d]|$)/, "海螺"),
	maker("Cohere", "cohere cohereforai cohere-ai", /^(?:c4ai-command|command(?:-(?:a|r|light|nightly)|$)|aya-(?:expanse|vision)|(?:rerank|embed)-(?:english|multilingual|v\d))(?:[-_.\d]|$)/),
	maker("Amazon", "amazon", /^(?:amazon-nova|nova-(?:pro|lite|micro|premier|canvas|reel)|titan-(?:text|embed|image))(?:[-_.\d]|$)/, "aws 亚马逊"),
	maker("Microsoft", "microsoft", /^(?:phi-[234]|mai-ds-r1)(?:[-_.\d]|$)/, "微软"),
	maker("NVIDIA", "nvidia", /^nemotron(?:[-_.\d]|$)/, "英伟达"),
	maker("Perplexity", "perplexity", /^(?:sonar(?:-(?:pro|reasoning|deep-research))?$|r1-1776(?:[-_.]|$))/),
	maker("01.AI", "01-ai 01ai", /^yi-(?:large|lightning|medium|spark|vision|coder|vl|1\.5|34b|6b|9b)(?:[-_.\d]|$)/, "零一万物"),
	maker("Tencent", "tencent", /^hunyuan(?:[-_.\d]|$)/, "腾讯 混元"),
	maker("Baidu", "baidu", /^ernie(?:[-_.\d]|$)/, "百度 文心"),
	maker("StepFun", "stepfun stepfun-ai", /^step-(?:1|2|r1)(?:[-_.\d]|$)/, "阶跃 阶跃星辰"),
	maker("Baichuan", "baichuan baichuan-inc", /^baichuan(?:[-_.\d]|$)/, "百川"),
	maker("AI21", "ai21", /^jamba(?:[-_.\d]|$)/),
	maker("IBM", "ibm ibm-granite", /^granite(?:[-_.\d]|$)/),
	maker("Xiaomi", "xiaomi xiaomimimo", /^mimo(?:[-_.\d]|$)/, "小米"),
];
const byNamespace = new Map(manufacturers.flatMap((m) => m.namespaces.map((key) => [key, m] as const)));
const byName = new Map(manufacturers.map((m) => [m.name, m]));

export function manufacturerOf(model: string): string {
	// An explicit author wins over the base family in a distilled or fine-tuned model's name.
	const parts = model.trim().toLowerCase().split("/").filter(Boolean);
	const leaf = parts.pop() ?? "";
	for (const namespace of parts.reverse()) {
		const known = byNamespace.get(namespace);
		if (known) return known.name;
	}
	const qualified = leaf.replace(/^(?:(?:us|eu|jp|apac|au|global)\.|(?:ft|openrouter|bedrock|vertex_ai|azure|ollama|litellm):)/, "");
	const author = byNamespace.get(qualified.split(/[.:]/, 1)[0] ?? "");
	const family = qualified.split(/[:@]/, 1)[0] ?? "";
	return author?.name ?? manufacturers.find((m) => m.family.test(family))?.name ?? OTHER;
}

export function manufacturerLabel(name: string): string {
	return name === OTHER ? t("Other", "其他") : name;
}

export function modelMatchesSearch(model: string, query: string, ...connection: (string | undefined)[]): boolean {
	const normalized = query.trim().toLowerCase();
	if (!normalized) return true;
	const terms = normalized.split(/\s+/);
	const searchable = [model, ...connection].filter(Boolean).join(" ").toLowerCase();
	const name = manufacturerOf(model);
	const source = byName.get(name);
	const words = source ? [name.toLowerCase(), ...source.namespaces, ...source.aliases] : ["other", "其他"];
	return terms.every((term) => searchable.includes(term) || words.some((word) => word.startsWith(term)));
}

function compareManufacturers(a: string, b: string): number {
	if (a === b) return 0;
	if (a === OTHER) return 1;
	if (b === OTHER) return -1;
	return a.localeCompare(b, "en");
}

export function manufacturerGroups<T>(items: readonly T[], modelId: (item: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const maker = manufacturerOf(modelId(item));
		const group = groups.get(maker);
		if (group) group.push(item);
		else groups.set(maker, [item]);
	}
	return new Map([...groups].sort(([a], [b]) => compareManufacturers(a, b)));
}

export function syncManufacturerSelect(select: HTMLSelectElement, makers: Iterable<string>): string {
	const names = [...new Set(makers)].sort(compareManufacturers);
	select.setAttribute("aria-label", t("Manufacturer", "厂商"));
	select.hidden = names.length < 2;
	if (select.hidden) {
		if (select.length) select.replaceChildren();
		return "";
	}
	const values = ["", ...names];
	const labels = [t("All manufacturers", "全部厂商"), ...names.map(manufacturerLabel)];
	if (select.length !== values.length || values.some((value, i) =>
		select.options[i]?.value !== value || select.options[i]?.text !== labels[i])) {
		const previous = select.value;
		select.replaceChildren(...values.map((value, i) => new Option(labels[i], value)));
		select.value = names.includes(previous) ? previous : "";
	}
	return select.value;
}
