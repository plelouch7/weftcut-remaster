// What the specs reach on the app's globals: the renderer's `window` inside
// `page.evaluate`.
import type { WeftcutApi } from '../../src/shared/ipc'
import type { E2EHook } from '../../src/renderer/testhook/e2eHook'

declare global {
  interface Window {
    /** The preload bridge, as src/renderer/bridge/ipc.ts declares it. */
    api: WeftcutApi
    /** The test hook. Its members install as the panels that own them mount,
     *  so a spec waits for one (`waitForHook`) before calling it. */
    __weftcutTest: E2EHook
  }
}
