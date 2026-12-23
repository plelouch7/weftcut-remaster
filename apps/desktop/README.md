# WeftCut desktop app

One app: a Tauri shell in Rust, the editor's page, and the project logic in a
Node process the shell starts. Windows only
([ADR 0207](../../docs/adr/0207-the-shell-is-tauri-on-windows.md)).

| Part | Runs in | Source |
| --- | --- | --- |
| Windows, dialogs, opening files, installer | Rust | `src-tauri/` |
| Media files for the page | Rust | `src-tauri/src/media.rs` |
| Motif pictures | Rust, from WebView2 pages drawn off screen | `src-tauri/src/capture.rs` |
| The editor's page | WebView2 | `src/renderer` |
| Project state, MCP, jobs | a bundled Node process, **until it is ported** | `src/main` |
| Media work | the Rust addons, loaded by that process | `native/` |

`src/main` reaches the shell through `#shell` (`src/shell/`). Porting a part to
Rust removes its share of that folder. The Node process goes with the last one.

- Rust and the host exchange JSON lines over the host's standard streams
  (`src/shell/shell.ts`, `src-tauri/src/link.rs`).
- A page and the host talk over a loopback server with a secret per purpose
  (`src/shell/page-server.ts`).
- Bytes from 256 KiB up go beside that socket's messages, in memory the shell
  makes and both ends map (`src/shell/shared.ts`).
- A picture for the host (a Motif frame, a display) comes in memory it maps
  (`src-tauri/src/pixels.rs`).
- A page reads media files from the shell, on a loopback server of its own
  (`src-tauri/src/media.rs`).

## Not available yet

In-app updates are written but have no source: set `UPDATE_REPOSITORY` in
`src/main/updates.ts` to the GitHub repository that publishes this installer
([releases.md](../../docs/releases.md)).

## Build

From the repository root, once the tools in
[setup.md](../../docs/setup.md) are installed:

```sh
npm install
npm run bootstrap   # ffmpeg and the native addons
npm run dev         # build and start the app
npm run package     # the installer
```

The installer lands in `src-tauri/target/release/bundle/nsis/`. It carries
everything the app needs, the Visual C++ runtime included, and downloads the
WebView2 runtime when Windows has none (that step needs a connection). It uses
the profile, project files and command line tool of the Electron releases
(0.9.2 and earlier): uninstall that one first, because the two must not run on
one profile. The host's log is `host.log` in the profile.
