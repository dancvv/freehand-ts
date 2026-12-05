import { isJsonObject } from "@freehandts/core";
import { observationOwner, observeSession, type ObservationCursor, type ObservationOwner } from "@freehandts/sdk";
import type { ExternalUpdate } from "./protocol.js";

export class ExternalTurn {
	private observer: AbortController | null = null;
	constructor(private readonly resolve: (id: unknown) => { directory: string; homeDir: string; owner: number | null },
		private readonly send: (event: ExternalUpdate) => void) {}

	public stop(): void { this.observer?.abort(); this.observer = null; }

	public owner(id: unknown): ObservationOwner | null {
		const target = this.resolve(id);
		const lock = target.owner !== null ? observationOwner(target.directory) : null;
		return lock?.pid === target.owner ? lock : null;
	}

	public watch(value: unknown): void {
		this.stop();
		if (value === null) return;
		if (!isJsonObject(value) || typeof value["id"] !== "string" || typeof value["token"] !== "string" ||
			value["token"].length > 100) throw new Error("Invalid observer request.");
		const { directory, homeDir, owner } = this.resolve(value["id"]);
		const cursor = value["cursor"];
		if (owner === null && cursor === undefined) throw new Error("The external turn has finished.");
		const ownerKey = value["ownerKey"];
		if (ownerKey !== undefined && (typeof ownerKey !== "string" || ownerKey.length > 240)) throw new Error("Invalid observation owner.");
		let position: ObservationCursor | undefined;
		if (cursor !== undefined) {
			if (!isJsonObject(cursor) || typeof cursor["runId"] !== "string" || typeof cursor["sequence"] !== "number") throw new Error("Invalid observation cursor.");
			position = { runId: cursor["runId"], sequence: cursor["sequence"] };
		}
		const controller = new AbortController();
		this.observer = controller;
		const token = value["token"];
		void (async () => {
			try {
				for await (const frame of observeSession(directory, position, controller.signal, homeDir, position ? undefined : ownerKey)) {
					if (controller.signal.aborted) return;
					this.send({ token, frame });
				}
			} catch (error) {
				if (!controller.signal.aborted) this.send({ token, error: error instanceof Error ? error.message : String(error) });
			}
		})();
	}
}
