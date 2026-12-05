# Desktop releases

The release packages include the TypeScript desktop and terminal clients, the FreeHandTS SDK, host and core workspaces, and the renderer and preload assets. Both clients use the bundled Electron runtime and run without a separate Node.js installation or source checkout.

## Build and find the packages

Use Node.js 22.12 or later and the workspace lockfile. Run a target from the repository root.

```sh
npm ci
npm run package:desktop -- win32 x64
npm run package:desktop -- darwin arm64
npm run package:desktop -- darwin x64
npm run package:desktop -- linux x64
```

| Target | Output in `dist/desktop/` | Build host and tools |
|---|---|---|
| Windows x64 | `freehandts-<version>-win32-x64.zip` | Windows (`tar.exe`), macOS (`ditto`, `zip`), or Linux (`unzip`, `zip`) |
| Apple silicon | `freehandts-<version>-darwin-arm64.dmg` | macOS with `ditto`, `plutil`, and `hdiutil` |
| Intel Mac | `freehandts-<version>-darwin-x64.dmg` | macOS with the same tools, including on Apple silicon |
| Linux x64 | `freehandts-<version>-linux-x64.deb` | Linux (`unzip`, `dpkg-deb`) or macOS (`ditto`, `tar`, `ar`) |

Copy the desired file and its adjacent `.sha256` file from `dist/desktop/`. The command prints the absolute path and SHA256. It uses the pinned Electron runtime and checks the downloaded archive against the checksum bundled with the Electron npm package. It reuses the Electron download cache and removes its temporary staging directory after the build. If the network is unavailable, set `FREEHANDTS_ELECTRON_ARCHIVE` to the original Electron ZIP for the target. The same checksum check applies. A clean checkout and `npm ci` reproduce the build inputs. ZIP, DMG, and DEB container metadata may change the resulting hashes between builds.

From `dist/desktop/`, verify a package with `shasum -a 256 -c FILE.sha256` on macOS or `sha256sum -c FILE.sha256` on Linux, replacing `FILE` with the package's filename. On Windows use `(Get-FileHash -Algorithm SHA256 '.\FILE').Hash` and compare it with the adjacent sidecar.

## Install and run

- **Windows x64** — Extract the entire ZIP to a user-writable folder, then launch `FreeHandTS\FreeHandTS.exe`. To use the Bash tool, install Git for Windows. FreeHandTS detects the standard Git Bash install or `bash.exe` on `PATH`. Set `FREEHANDTS_BASH_PATH` to the full path to Git's `bin\bash.exe` if you installed it elsewhere.
- **macOS** — Open the matching DMG and drag `FreeHandTS.app` to Applications. Apple silicon uses the arm64 build. Intel uses the x64 build. These packages have no Developer ID signature or notarization. If Gatekeeper blocks a package you built or verified, use macOS Privacy & Security to allow that specific app. The app bundle uses the independent identifier `org.freehandts.desktop`.
- **Linux x64** — On a Debian-based distribution, install with `sudo apt install ./freehandts-<version>-linux-x64.deb`. Launch **FreeHandTS** from the app menu or run `freehandts-desktop`. The package recommends Bubblewrap for the native Bash sandbox. The CI test targets Ubuntu 24.04.

Each target is produced without publisher signing. The Windows executable contains the project's icons and product information and retains Electron's copyright in the version resource. macOS packages are not notarized. Windows may show SmartScreen prompts for the portable package.

## Icons and licenses

The editable app mark and its platform exports are in `assets/`. Run `node packages/desktop/assets/export.mjs` on macOS with librsvg (`rsvg-convert`) to regenerate them after editing the SVG. Normal packaging uses the checked-in exports.

The installed application's `resources/app/` directory (`Contents/Resources/app/` on macOS) contains the project license, third-party notices, platform licenses and corresponding FFmpeg source with Electron's patches. The first package build needs Git and network access to fetch the pinned FFmpeg revision. Subsequent builds reuse its Git objects in `dist/legal-cache/`. Cross-target builds also fetch the target PTY package from the registry. The About dialog displays the project license and third-party notices offline.

The desktop reads the shared FreeHandTS settings from `~/.freehandts/config.json`, or `%USERPROFILE%\.freehandts\config.json` on Windows, and honors `FREEHANDTS_HOME`. Configure your model before starting a turn. A new installation uses **Host Bash**, matching upstream. Commands run with your user account's permissions. Existing installations keep their previous sandbox selection or legacy native default. A previous Windows installation set to **Native sandbox** needs a supported backend. In **Settings**, choose **Git Bash (host)** or configure Docker before starting a new session. macOS uses Seatbelt and Linux uses Bubblewrap in `native` mode.

## Open the terminal client

| Platform | Launcher and a first command |
|---|---|
| Windows | Open PowerShell in the extracted `FreeHandTS` folder and run `.\freehandts.cmd --help` or `.\fht.cmd --help`. To use either command from another project, add the extracted folder to your user `Path`, open a new terminal, and run `freehandts` or `fht`. |
| macOS | Run `"/Applications/FreeHandTS.app/Contents/MacOS/fht" --help` or `"/Applications/FreeHandTS.app/Contents/Resources/bin/freehandts" --help`. |
| Linux | Run `freehandts --help` or `fht --help` from any project. The DEB also provides the `freehandts-cli` command. |

On macOS, install both commands for your own account after moving the app to Applications. Adjust the app path if you chose another location.

```sh
mkdir -p "$HOME/.local/bin"
ln -s "/Applications/FreeHandTS.app/Contents/MacOS/fht" "$HOME/.local/bin/freehandts"
ln -s "/Applications/FreeHandTS.app/Contents/MacOS/fht" "$HOME/.local/bin/fht"
export PATH="$HOME/.local/bin:$PATH"
fht --help
```

Add the `export PATH` line to `~/.zshrc` to use these commands in new zsh terminals. If a link already exists, inspect it with `ls -l` before choosing which installation to use.

Pass `sessions list --all` to the launcher to list saved sessions. After a desktop turn finishes, **Copy resume command** includes the installed runtime path, session ID and the desktop's FreeHandTS home. Paste it in PowerShell on Windows or a shell such as Zsh or Bash on macOS and Linux. The clients share the native transcript, so you can refresh the desktop to read a terminal turn. Sessions created by this release retain their creation-time sandbox policy across clients. A legacy session without a saved policy resumes with native isolation, or Docker when its Docker marker or configured Docker mode is present. The CLI accepts an explicit `--sandbox` choice for recovery. The Bash mode requirements above apply to both clients.

## Smoke checks

The [Desktop packages workflow](../../.github/workflows/desktop-packages.yml) builds Windows and Linux x64 plus both macOS architectures on matching runners. It verifies the SHA256, expands the Windows ZIP, copies the app from the mounted DMG, or installs the DEB with apt. It launches that copy from a temporary working directory with a temporary profile, opens a session and runs Bash against a loopback provider. The smoke runs the terminal `--help` and `sessions list --all` commands, executes the copied resume command and follows the terminal turn back into the same desktop history. The macOS smoke uses Seatbelt. The Windows smoke checks the native mode error and switches to Git Bash through Settings. The Linux smoke uses host mode. The installed workbench smoke opens the bundled PTY, reads a failed turn’s diff and sends selected lines and terminal output back through the composer. Successful jobs publish the archive and checksum under **Artifacts** on the GitHub Actions run.

To run the same smoke locally, install or extract the package, then run this command from the repository root. Pass the absolute executable path and expected architecture. It needs a graphical session, such as Xvfb on Linux.

```sh
node packages/desktop/test/package-smoke.mjs '/path/FreeHandTS.app/Contents/MacOS/FreeHandTS' arm64
```

Cross-building and inspecting a package establishes its format, contents and target architecture. Native install and launch checks require the matching platform.

## Publish a GitHub release

Maintainers can tag the tested `main` commit as `v<package.json version>` and run **Publish desktop release** from that branch. It checks the tag, the runtime CI and the four native package jobs against the same commit. It verifies each downloaded package against its checksum, uploads all eight files to a draft release, then publishes it. A retry can finish an interrupted draft. The workflow refuses to replace an already published release.

### Corresponding sources and notices

A first package build fetches the pinned FFmpeg sources using Git from Chromium's official repository and caches the Git objects under `dist/legal-cache`. Reuse that directory for subsequent offline builds with the same revision. The packager exports that revision into each desktop artifact alongside the ordered Electron patches and instructions in `licenses/ffmpeg/`. When updating Electron, review its DEPS, Chromium revision, patches, framework licenses and build arguments together with the source pin in `stage-licenses.mjs`. [Desktop component inventory](../../THIRD_PARTY_NOTICES.md)
