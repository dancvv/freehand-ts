import { t } from "./i18n.js";

export type ImageLoader = (failedUrl?: string) => Promise<string>;

export function createImageLoader(read: ImageLoader, initial?: string): ImageLoader {
	let url = initial;
	let pending: Promise<string> | undefined;
	return (failedUrl) => {
		if (url && url !== failedUrl) return Promise.resolve(url);
		if (pending) return pending;
		url = undefined;
		pending = read(failedUrl).then((next) => {
			url = next;
			return next;
		}).finally(() => { pending = undefined; });
		return pending;
	};
}

/** A Web media URL may expire between the metadata RPC and the browser's GET. */
export async function loadMessageImage(
	img: HTMLImageElement, read: ImageLoader, current: () => boolean,
): Promise<void> {
	let url = await read();
	if (!current()) return;
	img.src = url;
	try {
		await img.decode();
	} catch (error) {
		if (!url.startsWith("/api/artifact-image?") || !current()) throw error;
		url = await read(url);
		if (!current()) return;
		img.src = url;
		await img.decode();
	}
}

export function bindImageThumbnail(
	trigger: HTMLButtonElement, name: string, kind: "user" | "markdown",
	read: ImageLoader, current: () => boolean,
): void {
	const status = document.createElement("span");
	status.className = kind + "-image-status";
	status.textContent = t(`Loading image: ${name}…`, `正在加载图片：${name}…`);
	trigger.append(status);
	let loading = false;
	let failed = false;
	const visibleSession = () => trigger.isConnected && current();
	const load = async (): Promise<void> => {
		if (loading || !visibleSession()) return;
		loading = true;
		try {
			const img = document.createElement("img");
			img.className = kind === "user" ? "user-image-thumb" : "markdown-inline-image";
			img.alt = name;
			img.decoding = "async";
			await loadMessageImage(img, read, visibleSession);
			if (!visibleSession()) return;
			failed = false;
			trigger.replaceChildren(img);
			observer.disconnect();
		} catch (error) {
			if (!visibleSession()) return;
			failed = true;
			status.className = kind + "-image-error";
			status.textContent = t(`Image unavailable: ${name}. Retry`, `图片加载失败：${name}。重试`);
			status.title = error instanceof Error ? error.message : "";
		} finally {
			loading = false;
		}
	};
	const observer = new IntersectionObserver((entries) => {
		if (entries.some((entry) => entry.isIntersecting)) void load();
	}, { rootMargin: "160px" });
	observer.observe(trigger);
	trigger.addEventListener("click", () => { if (failed) void load(); });
}
