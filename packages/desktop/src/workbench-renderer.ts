import { ReviewPanel } from "./review-panel.js";
import { TerminalPanel } from "./terminal-panel.js";
import type { ReviewComment, TerminalCapability, WorkbenchBridge } from "./workbench-protocol.js";

export function bindWorkbench(options: {
	readonly bridge: WorkbenchBridge;
	readonly terminal: HTMLElement;
	readonly review: HTMLElement;
	readonly insertText: (text: string, sessionId: string) => void;
	readonly addComment: (comment: ReviewComment) => void;
	readonly shouldPassTerminalKey?: (event: KeyboardEvent) => boolean;
	readonly onHideTerminal?: () => void;
	readonly onTerminalCapabilityChange?: (capability: TerminalCapability) => void;
}) {
	for (const href of ["workbench-feature.css"]) {
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = href;
		document.head.append(link);
	}
	const terminal = new TerminalPanel(
		options.terminal,
		options.bridge,
		options.insertText,
		options.shouldPassTerminalKey,
		options.onHideTerminal,
		options.onTerminalCapabilityChange,
	);
	const review = new ReviewPanel(options.review, options.bridge, options.addComment);
	return {
		setContext(sessionId: string | null, running: boolean): void {
			terminal.setSession(sessionId);
			review.setContext(sessionId, running);
		},
		showReview(visible: boolean): void { review.setVisible(visible); },
		activateTerminal(autoStart = false): void {
			terminal.activate(autoStart);
		},
		selectTurn(commit: string | null): void { review.selectTurn(commit); },
		dispose(): void {
			terminal.dispose();
			review.setContext(null, false);
		},
	};
}
