import { Marked, type MarkedToken, type Token } from "marked";
import { button } from "./dom.js";
import { markdownArtifactPath, parseArtifactLinkLocation } from "./project-file-path.js";
import type { ArtifactImage, DesktopBridge, Entry, Reply } from "./protocol.js";

export interface MessageActions {
	readonly copy: DesktopBridge["copyCode"];
	readonly preview: DesktopBridge["projectPreview"];
	readonly loadImage?: (sessionId: string, path: string) => Promise<Reply<ArtifactImage>>;
	readonly openDocument?: (sessionId: string, path: string, label: string, line?: number | null) => void;
	readonly isCurrentSession?: (sessionId: string) => boolean;
	readonly session: string | undefined;
}

const markdown = new Marked({ gfm: true });
const rendered = new WeakMap<HTMLElement, string>();
const waitingForSelection = new WeakMap<HTMLElement, () => void>();
const builtins = new Set<string>([
	"blockquote", "br", "checkbox", "code", "codespan", "def", "del", "em", "escape",
	"heading", "hr", "html", "image", "link", "list", "list_item", "paragraph", "space", "strong", "table", "text",
] satisfies MarkedToken["type"][]);

function isBuiltin(token: Token): token is MarkedToken {
	return builtins.has(token.type);
}

export function hasTextSelection(element: HTMLElement): boolean {
	const selection = element.ownerDocument.getSelection();
	return !!selection && !selection.isCollapsed &&
		Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i))
			.some((range) => range.intersectsNode(element));
}

export function renderSafeMarkdown(element: HTMLElement, source: string, actions?: MessageActions): void {
	const fragment = document.createDocumentFragment();
	try {
		appendTokens(fragment, markdown.lexer(source), actions);
		element.classList.add("markdown");
	} catch {
		fragment.replaceChildren(document.createTextNode(source));
		element.classList.remove("markdown");
	}
	element.replaceChildren(fragment);
	rendered.set(element, source);
}

export function messageSource(element: HTMLElement): string {
	return rendered.get(element) ?? element.textContent ?? "";
}

export function assistantContent(
	element: HTMLElement, source: string, actions: MessageActions, streaming = false,
): void {
	waitingForSelection.get(element)?.();
	if (streaming) {
		if (rendered.has(element) || !(element.firstChild instanceof Text) || element.firstChild.data !== source) {
			element.replaceChildren(document.createTextNode(source));
		}
		element.classList.remove("markdown");
		rendered.delete(element);
		return;
	}
	if (rendered.get(element) === source) return;
	if (element.isConnected && hasTextSelection(element)) {
		const owner = element.ownerDocument;
		const stop = () => {
			owner.removeEventListener("selectionchange", afterSelection);
			waitingForSelection.delete(element);
		};
		const afterSelection = () => {
			if (element.isConnected && hasTextSelection(element)) return;
			stop();
			if (element.isConnected) assistantContent(element, source, actions);
		};
		waitingForSelection.set(element, stop);
		owner.addEventListener("selectionchange", afterSelection);
		return;
	}
	renderSafeMarkdown(element, source, actions);
}

export function renderMessageTimeline(options: {
	readonly timeline: HTMLElement;
	readonly entries: readonly Entry[];
	readonly activeIndex: number | null;
	readonly changedSession: boolean;
	readonly actions: MessageActions;
	readonly renderEntry: (entry: Entry, streaming: boolean) => HTMLElement;
}): HTMLElement[] {
	const { timeline, entries, activeIndex, changedSession, actions, renderEntry } = options;
	if (changedSession) {
		const fragment = timeline.ownerDocument.createDocumentFragment();
		const rows = entries.map((entry, index) => {
			const row = renderEntry(entry, activeIndex === index);
			fragment.append(row);
			return row;
		});
		timeline.replaceChildren(fragment);
		return rows;
	}
	const rows = entries.map((entry, index) => {
		const previous = timeline.children[index];
		const streaming = activeIndex === index;
		if (entry.kind === "assistant" && previous instanceof HTMLElement && previous.matches("article.assistant")) {
			const content = previous.querySelector<HTMLElement>(".message-text");
			if (content) {
				assistantContent(content, entry.text, actions, streaming);
				return previous;
			}
		}
		const row = renderEntry(entry, streaming);
		if (previous) previous.replaceWith(row);
		else timeline.append(row);
		return row;
	});
	while (timeline.children.length > rows.length) timeline.lastElementChild?.remove();
	return rows;
}

function appendTokens(parent: ParentNode, tokens: readonly Token[], actions: MessageActions | undefined): void {
	for (const token of tokens) {
		const child = renderToken(token, actions);
		if (child !== null) parent.append(child);
	}
}

function renderToken(token: Token, actions: MessageActions | undefined): Node | string | null {
	if (!isBuiltin(token)) return token.raw;
	switch (token.type) {
		case "space":
		case "def":
			return null;
		case "br":
		case "hr":
			return document.createElement(token.type);
		case "heading":
			return contentElement("h" + token.depth, token.tokens, actions);
		case "paragraph":
			return contentElement("p", token.tokens, actions);
		case "text":
			return token.tokens ? contentElement("span", token.tokens, actions) : token.text;
		case "blockquote":
		case "strong":
		case "em":
		case "del":
			return contentElement(token.type, token.tokens, actions);
		case "escape":
			return token.text;
		case "html":
			return token.raw;
		case "codespan": {
			const code = document.createElement("code");
			code.textContent = token.text;
			return code;
		}
		case "code":
			return codeBlock(token.text, token.lang, actions);
		case "list": {
			const list = token.ordered ? document.createElement("ol") : document.createElement("ul");
			if (list instanceof HTMLOListElement && typeof token.start === "number") list.start = token.start;
			list.append(...token.items.map((item) => contentElement("li", item.tokens, actions)));
			return list;
		}
		case "checkbox": {
			const box = document.createElement("input");
			box.type = "checkbox";
			box.disabled = true;
			box.checked = token.checked;
			box.setAttribute("aria-label", token.checked ? "Done" : "To do");
			return box;
		}
		case "table": {
			const row = (cells: typeof token.header, cell: "th" | "td") => {
				const tr = document.createElement("tr");
				tr.append(...cells.map(({ tokens }) => contentElement(cell, tokens, actions)));
				return tr;
			};
			const scroll = document.createElement("div");
			scroll.className = "markdown-table";
			const table = document.createElement("table");
			table.createTHead().append(row(token.header, "th"));
			table.createTBody().append(...token.rows.map((cells) => row(cells, "td")));
			scroll.append(table);
			return scroll;
		}
		case "link": {
			const loc = parseArtifactLinkLocation(token.href);
			if (!loc || !actions?.session) return token.text || token.href;
			const { path, line } = loc;
			const label = token.text || (line ? `${path}:${line}` : path);
			const control = button(label, "markdown-file");
			control.dataset.artifactPath = path;
			if (line !== null) control.dataset.artifactLine = String(line);
			control.title = line !== null ? `Preview ${path}:${line}` : `Preview ${path}`;
			const session = actions.session;
			control.addEventListener("click", () => {
				if (actions.openDocument) {
					actions.openDocument(session, path, label, line);
				} else {
					openFallbackPreview(actions, session, path, label);
				}
			});
			return control;
		}
		case "image": {
			const path = markdownArtifactPath(token.href);
			if (!path || !actions?.session) return token.text || token.href;
			const label = token.text || path;
			return inlineImage(actions, actions.session, path, label);
		}
		case "list_item":
			return contentElement("li", token.tokens, actions);
	}
}

function contentElement(tag: string, tokens: readonly Token[], actions: MessageActions | undefined): HTMLElement {
	const element = document.createElement(tag);
	appendTokens(element, tokens, actions);
	return element;
}

function codeBlock(source: string, language: string | undefined, actions: MessageActions | undefined): HTMLElement {
	const lang = language?.trim().split(/\s+/, 1)[0] || "";
	const pre = document.createElement("pre");
	if (lang) pre.dataset.language = lang;
	const code = document.createElement("code");
	code.textContent = source;
	pre.append(code);
	if (!actions) return pre;
	const block = document.createElement("figure");
	block.className = "markdown-code";
	const toolbar = document.createElement("figcaption");
	const title = document.createElement("span");
	title.textContent = lang || "Code";
	const controls = document.createElement("div");
	controls.className = "markdown-code-actions";
	const wrap = button("Wrap", "markdown-wrap");
	wrap.setAttribute("aria-pressed", "false");
	wrap.title = "Toggle line wrapping";
	wrap.addEventListener("click", () => {
		const wrapped = block.classList.toggle("wrapped");
		wrap.setAttribute("aria-pressed", String(wrapped));
		wrap.textContent = wrapped ? "Unwrap" : "Wrap";
	});
	const copy = button("Copy code", "markdown-copy");
	let copyTimer: ReturnType<typeof setTimeout> | null = null;
	copy.addEventListener("click", async () => {
		try {
			const result = await actions.copy(source);
			if (!copy.isConnected) return;
			if (!result.ok) throw new Error(result.error);
			copy.textContent = "Copied";
			if (copyTimer) clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				if (copy.isConnected) copy.textContent = "Copy code";
			}, 1800);
		} catch (error) {
			if (!copy.isConnected) return;
			copy.textContent = "Copy failed";
			copy.title = error instanceof Error ? error.message : "The clipboard is unavailable.";
		}
	});
	controls.append(wrap, copy);
	toolbar.append(title, controls);
	block.append(toolbar, pre);
	return block;
}

function inlineImage(actions: MessageActions, session: string, path: string, label: string): HTMLElement {
	const figure = document.createElement("figure");
	figure.className = "markdown-image-figure";
	figure.dataset.artifactPath = path;

	const trigger = document.createElement("button");
	trigger.type = "button";
	trigger.className = "markdown-image-trigger";
	trigger.dataset.artifactPath = path;
	trigger.setAttribute("aria-label", `Open image: ${label}`);
	trigger.title = `Open image: ${path}`;

	const placeholder = document.createElement("span");
	placeholder.className = "markdown-image-status";
	placeholder.textContent = `Loading image: ${label}…`;
	trigger.append(placeholder);
	figure.append(trigger);

	let loaded: { readonly dataUrl: string; readonly displayPath: string } | null = null;
	trigger.addEventListener("click", () => {
		if (!loaded) return;
		openImageLightbox({
			dataUrl: loaded.dataUrl,
			label,
			displayPath: loaded.displayPath,
			returnFocusTo: trigger,
		});
	});

	const load = async (): Promise<{ readonly dataUrl: string; readonly displayPath: string }> => {
		if (actions.loadImage) {
			const reply = await actions.loadImage(session, path);
			if (!reply.ok) throw new Error(reply.error);
			return { dataUrl: reply.data.dataUrl, displayPath: reply.data.displayPath };
		}
		const reply = await actions.preview(session, path);
		if (!reply.ok) throw new Error(reply.error);
		if (reply.data.kind !== "image") throw new Error("That file is not a supported raster image.");
		return { dataUrl: reply.data.dataUrl, displayPath: path };
	};

	void load().then((result) => {
		if (!figure.isConnected) return;
		if (actions.isCurrentSession && !actions.isCurrentSession(session)) return;
		loaded = result;
		const img = document.createElement("img");
		img.className = "markdown-inline-image";
		img.alt = label;
		img.src = result.dataUrl;
		img.decoding = "async";
		let retriedTicket = false;
		img.addEventListener("error", () => {
			if (retriedTicket || !figure.isConnected || !img.getAttribute("src")?.startsWith("/api/artifact-image?")) return;
			retriedTicket = true;
			void load().then((refreshed) => {
				if (!figure.isConnected) return;
				if (actions.isCurrentSession && !actions.isCurrentSession(session)) return;
				loaded = refreshed;
				img.src = refreshed.dataUrl;
			}).catch(() => {
				/* keep error state if refresh fails */
			});
		});
		trigger.replaceChildren(img);
	}).catch((error: unknown) => {
		if (!figure.isConnected) return;
		if (actions.isCurrentSession && !actions.isCurrentSession(session)) return;
		const reason = error instanceof Error ? error.message : "Image unavailable.";
		const fallback = document.createElement("span");
		fallback.className = "markdown-image-error";
		fallback.textContent = `Image unavailable: ${label}`;
		fallback.title = reason;
		figure.replaceChildren(fallback);
	});

	return figure;
}

export function openImageLightbox(options: {
	readonly dataUrl: string;
	readonly label: string;
	readonly displayPath: string;
	readonly returnFocusTo: HTMLElement | null;
}): void {
	const existing = document.getElementById("image-lightbox");
	if (existing instanceof HTMLDialogElement) existing.close();

	const dialog = document.createElement("dialog");
	dialog.id = "image-lightbox";
	dialog.className = "image-lightbox";
	dialog.setAttribute("aria-label", "Image preview");

	let scale = 1;
	const img = document.createElement("img");
	img.className = "image-lightbox-img";
	img.alt = options.label;
	img.src = options.dataUrl;

	const zoomLevel = document.createElement("span");
	zoomLevel.className = "image-lightbox-zoom";
	const applyZoom = (next: number) => {
		scale = Math.min(4, Math.max(0.5, Number(next.toFixed(2))));
		img.style.transform = scale === 1 ? "" : `scale(${scale})`;
		zoomLevel.textContent = `${Math.round(scale * 100)}%`;
	};

	const header = document.createElement("header");
	header.className = "image-lightbox-header";
	const titleWrap = document.createElement("div");
	titleWrap.className = "image-lightbox-title";
	const title = document.createElement("strong");
	title.textContent = options.label;
	const subtitle = document.createElement("code");
	subtitle.textContent = options.displayPath;
	titleWrap.append(title, subtitle);

	const controls = document.createElement("div");
	controls.className = "image-lightbox-controls";
	const zoomOut = button("−", "markdown-copy");
	zoomOut.setAttribute("aria-label", "Zoom out");
	zoomOut.addEventListener("click", () => applyZoom(scale - 0.25));
	const zoomReset = button("Reset", "markdown-copy");
	zoomReset.setAttribute("aria-label", "Reset zoom");
	zoomReset.addEventListener("click", () => applyZoom(1));
	const zoomIn = button("+", "markdown-copy");
	zoomIn.setAttribute("aria-label", "Zoom in");
	zoomIn.addEventListener("click", () => applyZoom(scale + 0.25));
	const close = button("Close preview", "markdown-copy");
	close.addEventListener("click", () => dialog.close());
	controls.append(zoomOut, zoomLevel, zoomIn, zoomReset, close);
	header.append(titleWrap, controls);

	const stage = document.createElement("div");
	stage.className = "image-lightbox-stage";
	stage.append(img);

	dialog.append(header, stage);
	dialog.addEventListener("click", (event) => {
		if (event.target === dialog || event.target === stage) dialog.close();
	});
	dialog.addEventListener("keydown", (event) => {
		if (event.key === "Escape") {
			event.stopPropagation();
		} else if (event.key === "+" || event.key === "=") {
			event.preventDefault();
			applyZoom(scale + 0.25);
		} else if (event.key === "-") {
			event.preventDefault();
			applyZoom(scale - 0.25);
		} else if (event.key === "0") {
			event.preventDefault();
			applyZoom(1);
		}
	});
	dialog.addEventListener("close", () => {
		dialog.remove();
		if (options.returnFocusTo?.isConnected) {
			options.returnFocusTo.focus({ preventScroll: true });
		}
	}, { once: true });

	applyZoom(1);
	document.body.append(dialog);
	dialog.showModal();
	close.focus({ preventScroll: true });
}

function openFallbackPreview(actions: MessageActions, session: string, path: string, label: string): void {
	const dialog = document.createElement("dialog");
	dialog.className = "markdown-preview";
	dialog.setAttribute("aria-label", "File preview");
	dialog.addEventListener("close", () => dialog.remove(), { once: true });
	dialog.addEventListener("keydown", (event) => {
		if (event.key === "Escape") event.stopPropagation();
	});
	const header = document.createElement("header");
	const title = document.createElement("strong");
	title.textContent = path;
	const close = button("Close preview", "markdown-copy");
	close.addEventListener("click", () => dialog.close());
	header.append(title, close);
	const content = document.createElement("section");
	content.setAttribute("aria-live", "polite");
	content.textContent = "Loading preview…";
	dialog.append(header, content);
	document.body.append(dialog);
	dialog.showModal();
	void actions.preview(session, path).then((reply) => {
		if (!reply.ok) throw new Error(reply.error);
		if (reply.data.kind === "image") {
			const image = document.createElement("img");
			image.alt = label;
			image.src = reply.data.dataUrl;
			content.replaceChildren(image);
		} else {
			const text = document.createElement("pre");
			text.textContent = reply.data.text;
			content.replaceChildren(text);
		}
	}).catch((error: unknown) => {
		content.textContent = error instanceof Error ? error.message : "Preview unavailable.";
	});
}
