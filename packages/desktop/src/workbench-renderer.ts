import { ensureStylesheet } from "./dom.js";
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
	readonly onOpenInEditor?: (path: string, line: number) => void;
}) {
	ensureStylesheet("workbench-feature.css");
	const terminal = new TerminalPanel(
		options.terminal,
		options.bridge,
		options.insertText,
		options.shouldPassTerminalKey,
		options.onHideTerminal,
		options.onTerminalCapabilityChange,
	);
	const review = new ReviewPanel(options.review, options.bridge, options.addComment, options.onOpenInEditor);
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
