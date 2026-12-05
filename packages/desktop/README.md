# FreeHandTS desktop

See [Desktop releases](PACKAGING.md) for packaged builds, verification and install steps.

Run the Electron app from the repository root.

```sh
npm ci
npm run desktop
```

The desktop reads the same settings as the CLI. It uses `~/.freehandts` by default and honors `FREEHANDTS_HOME`, independently of the upstream Python project.

- Open **Settings** to choose the API protocol, model ID, endpoint and authentication for new sessions. Paste an API key if your provider requires one. FreeHandTS stores it separately in its local credential store. If a session needs a key, **Open settings** takes you to that session’s configuration. To use a different connection, save it for new sessions and start one. Existing ChatGPT sign-ins and API key environment variables are supported.
- Choose whether to trust a project when opening its folder. You can revisit the decision from **Project trust** in the sidebar. Trust allows FreeHandTS to load the folder’s instructions and skills into new sessions.
- **Settings** selects the Bash mode for new sessions. Host Bash is the default, matching upstream FreeHand; explicit `sandbox` settings and legacy FreeHandTS installations with existing TS sandbox or UI state keep their policy. A resumed session uses its saved policy. Windows supports Host Bash with Git for Windows or a configured Docker environment. Docker requires a running Docker installation. Host Bash runs with your user permissions. Set `FREEHANDTS_BASH_PATH` if Git Bash is installed in a custom location.

Open each working folder with **⌘/Ctrl+O**. The sidebar keeps the folders together and groups their tasks under the corresponding path. Click a folder name to switch to its open conversation tabs. The arrow expands or collapses its session list. Each folder remembers its tab order and active session. Use the **+** on a folder to start a task there. Opening a session from another folder in Jump switches to its workspace. Background turns continue in their original folders.

Choose **Changes** in a task to inspect its most recent available turn diff. On wide windows, the conversation and composer stay beside the diff. On narrow windows, **Back to chat** returns to the same draft. The turn selector opens older checkpoints. Session details are available from the top-right panel button.

From the all-sessions view, **New session** creates an isolated working folder under the FreeHandTS home. **Enter** sends, **Shift+Enter** adds a line, and **Escape** stops the current turn. **⌘/Ctrl+O** opens a folder and **⌘/Ctrl+N** starts a session. The meter reports usage from the shared runtime. During a turn, the FreeHandTS keymap uses **Enter** to add to the current turn and **⌘/Ctrl+Enter** to queue the next one. Settings also offers the Orca keymap.

Select text in a previous question or answer and choose **Quote selection to draft**. You can return to the source from the quote pill. Open **Look inside the model’s context** from the session menu to inspect the actual conversation items and their token estimates.

Closing the window or quitting the GUI leaves an active turn running in the Electron main process. Launch the app again to follow the same turn, or let it finish and reopen its saved transcript later. Use **Stop** when you want to cancel it.

While a turn runs, **Add to turn** offers a message to the model as soon as the shared runtime can deliver it. **Take back** gives you a message that has not been handed off. Messages left undelivered when the turn ends stay in **Unsent draft**. Open another session from the sidebar to work in its own tab. Use the running indicator to find or stop a background turn.

Use **Queue next** to save a message for the following turn. Text, attached images and review comments are saved per session. If another client owns the session, **Watch external turn** follows its live output and **Save as draft** keeps your input for later.

Open **Review changes** to choose a checkpoint and inspect the files changed between the start and end of that turn. Click a changed line, or Shift-click a contiguous range of changed lines in one hunk, then use **Add comment to draft**. You can collect comments from several files before sending. File undo checks the selected turn, its changed paths and later edits.

Open **Terminal** to start a shell in the selected worktree. Each session can keep multiple terminal tabs. Select output and choose **Add selection to draft** to include it in a question. In the conversation composer, `!command` shares the output with the next question and `!!command` keeps it local. Both commands run under the session’s configured shell policy.

**Try again** replays the original question and pictures in a new turn after rewinding the conversation. The workspace files stay in place. **Continue failed request** resumes a saved, unchanged failed model request from the conversation and its Bash results. The same session lock protects the retry from concurrent changes. Completed calls with the same recorded call ID are skipped. New Bash calls use the usual settings and hooks, even when the model chooses a command it ran before. If the failed request can no longer be identified, review the conversation and send a new message when ready.

After a turn finishes, use **Copy resume command** to open the same session in a terminal. Installed builds include a terminal launcher and copy a command for PowerShell on Windows or a POSIX shell on macOS and Linux. In development, the command uses `freehandts` from your `PATH`. With the CLI installed, run `fht` in any project directory for the interactive terminal, or `fht --resume <session-id>` to reopen a specific conversation. Desktop and CLI share the session directory and native transcript. Use **Refresh sessions** in the desktop sidebar to read changes made from the terminal.

## Desktop checks

```sh
npm run test:desktop
FREEHANDTS_DESKTOP_SMOKE_OUTPUT=/tmp/freehandts-desktop-shots npm run test:desktop:smoke
npm run build && node packages/desktop/test/turn-smoke.mjs
```

The smoke test launches the installed Electron binary with a temporary profile and FreeHandTS home. It configures a loopback model and key in the UI and verifies project trust, credential recovery, key masking, Bash, streamed replies, stop, provider failure, restart, and CLI handoff. It also closes and quits the GUI during a turn, attaches a new window to it, and checks that the turn finishes once while the window is closed. A graphical desktop is required. The test supplies deterministic responses to the system folder and trust dialogs.

Run the focused workbench smoke test from the repository root.

```sh
npm run build
node packages/desktop/test/workbench-smoke.mjs
```

The test uses a temporary FreeHandTS home and a loopback model with no credentials. It runs five commands in Host Bash, checks that the folded history shows a failed command and a timeout, and opens each command to verify that its input and output are accessible. At a 925px window content width and 135% Electron zoom, it checks dark appearance, the usage readouts, and the composer with both side panels closed. It writes `workbench-narrow-dark.png` to `freehandts-workbench-shots` in the OS temporary directory by default. Set `FREEHANDTS_DESKTOP_WORKBENCH_OUTPUT` to use another directory.

The workbench smoke has been verified on macOS. It requires a graphical desktop and Host Bash. On Windows, Host Bash requires Git for Windows or `FREEHANDTS_BASH_PATH`.
