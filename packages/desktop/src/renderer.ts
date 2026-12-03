import { bindWorkbench } from "./workbench-renderer.js";
import { ExternalPanel } from "./external-panel.js";
import { ComposerEditor } from "./composer-editor.js";
import type { DesktopBridge, DesktopUpdate, Entry, Meter, Reply, SettingsChange, Workspace } from "./protocol.js";
import { assistantContent, hasTextSelection, renderMessageTimeline, type MessageActions } from "./message-content.js";
import { SettingsPanel } from "./settings-panel.js";
import { TurnActivity } from "./turn-activity.js";
import { ToolTrace } from "./tool-trace.js";
import { bindAppearance, WorkbenchPanels } from "./workbench-panels.js";

declare global {
	interface Window {
		readonly freehand: DesktopBridge;
	}
}

const api = window.freehand;
const layout = {
	phase: element("phase", HTMLElement),
	pick: element("pick-project", HTMLButtonElement),
	trust: element("project-trust", HTMLButtonElement),
	clear: element("clear-project", HTMLButtonElement),
	newSession: element("new-session", HTMLButtonElement),
	refresh: element("refresh", HTMLButtonElement),
	project: element("project-name", HTMLElement),
	list: element("sessions", HTMLElement),
	title: element("conversation-title", HTMLElement),
	folder: element("conversation-folder", HTMLElement),
	notice: element("notice", HTMLElement),
	error: element("notice-text", HTMLElement),
	errorSettings: element("notice-settings", HTMLButtonElement),
	settings: element("open-settings", HTMLButtonElement),
	empty: element("empty", HTMLElement),
	emptyTitle: element("empty-title", HTMLElement),
	emptyCopy: element("empty-copy", HTMLElement),
	emptyAction: element("empty-action", HTMLButtonElement),
	scroll: element("scroll", HTMLElement),
	timeline: element("timeline", HTMLElement),
	form: element("composer", HTMLFormElement),
	prompt: element("prompt", HTMLTextAreaElement),
	send: element("send", HTMLButtonElement),
	stop: element("stop", HTMLButtonElement),
	sidebar: element("sidebar", HTMLElement),
	toggleSidebar: element("toggle-sidebar", HTMLButtonElement),
	workbench: element("workbench", HTMLElement),
	scrim: element("panel-scrim", HTMLElement),
	inspector: element("inspector", HTMLElement),
	toggle: element("toggle-meter", HTMLButtonElement),
	meterEmpty: element("meter-empty", HTMLElement),
	meterData: element("meter-data", HTMLElement),
	context: element("context", HTMLElement),
	contextBar: element("context-bar", HTMLProgressElement),
	usage: element("usage", HTMLDListElement),
	runtime: element("runtime", HTMLElement),
	readings: element("runtime-readings", HTMLDListElement),
	handoff: element("handoff", HTMLElement),
	copy: element("copy-resume", HTMLButtonElement),
	model: element("compose-model", HTMLElement),
	quickContext: element("compose-context", HTMLElement),
	quickCost: element("compose-cost", HTMLElement),
	quickBash: element("compose-bash", HTMLElement),
};

let view: Workspace = { revision: 0, project: null, projectTrust: null, recent: [], session: null, running: null };
let revision = 0;
const buffered: DesktopUpdate[] = [];
let changing = false;
let running = false;
let stopping = false;
let sending = false;
let recovery: SettingsChange["scope"] | undefined;
let activeDelta: { readonly role: "assistant" | "reasoning"; readonly text: Text } | null = null;
let activeTool: HTMLDetailsElement | null = null;
let attemptNodes: HTMLElement[] = [];
const number = new Intl.NumberFormat();
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const tools = new ToolTrace();
const panels = new WorkbenchPanels({ body: layout.sidebar, toggle: layout.toggleSidebar },
	{ body: layout.inspector, toggle: layout.toggle }, layout.workbench, layout.scrim);
document.querySelector(".windowbar")?.classList.toggle("mac", navigator.platform.startsWith("Mac"));
bindAppearance(element("theme", HTMLSelectElement));
const editor = new ComposerEditor(api, layout.prompt, element("composer-chips", HTMLElement), syncControls, showError);
const views = element("workbench-views", HTMLElement);
const workbench = bindWorkbench({
	bridge: api, terminal: element("human-terminal-panel", HTMLElement), review: element("turn-review", HTMLElement),
	insertText: (text) => editor.insertText(text), addComment: (comment) => editor.addComment(comment),
});
function selectView(id: string) {
	for (const button of views.querySelectorAll("button")) {
		const panel = element(button.getAttribute("aria-controls")!, HTMLElement);
		button.setAttribute("aria-pressed", String(panel.id === id));
		panel.hidden = panel.id !== id;
	}
}
for (const button of views.querySelectorAll("button")) {
	button.addEventListener("click", () => selectView(button.getAttribute("aria-controls")!));
}
window.addEventListener("unload", () => workbench.dispose());
const external = new ExternalPanel(api, element("follow-external", HTMLButtonElement), element("external-dialog", HTMLDialogElement),
	element("external-log", HTMLElement), element("external-status", HTMLElement), syncControls);
const queueNext = element("queue-next", HTMLButtonElement);
const activity = new TurnActivity(layout.form);
const settings = new SettingsPanel(api, (next) => {
	notice();
	render(next);
	if (view.session) layout.prompt.focus();
});

function element<T extends HTMLElement>(id: string, type: { new(): T }): T {
	const node = document.getElementById(id);
	if (node instanceof type) return node;
	throw new Error(`Missing interface element: ${id}`);
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
	const result = document.createElement(tag);
	if (text !== undefined) result.textContent = text;
	if (className) result.className = className;
	return result;
}

function phase(text: string) {
	layout.phase.textContent = text;
	layout.phase.title = text;
	layout.phase.classList.toggle("active", running);
}

function notice(text = "", action?: SettingsChange["scope"]) {
	recovery = action;
	layout.error.textContent = text;
	layout.notice.hidden = !text;
	layout.errorSettings.hidden = action === undefined;
}

function basename(path: string): string {
	return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;
}

function render(next: Workspace) {
	const changedSession = view.session?.meter.sessionId !== next.session?.meter.sessionId;
	view = next;
	revision = next.revision;
	running = next.running !== null;
	stopping = next.running?.stopping ?? false;
	const { project, recent, session } = next;
	layout.project.textContent = project ? basename(project) : "Choose a folder";
	layout.project.title = project ?? "Open project folder";
	layout.clear.hidden = project === null;
	layout.trust.hidden = project === null;
	layout.trust.textContent = next.projectTrust === null ? "Choose project trust"
		: next.projectTrust ? "Instructions trusted" : "Instructions off";
	layout.title.textContent = session?.title ?? "Sessions";
	layout.title.title = layout.title.textContent;
	const folder = session?.meter.workdir ?? project;
	layout.folder.textContent = folder ? basename(folder) : "All local sessions";
	layout.folder.title = folder ?? "";
	layout.copy.textContent = "Copy resume command";

	const rows = recent.map((item) => {
		const button = node("button", undefined, "session-item");
		button.type = "button";
		button.title = item.title;
		button.dataset.sessionId = item.id;
		button.setAttribute("aria-current", String(item.id === session?.meter.sessionId));
		const where = item.project ? basename(item.project) : "No project";
		button.append(node("span", item.title, "session-title"),
			node("span", `${where} · ${date.format(new Date(item.updated * 1000))}`, "session-meta"));
		button.addEventListener("click", () => {
			panels.leaveSidebar();
			void openHistory(item.id);
		});
		return button;
	});
	layout.list.replaceChildren(...(rows.length ? rows : [node("p", "No saved sessions yet.", "empty-list")]));
	const focused = document.activeElement;
	const focusedTrace = !changedSession && layout.timeline.contains(focused)
		? focused?.closest<HTMLDetailsElement>("details[data-trace]") : null;
	const focusKey = focusedTrace?.dataset.trace;
	const follow = changedSession || isAtEnd();
	const scrollTop = layout.scroll.scrollTop;
	tools.reset(session?.meter.sessionId);
	tools.ungroup(layout.timeline);
	const lastEntry = session?.entries.at(-1);
	const entries = renderMessageTimeline({
		timeline: layout.timeline,
		entries: session?.entries ?? [],
		activeIndex: next.running?.deltaIndex ?? null,
		changedSession,
		actions: messageActions(),
		renderEntry: (entry, streaming) => session && !next.running && entry === lastEntry && entry.kind === "failure"
			? activity.failure(entry.text, true, session.retryFailureId ? () => void retryReply(session) : undefined)
			: renderEntry(entry, streaming),
	});
	tools.group(entries);
	attemptNodes = (next.running?.attemptIndices ?? []).flatMap((index) => {
		const entry = entries[index];
		return entry ? [entry] : [];
	});
	activeDelta = null;
	activeTool = entries.findLast((entry): entry is HTMLDetailsElement =>
		entry instanceof HTMLDetailsElement && entry.querySelector(".tool-state")?.textContent === "Running") ?? null;
	const index = next.running?.deltaIndex;
	if (typeof index === "number") {
		const role = session?.entries[index]?.kind;
		const text = entries[index]?.lastElementChild?.firstChild;
		if ((role === "assistant" || role === "reasoning") && text instanceof Text) activeDelta = { role, text };
	}
	layout.empty.hidden = Boolean(session?.entries.length);
	layout.emptyTitle.textContent = session ? "What are you working on?" : project ? "Start a session" : "Choose a working folder";
	layout.emptyCopy.textContent = session
		? "Send a message to begin."
		: project ? "Start a conversation in this folder or resume a saved session."
		: "Start a session in a local folder, or pick a saved session from the sidebar.";
	layout.emptyAction.hidden = session !== null;
	layout.emptyAction.textContent = project ? "New session" : "Open project folder";
	layout.form.hidden = session === null;
	element("draft-warning", HTMLElement).hidden = !session?.draftError;
	element("draft-warning-text", HTMLElement).textContent = session?.draftError ?? "";
	layout.meterEmpty.hidden = session !== null;
	layout.meterData.hidden = session === null;
	layout.runtime.hidden = session === null;
	layout.handoff.hidden = session === null;
	panels.showSession(session !== null);
	if (session) renderMeter(session.meter, session.elapsedSeconds);
	views.hidden = !session;
	if (changedSession) selectView("scroll");
	external.select(session?.meter.sessionId ?? null);
	editor.select(session?.meter.sessionId ?? null, session?.draft);
	if (next.running) phase(next.running.phase);
	else ready();
	showFollowUps(next.followUps ?? []);
	syncControls();
	if (follow) scrollToEnd();
	else layout.scroll.scrollTop = scrollTop;
	if (focusKey) {
		const trace = layout.timeline.querySelector(`details[data-trace="${focusKey}"]`);
		const hiddenGroup = trace?.parentElement?.closest(".tool-group:not([open])");
		const target = hiddenGroup ?? trace;
		const selector = !hiddenGroup && focused?.matches(".tool-input") ? ".tool-input"
			: !hiddenGroup && focused?.matches(".tool-output") ? ".tool-output" : ":scope > summary";
		target?.querySelector<HTMLElement>(selector)?.focus();
	}
}

function renderMeter(meter: Meter, elapsed: number) {
	const n = (value: number) => number.format(value);
	const hasWindow = meter.contextWindow !== null && meter.contextWindow > 0;
	layout.context.textContent = hasWindow
		? `${n(meter.lastContextTokens)} / ${n(meter.contextWindow ?? 0)}`
		: n(meter.lastContextTokens);
	layout.contextBar.hidden = !hasWindow;
	layout.contextBar.max = Math.max(1, meter.contextWindow ?? 1);
	layout.contextBar.value = meter.lastContextTokens;
	const cost = meter.costKnown ? currency.format(meter.costUsd) : "Unknown";
	layout.model.textContent = meter.model;
	layout.model.title = meter.model;
	layout.quickContext.textContent = hasWindow ? `Context ${layout.context.textContent}`
		: `Context ${n(meter.lastContextTokens)} tokens`;
	layout.quickCost.textContent = `Est. cost ${cost}`;
	layout.quickBash.textContent = `Bash ${meter.sandboxMode}`;
	readings(layout.usage, [
		["Input tokens", n(meter.inputTokens)],
		["Cached input", n(meter.cachedTokens)],
		["Output tokens", n(meter.outputTokens)],
		["Estimated cost", cost],
		["Model turns", n(meter.turn)],
		["Elapsed", elapsed < 60 ? `${Math.floor(elapsed)}s` : `${Math.floor(elapsed / 60)}m ${Math.floor(elapsed % 60)}s`],
	]);
	readings(layout.readings, [
		["Model", meter.model],
		["Provider", meter.provider],
		["Bash sandbox", meter.sandboxMode],
	]);
}

function readings(target: HTMLElement, pairs: readonly (readonly [string, string])[]) {
	target.replaceChildren(...pairs.map(([name, value]) => {
		const row = node("div");
		row.append(node("dt", name), node("dd", value));
		return row;
	}));
}

function messageActions(): MessageActions {
	return {
		copy: (text) => api.copyCode(text),
		preview: (session, path) => api.projectPreview(session, path),
		session: view.session?.meter.sessionId,
	};
}

function finishDelta(): void {
	const body = activeDelta?.text.parentElement;
	if (body && activeDelta?.role === "assistant") assistantContent(body, activeDelta.text.data, messageActions());
	activeDelta = null;
}

function renderEntry(entry: Entry, streaming = false, actions = messageActions()): HTMLElement {
	switch (entry.kind) {
		case "assistant": {
			const message = node("article", undefined, "message assistant");
			const body = node("div", undefined, "message-text");
			assistantContent(body, entry.text, actions, streaming);
			message.append(node("h2", "Freehand", "sr-only"), body);
			return message;
		}
		case "user": {
			const message = node("article", undefined, "message user");
			message.append(node("h2", "You", "sr-only"), node("p", entry.text, "message-text"));
			return message;
		}
		case "reasoning": {
			const details = node("details", undefined, "reasoning");
			details.append(node("summary", "Model reasoning"), node("p", entry.text));
			return details;
		}
		case "tool":
			return tools.row(entry);
		case "note":
			return node("p", entry.text, "note");
		case "failure":
			return activity.failure(entry.text);
	}
}

function onUpdate({ revision: received, change: update }: DesktopUpdate) {
	if (changing) {
		buffered.push({ revision: received, change: update });
		return;
	}
	if (received <= revision) return;
	revision = received;
	if (update.kind === "settled") {
		running = false;
		stopping = false;
		if (update.view) render(update.view);
		else {
			finishDelta();
			ready();
			syncControls();
		}
		if (update.error && !update.view) notice(update.error);
		if (document.activeElement === document.body && !hasTextSelection(layout.timeline)) layout.prompt.focus();
		return;
	}
	if (update.kind === "follow-ups") {
		showFollowUps(update.items);
		return;
	}
	if (!running) return;
	const follow = isAtEnd();
	switch (update.kind) {
		case "phase":
			if (!stopping) phase(update.text);
			if (update.text === "Waiting for model") {
				finishDelta();
				attemptNodes = [];
			}
			break;
		case "entry": {
			finishDelta();
			layout.empty.hidden = true;
			const entry = renderEntry(update.entry);
			layout.timeline.append(entry);
			if (entry instanceof HTMLDetailsElement && update.entry.kind === "tool") {
				activeTool = entry;
				if (!stopping) phase("Running Bash");
			}
			break;
		}
		case "delta":
			layout.empty.hidden = true;
			if (!stopping) phase(update.role === "assistant" ? "Writing reply" : "Reasoning");
			if (activeDelta?.role !== update.role) {
				finishDelta();
				const block = renderEntry({ kind: update.role, text: update.text }, true);
				const text = block.lastElementChild?.firstChild;
				layout.timeline.append(block);
				attemptNodes.push(block);
				if (text instanceof Text) activeDelta = { role: update.role, text };
			} else {
				activeDelta.text.appendData(update.text);
			}
			break;
		case "reset-delta":
			for (const block of attemptNodes) block.remove();
			attemptNodes = [];
			activeDelta = null;
			break;
		case "tool-result": {
			const completed = tools.row(update.entry, activeTool);
			if (activeTool) {
				const focused = activeTool.contains(document.activeElement);
				activeTool.replaceWith(completed);
				if (focused) completed.querySelector("summary")?.focus();
			}
			else layout.timeline.append(completed);
			activeTool = null;
			break;
		}
		case "meter":
			renderMeter(update.meter, view.session?.elapsedSeconds ?? 0);
			break;
	}
	if (follow) scrollToEnd();
}

function scrollToEnd() {
	layout.scroll.scrollTop = layout.scroll.scrollHeight;
}

function isAtEnd() {
	return layout.scroll.scrollHeight - layout.scroll.clientHeight - layout.scroll.scrollTop < 75;
}

function syncControls() {
	workbench.setContext(view.session?.meter.sessionId ?? null, running || external.locked);
	const locked = changing || sending || running;
	for (const button of [layout.pick, layout.trust, layout.clear, layout.newSession, layout.refresh, layout.emptyAction,
		layout.settings, layout.errorSettings]) {
		button.disabled = locked;
	}
	for (const button of layout.list.querySelectorAll("button")) button.disabled = changing || sending;
	layout.prompt.readOnly = changing || sending || Boolean(view.session?.draftError);
	element("composer-chips", HTMLElement).inert = layout.prompt.readOnly;
	layout.send.hidden = false;
	const label = running ? "Add to turn" : external.locked ? "Save as draft" : "Send";
	layout.send.setAttribute("aria-label", label);
	layout.send.title = `${label} (Enter)`;
	layout.send.disabled = layout.prompt.readOnly || stopping || !editor.hasMessage || editor.importing;
	queueNext.hidden = !running;
	queueNext.disabled = layout.send.disabled;
	element("attach-image", HTMLButtonElement).disabled = layout.prompt.readOnly;
	layout.stop.hidden = !running;
	layout.stop.disabled = stopping;
	layout.copy.disabled = changing;
}

async function request<T>(call: () => Promise<Reply<T>>): Promise<T> {
	const result = await call();
	if (!result.ok) throw new RequestError(result.error, result.recovery);
	return result.data;
}

async function change(call: () => Promise<Reply<Workspace | null>>, focus = false) {
	if (changing || sending || running) return;
	changing = true;
	notice();
	syncControls();
	try {
		await editor.flush();
		const next = await request(call);
		if (next) render(next);
	} catch (error) {
		showError(error);
		phase("Workspace unavailable");
	} finally {
		changing = false;
		for (const update of buffered.splice(0)) onUpdate(update);
		syncControls();
		if (focus && view.session) layout.prompt.focus();
	}
}

async function submit(nextTurn = false) {
	const id = view.session?.meter.sessionId;
	if (sending || stopping || changing || !id || !editor.hasMessage || editor.importing) return;
	const generation = editor.identity;
	const adding = running;
	const draftOnly = external.locked;
	if (!adding) beginTurn();
	sending = true;
	notice();
	syncControls();
	try {
		await editor.flush();
		if (generation !== editor.identity) return;
		const content = editor.value();
		await request(() => adding ? api.steer({ sessionId: id, content, nextTurn }) : api.submit({ sessionId: id, content, draftOnly }));
		if (generation === editor.identity) editor.clear();
	} catch (error) {
		if (!adding) resetTurn();
		showError(error);
	} finally {
		sending = false;
		syncControls();
	}
}

function beginTurn() {
	running = true;
	phase("Starting turn");
}

function resetTurn() {
	running = false;
	stopping = false;
	ready();
	syncControls();
}

async function retryReply(session: NonNullable<Workspace["session"]>) {
	const { meter: { sessionId }, retryFailureId: failureId } = session;
	if (!failureId || sending || running || changing || view.session?.meter.sessionId !== sessionId) return;
	beginTurn();
	sending = true;
	notice();
	syncControls();
	try {
		await request(() => api.retryReply({ sessionId, failureId }));
	} catch (error) {
		resetTurn();
		showError(error);
	} finally {
		sending = false;
		syncControls();
	}
}

function showFollowUps(items: NonNullable<Workspace["followUps"]>) {
	const sessionId = view.session?.meter.sessionId;
	activity.showFollowUps(running, items, (id) => {
		if (!sessionId || sending || changing) return;
		const generation = editor.identity;
		sending = true;
		syncControls();
		void (async () => {
			try {
				await editor.flush();
				if (generation !== editor.identity) return;
				const draft = await request(() => api.restoreDraft({ sessionId, id, version: editor.savedVersion }));
				await external.refresh();
				if (generation !== editor.identity) return;
				editor.select(sessionId, draft);
				layout.prompt.focus();
			} catch (error) {
				showError(error);
			} finally {
				sending = false;
				syncControls();
			}
		})();
	});
}

async function openHistory(id: string) {
	if (!running) return await change(() => api.openSession(id), true);
	if (id === view.session?.meter.sessionId) { layout.prompt.focus(); return; }
	try {
		const preview = await request(() => api.previewSession(id));
		const actions = { ...messageActions(), session: id };
		const historyTools = new ToolTrace();
		activity.showHistory(preview, (entry) => entry.kind === "tool" ? historyTools.row(entry) : renderEntry(entry, false, actions));
	} catch (error) {
		showError(error);
	}
}

async function stop() {
	if (!running || stopping) return;
	stopping = true;
	phase("Stopping turn");
	syncControls();
	try {
		await request(() => api.stop());
	} catch (error) {
		stopping = false;
		notice(message(error));
		syncControls();
	}
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

class RequestError extends Error {
	public constructor(message: string, public readonly recovery?: SettingsChange["scope"]) { super(message); }
}

function showError(error: unknown) {
	notice(message(error), error instanceof RequestError ? error.recovery : undefined);
}

function ready() {
	phase(view.session?.meter.status === "stopped_usage_limit" ? "Usage limit reached" : "Ready");
}

api.onUpdate(onUpdate);
layout.pick.addEventListener("click", () => void change(() => api.pickProject()));
layout.trust.addEventListener("click", () => void change(() => api.projectTrust()));
layout.clear.addEventListener("click", () => void change(() => api.clearProject()));
layout.newSession.addEventListener("click", () => {
	panels.leaveSidebar();
	void change(() => api.newSession(), true);
});
layout.refresh.addEventListener("click", () => void change(() => api.view()));
layout.settings.addEventListener("click", () => void settings.show("defaults"));
layout.errorSettings.addEventListener("click", () => void settings.show(recovery ?? "defaults"));
layout.emptyAction.addEventListener("click", () => layout[view.project ? "newSession" : "pick"].click());
element("dismiss", HTMLButtonElement).addEventListener("click", () => notice());
layout.form.addEventListener("submit", (event) => { event.preventDefault(); void submit(); });
element("recover-draft", HTMLButtonElement).addEventListener("click", async () => {
	const id = view.session?.meter.sessionId;
	if (!id || !view.session?.draftError) return;
	try {
		const restored = await request(() => api.recoverDraft(id));
		if (id !== view.session?.meter.sessionId) return;
		editor.select(null);
		editor.select(id, restored);
		render(await request(() => api.view()));
	} catch (error) { showError(error); }
});
const imagePicker = element("image-picker", HTMLInputElement);
element("attach-image", HTMLButtonElement).onclick = () => imagePicker.click();
imagePicker.onchange = () => { editor.attach(Array.from(imagePicker.files ?? [])); imagePicker.value = ""; };
queueNext.onclick = () => void submit(true);
window.addEventListener("beforeunload", (event) => {
	if (!editor.unsettled) return;
	event.preventDefault();
	event.returnValue = false;
	void editor.flush().then(() => window.close()).catch(showError);
});
layout.prompt.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
		event.preventDefault();
		void submit(event.ctrlKey || event.metaKey);
	}
});
layout.stop.addEventListener("click", () => void stop());
layout.copy.addEventListener("click", async () => {
	try {
		await request(() => api.copyResume());
		layout.copy.textContent = "Command copied";
	} catch (error) {
		notice(message(error));
	}
});
window.addEventListener("keydown", (event) => {
	if (event.defaultPrevented || document.querySelector("dialog[open]")) return;
	if (event.key === "Escape" && running) void stop();
	if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
	const key = event.key.toLowerCase();
	if (key === "o" || key === "n") {
		event.preventDefault();
		layout[key === "o" ? "pick" : "newSession"].click();
	}
});
void change(() => api.view());
