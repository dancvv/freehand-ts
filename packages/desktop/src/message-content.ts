import { Marked, type MarkedToken, type Token } from "marked";
import { markdownProjectFile } from "./project-file-path.js";
import type { DesktopBridge, Entry } from "./protocol.js";

export interface MessageActions {
	readonly copy: DesktopBridge["copyCode"];
	readonly preview: DesktopBridge["projectPreview"];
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

export function renderMessageTimeline(options: {
	readonly timeline: HTMLElement;
	readonly entries: readonly Entry[];
	readonly activeIndex: number | null;
	readonly changedSession: boolean;
	readonly actions: MessageActions;
	readonly renderEntry: (entry: Entry, streaming: boolean) => HTMLElement;
}): HTMLElement[] {
	const { timeline, entries, activeIndex, changedSession, actions, renderEntry } = options;
	if (changedSession) timeline.replaceChildren();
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

function appendTokens(parent: ParentNode, tokens: readonly Token[], actions: MessageActions): void {
	for (const token of tokens) {
		const child = renderToken(token, actions);
		if (child !== null) parent.append(child);
	}
}

function renderToken(token: Token, actions: MessageActions): Node | string | null {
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
		case "link":
		case "image": {
			const path = markdownProjectFile(token.href);
			if (!path || !actions.session) return token.text || token.href;
			const label = token.text || path;
			const control = button(token.type === "image" ? "Preview image: " + label : label, "markdown-file");
			control.title = "Preview " + path;
			const session = actions.session;
			control.addEventListener("click", () => openPreview(actions, session, path, label));
			return control;
		}
		case "list_item":
			return contentElement("li", token.tokens, actions);
	}
}

function contentElement(tag: string, tokens: readonly Token[], actions: MessageActions): HTMLElement {
	const element = document.createElement(tag);
	appendTokens(element, tokens, actions);
	return element;
}

function button(label: string, className: string): HTMLButtonElement {
	const result = document.createElement("button");
	result.className = className;
	result.type = "button";
	result.textContent = label;
	return result;
}

function codeBlock(source: string, language: string | undefined, actions: MessageActions): HTMLElement {
	const block = document.createElement("figure");
	block.className = "markdown-code";
	const toolbar = document.createElement("figcaption");
	const title = document.createElement("span");
	title.textContent = language?.trim().split(/\s+/, 1)[0] || "Code";
	const copy = button("Copy code", "markdown-copy");
	copy.addEventListener("click", async () => {
		try {
			const result = await actions.copy(source);
			if (!result.ok) throw new Error(result.error);
			copy.textContent = "Copied";
		} catch (error) {
			copy.textContent = "Copy failed";
			copy.title = error instanceof Error ? error.message : "The clipboard is unavailable.";
		}
	});
	toolbar.append(title, copy);
	const pre = document.createElement("pre");
	const code = document.createElement("code");
	code.textContent = source;
	pre.append(code);
	block.append(toolbar, pre);
	return block;
}

function openPreview(actions: MessageActions, session: string, path: string, label: string): void {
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
