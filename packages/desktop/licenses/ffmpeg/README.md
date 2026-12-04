# FFmpeg source for the desktop runtime

FreeHand TS redistributes Electron 45.6.0's shared FFmpeg library. This directory accompanies that binary on every desktop platform. `chromium-ffmpeg.tar.gz` contains Chromium's fork at `9db86ce5b5b454dfc96c435f9f0723012980c37f`, including its license texts, generated configuration headers, build definitions and Chromium changes. `electron.patch` contains Electron's five FFmpeg patches in upstream order. FreeHand TS makes no further changes to this library.

To obtain the patched source from the installed files, run the following in this directory in a shell with Git and tar.

```sh
tar -xzf chromium-ffmpeg.tar.gz
cd ffmpeg
git init -q
git apply ../electron.patch
```

For Electron's build environment, use tag `v45.6.0`. Its DEPS selects Chromium `156.0.8078.114`. Chromium's DEPS selects the FFmpeg revision above. Electron's release GN configuration builds a shared FFmpeg library with the Chrome configuration. The archive contains the corresponding per-target files in `chromium/config/Chrome/`. Applying the included patches gives Git tree `3e26900e9b80e2bd58d37dc8cd36d5e83c4c8416` on a filesystem that preserves Unix modes and symbolic links. The shared library can be replaced in the desktop installation. [FFmpeg revision](https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/9db86ce5b5b454dfc96c435f9f0723012980c37f) · [Chromium DEPS](https://chromium.googlesource.com/chromium/src/+/156.0.8078.114/DEPS) · [Electron DEPS](https://github.com/electron/electron/blob/v45.6.0/DEPS) · [Electron patches](https://github.com/electron/electron/tree/v45.6.0/patches/ffmpeg) · [Build arguments](https://github.com/electron/electron/tree/v45.6.0/build/args) · [Electron build instructions](https://github.com/electron/electron/blob/v45.6.0/docs/development/build-instructions-gn.md)
