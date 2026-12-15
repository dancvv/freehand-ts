import { button } from "./dom.js";
import { t } from "./i18n.js";
import { createImageLoader, loadMessageImage, type ImageLoader } from "./message-image-loader.js";
import type { DesktopBridge } from "./protocol.js";

export interface LightboxImageItem {
	readonly dataUrl?: string;
	readonly load?: ImageLoader;
	readonly label: string;
	readonly displayPath?: string;
}

export interface OpenImageLightboxOptions {
	readonly images?: readonly LightboxImageItem[];
	readonly initialIndex?: number;
	readonly dataUrl?: string;
	readonly label?: string;
	readonly displayPath?: string;
	readonly returnFocusTo: HTMLElement | null;
	readonly copyImage?: (blob: Blob) => Promise<void>;
	readonly saveImage?: (blob: Blob, filename: string) => void | Promise<void>;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const SWIPE_THRESHOLD_PX = 48;
const DRAG_CLICK_SUPPRESS_PX = 6;
const ACTION_FEEDBACK_MS = 1600;

export function extensionForImageMime(mime: string): string {
	switch (mime.toLowerCase().split(";")[0]?.trim()) {
		case "image/png":
			return ".png";
		case "image/jpeg":
			return ".jpg";
		case "image/webp":
			return ".webp";
		case "image/gif":
			return ".gif";
		case "image/svg+xml":
			return ".svg";
		default:
			return ".png";
	}
}

function extensionMatchesMime(ext: string, mime: string): boolean {
	const lowerExt = ext.toLowerCase();
	const cleanMime = mime.toLowerCase().split(";")[0]?.trim();
	if (cleanMime === "image/jpeg") return lowerExt === ".jpg" || lowerExt === ".jpeg";
	if (cleanMime === "image/png") return lowerExt === ".png";
	if (cleanMime === "image/webp") return lowerExt === ".webp";
	if (cleanMime === "image/gif") return lowerExt === ".gif";
	if (cleanMime === "image/svg+xml") return lowerExt === ".svg";
	return false;
}

export function buildImageDownloadFilename(
	label: string,
	displayPath: string | undefined,
	mime: string,
): string {
	const raw = (displayPath || label || "image").trim();
	const base = raw.split(/[\\/]/).pop() ?? "";
	const cleaned = base
		.replace(/[\x00-\x1f:*?"<>|]/g, "_")
		.replace(/\s+/g, " ")
		.replace(/^\.+|\.+$/g, "")
		.trim();
	const safeBase = cleaned || "image";
	const ext = extensionForImageMime(mime);
	const knownExtMatch = /\.(png|jpe?g|webp|gif|svg)$/i.exec(safeBase);
	if (knownExtMatch) {
		if (extensionMatchesMime(knownExtMatch[0], mime)) return safeBase;
		return `${safeBase.slice(0, -knownExtMatch[0].length)}${ext}`;
	}
	return `${safeBase}${ext}`;
}

export async function imageSourceToBlob(src: string): Promise<Blob> {
	if (!src) throw new Error("Image source is unavailable.");
	if (src.startsWith("data:")) {
		const comma = src.indexOf(",");
		if (comma < 0) throw new Error("Invalid data URL.");
		const meta = src.slice(5, comma);
		const payload = src.slice(comma + 1);
		const isBase64 = /;base64$/i.test(meta);
		const mime = meta.replace(/;base64$/i, "").trim() || "application/octet-stream";
		if (isBase64) {
			const binary = atob(payload);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i += 1) {
				bytes[i] = binary.charCodeAt(i);
			}
			return new Blob([bytes], { type: mime });
		}
		return new Blob([decodeURIComponent(payload)], { type: mime });
	}
	const response = await fetch(src);
	if (!response.ok) throw new Error(`Could not read image (${response.status}).`);
	return await response.blob();
}

export async function imageElementToPngBlob(
	img: HTMLImageElement,
	retainedBlob?: Blob | null,
): Promise<Blob> {
	const original = retainedBlob ?? (await imageSourceToBlob(img.currentSrc || img.src));
	if (original.type.toLowerCase() === "image/png") {
		return original;
	}
	const width = img.naturalWidth || img.width;
	const height = img.naturalHeight || img.height;
	if (!width || !height) {
		throw new Error("Image dimensions are unavailable.");
	}
	const canvas = document.createElement("canvas");
	try {
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Canvas rendering is unavailable.");
		ctx.drawImage(img, 0, 0, width, height);
		const pngBlob = await new Promise<Blob | null>((resolve) => {
			if (typeof canvas.toBlob !== "function") {
				resolve(null);
				return;
			}
			canvas.toBlob((blob) => resolve(blob), "image/png");
		});
		if (!pngBlob) throw new Error("Could not encode image as PNG.");
		return pngBlob;
	} finally {
		canvas.width = 0;
		canvas.height = 0;
	}
}

function nativeCopyBridge(): DesktopBridge["copyImage"] | undefined {
	if (typeof window === "undefined") return undefined;
	const bridge = (window as Window & { readonly freehand?: Partial<DesktopBridge> }).freehand;
	return typeof bridge?.copyImage === "function" ? bridge.copyImage : undefined;
}

async function defaultCopyImageBlob(blob: Blob): Promise<void> {
	const nativeCopy = nativeCopyBridge();
	if (nativeCopy) {
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const reply = await nativeCopy(bytes);
		if (!reply.ok) throw new Error(reply.error);
		return;
	}
	if (
		typeof navigator === "undefined" ||
		!navigator.clipboard ||
		typeof navigator.clipboard.write !== "function" ||
		typeof ClipboardItem !== "function"
	) {
		throw new Error("Clipboard image copy is unavailable.");
	}
	await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

function defaultSaveImageBlob(blob: Blob, filename: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => {
		try {
			URL.revokeObjectURL(url);
		} catch {}
	}, 10_000);
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function normalizeItems(options: OpenImageLightboxOptions): {
	readonly items: readonly LightboxImageItem[];
	readonly startIndex: number;
} | null {
	if (options.images && options.images.length > 0) {
		const startIndex = clamp(Math.trunc(options.initialIndex ?? 0), 0, options.images.length - 1);
		return { items: options.images, startIndex };
	}
	if (options.dataUrl) {
		return {
			items: [
				{
					dataUrl: options.dataUrl,
					label: options.label ?? "Image",
					...(options.displayPath ? { displayPath: options.displayPath } : {}),
				},
			],
			startIndex: 0,
		};
	}
	return null;
}

export function openImageLightbox(options: OpenImageLightboxOptions): void {
	const normalized = normalizeItems(options);
	if (!normalized) return;
	const { items } = normalized;
	let currentIndex = normalized.startIndex;

	const existing = document.getElementById("image-lightbox");
	if (existing instanceof HTMLDialogElement) existing.close();

	const dialog = document.createElement("dialog");
	dialog.id = "image-lightbox";
	dialog.className = "image-lightbox";
	dialog.setAttribute("aria-modal", "true");
	dialog.setAttribute("aria-label", t("Image preview", "图片预览"));

	const header = document.createElement("header");
	header.className = "image-lightbox-header";

	const titleWrap = document.createElement("div");
	titleWrap.className = "image-lightbox-title";
	const titleRow = document.createElement("div");
	titleRow.className = "image-lightbox-title-row";
	const titleEl = document.createElement("strong");
	titleRow.append(titleEl);

	const countEl = document.createElement("span");
	countEl.className = "image-lightbox-count";
	countEl.setAttribute("aria-live", "polite");
	if (items.length > 1) {
		titleRow.append(countEl);
	}

	const subtitleEl = document.createElement("code");
	subtitleEl.className = "image-lightbox-subtitle";
	titleWrap.append(titleRow, subtitleEl);

	const controls = document.createElement("div");
	controls.className = "image-lightbox-controls";

	const copyLabel = t("Copy", "复制");
	const copyBtn = button(copyLabel, "markdown-copy image-lightbox-copy");
	copyBtn.setAttribute("aria-label", t("Copy image", "复制图片"));
	copyBtn.title = t("Copy image", "复制图片");

	const saveLabel = t("Save", "保存");
	const saveBtn = button(saveLabel, "markdown-copy image-lightbox-save");
	saveBtn.setAttribute("aria-label", t("Save image", "保存图片"));
	saveBtn.title = t("Save image", "保存图片");

	const zoomLevel = document.createElement("span");
	zoomLevel.className = "image-lightbox-zoom";
	zoomLevel.setAttribute("aria-label", t("Zoom level", "缩放比例"));

	const zoomOut = button("−", "markdown-copy image-lightbox-zoom-out");
	zoomOut.setAttribute("aria-label", t("Zoom out", "缩小"));
	zoomOut.title = t("Zoom out", "缩小");

	const zoomIn = button("+", "markdown-copy image-lightbox-zoom-in");
	zoomIn.setAttribute("aria-label", t("Zoom in", "放大"));
	zoomIn.title = t("Zoom in", "放大");

	const zoomReset = button(t("Reset", "重置"), "markdown-copy image-lightbox-zoom-reset");
	zoomReset.setAttribute("aria-label", t("Reset zoom", "重置缩放"));
	zoomReset.title = t("Reset zoom", "重置缩放");

	const close = button(t("Close preview", "关闭预览"), "markdown-copy image-lightbox-close");
	close.addEventListener("click", () => dialog.close());

	controls.append(copyBtn, saveBtn, zoomOut, zoomLevel, zoomIn, zoomReset, close);
	header.append(titleWrap, controls);

	const body = document.createElement("div");
	body.className = "image-lightbox-body";

	const stage = document.createElement("div");
	stage.className = "image-lightbox-stage";
	body.append(stage);

	let prevBtn: HTMLButtonElement | null = null;
	let nextBtn: HTMLButtonElement | null = null;
	if (items.length > 1) {
		prevBtn = button("‹", "image-lightbox-step image-lightbox-prev");
		prevBtn.setAttribute("aria-label", t("Previous image", "上一张"));
		prevBtn.title = t("Previous image", "上一张");
		prevBtn.addEventListener("click", () => show(currentIndex - 1));

		nextBtn = button("›", "image-lightbox-step image-lightbox-next");
		nextBtn.setAttribute("aria-label", t("Next image", "下一张"));
		nextBtn.title = t("Next image", "下一张");
		nextBtn.addEventListener("click", () => show(currentIndex + 1));

		body.append(prevBtn, nextBtn);
	}

	dialog.append(header, body);

	let alive = true;
	let loadToken = 0;
	let loaded = false;
	let copyBusy = false;
	let saveBusy = false;
	let copyOpSeq = 0;
	let saveOpSeq = 0;
	let copyWriteChain: Promise<void> = Promise.resolve();
	let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
	let saveResetTimer: ReturnType<typeof setTimeout> | null = null;
	const retainedBlobs = new Map<number, Blob>();
	const retainedDisplayUrls = new Map<number, string>();
	const rawResolvedUrls = new Map<number, string>();
	const retainedObjectUrls = new Set<string>();
	let scale = 1;
	let panX = 0;
	let panY = 0;
	let activeImg: HTMLImageElement | null = null;
	let activeContent: HTMLElement | null = null;
	let suppressStageClick = false;
	let swipe: { readonly startX: number; readonly startY: number; dx: number; dy: number } | null = null;
	let dragged = false;
	const pointers = new Map<number, { x: number; y: number }>();
	const sources = items.map((item) => createImageLoader(
		item.load ?? (async () => { throw new Error("Image unavailable."); }), item.dataUrl,
	));

	const panBounds = (): { readonly maxX: number; readonly maxY: number } => {
		if (!activeImg || !loaded || scale <= 1) return { maxX: 0, maxY: 0 };
		const baseW = activeImg.clientWidth;
		const baseH = activeImg.clientHeight;
		if (!baseW || !baseH) return { maxX: 0, maxY: 0 };
		const scaledW = baseW * scale;
		const scaledH = baseH * scale;
		const maxX = Math.max(0, (scaledW - stage.clientWidth) / 2 + 24);
		const maxY = Math.max(0, (scaledH - stage.clientHeight) / 2 + 24);
		return { maxX, maxY };
	};

	const swipeOffset = (): number => {
		if (!swipe) return 0;
		const direction = swipe.dx < 0 ? 1 : -1;
		const hasNeighbor = items[currentIndex + direction] !== undefined;
		return hasNeighbor ? swipe.dx : swipe.dx / 3;
	};

	const clearActionFeedback = (): void => {
		if (copyResetTimer !== null) {
			clearTimeout(copyResetTimer);
			copyResetTimer = null;
		}
		if (saveResetTimer !== null) {
			clearTimeout(saveResetTimer);
			saveResetTimer = null;
		}
		copyBtn.textContent = copyLabel;
		delete copyBtn.dataset.state;
		saveBtn.textContent = saveLabel;
		delete saveBtn.dataset.state;
	};

	const flashButton = (
		btn: HTMLButtonElement,
		baseLabel: string,
		tempLabel: string,
		state: "done" | "error",
		slot: "copy" | "save",
	): void => {
		if (slot === "copy" && copyResetTimer !== null) clearTimeout(copyResetTimer);
		if (slot === "save" && saveResetTimer !== null) clearTimeout(saveResetTimer);
		btn.textContent = tempLabel;
		btn.dataset.state = state;
		const timer = setTimeout(() => {
			if (!alive) return;
			btn.textContent = baseLabel;
			delete btn.dataset.state;
			if (slot === "copy") copyResetTimer = null;
			else saveResetTimer = null;
		}, ACTION_FEEDBACK_MS);
		if (slot === "copy") copyResetTimer = timer;
		else saveResetTimer = timer;
	};

	const paint = (): void => {
		if (!alive) return;
		const ready = loaded && activeImg !== null;
		copyBtn.disabled = !ready || copyBusy;
		saveBtn.disabled = !ready || saveBusy;
		zoomOut.disabled = !loaded || scale <= MIN_ZOOM;
		zoomIn.disabled = !loaded || scale >= MAX_ZOOM;
		zoomReset.disabled = !loaded;
		zoomLevel.textContent = loaded ? `${Math.round(scale * 100)}%` : "—";

		const pannable = loaded && scale > 1;
		stage.classList.toggle("pannable", pannable);

		if (loaded && activeImg) {
			const { maxX, maxY } = panBounds();
			panX = clamp(panX, -maxX, maxX);
			panY = clamp(panY, -maxY, maxY);
			const pull = swipeOffset();
			if (scale === 1 && panX === 0 && panY === 0 && pull === 0) {
				activeImg.style.transform = "";
			} else {
				activeImg.style.transform = `translate(${panX + pull}px, ${panY}px) scale(${scale})`;
			}
		} else if (activeContent) {
			const pull = swipeOffset();
			activeContent.style.transform = pull === 0 ? "" : `translateX(${pull}px)`;
		}
	};

	const applyZoom = (next: number): void => {
		if (!loaded) return;
		scale = clamp(Number(next.toFixed(2)), MIN_ZOOM, MAX_ZOOM);
		if (scale <= 1) {
			panX = 0;
			panY = 0;
		}
		paint();
	};

	copyBtn.addEventListener("click", () => {
		const img = activeImg;
		const slideIndex = currentIndex;
		if (!loaded || !img || copyBusy) return;
		const token = loadToken;
		const op = ++copyOpSeq;
		const isCurrentCopy = () => alive && dialog.open && token === loadToken && op === copyOpSeq;
		copyBusy = true;
		paint();
		void (async () => {
			try {
				const retained = retainedBlobs.get(slideIndex);
				const useNativeOriginal = !options.copyImage && Boolean(nativeCopyBridge());
				const payload = useNativeOriginal
					? (retained ?? (await imageSourceToBlob(img.currentSrc || img.src)))
					: await imageElementToPngBlob(img, retained);
				if (!isCurrentCopy()) return;
				const writeTask = copyWriteChain.then(async () => {
					if (!isCurrentCopy()) return;
					await (options.copyImage ?? defaultCopyImageBlob)(payload);
				});
				copyWriteChain = writeTask.catch(() => {});
				await writeTask;
				if (isCurrentCopy()) {
					flashButton(copyBtn, copyLabel, t("Copied", "已复制"), "done", "copy");
				}
			} catch {
				if (isCurrentCopy()) {
					flashButton(copyBtn, copyLabel, t("Copy failed", "复制失败"), "error", "copy");
				}
			} finally {
				if (token === loadToken && op === copyOpSeq) {
					copyBusy = false;
					paint();
				}
			}
		})();
	});

	saveBtn.addEventListener("click", () => {
		const img = activeImg;
		const slideIndex = currentIndex;
		const item = items[slideIndex];
		if (!loaded || !img || !item || saveBusy) return;
		const token = loadToken;
		const op = ++saveOpSeq;
		saveBusy = true;
		paint();
		void (async () => {
			try {
				const blob = retainedBlobs.get(slideIndex) ?? (await imageSourceToBlob(img.currentSrc || img.src));
				const filename = buildImageDownloadFilename(item.label, item.displayPath, blob.type || "image/png");
				await (options.saveImage ?? defaultSaveImageBlob)(blob, filename);
				if (alive && dialog.open && token === loadToken && op === saveOpSeq) {
					flashButton(saveBtn, saveLabel, t("Saved", "已保存"), "done", "save");
				}
			} catch {
				if (alive && dialog.open && token === loadToken && op === saveOpSeq) {
					flashButton(saveBtn, saveLabel, t("Save failed", "保存失败"), "error", "save");
				}
			} finally {
				if (token === loadToken && op === saveOpSeq) {
					saveBusy = false;
					paint();
				}
			}
		})();
	});

	zoomOut.addEventListener("click", () => applyZoom(scale - ZOOM_STEP));
	zoomIn.addEventListener("click", () => applyZoom(scale + ZOOM_STEP));
	zoomReset.addEventListener("click", () => applyZoom(1));

	const gestureMetrics = (): { readonly x: number; readonly y: number; readonly distance: number } => {
		const pts = Array.from(pointers.values());
		const a = pts[0]!;
		const b = pts[1] ?? a;
		return {
			x: (a.x + b.x) / 2,
			y: (a.y + b.y) / 2,
			distance: Math.hypot(a.x - b.x, a.y - b.y),
		};
	};

	stage.addEventListener("wheel", (event) => {
		if (!loaded) return;
		event.preventDefault();
		const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1;
		const delta = clamp(event.deltaY * unit, -300, 300);
		applyZoom(scale * Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.002)));
	}, { passive: false });

	stage.addEventListener("dblclick", (event) => {
		if (!loaded || (event.target !== activeImg && scale <= 1)) return;
		event.preventDefault();
		applyZoom(scale > 1 ? 1 : 2);
	});

	stage.addEventListener("pointerdown", (event) => {
		if (event.target instanceof Element && event.target.closest("button")) return;
		const isTouch = event.pointerType === "touch";
		if (!isTouch && event.button !== 0) return;
		const canSwipe = items.length > 1 && scale <= 1;
		const canPan = loaded && scale > 1;
		if (!canSwipe && !canPan && !(isTouch && loaded)) return;

		pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		dragged = false;
		const swiping = pointers.size === 1 && canSwipe;
		if (swipe && !swiping) {
			swipe = null;
			paint();
		}
		if (swiping) {
			swipe = { startX: event.clientX, startY: event.clientY, dx: 0, dy: 0 };
		}
		try {
			stage.setPointerCapture(event.pointerId);
		} catch {
			// Synthetic events without an active pointer may not support pointer capture.
		}
		stage.classList.add("dragging");
	});

	stage.addEventListener("pointermove", (event) => {
		if (!pointers.has(event.pointerId)) return;
		const before = gestureMetrics();
		pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		const after = gestureMetrics();
		const dx = after.x - before.x;
		const dy = after.y - before.y;

		if (pointers.size > 1 && before.distance > 0 && loaded) {
			swipe = null;
			dragged = true;
			applyZoom(scale * (after.distance / before.distance));
			return;
		}
		if (swipe) {
			swipe.dx = event.clientX - swipe.startX;
			swipe.dy = event.clientY - swipe.startY;
			if (Math.hypot(swipe.dx, swipe.dy) > DRAG_CLICK_SUPPRESS_PX) dragged = true;
			paint();
			return;
		}
		if (loaded && scale > 1) {
			if (Math.hypot(dx, dy) > 1) dragged = true;
			panX += dx;
			panY += dy;
			paint();
		}
	});

	const releasePointer = (event: PointerEvent): void => {
		if (!pointers.delete(event.pointerId)) return;
		if (pointers.size === 0) {
			stage.classList.remove("dragging");
		}
		if (dragged) {
			suppressStageClick = true;
			setTimeout(() => {
				suppressStageClick = false;
			}, 0);
		}
		const finishedSwipe = swipe;
		swipe = null;
		if (!finishedSwipe) {
			paint();
			return;
		}
		const shouldStep =
			event.type === "pointerup" &&
			Math.abs(finishedSwipe.dx) >= SWIPE_THRESHOLD_PX &&
			Math.abs(finishedSwipe.dx) > Math.abs(finishedSwipe.dy);
		if (shouldStep) {
			const step = finishedSwipe.dx < 0 ? 1 : -1;
			if (items[currentIndex + step] !== undefined) {
				show(currentIndex + step);
				return;
			}
		}
		paint();
	};
	for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
		stage.addEventListener(eventName, releasePointer);
	}

	const renderError = (): void => {
		loaded = false;
		activeImg = null;
		const errorEl = document.createElement("p");
		errorEl.className = "image-lightbox-error";
		errorEl.setAttribute("role", "status");
		errorEl.textContent = t("Could not load this image.", "无法加载此图片。");
		const retry = button(t("Retry", "重试"), "markdown-copy image-lightbox-retry");
		retry.addEventListener("click", () => show(currentIndex));
		errorEl.append(" ", retry);
		activeContent = errorEl;
		stage.replaceChildren(errorEl);
		paint();
	};

	const show = (nextIndex: number): void => {
		if (nextIndex < 0 || nextIndex >= items.length) return;
		currentIndex = nextIndex;
		const token = ++loadToken;
		const item = items[currentIndex]!;
		const focusedBefore = document.activeElement;

		titleEl.textContent = item.label;
		titleEl.title = item.label;
		if (item.displayPath) {
			subtitleEl.textContent = item.displayPath;
			subtitleEl.title = item.displayPath;
			subtitleEl.hidden = false;
		} else {
			subtitleEl.textContent = "";
			subtitleEl.hidden = true;
		}
		if (items.length > 1) {
			countEl.textContent = `${currentIndex + 1} / ${items.length}`;
		}
		if (prevBtn && nextBtn) {
			prevBtn.disabled = currentIndex === 0;
			nextBtn.disabled = currentIndex === items.length - 1;
			// Disabled buttons stop receiving keyboard events; hand focus to the remaining step button.
			if (focusedBefore === prevBtn && prevBtn.disabled) nextBtn.focus({ preventScroll: true });
			else if (focusedBefore === nextBtn && nextBtn.disabled) prevBtn.focus({ preventScroll: true });
		}

		loaded = false;
		copyOpSeq += 1;
		saveOpSeq += 1;
		copyBusy = false;
		saveBusy = false;
		clearActionFeedback();
		scale = 1;
		panX = 0;
		panY = 0;
		swipe = null;
		dragged = false;
		pointers.clear();
		activeImg = null;
		activeContent = null;
		stage.classList.remove("pannable", "dragging");

		const statusEl = document.createElement("p");
		statusEl.className = "image-lightbox-status";
		statusEl.setAttribute("role", "status");
		statusEl.textContent = t("Loading image…", "正在加载图片…");
		activeContent = statusEl;
		stage.replaceChildren(statusEl);
		paint();

		const img = document.createElement("img");
		img.className = "image-lightbox-img";
		img.alt = item.label;
		img.draggable = false;
		const current = () => alive && dialog.open && token === loadToken;
		const slideIndex = currentIndex;
		const slideLoader: ImageLoader = async (failedUrl) => {
			if (failedUrl) {
				retainedDisplayUrls.delete(slideIndex);
				retainedBlobs.delete(slideIndex);
			}
			const cachedUrl = retainedDisplayUrls.get(slideIndex);
			if (cachedUrl) return cachedUrl;
			const priorRaw = failedUrl ? (rawResolvedUrls.get(slideIndex) ?? failedUrl) : undefined;
			let resolvedUrl = await sources[slideIndex]!(priorRaw);
			rawResolvedUrls.set(slideIndex, resolvedUrl);
			const fetchAndCache = async (url: string): Promise<string> => {
				const blob = await imageSourceToBlob(url);
				if (!alive) return url;
				retainedBlobs.set(slideIndex, blob);
				if (url.startsWith("data:") || typeof URL.createObjectURL !== "function") {
					retainedDisplayUrls.set(slideIndex, url);
					return url;
				}
				const objectUrl = URL.createObjectURL(blob);
				retainedObjectUrls.add(objectUrl);
				retainedDisplayUrls.set(slideIndex, objectUrl);
				return objectUrl;
			};
			try {
				return await fetchAndCache(resolvedUrl);
			} catch {
				if (resolvedUrl.startsWith("/api/artifact-image?")) {
					try {
						resolvedUrl = await sources[slideIndex]!(resolvedUrl);
						rawResolvedUrls.set(slideIndex, resolvedUrl);
						return await fetchAndCache(resolvedUrl);
					} catch {
						return resolvedUrl;
					}
				}
				return resolvedUrl;
			}
		};
		void loadMessageImage(img, slideLoader, current).then(() => {
			if (!current()) return;
			activeImg = img;
			activeContent = img;
			loaded = true;
			stage.replaceChildren(img);
			paint();
		}, () => { if (current()) renderError(); });
	};

	dialog.addEventListener("click", (event) => {
		if (suppressStageClick) {
			suppressStageClick = false;
			return;
		}
		if (event.target === dialog || event.target === stage) {
			dialog.close();
		}
	});

	dialog.addEventListener("keydown", (event) => {
		if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.key === "Escape") {
			event.stopPropagation();
			return;
		}
		const pannable = loaded && scale > 1;
		if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !pannable && items.length > 1) {
			event.preventDefault();
			event.stopPropagation();
			show(currentIndex + (event.key === "ArrowLeft" ? -1 : 1));
			return;
		}
		if ((event.key === "Home" || event.key === "End") && !pannable && items.length > 1) {
			event.preventDefault();
			event.stopPropagation();
			show(event.key === "Home" ? 0 : items.length - 1);
			return;
		}
		if (!loaded) return;
		if (event.key === "+" || event.key === "=") {
			event.preventDefault();
			event.stopPropagation();
			applyZoom(scale + ZOOM_STEP);
		} else if (event.key === "-") {
			event.preventDefault();
			event.stopPropagation();
			applyZoom(scale - ZOOM_STEP);
		} else if (event.key === "0") {
			event.preventDefault();
			event.stopPropagation();
			applyZoom(1);
		} else if (pannable && event.key.startsWith("Arrow")) {
			event.preventDefault();
			event.stopPropagation();
			if (event.key === "ArrowLeft") panX += 40;
			else if (event.key === "ArrowRight") panX -= 40;
			else if (event.key === "ArrowUp") panY += 40;
			else if (event.key === "ArrowDown") panY -= 40;
			paint();
		}
	});

	const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => paint()) : null;
	resizeObserver?.observe(stage);

	dialog.addEventListener("close", () => {
		alive = false;
		loadToken += 1;
		copyOpSeq += 1;
		saveOpSeq += 1;
		clearActionFeedback();
		retainedBlobs.clear();
		retainedDisplayUrls.clear();
		rawResolvedUrls.clear();
		for (const url of retainedObjectUrls) {
			try {
				URL.revokeObjectURL(url);
			} catch {}
		}
		retainedObjectUrls.clear();
		pointers.clear();
		resizeObserver?.disconnect();
		dialog.remove();
		if (options.returnFocusTo?.isConnected) {
			options.returnFocusTo.focus({ preventScroll: true });
		}
	}, { once: true });

	document.body.append(dialog);
	dialog.showModal();
	show(currentIndex);
	close.focus({ preventScroll: true });
}
