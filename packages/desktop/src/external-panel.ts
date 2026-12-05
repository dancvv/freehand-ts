import type { ObservationCursor, ObservationFrame, ObservationOwner } from "@freehandts/sdk";
import type { DesktopBridge } from "./protocol.js";

export class ExternalPanel {
	private id: string | null = null;
	private owner: ObservationOwner | null = null;
	private watchedOwner: string | undefined;
	private token: string | null = null;
	private poll: Promise<void> | null = null;
	private position: ObservationCursor | undefined;
	private buffer = "";
	private partial = "";
	private ended = false;
	private nextPaint = 0;

	constructor(private readonly api: DesktopBridge, private readonly trigger: HTMLButtonElement,
		private readonly dialog: HTMLDialogElement, private readonly log: HTMLElement, private readonly status: HTMLElement,
		private readonly onOwnershipChange: () => void) {
		trigger.addEventListener("click", () => void this.open());
		dialog.addEventListener("close", () => this.detach());
		api.onExternalUpdate((update) => {
			if (update.token !== this.token) return;
			if ("error" in update) this.failed(update.error);
			else this.receive(update.frame);
		});
		const timer = window.setInterval(() => void this.refresh(), 900);
		window.addEventListener("pagehide", () => { clearInterval(timer); this.detach(); });
	}

	public get locked(): boolean { return this.owner !== null; }
	public select(id: string | null): void {
		if (this.id === id) return;
		this.detach();
		if (this.dialog.open) this.dialog.close();
		this.id = id;
		this.reset();
		this.setOwner(null);
		this.trigger.hidden = true;
		void this.refresh();
	}

	private reset() {
		this.position = undefined;
		this.watchedOwner = undefined;
		this.buffer = this.partial = this.log.textContent = "";
		this.ended = false;
	}

	private setOwner(owner: ObservationOwner | null) {
		if (owner?.key === this.owner?.key) return;
		this.owner = owner;
		this.trigger.hidden = !owner && (!this.position || this.ended);
		this.onOwnershipChange();
		this.followNext();
	}

	public refresh(): Promise<void> {
		if (this.poll) return this.poll;
		const id = this.id;
		if (!id || document.hidden) return Promise.resolve();
		this.poll = this.api.externalOwner(id).then((reply) => {
			if (id === this.id && reply.ok) this.setOwner(reply.data);
		}).finally(() => { this.poll = null; });
		return this.poll;
	}

	private async open() {
		if (!this.id) return;
		this.dialog.showModal();
		if (this.ended) this.reset();
		await this.follow();
	}

	private followNext() {
		if (!this.dialog.open || !this.ended || !this.owner || this.owner.key === this.watchedOwner) return;
		this.buffer = (this.buffer + this.partial + "\n[Next external turn]\n").slice(-64000);
		this.partial = "";
		this.position = undefined;
		this.ended = false;
		void this.follow();
	}

	private async follow() {
		if (!this.id) return;
		const token = crypto.randomUUID();
		this.token = token;
		if (!this.position) this.watchedOwner = this.owner?.key;
		this.status.textContent = "Following the external process";
		const result = await this.api.watchExternal({ id: this.id, token, cursor: this.position, ownerKey: this.watchedOwner });
		if (!result.ok && token === this.token) this.failed(result.error);
	}

	private failed(message: string) {
		if (this.position && (!this.owner || this.watchedOwner === this.owner.key)) {
			this.status.textContent = message;
			this.trigger.hidden = false;
		} else this.finished(message);
	}

	private finished(message: string) {
		this.ended = true;
		this.status.textContent = message;
		this.trigger.hidden = !this.owner;
		this.followNext();
	}
	private detach() {
		if (!this.token) return;
		this.token = null;
		void this.api.watchExternal(null);
	}
	private receive(frame: ObservationFrame) {
		this.position = { runId: frame.runId, sequence: frame.sequence };
		if (frame.kind === "closed" || frame.kind === "interrupted") {
			this.finished(frame.kind === "closed" ? "External turn finished" : "External process disconnected");
		} else if (frame.kind === "gap") {
			this.buffer = (this.buffer + this.partial + "\n[Earlier events unavailable]\n").slice(-64000);
			this.partial = "";
		} else {
			const event = frame.event;
			switch (event["type"]) {
				case "text_delta":
					if (typeof event["delta"] === "string") this.partial = (this.partial + event["delta"]).slice(-64000);
					break;
				case "reasoning_delta":
					// Official FreeHand web/app.js keeps reasoning off the desktop conversation UI.
					break;
				case "assistant_part":
					if (typeof event["text"] === "string") { this.buffer += "\n" + event["text"] + "\n"; this.partial = ""; }
					break;
				case "tool_start": {
					const args = event["args"];
					if (args && typeof args === "object") {
						const description = "description" in args && typeof args["description"] === "string"
							? args["description"].replace(/\s+/g, " ").trim().slice(0, 120)
							: "";
						const command = "command" in args && typeof args["command"] === "string" ? args["command"] : "";
						if (description && command) this.buffer += `\n# ${description}\n$ ${command}\n`;
						else if (command) this.buffer += `\n$ ${command}\n`;
					}
					break;
				}
				case "tool_end":
					if (typeof event["result"] === "string") this.buffer += event["result"] + "\n";
					break;
				case "retry":
				case "transport_fallback": this.partial = ""; break;
				case "turn_result": {
					const result = event["result"];
					if (result && typeof result === "object" && "summary" in result && typeof result["summary"] === "string") {
						if (!this.buffer.endsWith(result["summary"] + "\n")) this.buffer += "\n" + result["summary"];
						this.partial = "";
					}
					break;
				}
			}
			this.buffer = this.buffer.slice(-64000);
		}
		if (!this.nextPaint) this.nextPaint = requestAnimationFrame(() => {
			this.nextPaint = 0;
			const follow = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 18;
			this.log.textContent = (this.buffer + this.partial).slice(-64000);
			if (follow) this.log.scrollTop = this.log.scrollHeight;
		});
	}
}
