// Level-0 availability gate for the optional @weftcut/native-decode component
// (ADR 0030). Main tries the require ONCE in
// a try/catch; failure means the Native decode engine is unavailable — the app
// keeps working, the setting grays out with `reason`, `auto` skips Native tiers.
//
// Why a separate addon: a missing avcodec DLL in a single addon's import table
// would fail the entire require('@weftcut/core') — jobs/export/MCP would die
// with it. Isolation is structural, not optional (docs/adr/0030).
import { createRequire } from 'node:module'
import path from 'node:path'
import type { NativeDecode } from '@weftcut/native-decode'

export interface NativeDecodeComponent {
  backend: NativeDecode | null
  reason: string | null
  version: string | null
  /// The decode lanes this build advertised (`capabilities()`, ADR 0030):
  /// `software` on every platform, plus the platform's HW
  /// lanes — `d3d11va` on the Windows HW-preview build, `nvdec`/`vaapi` on
  /// Linux, `videotoolbox` on macOS. Empty when the component failed to load.
  /// Resolvers probe ONLY advertised lanes, so the Linux resolver never touches
  /// the GPU-preview stub that returns a "not built" verdict by design.
  lanes: string[]
}

type ComponentModule = typeof import('@weftcut/native-decode')

/// Testable core: injectable require + DLL dir. On Windows the ffmpeg shared
/// DLLs resolve via the process PATH at dlopen time, so prepend the bundled
/// (packaged) / fetched (dev) DLL dir first. PATH is left prepended on success
/// (the addon may lazily load more of the family later) and RESTORED on
/// failure so a broken component can't pollute sidecar ffmpeg resolution.
export function loadNativeDecodeWith(
  requireFn: () => ComponentModule,
  dllDir: string | null,
): NativeDecodeComponent {
  const prevPath = process.env.PATH
  if (dllDir) process.env.PATH = `${dllDir}${path.delimiter}${prevPath ?? ''}`
  try {
    const mod = requireFn()
    return {
      backend: new mod.NativeDecode(),
      reason: null,
      version: mod.versionInfo(),
      lanes: mod.capabilities(),
    }
  } catch (e) {
    if (dllDir) process.env.PATH = prevPath
    return { backend: null, reason: e instanceof Error ? e.message : String(e), version: null, lanes: [] }
  }
}

let cached: NativeDecodeComponent | null = null

/// Production entry — resolves the DLL dir for the current run mode and
/// memoizes (the component is a singleton like the core backend).
export function loadNativeDecode(): NativeDecodeComponent {
  if (cached) return cached
  const require_ = createRequire(import.meta.url)
  cached = loadNativeDecodeWith(() => require_('@weftcut/native-decode') as ComponentModule, resolveDllDir())
  return cached
}

/// Resolve the dir holding the component's ffmpeg-lgpl shared DLLs for the
/// current run mode. Non-Windows has no PATH-based dlopen resolution, so null.
/// The shell is required lazily (same pattern as index.ts's `dialog` require) so
/// the pure `loadNativeDecodeWith` core above stays import-safe outside an
/// app process (the unit tests never touch the shell).
function resolveDllDir(): string | null {
  if (process.platform !== 'win32') return null
  const { app } = require('#shell') as typeof import('#shell')
  return app.isPackaged
    ? path.join(process.resourcesPath, 'native-decode')
    : path.join(app.getAppPath(), 'resources', 'ffmpeg-lgpl', 'win', 'bin')
}
