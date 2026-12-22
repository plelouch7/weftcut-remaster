# WeftCut in a Tauri shell

The migration off Electron, one part at a time. ADR 0024 chose Electron because
system webviews differ per OS; this package targets Windows only, where the
webview is Chromium.

| Part | Runs in |
| --- | --- |
| Windows, dialogs, opening files, installer | Rust (`src-tauri/`) |
| Motif pictures | Rust, in hidden WebView2 windows (`src-tauri/src/capture.rs`) |
| The editor's page | WebView2, from `apps/desktop/src/renderer` |
| Project state, MCP, jobs (`apps/desktop/src/main`) | a bundled Node process, **until it is ported** |
| Media work | the Rust addons, loaded by that process |

`apps/desktop`'s sources build here unchanged: `src/electron-main.ts` and
`src/electron-preload.ts` stand in for the `electron` module. Porting a part to
Rust removes its share of those files. The Node process goes with the last one.

- Rust and the host exchange JSON lines over the host's standard streams
  (`src/shell.ts`, `src-tauri/src/link.rs`).
- A page and the host talk over a loopback server with a secret per purpose
  (`src/page-server.ts`).

## Not available yet

Recording the screen or a window, the shortcut that stops a recording from
another app, picking a colour off the screen, dropping files from Explorer,
saving cloud API keys, system notifications, updates, hardware decoding in the
preview, thumbnails of stills for agents.

## Build

Build `apps/desktop` first (`npm run package` at the root); this package reuses
its addons, ffmpeg and CLI. Then:

```sh
npm --workspace apps/tauri run package
```

The installer lands in `apps/tauri/src-tauri/target/release/bundle/nsis/`. It
takes the place of the Electron app: same profile, project files and command
line tool. Uninstall that one first; the two must not run on one profile. The
host's log is `host.log` in the profile.
