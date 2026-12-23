// Recognising a client config written for the JS stdio shim of 0.7.x and
// earlier. Such a config starts `<app> <userData>/cli/weftcut-mcp.cjs` with
// an environment that made the app run as Node. It no longer does, so it boots
// as itself with that path in argv; `entry.ts` then
// prints the refusal below and opens nothing. See ADR 0165.
//
// Shell-free, so the unit runner can load it.
import path from 'node:path'
import { LEGACY_SHIM_NAME, cliBinaryName } from './cliInstall.js'

/// The line a start from such a config is refused with, naming what the new
/// config runs; null when this start is not one.
export function legacyConfigRefusal(argv: readonly string[], platform: NodeJS.Platform): string | null {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const script = argv.slice(1).find((arg) => paths.basename(arg) === LEGACY_SHIM_NAME)
  if (script === undefined) return null
  // The profile's copy of the binary sits where the script was.
  const binary = paths.join(paths.dirname(script), cliBinaryName(platform))
  return `WeftCut 0.8 replaced this agent connection. Copy the new one from Settings → Agent (it starts ${binary} mcp).`
}
