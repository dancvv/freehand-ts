# Freehand TS desktop

See [Desktop releases](PACKAGING.md) for packaged builds, verification and install steps.

Run the Electron app from the repository root.

```sh
npm ci
npm run desktop
```

The desktop reads the same settings as the CLI. It uses `~/.freehand` by default and honors `FREEHAND_HOME`.

- Open **Settings** to choose the API protocol, model ID, endpoint and authentication for new sessions. Paste an API key if your provider requires one. Freehand stores it separately in its local credential store. If a session needs a key, **Open settings** takes you to that session’s configuration. To use a different connection, save it for new sessions and start one. Existing ChatGPT sign-ins and API key environment variables are supported.
- Choose whether to trust a project when opening its folder. You can revisit the decision from **Project trust** in the sidebar. Trust allows Freehand to load the folder’s instructions and skills into new sessions.
- **Settings** selects the Bash mode for new sessions. A resumed session uses its saved policy. Windows supports Host Bash with Git for Windows or a configured Docker environment. Docker requires a running Docker installation. Host Bash runs with your user permissions. Set `FREEHAND_BASH_PATH` if Git Bash is installed in a custom location.

Choose a project folder to see its saved sessions or create a new one. From the all-sessions view, **New session** creates an isolated working folder under the Freehand home. **Enter** sends, **Shift+Enter** adds a line, and **Escape** stops the current turn. **⌘/Ctrl+O** opens a folder and **⌘/Ctrl+N** starts a session. The meter reports usage from the shared runtime.

Closing the window or quitting the GUI leaves an active turn running in the Electron main process. Launch the app again to follow the same turn, or let it finish and reopen its saved transcript later. Use **Stop** when you want to cancel it.

While a turn runs, **Add to turn** offers a message to the model as soon as the shared runtime can deliver it. **Take back** gives you a message that has not been handed off. Messages left undelivered when the turn ends stay in **Unsent draft**. Opening another session from the sidebar during a turn shows read-only history.

Use **Queue next** to save a message for the following turn. Text, attached images and review comments are saved per session. If another client owns the session, **Watch external turn** follows its live output and **Save as draft** keeps your input for later.

Open **Review changes** to choose a checkpoint and inspect the files changed between the start and end of that turn. Click a changed line, or Shift-click a contiguous range of changed lines in one hunk, then use **Add comment to draft**. You can collect comments from several files before sending. File undo checks the selected turn, its changed paths and later edits.

Open **Terminal** and choose **Start terminal** to run your own shell in the selected worktree. Select the part of its output you want to discuss and use **Add selection to draft**. Only the text you send becomes a model message.

**Try again** resumes a saved, unchanged failed model request from the conversation and its Bash results. The same session lock protects the retry from concurrent changes. Completed calls with the same recorded call ID are skipped. New Bash calls use the usual settings and hooks, even when the model chooses a command it ran before. If the failed request can no longer be identified, review the conversation and send a new message when ready.

After a turn finishes, use **Copy resume command** to open the same session in a terminal. Installed builds include a terminal launcher and copy a command for PowerShell on Windows or a POSIX shell on macOS and Linux. In development, the command uses `freehand` from your `PATH`. You can also run `node packages/cli/dist/bin.js --resume <session-id>` from the checkout. Desktop and CLI share the session directory and native transcript. Use **Refresh sessions** in the desktop sidebar to read changes made from the terminal.

## Desktop checks

```sh
npm run test:desktop
FREEHAND_DESKTOP_SMOKE_OUTPUT=/tmp/freehand-desktop-shots npm run test:desktop:smoke
npm run build && node packages/desktop/test/turn-smoke.mjs
```

The smoke test launches the installed Electron binary with a temporary profile and Freehand home. It configures a loopback model and key in the UI and verifies project trust, credential recovery, key masking, Bash, streamed replies, stop, provider failure, restart, and CLI handoff. It also closes and quits the GUI during a turn, attaches a new window to it, and checks that the turn finishes once while the window is closed. A graphical desktop is required. The test supplies deterministic responses to the system folder and trust dialogs.

Run the focused workbench smoke test from the repository root.

```sh
npm run build
node packages/desktop/test/workbench-smoke.mjs
```

The test uses a temporary Freehand home and a loopback model with no credentials. It runs five commands in Host Bash, checks that the folded history shows a failed command and a timeout, and opens each command to verify that its input and output are accessible. At a 925px window content width and 135% Electron zoom, it checks dark appearance, the usage readouts, and the composer with both side panels closed. It writes `workbench-narrow-dark.png` to `freehand-workbench-shots` in the OS temporary directory by default. Set `FREEHAND_DESKTOP_WORKBENCH_OUTPUT` to use another directory.

The workbench smoke has been verified on macOS. It requires a graphical desktop and Host Bash. On Windows, Host Bash requires Git for Windows or `FREEHAND_BASH_PATH`.
