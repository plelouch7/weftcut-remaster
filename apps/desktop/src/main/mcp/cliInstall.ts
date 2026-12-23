// The app's side of the `weftcut` binary's contract (apps/desktop/cli, ADR
// 0165): at every start `installCli` (native/src/companions.rs) puts the binary
// in <userData>/cli/ and writes launch.json beside it. This names the files and
// their content. A client config runs that copy (`stdioEntry`,
// shared/agentHosts.ts).
//
// Shell-free (paths ride in as arguments): `#shell` cannot load under the
// unit runner.
import path from 'node:path'
import identity from '../../../cli/identity.json'

/// The binary's file name on `platform`.
export function cliBinaryName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? `${identity.binaryName}.exe` : identity.binaryName
}

/// Where this app ships the binary: `<resources>/cli/` when packaged
/// (scripts/stage.mjs), else `out/cli/` beside the main
/// bundle, which exists once `npm run build:cli` has run.
export function shippedCliDir(opts: { isPackaged: boolean; resourcesPath: string; mainDir: string }): string {
  return opts.isPackaged ? path.join(opts.resourcesPath, 'cli') : path.join(opts.mainDir, '..', 'cli')
}

/// The JS stdio shim 0.7.x and earlier installed in the same folder. A config
/// that still names it is refused (`legacyConfig.ts`).
export const LEGACY_SHIM_NAME = 'weftcut-mcp.cjs'

/// What starts this app again on this profile: `<userData>/cli/launch.json`,
/// read by the binary's `launch_weftcut` (`parseLaunchRecord` in
/// apps/desktop/cli/launch.go, which refuses any other shape).
export interface LaunchRecord {
  exec: string
  args: string[]
  version: string
  /// The macOS .app `exec` belongs to. The binary starts a bundle through
  /// LaunchServices rather than by `exec`.
  bundle?: string
}

export function launchRecord(opts: {
  execPath: string
  /// $APPIMAGE: the file a user runs. `execPath` is inside its mount, which is
  /// gone when the app quits.
  appImage: string | undefined
  platform: NodeJS.Platform
  isPackaged: boolean
  userDataDir: string
  /// The app was started with `--user-data-dir`.
  userDataSwitch: boolean
  version: string
}): LaunchRecord {
  const args: string[] = []
  // Only when given: the app otherwise finds its profile by itself.
  if (opts.userDataSwitch) args.push(`--user-data-dir=${opts.userDataDir}`)
  const record: LaunchRecord = { exec: opts.appImage ?? opts.execPath, args, version: opts.version }
  if (opts.isPackaged && opts.platform === 'darwin') {
    const inBundle = opts.execPath.lastIndexOf('.app/Contents/MacOS/')
    if (inBundle >= 0) record.bundle = opts.execPath.slice(0, inBundle + '.app'.length)
  }
  return record
}

/// `launch.json`'s text.
export const launchRecordText = (record: LaunchRecord): string => `${JSON.stringify(record, null, 2)}\n`
