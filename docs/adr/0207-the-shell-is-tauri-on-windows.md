---
status: accepted
---

# The shell is Tauri, on Windows

Date: 2026-12-22

Supersedes the shell choice of
[ADR 0024](0024-desktop-runtime-electron-napi.md). Its other decisions stand:
TypeScript owns the project state, and the Rust core is a stateless addon.

## Context

ADR 0024 chose Electron because system webviews differ per OS. A shell that
targets Windows alone does not have that problem: WebView2 is Chromium. The goal
is an app whose own code is Rust, reached one part at a time without stopping
work on the editor.

## Decision

- **`apps/desktop` is one app, and Tauri 2 is its shell** (`src-tauri/`):
  windows, dialogs, file associations, Motif capture and the installer are Rust.
  Nothing of Electron is built, installed or depended on.
- **The main process (`src/main`) runs in a bundled Node process, the host**,
  until its parts are ported. The shell starts it and the two exchange JSON lines
  over its standard streams. Node goes with the last part.
- **`#shell` is what main asks of the shell** (`src/shell/`). It keeps the
  names main already used, so a port to Rust removes code from one folder. What
  the shell cannot do yet is listed in `apps/desktop/README.md`.
- **Pages talk to the host over a loopback server** with a secret per purpose.
  Media and Motifs are addresses on it, because WebView2 cannot serve the host's
  own schemes.

## Consequences

- Only Windows is built, tested end to end and released. The native crates still
  compile on macOS and Linux.
- The webview updates with Windows, not with the app, so a rendering change can
  arrive between releases.
- There is no hot reload and no in-app update. A release is installed over the
  last one.
- ADR 0030's deep binding of the decode component on Linux is gone: it kept the
  component's ffmpeg apart from the one inside Electron, and Node has none.
