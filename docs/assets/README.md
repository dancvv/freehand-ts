# Demo provenance

The images in this directory were captured from the published FreeHandTS [v0.1.5 macOS arm64 release](https://github.com/dancvv/freehand-ts/releases/tag/v0.1.5). The downloaded DMG matched the published checksum:

```text
34987830d9efd8597b2ec50c0cb95f547968d18e4b9838f3b804b94edf92f3be  freehandts-0.1.5-darwin-arm64.dmg
```

The demo uses isolated synthetic Git projects and a deterministic local mock provider. The cart example starts with one passing Node.js test, changes the cart helper to handle empty input, adds a regression test, and finishes with two passing tests. The Bash commands, file changes, test executions, change review, and integrated terminal are real. The named model, generated responses, token counts, estimated cost, and elapsed times describe this test fixture. They are illustrative and are not external-model results or performance benchmarks.

- `workbench.webp` shows the actual Electron window with the conversation and expanded changes for both modified files.
- `terminal.webp` replays the actual packaged `fht` output captured in a real 104 × 42 pseudo-terminal using xterm.js. Only the empty space below the output was cropped.
- `demo.webp` is a 7.5-second, three-frame sequence from the same Electron run: conversation, changes, and integrated terminal. Its frame intervals are presentation timings.

No real account, API key, personal session, or project was used in the captures.
