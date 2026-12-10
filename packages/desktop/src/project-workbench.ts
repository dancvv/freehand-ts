import type { DesktopBridge, ProjectWorkbenchContext, ProjectWorkbenchTarget } from "./protocol.js";
import { requireSelector as req } from "./dom.js";
import { ProjectWorkbenchFiles } from "./project-workbench-files.js";
import { ProjectWorkbenchInstructions } from "./project-workbench-instructions.js";

export interface ProjectWorkbenchState {
	readonly context: ProjectWorkbenchContext | null;
	readonly hasSession: boolean;
	readonly hasEntries: boolean;
	readonly projectTrust: boolean | null;
	readonly sandboxMode: string | null;
	readonly canStartSession: boolean;
	readonly canInsertDraft: boolean;
	readonly insertDisabledReason: string;
	readonly busy: boolean;
}

export interface ProjectWorkbenchOptions {
	readonly api: DesktopBridge;
	readonly filesPanel: HTMLElement;
	readonly instructionsPanel: HTMLElement;
	readonly insertPath: (path: string, target: ProjectWorkbenchTarget) => boolean;
	readonly onNewSession: () => void;
	readonly onBackToDraft: () => void;
	readonly onOpenInEditor?: (target: ProjectWorkbenchTarget, path: string, line?: number) => void;
}

interface RootPathRefs {
	readonly value: HTMLElement;
	readonly toggle: HTMLButtonElement;
	readonly copy: HTMLButtonElement;
	readonly label: string;
	fullPath: string;
	expanded: boolean;
	copyTimer: ReturnType<typeof setTimeout> | null;
}

interface PanelHeaderRefs {
	readonly cwd: RootPathRefs;
	readonly projectRow: HTMLElement;
	readonly project: RootPathRefs;
	readonly newSession: HTMLButtonElement;
	readonly refresh: HTMLButtonElement;
	readonly back: HTMLButtonElement;
}

const INITIAL_STATE: ProjectWorkbenchState = {
	context: null,
	hasSession: false,
	hasEntries: false,
	projectTrust: null,
	sandboxMode: null,
	canStartSession: false,
	canInsertDraft: false,
	insertDisabledReason: "Start a session to add file paths to a draft.",
	busy: false,
};

const HEADER_HTML = `
<header class="wb-header">
	<div class="wb-identity">
		<div class="wb-title-row">
			<h2 data-role="title"></h2>
		</div>
		<div class="wb-roots">
			<div class="wb-root-row">
				<span class="wb-root-label">Working folder</span>
				<code class="wb-root-path" data-role="cwd"></code>
				<button type="button" class="quiet" data-role="cwd-toggle" aria-expanded="false" hidden>Full path</button>
				<button type="button" class="quiet" data-role="cwd-copy" hidden>Copy</button>
			</div>
			<div class="wb-root-row" data-role="project-row" hidden>
				<span class="wb-root-label">Project</span>
				<code class="wb-root-path" data-role="project"></code>
				<button type="button" class="quiet" data-role="project-toggle" aria-expanded="false" hidden>Full path</button>
				<button type="button" class="quiet" data-role="project-copy" hidden>Copy</button>
			</div>
		</div>
	</div>
	<div class="wb-header-actions">
		<button type="button" class="primary" data-role="new-session" hidden>New session</button>
		<button type="button" class="outline" data-role="refresh">Refresh</button>
		<button type="button" class="outline" data-role="back">Back to draft</button>
	</div>
</header>`;

let headerTemplate: HTMLTemplateElement | null = null;

function cloneHeader(): DocumentFragment {
	if (!headerTemplate) {
		headerTemplate = document.createElement("template");
		headerTemplate.innerHTML = HEADER_HTML;
	}
	return headerTemplate.content.cloneNode(true) as DocumentFragment;
}

export function targetKey(target: ProjectWorkbenchTarget | null): string {
	if (!target) return "none";
	return target.kind === "session"
		? `session:${target.sessionId}:${target.selection}`
		: `folder:${target.selection}`;
}

const MAX_HEADER_PATH_LENGTH = 44;

function formatShortPath(fullPath: string): { display: string; truncated: boolean } {
	if (fullPath.length <= MAX_HEADER_PATH_LENGTH) {
		return { display: fullPath, truncated: false };
	}
	const sep = fullPath.includes("\\") && !fullPath.includes("/") ? "\\" : "/";
	const trimmed = fullPath.replace(/[\\/]+$/, "");
	const parts = trimmed.split(/[\\/]+/).filter(Boolean);
	const budget = MAX_HEADER_PATH_LENGTH + 8;
	if (parts.length >= 2) {
		const tail2 = `${parts[parts.length - 2]}${sep}${parts[parts.length - 1]}`;
		if (tail2.length + 2 <= budget && tail2.length + 2 < fullPath.length) {
			return { display: `…${sep}${tail2}`, truncated: true };
		}
		const tail1 = parts[parts.length - 1] ?? fullPath;
		if (tail1.length + 2 <= budget && tail1.length + 2 < fullPath.length) {
			return { display: `…${sep}${tail1}`, truncated: true };
		}
	}
	return {
		display: `…${fullPath.slice(-(MAX_HEADER_PATH_LENGTH - 1))}`,
		truncated: true,
	};
}

export function scopeKey(context: ProjectWorkbenchContext | null): string {
	if (!context) return "none";
	return `${targetKey(context.target)}::${context.cwd}`;
}

export class ProjectWorkbench {
	private readonly api: ProjectWorkbenchOptions["api"];
	private readonly instructionsPanel: HTMLElement;
	private readonly onNewSession: () => void;
	private readonly onBackToDraft: () => void;

	private readonly filesHeader: PanelHeaderRefs;
	private readonly instructionsHeader: PanelHeaderRefs;
	private readonly files: ProjectWorkbenchFiles;
	private readonly instructions: ProjectWorkbenchInstructions;

	private state: ProjectWorkbenchState = INITIAL_STATE;
	private currentKey = "none";
	private activeView: "files" | "instructions" | null = null;
	private scopeGeneration = 0;

	public constructor(options: ProjectWorkbenchOptions) {
		this.api = options.api;
		this.instructionsPanel = options.instructionsPanel;
		this.onNewSession = options.onNewSession;
		this.onBackToDraft = options.onBackToDraft;

		options.filesPanel.tabIndex = -1;
		options.instructionsPanel.tabIndex = -1;

		const filesRoot = document.createElement("div");
		filesRoot.className = "wb-panel";
		this.filesHeader = this.mountHeader(filesRoot, "Files", () => this.files.refresh());
		this.files = new ProjectWorkbenchFiles(filesRoot, {
			api: options.api,
			initialState: this.state,
			insertPath: options.insertPath,
			onNewSession: options.onNewSession,
			...(options.onOpenInEditor ? { onOpenInEditor: options.onOpenInEditor } : {}),
		});
		options.filesPanel.replaceChildren(filesRoot);

		const instRoot = document.createElement("div");
		instRoot.className = "wb-panel";
		this.instructionsHeader = this.mountHeader(instRoot, "Instructions", () => this.instructions.refresh());
		this.instructions = new ProjectWorkbenchInstructions(instRoot, options.api, this.state);
		options.instructionsPanel.replaceChildren(instRoot);

		this.paintHeaders();
	}

	private mountHeader(host: HTMLElement, title: string, onRefresh: () => void): PanelHeaderRefs {
		const frag = cloneHeader();
		req<HTMLElement>(frag, '[data-role="title"]').textContent = title;
		const refs: PanelHeaderRefs = {
			cwd: this.mountRootPath(frag, "cwd", "working folder"),
			projectRow: req<HTMLElement>(frag, '[data-role="project-row"]'),
			project: this.mountRootPath(frag, "project", "project"),
			newSession: req<HTMLButtonElement>(frag, '[data-role="new-session"]'),
			refresh: req<HTMLButtonElement>(frag, '[data-role="refresh"]'),
			back: req<HTMLButtonElement>(frag, '[data-role="back"]'),
		};
		refs.newSession.addEventListener("click", () => this.onNewSession());
		refs.refresh.addEventListener("click", onRefresh);
		refs.back.addEventListener("click", () => this.onBackToDraft());
		host.append(frag);
		return refs;
	}

	private mountRootPath(frag: DocumentFragment, role: "cwd" | "project", label: string): RootPathRefs {
		const refs: RootPathRefs = {
			value: req<HTMLElement>(frag, `[data-role="${role}"]`),
			toggle: req<HTMLButtonElement>(frag, `[data-role="${role}-toggle"]`),
			copy: req<HTMLButtonElement>(frag, `[data-role="${role}-copy"]`),
			label,
			fullPath: "",
			expanded: false,
			copyTimer: null,
		};
		refs.toggle.addEventListener("click", () => {
			if (!refs.fullPath) return;
			refs.expanded = !refs.expanded;
			this.paintRootPath(refs, refs.fullPath);
		});
		refs.copy.addEventListener("click", () => {
			const targetPath = refs.fullPath;
			if (!targetPath) return;
			const gen = this.scopeGeneration;
			void (async () => {
				try {
					const reply = await this.api.copyCode(targetPath);
					if (!reply.ok) return;
				} catch {
					return;
				}
				if (gen !== this.scopeGeneration || refs.fullPath !== targetPath) return;
				refs.copy.textContent = "Copied";
				if (refs.copyTimer !== null) clearTimeout(refs.copyTimer);
				refs.copyTimer = setTimeout(() => {
					refs.copyTimer = null;
					refs.copy.textContent = "Copy";
				}, 1500);
			})();
		});
		return refs;
	}

	public update(next: ProjectWorkbenchState, refreshInstructions = false): void {
		const nextKey = scopeKey(next.context);
		const changedScope = nextKey !== this.currentKey;
		this.state = next;

		if (changedScope) {
			this.currentKey = nextKey;
			this.scopeGeneration++;
			this.paintHeaders();
			this.files.resetForScope(next, nextKey, this.scopeGeneration);
			this.instructions.resetForScope(next, nextKey, this.scopeGeneration);
			if (next.context) {
				if (this.activeView === "files") this.files.ensureLoaded();
				else if (this.activeView === "instructions") this.instructions.ensureLoaded();
			}
			return;
		}

		this.paintHeaders();
		this.files.updateState(next);
		this.instructions.updateState(next, refreshInstructions, this.activeView === "instructions");
	}

	public setActiveView(view: "files" | "instructions" | null): void {
		this.activeView = view;
		if (!this.state.context) return;
		if (view === "files") this.files.ensureLoaded();
		else if (view === "instructions") this.instructions.ensureLoaded();
	}

	public focusView(view: "files" | "instructions"): void {
		if (view === "files") this.files.focus();
		else this.instructionsPanel.focus();
	}

	public dispose(): void {
		this.scopeGeneration++;
		for (const header of [this.filesHeader, this.instructionsHeader]) {
			for (const root of [header.cwd, header.project]) {
				if (root.copyTimer !== null) {
					clearTimeout(root.copyTimer);
					root.copyTimer = null;
				}
			}
		}
		this.files.dispose();
		this.instructions.dispose();
	}

	private paintRootPath(refs: RootPathRefs, fullPath: string | null, fallbackText = "", fallbackTitle = ""): void {
		if (fullPath === null) {
			refs.fullPath = "";
			refs.expanded = false;
			if (refs.copyTimer !== null) {
				clearTimeout(refs.copyTimer);
				refs.copyTimer = null;
			}
			refs.copy.textContent = "Copy";
			refs.value.textContent = fallbackText;
			refs.value.title = fallbackTitle;
			refs.toggle.hidden = true;
			refs.toggle.setAttribute("aria-expanded", "false");
			refs.copy.hidden = true;
			return;
		}

		if (fullPath !== refs.fullPath) {
			refs.fullPath = fullPath;
			refs.expanded = false;
			if (refs.copyTimer !== null) {
				clearTimeout(refs.copyTimer);
				refs.copyTimer = null;
			}
			refs.copy.textContent = "Copy";
		}

		const { display, truncated } = formatShortPath(fullPath);
		if (!truncated) refs.expanded = false;
		refs.value.textContent = truncated && !refs.expanded ? display : fullPath;
		refs.value.title = fullPath;
		refs.toggle.hidden = !truncated;
		refs.toggle.setAttribute("aria-expanded", refs.expanded ? "true" : "false");
		refs.toggle.textContent = refs.expanded ? "Shorten" : "Full path";
		refs.toggle.setAttribute(
			"aria-label",
			refs.expanded ? `Shorten ${refs.label} path` : `Show full ${refs.label} path`,
		);
		refs.copy.hidden = !truncated;
		refs.copy.setAttribute("aria-label", `Copy full ${refs.label} path`);
	}

	private paintHeaders(): void {
		const ctx = this.state.context;
		for (const refs of [this.filesHeader, this.instructionsHeader]) {
			if (!ctx) {
				this.paintRootPath(refs.cwd, null, "Unavailable", "");
				refs.projectRow.hidden = true;
				this.paintRootPath(refs.project, null);
			} else {
				this.paintRootPath(refs.cwd, ctx.cwd);
				if (ctx.project && ctx.project !== ctx.cwd) {
					refs.projectRow.hidden = false;
					this.paintRootPath(refs.project, ctx.project);
				} else {
					refs.projectRow.hidden = true;
					this.paintRootPath(refs.project, null);
				}
			}
			refs.newSession.hidden = this.state.hasSession || !ctx;
			refs.newSession.disabled = !this.state.canStartSession;
			refs.refresh.disabled = !ctx || this.state.busy;
			refs.back.textContent = this.state.hasSession ? "Back to draft" : "Back to overview";
		}
	}
}
