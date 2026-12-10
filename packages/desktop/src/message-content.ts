import { Marked, type MarkedToken, type Token } from "marked";
import { button } from "./dom.js";
import { openImageLightbox, type LightboxImageItem, type OpenImageLightboxOptions } from "./image-lightbox.js";
import {
	extractMathFromMarkdown,
	renderMathElement,
	serializeMathSelectionForCopy,
	type ExtractedMath,
} from "./math-markdown.js";
import { markdownArtifactPath, parseArtifactLinkLocation } from "./project-file-path.js";
import type { ArtifactImage, DesktopBridge, Entry, Reply } from "./protocol.js";

export { openImageLightbox, type LightboxImageItem, type OpenImageLightboxOptions };

export interface MessageActions {
	readonly copy: DesktopBridge["copyCode"];
	readonly preview: DesktopBridge["projectPreview"];
	readonly loadImage?: (sessionId: string, path: string) => Promise<Reply<ArtifactImage>>;
	readonly openDocument?: (sessionId: string, path: string, label: string, line?: number | null) => void;
	readonly isCurrentSession?: (sessionId: string) => boolean;
	readonly session: string | undefined;
}

interface MathRenderContext {
	readonly expressions: readonly ExtractedMath[];
	readonly placeholderRe: RegExp;
}

interface InlineImageHandle {
	readonly label: string;
	readonly path: string;
	getLoaded: () => { readonly dataUrl: string; readonly displayPath: string } | null;
	loadDataUrl: () => Promise<string>;
}

const markdown = new Marked({ gfm: true });
const rendered = new WeakMap<HTMLElement, string>();
const waitingForSelection = new WeakMap<HTMLElement, () => void>();
const copyBoundElements = new WeakSet<HTMLElement>();
const inlineImageHandles = new WeakMap<HTMLElement, InlineImageHandle>();

const builtins = new Set<string>([
	"blockquote", "br", "checkbox", "code", "codespan", "def", "del", "em", "escape",
	"heading", "hr", "html", "image", "link", "list", "list_item", "paragraph", "space", "strong", "table", "text",
] satisfies MarkedToken["type"][]);

function isBuiltin(token: Token): token is MarkedToken {
	return builtins.has(token.type);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function bindMathCopyHandler(element: HTMLElement): void {
	if (copyBoundElements.has(element)) return;
	copyBoundElements.add(element);
	element.addEventListener("copy", (event) => {
		const selection = element.ownerDocument.getSelection();
		const serialized = serializeMathSelectionForCopy(selection, element);
		if (serialized === null || !event.clipboardData) return;
		event.clipboardData.setData("text/plain", serialized);
		event.preventDefault();
	});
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
		const extracted = extractMathFromMarkdown(source);
		const mathCtx: MathRenderContext | undefined =
			extracted.expressions.length > 0
				? {
						expressions: extracted.expressions,
						placeholderRe: new RegExp(
							`${escapeRegExp(extracted.sentinelPrefix)}(\\d+)${escapeRegExp(extracted.sentinelSuffix)}`,
							"g",
						),
					}
				: undefined;
		appendTokens(fragment, markdown.lexer(extracted.text), actions, mathCtx);
		element.classList.add("markdown");
		bindMathCopyHandler(element);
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

function appendTextWithMath(
	parent: ParentNode,
	text: string,
	mathCtx: MathRenderContext | undefined,
): void {
	if (!text) return;
	if (!mathCtx) {
		parent.append(document.createTextNode(text));
		return;
	}
	mathCtx.placeholderRe.lastIndex = 0;
	let cursor = 0;
	let match: RegExpExecArray | null;
	while ((match = mathCtx.placeholderRe.exec(text)) !== null) {
		if (match.index > cursor) {
			parent.append(document.createTextNode(text.slice(cursor, match.index)));
		}
		const expr = mathCtx.expressions[Number(match[1])];
		if (expr) {
			parent.append(renderMathElement(expr));
		} else {
			parent.append(document.createTextNode(match[0]));
		}
		cursor = match.index + match[0].length;
	}
	if (cursor < text.length) {
		parent.append(document.createTextNode(text.slice(cursor)));
	}
}

function renderParagraph(
	tokens: readonly Token[],
	actions: MessageActions | undefined,
	mathCtx: MathRenderContext | undefined,
): Node {
	if (!mathCtx) return contentElement("p", tokens, actions, undefined);
	const temp = document.createDocumentFragment();
	appendTokens(temp, tokens, actions, mathCtx);

	// Split paragraph cleanly around any block-level display math (<div class="math display">)
	// so block math is never nested inside <p> while preserving surrounding inline content.
	const nodes = Array.from(temp.childNodes);
	const hasBlockMath = nodes.some(
		(node) => node instanceof HTMLElement && node.tagName === "DIV" && node.classList.contains("math"),
	);
	if (!hasBlockMath) {
		const p = document.createElement("p");
		p.append(temp);
		return p;
	}

	const out = document.createDocumentFragment();
	let inlineBuf: Node[] = [];
	const flushParagraph = () => {
		const meaningful = inlineBuf.some((n) => n.nodeType !== Node.TEXT_NODE || (n.textContent ?? "").trim().length > 0);
		if (meaningful) {
			// Trim stray single leading/trailing newlines left at the boundary around block math.
			const first = inlineBuf[0];
			if (first?.nodeType === Node.TEXT_NODE && first.textContent) {
				first.textContent = first.textContent.replace(/^\n+/, "");
			}
			const last = inlineBuf.at(-1);
			if (last?.nodeType === Node.TEXT_NODE && last.textContent) {
				last.textContent = last.textContent.replace(/\n+$/, "");
			}
			const p = document.createElement("p");
			p.append(...inlineBuf);
			out.append(p);
		}
		inlineBuf = [];
	};
	for (const node of nodes) {
		if (node instanceof HTMLElement && node.tagName === "DIV" && node.classList.contains("math")) {
			flushParagraph();
			out.append(node);
		} else {
			inlineBuf.push(node);
		}
	}
	flushParagraph();
	return out;
}

function appendTokens(
	parent: ParentNode,
	tokens: readonly Token[],
	actions: MessageActions | undefined,
	mathCtx: MathRenderContext | undefined,
): void {
	for (const token of tokens) {
		const child = renderToken(token, actions, mathCtx);
		if (child === null) continue;
		if (typeof child === "string") {
			appendTextWithMath(parent, child, mathCtx);
		} else {
			parent.append(child);
		}
	}
}

function renderToken(
	token: Token,
	actions: MessageActions | undefined,
	mathCtx: MathRenderContext | undefined,
): Node | string | null {
	if (!isBuiltin(token)) return token.raw;
	switch (token.type) {
		case "space":
		case "def":
			return null;
		case "br":
		case "hr":
			return document.createElement(token.type);
		case "heading":
			return contentElement("h" + token.depth, token.tokens, actions, mathCtx);
		case "paragraph":
			return renderParagraph(token.tokens, actions, mathCtx);
		case "text":
			if (token.tokens) {
				const fragment = document.createDocumentFragment();
				appendTokens(fragment, token.tokens, actions, mathCtx);
				return fragment;
			}
			return token.text;
		case "blockquote":
		case "strong":
		case "em":
		case "del":
			return contentElement(token.type, token.tokens, actions, mathCtx);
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
			list.append(...token.items.map((item) => contentElement("li", item.tokens, actions, mathCtx)));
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
				tr.append(...cells.map(({ tokens }) => contentElement(cell, tokens, actions, mathCtx)));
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
			return contentElement("li", token.tokens, actions, mathCtx);
	}
}

function contentElement(
	tag: string,
	tokens: readonly Token[],
	actions: MessageActions | undefined,
	mathCtx: MathRenderContext | undefined,
): HTMLElement {
	const element = document.createElement(tag);
	appendTokens(element, tokens, actions, mathCtx);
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

function collectReplyLightboxGroup(
	figure: HTMLElement,
	fallbackItem: LightboxImageItem,
): { readonly images: readonly LightboxImageItem[]; readonly initialIndex: number } {
	const scope = figure.closest<HTMLElement>("article.message.assistant, .preview-markdown, .markdown");
	if (!scope) {
		return { images: [fallbackItem], initialIndex: 0 };
	}
	const figures = Array.from(scope.querySelectorAll<HTMLElement>("figure.markdown-image-figure"));
	const items: LightboxImageItem[] = [];
	let initialIndex = -1;
	for (const candidate of figures) {
		const handle = inlineImageHandles.get(candidate);
		if (!handle) continue;
		const loaded = handle.getLoaded();
		if (candidate === figure) {
			initialIndex = items.length;
		}
		items.push({
			...(loaded ? { dataUrl: loaded.dataUrl } : { load: handle.loadDataUrl }),
			label: handle.label,
			displayPath: loaded?.displayPath ?? handle.path,
		});
	}
	if (initialIndex < 0 || items.length === 0) {
		return { images: [fallbackItem], initialIndex: 0 };
	}
	return { images: items, initialIndex };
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
	let loadPromise: Promise<{ readonly dataUrl: string; readonly displayPath: string }> | null = null;

	const load = (): Promise<{ readonly dataUrl: string; readonly displayPath: string }> => {
		if (loadPromise) return loadPromise;
		loadPromise = (async () => {
			if (actions.loadImage) {
				const reply = await actions.loadImage(session, path);
				if (!reply.ok) throw new Error(reply.error);
				return { dataUrl: reply.data.dataUrl, displayPath: reply.data.displayPath };
			}
			const reply = await actions.preview(session, path);
			if (!reply.ok) throw new Error(reply.error);
			if (reply.data.kind !== "image") throw new Error("That file is not a supported raster image.");
			return { dataUrl: reply.data.dataUrl, displayPath: path };
		})();
		return loadPromise;
	};

	const handle: InlineImageHandle = {
		label,
		path,
		getLoaded: () => loaded,
		loadDataUrl: async () => (await load()).dataUrl,
	};
	inlineImageHandles.set(figure, handle);

	trigger.addEventListener("click", () => {
		if (!loaded) return;
		const group = collectReplyLightboxGroup(figure, {
			dataUrl: loaded.dataUrl,
			label,
			displayPath: loaded.displayPath,
		});
		openImageLightbox({
			images: group.images,
			initialIndex: group.initialIndex,
			returnFocusTo: trigger,
		});
	});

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
