import { button } from "./dom.js";
import { t } from "./i18n.js";

export interface LightboxImageItem {
	readonly dataUrl?: string;
	readonly load?: () => Promise<string>;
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
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const SWIPE_THRESHOLD_PX = 48;
const DRAG_CLICK_SUPPRESS_PX = 6;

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

	controls.append(zoomOut, zoomLevel, zoomIn, zoomReset, close);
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
	let scale = 1;
	let panX = 0;
	let panY = 0;
	let activeImg: HTMLImageElement | null = null;
	let activeContent: HTMLElement | null = null;
	let suppressStageClick = false;
	let swipe: { readonly startX: number; readonly startY: number; dx: number; dy: number } | null = null;
	let dragged = false;
	const pointers = new Map<number, { x: number; y: number }>();
	const resolvedCache = new Map<number, string>();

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

	const paint = (): void => {
		if (!alive) return;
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
		activeContent = errorEl;
		stage.replaceChildren(errorEl);
		paint();
	};

	const mountImage = (url: string, label: string, token: number): void => {
		const img = document.createElement("img");
		img.className = "image-lightbox-img";
		img.alt = label;
		img.draggable = false;
		activeImg = img;
		activeContent = img;

		const onLoaded = (): void => {
			if (!alive || token !== loadToken) return;
			loaded = true;
			paint();
		};
		const onError = (): void => {
			if (!alive || token !== loadToken) return;
			renderError();
		};
		img.addEventListener("load", onLoaded, { once: true });
		img.addEventListener("error", onError, { once: true });
		stage.replaceChildren(img);
		img.src = url;
		if (img.complete && img.naturalWidth > 0) {
			onLoaded();
		} else {
			paint();
		}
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
		scale = 1;
		panX = 0;
		panY = 0;
		swipe = null;
		dragged = false;
		pointers.clear();
		activeImg = null;
		activeContent = null;
		stage.classList.remove("pannable", "dragging");

		const immediateUrl = item.dataUrl ?? resolvedCache.get(currentIndex);
		if (immediateUrl) {
			mountImage(immediateUrl, item.label, token);
			return;
		}
		if (!item.load) {
			renderError();
			return;
		}

		const statusEl = document.createElement("p");
		statusEl.className = "image-lightbox-status";
		statusEl.setAttribute("role", "status");
		statusEl.textContent = t("Loading image…", "正在加载图片…");
		activeContent = statusEl;
		stage.replaceChildren(statusEl);
		paint();

		void item.load().then(
			(url) => {
				if (!alive || token !== loadToken) return;
				if (!url) {
					renderError();
					return;
				}
				resolvedCache.set(currentIndex, url);
				mountImage(url, item.label, token);
			},
			() => {
				if (!alive || token !== loadToken) return;
				renderError();
			},
		);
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
