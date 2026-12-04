// Progress instructions and reminders from Microsoft FreeHand (runtime/progress.py).
// Copyright (c) Microsoft Corporation. SPDX-License-Identifier: MIT

export const PROGRESS_PROMPT = `
## Progress updates
Before your first tool call, state in one sentence what you are about to do. While working, give short updates at
key moments: when you find something, change direction, or hit a blocker. Brief is good; silent is not. One sentence
per update is almost always enough. Use the person's language.
Share useful findings, decisions and next steps, not your internal deliberation. Group related operations into one
update rather than narrating each tool call. Do not invent progress or repeat an update when nothing has changed.
Before a lengthy operation, briefly say what you are doing and why. If work remains, include your update with the
next tool call in the same response: a reply without a tool call ends your turn. Finish with the result, not a promise
to keep working.
`;

export const PROGRESS_REMINDER =
	"[harness] The user hasn't heard from you in a while. As you continue, keep them updated when there's " +
	"something to tell: a finding, a change of plan, or a blocker. One short sentence is enough; don't " +
	"narrate internal deliberation or invent progress. If work remains, include the update with your next " +
	"tool call in the same response.";

export const SILENT_RESPONSES = 5;
export const SILENT_SECONDS = 60;
export const MAX_REMINDERS = 3;

export class ProgressReminder {
	private readonly clockSec: () => number;
	private sinceSec: number;
	private silentCount = 0;
	public sentCount = 0;

	public constructor(clockSec: () => number = () => performance.now() / 1000) {
		this.clockSec = clockSec;
		this.sinceSec = this.clockSec();
	}

	public observe(text: string): void {
		if (text.trim().length > 0) {
			this.sinceSec = this.clockSec();
			this.silentCount = 0;
			this.sentCount = 0;
		} else {
			this.silentCount += 1;
		}
	}

	public note(): string | null {
		if (this.silentCount === 0 || this.sentCount >= MAX_REMINDERS) {
			return null;
		}
		if (this.silentCount < SILENT_RESPONSES && this.clockSec() - this.sinceSec < SILENT_SECONDS) {
			return null;
		}
		this.sentCount += 1;
		this.silentCount = 0;
		this.sinceSec = this.clockSec();
		return PROGRESS_REMINDER;
	}
}
