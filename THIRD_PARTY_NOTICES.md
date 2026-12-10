# Third-party notices

This TypeScript port adapts the prompt, runtime behavior and model interfaces of Microsoft FreeHand. The paper and the upstream Python implementation are the work of their original authors. FreeHand's optional context compaction incorporates parts of pi-mono, credited to Earendil Inc. [Microsoft FreeHand](https://github.com/microsoft/FreeHand) · [FreeHand paper](https://arxiv.org/abs/2612.02442) · [Upstream compaction notice](https://github.com/microsoft/FreeHand/blob/bce1caca2b0344693f3335288b000fea919edae6/THIRD_PARTY_NOTICES.md) · [pi-mono](https://github.com/badlogic/pi-mono)

MIT License

Copyright (c) Microsoft Corporation. (FreeHand)

Copyright (c) 2026 Earendil Inc. (pi-mono)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Model catalog

The optional catalog refresh reads model metadata from models.dev. The catalog is copyright (c) 2025 models.dev, distributed under the MIT License reproduced above. [Catalog source and license](https://github.com/anomalyco/models.dev)

## Desktop distribution

The application directory is `resources/app` on Windows and Linux and `Contents/Resources/app` inside the macOS application. Paths in the table start at that directory. The desktop uses the following original license texts and notices. The standalone `freehandts` npm package likewise bundles Marked, Temml and xterm.js under `dist/web/` with their license files and declares `@lydell/node-pty` as an optional dependency (`node_modules/@lydell/` when installed without `--omit=optional`).

| Component | Copyright and license | Installed material and source |
|---|---|---|
| Marked 18.4.0 | MarkedJS and Christopher Jeffrey, MIT. The Markdown portion is copyright © 2004 John Gruber and has a three-clause BSD license. | `dist/marked-LICENSE.txt` includes both grants. [Marked](https://github.com/markedjs/marked/tree/v18.4.0) |
| Temml 0.14.1 | Copyright (c) 2020 Ron Kok, MIT. MathML TeX renderer bundled offline with `Temml-Local.css` and `Temml.woff2` (derived from `KaTeX_Script-Regular`, originally copyright Khan Academy / KaTeX contributors under MIT / SIL OFL 1.1). | `dist/temml-LICENSE.txt`, `dist/Temml-Local.css` and `dist/Temml.woff2`. [Temml](https://github.com/ronkok/Temml/tree/v0.14.1) |
| xterm.js 6.0.0 and fit addon 0.11.0 | The xterm.js authors, SourceLair Private Company and Christopher Jeffrey, MIT. The terminal acknowledges Fabrice Bellard's 2011 original design. Portions from VS Code are copyright (c) Microsoft Corporation, MIT. | `dist/xterm-LICENSE.txt`, `dist/xterm-addon-fit-LICENSE.txt` and the original CSS notice in `dist/xterm.css`. [xterm.js and addons](https://github.com/xtermjs/xterm.js/tree/6.0.0) |
| Native terminal | @lydell/node-pty 1.2.0-beta.18, copyright (c) 2026 Simon Lydell, MIT. The matching platform package contains node-pty by Christopher Jeffrey, Daniel Imms and Microsoft Corporation, MIT. The compiled addon uses node-addon-api headers, copyright (c) 2017 Node.js API collaborators, MIT. | Each npm package keeps its own `LICENSE` under `node_modules/@lydell/`. Additional header grant in `licenses/node-addon-api.LICENSE`. [Wrapper and provenance](https://github.com/lydell/node-pty/tree/v1.2.0-beta.18) · [node-pty](https://github.com/microsoft/node-pty) · [node-addon-api](https://github.com/nodejs/node-addon-api/tree/v7.1.1) |
| Windows ConPTY | Microsoft.Windows.Console.ConPTY 1.25.260303002-preview, © Microsoft Corporation, MIT. The x64 `conpty.dll` and `OpenConsole.exe` match the binaries in the Microsoft NuGet package. | `licenses/win32/ConPTY.LICENSE` and `ConPTY.NOTICE.md` include the Windows Terminal project's notices. [Microsoft NuGet package](https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY/1.25.260303002-preview) · [Windows Terminal notices](https://github.com/microsoft/terminal/blob/9ae724aa5b080aafbeea2bbf88db630b182cc802/NOTICE.md) |
| Windows graphics libraries | Electron ships Microsoft’s Windows SDK shader compiler, `d3dcompiler_47.dll`, under the Windows SDK redistribution terms. The separate open-source DirectX Shader Compiler has its own notices in `LICENSES.chromium.html`. | The SDK DLL accompanies the executable. Microsoft lists the unmodified x64 DLL as redistributable with an application under the applicable SDK terms. [SDK REDIST list](https://learn.microsoft.com/en-us/legal/windows-sdk/redist) · [SDK license](https://aka.ms/WinSDKLicenseURL) · [DirectX Shader Compiler](https://github.com/microsoft/DirectXShaderCompiler) |
| Electron 45.6.0 | Copyright (c) Electron contributors and (c) 2013–2020 GitHub Inc., MIT. Node.js 24.23.0, Chromium 156.0.8078.114 and their components retain their individual notices. | Electron's `LICENSE` and `LICENSES.chromium.html` are beside the desktop executable on Windows/Linux and in `Contents/Resources` on macOS. The HTML includes component copyrights, license texts and source links, including Node.js and V8. [Electron release](https://github.com/electron/electron/releases/tag/v45.6.0) · [Version-pinned dependency manifest](https://github.com/electron/electron/blob/v45.6.0/DEPS) |
| macOS frameworks | Squirrel, copyright (c) 2013 GitHub, includes Sparkle/bsdiff portions. ReactiveObjC, copyright (c) 2012–2016 GitHub, Inc., MIT. Mantle, copyright (c) GitHub, Inc., MIT, includes Proton, copyright (c) 2012 Bitswift, Inc., with its redistribution conditions. | Squirrel and Sparkle terms are in `LICENSES.chromium.html`. The other framework notices are in `licenses/darwin/ReactiveObjC.LICENSE` and `licenses/darwin/Mantle.LICENSE`. [Squirrel](https://github.com/Squirrel/Squirrel.Mac/tree/fffea30e4a339a7f7d69a3391314b72548d209bd) · [ReactiveObjC](https://github.com/ReactiveCocoa/ReactiveObjC/tree/74ab5baccc6f7202c8ac69a8d1e152c29dc1ea76) · [Mantle](https://github.com/Mantle/Mantle/tree/2a8e2123a3931038179ee06105c9e6ec336b12ea) |
| FFmpeg | Electron supplies a dynamically linked FFmpeg library. Most files use LGPL-2.1-or-later. Individual FFmpeg contributors and additional BSD, ISC and MIT notices are identified in its source tree. | `licenses/ffmpeg/` contains Chromium's full pinned FFmpeg source archive, Electron's patches and build instructions. [FFmpeg licensing](https://ffmpeg.org/legal.html) · [Chromium FFmpeg source](https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/9db86ce5b5b454dfc96c435f9f0723012980c37f/) |

### Other Electron component sources

Electron's tagged DEPS and patches, and the corresponding Chromium DEPS, identify the source of the embedded runtime, including components with file-level source disclosure terms. For example, Rust audio codecs are vendored under Chromium's `third_party/rust/chromium_crates_io/vendor`, and Blink/WebKit sources are under `third_party/blink`. To reproduce the full dependency checkout, follow Electron's manual source checkout instructions, check out `v45.6.0` in `src/electron`, and run `gclient sync --with_branch_heads --with_tags`. This fetches the pinned components and applies Electron's patch sets. [Electron sources and patches](https://github.com/electron/electron/tree/v45.6.0) · [Chromium tree and DEPS](https://chromium.googlesource.com/chromium/src/+/156.0.8078.114/) · [Build instructions](https://github.com/electron/electron/blob/v45.6.0/docs/development/build-instructions-gn.md)

### Build and test tools

The lockfile includes platform variants, nested dependencies and tools used only during development. TypeScript, Playwright and sumchecker declare Apache-2.0, semver declares ISC, graceful-fs declares BlueOak-1.0.0, and the remaining external npm entries declare MIT. The Windows icon resource tools resedit and pe-library are build-time dependencies. pe-library documents 0BSD exceptions for its DOS stub assembly and generated stub bytes. Electron's native component notices and the Markdown license within Marked are accounted for separately above. [Dependency lockfile](https://github.com/dancvv/freehand-ts/blob/main/package-lock.json) · [pe-library licenses](https://github.com/jet2jet/pe-library-js#license)
