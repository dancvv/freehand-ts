export function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	text?: string,
	className?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (className) node.className = className;
	return node;
}

export function button(text: string, className = "outline"): HTMLButtonElement {
	const node = el("button", text, className);
	node.type = "button";
	return node;
}

export function requireSelector<T extends Element>(root: ParentNode, selector: string, scope = "workbench"): T {
	const node = root.querySelector<T>(selector);
	if (!node) throw new Error(`Missing ${scope} element: ${selector}`);
	return node;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function ensureStylesheet(href: string): void {
	if (typeof document === "undefined" || !document.head) return;
	for (const existing of document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
		if (existing.getAttribute("href") === href) return;
	}
	const link = document.createElement("link");
	link.rel = "stylesheet";
	link.href = href;
	document.head.append(link);
}
